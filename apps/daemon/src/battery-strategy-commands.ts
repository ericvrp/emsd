import type { Database } from "bun:sqlite";
import {
  type BatteryRecord,
  type BatteryStrategyCommandStatus,
  type BatteryStrategyRecord,
  type BatteryStrategyTargetMethod,
  clearActiveBatteryStrategyRuntime,
  getBatteryStrategyDisplayLabel,
  getBatteryStrategyDisplayState,
  getBatteryStrategyItemLabel,
  resolveBatteryStrategyFromPlanItem,
} from "@emsd/core";
import {
  createBatteryPlugin,
  resolveEffectiveBatteryStrategy,
} from "../../ems/src/battery-plugins";
import {
  readBatteryById,
  updateBatteryStrategyRuntime,
  updateBatteryStrategyState,
  upsertBatteryStrategyHistoryState,
} from "./database";

export interface BatteryStrategyIntent {
  version: 1;
  strategy: BatteryStrategyRecord;
  manualModeActive: boolean;
  manualLabel: string | null;
  targetMethod: BatteryStrategyTargetMethod | null;
  targetDurationMinutes: number | null;
  targetEndTime: string | null;
  expiresAt?: string;
  autoTargetTime: string | null;
}

interface CommandRow {
  id: number;
  site_id: string;
  battery_id: string;
  intent_json: string;
  status: BatteryStrategyCommandStatus["status"];
  message: string | null;
  recovery_required: number;
  cancelled: number;
}

function toStatus(row: CommandRow): BatteryStrategyCommandStatus {
  return {
    id: row.id,
    batteryId: row.battery_id,
    status: row.status,
    message: row.message,
  };
}

function hasBatteryStrategyCommandQueue(db: Database): boolean {
  return (
    db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'battery_strategy_commands'",
      )
      .get() !== null
  );
}

export function enqueueBatteryStrategyCommands(
  db: Database,
  siteId: string,
  commands: Array<{ batteryId: string; intent: BatteryStrategyIntent }>,
): BatteryStrategyCommandStatus[] {
  if (!hasBatteryStrategyCommandQueue(db)) {
    throw new Error(
      "Battery strategy queue is unavailable. Start the updated daemon to initialize it.",
    );
  }
  const submittedAt = new Date();
  return db
    .transaction(() =>
      commands.map(({ batteryId, intent }) => {
        const battery = readBatteryById(db, siteId, batteryId);
        if (intent.manualModeActive && intent.targetMethod === "end-time") {
          const time = intent.targetEndTime ?? "";
          if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
            throw new Error("End time must use HH:mm.");
          }
          const deadline = new Date(submittedAt);
          deadline.setHours(
            Number(time.slice(0, 2)),
            Number(time.slice(3)),
            0,
            0,
          );
          if (deadline <= submittedAt) deadline.setDate(deadline.getDate() + 1);
          intent = { ...intent, expiresAt: deadline.toISOString() };
        }
        const message = !battery?.enabled
          ? "Battery is disabled or no longer exists."
          : null;
        db.query(`
      UPDATE battery_strategy_commands SET status = 'failed', message = 'Superseded by a newer request.'
      WHERE site_id = ?1 AND battery_id = ?2 AND status = 'pending'
    `).run(siteId, batteryId);
        const row = db
          .query<CommandRow, [string, string, string, string, string | null]>(`
      INSERT INTO battery_strategy_commands (site_id, battery_id, intent_json, status, message)
      VALUES (?1, ?2, ?3, ?4, ?5) RETURNING *
    `)
          .get(
            siteId,
            batteryId,
            JSON.stringify(intent),
            message ? "failed" : "pending",
            message,
          );
        if (!row)
          throw new Error(`Could not queue battery strategy for ${batteryId}`);
        return toStatus(row);
      }),
    )
    .immediate();
}

export function readBatteryStrategyCommandStatuses(
  db: Database,
  siteId: string,
  ids: number[],
): BatteryStrategyCommandStatus[] {
  return ids.flatMap((id) => {
    const row = db
      .query<CommandRow, [string, number]>(
        "SELECT * FROM battery_strategy_commands WHERE site_id = ?1 AND id = ?2",
      )
      .get(siteId, id);
    return row ? [toStatus(row)] : [];
  });
}

/** Run in the same transaction as the plan or device change. */
export function cancelBatteryStrategyCommands(
  db: Database,
  siteId: string,
  reason: string,
  batteryId: string | null = null,
): void {
  if (!hasBatteryStrategyCommandQueue(db)) return;
  db.query(`
    UPDATE battery_strategy_commands
    SET cancelled = 1,
        status = CASE WHEN status = 'pending' THEN 'failed' ELSE status END,
        message = ?2
    WHERE site_id = ?1 AND status IN ('pending', 'running')
      AND (?3 IS NULL OR battery_id = ?3)
  `).run(siteId, reason, batteryId);
}

export async function processBatteryStrategyCommands(
  db: Database,
): Promise<Set<string>> {
  const blocked = new Set<string>();
  const recover = db
    .query<CommandRow, []>(`
    SELECT * FROM battery_strategy_commands WHERE recovery_required = 1 ORDER BY id
  `)
    .all();

  for (const row of recover) {
    // A previous write was interrupted or rejected, so do not replay it.
    if (row.status === "running") {
      failCommand(
        db,
        row.id,
        row.message ?? "Daemon interrupted the device write.",
      );
    }
    const battery = readBatteryById(db, row.site_id, row.battery_id);
    if (!battery) {
      clearRecovery(db, row.id);
      continue;
    }
    if (!(await recoverSelfConsumption(db, row, battery))) {
      blocked.add(row.battery_id);
    }
  }

  const pending = db
    .query<CommandRow, []>(`
    SELECT * FROM battery_strategy_commands WHERE status = 'pending' ORDER BY id
  `)
    .all();
  for (const row of pending) {
    if (blocked.has(row.battery_id)) continue;
    let intent: BatteryStrategyIntent;
    try {
      intent = JSON.parse(row.intent_json) as BatteryStrategyIntent;
      if (intent?.version !== 1 || !intent.strategy) {
        throw new Error("Unsupported or incomplete battery strategy intent.");
      }
    } catch (error) {
      failCommand(
        db,
        row.id,
        error instanceof Error ? error.message : String(error),
      );
      continue;
    }

    const battery = db
      .transaction(() => {
        const current = readBatteryById(db, row.site_id, row.battery_id);
        if (!current?.enabled) {
          failCommand(db, row.id, "Battery is disabled or no longer exists.");
          return null;
        }
        if (intent.manualModeActive && intent.targetMethod === "end-time") {
          const deadline = Date.parse(intent.expiresAt ?? "");
          if (!Number.isFinite(deadline) || deadline <= Date.now()) {
            failCommand(
              db,
              row.id,
              "The requested end time has passed or is unavailable.",
            );
            return null;
          }
        }
        const claimed = db
          .query(`
        UPDATE battery_strategy_commands SET status = 'running', recovery_required = 1
        WHERE id = ?1 AND status = 'pending'
      `)
          .run(row.id);
        return claimed.changes === 1 ? current : null;
      })
      .immediate();
    if (!battery) continue;

    try {
      const strategy = resolveEffectiveBatteryStrategy(
        battery,
        intent.strategy,
      );
      await createBatteryPlugin(battery).setStrategy(strategy);
      const committed = db
        .transaction(() => {
          const current = readBatteryById(db, row.site_id, row.battery_id);
          const command = db
            .query<CommandRow, [number]>(
              "SELECT * FROM battery_strategy_commands WHERE id = ?1",
            )
            .get(row.id);
          if (
            !current?.enabled ||
            command?.cancelled ||
            command?.status !== "running"
          ) {
            failCommand(
              db,
              row.id,
              command?.message ??
                "Battery was disabled during the device write.",
            );
            return false;
          }
          commitAppliedStrategy(db, current, strategy, intent);
          db.query(`
          UPDATE battery_strategy_commands SET status = 'applied', recovery_required = 0
          WHERE id = ?1
        `).run(row.id);
          return true;
        })
        .immediate();
      if (committed) continue;
    } catch (error) {
      failCommand(
        db,
        row.id,
        error instanceof Error ? error.message : String(error),
      );
    }

    const current = readBatteryById(db, row.site_id, row.battery_id);
    if (!current) clearRecovery(db, row.id);
    else if (!(await recoverSelfConsumption(db, row, current))) {
      blocked.add(row.battery_id);
    }
  }
  return blocked;
}

function failCommand(db: Database, id: number, message: string): void {
  db.query(`
    UPDATE battery_strategy_commands SET status = 'failed', message = ?2
    WHERE id = ?1 AND status IN ('pending', 'running')
  `).run(id, message);
}

function clearRecovery(db: Database, id: number): void {
  db.query(
    "UPDATE battery_strategy_commands SET recovery_required = 0 WHERE id = ?1",
  ).run(id);
}

async function recoverSelfConsumption(
  db: Database,
  row: CommandRow,
  battery: BatteryRecord,
): Promise<boolean> {
  const strategy = resolveBatteryStrategyFromPlanItem({
    item: null,
    minimumDischargePercent: battery.minimumDischargePercent,
    maximumChargePowerW: battery.maximumChargePowerW,
    maximumDischargePowerW: battery.maximumDischargePowerW,
  });
  try {
    await createBatteryPlugin(battery).setStrategy(strategy);
  } catch {
    // Keep recovery pending; suppress scheduling until a write succeeds.
    return false;
  }
  db.transaction(() => {
    const current = readBatteryById(db, row.site_id, row.battery_id);
    if (
      current &&
      (current.strategyMode !== "self-consumption" ||
        current.manualModeActive ||
        current.strategyRuntime.activeItemId ||
        current.strategyRuntime.pendingAutomaticWriteItemId)
    ) {
      commitAppliedStrategy(db, current, strategy, null);
    }
    clearRecovery(db, row.id);
  }).immediate();
  return true;
}

function commitAppliedStrategy(
  db: Database,
  battery: BatteryRecord,
  strategy: BatteryStrategyRecord,
  intent: BatteryStrategyIntent | null,
): void {
  const appliedAt = new Date().toISOString();
  const manual = intent?.manualModeActive === true;
  const auto = manual && intent.targetMethod === "auto";
  updateBatteryStrategyState(db, {
    batteryId: battery.id,
    siteId: battery.siteId,
    strategy,
    manualModeActive: manual,
    manualModeStarted:
      manual &&
      !(
        strategy.strategyMode === "manual" &&
        (strategy.manualState === "charging" ||
          strategy.manualState === "discharging")
      ),
  });
  updateBatteryStrategyRuntime(db, {
    batteryId: battery.id,
    siteId: battery.siteId,
    strategyRuntime: {
      ...clearActiveBatteryStrategyRuntime(battery.strategyRuntime),
      manualLabel: manual ? intent.manualLabel : null,
      manualTargetMethod: manual ? (intent.targetMethod ?? "soc") : null,
      manualTargetDurationMinutes:
        manual && intent.targetMethod === "duration"
          ? intent.targetDurationMinutes
          : null,
      manualTargetEndTime:
        manual && intent.targetMethod === "end-time"
          ? intent.targetEndTime
          : null,
      activeExpiresAt: manual ? (intent.expiresAt ?? null) : null,
      activeTargetSocPercent: auto ? strategy.manualTargetSoc : null,
      activeTargetTime: auto ? intent.autoTargetTime : null,
      manualTargetStartedAt: manual ? appliedAt : null,
    },
  });
  const updated = readBatteryById(db, battery.siteId, battery.id);
  if (!updated)
    throw new Error(
      `Battery disappeared while recording applied state: ${battery.id}`,
    );
  upsertBatteryStrategyHistoryState(db, {
    activeItemId: null,
    batteryId: battery.id,
    displayLabel: getBatteryStrategyDisplayLabel(updated),
    displayState: getBatteryStrategyDisplayState(updated),
    endedAt: null,
    itemLabel: getBatteryStrategyItemLabel(updated),
    manualState: strategy.manualState,
    observedAt: appliedAt,
    siteId: battery.siteId,
    source: manual ? "manual" : "automatic",
    startedAt: appliedAt,
    strategyMode: strategy.strategyMode,
  });
}
