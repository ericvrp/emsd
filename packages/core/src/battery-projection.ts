export interface BatteryProjectionInterval {
  startMs: number;
  endMs: number;
  loadW: number | null;
  solarW: number | null;
  importPricePerKwh: number | null;
  exportPricePerKwh: number | null;
}

export interface BatteryProjectionState {
  observedAtMs: number;
  storedWh: number;
  capacityWh: number;
  reserveWh: number;
  maxChargeW: number;
  maxDischargeW: number;
  chargeEfficiency: number;
  dischargeEfficiency: number;
}

export interface BatteryProjectionAction {
  kind: "charge" | "discharge";
  targetWh: number;
  expiresAtMs: number;
  /** Optional simulation-only deadline for preserving charge after a top-up. */
  holdUntilMs?: number;
}

interface BatteryProjectionStep {
  startMs: number;
  endMs: number;
  storedWh: number;
  gridImportWh: number;
  gridExportWh: number;
  solarSpillWh: number;
  chargedWh: number;
  dischargedWh: number;
  billCost: number;
}

interface BatteryProjectionTrajectory {
  steps: BatteryProjectionStep[];
  storedWh: number;
  minimumStoredWh: number;
  billCost: number;
  solarSpillWh: number;
}

type BatteryProjectionComparison =
  | { status: "unavailable"; reason: "battery-state" | "action" | "horizon" }
  | { status: "unavailable"; reason: "interval"; gapAtMs: number }
  | {
      status: "available";
      baseline: BatteryProjectionTrajectory;
      candidate: BatteryProjectionTrajectory;
    };

export function compareBatteryProjections(input: {
  startMs: number;
  endMs: number;
  maxStateAgeMs: number;
  state: BatteryProjectionState;
  intervals: readonly BatteryProjectionInterval[];
  action: BatteryProjectionAction | null;
  /** Continue a simulation-only hold in a window after forced charging ended. */
  holdDischargeUntilMs?: number;
}): BatteryProjectionComparison {
  const { state, action, startMs, endMs, maxStateAgeMs } = input;
  if (![startMs, endMs].every(Number.isFinite) || endMs <= startMs) {
    return { status: "unavailable", reason: "horizon" };
  }
  if (
    !Object.values(state).every(Number.isFinite) ||
    !Number.isFinite(maxStateAgeMs) ||
    state.observedAtMs > startMs ||
    startMs - state.observedAtMs > maxStateAgeMs ||
    state.capacityWh <= 0 ||
    state.storedWh < 0 ||
    state.storedWh > state.capacityWh ||
    state.reserveWh < 0 ||
    state.reserveWh > state.capacityWh ||
    state.maxChargeW < 0 ||
    state.maxDischargeW < 0 ||
    state.chargeEfficiency <= 0 ||
    state.chargeEfficiency > 1 ||
    state.dischargeEfficiency <= 0 ||
    state.dischargeEfficiency > 1
  ) {
    return { status: "unavailable", reason: "battery-state" };
  }
  if (
    action &&
    (!Number.isFinite(action.targetWh) ||
      !Number.isFinite(action.expiresAtMs) ||
      action.expiresAtMs <= startMs ||
      (action.holdUntilMs !== undefined &&
        (action.kind !== "charge" ||
          !Number.isFinite(action.holdUntilMs) ||
          action.holdUntilMs < action.expiresAtMs)) ||
      action.targetWh < state.reserveWh ||
      action.targetWh > state.capacityWh)
  ) {
    return { status: "unavailable", reason: "action" };
  }

  const baseline = createTrajectory(state.storedWh);
  const candidate = createTrajectory(state.storedWh);
  let candidateActive = true;
  let cursor = startMs;

  // The caller supplies ordered, non-overlapping intervals. Never carry a
  // forecast, load estimate, or tariff across a missing interval.
  for (const interval of input.intervals) {
    if (interval.endMs <= startMs) {
      continue;
    }
    const from = Math.max(startMs, interval.startMs);
    const until = Math.min(endMs, interval.endMs);
    const { loadW, solarW, importPricePerKwh, exportPricePerKwh } = interval;
    if (
      from !== cursor ||
      !Number.isFinite(until) ||
      until <= from ||
      !isNonnegativeNumber(loadW) ||
      !isNonnegativeNumber(solarW) ||
      !isFiniteNumber(importPricePerKwh) ||
      !isFiniteNumber(exportPricePerKwh)
    ) {
      return { status: "unavailable", reason: "interval", gapAtMs: cursor };
    }

    const rate = { loadW, solarW, importPricePerKwh, exportPricePerKwh };
    if (action && candidateActive && cursor < action.expiresAtMs) {
      const remainingWh =
        action.kind === "charge"
          ? (action.targetWh - candidate.storedWh) / state.chargeEfficiency
          : (candidate.storedWh - action.targetWh) * state.dischargeEfficiency;
      const powerW =
        action.kind === "charge" ? state.maxChargeW : state.maxDischargeW;
      const targetAt =
        remainingWh > 0 && powerW > 0
          ? cursor + (remainingWh / powerW) * 3_600_000
          : cursor;
      const forcedEnd = Math.min(until, targetAt, action.expiresAtMs);

      if (forcedEnd > cursor) {
        projectStep(baseline, state, rate, cursor, forcedEnd, null);
        projectStep(candidate, state, rate, cursor, forcedEnd, action);
        cursor = forcedEnd;
      }

      candidateActive = cursor < targetAt && cursor < action.expiresAtMs;
    }
    const holdUntilMs = action?.holdUntilMs ?? input.holdDischargeUntilMs;
    if (holdUntilMs !== undefined && cursor < holdUntilMs) {
      const holdEnd = Math.min(until, holdUntilMs);
      if (cursor < holdEnd) {
        projectStep(baseline, state, rate, cursor, holdEnd, null);
        projectStep(candidate, state, rate, cursor, holdEnd, null, true);
        cursor = holdEnd;
      }
    }
    if (action && cursor < action.expiresAtMs && action.expiresAtMs < until) {
      projectStep(baseline, state, rate, cursor, action.expiresAtMs, null);
      projectStep(candidate, state, rate, cursor, action.expiresAtMs, null);
      cursor = action.expiresAtMs;
    }
    if (cursor < until) {
      projectStep(baseline, state, rate, cursor, until, null);
      projectStep(candidate, state, rate, cursor, until, null);
      cursor = until;
    }

    if (cursor === endMs) {
      return { status: "available", baseline, candidate };
    }
  }

  return { status: "unavailable", reason: "interval", gapAtMs: cursor };
}

function createTrajectory(storedWh: number): BatteryProjectionTrajectory {
  return {
    steps: [],
    storedWh,
    minimumStoredWh: storedWh,
    billCost: 0,
    solarSpillWh: 0,
  };
}

function projectStep(
  trajectory: BatteryProjectionTrajectory,
  state: BatteryProjectionState,
  rate: {
    loadW: number;
    solarW: number;
    importPricePerKwh: number;
    exportPricePerKwh: number;
  },
  startMs: number,
  endMs: number,
  action: BatteryProjectionAction | null,
  holdCharge = false,
): void {
  const hours = (endMs - startMs) / 3_600_000;
  const netLoadWh = (rate.loadW - rate.solarW) * hours;
  const solarSurplusWh = Math.max(0, -netLoadWh);
  const chargeLimitWh = Math.min(
    state.maxChargeW * hours,
    Math.max(
      0,
      (state.capacityWh - trajectory.storedWh) / state.chargeEfficiency,
    ),
  );
  const dischargeLimitWh = Math.min(
    state.maxDischargeW * hours,
    Math.max(
      0,
      (trajectory.storedWh - state.reserveWh) * state.dischargeEfficiency,
    ),
  );
  let chargeInputWh = Math.min(solarSurplusWh, chargeLimitWh);
  let dischargeOutputWh = Math.min(Math.max(0, netLoadWh), dischargeLimitWh);
  if (holdCharge) dischargeOutputWh = 0;
  if (action?.kind === "charge") {
    chargeInputWh = Math.min(
      chargeLimitWh,
      (action.targetWh - trajectory.storedWh) / state.chargeEfficiency,
    );
    dischargeOutputWh = 0;
  } else if (action?.kind === "discharge") {
    chargeInputWh = 0;
    dischargeOutputWh = Math.min(
      dischargeLimitWh,
      (trajectory.storedWh - action.targetWh) * state.dischargeEfficiency,
    );
  }

  const chargedWh = chargeInputWh * state.chargeEfficiency;
  const dischargedWh = dischargeOutputWh / state.dischargeEfficiency;
  const gridWh = netLoadWh + chargeInputWh - dischargeOutputWh;
  const gridImportWh = Math.max(0, gridWh);
  const gridExportWh = Math.max(0, -gridWh);
  const solarSpillWh = Math.max(0, solarSurplusWh - chargeInputWh);
  const billCost =
    (gridImportWh * rate.importPricePerKwh -
      gridExportWh * rate.exportPricePerKwh) /
    1000;

  trajectory.storedWh += chargedWh - dischargedWh;
  trajectory.minimumStoredWh = Math.min(
    trajectory.minimumStoredWh,
    trajectory.storedWh,
  );
  trajectory.solarSpillWh += solarSpillWh;
  trajectory.billCost += billCost;
  trajectory.steps.push({
    startMs,
    endMs,
    storedWh: trajectory.storedWh,
    gridImportWh,
    gridExportWh,
    solarSpillWh,
    chargedWh,
    dischargedWh,
    billCost,
  });
}

function isFiniteNumber(value: number | null): value is number {
  return value !== null && Number.isFinite(value);
}

function isNonnegativeNumber(value: number | null): value is number {
  return isFiniteNumber(value) && value >= 0;
}

/** Select contiguous profitable whole-percent tranches reachable before expiry. */
export function selectEconomicBatteryTarget(
  input: Omit<Parameters<typeof compareBatteryProjections>[0], "action"> & {
    kind: BatteryProjectionAction["kind"];
    expiresAtMs: number;
    // A prior command may bound revalidation; new actions use battery limits.
    limitPercent?: number;
    requireChargeAboveReserve?: boolean;
    wearPerKwh: number;
    marginPerKwh: number;
  },
):
  | { status: "unavailable" | "no-action" }
  | { status: "selected"; targetPercent: number } {
  const { state, kind, expiresAtMs, startMs } = input;
  const direction = kind === "charge" ? 1 : -1;
  const currentPercent = (100 * state.storedWh) / state.capacityWh;
  const storedPowerW =
    kind === "charge"
      ? state.maxChargeW * state.chargeEfficiency
      : state.maxDischargeW / state.dischargeEfficiency;
  const reachableWh = (storedPowerW * (expiresAtMs - startMs)) / 3_600_000;
  const reservePercent = (100 * state.reserveWh) / state.capacityWh;
  const minimum = Math.ceil(reservePercent);
  const limit = input.limitPercent ?? (kind === "charge" ? 100 : minimum);
  const first =
    direction > 0
      ? Math.max(
          input.requireChargeAboveReserve
            ? Math.floor(reservePercent) + 1
            : minimum,
          Math.floor(currentPercent) + 1,
        )
      : Math.ceil(currentPercent) - 1;
  let selected: number | null = null;
  let previous: BatteryProjectionTrajectory | null = null;
  let previousTargetWh = state.storedWh;
  const requiredPerKwh = input.wearPerKwh + input.marginPerKwh;

  if (
    !Number.isFinite(requiredPerKwh) ||
    input.wearPerKwh < 0 ||
    input.marginPerKwh < 0
  ) {
    return { status: "unavailable" };
  }

  for (
    let percent = first;
    percent >= minimum && percent <= 100 && direction * (limit - percent) >= 0;
    percent += direction
  ) {
    const targetWh = (state.capacityWh * percent) / 100;
    if (Math.abs(targetWh - state.storedWh) > reachableWh) {
      break;
    }
    const result = compareBatteryProjections({
      ...input,
      action: { kind, targetWh, expiresAtMs },
    });
    if (result.status !== "available") {
      return { status: "unavailable" };
    }
    const prior = previous ?? result.baseline;
    const candidate = result.candidate;
    const marginalDeliveredWh =
      Math.abs(targetWh - previousTargetWh) * state.dischargeEfficiency;
    const savings = prior.billCost - candidate.billCost;
    if (savings <= (requiredPerKwh * marginalDeliveredWh) / 1000) {
      break;
    }
    if (kind === "charge") {
      const boughtWh = Math.max(
        0,
        sumImportWh(candidate, (step) => step.startMs < expiresAtMs) -
          sumImportWh(prior, (step) => step.startMs < expiresAtMs),
      );
      const displacedWh =
        sumImportWh(prior, (step) => step.startMs >= expiresAtMs) -
        sumImportWh(candidate, (step) => step.startMs >= expiresAtMs);
      if (
        boughtWh <= 0 ||
        displacedWh + 1e-6 <
          boughtWh * state.chargeEfficiency * state.dischargeEfficiency
      ) {
        break;
      }
    } else if (candidate.storedWh + 1e-6 < result.baseline.storedWh) {
      // The forecast needs to show where the sold energy is recovered or
      // used. Do not treat a lower terminal SoC as free energy.
      break;
    }
    selected = percent;
    previous = candidate;
    previousTargetWh = targetWh;
  }
  return selected === null
    ? { status: "no-action" }
    : { status: "selected", targetPercent: selected };
}

function sumImportWh(
  trajectory: BatteryProjectionTrajectory,
  includes: (step: BatteryProjectionStep) => boolean,
): number {
  return trajectory.steps.reduce(
    (total, step) => total + (includes(step) ? step.gridImportWh : 0),
    0,
  );
}
