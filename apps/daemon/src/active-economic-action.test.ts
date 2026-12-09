import { expect, test } from "bun:test";
import {
  type BatteryStrategyRuntimeRecord,
  BatteryStrategyTriggerKind,
  type NormalizedBatteryInfo,
  createBatteryStrategyRuntime,
  createDefaultBatteryStrategyPlan,
  stringifyBatteryStrategyRuntime,
} from "@emsd/core";
import { replayCapturedEconomicDecision } from "../../../scripts/evaluate-dynamic-price-target";
import {
  openDaemonDatabase,
  readBatteryById,
  readBatteryPowerSamples,
  readP1MeterSamples,
  readSolarEnergyProviderSamples,
  readSolarForecastSamples,
  readCurrentDynamicPriceSamples,
  upsertDynamicPriceSnapshot,
  upsertWeatherForecast,
} from "./database";
import {
  estimateDynamicPriceTarget,
  estimateImportShortageDynamicTarget,
} from "./dynamic-price-target";
import { listEconomicDecisions } from "./economic-decision-log";
import { runScheduledStrategy } from "./index";
import {
  getStrategyTriggerAt,
  isItemAlreadyTriggeredToday,
} from "./strategy-scheduler";

const quarterMs = 15 * 60_000;
const dayMs = 24 * 3_600_000;

for (const trigger of [
  BatteryStrategyTriggerKind.ImportShortage,
  BatteryStrategyTriggerKind.ExportSurplus,
]) {
  const charging = trigger === BatteryStrategyTriggerKind.ImportShortage;
  for (const scenario of [
    "revision",
    "stall",
    "activation",
    "shadow",
  ] as const) {
    const stall = scenario === "stall";
    const activation = scenario === "activation";
    const shadow = scenario === "shadow";
    const startsInactive = activation || shadow;
    const hasMarker = stall || startsInactive;
    const sunsetIndex = charging && startsInactive ? 32 : 94;
    const sunshineIndex = charging && startsInactive ? 16 : 4;
    const reason = stall
      ? "it stalls without retriggering its marker"
      : `a ${charging ? "tariff" : "forecast"} revision removes the benefit`;
    test(shadow
      ? `${trigger} captures a disabled strategy in shadow without writes or marker consumption`
      : activation
        ? `${trigger} commands a projected partial action even when its legacy estimate skips`
        : `active ${trigger} restores self-consumption after ${reason}`, async () => {
      const db = openDaemonDatabase(":memory:");
      const originalFetch = globalThis.fetch;
      try {
        const now = new Date(new Date().getFullYear() + 1, 0, 15, 12);
        const nowMs = now.getTime();
        const stamp = now.toISOString();
        const direction = charging ? "charging" : "discharging";
        const soc = charging ? 25 : 100;
        const target = charging ? 29 : 96;
        const sample: NormalizedBatteryInfo = {
          capacityWh: 4000,
          currentW: charging ? -800 : 800,
          model: "test",
          name: "Battery",
          socPercent: soc,
          status: direction,
          strategyMode: "manual",
          manualState: direction,
          manualPowerW: 800,
          manualTargetSoc: target,
          manualChargeTargetSoc: charging ? target : null,
          manualDischargeTargetSoc: charging ? null : target,
        };
        const plan = createDefaultBatteryStrategyPlan(
          {
            ...sample,
            strategyMode: "self-consumption",
            manualState: null,
          },
          10,
        ).map((item) => ({
          ...item,
          enabled:
            item.kind === "default" ||
            (!shadow && item.triggerKind === trigger) ||
            (stall &&
              (item.triggerKind === BatteryStrategyTriggerKind.ImportShortage ||
                item.triggerKind === BatteryStrategyTriggerKind.ExportSurplus)),
        }));
        const item = plan.find((entry) => entry.triggerKind === trigger);
        if (!item) throw new Error("Missing built-in test item");
        const runtime: BatteryStrategyRuntimeRecord = {
          ...createBatteryStrategyRuntime(),
          activeItemId: item.id,
          activeStartedAt: stamp,
          activeObservedAt: stall ? null : stamp,
          activeStartSocPercent: soc,
          activeTargetSocPercent: target,
          activeResolvedManualState: direction,
          activeExpiresAt: new Date(nowMs + quarterMs).toISOString(),
          economicActionWindowUntil: stall
            ? new Date(nowMs + quarterMs).toISOString()
            : null,
          lastTriggeredAtByItemId: { [item.id]: stamp },
        };

        db.query(
          "INSERT INTO sites (id, name, created_at, updated_at) VALUES ('site-1', 'House', ?1, ?1)",
        ).run(stamp);
        db.query(`INSERT INTO batteries (
        id, site_id, name, plugin, model, ip_address, enabled, connected, status,
        strategy_mode, manual_state, manual_target_soc, strategy_plan_json, strategy_runtime_json, updated_at
      ) VALUES ('battery-1', 'site-1', 'Battery', 'indevolt-battery', 'test', '192.0.2.1', 1, 1, ?1,
        ?2, ?3, ?4, ?5, ?6, ?7)`).run(
          startsInactive ? "idle" : direction,
          startsInactive ? "self-consumption" : "manual",
          startsInactive ? null : direction,
          startsInactive ? null : target,
          JSON.stringify(plan),
          stringifyBatteryStrategyRuntime(
            startsInactive ? createBatteryStrategyRuntime() : runtime,
          ),
          stamp,
        );
        db.query(
          "INSERT INTO price_sources (id, site_id, name, provider, export_deduction, updated_at) VALUES ('source-1', 'site-1', 'Tibber', 'tibber', 0.135, ?1)",
        ).run(stamp);

        const putPrices = (revised: boolean) =>
          upsertDynamicPriceSnapshot(db, "site-1", {
            currency: "EUR",
            exportDeduction: 0.135,
            generatedAt: stamp,
            points: Array.from(
              { length: hasMarker ? 108 : 96 },
              (_, offset) => {
                const index = offset - (hasMarker ? 12 : 0);
                const importPrice = charging
                  ? index === 0 && !revised
                    ? 0.1
                    : hasMarker && Math.abs(index) === 9
                      ? 0.7
                      : 0.4
                  : index === 0
                    ? 0.3
                    : startsInactive && index === 76
                      ? 0.5
                      : 0.1;
                return {
                  currency: "EUR",
                  importPrice,
                  startsAt: new Date(nowMs + index * quarterMs).toISOString(),
                };
              },
            ),
            provider: "tibber",
            providerLabel: "Tibber",
            siteId: "site-1",
            sourceId: "source-1",
            sourceName: "Tibber",
            sourceUpdatedAt: stamp,
          });
        const putForecast = (sunny: boolean) =>
          upsertWeatherForecast(db, "site-1", {
            generatedAt: stamp,
            hours: 24,
            location: "Test",
            metricLabel: "Irradiance",
            periodMinutes: 15,
            points: Array.from({ length: 96 }, (_, index) => {
              const irradiance =
                sunny && index >= sunshineIndex && index < sunsetIndex
                  ? 700
                  : 0;
              return {
                airTempC: null,
                cloudOpacityPercent: null,
                ghiWm2: irradiance,
                period: "PT15M",
                periodEnd: new Date(
                  nowMs + (index + 1) * quarterMs,
                ).toISOString(),
                value: irradiance,
              };
            }),
            provider: "open-meteo",
            providerLabel: "Open-Meteo",
            sourceId: null,
            sourceName: "Test",
            unitLabel: "W/m²",
          });

        db.transaction(() => {
          for (let time = nowMs - 3 * dayMs; time < nowMs; time += quarterMs) {
            const at = new Date(time).toISOString();
            db.query(
              "INSERT INTO battery_power_samples (site_id, battery_id, period_start, observed_at, power_w, soc_percent) VALUES ('site-1', 'battery-1', ?1, ?1, 0, 25)",
            ).run(at);
            db.query(
              "INSERT INTO p1_meter_samples (site_id, meter_id, period_start, observed_at, power_w) VALUES ('site-1', 'meter-1', ?1, ?1, ?2)",
            ).run(at, charging ? (startsInactive ? -3500 : 500) : -4000);
            db.query(
              "INSERT INTO solar_energy_provider_samples VALUES ('site-1', 'solar-1', ?1, ?1, ?2, 1)",
            ).run(at, charging && !startsInactive ? 0 : 4000);
            if (!charging || startsInactive) {
              const localOffset = (time - nowMs + 3 * dayMs) % dayMs;
              const irradiance =
                localOffset >= sunshineIndex * quarterMs &&
                localOffset < sunsetIndex * quarterMs
                  ? 700
                  : 0;
              db.query(
                "INSERT INTO solar_forecast_samples VALUES ('site-1', ?1, ?1, ?2, ?2, NULL, NULL)",
              ).run(at, irradiance);
            }
          }
        })();
        putPrices(false);
        putForecast(!charging || startsInactive);

        const writes: unknown[] = [];
        globalThis.fetch = (async (input: string | URL | Request) => {
          const config = new URL(String(input)).searchParams.get("config");
          writes.push(JSON.parse(config ?? "null"));
          return Response.json({ result: true });
        }) as typeof fetch;
        const readBattery = () => {
          const battery = readBatteryById(db, "site-1", "battery-1");
          if (!battery) throw new Error("Missing test battery");
          return battery;
        };

        if (startsInactive) {
          const freshSample: NormalizedBatteryInfo = {
            ...sample,
            strategyMode: "self-consumption",
            status: "idle",
            manualState: null,
            currentW: 0,
          };
          const battery = readBattery();
          if (shadow) {
            expect(item.enabled).toBe(false);
            await runScheduledStrategy(
              db,
              battery,
              {
                ...freshSample,
                strategyMode: "manual",
              },
              now,
              now,
              false,
              "shadow",
            );
            expect(listEconomicDecisions(db, "site-1")).toEqual([]);

            await runScheduledStrategy(
              db,
              battery,
              freshSample,
              now,
              now,
              false,
              "shadow",
            );
            const later = new Date(nowMs + 5000);
            await runScheduledStrategy(
              db,
              readBattery(),
              freshSample,
              later,
              later,
              false,
              "shadow",
            );
            await runScheduledStrategy(
              db,
              readBattery(),
              freshSample,
              later,
              later,
              false,
            );
            expect(writes).toEqual([]);
            expect(readBattery()).toEqual(battery);
            const captures = listEconomicDecisions(db, "site-1");
            const markerCaptures = captures.filter(
              (capture) => capture.markerAt !== null,
            );
            expect(markerCaptures).toMatchObject([
              {
                triggerKind: trigger,
                stage: "shadow",
                outcome: "selected",
                markerAt: stamp,
                assessment: { targetPercent: charging ? 29 : 95 },
              },
            ]);
            expect(listEconomicDecisions(db, "site-1", "shadow", true)).toEqual(
              markerCaptures,
            );
            const capture = markerCaptures[0];
            if (!capture) throw new Error("Missing shadow capture");
            expect(replayCapturedEconomicDecision(db, capture.id).matches).toBe(
              true,
            );
            const expiredQuarter = new Date(nowMs + quarterMs);
            await runScheduledStrategy(
              db,
              battery,
              freshSample,
              expiredQuarter,
              expiredQuarter,
              false,
              "shadow",
            );
            expect(listEconomicDecisions(db, "site-1")).toContainEqual(
              expect.objectContaining({
                triggerKind: trigger,
                decidedAt: expiredQuarter.toISOString(),
                markerAt: null,
                reason: "No eligible tariff marker this quarter.",
              }),
            );
            db.exec("DELETE FROM price_snapshots");
            const nextQuarter = new Date(nowMs + 2 * quarterMs);
            await runScheduledStrategy(
              db,
              battery,
              freshSample,
              nextQuarter,
              nextQuarter,
              false,
              "shadow",
            );
            await runScheduledStrategy(
              db,
              battery,
              freshSample,
              nextQuarter,
              nextQuarter,
              false,
              "shadow",
            );

            const checks = listEconomicDecisions(db, "site-1").filter(
              (entry) =>
                entry.markerAt === null &&
                entry.decidedAt === nextQuarter.toISOString(),
            );
            expect(checks).toHaveLength(2);
            for (const check of checks) {
              expect(check).toMatchObject({
                stage: "shadow",
                outcome: "skip",
                occurrences: 1,
                reason: "No current-source tariff covers this quarter.",
                snapshot: null,
                tariffCoverage: { bucketCount: 0, coversCurrentQuarter: false },
              });
            }
            expect(writes).toEqual([]);
            expect(readBattery()).toEqual(battery);
            return;
          }
          const inputs = {
            battery,
            batteryPowerSamples: readBatteryPowerSamples(db, "site-1"),
            dynamicPriceSamples: readCurrentDynamicPriceSamples(db, "site-1"),
            now,
            p1MeterSamples: readP1MeterSamples(db, "site-1"),
            sample: freshSample,
            solarEnergyProviderSamples: readSolarEnergyProviderSamples(
              db,
              "site-1",
            ),
            solarForecastSamples: readSolarForecastSamples(db, "site-1"),
          };
          expect(
            getStrategyTriggerAt({
              item,
              now,
              dynamicPriceSamples: inputs.dynamicPriceSamples,
            })?.toISOString(),
          ).toBe(stamp);
          const legacy = charging
            ? estimateImportShortageDynamicTarget({
                ...inputs,
                lowPriceMarkerTime: now,
              })
            : estimateDynamicPriceTarget({
                ...inputs,
                item,
                items: plan,
                normalizedImportExportSpread: 0.135,
              });
          expect(legacy.skipReason).toContain(
            charging
              ? "current charge already meets import-shortage target"
              : "next morning high-price marker",
          );

          await runScheduledStrategy(db, battery, freshSample, now, now, false);

          const expected = charging ? 29 : 95;
          expect(writes.at(-1)).toMatchObject({ t: 47017, v: [expected] });
          expect(readBattery().strategyRuntime).toMatchObject({
            activeTargetSocPercent: expected,
            activeResolvedManualState: direction,
          });
          const decision = listEconomicDecisions(db, "site-1").find(
            (record) => record.outcome === "selected",
          );
          expect(decision?.snapshot?.projection?.limitPercent).toBeUndefined();
          expect(decision?.assessment).toMatchObject({
            status: "selected",
            targetPercent: expected,
          });
          return;
        }

        await runScheduledStrategy(db, readBattery(), sample, now, now, false);
        expect(writes).toEqual([]);
        expect(
          readBattery().strategyRuntime.activeEconomicInputRevision,
        ).toEqual(expect.any(String));

        const pointAt = (minutes: number) => new Date(nowMs + minutes * 60_000);
        if (stall) {
          const progress = { ...sample, socPercent: soc + (charging ? 1 : -1) };
          await runScheduledStrategy(
            db,
            readBattery(),
            progress,
            pointAt(2),
            pointAt(2),
            false,
          );
          expect(readBattery().strategyRuntime).toMatchObject({
            activeObservedAt: stamp,
            activeLastProgressAt: pointAt(2).toISOString(),
            activeProgressSocPercent: progress.socPercent,
          });
          const jitter = {
            ...sample,
            socPercent: progress.socPercent + (charging ? 0.4 : -0.4),
          };
          await runScheduledStrategy(
            db,
            readBattery(),
            jitter,
            pointAt(11),
            pointAt(11),
            false,
          );
          expect(writes).toEqual([]);
          expect(readBattery().strategyRuntime.activeLastProgressAt).toBe(
            pointAt(2).toISOString(),
          );
          await runScheduledStrategy(
            db,
            readBattery(),
            progress,
            pointAt(12),
            pointAt(12),
            false,
          );
        } else {
          const approved = listEconomicDecisions(db, "site-1").find(
            (record) => record.outcome === "keep",
          );
          if (!approved) throw new Error("Missing captured economic approval");
          if (charging) putPrices(true);
          else putForecast(false);

          await runScheduledStrategy(
            db,
            readBattery(),
            sample,
            now,
            now,
            false,
          );
          const stopped = listEconomicDecisions(db, "site-1").find(
            (record) => record.outcome === "stop",
          );
          if (!stopped) throw new Error("Missing captured economic rejection");

          const saved = replayCapturedEconomicDecision(db, approved.id);
          const revised = replayCapturedEconomicDecision(db, stopped.id);
          expect(saved).toMatchObject({
            matches: true,
            replay: { status: "selected", targetPercent: target },
          });
          expect(revised).toMatchObject({
            matches: true,
            replay: { status: "no-action" },
          });
          if (charging) {
            expect(
              saved.capture.snapshot?.projection?.intervals[0]
                ?.importPricePerKwh,
            ).toBe(0.1);
            expect(
              revised.capture.snapshot?.projection?.intervals[0]
                ?.importPricePerKwh,
            ).toBe(0.4);
          } else {
            expect(
              saved.capture.snapshot?.projection?.intervals[12]?.solarW,
            ).toBeGreaterThan(0);
            expect(
              revised.capture.snapshot?.projection?.intervals[12]?.solarW,
            ).toBe(0);
          }
        }

        expect(writes).toEqual([{ f: 16, t: 47005, v: [1] }]);
        expect(readBattery()).toMatchObject({
          strategyMode: "self-consumption",
          manualState: null,
          strategyRuntime: {
            activeItemId: null,
            activeEconomicInputRevision: null,
            activeLastProgressAt: null,
            activeProgressSocPercent: null,
            lastTriggeredAtByItemId: { [item.id]: stamp },
          },
        });
        if (stall) {
          const afterStop = pointAt(13);
          const marker = getStrategyTriggerAt({
            item,
            now: afterStop,
            dynamicPriceSamples: readCurrentDynamicPriceSamples(db, "site-1"),
          });
          expect(marker?.toISOString()).toBe(stamp);
          if (!marker) throw new Error("Missing test marker");
          expect(
            isItemAlreadyTriggeredToday({
              itemId: item.id,
              triggerAt: marker,
              runtime: readBattery().strategyRuntime,
            }),
          ).toBe(true);
          await runScheduledStrategy(
            db,
            readBattery(),
            sample,
            afterStop,
            afterStop,
            false,
          );
          const competitor = charging
            ? BatteryStrategyTriggerKind.ExportSurplus
            : BatteryStrategyTriggerKind.ImportShortage;
          expect(listEconomicDecisions(db, "site-1")).toContainEqual(
            expect.objectContaining({
              triggerKind: competitor,
              outcome: "retry",
              reason: "Battery economic action window reserved.",
            }),
          );
          expect(writes).toHaveLength(1);
        }
      } finally {
        globalThis.fetch = originalFetch;
        db.close();
      }
    });
  }
}
