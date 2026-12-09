import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openDaemonDatabase,
  upsertBatteryStrategyHistoryState,
} from "../apps/daemon/src/database";
import {
  type EconomicActionSnapshot,
  replayEconomicBatteryAction,
} from "../apps/daemon/src/dynamic-price-target";
import { recordEconomicDecision } from "../apps/daemon/src/economic-decision-log";
import { evaluateBatteryShadow } from "./evaluate-battery-shadow";

const minute = 60_000;
const t =
  Math.floor(Date.now() / (15 * minute)) * 15 * minute - 24 * 60 * minute;
const at = (offset: number) => new Date(t + offset * minute).toISOString();

for (const kind of ["charge", "discharge"] as const) {
  test(`shadow ${kind} uses captured tariffs and compares only covered observations`, () => {
    const dir = mkdtempSync(join(tmpdir(), "emsd-shadow-test-"));
    const path = join(dir, "shadow.sqlite");
    const writer = openDaemonDatabase(path);
    const db = new Database(path, { readonly: true });
    try {
      const capacityWh = 4000;
      const charging = kind === "charge";
      const storedWh = charging ? 1000 : capacityWh;
      const snapshot: EconomicActionSnapshot = {
        version: 1,
        unavailableReason: null,
        projection: {
          startMs: t + 5 * minute,
          endMs: t + 30 * minute,
          expiresAtMs: t + 15 * minute,
          maxStateAgeMs: 30_000,
          state: {
            observedAtMs: t + 5 * minute,
            storedWh,
            capacityWh,
            reserveWh: 1000,
            maxChargeW: 4000,
            maxDischargeW: 1200,
            chargeEfficiency: 0.9,
            dischargeEfficiency: 0.9,
          },
          intervals: [
            {
              startMs: t,
              endMs: t + 15 * minute,
              loadW: 0,
              solarW: 0,
              importPricePerKwh: 0.2,
              exportPricePerKwh: 0.18,
            },
            {
              startMs: t + 15 * minute,
              endMs: t + 30 * minute,
              loadW: charging ? 1500 : 0,
              solarW: charging ? 0 : 3500,
              importPricePerKwh: 0.4,
              exportPricePerKwh: 0.08,
            },
          ],
          kind,
          wearPerKwh: 0.025,
          marginPerKwh: 0.015,
        },
      };
      const assessment = replayEconomicBatteryAction(snapshot);
      expect(assessment.status).toBe("selected");
      recordEconomicDecision(writer, {
        snapshot,
        assessment,
        outcome: "selected",
        reason: null,
        siteId: "home",
        batteryId: "battery-1",
        itemId: "item-1",
        triggerKind: charging ? "import-shortage" : "export-surplus",
        stage: "activation",
        decidedAt: new Date(at(5)),
        markerAt: at(0),
        observedAt: at(5),
        tariffGeneratedAt: at(-60),
        forecastGeneratedAt: at(-60),
        exportDeduction: 0.135,
        socPercent: storedWh / 40,
        capacityWh,
      });
      writer
        .query(
          "INSERT INTO sites (id, name, created_at, updated_at) VALUES ('home', 'Home', ?1, ?1)",
        )
        .run(at(0));
      for (const [period, observed, gridW, batteryW, soc] of [
        [0, 14, 600, -300, charging ? 30 : 98],
        [15, 29, -400, 20, charging ? 24 : 96],
      ] as const) {
        writer
          .query(
            "INSERT INTO p1_meter_samples (site_id, meter_id, period_start, observed_at, power_w) VALUES ('home', 'p1', ?1, ?2, ?3)",
          )
          .run(at(period), at(observed), gridW);
        writer
          .query(
            "INSERT INTO battery_power_samples (site_id, battery_id, period_start, observed_at, power_w, soc_percent) VALUES ('home', 'battery-1', ?1, ?2, ?3, ?4)",
          )
          .run(at(period), at(observed), batteryW, soc);
        writer
          .query("INSERT INTO price_samples VALUES ('home', ?1, ?2, 'EUR', 8)")
          .run(at(period), at(31));
      }
      upsertBatteryStrategyHistoryState(writer, {
        siteId: "home",
        batteryId: "battery-1",
        activeItemId: null,
        displayLabel: charging ? "Self-consumption" : "Discharge",
        displayState: charging ? "self-consumption" : "discharge",
        startedAt: at(0),
        observedAt: at(30),
        endedAt: null,
        strategyMode: charging ? "self-consumption" : "manual",
        manualState: charging ? null : "discharging",
        source: charging ? "automatic" : "manual",
      });

      expect(evaluateBatteryShadow(db, 1, new Date(at(10)))).toMatchObject({
        status: "unavailable",
        reason: "No captured interval has ended yet.",
      });
      const report = evaluateBatteryShadow(db, 1, new Date(at(31)));
      if (report.status !== "complete") throw new Error(JSON.stringify(report));

      expect(report.observedMode).toBe(charging ? "self-consumption" : "mixed");
      expect(report.reserveSocPercent).toBe(25);
      expect(report.observed.gridImportWh).toBeCloseTo(100);
      expect(report.observed.gridExportWh).toBeCloseTo(100);
      expect(report.observed.batteryThroughputWh).toBeCloseTo(55);
      expect(report.observed.billCostEur).toBeCloseTo(0.012);
      expect(report.observed.minimumSocPercent).toBe(charging ? 24 : 96);
      expect(report.observed.endSocPercent).toBe(
        report.observed.minimumSocPercent,
      );
      expect(report.candidate?.billCostEur).toBeLessThan(
        report.baseline.billCostEur,
      );

      if (charging) {
        const run = Bun.spawnSync(
          [
            process.execPath,
            "run",
            new URL("./evaluate-dynamic-price-target.ts", import.meta.url)
              .pathname,
            "--shadow-decision=1",
          ],
          { env: { ...process.env, EMSD_DB_PATH: path } },
        );
        const output = run.stdout.toString();
        expect(run.exitCode).toBe(0);
        expect(output).toContain("Projected self-consumption");
        expect(output).toContain("Projected candidate");
        expect(output).toContain("0.012");
        expect(output).toContain("not measured savings");
      }

      writer
        .query("DELETE FROM p1_meter_samples WHERE period_start = ?1")
        .run(at(15));
      const partial = evaluateBatteryShadow(db, 1, new Date(at(31)));
      expect(partial).toMatchObject({
        status: "partial",
        endMs: t + 15 * minute,
        gapAtMs: t + 15 * minute,
        observed: { gridImportWh: 100, gridExportWh: 0 },
      });

      writer
        .query(`
        UPDATE p1_meter_samples SET covered_ms = 900000,
          positive_watt_ms = 180 * 3600000, negative_watt_ms = 30 * 3600000
        WHERE period_start = ?1
      `)
        .run(at(0));
      writer
        .query(`
        UPDATE battery_power_samples SET covered_ms = 900000,
          positive_watt_ms = 15 * 3600000, negative_watt_ms = 90 * 3600000
        WHERE period_start = ?1
      `)
        .run(at(0));
      const directional = evaluateBatteryShadow(db, 1, new Date(at(31)));
      expect(directional).toMatchObject({
        status: "partial",
        observed: {
          gridImportWh: 120,
          gridExportWh: 20,
          batteryThroughputWh: 70,
        },
      });
    } finally {
      db.close();
      writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
