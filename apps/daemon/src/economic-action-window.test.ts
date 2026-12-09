import { expect, test } from "bun:test";
import {
  type BatteryStrategyRecord,
  BatteryStrategyTriggerKind,
  clearActiveBatteryStrategyRuntime,
  createBatteryStrategyRuntime,
  createDefaultBatteryStrategyPlan,
  stringifyBatteryStrategyRuntime,
} from "@emsd/core";
import {
  openDaemonDatabase,
  readBatteryById,
  updateBatteryStrategyRuntime,
} from "./database";
import { recordPendingAutomaticWrite } from "./index";

test("competing economic writes cannot claim the same battery quarter, even from stale state", () => {
  const db = openDaemonDatabase(":memory:");
  try {
    const now = new Date("2026-04-19T13:03:00Z");
    const marker = new Date("2026-04-19T13:00:00Z");
    const stamp = now.toISOString();
    const strategy: BatteryStrategyRecord = {
      strategyMode: "self-consumption",
      manualState: null,
      manualPowerW: null,
      manualChargeTargetSoc: 100,
      manualDischargeTargetSoc: 10,
      manualTargetSoc: 100,
    };
    const plan = createDefaultBatteryStrategyPlan(strategy, 10);
    const importItem = plan.find(
      (item) => item.triggerKind === BatteryStrategyTriggerKind.ImportShortage,
    );
    const exportItem = plan.find(
      (item) => item.triggerKind === BatteryStrategyTriggerKind.ExportSurplus,
    );
    if (!importItem || !exportItem) throw new Error("Missing test built-ins");

    db.query(
      "INSERT INTO sites (id, name, created_at, updated_at) VALUES ('site-1', 'House', ?1, ?1)",
    ).run(stamp);
    db.query(`INSERT INTO batteries (
      id, site_id, name, plugin, model, ip_address, enabled, connected, status,
      strategy_plan_json, strategy_runtime_json, updated_at
    ) VALUES ('battery-1', 'site-1', 'Battery', 'indevolt-battery', 'test', '192.0.2.1', 1, 1, 'idle', ?1, ?2, ?3)`).run(
      JSON.stringify(plan),
      stringifyBatteryStrategyRuntime(createBatteryStrategyRuntime()),
      stamp,
    );

    const readBattery = () => {
      const current = readBatteryById(db, "site-1", "battery-1");
      if (!current) throw new Error("Missing test battery");
      return current;
    };
    const stale = readBattery();
    const first = recordPendingAutomaticWrite(
      db,
      stale,
      importItem.id,
      marker,
      now,
      true,
    );
    expect(first?.pendingAutomaticWriteItemId).toBe(importItem.id);
    expect(first?.economicActionWindowUntil).toBe("2026-04-19T13:15:00.000Z");
    expect(
      recordPendingAutomaticWrite(db, stale, exportItem.id, marker, now, true),
    ).toBeNull();

    // A successful early completion or recovery clears the active state, but
    // must not let an opposing action reuse the same headroom in this quarter.
    updateBatteryStrategyRuntime(db, {
      batteryId: stale.id,
      siteId: stale.siteId,
      strategyRuntime: clearActiveBatteryStrategyRuntime(
        readBattery().strategyRuntime,
      ),
    });
    const afterRecovery = readBattery();
    expect(
      afterRecovery.strategyRuntime.pendingAutomaticWriteItemId,
    ).toBeNull();
    expect(
      recordPendingAutomaticWrite(
        db,
        afterRecovery,
        exportItem.id,
        marker,
        new Date("2026-04-19T13:14:59Z"),
        true,
      ),
    ).toBeNull();
    expect(readBattery().strategyRuntime.lastTriggeredAtByItemId).toEqual({
      [importItem.id]: marker.toISOString(),
    });

    const nextWindow = new Date("2026-04-19T13:15:00Z");
    expect(
      recordPendingAutomaticWrite(
        db,
        stale,
        exportItem.id,
        nextWindow,
        nextWindow,
        true,
      ),
    ).toBeNull();
    expect(
      recordPendingAutomaticWrite(
        db,
        readBattery(),
        exportItem.id,
        nextWindow,
        nextWindow,
        true,
      ),
    ).toMatchObject({
      pendingAutomaticWriteItemId: exportItem.id,
      economicActionWindowUntil: "2026-04-19T13:30:00.000Z",
    });
  } finally {
    db.close();
  }
});
