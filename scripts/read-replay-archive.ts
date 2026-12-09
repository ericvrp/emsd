import { dirname, join } from "node:path";
import { getDatabasePath } from "../packages/core/src/index";
import { readReplayMonth } from "../apps/daemon/src/replay-archive";

const month = process.argv[2];
if (!month || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
  console.error("Usage: bun scripts/read-replay-archive.ts YYYY-MM (UTC)");
  process.exitCode = 1;
} else {
  try {
    const path = join(dirname(getDatabasePath()), "replay", `${month}.sqlite`);
    for (const event of readReplayMonth(path))
      console.log(JSON.stringify(event));
  } catch (error) {
    console.error(
      `Could not read replay archive for ${month}: ${String(error)}`,
    );
    process.exitCode = 1;
  }
}
