import {
  type BatteryProjectionAction,
  compareBatteryProjections,
} from "@emsd/core";
import type { EconomicActionSnapshot } from "./dynamic-price-target";

type Projection = NonNullable<EconomicActionSnapshot["projection"]>;
export const winterReplayPolicies = [
  "self-consumption",
  "immediate",
  "hold",
  "scheduled",
] as const;
export type WinterReplayPolicy = (typeof winterReplayPolicies)[number];

export function planWinterReplayCharge(
  projection: Projection,
  policy: WinterReplayPolicy,
): {
  startMs: number;
  action: BatteryProjectionAction;
  benefit: number;
} | null {
  if (policy === "self-consumption") return null;
  const { intervals, startMs, endMs, state } = projection;
  const baseline = compareBatteryProjections({ ...projection, action: null });
  if (baseline.status !== "available") return null;
  const starts =
    policy === "scheduled"
      ? [
          startMs,
          ...intervals
            .map((interval) => interval.startMs)
            .filter((start) => start > startMs),
        ]
      : [startMs];
  // Price rises are useful release candidates. The simulation tests actual
  // forecast demand, solar headroom, losses and the full remaining bill.
  const releases = intervals
    .filter(
      (interval, index) =>
        (interval.importPricePerKwh ?? 0) >
          (intervals[index - 1]?.importPricePerKwh ??
            Number.POSITIVE_INFINITY) &&
        (interval.loadW ?? 0) > (interval.solarW ?? 0),
    )
    .sort((a, b) => (b.importPricePerKwh ?? 0) - (a.importPricePerKwh ?? 0))
    .slice(0, 8)
    .map((interval) => interval.startMs);
  let best: ReturnType<typeof planWinterReplayCharge> = null;

  for (const chargeStart of starts) {
    const prefix = baseline.baseline.steps.find(
      (step) => step.endMs === chargeStart,
    );
    const storedWh = prefix?.storedWh ?? state.storedWh;
    const powerWhPerHour = state.maxChargeW * state.chargeEfficiency;
    const reachableWh = Math.min(
      state.capacityWh,
      storedWh + powerWhPerHour * 2,
    );
    const targets = new Set([reachableWh]);
    for (let percent = 5; percent <= 100; percent += 5) {
      const targetWh = (state.capacityWh * percent) / 100;
      if (targetWh <= reachableWh) targets.add(targetWh);
    }

    for (const targetWh of targets) {
      if (
        targetWh <= Math.max(storedWh, state.reserveWh) ||
        powerWhPerHour <= 0
      )
        continue;
      const expiresAtMs =
        chargeStart + ((targetWh - storedWh) / powerWhPerHour) * 3_600_000;
      if (expiresAtMs >= endMs) continue;
      const options =
        policy === "immediate"
          ? [undefined]
          : [
              undefined,
              ...releases.filter(
                (release) => release >= expiresAtMs && release < endMs,
              ),
            ];
      for (const holdUntilMs of options) {
        const action = {
          kind: "charge" as const,
          targetWh,
          expiresAtMs,
          ...(holdUntilMs === undefined ? {} : { holdUntilMs }),
        };
        const comparison = compareBatteryProjections({
          ...projection,
          startMs: chargeStart,
          action,
          state: { ...state, storedWh, observedAtMs: chargeStart },
        });
        const deliveredWh = (targetWh - storedWh) * state.dischargeEfficiency;
        const benefit = assessWinterAction(comparison, projection, deliveredWh);
        if (
          benefit > (best?.benefit ?? 0) + 1e-8 ||
          (best &&
            Math.abs(benefit - best.benefit) <= 1e-8 &&
            chargeStart > best.startMs)
        ) {
          best = { startMs: chargeStart, action, benefit };
        }
      }
    }
  }
  return best;
}

function assessWinterAction(
  comparison: ReturnType<typeof compareBatteryProjections>,
  projection: Projection,
  newlyDeliveredWh: number,
): number {
  if (
    comparison.status !== "available" ||
    comparison.candidate.storedWh + 1e-6 < comparison.baseline.storedWh ||
    comparison.candidate.solarSpillWh > comparison.baseline.solarSpillWh + 1e-6
  )
    return 0;
  const { candidate, baseline } = comparison;
  const { chargeEfficiency, dischargeEfficiency } = projection.state;
  const throughput = (steps: typeof baseline.steps) =>
    steps.reduce(
      (total, step) =>
        total +
        step.chargedWh / chargeEfficiency +
        step.dischargedWh * dischargeEfficiency,
      0,
    );
  const discharged = (steps: typeof baseline.steps) =>
    steps.reduce((total, step) => total + step.dischargedWh, 0);
  if (
    newlyDeliveredWh > 0 &&
    discharged(candidate.steps) <= discharged(baseline.steps) + 1e-6
  )
    return 0;
  const wearWh =
    Math.max(0, throughput(candidate.steps) - throughput(baseline.steps)) / 2;
  return (
    baseline.billCost -
    candidate.billCost -
    (wearWh * projection.wearPerKwh +
      newlyDeliveredWh * projection.marginPerKwh) /
      1000
  );
}

export function canContinueWinterReplayCharge(
  projection: Projection,
  action: BatteryProjectionAction,
): boolean {
  const { state, startMs, endMs } = projection;
  if ((action.holdUntilMs ?? action.expiresAtMs) >= endMs) return false;
  const charging =
    action.expiresAtMs > startMs && action.targetWh > state.storedWh;
  const comparison = compareBatteryProjections({
    ...projection,
    action: charging ? action : null,
    ...(action.holdUntilMs === undefined
      ? {}
      : { holdDischargeUntilMs: action.holdUntilMs }),
  });
  const remainingWh = charging
    ? (action.targetWh - state.storedWh) * state.dischargeEfficiency
    : 0;
  return assessWinterAction(comparison, projection, remainingWh) > 1e-8;
}
