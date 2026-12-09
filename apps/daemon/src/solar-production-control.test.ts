import { expect, test } from "bun:test";
import {
  BatteryStrategyTriggerKind,
  createDefaultBatteryStrategyPlan,
} from "@emsd/core";
import {
  openDaemonDatabase,
  upsertDynamicPriceSnapshot,
  upsertManagedDeviceTelemetry,
} from "./database";
import { reconcileSolarProductionControl } from "./solar-production-control";

const start = Date.parse("2026-12-08T12:00:00Z");
const stamp = new Date(start).toISOString();

function fixture() {
  const db = openDaemonDatabase(":memory:");
  const plan = createDefaultBatteryStrategyPlan(
    {
      strategyMode: "self-consumption",
      manualPowerW: null,
      manualState: null,
      manualChargeTargetSoc: null,
      manualDischargeTargetSoc: null,
      manualTargetSoc: null,
    },
    10,
  ).map((item) => ({
    ...item,
    enabled:
      item.kind === "default" ||
      item.triggerKind === BatteryStrategyTriggerKind.SolarProductionControl,
  }));
  const setRule = (enabled: boolean) =>
    db
      .query("UPDATE batteries SET strategy_plan_json = ?1")
      .run(
        JSON.stringify(
          plan.map((item) =>
            item.triggerKind ===
            BatteryStrategyTriggerKind.SolarProductionControl
              ? { ...item, enabled }
              : item,
          ),
        ),
      );
  db.query(
    "INSERT INTO sites (id, name, created_at, updated_at) VALUES ('home', 'Home', ?1, ?1)",
  ).run(stamp);
  db.query(`INSERT INTO batteries (id, site_id, name, plugin, model, ip_address, enabled, connected, status, updated_at)
    VALUES ('battery', 'home', 'Battery', 'indevolt-battery', 'test', '192.0.2.1', 1, 1, 'idle', ?1)`).run(
    stamp,
  );
  db.query(`INSERT INTO solar_energy_providers (id, site_id, name, plugin, ip_address, enabled, connected, updated_at)
    VALUES ('solar', 'home', 'Solar', 'enphase', '192.0.2.2', 1, 1, ?1)`).run(
    stamp,
  );
  db.query(`INSERT INTO meters (id, site_id, name, model, ip_address, enabled, connected, details, updated_at)
    VALUES ('grid', 'home', 'Grid', 'P1', '192.0.2.3', 1, 1, '', ?1)`).run(
    stamp,
  );
  db.query(`INSERT INTO price_sources (id, site_id, name, provider, export_deduction, updated_at)
    VALUES ('tariff', 'home', 'Tibber', 'tibber', 0.13, ?1)`).run(stamp);
  upsertDynamicPriceSnapshot(db, "home", {
    currency: "EUR",
    generatedAt: stamp,
    exportDeduction: 0.13,
    sourceId: "tariff",
    siteId: "home",
    sourceName: "Tibber",
    providerLabel: "Tibber",
    sourceUpdatedAt: stamp,
    provider: "tibber",
    points: [stamp, new Date(start + 900_000).toISOString()].map(
      (startsAt) => ({
        startsAt,
        currency: "EUR",
        importPrice: 0.1,
      }),
    ),
  });
  setRule(true);
  let now = start;
  const observe = (enabled: boolean) =>
    upsertManagedDeviceTelemetry(db, {
      deviceId: "solar",
      siteId: "home",
      kind: "solar-energy-provider",
      capacityWh: null,
      powerW: enabled ? 1000 : 0,
      productionControlStatus: enabled ? "enabled" : "disabled",
      socPercent: null,
      state: "connected",
      observedAt: new Date(now).toISOString(),
    });
  const observeSite = (
    gridW: number | null,
    soc: number | null,
    batteryW = 0,
  ) => {
    const observedAt = new Date(now).toISOString();
    upsertManagedDeviceTelemetry(db, {
      deviceId: "grid",
      siteId: "home",
      kind: "meter",
      powerW: gridW,
      capacityWh: null,
      socPercent: null,
      productionControlStatus: null,
      state: null,
      observedAt,
    });
    upsertManagedDeviceTelemetry(db, {
      deviceId: "battery",
      siteId: "home",
      kind: "battery",
      powerW: batteryW,
      capacityWh: 4000,
      socPercent: soc,
      productionControlStatus: null,
      state: "idle",
      observedAt,
    });
  };
  observeSite(-1600, 100);
  observe(true);
  const calls: boolean[] = [];
  const errors: string[] = [];
  const failures: boolean[] = [];
  const tick = () =>
    reconcileSolarProductionControl(db, {
      clock: () => new Date(now),
      logError: (message) => errors.push(message),
      setProduction: async (_provider, enabled) => {
        calls.push(enabled);
        if (failures[0] === enabled) {
          failures.shift();
          throw new Error("fixture write failed");
        }
        observe(enabled);
        observeSite(enabled ? -1600 : -600, 100);
        return {
          productionControlStatus: enabled ? "enabled" : "disabled",
          status: "connected",
          currentPowerW: null,
        };
      },
    });
  return {
    db,
    calls,
    errors,
    failures,
    tick,
    observe,
    observeSite,
    setRule,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

for (const cause of [
  "expiry with a fresh negative tariff",
  "lost tariff coverage",
  "changed tariff source",
  "disabled rule",
  "interrupted write",
] as const) {
  test(`restores owned solar production after ${cause}`, async () => {
    const { db, calls, tick, advance, setRule, observe, observeSite } =
      fixture();
    try {
      await tick();
      await tick();
      expect(calls).toEqual([false]);
      if (cause === "expiry with a fresh negative tariff") {
        advance(900_000);
        observe(false);
        observeSite(-600, 100);
      }
      if (cause === "lost tariff coverage")
        db.exec("DELETE FROM price_snapshots");
      if (cause === "changed tariff source") {
        db.exec("UPDATE price_sources SET updated_at = '2026-12-08T12:01:00Z'");
      }
      if (cause === "disabled rule") setRule(false);
      if (cause === "interrupted write")
        db.exec("UPDATE solar_curtailments SET status = 'applying'");
      await tick();
      await tick();
      expect(calls).toEqual([false, true]);
    } finally {
      db.close();
    }
  });
}

test("failed curtailment recovers, retries restoration with backoff, then can retry within the quarter", async () => {
  const { db, calls, errors, failures, tick, advance, observe, observeSite } =
    fixture();
  try {
    failures.push(false, true);
    await tick();
    await tick();
    expect(calls).toEqual([false, true]);
    expect(errors).toHaveLength(2);
    advance(30_000);
    await tick();
    expect(calls).toEqual([false, true, true]);
    advance(30_000);
    observe(true);
    observeSite(-1600, 100);
    await tick();
    expect(calls).toEqual([false, true, true, false]);
  } finally {
    db.close();
  }
});

test("reconciliation leaves a provider that was already disabled alone", async () => {
  const { db, calls, tick, observe, setRule } = fixture();
  try {
    observe(false);
    await tick();
    setRule(false);
    await tick();
    expect(calls).toEqual([]);
  } finally {
    db.close();
  }
});

for (const [condition, gridW, soc, batteryW] of [
  ["PV is needed for on-site load", -500, 100, 0],
  ["the battery has headroom", -1600, 99, 0],
  ["battery discharge contributes to export", -1600, 100, 250],
  ["grid power is missing", null, 100, 0],
  ["battery charge is unknown", -1600, null, 0],
] as const) {
  test(`does not curtail while ${condition}`, async () => {
    const { db, calls, tick, observeSite, advance } = fixture();
    try {
      advance(5_000);
      observeSite(gridW, soc, batteryW);
      await tick();
      expect(calls).toEqual([]);
    } finally {
      db.close();
    }
  });
}

for (const condition of [
  "more load",
  "new battery headroom",
  "stale telemetry",
] as const) {
  test(`restores curtailed production when there is ${condition}`, async () => {
    const { db, calls, tick, observe, observeSite, advance } = fixture();
    try {
      await tick();
      expect(calls).toEqual([false]);
      advance(condition === "stale telemetry" ? 16_000 : 5_000);
      observe(false);
      if (condition === "more load") observeSite(100, 100);
      if (condition === "new battery headroom") observeSite(-600, 95);
      await tick();
      expect(calls).toEqual([false, true]);
    } finally {
      db.close();
    }
  });
}

test("two providers cannot spend the same metered export", async () => {
  const { db, calls, tick } = fixture();
  try {
    db.exec(`INSERT INTO solar_energy_providers (id, site_id, name, plugin, ip_address, enabled, connected, updated_at)
      SELECT 'solar-2', site_id, 'Solar 2', plugin, '192.0.2.4', enabled, connected, updated_at
      FROM solar_energy_providers WHERE id = 'solar'`);
    upsertManagedDeviceTelemetry(db, {
      deviceId: "solar-2",
      siteId: "home",
      kind: "solar-energy-provider",
      capacityWh: null,
      powerW: 1000,
      productionControlStatus: "enabled",
      socPercent: null,
      state: "connected",
      observedAt: stamp,
    });
    await tick();
    await tick();
    expect(calls).toEqual([false]);
  } finally {
    db.close();
  }
});
