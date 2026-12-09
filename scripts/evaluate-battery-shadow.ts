import type { Database } from "bun:sqlite";
import {
  type BatteryStrategyHistoryRecord,
  type PowerSampleCoverage,
  compareBatteryProjections,
} from "../packages/core/src/index";
import {
  readBatteryPowerSamples,
  readBatteryStrategyHistory,
  readP1MeterSamples,
} from "../apps/daemon/src/database";
import { readEconomicDecision } from "../apps/daemon/src/economic-decision-log";

interface Outcome {
  gridImportWh: number;
  gridExportWh: number;
  batteryThroughputWh: number;
  billCostEur: number;
  minimumSocPercent: number;
  endSocPercent: number;
  solarSpillWh: number | null;
}

type ShadowReport =
  | { status: "unavailable"; reason: string; gapAtMs?: number }
  | {
      status: "complete" | "partial";
      decisionId: number;
      strategy: NonNullable<
        ReturnType<typeof readEconomicDecision>
      >["triggerKind"];
      outcome: NonNullable<ReturnType<typeof readEconomicDecision>>["outcome"];
      decisionReason: string | null;
      startMs: number;
      endMs: number;
      plannedEndMs: number;
      gapAtMs: number | null;
      meterIds: string[];
      observedMode: "self-consumption" | "mixed" | "unknown";
      reserveSocPercent: number;
      baseline: Outcome;
      candidate: Outcome | null;
      observed: Outcome;
    };

export function evaluateBatteryShadow(
  db: Database,
  decisionId: number,
  now = new Date(),
): ShadowReport {
  const decision = readEconomicDecision(db, decisionId);
  if (!decision)
    return {
      status: "unavailable",
      reason: "Decision is not in the retained log.",
    };
  const projection = decision.snapshot?.projection;
  const assessment = decision.assessment;
  if (
    decision.snapshot?.version !== 1 ||
    !projection ||
    !assessment ||
    assessment.status === "unavailable"
  ) {
    return {
      status: "unavailable",
      reason: decision.reason ?? "No replayable projection was captured.",
    };
  }

  const { startMs, endMs: plannedEndMs, state } = projection;
  const finished = projection.intervals.filter(
    (interval) =>
      interval.endMs > startMs &&
      interval.startMs < plannedEndMs &&
      interval.endMs <= now.getTime(),
  );
  if (finished.length === 0) {
    return {
      status: "unavailable",
      reason: "No captured interval has ended yet.",
    };
  }

  const periods = new Set(
    finished.map((interval) => new Date(interval.startMs).toISOString()),
  );
  const meterSamples = readP1MeterSamples(db, decision.siteId).filter(
    (sample) => periods.has(sample.periodStart),
  );
  const meterIds = [
    ...new Set(meterSamples.map((sample) => sample.meterId)),
  ].sort();
  const metersByPeriod = new Map<string, typeof meterSamples>();
  for (const sample of meterSamples) {
    const samples = metersByPeriod.get(sample.periodStart) ?? [];
    samples.push(sample);
    metersByPeriod.set(sample.periodStart, samples);
  }
  const batteryByPeriod = new Map(
    readBatteryPowerSamples(db, decision.siteId)
      .filter(
        (sample) =>
          sample.batteryId === decision.batteryId &&
          periods.has(sample.periodStart),
      )
      .map((sample) => [sample.periodStart, sample]),
  );

  const startSoc = (100 * state.storedWh) / state.capacityWh;
  const observed: Outcome = {
    gridImportWh: 0,
    gridExportWh: 0,
    batteryThroughputWh: 0,
    billCostEur: 0,
    minimumSocPercent: startSoc,
    endSocPercent: startSoc,
    solarSpillWh: null,
  };
  let endMs = startMs;
  let gapAtMs: number | null = null;
  for (const interval of finished) {
    const period = new Date(interval.startMs).toISOString();
    const from = Math.max(startMs, interval.startMs);
    const until = Math.min(interval.endMs, plannedEndMs);
    const meters = metersByPeriod.get(period) ?? [];
    const battery = batteryByPeriod.get(period);
    const { importPricePerKwh, exportPricePerKwh } = interval;
    const validObservation = (stamp: string) => {
      const ms = Date.parse(stamp);
      return ms >= from && ms < until;
    };
    if (
      from !== endMs ||
      meterIds.length === 0 ||
      meters.length !== meterIds.length ||
      meters.some(
        (sample) =>
          !finite(sample.powerW) || !validObservation(sample.observedAt),
      ) ||
      !battery ||
      !validObservation(battery.observedAt) ||
      !finite(battery.powerW) ||
      !finite(battery.socPercent) ||
      battery.socPercent < 0 ||
      battery.socPercent > 100 ||
      !finite(importPricePerKwh) ||
      !finite(exportPricePerKwh)
    ) {
      gapAtMs = from;
      break;
    }

    const durationMs = until - from;
    const gridWh =
      (meters.reduce((sum, meter) => sum + (meter.powerW ?? 0), 0) *
        durationMs) /
      3_600_000;
    const [imported, exported] =
      meters.length === 1 && meters[0]
        ? estimateDirectionalEnergy(meters[0], durationMs)
        : [Math.max(0, gridWh), Math.max(0, -gridWh)];
    const [discharged, charged] = estimateDirectionalEnergy(
      battery,
      durationMs,
    );
    observed.gridImportWh += imported;
    observed.gridExportWh += exported;
    observed.batteryThroughputWh += discharged + charged;
    observed.billCostEur +=
      (imported * importPricePerKwh - exported * exportPricePerKwh) / 1000;
    observed.minimumSocPercent = Math.min(
      observed.minimumSocPercent,
      battery.socPercent,
    );
    observed.endSocPercent = battery.socPercent;
    endMs = until;
  }

  if (endMs === startMs) {
    return {
      status: "unavailable",
      reason:
        "Missing usable meter or battery observations at the start of the comparison.",
      gapAtMs: gapAtMs ?? startMs,
    };
  }
  const comparison = compareBatteryProjections({
    ...projection,
    endMs,
    action:
      assessment.status === "selected"
        ? {
            kind: projection.kind,
            targetWh: (state.capacityWh * assessment.targetPercent) / 100,
            expiresAtMs: assessment.expiresAtMs,
          }
        : null,
  });
  if (comparison.status !== "available") {
    return {
      status: "unavailable",
      reason: `Captured projection could not be replayed: ${comparison.reason}.`,
    };
  }

  const summarize = (trajectory: typeof comparison.baseline): Outcome => ({
    gridImportWh: trajectory.steps.reduce(
      (sum, step) => sum + step.gridImportWh,
      0,
    ),
    gridExportWh: trajectory.steps.reduce(
      (sum, step) => sum + step.gridExportWh,
      0,
    ),
    batteryThroughputWh: trajectory.steps.reduce(
      (sum, step) =>
        sum +
        step.chargedWh / state.chargeEfficiency +
        step.dischargedWh * state.dischargeEfficiency,
      0,
    ),
    billCostEur: trajectory.billCost,
    minimumSocPercent: (100 * trajectory.minimumStoredWh) / state.capacityWh,
    endSocPercent: (100 * trajectory.storedWh) / state.capacityWh,
    solarSpillWh: trajectory.solarSpillWh,
  });

  return {
    status: endMs === plannedEndMs ? "complete" : "partial",
    decisionId,
    strategy: decision.triggerKind,
    outcome: decision.outcome,
    decisionReason: decision.reason,
    startMs,
    endMs,
    plannedEndMs,
    gapAtMs,
    meterIds,
    observedMode: classifyObservedMode(
      readBatteryStrategyHistory(db, decision.siteId).filter(
        (entry) => entry.batteryId === decision.batteryId,
      ),
      startMs,
      endMs,
    ),
    reserveSocPercent: (100 * state.reserveWh) / state.capacityWh,
    baseline: summarize(comparison.baseline),
    candidate:
      assessment.status === "selected" ? summarize(comparison.candidate) : null,
    observed,
  };
}

function estimateDirectionalEnergy(
  sample: PowerSampleCoverage & { powerW: number | null },
  durationMs: number,
): [positiveWh: number, negativeWh: number] {
  if (
    sample.coveredMs &&
    sample.positiveWh !== undefined &&
    sample.negativeWh !== undefined
  ) {
    const scale = durationMs / sample.coveredMs;
    return [sample.positiveWh * scale, sample.negativeWh * scale];
  }
  const netWh = ((sample.powerW ?? 0) * durationMs) / 3_600_000;
  return [Math.max(0, netWh), Math.max(0, -netWh)];
}

function finite(value: number | null): value is number {
  return value !== null && Number.isFinite(value);
}

function classifyObservedMode(
  history: BatteryStrategyHistoryRecord[],
  from: number,
  until: number,
): "self-consumption" | "mixed" | "unknown" {
  const relevant = history
    .map((entry) => ({
      start: Date.parse(entry.startedAt),
      // Open records are evidence only through the last time the mode was observed.
      end: Date.parse(entry.endedAt ?? entry.observedAt),
      selfConsumption:
        entry.source === "automatic" &&
        entry.strategyMode === "self-consumption",
    }))
    .filter((entry) => entry.start < until && entry.end > from)
    .sort((left, right) => left.start - right.start);

  if (relevant.some((entry) => !entry.selfConsumption)) return "mixed";
  let coveredUntil = from;
  for (const entry of relevant) {
    if (entry.start > coveredUntil) return "unknown";
    coveredUntil = Math.max(coveredUntil, entry.end);
  }
  return coveredUntil >= until ? "self-consumption" : "unknown";
}
