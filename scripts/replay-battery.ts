import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { readReplayMonth } from "../apps/daemon/src/replay-archive";
import { simulateReplayArchive } from "../apps/daemon/src/replay-simulation";
import { getDatabasePath } from "../packages/core/src/index";

function run(args: string[]) {
  const [batteryId, from, until] = args;
  const startMs = Date.parse(from ?? "");
  const endMs = Date.parse(until ?? "");
  const hasOffset = (value: string | undefined) =>
    /(?:Z|[+-]\d\d:\d\d)$/.test(value ?? "");
  if (
    args.length !== 3 ||
    !batteryId ||
    !hasOffset(from) ||
    !hasOffset(until) ||
    !(endMs > startMs)
  ) {
    throw new Error(
      "Usage: bun scripts/replay-battery.ts BATTERY_ID START_ISO END_ISO (include Z or UTC offset)",
    );
  }
  const database = getDatabasePath();
  const directory = join(dirname(database), "replay");
  const months = [];
  const cursor = new Date(startMs - 14 * 86_400_000);
  cursor.setUTCDate(1);
  cursor.setUTCHours(0, 0, 0, 0);
  while (cursor.getTime() < endMs + 900_000) {
    const month = cursor.toISOString().slice(0, 7);
    const path = join(directory, `${month}.sqlite`);
    months.push({
      month,
      path,
      bytes: existsSync(path) ? statSync(path).size : null,
    });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }

  function* events() {
    for (const month of months) {
      if (month.bytes !== null) yield* readReplayMonth(month.path);
    }
  }

  let manualWindows: { startMs: number; endMs: number }[] | undefined;
  if (existsSync(database)) {
    const db = new Database(database, { readonly: true });
    try {
      manualWindows = db
        .query<
          { started_at: string; ended_at: string | null },
          [string, string, string]
        >(
          `SELECT started_at, ended_at FROM battery_strategy_history
         WHERE battery_id = ?1 AND source = 'manual'
         AND started_at < ?3 AND (ended_at IS NULL OR ended_at > ?2)`,
        )
        .all(
          batteryId,
          new Date(startMs).toISOString(),
          new Date(endMs).toISOString(),
        )
        .map((row) => ({
          startMs: Date.parse(row.started_at),
          endMs: row.ended_at
            ? Date.parse(row.ended_at)
            : Number.POSITIVE_INFINITY,
        }));
    } finally {
      db.close();
    }
  }
  const result = simulateReplayArchive({
    batteryId,
    startMs,
    endMs,
    events: events(),
    ...(manualWindows === undefined ? {} : { manualWindows }),
  });
  console.log(
    JSON.stringify(
      {
        mode: "as-of policy decisions, scored on measured quarter-average load and solar",
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        requestedMs: endMs - startMs,
        manualEvidence:
          manualWindows === undefined
            ? "archive frames only"
            : "archive frames plus retained operational manual history",
        months: months.map(({ month, bytes }) => ({ month, bytes })),
        ...result,
      },
      null,
      2,
    ),
  );
}
try {
  run(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
