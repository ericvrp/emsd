import type { Database } from "bun:sqlite";
import { openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type BatteryRecord,
  type BatteryStrategyPlanItem,
  BatteryStrategyTriggerKind,
  type DaemonLogLevel,
  type DynamicPriceSnapshotRecord,
  type DynamicPriceSourceRecord,
  EMSD_NAME,
  type ManagedDeviceTelemetryRecord,
  type NormalizedBatteryInfo,
  type SiteRecord,
  type WeatherForecastRecord,
  type WeatherForecastSourceRecord,
  acknowledgePendingBatteryStrategyPlan,
  clearActiveBatteryStrategyRuntime,
  ensureParentDirectory,
  formatBatteryStrategyDisplayState,
  formatBatteryStrategyTriggerKindLabel,
  getBatteryStrategyDisplayLabel,
  getBatteryStrategyDisplayState,
  getBatteryStrategyItemLabel,
  getDaemonLockPath,
  getDatabasePath,
  isBatteryStrategyPriceTrigger,
  isBatteryStrategyTriggerNeedingPriceSamples,
  isDelayedChargingAutoDischargeItem,
  resolveBatteryStrategyFromPlanItem,
  resolveEstimatedManualState,
} from "@emsd/core";
import {
  createBatteryPlugin,
  resolveEffectiveBatteryStrategy,
} from "../../ems/src/battery-plugins";
import { fetchMeterTelemetry } from "../../ems/src/discover";
import { getDynamicPriceSnapshot } from "../../ems/src/plugins/price";
import {
  getSolarEnergyProviderNormalizedInfo,
  setSolarEnergyProviderProductionEnabled,
} from "../../ems/src/plugins/solar-energy-provider";
import { getWeatherForecast } from "../../ems/src/plugins/solar-forecast";
import { processBatteryStrategyCommands } from "./battery-strategy-commands";
import { CLOUD_REQUEST_TIMEOUT_MS, runCloudRequest } from "./cloud-request";
import { formatDaemonHelpText, parseDaemonOptions } from "./daemon-options";
import {
  DAEMON_LOG_PRUNE_BATCH_SIZE,
  completeSolarEnergyProviderControlRequest,
  insertDaemonLog,
  markSolarEnergyProviderControlRequestRunning,
  openDaemonDatabase,
  pruneDaemonLogs,
  readBatteries,
  readBatteryById,
  readBatteryPowerSamples,
  readCurrentDynamicPriceSamples,
  readDynamicPriceSnapshot,
  readDynamicPriceSources,
  readManagedDeviceTelemetry,
  readMeters,
  readP1MeterSamples,
  readPendingSolarEnergyProviderControlRequests,
  readSites,
  readSolarEnergyProviderSamples,
  readSolarEnergyProviders,
  readSolarForecastSamples,
  readWeatherForecast,
  readWeatherForecastSources,
  updateBatteryManualModeStarted,
  updateBatteryStrategyRuntime,
  updateBatteryStrategyState,
  upsertBatteryStrategyHistoryState,
  upsertDynamicPriceSnapshot,
  upsertManagedDeviceTelemetry,
  upsertWeatherForecast,
} from "./database";
import {
  prepareEconomicBatteryAction,
  replayEconomicBatteryAction,
  estimateDynamicPriceTarget,
  formatImportShortageDynamicTargetForLog,
  resolveCurrentExpectedSolarSurplus,
} from "./dynamic-price-target";
import {
  hasRecentEconomicShadowDecision,
  recordEconomicDecision,
} from "./economic-decision-log";
import { ReplayArchive } from "./replay-archive";
import { RepeatedDaemonLogs } from "./repeated-logs";
import {
  clearSolarCurtailment,
  reconcileSolarProductionControl,
} from "./solar-production-control";
import {
  formatAutomaticStrategyAppliedSummary,
  formatFallbackStrategyRestoreSummary,
  formatManualStrategyAppliedSummary,
  formatScheduledStrategyCompletionSummary,
  formatScheduledStrategyStartedSummary,
  formatStrategyPlanAppliedSummary,
} from "./strategy-log";
import {
  describeStrategyPlanItem,
  formatDaemonLogTimestamp,
  formatScheduledItemCompletion,
  getAutomaticActionExpiry,
  getAutomaticActionProgress,
  getAutomaticActionStopReason,
  getDaemonTimeZoneLabel,
  getDelayedChargePrepSkipReason,
  getNextStrategyTriggerAt,
  getEconomicActionWindowEnd,
  getScheduledItemCompletion,
  getProjectedEconomicActionKind,
  getProjectedEconomicActionExpiry,
  getStrategyRuntimeTriggerAt,
  getStrategyTriggerAt,
  hasCurrentPriceInterval,
  isDelayedChargePrepItem,
  isEconomicActionWindowReserved,
  isItemAlreadyTriggeredToday,
  needsCompletionTracking,
  shouldMarkScheduledItemObserved,
  shouldSkipScheduledItem,
  shouldWaitForObservedStart,
} from "./strategy-scheduler";
import {
  getCurrentSiteSolarPowerW,
  getScheduledStartSkipReason,
} from "./strategy-start-guard";

const lockPath = getDaemonLockPath();
const POLL_INTERVAL_MS = 5_000;
const LOG_PRUNE_INTERVAL_MS = 60_000;
const LOG_PRUNE_BACKLOG_INTERVAL_MS = 1_000;
const FORECAST_REFRESH_INTERVAL_MS = 15 * 60 * 1_000;
const DYNAMIC_PRICE_REFRESH_INTERVAL_MS = 15 * 60 * 1_000;
const FORECAST_HOURS = 48;
const FORECAST_PERIOD_MINUTES = 15;

let daemonLogDb: Database | null = null;
let repeatedLogs = new RepeatedDaemonLogs(writeDaemonLog);

class DaemonStartupError extends Error {}

interface BatteryControlSnapshot {
  manualModeActive: boolean;
  manualSignature: string;
  strategyPlanSignature: string;
}

function acquireDaemonLock(): void {
  ensureParentDirectory(lockPath);

  try {
    const fd = openSync(lockPath, "wx");
    writeFileSync(fd, `${process.pid}\n`);
    return;
  } catch (error) {
    const existingPid = Number.parseInt(readFileSync(lockPath, "utf8"), 10);

    if (!Number.isNaN(existingPid)) {
      try {
        process.kill(existingPid, 0);
        throw new DaemonStartupError(
          `${EMSD_NAME} daemon is already running with PID ${existingPid}.`,
        );
      } catch (signalError) {
        if ((signalError as NodeJS.ErrnoException).code !== "ESRCH") {
          throw signalError;
        }
      }
    }

    rmSync(lockPath, { force: true });

    const retryFd = openSync(lockPath, "wx");
    writeFileSync(retryFd, `${process.pid}\n`);
  }
}

export function main({
  cloudRequestTimeoutMs = CLOUD_REQUEST_TIMEOUT_MS,
  pollIntervalMs = POLL_INTERVAL_MS,
  logRepeatIntervalMs,
}: {
  cloudRequestTimeoutMs?: number;
  pollIntervalMs?: number;
  logRepeatIntervalMs?: number;
} = {}): void {
  const parsedOptions = parseDaemonOptions(process.argv.slice(2));

  if (parsedOptions === null) {
    console.log(formatDaemonHelpText("daemon"));
    return;
  }

  const options = parsedOptions;
  process.env.EMSD_VERBOSE = options.verbose ? "1" : "0";

  acquireDaemonLock();

  const db = openDaemonDatabase();
  daemonLogDb = db;
  const replayArchive = new ReplayArchive(
    join(dirname(getDatabasePath()), "replay"),
  );
  let archivedQuarter: string | null = null;
  let seededMonth: string | null = null;

  function recordReplayRevision(
    kind: "prices" | "weather",
    siteId: string,
    snapshot: DynamicPriceSnapshotRecord | WeatherForecastRecord,
  ): void {
    const now = new Date();
    try {
      replayArchive.record(
        kind,
        JSON.stringify([siteId, snapshot.generatedAt]),
        now,
        { siteId, snapshot },
      );
    } catch (error) {
      logError(`replay archive revision failed: ${String(error)}`);
    }
  }

  function archiveQuarter(now: Date): void {
    const quarterMs = 15 * 60_000;
    const quarter = new Date(Math.floor(now.getTime() / quarterMs) * quarterMs);
    const stamp = quarter.toISOString();
    if (archivedQuarter === stamp) return;
    try {
      const month = stamp.slice(0, 7);
      if (seededMonth !== month) {
        for (const site of readSites(db)) {
          const weather = readWeatherForecast(db, site.id);
          const prices = readDynamicPriceSnapshot(db, site.id);
          if (weather) recordReplayRevision("weather", site.id, weather);
          if (prices) recordReplayRevision("prices", site.id, prices);
        }
        seededMonth = month;
      }
      const previous = new Date(quarter.getTime() - quarterMs).toISOString();
      const readInterval = (
        table:
          | "p1_meter_samples"
          | "battery_power_samples"
          | "solar_energy_provider_samples",
      ) =>
        db
          .query(`SELECT * FROM ${table} WHERE period_start = ?1`)
          .all(previous);
      replayArchive.record("quarter", stamp, now, {
        version: 1,
        quarterStart: stamp,
        sites: readSites(db),
        batteries: readBatteries(db),
        meters: readMeters(db),
        solarProviders: readSolarEnergyProviders(db),
        telemetry: readManagedDeviceTelemetry(db),
        priceSources: readDynamicPriceSources(db).map(
          ({ id, siteId, provider, exportDeduction, updatedAt }) => ({
            id,
            siteId,
            provider,
            exportDeduction,
            updatedAt,
          }),
        ),
        completedInterval: {
          periodStart: previous,
          meter: readInterval("p1_meter_samples"),
          battery: readInterval("battery_power_samples"),
          solar: readInterval("solar_energy_provider_samples"),
        },
      });
      archivedQuarter = stamp;
    } catch (error) {
      logError(`replay archive quarter failed: ${String(error)}`);
    }
  }
  repeatedLogs = new RepeatedDaemonLogs(writeDaemonLog, logRepeatIntervalMs);
  const batteries = readBatteries(db);
  const meters = readMeters(db);
  const solarEnergyProviders = readSolarEnergyProviders(db);

  logInfo(`========== ${EMSD_NAME} daemon is starting ==========`);
  if (options.shadowEconomics) {
    logInfo(
      "Economic shadow collection enabled for Import shortage and Export surplus.",
    );
  }
  // logInfo(`SQLite database: ${getDatabasePath()}`);
  // logInfo(`Connected batteries: ${batteries.length}`);
  // logInfo(`Connected meters: ${meters.length}`);
  // logInfo(`Connected solar energy providers: ${solarEnergyProviders.length}`);
  // logInfo(`Daemon local time zone: ${getDaemonTimeZoneLabel()}`);
  // logInfo(`Polling managed devices every ${POLL_INTERVAL_MS / 1000} seconds.`);
  // logInfo(
  //   `Refreshing solar forecasts at most every ${FORECAST_REFRESH_INTERVAL_MS / 60_000} minutes.`,
  // );
  // logInfo(
  //   `Refreshing dynamic prices at most every ${DYNAMIC_PRICE_REFRESH_INTERVAL_MS / 60_000} minutes.`,
  // );

  let pollInFlight = false;
  let refreshInFlight = false;
  const observedBatteryControls = new Map(
    batteries.map((battery) => [
      battery.id,
      createBatteryControlSnapshot(battery),
    ]),
  );

  function observeBatteryControlChanges(
    currentBatteries: BatteryRecord[],
    now: Date,
    verbose = options.verbose,
  ): void {
    for (const battery of currentBatteries) {
      logAppliedBatteryControlChanges(
        db,
        observedBatteryControls.get(battery.id),
        battery,
        now,
        verbose,
      );
      observedBatteryControls.set(
        battery.id,
        createBatteryControlSnapshot(battery),
      );
    }

    for (const batteryId of observedBatteryControls.keys()) {
      if (!currentBatteries.some((battery) => battery.id === batteryId)) {
        observedBatteryControls.delete(batteryId);
      }
    }
  }

  async function refreshSiteData(forceRefresh = false): Promise<void> {
    if (refreshInFlight) {
      return;
    }

    refreshInFlight = true;

    try {
      const sites = readSites(db);
      const dynamicPriceSources = readDynamicPriceSources(db);
      const weatherSources = readWeatherForecastSources(db);

      const results = await Promise.allSettled([
        refreshWeatherForecasts(
          db,
          sites,
          weatherSources,
          options.verbose,
          cloudRequestTimeoutMs,
          forceRefresh,
          recordReplayRevision,
        ),
        refreshDynamicPrices(
          db,
          sites,
          dynamicPriceSources,
          options.verbose,
          cloudRequestTimeoutMs,
          forceRefresh,
          recordReplayRevision,
        ),
      ]);
      for (const result of results) {
        if (result.status === "rejected") {
          logError(`cloud refresh failed: ${String(result.reason)}`);
        }
      }
    } finally {
      refreshInFlight = false;
    }
  }

  async function pollTelemetry(): Promise<void> {
    if (pollInFlight) {
      return;
    }

    pollInFlight = true;

    try {
      const blockedBatteries = await processBatteryStrategyCommands(db);
      await processPendingSolarEnergyProviderControlRequests(
        db,
        options.verbose,
      );

      await reconcileSolarProductionControl(db, { logError });

      const polledBatteries = readBatteries(db);
      const polledMeters = readMeters(db);
      const pollStartedAt = new Date();
      const polledSolarEnergyProviders = readSolarEnergyProviders(db);

      observeBatteryControlChanges(polledBatteries, pollStartedAt);

      const results = await Promise.allSettled([
        ...polledBatteries.map(async (polledBattery) => {
          const sample = await createBatteryPlugin(polledBattery)
            .getNormalizedInfo()
            .catch((error: unknown) => {
              logError(
                `battery telemetry poll failed for ${polledBattery.id} at ${polledBattery.ipAddress}: ${error instanceof Error ? error.message : String(error)}`,
              );
              return null;
            });

          const battery = readBatteryById(
            db,
            polledBattery.siteId,
            polledBattery.id,
          );
          if (!battery) {
            return;
          }

          const canControl = !blockedBatteries.has(battery.id);
          if (canControl && !battery.manualModeActive) {
            const stopReason = !battery.enabled
              ? "battery was disabled"
              : getAutomaticActionStopReason({
                  battery,
                  item: getActiveStrategyPlanItem(battery),
                  now: new Date(),
                  sample,
                });
            const itemId =
              battery.strategyRuntime.pendingAutomaticWriteItemId ??
              battery.strategyRuntime.activeItemId;
            if (stopReason && itemId) {
              await stopAutomaticAction(db, battery, itemId, stopReason);
              return;
            }
          }

          if (
            canControl &&
            battery.enabled &&
            sample &&
            shouldMarkManualModeStarted(battery, sample)
          ) {
            updateBatteryManualModeStarted(db, {
              batteryId: battery.id,
              siteId: battery.siteId,
              manualModeStarted: true,
            });
          }

          if (
            canControl &&
            battery.manualModeActive &&
            (!battery.enabled ||
              shouldRestoreDefaultStrategy(battery, sample, new Date()))
          ) {
            const fallbackItem = getFallbackStrategyPlanItem(battery);
            const fallbackStrategy = resolveBatteryStrategyFromPlanItem({
              item: fallbackItem,
              minimumDischargePercent: battery.minimumDischargePercent,
              maximumChargePowerW: battery.maximumChargePowerW,
              maximumDischargePowerW: battery.maximumDischargePowerW,
            });

            logInfoWithVerboseDetails(
              options.verbose,
              formatFallbackStrategyRestoreSummary(battery.id, fallbackItem),
              `restoring default strategy for ${battery.id} after manual mode completed: ${describeStrategyPlanItem(fallbackItem)}`,
            );

            await createBatteryPlugin(battery)
              .setStrategy(fallbackStrategy)
              .then(() => {
                const nextRuntime = acknowledgePendingBatteryStrategyPlan(
                  clearActiveBatteryStrategyRuntime(battery.strategyRuntime),
                  pollStartedAt,
                );

                updateBatteryStrategyState(db, {
                  batteryId: battery.id,
                  siteId: battery.siteId,
                  manualModeActive: false,
                  manualModeStarted: false,
                  strategy: fallbackStrategy,
                });
                updateBatteryStrategyRuntime(db, {
                  batteryId: battery.id,
                  siteId: battery.siteId,
                  strategyRuntime: nextRuntime,
                });
              })
              .catch((error: unknown) => {
                logError(
                  `failed to restore default strategy for ${battery.id}: ${error instanceof Error ? error.message : String(error)}`,
                );
              });
          }

          if (!sample) {
            const activeItem = getActiveStrategyPlanItem(battery);
            if (
              canControl &&
              battery.enabled &&
              !battery.manualModeActive &&
              battery.strategyMode === "manual" &&
              activeItem &&
              getEconomicActionKind(activeItem, battery.manualState)
            ) {
              const revision = getEconomicInputRevision(
                db,
                battery.siteId,
                readCurrentDynamicPriceSamples(db, battery.siteId),
                resolveNormalizedImportExportSpread(
                  readDynamicPriceSources(db),
                  battery.siteId,
                ),
              );
              if (
                revision !== battery.strategyRuntime.activeEconomicInputRevision
              ) {
                await stopAutomaticAction(
                  db,
                  battery,
                  activeItem.id,
                  "updated data cannot be validated without fresh telemetry",
                );
              }
            }
            return;
          }

          const scheduledBattery =
            readBatteryById(db, battery.siteId, battery.id) ?? battery;
          const scheduledSample =
            sample.capacityWh === null
              ? {
                  ...sample,
                  capacityWh:
                    readManagedDeviceTelemetry(db).find(
                      (telemetry) =>
                        telemetry.kind === "battery" &&
                        telemetry.deviceId === battery.id,
                    )?.capacityWh ?? null,
                }
              : sample;

          if (
            canControl &&
            scheduledBattery.enabled &&
            !scheduledBattery.manualModeActive
          ) {
            if (options.shadowEconomics) {
              await runScheduledStrategy(
                db,
                scheduledBattery,
                scheduledSample,
                pollStartedAt,
                new Date(),
                options.verbose,
                "shadow",
              ).catch((error: unknown) => {
                logError(
                  `economic shadow collection failed for ${scheduledBattery.id}: ${error instanceof Error ? error.message : String(error)}`,
                );
              });
            }
            await runScheduledStrategy(
              db,
              scheduledBattery,
              scheduledSample,
              pollStartedAt,
              new Date(),
              options.verbose,
            );
          } else if (scheduledBattery.manualModeActive) {
            logVerbose(
              options.verbose,
              `skipping scheduled strategy for ${scheduledBattery.id} because manual mode is active`,
            );
          }

          const effectiveBattery =
            readBatteryById(db, battery.siteId, battery.id) ?? battery;
          const observedAt = new Date().toISOString();

          upsertBatteryStrategyHistoryState(
            db,
            buildBatteryStrategyHistoryRecord(effectiveBattery, observedAt),
          );

          upsertManagedDeviceTelemetry(db, {
            deviceId: battery.id,
            siteId: battery.siteId,
            kind: "battery",
            capacityWh: sample.capacityWh,
            powerW: sample.currentW,
            productionControlStatus: null,
            socPercent: sample.socPercent,
            state: null,
            observedAt,
          } satisfies ManagedDeviceTelemetryRecord);
        }),
        ...polledMeters.map(async (meter) => {
          const sample = await fetchMeterTelemetry(meter.ipAddress).catch(
            (error: unknown) => {
              logError(
                `meter telemetry poll failed for ${meter.id} at ${meter.ipAddress}: ${error instanceof Error ? error.message : String(error)}`,
              );
              return null;
            },
          );

          if (!sample) {
            return;
          }

          upsertManagedDeviceTelemetry(db, {
            deviceId: meter.id,
            siteId: meter.siteId,
            kind: "meter",
            capacityWh: null,
            powerW: sample.powerW,
            productionControlStatus: null,
            socPercent: null,
            state: null,
            observedAt: new Date().toISOString(),
          } satisfies ManagedDeviceTelemetryRecord);
        }),
        ...polledSolarEnergyProviders.map(async (provider) => {
          const sample = await getSolarEnergyProviderNormalizedInfo(
            provider,
          ).catch((error: unknown) => {
            logError(
              `solar energy provider telemetry poll failed for ${provider.id} at ${provider.ipAddress}: ${error instanceof Error ? error.message : String(error)}`,
            );
            return null;
          });

          if (!sample) {
            return;
          }

          upsertManagedDeviceTelemetry(db, {
            deviceId: provider.id,
            siteId: provider.siteId,
            kind: "solar-energy-provider",
            capacityWh: null,
            powerW: sample.currentPowerW,
            productionControlStatus: sample.productionControlStatus,
            socPercent: null,
            state: sample.status,
            observedAt: new Date().toISOString(),
          } satisfies ManagedDeviceTelemetryRecord);
        }),
      ]);
      for (const result of results) {
        if (result.status === "rejected") {
          logError(`telemetry task failed: ${String(result.reason)}`);
        }
      }
      archiveQuarter(new Date());
    } catch (error) {
      logError(
        `telemetry poll failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      pollInFlight = false;
    }
  }

  // Initial refresh of forecast and price info on daemon start
  // logInfo("Polling solar forecasts at startup...");
  void refreshSiteData(true);
  // logInfo("Polling dynamic prices at startup...");

  void pollTelemetry();

  // const heartbeat = setInterval(() => {
  //   console.log(`[${new Date().toISOString()}] daemon heartbeat`);
  // }, 60_000);
  const poller = setInterval(() => {
    repeatedLogs.flush();
    void pollTelemetry();
  }, pollIntervalMs);
  const forecastPoller = setInterval(() => {
    void refreshSiteData();
  }, FORECAST_REFRESH_INTERVAL_MS);
  const pricePoller = setInterval(() => {
    void refreshSiteData();
  }, DYNAMIC_PRICE_REFRESH_INTERVAL_MS);

  let logPruneTimer = setTimeout(pruneDiagnosticLogs, 0);
  function pruneDiagnosticLogs(): void {
    let delay = LOG_PRUNE_INTERVAL_MS;
    try {
      if (pruneDaemonLogs(db) === DAEMON_LOG_PRUNE_BATCH_SIZE) {
        delay = LOG_PRUNE_BACKLOG_INTERVAL_MS;
      }
    } catch (error) {
      logError(
        `diagnostic log pruning failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    logPruneTimer = setTimeout(pruneDiagnosticLogs, delay);
  }

  function shutdown(signal: string): void {
    // clearInterval(heartbeat);
    clearInterval(poller);
    clearInterval(forecastPoller);
    clearInterval(pricePoller);
    clearTimeout(logPruneTimer);
    replayArchive.close();
    db.close();
    rmSync(lockPath, { force: true });
    logInfo(`${EMSD_NAME} daemon stopped after ${signal}.`);
    process.exit(0);
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

async function processPendingSolarEnergyProviderControlRequests(
  db: ReturnType<typeof openDaemonDatabase>,
  verbose: boolean,
): Promise<void> {
  const pendingRequests = readPendingSolarEnergyProviderControlRequests(db);

  if (pendingRequests.length === 0) {
    return;
  }

  const providers = readSolarEnergyProviders(db);

  for (const request of pendingRequests) {
    const provider = providers.find(
      (entry) =>
        entry.id === request.providerId && entry.siteId === request.siteId,
    );
    const updatedAt = new Date().toISOString();

    if (!provider) {
      completeSolarEnergyProviderControlRequest(db, {
        message: `Managed solar energy provider not found: ${request.providerId}`,
        requestId: request.id,
        status: "failed",
        updatedAt,
      });
      continue;
    }

    markSolarEnergyProviderControlRequestRunning(db, request.id, updatedAt);
    const targetState = request.requestedEnabled ? "enabled" : "disabled";
    logInfoWithVerboseDetails(
      verbose,
      `processing solar production control request for ${provider.id}: targetState=${targetState}`,
      `processing solar production control request for ${provider.id} at ${provider.ipAddress}: targetState=${targetState}`,
    );

    await setSolarEnergyProviderProductionEnabled(
      provider,
      request.requestedEnabled,
    )
      .then((result) => {
        if (result?.productionControlStatus !== targetState) {
          throw new Error(
            `Provider did not confirm production was ${targetState}.`,
          );
        }
        db.transaction(() => {
          completeSolarEnergyProviderControlRequest(db, {
            message: null,
            requestId: request.id,
            status: "completed",
            updatedAt: new Date().toISOString(),
          });
          clearSolarCurtailment(db, request.siteId, request.providerId);
        })();
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);

        logError(
          `solar production control request failed for ${provider.id}: ${message}`,
        );
        completeSolarEnergyProviderControlRequest(db, {
          message,
          requestId: request.id,
          status: "failed",
          updatedAt: new Date().toISOString(),
        });
      });
  }
}

async function refreshWeatherForecasts(
  db: ReturnType<typeof openDaemonDatabase>,
  sites: SiteRecord[],
  weatherSources: WeatherForecastSourceRecord[],
  verbose: boolean,
  timeoutMs: number,
  forceRefresh: boolean,
  recordRevision: (
    kind: "weather",
    siteId: string,
    snapshot: WeatherForecastRecord,
  ) => void,
): Promise<void> {
  for (const site of sites) {
    const cachedForecast = readWeatherForecast(db, site.id);

    if (
      !forceRefresh &&
      !shouldRefreshWeatherForecast(cachedForecast, new Date())
    ) {
      continue;
    }

    const source =
      weatherSources.find((entry) => entry.siteId === site.id) ?? null;

    try {
      const forecast = await runCloudRequest(timeoutMs, (signal) =>
        getWeatherForecast({
          hours: FORECAST_HOURS,
          periodMinutes: FORECAST_PERIOD_MINUTES,
          signal,
          site,
          source,
        }),
      );

      upsertWeatherForecast(db, site.id, forecast);
      recordRevision("weather", site.id, forecast);
      logVerbose(verbose, `refreshed solar forecast for ${site.id}`);
    } catch (error) {
      logError(
        `solar forecast refresh failed for ${site.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

async function refreshDynamicPrices(
  db: ReturnType<typeof openDaemonDatabase>,
  sites: SiteRecord[],
  sources: DynamicPriceSourceRecord[],
  verbose: boolean,
  timeoutMs: number,
  forceRefresh: boolean,
  recordRevision: (
    kind: "prices",
    siteId: string,
    snapshot: DynamicPriceSnapshotRecord,
  ) => void,
): Promise<void> {
  for (const site of sites) {
    const source = sources.find((entry) => entry.siteId === site.id) ?? null;

    if (!source) {
      continue;
    }

    const cachedSnapshot = readDynamicPriceSnapshot(db, site.id);

    if (
      !forceRefresh &&
      !shouldRefreshDynamicPrice(cachedSnapshot, source, new Date())
    ) {
      continue;
    }

    try {
      const snapshot = await runCloudRequest(timeoutMs, (signal) =>
        getDynamicPriceSnapshot({ site, source, signal }),
      );
      upsertDynamicPriceSnapshot(db, site.id, snapshot);
      recordRevision("prices", site.id, snapshot);
      logVerbose(verbose, `refreshed price snapshot for ${site.id}`);
    } catch (error) {
      logError(
        `price refresh failed for ${site.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

function shouldRefreshWeatherForecast(
  forecast: WeatherForecastRecord | null,
  now: Date,
): boolean {
  if (forecast === null) {
    return true;
  }

  const generatedAt = new Date(forecast.generatedAt).getTime();

  if (Number.isNaN(generatedAt)) {
    return true;
  }

  return now.getTime() - generatedAt >= FORECAST_REFRESH_INTERVAL_MS;
}

function shouldRefreshDynamicPrice(
  snapshot: DynamicPriceSnapshotRecord | null,
  source: DynamicPriceSourceRecord,
  now: Date,
): boolean {
  if (snapshot === null) {
    return true;
  }

  const generatedAt = new Date(snapshot.generatedAt).getTime();

  if (Number.isNaN(generatedAt)) {
    return true;
  }

  if (
    snapshot.sourceId !== source.id ||
    snapshot.provider !== source.provider
  ) {
    return true;
  }

  if (snapshot.sourceUpdatedAt !== source.updatedAt) {
    return true;
  }

  return now.getTime() - generatedAt >= DYNAMIC_PRICE_REFRESH_INTERVAL_MS;
}

function shouldMarkManualModeStarted(
  battery: BatteryRecord,
  sample: NormalizedBatteryInfo,
): boolean {
  return (
    battery.manualModeActive &&
    !battery.manualModeStarted &&
    ((battery.manualState === "charging" && sample.status === "charging") ||
      (battery.manualState === "discharging" &&
        sample.status === "discharging"))
  );
}

function buildBatteryStrategyHistoryRecord(
  battery: BatteryRecord,
  observedAt: string,
): import("@emsd/core").BatteryStrategyHistoryRecord {
  return {
    activeItemId: battery.strategyRuntime.activeItemId,
    batteryId: battery.id,
    displayLabel: getBatteryStrategyDisplayLabel(battery),
    displayState: getBatteryStrategyDisplayState(battery),
    endedAt: null,
    itemLabel: getBatteryStrategyItemLabel(battery),
    manualState: battery.manualState,
    observedAt,
    siteId: battery.siteId,
    source: battery.manualModeActive ? "manual" : "automatic",
    startedAt: observedAt,
    strategyMode: battery.strategyMode,
  };
}

function shouldRestoreDefaultStrategy(
  battery: BatteryRecord,
  sample: NormalizedBatteryInfo | null,
  now: Date,
): boolean {
  if (!battery.manualModeActive) {
    return false;
  }

  if (hasManualDurationExpired(battery, now)) {
    return true;
  }

  if (hasManualEndTimeElapsed(battery, now)) {
    return true;
  }

  if (!sample || !battery.manualModeStarted) {
    return false;
  }

  if (battery.strategyMode === "self-consumption") {
    const targetSoc =
      battery.strategyRuntime.manualTargetMethod === "auto"
        ? (battery.strategyRuntime.activeTargetSocPercent ?? null)
        : battery.manualTargetSoc;

    if (targetSoc === null || sample.socPercent === null) {
      return false;
    }

    const startSoc = battery.strategyRuntime.activeStartSocPercent;

    return startSoc !== null
      ? startSoc <= targetSoc
        ? sample.socPercent >= targetSoc
        : sample.socPercent <= targetSoc
      : sample.socPercent === targetSoc;
  }

  if (battery.strategyMode !== "manual") {
    return false;
  }

  if (battery.manualState === "charging") {
    if (
      sample.socPercent !== null &&
      battery.manualChargeTargetSoc !== null &&
      sample.socPercent >= battery.manualChargeTargetSoc
    ) {
      return true;
    }

    return sample.status !== "charging";
  }

  if (battery.manualState === "discharging") {
    if (
      sample.socPercent !== null &&
      battery.manualDischargeTargetSoc !== null &&
      sample.socPercent <= battery.manualDischargeTargetSoc
    ) {
      return true;
    }

    return sample.status !== "discharging";
  }

  if (battery.manualState === "idle") {
    const targetSoc =
      battery.strategyRuntime.manualTargetMethod === "auto"
        ? (battery.strategyRuntime.activeTargetSocPercent ?? null)
        : battery.manualTargetSoc;

    return (
      sample.socPercent !== null &&
      targetSoc !== null &&
      sample.socPercent <= targetSoc
    );
  }

  return false;
}

function hasManualDurationExpired(battery: BatteryRecord, now: Date): boolean {
  if (battery.strategyRuntime.manualTargetMethod !== "duration") {
    return false;
  }

  const durationMinutes = battery.strategyRuntime.manualTargetDurationMinutes;
  const startedAt = battery.strategyRuntime.manualTargetStartedAt;

  if (
    durationMinutes === null ||
    durationMinutes === undefined ||
    durationMinutes <= 0 ||
    !startedAt
  ) {
    return false;
  }

  const startedAtMs = new Date(startedAt).getTime();

  if (Number.isNaN(startedAtMs)) {
    return false;
  }

  return now.getTime() >= startedAtMs + durationMinutes * 60_000;
}

function hasManualEndTimeElapsed(battery: BatteryRecord, now: Date): boolean {
  if (battery.strategyRuntime.manualTargetMethod !== "end-time") {
    return false;
  }

  const deadline = battery.strategyRuntime.activeExpiresAt;
  if (deadline) return now.getTime() >= Date.parse(deadline);

  const endTime = battery.strategyRuntime.manualTargetEndTime;
  const startedAt = battery.strategyRuntime.manualTargetStartedAt;

  if (!endTime || !startedAt) {
    return false;
  }

  const [hoursPart, minutesPart] = endTime.split(":");
  const startedAtDate = new Date(startedAt);

  if (Number.isNaN(startedAtDate.getTime())) {
    return false;
  }

  const endAt = new Date(startedAtDate);
  endAt.setHours(Number(hoursPart ?? "0"), Number(minutesPart ?? "0"), 0, 0);

  if (endAt.getTime() <= startedAtDate.getTime()) {
    endAt.setDate(endAt.getDate() + 1);
  }

  return now.getTime() >= endAt.getTime();
}

export async function runScheduledStrategy(
  db: ReturnType<typeof openDaemonDatabase>,
  battery: BatteryRecord,
  sample: NormalizedBatteryInfo,
  observedAt: Date,
  now: Date,
  verbose: boolean,
  mode: "live" | "shadow" = "live",
): Promise<void> {
  const activeItem = getActiveStrategyPlanItem(battery);
  if (
    mode === "shadow" &&
    (!battery.enabled ||
      battery.manualModeActive ||
      battery.strategyRuntime.activeItemId ||
      battery.strategyRuntime.pendingAutomaticWriteItemId ||
      battery.strategyRuntime.pendingPlanSavedAt ||
      battery.strategyMode !== "self-consumption" ||
      sample.strategyMode !== "self-consumption")
  ) {
    return;
  }
  const dueItems = battery.strategyPlan
    .slice(1)
    .filter((item) =>
      mode === "shadow"
        ? getProjectedEconomicActionKind(item) !== null
        : item.enabled &&
          item.triggerKind !==
            BatteryStrategyTriggerKind.SolarProductionControl,
    );
  const dynamicPriceSamples = dueItems.some((item) =>
    isBatteryStrategyTriggerNeedingPriceSamples(item.triggerKind),
  )
    ? readCurrentDynamicPriceSamples(db, battery.siteId)
    : [];
  const dynamicPriceSources =
    dynamicPriceSamples.length > 0 ? readDynamicPriceSources(db) : [];
  let runtime = battery.strategyRuntime;
  let batteryPowerSamples: ReturnType<typeof readBatteryPowerSamples> | null =
    null;
  let p1MeterSamples: ReturnType<typeof readP1MeterSamples> | null = null;
  let solarEnergyProviderSamples: ReturnType<
    typeof readSolarEnergyProviderSamples
  > | null = null;
  let solarForecastSamples: ReturnType<typeof readSolarForecastSamples> | null =
    null;
  const dynamicPriceTargetEstimates = new Map<
    string,
    ReturnType<typeof estimateDynamicPriceTarget>
  >();
  const warnedDynamicPriceItems = new Set<string>();

  const getBatteryPowerSamples = () => {
    if (batteryPowerSamples === null) {
      batteryPowerSamples = readBatteryPowerSamples(db, battery.siteId);
    }

    return batteryPowerSamples;
  };
  const getP1MeterSamples = () => {
    if (p1MeterSamples === null) {
      p1MeterSamples = readP1MeterSamples(db, battery.siteId);
    }

    return p1MeterSamples;
  };
  const getSolarEnergyProviderSamples = () => {
    if (solarEnergyProviderSamples === null) {
      solarEnergyProviderSamples = readSolarEnergyProviderSamples(
        db,
        battery.siteId,
      );
    }

    return solarEnergyProviderSamples;
  };
  const getSolarForecastSamples = () => {
    if (solarForecastSamples === null) {
      solarForecastSamples = readSolarForecastSamples(db, battery.siteId);
    }

    return solarForecastSamples;
  };
  const exportDeduction = resolveNormalizedImportExportSpread(
    dynamicPriceSources,
    battery.siteId,
  );
  const prepareRemainingAction = (
    kind: "charge" | "discharge",
    expiresAt: Date,
    limitPercent?: number,
  ) =>
    prepareEconomicBatteryAction({
      battery,
      batteryPowerSamples: getBatteryPowerSamples(),
      dynamicPriceSamples,
      exportDeduction,
      expiresAt,
      kind,
      ...(limitPercent === undefined ? {} : { limitPercent }),
      now,
      observedAt,
      p1MeterSamples: getP1MeterSamples(),
      sample,
      solarEnergyProviderSamples: getSolarEnergyProviderSamples(),
      solarForecastSamples: getSolarForecastSamples(),
    });
  const captureDecision = (
    item: BatteryStrategyPlanItem,
    markerAt: string | null,
    stage: Parameters<typeof recordEconomicDecision>[1]["stage"],
    details: Pick<
      Parameters<typeof recordEconomicDecision>[1],
      "snapshot" | "assessment" | "outcome" | "reason"
    >,
  ) => {
    const triggerKind = item.triggerKind;
    if (
      item.targetMethod !== "auto" ||
      (triggerKind !== BatteryStrategyTriggerKind.ImportShortage &&
        triggerKind !== BatteryStrategyTriggerKind.ExportSurplus)
    ) {
      return;
    }
    recordEconomicDecision(db, {
      ...details,
      siteId: battery.siteId,
      batteryId: battery.id,
      triggerKind,
      stage,
      itemId: item.id,
      markerAt,
      decidedAt: now,
      observedAt: observedAt.toISOString(),
      socPercent: sample.socPercent,
      capacityWh: sample.capacityWh,
      tariffGeneratedAt: dynamicPriceSamples.at(-1)?.generatedAt ?? null,
      ...(stage === "shadow" && markerAt === null
        ? {
            tariffCoverage: {
              bucketCount: dynamicPriceSamples.length,
              firstPeriodStart: dynamicPriceSamples[0]?.periodStart ?? null,
              lastPeriodStart: dynamicPriceSamples.at(-1)?.periodStart ?? null,
              coversCurrentQuarter: hasCurrentPriceInterval(
                dynamicPriceSamples,
                now,
              ),
            },
          }
        : {}),
      forecastGeneratedAt:
        readWeatherForecast(db, battery.siteId)?.generatedAt ?? null,
      exportDeduction,
    });
  };
  const captureScreen = (
    item: BatteryStrategyPlanItem,
    markerAt: Date | null,
    outcome: "skip" | "retry",
    reason: string,
  ) =>
    captureDecision(item, markerAt?.toISOString() ?? null, "screening", {
      snapshot: null,
      assessment: null,
      outcome,
      reason,
    });
  const assessCandidate = (
    item: BatteryStrategyPlanItem,
    markerAt: Date,
    kind: "charge" | "discharge",
    expiresAt: Date,
    stage: "activation" | "shadow",
  ) => {
    const snapshot = prepareRemainingAction(kind, expiresAt);
    const decision = replayEconomicBatteryAction(snapshot);
    captureDecision(item, markerAt.toISOString(), stage, {
      snapshot,
      assessment: decision,
      outcome:
        decision.status === "selected"
          ? "selected"
          : decision.status === "unavailable"
            ? "retry"
            : "skip",
      reason:
        snapshot.unavailableReason ??
        (decision.status === "no-action"
          ? "No profitable reachable target."
          : null),
    });
    return decision;
  };
  if (mode === "shadow") {
    for (const item of dueItems) {
      const kind = getProjectedEconomicActionKind(item);
      const candidateMarker = getStrategyTriggerAt({
        item,
        now,
        dynamicPriceSamples,
      });
      const expiresAt = candidateMarker
        ? getProjectedEconomicActionExpiry(item, candidateMarker, now)
        : null;
      const markerAt = expiresAt ? candidateMarker : null;
      if (
        !kind ||
        hasRecentEconomicShadowDecision(
          db,
          battery.siteId,
          battery.id,
          item.id,
          markerAt,
          now,
        )
      )
        continue;
      if (!markerAt) {
        captureDecision(item, null, "shadow", {
          snapshot: null,
          assessment: null,
          outcome: "skip",
          reason: hasCurrentPriceInterval(dynamicPriceSamples, now)
            ? "No eligible tariff marker this quarter."
            : "No current-source tariff covers this quarter.",
        });
        continue;
      }
      if (expiresAt) assessCandidate(item, markerAt, kind, expiresAt, "shadow");
    }
    return;
  }

  const managedDeviceTelemetry = readManagedDeviceTelemetry(db);
  const getDynamicPriceTargetEstimate = (item: BatteryStrategyPlanItem) => {
    if (item.targetMethod !== "auto" || isDelayedChargePrepItem(item)) {
      return null;
    }

    const cachedEstimate = dynamicPriceTargetEstimates.get(item.id);

    if (cachedEstimate) {
      return cachedEstimate;
    }

    const estimate = estimateDynamicPriceTarget({
      battery,
      batteryPowerSamples: getBatteryPowerSamples(),
      dynamicPriceSamples,
      item,
      items: battery.strategyPlan,
      now,
      normalizedImportExportSpread: resolveNormalizedImportExportSpread(
        dynamicPriceSources,
        battery.siteId,
      ),
      p1MeterSamples: getP1MeterSamples(),
      sample,
      solarEnergyProviderSamples: getSolarEnergyProviderSamples(),
      solarForecastSamples: getSolarForecastSamples(),
    });

    dynamicPriceTargetEstimates.set(item.id, estimate);

    if (estimate.warning && !warnedDynamicPriceItems.has(item.id)) {
      warnedDynamicPriceItems.add(item.id);
      logWarn(estimate.warning);
    }

    return estimate;
  };
  const resolveDelayedChargePrepHandoff = (
    item: BatteryStrategyPlanItem,
    index: number,
  ): { skipReason: string | null; handoffAt: Date | null } => {
    const delayedChargingItem = battery.strategyPlan
      .slice(index + 1)
      .find(
        (candidate) =>
          candidate.enabled && isDelayedChargingAutoDischargeItem(candidate),
      );

    if (!delayedChargingItem) {
      return {
        skipReason: `skipped: no paired delayed charging item resolved for delayed-charge prep item ${item.id}`,
        handoffAt: null,
      };
    }

    const delayedChargingEstimate =
      getDynamicPriceTargetEstimate(delayedChargingItem);

    const skipReason = getDelayedChargePrepSkipReason({
      delayedChargingItemId: delayedChargingItem.id,
      delayedChargingMarkerTime: delayedChargingEstimate?.targetTime ?? null,
      delayedChargingSkipReason: delayedChargingEstimate?.skipReason ?? null,
      delayedChargingStartTime: delayedChargingEstimate?.startTime ?? null,
      currentSocPercent: sample.socPercent,
      now,
      prepItemId: item.id,
      runtime,
    });

    if (skipReason !== null) {
      return { skipReason, handoffAt: null };
    }

    const currentSurplus = resolveCurrentExpectedSolarSurplus({
      batteryPowerSamples: getBatteryPowerSamples(),
      now,
      p1MeterSamples: getP1MeterSamples(),
      solarEnergyProviderSamples: getSolarEnergyProviderSamples(),
      solarForecastSamples: getSolarForecastSamples(),
    });
    return {
      skipReason: currentSurplus.skipReason,
      handoffAt: delayedChargingEstimate?.startTime
        ? new Date(delayedChargingEstimate.startTime)
        : null,
    };
  };

  const resolveScheduledActivationCandidate = (
    minimumPlanIndex: number,
    bypassExportSurplusGuard?: boolean,
  ): {
    dynamicPriceTargetEstimate: ReturnType<
      typeof estimateDynamicPriceTarget
    > | null;
    expiresAt: Date | null;
    economicInputRevision: string | null;
    item: BatteryStrategyPlanItem;
    resolvedManualState: BatteryStrategyPlanItem["manualState"];
    runtimeTriggerAt: Date;
    strategy: ReturnType<typeof resolveEffectiveBatteryStrategy>;
    triggerAt: Date;
  } | null => {
    for (
      let index = battery.strategyPlan.length - 1;
      index >= minimumPlanIndex;
      index -= 1
    ) {
      const item = battery.strategyPlan[index];

      if (!item || !item.enabled) {
        continue;
      }

      const economicKind = getProjectedEconomicActionKind(item);
      if (
        economicKind &&
        (isEconomicActionWindowReserved(runtime, now) ||
          (activeItem &&
            getEconomicActionKind(activeItem, battery.manualState)))
      ) {
        captureScreen(
          item,
          null,
          "retry",
          "Battery economic action window reserved.",
        );
        logVerbose(
          verbose,
          `waiting for battery ${battery.id} economic action window before evaluating item ${item.id}`,
        );
        continue;
      }

      if (
        isDelayedChargePrepItem(item) &&
        !bypassExportSurplusGuard &&
        activeItem?.triggerKind === BatteryStrategyTriggerKind.ExportSurplus
      ) {
        logVerbose(
          verbose,
          `delayed-charge prep waiting for export surplus to complete for ${battery.id}: ${describeStrategyPlanItem(item)}`,
        );
        continue;
      }

      let triggerAt = getStrategyTriggerAt({
        item,
        now,
        ...(dynamicPriceSamples.length > 0 ? { dynamicPriceSamples } : {}),
      });

      if (!triggerAt) {
        captureScreen(item, null, "retry", "No applicable price marker.");
        logVerbose(
          verbose,
          `ignoring non-executable strategy item for ${battery.id}: ${describeStrategyPlanItem(item)}`,
        );
        continue;
      }

      let dynamicPriceTargetEstimate =
        item.targetMethod === "auto" && isDelayedChargingAutoDischargeItem(item)
          ? getDynamicPriceTargetEstimate(item)
          : null;

      if (dynamicPriceTargetEstimate?.startTime) {
        const delayedChargingStartTime = new Date(
          dynamicPriceTargetEstimate.startTime,
        );

        if (!Number.isNaN(delayedChargingStartTime.getTime())) {
          triggerAt = delayedChargingStartTime;
        }
      }

      const runtimeTriggerAt = getStrategyRuntimeTriggerAt({
        item,
        targetTime: dynamicPriceTargetEstimate?.targetTime ?? null,
        triggerAt,
      });

      if (now.getTime() < triggerAt.getTime()) {
        logVerbose(
          verbose,
          `strategy item not due yet for ${battery.id}: ${describeStrategyPlanItem(item)} triggerAt=${formatDaemonLogTimestamp(triggerAt)} now=${formatDaemonLogTimestamp(now)}`,
        );
        continue;
      }

      if (
        isItemAlreadyTriggeredToday({
          runtime,
          itemId: item.id,
          triggerAt: runtimeTriggerAt,
        })
      ) {
        logVerbose(
          verbose,
          `strategy item already triggered today for ${battery.id}: ${describeStrategyPlanItem(item)} triggerAt=${formatDaemonLogTimestamp(triggerAt)}`,
        );
        continue;
      }

      const scheduledItemExpired = shouldSkipScheduledItem(
        item,
        runtimeTriggerAt,
        now,
      );

      if (scheduledItemExpired) {
        captureScreen(
          item,
          runtimeTriggerAt,
          "skip",
          "Price marker eligibility window elapsed.",
        );
        logVerbose(
          verbose,
          `skipping expired strategy item for ${battery.id}: ${describeStrategyPlanItem(item)} triggerAt=${formatDaemonLogTimestamp(triggerAt)} now=${formatDaemonLogTimestamp(now)}`,
        );
        runtime = {
          ...runtime,
          lastTriggeredAtByItemId: {
            ...runtime.lastTriggeredAtByItemId,
            [item.id]: runtimeTriggerAt.toISOString(),
          },
          lastTriggeredRecordedAtByItemId: {
            ...runtime.lastTriggeredRecordedAtByItemId,
            [item.id]: now.toISOString(),
          },
        };
        updateBatteryStrategyRuntime(db, {
          batteryId: battery.id,
          siteId: battery.siteId,
          strategyRuntime: runtime,
        });
        continue;
      }

      if (economicKind) {
        const expiresAt = getProjectedEconomicActionExpiry(
          item,
          runtimeTriggerAt,
          now,
        );
        if (!expiresAt) {
          captureScreen(
            item,
            runtimeTriggerAt,
            "skip",
            "Economic action window elapsed.",
          );
          continue;
        }
        const decision = assessCandidate(
          item,
          runtimeTriggerAt,
          economicKind,
          expiresAt,
          "activation",
        );
        if (decision.status !== "selected") {
          logVerbose(
            verbose,
            `economic decision for ${battery.id} item ${item.id}: ${decision.status}`,
          );
          continue;
        }

        const charging = economicKind === "charge";
        const resolvedManualState = charging ? "charging" : "discharging";
        const strategy = resolveEffectiveBatteryStrategy(battery, {
          strategyMode: "manual",
          manualState: resolvedManualState,
          manualPowerW: charging
            ? battery.maximumChargePowerW
            : battery.maximumDischargePowerW,
          manualTargetSoc: decision.targetPercent,
          manualChargeTargetSoc: charging ? decision.targetPercent : null,
          manualDischargeTargetSoc: charging ? null : decision.targetPercent,
        });
        return {
          item,
          strategy,
          triggerAt,
          runtimeTriggerAt,
          resolvedManualState,
          expiresAt: new Date(decision.expiresAtMs),
          dynamicPriceTargetEstimate: null,
          economicInputRevision: getEconomicInputRevision(
            db,
            battery.siteId,
            dynamicPriceSamples,
            exportDeduction,
          ),
        };
      }

      const scheduledStartSkipReason = getScheduledStartSkipReason({
        batteryId: battery.id,
        item,
        siteCurrentSolarPowerW: getCurrentSiteSolarPowerW({
          siteId: battery.siteId,
          telemetry: managedDeviceTelemetry,
        }),
      });

      if (scheduledStartSkipReason !== null) {
        captureScreen(item, runtimeTriggerAt, "skip", scheduledStartSkipReason);
        logRepeatedInfoWithVerboseDetails(
          verbose,
          scheduledStartSkipReason,
          `skipping strategy item for ${battery.id}: ${describeStrategyPlanItemWithIndex(battery, item)} triggerAt=${formatDaemonLogTimestamp(triggerAt)} now=${formatDaemonLogTimestamp(now)}`,
        );
        runtime = {
          ...runtime,
          lastTriggeredAtByItemId: {
            ...runtime.lastTriggeredAtByItemId,
            [item.id]: runtimeTriggerAt.toISOString(),
          },
          lastTriggeredRecordedAtByItemId: {
            ...runtime.lastTriggeredRecordedAtByItemId,
            [item.id]: now.toISOString(),
          },
        };
        updateBatteryStrategyRuntime(db, {
          batteryId: battery.id,
          siteId: battery.siteId,
          strategyRuntime: runtime,
        });
        continue;
      }

      let prepHandoffAt: Date | null = null;
      if (isDelayedChargePrepItem(item)) {
        const { skipReason, handoffAt } = resolveDelayedChargePrepHandoff(
          item,
          index,
        );

        prepHandoffAt = handoffAt;

        if (skipReason !== null) {
          logRepeatedInfoWithVerboseDetails(
            verbose,
            skipReason,
            `skipping strategy item for ${battery.id}: ${describeStrategyPlanItemWithIndex(battery, item)} triggerAt=${formatDaemonLogTimestamp(triggerAt)} now=${formatDaemonLogTimestamp(now)}`,
          );
          runtime = {
            ...runtime,
            lastTriggeredAtByItemId: {
              ...runtime.lastTriggeredAtByItemId,
              [item.id]: runtimeTriggerAt.toISOString(),
            },
            lastTriggeredRecordedAtByItemId: {
              ...runtime.lastTriggeredRecordedAtByItemId,
              [item.id]: now.toISOString(),
            },
          };
          updateBatteryStrategyRuntime(db, {
            batteryId: battery.id,
            siteId: battery.siteId,
            strategyRuntime: runtime,
          });
          continue;
        }
      }

      dynamicPriceTargetEstimate ??= getDynamicPriceTargetEstimate(item);

      if (dynamicPriceTargetEstimate?.skipReason) {
        captureScreen(
          item,
          runtimeTriggerAt,
          dynamicPriceTargetEstimate.retryOnMissingInputs ? "retry" : "skip",
          dynamicPriceTargetEstimate.skipReason,
        );
        if (
          !dynamicPriceTargetEstimate.retryOnMissingInputs &&
          !dynamicPriceTargetEstimate.skipReason.startsWith(
            "skipped: no net solar charge expected",
          )
        ) {
          logRepeatedInfoWithVerboseDetails(
            verbose,
            dynamicPriceTargetEstimate.skipReason,
            `skipping strategy item for ${battery.id}: ${describeStrategyPlanItemWithIndex(battery, item)} triggerAt=${formatDaemonLogTimestamp(triggerAt)} now=${formatDaemonLogTimestamp(now)}`,
          );
        }
        if (dynamicPriceTargetEstimate.retryOnMissingInputs) {
          logVerbose(verbose, dynamicPriceTargetEstimate.skipReason);
          continue;
        }
        runtime = {
          ...runtime,
          lastTriggeredAtByItemId: {
            ...runtime.lastTriggeredAtByItemId,
            [item.id]: runtimeTriggerAt.toISOString(),
          },
          lastTriggeredRecordedAtByItemId: {
            ...runtime.lastTriggeredRecordedAtByItemId,
            [item.id]: now.toISOString(),
          },
        };
        updateBatteryStrategyRuntime(db, {
          batteryId: battery.id,
          siteId: battery.siteId,
          strategyRuntime: runtime,
        });
        continue;
      }

      const resolvedManualState = resolveEstimatedManualState({
        fallbackManualState: item.manualState,
        resolvedManualState: dynamicPriceTargetEstimate?.resolvedManualState,
        targetMethod: item.targetMethod,
      });
      const strategy = resolveEffectiveBatteryStrategy(
        battery,
        applyEstimatedTargetToStrategy(
          resolveBatteryStrategyFromPlanItem({
            item,
            minimumDischargePercent: battery.minimumDischargePercent,
            maximumChargePowerW: battery.maximumChargePowerW,
            maximumDischargePowerW: battery.maximumDischargePowerW,
          }),
          item,
          resolvedManualState,
          dynamicPriceTargetEstimate?.estimatedTargetPercent ?? null,
          battery.minimumDischargePercent,
          battery.maximumChargePowerW,
          battery.maximumDischargePowerW,
        ),
      );

      if (
        isBatteryStrategyPriceTrigger(item.triggerKind) &&
        strategy.strategyMode === "manual" &&
        !hasCurrentPriceInterval(dynamicPriceSamples, now)
      ) {
        captureScreen(
          item,
          runtimeTriggerAt,
          "retry",
          "Current tariff interval unavailable.",
        );
        logVerbose(
          verbose,
          `waiting for a current price interval for ${battery.id} item ${item.id}`,
        );
        continue;
      }

      if (
        item.targetMethod === "auto" &&
        strategy.strategyMode === "manual" &&
        strategy.manualTargetSoc !== null &&
        sample.socPercent !== null &&
        ((strategy.manualState === "charging" &&
          strategy.manualTargetSoc <= sample.socPercent) ||
          (strategy.manualState === "discharging" &&
            strategy.manualTargetSoc >= sample.socPercent))
      ) {
        captureScreen(
          item,
          runtimeTriggerAt,
          "skip",
          "Effective SoC target already reached.",
        );
        logVerbose(
          verbose,
          `skipping strategy item for ${battery.id}: ${describeStrategyPlanItem(item)} effective SoC target ${strategy.manualTargetSoc}% is already reached`,
        );
        continue;
      }

      const expiresAt = getAutomaticActionExpiry({
        item,
        now,
        markerAt: runtimeTriggerAt,
        prepHandoffAt,
      });
      if (
        (expiresAt && expiresAt.getTime() <= now.getTime()) ||
        (isDelayedChargePrepItem(item) && !expiresAt)
      ) {
        continue;
      }

      return {
        dynamicPriceTargetEstimate,
        economicInputRevision: null,
        expiresAt,
        item,
        resolvedManualState,
        strategy,
        runtimeTriggerAt,
        triggerAt,
      };
    }

    return null;
  };

  const activeItemIndex = activeItem
    ? battery.strategyPlan.findIndex((item) => item.id === activeItem.id)
    : -1;
  // While a non-default item is active, lower-priority items are blocked.
  // Only higher-index items may preempt the current active item.
  const higherPriorityCandidate =
    activeItemIndex >= 1
      ? resolveScheduledActivationCandidate(activeItemIndex + 1)
      : null;

  if (activeItem && higherPriorityCandidate === null) {
    if (isDelayedChargePrepItem(activeItem)) {
      const { skipReason } = resolveDelayedChargePrepHandoff(
        activeItem,
        activeItemIndex,
      );
      if (skipReason) {
        await stopAutomaticAction(db, battery, activeItem.id, skipReason);
        return;
      }
    }

    if (
      isBatteryStrategyPriceTrigger(activeItem.triggerKind) &&
      (dynamicPriceSamples.length === 0 ||
        (battery.strategyMode === "manual" &&
          !hasCurrentPriceInterval(dynamicPriceSamples, now)))
    ) {
      await stopAutomaticAction(
        db,
        battery,
        activeItem.id,
        "current tariff interval or source snapshot unavailable",
      );
      return;
    }

    if (
      shouldMarkScheduledItemObserved({ item: activeItem, runtime, sample })
    ) {
      runtime = {
        ...runtime,
        activeObservedAt: now.toISOString(),
      };
      updateBatteryStrategyRuntime(db, {
        batteryId: battery.id,
        siteId: battery.siteId,
        strategyRuntime: runtime,
      });
      const observedDelay = formatStrategyObservationDelay(
        battery.strategyRuntime.activeStartedAt,
        now,
      );
      logInfoWithVerboseDetails(
        verbose,
        formatScheduledStrategyStartedSummary(
          battery.id,
          activeItem,
          observedDelay,
          activeItem.targetMethod === "auto" &&
            typeof runtime.activeTargetSocPercent === "number"
            ? {
                reasoning: describeEstimatedRuntimeReasoning(runtime),
                details: runtime.activeEstimateDetails ?? null,
                resolvedManualState: runtime.activeResolvedManualState ?? null,
                targetSocPercent: runtime.activeTargetSocPercent,
                reserveSocPercent: runtime.activeReserveSocPercent ?? 0,
                recoveryTime: runtime.activeRecoveryTime ?? null,
                targetTime: runtime.activeTargetTime ?? null,
              }
            : null,
        ),
        `strategy item started for ${battery.id}: ${describeStrategyPlanItemWithIndex(battery, activeItem)}${observedDelay}`,
      );
    }

    const completion = getScheduledItemCompletion({
      battery,
      item: activeItem,
      now,
      runtime,
      sample,
    });

    if (completion === null) {
      const progress = getAutomaticActionProgress({
        battery,
        item: activeItem,
        runtime,
        sample,
        now,
      });
      if (progress?.status === "stalled") {
        await stopAutomaticAction(
          db,
          battery,
          activeItem.id,
          "confirmed action stalled without SoC progress",
        );
        return;
      }
      if (progress?.status === "progress") {
        runtime = {
          ...runtime,
          activeLastProgressAt: progress.progressAt,
          activeProgressSocPercent: progress.socPercent,
        };
        updateBatteryStrategyRuntime(db, {
          batteryId: battery.id,
          siteId: battery.siteId,
          strategyRuntime: runtime,
        });
      }
      const economicKind =
        battery.strategyMode === "manual"
          ? getEconomicActionKind(activeItem, battery.manualState)
          : null;
      if (economicKind) {
        const revision = getEconomicInputRevision(
          db,
          battery.siteId,
          dynamicPriceSamples,
          exportDeduction,
        );
        if (revision !== runtime.activeEconomicInputRevision) {
          const targetPercent =
            runtime.activeTargetSocPercent ?? battery.manualTargetSoc;
          const expiresAt = new Date(runtime.activeExpiresAt ?? "");
          const snapshot =
            targetPercent !== null && expiresAt.getTime() > now.getTime()
              ? prepareRemainingAction(economicKind, expiresAt, targetPercent)
              : null;
          const reassessment =
            snapshot && replayEconomicBatteryAction(snapshot);
          const keep =
            reassessment?.status === "selected" &&
            reassessment.targetPercent === targetPercent &&
            reassessment.expiresAtMs >= expiresAt.getTime();
          captureDecision(
            activeItem,
            runtime.lastTriggeredAtByItemId[activeItem.id] ?? null,
            "revalidation",
            {
              snapshot,
              assessment: reassessment,
              outcome: keep ? "keep" : "stop",
              reason:
                snapshot?.unavailableReason ??
                (keep
                  ? null
                  : "Updated data does not justify the remaining target and deadline."),
            },
          );
          if (!keep) {
            await stopAutomaticAction(
              db,
              battery,
              activeItem.id,
              reassessment?.status === "unavailable"
                ? "updated data cannot validate the remaining action"
                : "updated data does not justify the remaining target",
            );
            return;
          }
          updateBatteryStrategyRuntime(db, {
            batteryId: battery.id,
            siteId: battery.siteId,
            strategyRuntime: {
              ...runtime,
              activeEconomicInputRevision: revision,
            },
          });
        }
      }

      logVerbose(
        verbose,
        `keeping active strategy item for ${battery.id}: ${describeStrategyPlanItem(activeItem)}`,
      );
      return;
    }

    if (activeItem.triggerKind === BatteryStrategyTriggerKind.ExportSurplus) {
      const prepCandidate = resolveScheduledActivationCandidate(
        activeItemIndex + 1,
        true,
      );

      if (
        prepCandidate !== null &&
        isDelayedChargePrepItem(prepCandidate.item)
      ) {
        logInfoWithVerboseDetails(
          verbose,
          `export surplus completed for ${battery.id}, activating delayed-charge prep`,
          `export surplus completed for ${battery.id}: ${describeStrategyPlanItemWithIndex(battery, activeItem)}, activating ${describeStrategyPlanItemWithIndex(battery, prepCandidate.item)}`,
        );
        const prepStrategy = prepCandidate.strategy;

        const claimed = recordPendingAutomaticWrite(
          db,
          battery,
          prepCandidate.item.id,
          prepCandidate.runtimeTriggerAt,
          now,
        );
        if (!claimed) return;
        runtime = claimed;
        await createBatteryPlugin(battery).setStrategy(prepStrategy);
        if (!canCommitAutomaticWrite(db, battery, prepCandidate.item.id)) {
          return;
        }

        const appliedAt = new Date();
        const prepRuntime = acknowledgePendingBatteryStrategyPlan(
          {
            activeExpiresAt: prepCandidate.expiresAt?.toISOString() ?? null,
            economicActionWindowUntil:
              runtime.economicActionWindowUntil ?? null,
            activeItemId: needsCompletionTracking(prepCandidate.item)
              ? prepCandidate.item.id
              : null,
            activeResolvedManualState:
              needsCompletionTracking(prepCandidate.item) &&
              prepCandidate.item.targetMethod === "auto"
                ? prepCandidate.resolvedManualState
                : null,
            activeTargetSocPercent: needsCompletionTracking(prepCandidate.item)
              ? prepStrategy.manualTargetSoc
              : null,
            activeReserveSocPercent:
              needsCompletionTracking(prepCandidate.item) &&
              prepCandidate.item.targetMethod === "auto"
                ? (prepCandidate.dynamicPriceTargetEstimate
                    ?.estimatedReservePercentAtTargetTime ?? null)
                : null,
            activeTargetTime:
              needsCompletionTracking(prepCandidate.item) &&
              prepCandidate.item.targetMethod === "auto"
                ? (prepCandidate.dynamicPriceTargetEstimate?.targetTime ?? null)
                : null,
            activeEstimateDetails:
              needsCompletionTracking(prepCandidate.item) &&
              prepCandidate.item.targetMethod === "auto" &&
              prepCandidate.dynamicPriceTargetEstimate
                ? formatImportShortageDynamicTargetForLog(
                    prepCandidate.dynamicPriceTargetEstimate,
                  )
                : null,
            activeStartedAt: needsCompletionTracking(prepCandidate.item)
              ? appliedAt.toISOString()
              : null,
            activeObservedAt: null,
            activeStartSocPercent: needsCompletionTracking(prepCandidate.item)
              ? sample.socPercent
              : null,
            lastTriggeredAtByItemId: {
              ...runtime.lastTriggeredAtByItemId,
              [prepCandidate.item.id]: prepCandidate.triggerAt.toISOString(),
            },
            lastTriggeredRecordedAtByItemId: {
              ...runtime.lastTriggeredRecordedAtByItemId,
              [prepCandidate.item.id]: appliedAt.toISOString(),
            },
          },
          appliedAt,
        );

        db.transaction(() => {
          updateBatteryStrategyState(db, {
            batteryId: battery.id,
            siteId: battery.siteId,
            manualModeActive: false,
            manualModeStarted: false,
            strategy: prepStrategy,
          });
          updateBatteryStrategyRuntime(db, {
            batteryId: battery.id,
            siteId: battery.siteId,
            strategyRuntime: prepRuntime,
          });
        })();

        logInfoWithVerboseDetails(
          verbose,
          `delayed-charge prep active for ${battery.id}`,
          `delayed-charge prep started for ${battery.id}: ${describeStrategyPlanItemWithIndex(battery, prepCandidate.item)}`,
        );
        return;
      }
    }

    logInfoWithVerboseDetails(
      verbose,
      formatScheduledStrategyCompletionSummary({
        batteryId: battery.id,
        item: activeItem,
        completion,
        fallbackItem: getFallbackStrategyPlanItem(battery),
      }),
      `deactivating strategy item for ${battery.id}: ${describeStrategyPlanItemWithIndex(battery, activeItem)} ${formatScheduledItemCompletion(completion)}`,
    );
    await restoreFallbackStrategy(
      db,
      {
        ...battery,
        strategyRuntime: runtime,
      },
      activeItem.id,
      verbose,
    );
    return;
  }
  const activationCandidate =
    higherPriorityCandidate ?? resolveScheduledActivationCandidate(1);

  if (activationCandidate === null) {
    if (runtime.pendingPlanSavedAt !== null) {
      const fallbackItem = getFallbackStrategyPlanItem(battery);
      const fallbackStrategy = resolveBatteryStrategyFromPlanItem({
        item: fallbackItem,
        minimumDischargePercent: battery.minimumDischargePercent,
        maximumChargePowerW: battery.maximumChargePowerW,
        maximumDischargePowerW: battery.maximumDischargePowerW,
      });
      const nextRuntime = acknowledgePendingBatteryStrategyPlan(
        clearActiveBatteryStrategyRuntime(runtime),
        now,
      );

      logVerbose(
        verbose,
        `applying pending fallback strategy for ${battery.id}: ${describeStrategyPlanItem(fallbackItem)}`,
      );

      await createBatteryPlugin(battery).setStrategy(fallbackStrategy);

      updateBatteryStrategyState(db, {
        batteryId: battery.id,
        siteId: battery.siteId,
        manualModeActive: false,
        manualModeStarted: false,
        strategy: fallbackStrategy,
      });
      updateBatteryStrategyRuntime(db, {
        batteryId: battery.id,
        siteId: battery.siteId,
        strategyRuntime: nextRuntime,
      });
    }

    return;
  }

  const {
    dynamicPriceTargetEstimate,
    economicInputRevision,
    expiresAt,
    item,
    resolvedManualState,
    runtimeTriggerAt,
    strategy,
    triggerAt,
  } = activationCandidate;

  if (activeItem) {
    logInfoWithVerboseDetails(
      verbose,
      `preempting ${describeStrategyPlanItemWithIndex(battery, activeItem)} with ${describeStrategyPlanItemWithIndex(battery, item)}`,
      `canceling active strategy item for ${battery.id}: ${describeStrategyPlanItemWithIndex(battery, activeItem)} because higher-index item wants to activate ${describeStrategyPlanItemWithIndex(battery, item)}`,
    );
  }

  logVerbose(
    verbose,
    `activating strategy item for ${battery.id}: ${describeStrategyPlanItemWithIndex(battery, item)}`,
  );

  if (expiresAt) {
    const claimed = recordPendingAutomaticWrite(
      db,
      battery,
      item.id,
      runtimeTriggerAt,
      now,
      getEconomicActionKind(item, strategy.manualState) !== null,
    );
    if (!claimed) return;
    runtime = claimed;
  }
  await createBatteryPlugin(battery).setStrategy(strategy);
  if (expiresAt && !canCommitAutomaticWrite(db, battery, item.id)) {
    return;
  }

  const nextRuntime = acknowledgePendingBatteryStrategyPlan(
    {
      activeExpiresAt: expiresAt?.toISOString() ?? null,
      activeEconomicInputRevision: economicInputRevision,
      activeItemId: needsCompletionTracking(item) ? item.id : null,
      activeResolvedManualState:
        needsCompletionTracking(item) && item.targetMethod === "auto"
          ? resolvedManualState
          : null,
      activeTargetSocPercent: needsCompletionTracking(item)
        ? strategy.strategyMode === "manual"
          ? strategy.manualTargetSoc
          : item.targetMethod === "auto"
            ? (dynamicPriceTargetEstimate?.estimatedTargetPercent ?? null)
            : null
        : null,
      activeReserveSocPercent:
        needsCompletionTracking(item) && item.targetMethod === "auto"
          ? economicInputRevision
            ? battery.minimumDischargePercent
            : (dynamicPriceTargetEstimate?.estimatedReservePercentAtTargetTime ??
              null)
          : null,
      activeTargetTime:
        needsCompletionTracking(item) && item.targetMethod === "auto"
          ? (dynamicPriceTargetEstimate?.targetTime ?? null)
          : null,
      activeRecoveryTime:
        needsCompletionTracking(item) && item.targetMethod === "auto"
          ? dynamicPriceTargetEstimate?.delayedChargingDetails
            ? new Date(
                new Date(
                  dynamicPriceTargetEstimate.delayedChargingDetails
                    .lowPriceMarkerTime,
                ).getTime() +
                  dynamicPriceTargetEstimate.delayedChargingDetails
                    .timeToFullMinutes *
                    60_000,
              ).toISOString()
            : null
          : null,
      activeEstimateDetails:
        needsCompletionTracking(item) &&
        item.targetMethod === "auto" &&
        dynamicPriceTargetEstimate
          ? formatImportShortageDynamicTargetForLog(dynamicPriceTargetEstimate)
          : null,
      activeStartedAt: needsCompletionTracking(item) ? now.toISOString() : null,
      activeObservedAt: null,
      activeStartSocPercent: needsCompletionTracking(item)
        ? sample.socPercent
        : null,
      economicActionWindowUntil: runtime.economicActionWindowUntil ?? null,
      lastTriggeredAtByItemId: {
        ...runtime.lastTriggeredAtByItemId,
        [item.id]: runtimeTriggerAt.toISOString(),
      },
      lastTriggeredRecordedAtByItemId: {
        ...runtime.lastTriggeredRecordedAtByItemId,
        [item.id]: now.toISOString(),
      },
    },
    now,
  );

  db.transaction(() => {
    updateBatteryStrategyState(db, {
      batteryId: battery.id,
      siteId: battery.siteId,
      manualModeActive: false,
      manualModeStarted: false,
      strategy,
    });
    updateBatteryStrategyRuntime(db, {
      batteryId: battery.id,
      siteId: battery.siteId,
      strategyRuntime: nextRuntime,
    });
  })();

  if (!shouldWaitForObservedStart(item, resolvedManualState)) {
    logInfoWithVerboseDetails(
      verbose,
      formatScheduledStrategyStartedSummary(
        battery.id,
        item,
        "",
        dynamicPriceTargetEstimate
          ? {
              reasoning: dynamicPriceTargetEstimate.reasoning,
              details:
                formatImportShortageDynamicTargetForLog(
                  dynamicPriceTargetEstimate,
                ) ?? null,
              resolvedManualState:
                dynamicPriceTargetEstimate.resolvedManualState ?? null,
              recoveryTime: dynamicPriceTargetEstimate.delayedChargingDetails
                ? new Date(
                    new Date(
                      dynamicPriceTargetEstimate.delayedChargingDetails
                        .lowPriceMarkerTime,
                    ).getTime() +
                      dynamicPriceTargetEstimate.delayedChargingDetails
                        .timeToFullMinutes *
                        60_000,
                  ).toISOString()
                : null,
              targetSocPercent:
                nextRuntime.activeTargetSocPercent ??
                dynamicPriceTargetEstimate.estimatedTargetPercent,
              reserveSocPercent:
                dynamicPriceTargetEstimate.estimatedReservePercentAtTargetTime,
              targetTime: dynamicPriceTargetEstimate.targetTime,
            }
          : null,
      ),
      `strategy item started for ${battery.id}: ${describeStrategyPlanItemWithIndex(battery, item)}`,
    );
  }

  return;
}

function getEconomicActionKind(
  item: BatteryStrategyPlanItem,
  manualState: BatteryRecord["manualState"],
): "charge" | "discharge" | null {
  const kind = getProjectedEconomicActionKind(item);
  return (kind === "charge" && manualState === "charging") ||
    (kind === "discharge" && manualState === "discharging")
    ? kind
    : null;
}

function getEconomicInputRevision(
  db: Database,
  siteId: string,
  prices: ReturnType<typeof readCurrentDynamicPriceSamples>,
  exportDeduction: number | null,
): string {
  return Bun.hash(
    JSON.stringify([prices, exportDeduction, readWeatherForecast(db, siteId)]),
  ).toString(16);
}

function getActiveStrategyPlanItem(
  battery: BatteryRecord,
): BatteryStrategyPlanItem | null {
  const activeItemId = battery.strategyRuntime.activeItemId;

  if (!activeItemId) {
    return null;
  }

  return (
    battery.strategyPlan.find(
      (item) => item.id === activeItemId && item.enabled,
    ) ?? null
  );
}

function applyEstimatedTargetToStrategy(
  strategy: ReturnType<typeof resolveBatteryStrategyFromPlanItem>,
  item: BatteryStrategyPlanItem,
  resolvedManualState: BatteryStrategyPlanItem["manualState"],
  estimatedTargetPercent: number | null,
  minimumDischargePercent: number,
  maximumChargePowerW: number,
  maximumDischargePowerW: number,
): ReturnType<typeof resolveBatteryStrategyFromPlanItem> {
  if (item.targetMethod !== "auto" || estimatedTargetPercent === null) {
    return strategy;
  }

  if (item.strategyMode === "self-consumption") {
    return strategy;
  }

  if (
    isDelayedChargingAutoDischargeItem(item) &&
    resolvedManualState === null
  ) {
    return {
      strategyMode: "self-consumption",
      manualState: null,
      manualPowerW: null,
      manualTargetSoc: 100,
      manualChargeTargetSoc: 100,
      manualDischargeTargetSoc: minimumDischargePercent,
    };
  }

  if (resolvedManualState === "charging") {
    return {
      ...strategy,
      manualChargeTargetSoc: estimatedTargetPercent,
      manualDischargeTargetSoc: null,
      manualPowerW: maximumChargePowerW,
      manualState: "charging",
      manualTargetSoc: estimatedTargetPercent,
    };
  }

  if (resolvedManualState === "discharging" || resolvedManualState === "idle") {
    const targetSoc = Math.max(minimumDischargePercent, estimatedTargetPercent);

    return {
      ...strategy,
      manualChargeTargetSoc: null,
      manualDischargeTargetSoc: targetSoc,
      manualPowerW:
        resolvedManualState === "discharging" ? maximumDischargePowerW : null,
      manualState: resolvedManualState,
      manualTargetSoc: targetSoc,
    };
  }

  return strategy;
}

function describeEstimatedRuntimeReasoning(
  runtime: BatteryRecord["strategyRuntime"],
): string {
  if (runtime.activeEconomicInputRevision) {
    return "projected tariff cost, solar recovery, and household load";
  }
  return runtime.activeTargetTime
    ? "recent site usage and predicted solar recovery"
    : "recent site usage";
}

function getFallbackStrategyPlanItem(
  battery: Pick<BatteryRecord, "id" | "strategyPlan">,
): BatteryStrategyPlanItem {
  const fallbackItem = battery.strategyPlan[0] ?? null;

  if (fallbackItem === null) {
    throw new Error(
      `battery ${battery.id} is missing a fallback strategy item`,
    );
  }

  return fallbackItem;
}

function describeStrategyPlanItemWithIndex(
  battery: BatteryRecord,
  item: BatteryStrategyPlanItem,
): string {
  const index = battery.strategyPlan.findIndex(
    (candidate) => candidate.id === item.id,
  );

  if (index === -1) {
    return `index=<missing> ${describeStrategyPlanItem(item)}`;
  }

  return `index=${index} ${describeStrategyPlanItem(item)}`;
}

function formatStrategyObservationDelay(
  activeStartedAt: string | null,
  observedAt: Date,
): string {
  if (!activeStartedAt) {
    return "";
  }

  const startedAt = new Date(activeStartedAt).getTime();

  if (Number.isNaN(startedAt)) {
    return "";
  }

  const delaySeconds = Math.max(
    0,
    Math.round((observedAt.getTime() - startedAt) / 1000),
  );

  return ` after ${delaySeconds}s`;
}

export function recordPendingAutomaticWrite(
  db: ReturnType<typeof openDaemonDatabase>,
  battery: BatteryRecord,
  itemId: string,
  markerAt: Date,
  now: Date,
  reserveEconomicWindow = false,
): BatteryRecord["strategyRuntime"] | null {
  return db
    .transaction(() => {
      const current = readBatteryById(db, battery.siteId, battery.id);
      if (!current?.enabled || current.manualModeActive) return null;
      const runtime = current.strategyRuntime;
      const activeItem = getActiveStrategyPlanItem(current);
      if (
        runtime.pendingAutomaticWriteItemId ||
        runtime.activeItemId !== battery.strategyRuntime.activeItemId ||
        (reserveEconomicWindow &&
          runtime.economicActionWindowUntil !==
            battery.strategyRuntime.economicActionWindowUntil) ||
        runtime.pendingPlanSavedAt !==
          battery.strategyRuntime.pendingPlanSavedAt ||
        JSON.stringify(current.strategyPlan) !==
          JSON.stringify(battery.strategyPlan) ||
        (reserveEconomicWindow &&
          (isEconomicActionWindowReserved(runtime, now) ||
            (activeItem &&
              getEconomicActionKind(activeItem, current.manualState))))
      ) {
        return null;
      }

      const claimed = {
        ...runtime,
        economicActionWindowUntil: reserveEconomicWindow
          ? getEconomicActionWindowEnd(now)
          : (runtime.economicActionWindowUntil ?? null),
        pendingAutomaticWriteItemId: itemId,
        lastTriggeredAtByItemId: {
          ...runtime.lastTriggeredAtByItemId,
          [itemId]: markerAt.toISOString(),
        },
        lastTriggeredRecordedAtByItemId: {
          ...runtime.lastTriggeredRecordedAtByItemId,
          [itemId]: now.toISOString(),
        },
      };
      updateBatteryStrategyRuntime(db, {
        batteryId: battery.id,
        siteId: battery.siteId,
        strategyRuntime: claimed,
      });
      return claimed;
    })
    .immediate();
}

function canCommitAutomaticWrite(
  db: ReturnType<typeof openDaemonDatabase>,
  battery: BatteryRecord,
  itemId: string,
): boolean {
  const current = readBatteryById(db, battery.siteId, battery.id);
  return (
    current !== null &&
    current.enabled &&
    !current.manualModeActive &&
    current.strategyRuntime.pendingAutomaticWriteItemId === itemId &&
    current.strategyRuntime.pendingPlanSavedAt ===
      battery.strategyRuntime.pendingPlanSavedAt &&
    JSON.stringify(current.strategyPlan) ===
      JSON.stringify(battery.strategyPlan)
  );
}

async function stopAutomaticAction(
  db: ReturnType<typeof openDaemonDatabase>,
  battery: BatteryRecord,
  itemId: string,
  reason: string,
): Promise<void> {
  await restoreFallbackStrategy(db, battery, itemId, false, "self-consumption");
  logInfo(`stopped automatic action ${itemId} for ${battery.id}: ${reason}`);
}

async function restoreFallbackStrategy(
  db: ReturnType<typeof openDaemonDatabase>,
  battery: BatteryRecord,
  completedItemId: string,
  verbose = false,
  mode?: "self-consumption",
): Promise<void> {
  const fallbackItem = getFallbackStrategyPlanItem(battery);
  const fallbackStrategy = resolveBatteryStrategyFromPlanItem({
    item: mode ? { ...fallbackItem, strategyMode: mode } : fallbackItem,
    minimumDischargePercent: battery.minimumDischargePercent,
    maximumChargePowerW: battery.maximumChargePowerW,
    maximumDischargePowerW: battery.maximumDischargePowerW,
  });

  logVerbose(
    verbose,
    `applying fallback strategy for ${battery.id}: ${describeStrategyPlanItem(battery.strategyPlan[0])}`,
  );

  await createBatteryPlugin(battery).setStrategy(fallbackStrategy);

  const appliedAt = new Date();
  const completedItem = battery.strategyPlan.find(
    (item) => item.id === completedItemId,
  );
  const completedRuntimeTriggeredAt =
    battery.strategyRuntime.pendingAutomaticWriteItemId !== completedItemId &&
    completedItem &&
    isDelayedChargingAutoDischargeItem(completedItem) &&
    battery.strategyRuntime.activeTargetTime &&
    !Number.isNaN(new Date(battery.strategyRuntime.activeTargetTime).getTime())
      ? battery.strategyRuntime.activeTargetTime
      : (battery.strategyRuntime.lastTriggeredAtByItemId[completedItemId] ??
        appliedAt.toISOString());
  const nextRuntime = acknowledgePendingBatteryStrategyPlan(
    {
      ...clearActiveBatteryStrategyRuntime(battery.strategyRuntime),
      lastTriggeredAtByItemId: {
        ...battery.strategyRuntime.lastTriggeredAtByItemId,
        [completedItemId]: completedRuntimeTriggeredAt,
      },
      lastTriggeredRecordedAtByItemId: {
        ...battery.strategyRuntime.lastTriggeredRecordedAtByItemId,
        [completedItemId]: appliedAt.toISOString(),
      },
    },
    appliedAt,
  );

  db.transaction(() => {
    updateBatteryStrategyState(db, {
      batteryId: battery.id,
      siteId: battery.siteId,
      manualModeActive: false,
      manualModeStarted: false,
      strategy: fallbackStrategy,
    });
    updateBatteryStrategyRuntime(db, {
      batteryId: battery.id,
      siteId: battery.siteId,
      strategyRuntime: nextRuntime,
    });
  })();
}

function createBatteryControlSnapshot(
  battery: BatteryRecord,
): BatteryControlSnapshot {
  return {
    manualModeActive: battery.manualModeActive,
    manualSignature: JSON.stringify({
      strategyMode: battery.strategyMode,
      manualState: battery.manualState,
      manualPowerW: battery.manualPowerW,
      manualChargeTargetSoc: battery.manualChargeTargetSoc,
      manualDischargeTargetSoc: battery.manualDischargeTargetSoc,
      manualTargetSoc: battery.manualTargetSoc,
      manualModeActive: battery.manualModeActive,
    }),
    strategyPlanSignature: JSON.stringify(battery.strategyPlan),
  };
}

function logAppliedBatteryControlChanges(
  db: ReturnType<typeof openDaemonDatabase>,
  previous: BatteryControlSnapshot | undefined,
  battery: BatteryRecord,
  now: Date,
  verbose: boolean,
): void {
  if (!previous) {
    return;
  }

  const current = createBatteryControlSnapshot(battery);

  const manualChanged = previous.manualSignature !== current.manualSignature;
  const planChanged =
    previous.strategyPlanSignature !== current.strategyPlanSignature;
  let dynamicPriceSamples: ReturnType<typeof readCurrentDynamicPriceSamples> =
    [];

  if (
    battery.strategyPlan.some((item) =>
      isBatteryStrategyTriggerNeedingPriceSamples(item.triggerKind),
    )
  ) {
    dynamicPriceSamples = readCurrentDynamicPriceSamples(db, battery.siteId);
  }

  if (planChanged) {
    logInfoWithVerboseDetails(
      verbose,
      formatStrategyPlanAppliedSummary(battery, now, dynamicPriceSamples),
      `strategy plan applied for ${battery.id}: default=${describeStrategyPlanItem(battery.strategyPlan[0])} pastToday=${describeTriggeredStrategyItemsBeforeNow(battery, now, dynamicPriceSamples)} nextToday=${describeNextStrategyItemForToday(battery, now, dynamicPriceSamples)}`,
    );
  }

  if (manualChanged && battery.manualModeActive) {
    logInfoWithVerboseDetails(
      verbose,
      formatManualStrategyAppliedSummary(battery),
      `manual strategy applied for ${battery.id}: ${describeCurrentBatteryStrategy(battery)}`,
    );
  }

  if (manualChanged && !battery.manualModeActive && previous.manualModeActive) {
    logInfoWithVerboseDetails(
      verbose,
      formatAutomaticStrategyAppliedSummary(battery),
      `scheduled automation applied for ${battery.id}: ${describeCurrentBatteryStrategy(battery)}`,
    );
  }
}

function describeCurrentBatteryStrategy(battery: BatteryRecord): string {
  const parts = [
    `mode=${battery.strategyMode}`,
    `manualModeActive=${battery.manualModeActive}`,
  ];

  if (battery.manualState) {
    parts.push(`state=${battery.manualState}`);
  }

  if (battery.manualPowerW !== null) {
    parts.push(`powerW=${battery.manualPowerW}`);
  }

  if (battery.manualChargeTargetSoc !== null) {
    parts.push(`chargeSoc=${battery.manualChargeTargetSoc}`);
  }

  if (battery.manualDischargeTargetSoc !== null) {
    parts.push(`dischargeSoc=${battery.manualDischargeTargetSoc}`);
  }

  if (battery.manualTargetSoc !== null) {
    parts.push(`targetSoc=${battery.manualTargetSoc}`);
  }

  return parts.join(" ");
}

function describeTriggeredStrategyItemsBeforeNow(
  battery: BatteryRecord,
  now: Date,
  dynamicPriceSamples: ReturnType<typeof readCurrentDynamicPriceSamples> = [],
): string {
  const items = battery.strategyPlan.slice(1).flatMap((item) => {
    if (!item.enabled) {
      return [];
    }

    const triggerAt = getNextStrategyTriggerAt({
      item,
      now,
      dynamicPriceSamples,
    });

    if (
      triggerAt === null ||
      triggerAt.getTime() >= now.getTime() ||
      !isItemAlreadyTriggeredToday({
        runtime: battery.strategyRuntime,
        itemId: item.id,
        triggerAt,
      })
    ) {
      return [];
    }

    return [
      `${describeStrategyPlanItemWithIndex(battery, item)} triggerAt=${formatDaemonLogTimestamp(triggerAt)}`,
    ];
  });

  return items.length > 0 ? items.join(" | ") : "none";
}

function describeNextStrategyItemForToday(
  battery: BatteryRecord,
  now: Date,
  dynamicPriceSamples: ReturnType<typeof readCurrentDynamicPriceSamples> = [],
): string {
  for (const item of battery.strategyPlan.slice(1)) {
    if (!item.enabled) {
      continue;
    }

    const triggerAt = getStrategyTriggerAt({ item, now, dynamicPriceSamples });

    if (
      triggerAt === null ||
      triggerAt.getTime() < now.getTime() ||
      isItemAlreadyTriggeredToday({
        runtime: battery.strategyRuntime,
        itemId: item.id,
        triggerAt,
      })
    ) {
      continue;
    }

    return `${describeStrategyPlanItemWithIndex(battery, item)} triggerAt=${formatDaemonLogTimestamp(triggerAt)}`;
  }

  return "none";
}

function resolveNormalizedImportExportSpread(
  sources: DynamicPriceSourceRecord[],
  siteId: string,
): number | null {
  const source = sources.find((entry) => entry.siteId === siteId) ?? null;

  return source?.exportDeduction ?? null;
}

function logVerbose(enabled: boolean, message: string): void {
  if (!enabled) {
    return;
  }

  repeatedLogs.report("verbose", message);
}

function logInfoWithVerboseDetails(
  verbose: boolean,
  summary: string,
  details: string,
): void {
  logInfo(summary);
  logVerbose(verbose, details);
}

function logRepeatedInfoWithVerboseDetails(
  verbose: boolean,
  summary: string,
  details: string,
): void {
  if (repeatedLogs.report("info", summary)) {
    logVerbose(verbose, details);
  }
}

function logInfo(message: string): void {
  writeDaemonLog("info", message);
}

function logWarn(message: string): void {
  repeatedLogs.report("warn", message);
}

function logError(message: string): void {
  repeatedLogs.report("error", message);
}

function writeDaemonLog(level: DaemonLogLevel, message: string): void {
  const loggedAt = new Date();
  const timestamp = formatDaemonLogTimestamp(loggedAt);
  const category = inferDaemonLogCategory(message);
  const storedMessage = `[${category}] ${message}`;

  if (level === "warn") {
    console.warn(`[daemon] [${timestamp}] WARNING: ${storedMessage}`);
  } else if (level === "error") {
    console.error(`[daemon] [${timestamp}] ${storedMessage}`);
  } else {
    console.log(`[daemon] [${timestamp}] ${storedMessage}`);
  }

  if (daemonLogDb === null) {
    return;
  }

  try {
    insertDaemonLog(daemonLogDb, {
      category,
      level,
      message: storedMessage,
      loggedAt: loggedAt.toISOString(),
    });
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    console.error(
      `[daemon] [${timestamp}] Failed to store daemon log: ${details}`,
    );
  }
}

function inferDaemonLogCategory(message: string): string {
  const normalized = message.toLowerCase();

  if (normalized.includes("delayed-charge prep")) {
    return "delayed charge prep";
  }

  if (normalized.includes("delayed charging")) {
    return "delayed charging";
  }

  if (
    normalized.includes("export surplus") ||
    normalized.includes("solar production control")
  ) {
    return "export surplus";
  }

  if (normalized.includes("import shortage")) {
    return "import shortage";
  }

  if (
    normalized.includes("manual strategy") ||
    normalized.includes("manual override")
  ) {
    return "manual";
  }

  if (
    normalized.includes("strategy item") ||
    normalized.includes("strategy plan") ||
    normalized.includes("scheduled automation") ||
    normalized.includes("default strategy") ||
    normalized.includes("active strategy")
  ) {
    return "strategy";
  }

  return "generic";
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    if (error instanceof DaemonStartupError) {
      console.error(`[daemon] ${error.message}`);
      process.exit(1);
    }

    throw error;
  }
}
