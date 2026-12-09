import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readReplayMonth } from "./replay-archive";

const databaseModule = new URL("./database.ts", import.meta.url).href;
const daemonModule = new URL("./index.ts", import.meta.url).href;
const coreModule = new URL(
  "../../../packages/core/src/index.ts",
  import.meta.url,
).href;

for (const stalled of ["weather", "price"] as const) {
  test(`a stalled ${stalled} response body does not block the other refresh, telemetry, or control`, () => {
    const dir = mkdtempSync(join(tmpdir(), "emsd-cloud-refresh-"));
    const path = join(dir, "test.sqlite");
    try {
      const fixture = `
        import { openDaemonDatabase, readBatteryById, readDynamicPriceSnapshot,
          readManagedDeviceTelemetry, readWeatherForecast } from ${JSON.stringify(databaseModule)};
        import { createBatteryStrategyRuntime, createDefaultBatteryStrategyPlan,
          stringifyBatteryStrategyRuntime } from ${JSON.stringify(coreModule)};
        import { main } from ${JSON.stringify(daemonModule)};
        const stalled = ${JSON.stringify(stalled)};
        const db = openDaemonDatabase();
        const stamp = new Date().toISOString();
        const plan = createDefaultBatteryStrategyPlan({
          strategyMode: "self-consumption", manualState: null, manualTargetSoc: 100,
          manualPowerW: null, manualChargeTargetSoc: 100, manualDischargeTargetSoc: 10,
        }, 10).map(item => ({ ...item, enabled: item.kind === "default" }));
        const runtime = createBatteryStrategyRuntime();
        runtime.pendingPlanSavedAt = stamp;
        db.query("INSERT INTO sites (id, name, location, created_at, updated_at) VALUES ('site-1', 'Home', '52.36, 4.90', ?1, ?1)").run(stamp);
        db.query("INSERT INTO price_sources (id, site_id, name, provider, updated_at) VALUES ('source-1', 'site-1', 'Tibber', 'tibber', ?1)").run(stamp);
        db.query(\`INSERT INTO batteries (
          id, site_id, name, plugin, model, ip_address, enabled, connected, status,
          strategy_plan_json, strategy_runtime_json, updated_at
        ) VALUES ('battery-1', 'site-1', 'Battery', 'indevolt-battery', 'test', '192.0.2.1', 1, 1, 'idle', ?1, ?2, ?3)\`)
          .run(JSON.stringify(plan), stringifyBatteryStrategyRuntime(runtime), stamp);

        let telemetryReads = 0;
        let strategyWrites = 0;
        const weather = { minutely_15: { time: ["2026-04-19T13:15"], shortwave_radiation: [50] } };
        const price = { data: { viewer: { homes: [{
          id: "home-1", currentSubscription: { priceInfo: {
            today: [{ startsAt: stamp, currency: "EUR", total: 0.25 }],
          } },
        }] } } };
        const state = () => ({
          weatherStored: readWeatherForecast(db, "site-1") !== null,
          priceStored: readDynamicPriceSnapshot(db, "site-1") !== null,
          telemetryStored: readManagedDeviceTelemetry(db).some(entry => entry.deviceId === "battery-1"),
          planAcknowledged: readBatteryById(db, "site-1", "battery-1").strategyRuntime.pendingPlanSavedAt === null,
        });

        globalThis.fetch = async (input, init) => {
          const url = String(input);
          if (url.includes("Indevolt.GetData")) {
            telemetryReads += 1;
            return Response.json({ 142: 6, 6000: 0, 6001: 0, 6002: 60, 7101: 1 });
          }
          if (url.includes("Indevolt.SetData")) {
            strategyWrites += 1;
            return Response.json({ result: true });
          }

          const provider = url.includes("api.open-meteo.com")
            ? "weather" : url.includes("api.tibber.com") ? "price" : null;
          if (!provider) throw new Error("Unexpected fixture request");
          const payload = provider === "weather" ? weather : price;
          if (provider !== stalled) return Response.json(payload);

          return {
            ok: true,
            json: () => new Promise(resolve => {
              init.signal.addEventListener("abort", () => {
                console.log("AT_DEADLINE " + JSON.stringify({ ...state(), telemetryReads, strategyWrites }));
                // Simulate a provider returning a valid body after its deadline.
                setTimeout(() => resolve(payload), 10);
                setTimeout(() => {
                  console.log("AFTER_LATE_BODY " + JSON.stringify(state()));
                  db.close();
                  process.kill(process.pid, "SIGTERM");
                }, 70);
              }, { once: true });
            }),
          };
        };

        main({ cloudRequestTimeoutMs: 500, pollIntervalMs: 25 });
      `;
      const run = Bun.spawnSync([process.execPath, "-e", fixture], {
        env: {
          ...process.env,
          EMSD_REPO_ROOT: dir,
          EMSD_DB_PATH: path,
          EMSD_VERBOSE: "0",
          EMSD_SHADOW_ECONOMICS: "0",
          TIBBER_ACCESS_TOKEN: "fixture-token",
          TIBBER_HOME_ID: "",
        },
        timeout: 5000,
      });
      const stdout = run.stdout.toString();
      const stderr = run.stderr.toString();
      if (run.exitCode !== 0)
        throw new Error(`Fixture failed:\n${stdout}\n${stderr}`);

      const atDeadline = parseFixtureState(stdout, "AT_DEADLINE");
      const afterLate = parseFixtureState(stdout, "AFTER_LATE_BODY");
      const expected = {
        weatherStored: stalled === "price",
        priceStored: stalled === "weather",
        telemetryStored: true,
        planAcknowledged: true,
      };
      expect(atDeadline).toMatchObject({ ...expected, strategyWrites: 1 });
      expect(atDeadline.telemetryReads).toBeGreaterThanOrEqual(2);
      expect(afterLate).toEqual(expected);
      const archiveDir = join(dir, "replay");
      const events = readdirSync(archiveDir)
        .filter((name) => name.endsWith(".sqlite"))
        .flatMap((name) => [...readReplayMonth(join(archiveDir, name))]);
      expect(new Set(events.map((event) => event.kind))).toEqual(
        new Set(["quarter", stalled === "price" ? "weather" : "prices"]),
      );

      expect(stderr).toContain(
        `${stalled === "weather" ? "solar forecast" : "price"} refresh failed for site-1: Cloud request timed out after 500 ms`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

function parseFixtureState(stdout: string, marker: string) {
  const line = stdout
    .split("\n")
    .find((value) => value.startsWith(`${marker} `));
  if (!line) throw new Error(`No ${marker} in fixture output:\n${stdout}`);
  return JSON.parse(line.slice(marker.length + 1));
}
