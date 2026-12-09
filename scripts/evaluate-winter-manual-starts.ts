import { Database } from "bun:sqlite";
import {
  readBatteries,
  readBatteryPowerSamples,
  readDynamicPriceSamples,
  readDynamicPriceSources,
  readManagedDeviceTelemetry,
  readP1MeterSamples,
  readSolarEnergyProviderSamples,
  readSolarForecastSamples,
} from "../apps/daemon/src/database";
import { prepareEconomicBatteryAction } from "../apps/daemon/src/dynamic-price-target";
import {
  planWinterReplayCharge,
  winterReplayPolicies,
} from "../apps/daemon/src/winter-replay-planner";
import {
  compareBatteryProjections,
  getDatabasePath,
} from "../packages/core/src/index";

const [batteryId, from, to] = process.argv.slice(2);
if (!batteryId || !from || !to || !(Date.parse(to) > Date.parse(from))) {
  throw new Error(
    "Usage: TZ=Europe/Amsterdam bun scripts/evaluate-winter-manual-starts.ts BATTERY_ID FROM_ISO TO_ISO",
  );
}

const db = new Database(getDatabasePath(), { readonly: true });
try {
  const battery = readBatteries(db).find((item) => item.id === batteryId);
  if (!battery) throw new Error(`Unknown battery ${batteryId}`);
  const site = battery.siteId;
  const capacityWh =
    readManagedDeviceTelemetry(db).find((item) => item.deviceId === batteryId)
      ?.capacityWh ?? null;
  const exportDeduction =
    readDynamicPriceSources(db).find((item) => item.siteId === site)
      ?.exportDeduction ?? null;
  const prices = readDynamicPriceSamples(db, site);
  const weather = readSolarForecastSamples(db, site);
  const batteryPowerSamples = readBatteryPowerSamples(db, site);
  const p1MeterSamples = readP1MeterSamples(db, site);
  const solarEnergyProviderSamples = readSolarEnergyProviderSamples(db, site);
  const starts = db
    .query<{ started_at: string }, [string, string, string]>(
      `SELECT started_at FROM battery_strategy_history WHERE battery_id = ?1
      AND source = 'manual' AND manual_state = 'charging' AND started_at >= ?2
      AND started_at < ?3 ORDER BY started_at`,
    )
    .all(batteryId, new Date(from).toISOString(), new Date(to).toISOString());
  console.error(
    "HINDSIGHT: retained forecast/rates, current settings/capacity, latest pre-start SoC, assumed local-day publication. Policies share a modeled forecast, not measured outcomes.",
  );
  for (const row of starts) {
    const now = new Date(Date.parse(row.started_at) - 1);
    if (now.getHours() >= 5 && now.getHours() < 22) continue;
    const startMs = now.getTime();
    const quarter = Math.floor(startMs / 900_000) * 900_000;
    const stamp = now.toISOString();
    const knownUntil = new Date(now);
    knownUntil.setHours(now.getHours() >= 22 ? 48 : 24, 0, 0, 0);
    const state = batteryPowerSamples
      .filter(
        (sample) =>
          sample.batteryId === batteryId &&
          sample.observedAt <= stamp &&
          sample.socPercent !== null,
      )
      .at(-1);
    if (!state || startMs - Date.parse(state.observedAt) > 7_200_000) {
      console.log(
        JSON.stringify({
          start: row.started_at,
          unavailable: "no pre-start SoC within two hours",
        }),
      );
      continue;
    }
    const snapshot = prepareEconomicBatteryAction({
      battery,
      now,
      observedAt: now,
      expiresAt: new Date(quarter + 900_000),
      exportDeduction,
      kind: "charge",
      sample: {
        ...battery,
        capacityWh,
        socPercent: state.socPercent,
        currentW: null,
      },
      batteryPowerSamples,
      p1MeterSamples,
      solarEnergyProviderSamples,
      dynamicPriceSamples: prices
        .filter((sample) => Date.parse(sample.periodStart) < +knownUntil)
        .map((sample) => ({ ...sample, generatedAt: stamp })),
      solarForecastSamples: weather.map((sample) =>
        Date.parse(sample.periodStart) >= quarter
          ? { ...sample, generatedAt: stamp }
          : sample,
      ),
    });
    const projection = snapshot.projection;
    if (!projection || snapshot.unavailableReason) {
      console.log(
        JSON.stringify({
          start: row.started_at,
          unavailable: snapshot.unavailableReason,
        }),
      );
      continue;
    }
    const results = winterReplayPolicies.map((policy) => {
      const plan = planWinterReplayCharge(projection, policy);
      const baseline = compareBatteryProjections({
        ...projection,
        action: null,
      });
      if (baseline.status !== "available")
        return { policy, unavailable: baseline.reason };
      const path = plan
        ? compareBatteryProjections({
            ...projection,
            startMs: plan.startMs,
            action: plan.action,
            state: {
              ...projection.state,
              observedAtMs: plan.startMs,
              storedWh:
                baseline.baseline.steps.find(
                  (step) => step.endMs === plan.startMs,
                )?.storedWh ?? projection.state.storedWh,
            },
          })
        : baseline;
      if (path.status !== "available")
        return { policy, unavailable: path.reason };
      const steps = plan
        ? [
            ...baseline.baseline.steps.filter(
              (step) => step.endMs <= plan.startMs,
            ),
            ...path.candidate.steps,
          ]
        : path.candidate.steps;
      const peak = [...projection.intervals].sort(
        (a, b) =>
          (b.importPricePerKwh ?? Number.NEGATIVE_INFINITY) -
          (a.importPricePerKwh ?? Number.NEGATIVE_INFINITY),
      )[0];
      const peakWh =
        steps.find((step) => step.endMs === peak?.startMs)?.storedWh ??
        projection.state.storedWh;
      const { capacityWh, chargeEfficiency, dischargeEfficiency } =
        projection.state;
      const throughputWh = steps.reduce(
        (total, step) =>
          total +
          step.chargedWh / chargeEfficiency +
          step.dischargedWh * dischargeEfficiency,
        0,
      );
      const bill = steps.reduce((total, step) => total + step.billCost, 0);
      const wear = (throughputWh / 2000) * projection.wearPerKwh;
      return {
        policy,
        bill,
        wear,
        costAfterWear: bill + wear,
        throughputWh,
        minimumSoc: steps.reduce(
          (minimum, step) =>
            Math.min(minimum, (step.storedWh / capacityWh) * 100),
          state.socPercent ?? 100,
        ),
        benefitAfterWearAndMargin: plan?.benefit ?? 0,
        chargeAt: plan ? new Date(plan.startMs).toISOString() : null,
        releaseAt: plan?.action.holdUntilMs
          ? new Date(plan.action.holdUntilMs).toISOString()
          : null,
        targetSoc: plan
          ? (plan.action.targetWh / projection.state.capacityWh) * 100
          : null,
        peakSoc: (peakWh / projection.state.capacityWh) * 100,
        endSoc: (path.candidate.storedWh / projection.state.capacityWh) * 100,
      };
    });
    console.log(
      JSON.stringify({
        start: row.started_at,
        startingSoc: state.socPercent,
        startingSocAgeMinutes:
          (startMs - Date.parse(state.observedAt)) / 60_000,
        results,
      }),
    );
  }
} finally {
  db.close();
}
