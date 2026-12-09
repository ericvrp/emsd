import { expect, test } from "bun:test";
import { simulateReplayArchive } from "./replay-simulation";
import { planWinterReplayCharge } from "./winter-replay-planner";

const quarter = 900_000;
const startMs = Date.parse("2026-11-30T23:45:00Z");
const iso = (time: number) => new Date(time).toISOString();
const battery = {
  id: "battery",
  siteId: "site",
  enabled: true,
  minimumDischargePercent: 10,
  maximumChargePowerW: 2000,
  maximumDischargePowerW: 2000,
  strategyPlan: [],
};
const source = {
  id: "tariff",
  siteId: "site",
  provider: "tibber",
  updatedAt: iso(startMs - quarter),
  exportDeduction: 0,
};
function frame(time: number, socPercent: number) {
  const previous = iso(time - quarter);
  const row = {
    site_id: "site",
    period_start: previous,
    observed_at: iso(time - 5000),
  };
  return {
    key: iso(time),
    kind: "quarter" as const,
    observedAt: iso(time),
    payload: {
      version: 1,
      quarterStart: iso(time),
      batteries: [battery],
      meters: [{ id: "meter", enabled: true, siteId: "site" }],
      solarProviders: [{ id: "pv", enabled: true, siteId: "site" }],
      priceSources: [source],
      telemetry: [
        {
          kind: "battery",
          deviceId: battery.id,
          observedAt: iso(time),
          capacityWh: 2000,
          socPercent,
        },
      ],
      completedInterval: {
        periodStart: previous,
        meter: [
          { ...row, meter_id: "meter", power_w: 400, covered_ms: quarter },
        ],
        battery: [
          {
            ...row,
            battery_id: battery.id,
            power_w: 0,
            soc_percent: socPercent,
            covered_ms: quarter,
          },
        ],
        solar: [{ ...row, provider_id: "pv", power_w: 0, sample_count: 150 }],
      },
    },
  };
}

function prices(time: number, importPrice: number) {
  return {
    kind: "prices" as const,
    observedAt: iso(time),
    key: iso(time),
    payload: {
      siteId: "site",
      snapshot: {
        sourceId: source.id,
        sourceUpdatedAt: source.updatedAt,
        provider: source.provider,
        // Both revisions claim an older generation time. Only capture time can order them.
        generatedAt: iso(startMs - quarter),
        points: [0, 1, 2].map((index) => ({
          startsAt: iso(startMs + index * quarter),
          currency: "EUR",
          importPrice,
        })),
      },
    },
  };
}

test("carries simulated charge across a UTC month and uses only captured tariff revisions", () => {
  const result = simulateReplayArchive({
    startMs,
    endMs: startMs + 2 * quarter,
    batteryId: battery.id,
    events: [
      prices(startMs - 1, 0.2),
      frame(startMs, 30),
      prices(startMs + quarter - 1, 0.9),
      frame(startMs + quarter, 90),
      frame(startMs + 2 * quarter, 90),
    ],
  });
  expect(result.gaps).toEqual([]);
  expect(result.segments).toBe(1);
  expect(result.coveredMs).toBe(2 * quarter);
  expect(result.highestRate).toBe(0.9);
  expect(
    result.observations.map((observation) => observation.observedSoc),
  ).toEqual([30, 90]);
  expect(result.policies[0]?.storedWh).toBeCloseTo(600 - 200 / 0.92);
  expect(result.policies[0]?.socAtHighestRate).toBeCloseTo(
    (600 - 100 / 0.92) / 20,
  );
});

test("excludes manual override time and never interprets missing capture as free energy", () => {
  const result = simulateReplayArchive({
    startMs,
    endMs: startMs + 3 * quarter,
    batteryId: battery.id,
    events: [
      prices(startMs - 1, 0.2),
      frame(startMs, 30),
      frame(startMs + quarter, 40),
    ],
    manualWindows: [{ startMs: startMs + 1, endMs: startMs + 10_000 }],
  });
  expect(result.coveredMs).toBe(0);
  expect(result.policies).toEqual([]);
  expect(result.gaps.map((gap) => gap.reason)).toEqual([
    "manual override",
    "missing measured load or solar",
    "no quarter capture",
  ]);
});

test("winter planner waits for the later of equal cheap quarters", () => {
  const hour = 3_600_000;
  const forecast = {
    startMs,
    endMs: startMs + 3 * hour,
    expiresAtMs: startMs + hour,
    maxStateAgeMs: 0,
    kind: "charge" as const,
    wearPerKwh: 0.025,
    marginPerKwh: 0.015,
    state: {
      observedAtMs: startMs,
      storedWh: 100,
      capacityWh: 1000,
      reserveWh: 100,
      maxChargeW: 1000,
      maxDischargeW: 1000,
      chargeEfficiency: 1,
      dischargeEfficiency: 1,
    },
    intervals: [0.1, 0.1, 0.8].map((rate, index) => ({
      startMs: startMs + index * hour,
      endMs: startMs + (index + 1) * hour,
      importPricePerKwh: rate,
      exportPricePerKwh: 0,
      solarW: 0,
      loadW: index === 2 ? 500 : 0,
    })),
  };
  const result = planWinterReplayCharge(forecast, "scheduled");
  expect(result?.startMs).toBe(startMs + hour);
  expect(result?.action.targetWh).toBe(600);
  expect(result?.benefit).toBeGreaterThan(0.3);
});

test("runs a profitable winter schedule over more than a day without resetting to observed SoC", () => {
  const count = 100;
  const tariff = prices(startMs - 1, 0.1);
  tariff.payload.snapshot.points = Array.from(
    { length: count },
    (_, index) => ({
      startsAt: iso(startMs + index * quarter),
      currency: "EUR",
      importPrice: index >= 4 ? 0.8 : index === 3 ? 0.05 : 0.1,
    }),
  );
  const result = simulateReplayArchive({
    startMs,
    endMs: startMs + count * quarter,
    batteryId: battery.id,
    events: [
      tariff,
      {
        kind: "weather",
        key: "forecast",
        observedAt: iso(startMs - 1),
        payload: {
          siteId: "site",
          snapshot: {
            generatedAt: iso(startMs - 1),
            periodMinutes: 15,
            points: Array.from({ length: count }, (_, index) => ({
              periodEnd: iso(startMs + (index + 1) * quarter),
              value: 0,
              ghiWm2: 0,
              airTempC: null,
              cloudOpacityPercent: null,
            })),
          },
        },
      },
      ...Array.from({ length: count + 1 }, (_, index) =>
        frame(startMs + index * quarter, index === 0 ? 10 : 95),
      ),
    ],
  });
  const baseline = result.policies.find(
    (policy) => policy.name === "self-consumption",
  );
  const scheduled = result.policies.find(
    (policy) => policy.name === "scheduled",
  );
  expect(result.segments).toBe(1);
  expect(result.coveredMs).toBe(count * quarter);
  expect(result.gaps).toEqual([]);
  expect(baseline?.storedWh).toBe(200);
  expect(scheduled?.storedWh).toBeCloseTo(200);
  expect(scheduled?.starts).toBeGreaterThan(0);
  expect(scheduled?.costAfterWear).toBeLessThan(baseline?.costAfterWear ?? 0);
  expect(scheduled?.socAtHighestRate).toBeGreaterThan(10);
});
