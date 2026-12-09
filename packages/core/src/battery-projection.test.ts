import { expect, test } from "bun:test";
import {
  type BatteryProjectionInterval,
  compareBatteryProjections,
  selectEconomicBatteryTarget,
} from "./battery-projection";

const hour = 3_600_000;
const startMs = Date.parse("2026-04-19T23:00:00Z");
const state = {
  observedAtMs: startMs,
  storedWh: 2000,
  capacityWh: 4000,
  reserveWh: 1000,
  maxChargeW: 2000,
  maxDischargeW: 1000,
  chargeEfficiency: 0.9,
  dischargeEfficiency: 0.9,
};

function interval(
  offsetHours: number,
  loadW: number,
  solarW: number,
  importPricePerKwh: number,
  exportPricePerKwh = 0.05,
): BatteryProjectionInterval {
  return {
    startMs: startMs + offsetHours * hour,
    endMs: startMs + (offsetHours + 1) * hour,
    loadW,
    solarW,
    importPricePerKwh,
    exportPricePerKwh,
  };
}

test("a partial top-up carries energy into tomorrow's expensive load after losses", () => {
  const result = compareBatteryProjections({
    startMs,
    endMs: startMs + 2 * hour,
    maxStateAgeMs: 30_000,
    state,
    intervals: [interval(0, 0, 0, 0.1), interval(1, 1500, 0, 0.4)],
    action: { kind: "charge", targetWh: 2500, expiresAtMs: startMs + hour },
  });
  if (result.status !== "available") throw new Error(JSON.stringify(result));

  expect(result.candidate.steps[0]?.gridImportWh).toBeCloseTo(500 / 0.9);
  expect(result.baseline.storedWh).toBeCloseTo(1000);
  expect(result.candidate.storedWh).toBeCloseTo(2500 - 1000 / 0.9);
  expect(result.baseline.billCost).toBeCloseTo(0.24);
  expect(result.candidate.billCost).toBeCloseTo(0.1 * (0.5 / 0.9) + 0.2);
});

test("buying at a negative rate can displace free solar and increase spill", () => {
  const result = compareBatteryProjections({
    startMs,
    endMs: startMs + 2 * hour,
    maxStateAgeMs: 30_000,
    state,
    intervals: [interval(0, 0, 0, -0.02), interval(1, 500, 3000, 0.4, -0.05)],
    action: { kind: "charge", targetWh: 3500, expiresAtMs: startMs + hour },
  });
  if (result.status !== "available") throw new Error(JSON.stringify(result));

  expect(result.candidate.storedWh).toBeCloseTo(4000);
  expect(result.baseline.storedWh).toBeCloseTo(3800);
  expect(result.candidate.solarSpillWh).toBeGreaterThan(
    result.baseline.solarSpillWh,
  );
  expect(result.candidate.billCost).toBeGreaterThan(result.baseline.billCost);
});

test("export stops at the deadline, respects reserve and exposes replacement cost", () => {
  const result = compareBatteryProjections({
    startMs,
    endMs: startMs + 2 * hour,
    maxStateAgeMs: 30_000,
    state,
    intervals: [interval(0, 0, 0, 0.2, 0.15), interval(1, 1000, 0, 0.5)],
    action: {
      kind: "discharge",
      targetWh: 1000,
      expiresAtMs: startMs + hour / 2,
    },
  });
  if (result.status !== "available") throw new Error(JSON.stringify(result));

  expect(result.candidate.steps[0]).toMatchObject({
    endMs: startMs + hour / 2,
    gridExportWh: 500,
  });
  expect(result.baseline.minimumStoredWh).toBeCloseTo(1000);
  expect(result.candidate.minimumStoredWh).toBeCloseTo(1000);
  expect(result.candidate.billCost).toBeGreaterThan(result.baseline.billCost);
});

test("missing, gapped, or stale inputs do not produce a comparison", () => {
  const input = {
    startMs,
    endMs: startMs + 3 * hour,
    maxStateAgeMs: 30_000,
    state,
    intervals: [interval(0, 0, 0, 0.1), interval(2, 900, 0, 0.4)],
    action: {
      kind: "charge" as const,
      targetWh: 2500,
      expiresAtMs: startMs + hour,
    },
  };
  expect(compareBatteryProjections(input)).toEqual({
    status: "unavailable",
    reason: "interval",
    gapAtMs: startMs + hour,
  });
  const first = interval(0, 0, 0, 0.1);
  for (const field of [
    "loadW",
    "solarW",
    "importPricePerKwh",
    "exportPricePerKwh",
  ] as const) {
    expect(
      compareBatteryProjections({
        ...input,
        intervals: [{ ...first, [field]: null }],
      }),
    ).toMatchObject({ status: "unavailable", gapAtMs: startMs });
  }
  expect(
    compareBatteryProjections({
      ...input,
      state: { ...state, observedAtMs: startMs - 30_001 },
    }),
  ).toEqual({ status: "unavailable", reason: "battery-state" });
});

const gateInput = {
  startMs,
  endMs: startMs + 2 * hour,
  expiresAtMs: startMs + hour,
  maxStateAgeMs: 30_000,
  state,
  kind: "charge" as const,
  limitPercent: 100,
  wearPerKwh: 0.025,
  marginPerKwh: 0.015,
};

test("the economic gate buys only a profitable partial top-up for later load", () => {
  const result = selectEconomicBatteryTarget({
    ...gateInput,
    state: { ...state, storedWh: 1000 },
    intervals: [interval(0, 0, 0, 0.1), interval(1, 1500, 0, 0.4)],
  });
  expect(result).toEqual({ status: "selected", targetPercent: 52 });
});

test("sunny recovery and narrow spreads do not justify grid charging", () => {
  const sunny = [interval(0, 0, 0, -0.02), interval(1, 500, 3000, 0.4, -0.05)];
  expect(
    selectEconomicBatteryTarget({ ...gateInput, intervals: sunny }),
  ).toEqual({ status: "no-action" });
  expect(
    selectEconomicBatteryTarget({
      ...gateInput,
      state: { ...state, storedWh: 1000 },
      intervals: [interval(0, 0, 0, 0.2), interval(1, 1500, 0, 0.25)],
    }),
  ).toEqual({ status: "no-action" });
});

test("an export that would make the house buy energy back is rejected", () => {
  expect(
    selectEconomicBatteryTarget({
      ...gateInput,
      kind: "discharge",
      limitPercent: 25,
      intervals: [interval(0, 0, 0, 0.25, 0.15), interval(1, 1000, 0, 0.5)],
    }),
  ).toEqual({ status: "no-action" });
});

test("energy replenished by unused solar can be profitable to export", () => {
  expect(
    selectEconomicBatteryTarget({
      ...gateInput,
      kind: "discharge",
      limitPercent: 25,
      intervals: [interval(0, 0, 0, 0.25, 0.15), interval(1, 0, 5000, 0.25)],
      state: { ...state, storedWh: 4000, maxChargeW: 5000 },
    }),
  ).toEqual({ status: "selected", targetPercent: 73 });
});

test("later sunshine cannot justify exporting when the battery is already below reserve", () => {
  expect(
    selectEconomicBatteryTarget({
      ...gateInput,
      kind: "discharge",
      limitPercent: 25,
      state: { ...state, storedWh: 900 },
      intervals: [interval(0, 500, 0, 0.6, 0.5), interval(1, 0, 5000, 0.25)],
    }),
  ).toEqual({ status: "no-action" });
});

test("the economic gate does not buy energy just to reach the reserve floor", () => {
  const projection = {
    ...gateInput,
    requireChargeAboveReserve: true,
    state: { ...state, storedWh: 990, maxChargeW: 40 },
    intervals: [interval(0, 0, 0, -0.5), interval(1, 1500, 0, 0.6)],
  };
  expect(selectEconomicBatteryTarget(projection)).toEqual({
    status: "no-action",
  });
});

test("holding a nighttime charge saves it for the expensive morning load", () => {
  const input = {
    startMs,
    endMs: startMs + 4 * hour,
    maxStateAgeMs: 30_000,
    state: { ...state, storedWh: 1000 },
    intervals: [
      interval(0, 0, 0, 0.1),
      interval(1, 1500, 0, 0.12),
      interval(2, 1500, 0, 0.6),
      interval(3, 500, 0, 0.2),
    ],
  };
  const action = {
    kind: "charge" as const,
    targetWh: 2500,
    expiresAtMs: startMs + hour,
  };
  const immediate = compareBatteryProjections({ ...input, action });
  const held = compareBatteryProjections({
    ...input,
    action: { ...action, holdUntilMs: startMs + 2 * hour },
  });
  if (immediate.status !== "available" || held.status !== "available") {
    throw new Error("Missing projected outcomes");
  }

  expect(
    immediate.candidate.steps.find(
      (step) => step.endMs === startMs + 2 * hour,
    )?.storedWh,
  ).toBeCloseTo(1388.89);
  expect(
    held.candidate.steps.find((step) => step.endMs === startMs + 2 * hour)
      ?.storedWh,
  ).toBe(2500);
  expect(held.candidate.billCost).toBeLessThan(immediate.candidate.billCost);
  expect(held.candidate.billCost).toBeLessThan(held.baseline.billCost);
});
