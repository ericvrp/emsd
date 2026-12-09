import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDaemonDatabase, readDaemonLogs } from "./database";
import { RepeatedDaemonLogs } from "./repeated-logs";

test("the first notice and failure remain visible, followed by counted summaries", () => {
  const output: Array<[string, string]> = [];
  const logs = new RepeatedDaemonLogs(
    (level, message) => output.push([level, message]),
    60_000,
  );

  logs.report("info", "battery 1 is already full", 0);
  logs.report("error", "battery 2 telemetry failed", 0);
  logs.report("info", "battery 1 is already full", 5000);
  logs.report("info", "battery 1 is already full", 10_000);
  logs.report("error", "battery 2 telemetry failed", 20_000);
  logs.report("error", "meter telemetry failed", 25_000);
  logs.flush(59_999);
  expect(output).toEqual([
    ["info", "battery 1 is already full"],
    ["error", "battery 2 telemetry failed"],
    ["error", "meter telemetry failed"],
  ]);

  logs.flush(60_000);
  expect(output.slice(3)).toEqual([
    ["info", "battery 1 is already full (repeated 2 more times)"],
    ["error", "battery 2 telemetry failed (repeated 1 more time)"],
  ]);

  logs.report("error", "battery 2 telemetry failed", 65_000);
  logs.report("error", "battery 2 telemetry failed", 70_000);
  logs.flush(120_000);
  expect(output.slice(5)).toEqual([
    ["error", "battery 2 telemetry failed (repeated 2 more times)"],
  ]);

  logs.flush(190_000);
  logs.report("error", "battery 2 telemetry failed", 195_000);
  expect(output.slice(6)).toEqual([["error", "battery 2 telemetry failed"]]);
});

test("persistent telemetry failures appear on stderr and in SQLite as first occurrence and periodic summaries", () => {
  const dir = mkdtempSync(join(tmpdir(), "emsd-repeated-logs-"));
  const path = join(dir, "test.sqlite");
  try {
    const db = openDaemonDatabase(path);
    try {
      const now = new Date().toISOString();
      db.query(
        "INSERT INTO sites (id, name, location, created_at, updated_at) VALUES ('site-1', 'Home', '52.36, 4.90', ?1, ?1)",
      ).run(now);
      db.query(`INSERT INTO batteries (
        id, site_id, name, plugin, model, ip_address, enabled, connected, status, updated_at
      ) VALUES ('battery-1', 'site-1', 'Battery', 'indevolt-battery', 'test', '192.0.2.1', 1, 0, 'offline', ?1)`).run(
        now,
      );
    } finally {
      db.close();
    }

    const daemonModule = new URL("./index.ts", import.meta.url).href;
    const run = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
      import { main } from ${JSON.stringify(daemonModule)};
      globalThis.fetch = async (input) => {
        if (String(input).includes("api.open-meteo.com")) return Response.json({});
        throw new Error("fixture read unavailable");
      };
      main({ pollIntervalMs: 20, logRepeatIntervalMs: 80 });
      setTimeout(() => process.kill(process.pid, "SIGTERM"), 350);
    `,
      ],
      {
        env: {
          ...process.env,
          EMSD_REPO_ROOT: dir,
          EMSD_DB_PATH: path,
          EMSD_VERBOSE: "0",
          EMSD_SHADOW_ECONOMICS: "0",
        },
        timeout: 5000,
      },
    );
    const stderr = run.stderr.toString();
    if (run.exitCode !== 0)
      throw new Error(`Fixture failed:\n${run.stdout.toString()}\n${stderr}`);

    const check = openDaemonDatabase(path);
    try {
      const failures = readDaemonLogs(check).filter((log) =>
        log.message.includes("battery telemetry poll failed"),
      );
      expect(failures[0]?.message).toContain("fixture read unavailable");
      expect(failures[0]?.message).not.toContain("(repeated");
      expect(
        failures.filter((log) => log.message.includes("(repeated")).length,
      ).toBeGreaterThanOrEqual(2);
      for (const log of failures) {
        expect(log.level).toBe("error");
        expect(stderr).toContain(log.message);
      }
    } finally {
      check.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
