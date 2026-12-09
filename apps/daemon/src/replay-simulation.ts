import {
  type BatteryPowerSampleRecord,
  type BatteryProjectionAction,
  type BatteryProjectionInterval,
  type BatteryRecord,
  type DynamicPriceSnapshotRecord,
  type ManagedDeviceTelemetryRecord,
  type MeterRecord,
  type P1MeterSampleRecord,
  type SolarEnergyProviderRecord,
  type SolarEnergyProviderSampleRecord,
  type SolarForecastSampleRecord,
  type WeatherForecastRecord,
  buildHouseLoadHistorySeries,
  compareBatteryProjections,
} from "@emsd/core";
import {
  prepareEconomicBatteryAction,
  replayEconomicBatteryAction,
} from "./dynamic-price-target";
import type { readReplayMonth } from "./replay-archive";
import {
  getProjectedEconomicActionExpiry,
  getProjectedEconomicActionKind,
  getStrategyTriggerAt,
  isItemAlreadyTriggeredToday,
} from "./strategy-scheduler";
import {
  canContinueWinterReplayCharge,
  planWinterReplayCharge,
  winterReplayPolicies,
} from "./winter-replay-planner";

type ReplayEvent = ReturnType<typeof readReplayMonth> extends Iterable<
  infer Event
>
  ? Event
  : never;
type SampleRow = {
  site_id: string;
  period_start: string;
  observed_at: string;
  power_w: number | null;
  covered_ms?: number;
  sample_count?: number;
};
type Frame = {
  version: 1;
  quarterStart: string;
  batteries: BatteryRecord[];
  meters: MeterRecord[];
  solarProviders: SolarEnergyProviderRecord[];
  telemetry: ManagedDeviceTelemetryRecord[];
  priceSources: {
    id: string;
    siteId: string;
    updatedAt: string;
    provider: DynamicPriceSnapshotRecord["provider"];
    exportDeduction: number;
  }[];
  completedInterval: {
    periodStart: string;
    meter: (SampleRow & { meter_id: string })[];
    battery: (SampleRow & { battery_id: string; soc_percent: number | null })[];
    solar: (SampleRow & { provider_id: string })[];
  };
};
const quarterMs = 900_000;
const dayMs = 86_400_000;

function samplesForFrame(frame: Frame, battery: BatteryRecord) {
  const { meter, battery: power, solar } = frame.completedInterval;
  const valid = (row: SampleRow) =>
    row.site_id === battery.siteId &&
    row.period_start === frame.completedInterval.periodStart &&
    Number.isFinite(row.power_w) &&
    (row.covered_ms === undefined || row.covered_ms >= quarterMs * 0.8);
  const fields = (row: SampleRow) => ({
    siteId: row.site_id,
    periodStart: row.period_start,
    observedAt: row.observed_at,
    powerW: row.power_w,
  });
  const meters = frame.meters.filter(
    (item) => item.enabled && item.siteId === battery.siteId,
  );
  const providers = frame.solarProviders.filter(
    (item) => item.enabled && item.siteId === battery.siteId,
  );
  const p1MeterSamples: P1MeterSampleRecord[] = meter
    .filter(
      (row) => valid(row) && meters.some((item) => item.id === row.meter_id),
    )
    .map((row) => ({ ...fields(row), meterId: row.meter_id }));
  const batteryPowerSamples: BatteryPowerSampleRecord[] = power
    .filter((row) => valid(row) && row.battery_id === battery.id)
    .map((row) => ({
      ...fields(row),
      batteryId: row.battery_id,
      socPercent: row.soc_percent,
    }));
  const solarEnergyProviderSamples: SolarEnergyProviderSampleRecord[] = solar
    .filter(
      (row) =>
        valid(row) &&
        providers.some((item) => item.id === row.provider_id) &&
        (row.sample_count ?? 0) >= 2 &&
        Date.parse(row.observed_at) >=
          Date.parse(row.period_start) + quarterMs - 30_000,
    )
    .map((row) => ({ ...fields(row), providerId: row.provider_id }));
  const complete =
    meters.length === 1 &&
    p1MeterSamples.length === 1 &&
    batteryPowerSamples.length === 1 &&
    providers.length > 0 &&
    providers.length === solarEnergyProviderSamples.length &&
    frame.batteries.filter((item) => item.siteId === battery.siteId).length ===
      1;
  return {
    complete,
    p1MeterSamples,
    batteryPowerSamples,
    solarEnergyProviderSamples,
  };
}

export function simulateReplayArchive(input: {
  events: Iterable<ReplayEvent>;
  startMs: number;
  endMs: number;
  batteryId: string;
  manualWindows?: readonly { startMs: number; endMs: number }[];
}) {
  const frames: { at: number; frame: Frame }[] = [];
  const prices = new Map<string, DynamicPriceSnapshotRecord>();
  const forecasts = new Map<string, WeatherForecastRecord>();
  const pastForecast = new Map<string, SolarForecastSampleRecord>();
  const outcomes = new Map<string, { loadW: number; solarW: number }>();
  const events = [...input.events].sort(
    (a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt),
  );
  for (const event of events) {
    if (event.kind !== "quarter") continue;
    const frame = event.payload as Frame;
    if (frame.version !== 1) continue;
    const battery = frame.batteries.find((item) => item.id === input.batteryId);
    if (!battery) continue;
    const samples = samplesForFrame(frame, battery);
    if (samples.complete) {
      const load = buildHouseLoadHistorySeries(samples)[0];
      if (load?.value != null)
        outcomes.set(load.periodStart, {
          loadW: load.value,
          solarW: samples.solarEnergyProviderSamples.reduce(
            (sum, item) => sum + (item.powerW ?? 0),
            0,
          ),
        });
    }
    frames.push({ at: Date.parse(event.observedAt), frame });
  }

  const policies = winterReplayPolicies.map((name) => ({
    name,
    storedWh: null as number | null,
    action: null as BatteryProjectionAction | null,
    bill: 0,
    wear: 0,
    throughputWh: 0,
    importWh: 0,
    exportWh: 0,
    solarSpillWh: 0,
    minimumSoc: null as number | null,
    starts: 0,
    belowReserveMs: 0,
    socAtHighestRate: null as number | null,
    terminalDifferenceWh: 0,
  }));
  const [baseline] = policies;
  if (!baseline) throw new Error("Missing self-consumption policy");
  let nextEvent = 0;
  let nextFrame = 0;
  let coveredMs = 0;
  let segments = 0;
  let segmentEnd: number | null = null;
  let previousStateKey: string | null = null;
  let previousRevision: string | null = null;
  let highestRate = Number.NEGATIVE_INFINITY;
  let coverageCursor = input.startMs;
  const gaps: { start: string; end: string; reason: string }[] = [];
  const gap = (start: number, end: number, reason: string) => {
    if (end <= start) return;
    const previous = gaps.at(-1);
    const from = new Date(start).toISOString();
    const until = new Date(end).toISOString();
    if (previous?.end === from && previous.reason === reason)
      previous.end = until;
    else gaps.push({ start: from, end: until, reason });
  };
  const observations: {
    start: string;
    observedSoc: number | null;
    publishedQuarters: number;
    economicAssessment: string;
    economicItems: {
      itemId: string;
      kind: string;
      marker: string | null;
      assessment: string;
    }[];
  }[] = [];
  let history: ReturnType<typeof samplesForFrame>[] = [];

  for (const { at, frame } of frames) {
    const next = frames[++nextFrame];
    if (at >= input.endMs) break;
    const battery = frame.batteries.find((item) => item.id === input.batteryId);
    if (!battery) continue;
    for (
      let event = events[nextEvent];
      event && Date.parse(event.observedAt) <= at;
      event = events[++nextEvent]
    ) {
      if (event.kind === "prices") {
        const { siteId, snapshot } = event.payload as {
          siteId: string;
          snapshot: DynamicPriceSnapshotRecord;
        };
        prices.set(siteId, snapshot);
      }
      if (event.kind === "weather") {
        const { siteId, snapshot } = event.payload as {
          siteId: string;
          snapshot: WeatherForecastRecord;
        };
        forecasts.set(siteId, snapshot);
        if (siteId !== battery.siteId) continue;
        for (const point of snapshot.points) {
          const time =
            Date.parse(point.periodEnd) - snapshot.periodMinutes * 60_000;
          if (!Number.isFinite(time)) continue;
          const periodStart = new Date(time).toISOString();
          pastForecast.set(periodStart, {
            siteId,
            periodStart,
            generatedAt: snapshot.generatedAt,
            value: point.value,
            ghiWm2: point.ghiWm2,
            airTempC: point.airTempC,
            cloudOpacityPercent: point.cloudOpacityPercent,
          });
        }
      }
    }
    const samples = samplesForFrame(frame, battery);
    if (samples.complete) history.push(samples);
    const cutoff = at - 14 * dayMs;
    history = history.filter(
      (entry) =>
        Date.parse(entry.p1MeterSamples[0]?.periodStart ?? "") >= cutoff,
    );
    for (const [period] of pastForecast) {
      if (Date.parse(period) < cutoff) pastForecast.delete(period);
    }
    if (at < input.startMs) continue;

    const quarterEnd = Date.parse(frame.quarterStart) + quarterMs;
    const consecutive =
      next && Date.parse(next.frame.quarterStart) === quarterEnd;
    const windowEnd = Math.min(input.endMs, consecutive ? next.at : quarterEnd);
    let end = windowEnd;
    gap(coverageCursor, at, "no quarter capture");
    coverageCursor = Math.max(at, end);
    if (end <= at) continue;

    const price = prices.get(battery.siteId);
    const source = frame.priceSources.find(
      (item) => item.siteId === battery.siteId,
    );
    const telemetry = frame.telemetry.find(
      (item) => item.deviceId === battery.id && item.kind === "battery",
    );
    const weather = forecasts.get(battery.siteId);
    const sourceMatches =
      price &&
      source &&
      price.sourceId === source.id &&
      price.provider === source.provider &&
      price.sourceUpdatedAt === source.updatedAt;
    const dynamicPriceSamples = sourceMatches
      ? price.points.map((point) => ({
          siteId: battery.siteId,
          periodStart: new Date(
            Math.floor(Date.parse(point.startsAt) / quarterMs) * quarterMs,
          ).toISOString(),
          generatedAt: price.generatedAt,
          currency: point.currency,
          importPrice: point.importPrice,
        }))
      : [];
    const byPeriod = new Map(
      dynamicPriceSamples.map((point) => [point.periodStart, point]),
    );
    const intervals: BatteryProjectionInterval[] = [];
    for (
      let time = Math.floor(at / quarterMs) * quarterMs;
      time < end;
      time += quarterMs
    ) {
      const stamp = new Date(time).toISOString();
      const actual = outcomes.get(stamp);
      const tariff = byPeriod.get(stamp);
      intervals.push({
        startMs: time,
        endMs: time + quarterMs,
        loadW: actual?.loadW ?? null,
        solarW: actual?.solarW ?? null,
        importPricePerKwh:
          tariff?.currency === "EUR" ? tariff.importPrice : null,
        exportPricePerKwh:
          tariff?.currency === "EUR" && source
            ? tariff.importPrice - source.exportDeduction
            : null,
      });
    }
    const missingInterval = intervals.find(
      (interval) =>
        interval.loadW === null ||
        interval.solarW === null ||
        !Number.isFinite(interval.importPricePerKwh) ||
        !Number.isFinite(interval.exportPricePerKwh),
    );
    const missingReason = missingInterval
      ? missingInterval.loadW === null || missingInterval.solarW === null
        ? "missing measured load or solar"
        : "missing current-source EUR tariff"
      : null;
    if (missingInterval) end = Math.max(at, missingInterval.startMs);
    const observedMs = Date.parse(telemetry?.observedAt ?? "");
    const capacityWh = telemetry?.capacityWh;
    const observedSoc = telemetry?.socPercent ?? null;
    const stateKey = JSON.stringify([
      capacityWh,
      battery.minimumDischargePercent,
      battery.maximumChargePowerW,
      battery.maximumDischargePowerW,
    ]);
    const continuing = segmentEnd === at && previousStateKey === stateKey;
    // Manual overrides can change within a quarter. Both variants exclude
    // detected override windows instead of pretending their commands were automatic.
    const manual =
      input.manualWindows?.some(
        (window) => window.startMs < end && window.endMs > at,
      ) ||
      battery.manualModeActive ||
      (consecutive &&
        next.frame.batteries.some(
          (item) => item.id === battery.id && item.manualModeActive,
        ));
    const reason = manual
      ? "manual override"
      : !battery.enabled
        ? "battery disabled"
        : !capacityWh ||
            (!continuing &&
              (observedSoc === null ||
                !(at - observedMs >= 0 && at - observedMs <= 30_000)))
          ? "missing fresh starting state"
          : end <= at
            ? missingReason
            : null;
    if (reason || !capacityWh || end <= at) {
      gap(at, windowEnd, reason ?? "invalid capacity or window");
      continue;
    }
    if (!continuing) {
      segments++;
      for (const policy of policies) {
        policy.storedWh = (capacityWh * (observedSoc ?? 0)) / 100;
        policy.action = null;
      }
    }
    const now = new Date(at);
    const economicInput: Parameters<typeof prepareEconomicBatteryAction>[0] = {
      battery,
      now,
      observedAt: new Date(observedMs),
      expiresAt: new Date(Math.min(quarterEnd, at + quarterMs)),
      kind: "charge",
      exportDeduction: source?.exportDeduction ?? null,
      sample: {
        ...battery,
        capacityWh,
        socPercent: observedSoc,
        currentW: null,
      },
      dynamicPriceSamples,
      batteryPowerSamples: history.flatMap(
        (entry) => entry.batteryPowerSamples,
      ),
      p1MeterSamples: history.flatMap((entry) => entry.p1MeterSamples),
      solarEnergyProviderSamples: history.flatMap(
        (entry) => entry.solarEnergyProviderSamples,
      ),
      solarForecastSamples: weather
        ? [...pastForecast.values()].filter(
            (sample) =>
              Date.parse(sample.periodStart) >= cutoff &&
              (Date.parse(sample.periodStart) <
                Date.parse(frame.quarterStart) ||
                sample.generatedAt === weather.generatedAt),
          )
        : [],
    };
    const snapshot = prepareEconomicBatteryAction({
      ...economicInput,
      observedAt: now,
      sample: {
        ...economicInput.sample,
        socPercent: ((baseline.storedWh ?? 0) / capacityWh) * 100,
      },
    });
    const revision = JSON.stringify([
      price?.generatedAt,
      weather?.generatedAt,
      source?.updatedAt,
    ]);

    const economicItems = battery.strategyPlan.slice(1).flatMap((item) => {
      const kind = getProjectedEconomicActionKind(item);
      if (!kind) return [];
      const marker = getStrategyTriggerAt({ item, now, dynamicPriceSamples });
      const expiresAt =
        marker && getProjectedEconomicActionExpiry(item, marker, now);
      const assessment = !item.enabled
        ? "disabled"
        : !marker
          ? "no marker"
          : !expiresAt
            ? "outside action window"
            : isItemAlreadyTriggeredToday({
                  runtime: battery.strategyRuntime,
                  itemId: item.id,
                  triggerAt: marker,
                })
              ? "marker consumed"
              : replayEconomicBatteryAction(
                  prepareEconomicBatteryAction({
                    ...economicInput,
                    kind,
                    expiresAt,
                  }),
                ).status;
      return [
        {
          itemId: item.id,
          kind,
          marker: marker?.toISOString() ?? null,
          assessment,
        },
      ];
    });
    observations.push({
      start: now.toISOString(),
      observedSoc,
      publishedQuarters: byPeriod.size,
      economicItems,
      economicAssessment: snapshot.unavailableReason ?? "forecast usable",
    });
    const peak = intervals
      .filter((interval) => interval.startMs < end)
      .sort(
        (a, b) =>
          (b.importPricePerKwh ?? Number.NEGATIVE_INFINITY) -
          (a.importPricePerKwh ?? Number.NEGATIVE_INFINITY),
      )[0];
    const peakRate = peak?.importPricePerKwh ?? Number.NEGATIVE_INFINITY;
    const baselineStartWh = baseline.storedWh ?? 0;
    for (const policy of policies) {
      const storedWh = policy.storedWh ?? 0;
      const state = {
        storedWh,
        observedAtMs: at,
        capacityWh,
        reserveWh: (capacityWh * battery.minimumDischargePercent) / 100,
        maxChargeW: battery.maximumChargePowerW,
        maxDischargeW: battery.maximumDischargePowerW,
        chargeEfficiency: snapshot.projection?.state.chargeEfficiency ?? 0.92,
        dischargeEfficiency:
          snapshot.projection?.state.dischargeEfficiency ?? 0.92,
      };
      if (
        policy.action &&
        at >= (policy.action.holdUntilMs ?? policy.action.expiresAtMs)
      )
        policy.action = null;
      const forecast =
        snapshot.projection && !snapshot.unavailableReason
          ? { ...snapshot.projection, state }
          : null;
      if (
        policy.action &&
        (!forecast ||
          (revision !== previousRevision &&
            !canContinueWinterReplayCharge(forecast, policy.action)))
      ) {
        policy.action = null;
      }
      if (!policy.action && forecast) {
        const plan = planWinterReplayCharge(forecast, policy.name);
        if (plan?.startMs === at) {
          policy.action = plan.action;
          policy.starts++;
        }
      }
      const result = compareBatteryProjections({
        startMs: at,
        endMs: end,
        maxStateAgeMs: 0,
        state,
        intervals,
        action:
          policy.action && policy.action.expiresAtMs > at
            ? policy.action
            : null,
        ...(policy.action?.holdUntilMs === undefined
          ? {}
          : { holdDischargeUntilMs: policy.action.holdUntilMs }),
      });
      if (result.status !== "available")
        throw new Error(
          `Invalid simulation inputs at ${now.toISOString()}: ${result.reason}`,
        );
      const path = result.candidate;
      if (peak && peakRate > highestRate) {
        const peakWh =
          path.steps.find((step) => step.endMs === peak.startMs)?.storedWh ??
          storedWh;
        policy.socAtHighestRate = (peakWh / capacityWh) * 100;
      }
      policy.storedWh = path.storedWh;
      policy.bill += path.billCost;
      policy.solarSpillWh += path.solarSpillWh;
      policy.minimumSoc = Math.min(
        policy.minimumSoc ?? 100,
        (path.minimumStoredWh / capacityWh) * 100,
      );
      for (const step of path.steps) {
        const throughputWh =
          step.chargedWh / state.chargeEfficiency +
          step.dischargedWh * state.dischargeEfficiency;
        policy.throughputWh += throughputWh;
        policy.wear +=
          (throughputWh / 2000) * (snapshot.projection?.wearPerKwh ?? 0.025);
        policy.importWh += step.gridImportWh;
        policy.exportWh += step.gridExportWh;
        if (step.storedWh < state.reserveWh)
          policy.belowReserveMs += step.endMs - step.startMs;
      }
      policy.terminalDifferenceWh +=
        path.storedWh - (baseline.storedWh ?? 0) - (storedWh - baselineStartWh);
    }
    highestRate = Math.max(highestRate, peakRate);
    coveredMs += end - at;
    segmentEnd = end;
    previousStateKey = stateKey;
    previousRevision = revision;
    if (missingReason) gap(end, windowEnd, missingReason);
  }
  gap(coverageCursor, input.endMs, "no quarter capture");
  return {
    coveredMs,
    segments,
    gaps,
    observations,
    highestRate: Number.isFinite(highestRate) ? highestRate : null,
    policies:
      coveredMs === 0
        ? []
        : policies.map(({ action: _action, ...policy }) => ({
            ...policy,
            costAfterWear: policy.bill + policy.wear,
          })),
  };
}
