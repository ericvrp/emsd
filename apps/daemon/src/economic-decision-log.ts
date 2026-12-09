import type { Database } from "bun:sqlite";
import {
  type EconomicActionSnapshot,
  replayEconomicBatteryAction,
} from "./dynamic-price-target";

const MAX_RETAINED_DECISIONS = 2048;
const MAX_RETAINED_SHADOW_CHECKS = 2048;
const RETENTION_MS = 30 * 24 * 3_600_000;
const DECISION_BUCKET_MS = 15 * 60_000;

type EconomicDecisionStage =
  | "screening"
  | "activation"
  | "revalidation"
  | "shadow";

interface EconomicDecisionCapture {
  itemId: string;
  markerAt: string | null;
  observedAt: string;
  socPercent: number | null;
  capacityWh: number | null;
  tariffGeneratedAt: string | null;
  tariffCoverage?: {
    bucketCount: number;
    firstPeriodStart: string | null;
    lastPeriodStart: string | null;
    coversCurrentQuarter: boolean;
  };
  forecastGeneratedAt: string | null;
  exportDeduction: number | null;
  snapshot: EconomicActionSnapshot | null;
  assessment: ReturnType<typeof replayEconomicBatteryAction> | null;
  outcome: "skip" | "retry" | "selected" | "keep" | "stop";
  reason: string | null;
}

type EconomicDecisionInput = EconomicDecisionCapture & {
  siteId: string;
  batteryId: string;
  triggerKind: "import-shortage" | "export-surplus";
  stage: EconomicDecisionStage;
  decidedAt: Date;
};

interface EconomicDecisionRow {
  id: number;
  site_id: string;
  battery_id: string;
  trigger_kind: EconomicDecisionInput["triggerKind"];
  stage: EconomicDecisionStage;
  decided_at: string;
  last_seen_at: string;
  occurrences: number;
  capture_json: string;
}

export function recordEconomicDecision(
  db: Database,
  input: EconomicDecisionInput,
): void {
  const { siteId, batteryId, triggerKind, stage, decidedAt, ...capture } =
    input;
  const stamp = decidedAt.toISOString();
  const projection = capture.snapshot?.projection;
  // Collapse poll retries with the same decision and meaningful inputs. The
  // first evaluation's exact timestamps and inputs remain available for replay.
  const repeatKey =
    capture.outcome === "skip" || capture.outcome === "retry"
      ? JSON.stringify([
          siteId,
          batteryId,
          triggerKind,
          stage,
          Math.floor(decidedAt.getTime() / DECISION_BUCKET_MS),
          {
            ...capture,
            observedAt: null,
            snapshot: capture.snapshot && {
              ...capture.snapshot,
              projection: projection && {
                ...projection,
                startMs: null,
                state: { ...projection.state, observedAtMs: null },
              },
            },
          },
        ])
      : null;

  db.transaction(() => {
    db.query(`
      INSERT INTO battery_economic_decisions (
        site_id, battery_id, trigger_kind, stage, decided_at, last_seen_at, repeat_key, capture_json
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?7)
      ON CONFLICT(repeat_key) DO UPDATE SET
        occurrences = occurrences + 1,
        last_seen_at = excluded.last_seen_at
    `).run(
      siteId,
      batteryId,
      triggerKind,
      stage,
      stamp,
      repeatKey === null
        ? null
        : new Bun.CryptoHasher("sha256").update(repeatKey).digest("hex"),
      JSON.stringify(capture),
    );
    db.query(
      "DELETE FROM battery_economic_decisions WHERE last_seen_at < ?1",
    ).run(new Date(decidedAt.getTime() - RETENTION_MS).toISOString());
    const isShadowCheck = stage === "shadow" && capture.markerAt === null;
    // Routine no-marker checks have their own quota so they cannot evict
    // decisions with actual markers, including replayable projections.
    const shadowCheck =
      "(stage = 'shadow' AND json_extract(capture_json, '$.markerAt') IS NULL)";
    const partition = isShadowCheck ? shadowCheck : `NOT ${shadowCheck}`;
    db.query(`
      DELETE FROM battery_economic_decisions
      WHERE ${partition} AND id < (
        SELECT id FROM battery_economic_decisions WHERE ${partition}
        ORDER BY id DESC LIMIT 1 OFFSET ?1
      )
    `).run(
      (isShadowCheck ? MAX_RETAINED_SHADOW_CHECKS : MAX_RETAINED_DECISIONS) - 1,
    );
  })();
}

export function hasRecentEconomicShadowDecision(
  db: Database,
  siteId: string,
  batteryId: string,
  itemId: string,
  markerAt: Date | null,
  now: Date,
): boolean {
  const quarterStart = new Date(
    Math.floor(now.getTime() / DECISION_BUCKET_MS) * DECISION_BUCKET_MS,
  );
  return (
    db
      .query(`
    SELECT 1 FROM battery_economic_decisions
    WHERE site_id = ?1 AND battery_id = ?2 AND stage = 'shadow'
      AND decided_at >= ?3 AND decided_at <= ?4
      AND json_extract(capture_json, '$.itemId') = ?5
      AND json_extract(capture_json, '$.markerAt') IS ?6
      AND (json_extract(capture_json, '$.outcome') <> 'retry' OR last_seen_at > ?7)
    LIMIT 1
  `)
      .get(
        siteId,
        batteryId,
        quarterStart.toISOString(),
        now.toISOString(),
        itemId,
        markerAt?.toISOString() ?? null,
        new Date(now.getTime() - 60_000).toISOString(),
      ) !== null
  );
}

function mapDecision(row: EconomicDecisionRow) {
  return {
    id: row.id,
    siteId: row.site_id,
    batteryId: row.battery_id,
    triggerKind: row.trigger_kind,
    stage: row.stage,
    decidedAt: row.decided_at,
    lastSeenAt: row.last_seen_at,
    occurrences: row.occurrences,
    ...(JSON.parse(row.capture_json) as EconomicDecisionCapture),
  };
}

export function readEconomicDecision(db: Database, id: number) {
  const row = db
    .query<EconomicDecisionRow, [number]>(
      "SELECT * FROM battery_economic_decisions WHERE id = ?1",
    )
    .get(id);
  return row ? mapDecision(row) : null;
}

export function listEconomicDecisions(
  db: Database,
  siteId: string | null,
  stage: EconomicDecisionStage | null = null,
  withMarker = false,
) {
  return db
    .query<
      EconomicDecisionRow,
      [string | null, EconomicDecisionStage | null, number]
    >(`
    SELECT * FROM battery_economic_decisions
    WHERE (?1 IS NULL OR site_id = ?1) AND (?2 IS NULL OR stage = ?2)
      AND (?3 = 0 OR json_extract(capture_json, '$.markerAt') IS NOT NULL)
    ORDER BY last_seen_at DESC, id DESC LIMIT 20
  `)
    .all(siteId, stage, Number(withMarker))
    .map(mapDecision);
}
