import { expect, test } from "bun:test";
import { replayCapturedEconomicDecision } from "../../../scripts/evaluate-dynamic-price-target";
import {
  insertDaemonLog,
  openDaemonDatabase,
  pruneDaemonLogs,
  readDaemonLogs,
} from "./database";
import {
  type EconomicActionSnapshot,
  replayEconomicBatteryAction,
} from "./dynamic-price-target";
import { recordEconomicDecision } from "./economic-decision-log";

test("diagnostic log pruning bounds age and count without deleting captured replay inputs", () => {
  const db = openDaemonDatabase(":memory:");
  try {
    const now = new Date("2026-12-08T12:00:00Z");
    const old = "2026-11-07T12:00:00.000Z";
    const fresh = "2026-12-08T11:00:00.000Z";
    for (const [message, loggedAt] of [
      ["old diagnostic 1", old],
      ["old diagnostic 2", old],
      ["exactly 30 days", "2026-11-08T12:00:00.000Z"],
      ["first fresh event", fresh],
      ["second fresh event", fresh],
      ["third fresh event", fresh],
    ]) {
      if (!message || !loggedAt) throw new Error("Missing test log");
      insertDaemonLog(db, {
        category: "strategy",
        level: "info",
        message,
        loggedAt,
      });
    }

    const startMs = Date.parse(old);
    const hour = 3_600_000;
    const snapshot: EconomicActionSnapshot = {
      version: 1,
      unavailableReason: null,
      projection: {
        startMs,
        endMs: startMs + 2 * hour,
        expiresAtMs: startMs + hour,
        maxStateAgeMs: 30_000,
        state: {
          observedAtMs: startMs,
          storedWh: 1000,
          capacityWh: 4000,
          reserveWh: 1000,
          maxChargeW: 2000,
          maxDischargeW: 1000,
          chargeEfficiency: 0.9,
          dischargeEfficiency: 0.9,
        },
        intervals: [
          {
            startMs,
            endMs: startMs + hour,
            loadW: 0,
            solarW: 0,
            importPricePerKwh: 0.1,
            exportPricePerKwh: 0.05,
          },
          {
            startMs: startMs + hour,
            endMs: startMs + 2 * hour,
            loadW: 1500,
            solarW: 0,
            importPricePerKwh: 0.4,
            exportPricePerKwh: 0.05,
          },
        ],
        kind: "charge",
        wearPerKwh: 0.025,
        marginPerKwh: 0.015,
      },
    };
    const assessment = replayEconomicBatteryAction(snapshot);
    expect(assessment.status).toBe("selected");
    recordEconomicDecision(db, {
      siteId: "home",
      batteryId: "battery-1",
      itemId: "import-1",
      triggerKind: "import-shortage",
      stage: "shadow",
      decidedAt: new Date(old),
      markerAt: old,
      observedAt: old,
      socPercent: 25,
      capacityWh: 4000,
      tariffGeneratedAt: old,
      forecastGeneratedAt: old,
      exportDeduction: 0.135,
      snapshot,
      assessment,
      outcome: "selected",
      reason: null,
    });

    expect(pruneDaemonLogs(db, now, { maxRows: 10, batchSize: 1 })).toBe(1);
    expect(pruneDaemonLogs(db, now, { maxRows: 10, batchSize: 10 })).toBe(1);
    expect(readDaemonLogs(db).map((row) => row.message)).toEqual([
      "exactly 30 days",
      "first fresh event",
      "second fresh event",
      "third fresh event",
    ]);

    expect(pruneDaemonLogs(db, now, { maxRows: 2, batchSize: 10 })).toBe(2);
    expect(pruneDaemonLogs(db, now, { maxRows: 2, batchSize: 10 })).toBe(0);
    expect(readDaemonLogs(db).map((row) => row.message)).toEqual([
      "second fresh event",
      "third fresh event",
    ]);
    const result = replayCapturedEconomicDecision(db, 1);
    expect(result.capture.snapshot).toEqual(snapshot);
    expect(result.replay).toEqual(assessment);
    expect(result.matches).toBe(true);
  } finally {
    db.close();
  }
});
