import { expect, test } from "bun:test";
import { openDaemonDatabase } from "./database";
import {
  hasRecentEconomicShadowDecision,
  listEconomicDecisions,
  readEconomicDecision,
  recordEconomicDecision,
} from "./economic-decision-log";

test("the economic decision log coalesces retries and limits retained age and count", () => {
  const db = openDaemonDatabase(":memory:");
  try {
    const start = Date.UTC(2026, 11, 8, 12);
    const first = new Date(start);
    const context: Parameters<typeof recordEconomicDecision>[1] = {
      itemId: "item-1",
      siteId: "site-1",
      batteryId: "battery-1",
      triggerKind: "import-shortage",
      stage: "screening",
      decidedAt: first,
      markerAt: null,
      observedAt: first.toISOString(),
      tariffGeneratedAt: null,
      forecastGeneratedAt: null,
      socPercent: 50,
      capacityWh: 4000,
      exportDeduction: null,
      snapshot: null,
      assessment: null,
      outcome: "retry",
      reason: "No applicable price marker.",
    };
    recordEconomicDecision(db, context);
    const second = new Date(start + 5_000);
    recordEconomicDecision(db, {
      ...context,
      decidedAt: second,
      observedAt: second.toISOString(),
    });
    expect(listEconomicDecisions(db, null)).toMatchObject([
      {
        id: 1,
        occurrences: 2,
        decidedAt: first.toISOString(),
        lastSeenAt: second.toISOString(),
      },
    ]);
    const later = new Date(start + 31 * 24 * 3_600_000);
    recordEconomicDecision(db, { ...context, decidedAt: later });
    expect(readEconomicDecision(db, 1)).toBeNull();

    // Distinct decisions remain individually addressable, up to the cap.
    for (let index = 0; index < 2050; index += 1) {
      recordEconomicDecision(db, {
        ...context,
        decidedAt: later,
        outcome: "selected",
      });
    }
    const count = db
      .query("SELECT COUNT(*) AS count FROM battery_economic_decisions")
      .get();
    expect(count).toEqual({ count: 2048 });
    expect(readEconomicDecision(db, 3)).toBeNull();
    expect(listEconomicDecisions(db, "site-1")).toHaveLength(20);
    const markerDecision = db
      .query<{ id: number }, []>(
        "SELECT MIN(id) AS id FROM battery_economic_decisions",
      )
      .get();
    if (!markerDecision) throw new Error("Missing retained decision");
    db.query(`
      WITH RECURSIVE checks(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM checks WHERE n < 2048)
      INSERT INTO battery_economic_decisions
        (site_id,battery_id,trigger_kind,stage,decided_at,last_seen_at,capture_json)
      SELECT 'site-1','battery-1','import-shortage','shadow',?1,?1,'{"markerAt":null}'
      FROM checks
    `).run(later.toISOString());
    recordEconomicDecision(db, {
      ...context,
      stage: "shadow",
      decidedAt: later,
      outcome: "skip",
    });
    expect(
      db
        .query(`
      SELECT stage, COUNT(*) AS count FROM battery_economic_decisions
      GROUP BY stage ORDER BY stage
    `)
        .all(),
    ).toEqual([
      { stage: "screening", count: 2048 },
      { stage: "shadow", count: 2048 },
    ]);
    expect(readEconomicDecision(db, markerDecision.id)).not.toBeNull();
  } finally {
    db.close();
  }
});

test("shadow retries can be reassessed after a minute without repeating a completed decision", () => {
  const db = openDaemonDatabase(":memory:");
  try {
    const marker = new Date("2026-04-19T13:00:00Z");
    const decidedAt = new Date("2026-04-19T13:02:00Z");
    const context: Parameters<typeof recordEconomicDecision>[1] = {
      itemId: "import",
      siteId: "site",
      batteryId: "battery",
      triggerKind: "import-shortage",
      stage: "shadow",
      decidedAt,
      markerAt: marker.toISOString(),
      observedAt: decidedAt.toISOString(),
      socPercent: 50,
      capacityWh: 4000,
      tariffGeneratedAt: null,
      forecastGeneratedAt: null,
      exportDeduction: null,
      snapshot: null,
      assessment: null,
      outcome: "retry",
      reason: "Missing input",
    };
    const recent = (at: string) =>
      hasRecentEconomicShadowDecision(
        db,
        "site",
        "battery",
        "import",
        marker,
        new Date(at),
      );
    recordEconomicDecision(db, context);
    expect(recent("2026-04-19T13:02:59Z")).toBe(true);
    expect(recent("2026-04-19T13:03:00Z")).toBe(false);
    recordEconomicDecision(db, {
      ...context,
      decidedAt: new Date("2026-04-19T13:03:00Z"),
      outcome: "skip",
    });
    recordEconomicDecision(db, { ...context, stage: "activation" });
    expect(recent("2026-04-19T13:14:59Z")).toBe(true);
    expect(recent("2026-04-19T13:15:00Z")).toBe(false);
    expect(listEconomicDecisions(db, "site", "shadow")).toHaveLength(2);
  } finally {
    db.close();
  }
});
