import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  type BatteryManualState,
  type BatteryRecord,
  type BatteryStrategyMode,
  type BatteryStrategyPlanItem,
  type BatteryStrategyPlanRecord,
  BatteryStrategyTriggerKind,
  type BulkDiscoveryAddResult,
  DEFAULT_SOLAR_PREDICTION_SMOOTHING_MODE,
  type DashboardSnapshot,
  type DynamicPriceSampleRecord,
  type DynamicPriceSnapshotRecord,
  type HistoryArchive,
  type LiveStatusSnapshot,
  type ManagedDeviceRecord,
  type ManagedDeviceStatusRecord,
  type ManagedDeviceTelemetryRecord,
  type MeterRecord,
  type NormalizedBatteryInfo,
  type NormalizedSolarEnergyProviderInfo,
  type PriceProvider,
  type SiteRecord,
  type SolarEnergyProviderRecord,
  type WeatherForecastRecord,
  applySolarSeriesSmoothing,
  buildExpectedSiteLoadSeriesForLocalDay,
  buildHouseLoadHistorySeries,
  buildPredictedSolarGenerationSeries,
  createBatteryStrategyPlanId,
  createBatteryStrategyRuntimeForPlanApply,
  deriveBatteryStatusFromPower,
  fillSiteLoadSeriesForLocalDay,
  getCurrentLocalDayKey,
  getDaemonLockPath,
  getDatabasePath,
  resolveBatteryStrategyFromPlanItem,
  normalizeBatteryStrategyPlan,
} from "@emsd/core";
import {
  type BatteryStrategyIntent,
  enqueueBatteryStrategyCommands,
  readBatteryStrategyCommandStatuses,
} from "../../daemon/src/battery-strategy-commands";
import {
  deleteWeatherForecast,
  openDaemonDatabase,
  queueSolarEnergyProviderControlRequest,
  readBatteryPowerSamples,
  readBatteryStrategyHistory,
  readDynamicPriceSamples,
  readDynamicPriceSnapshot,
  readDynamicPriceSources,
  readManagedDeviceTelemetry,
  readP1MeterSamples,
  readSites,
  readSolarEnergyProviderSamples,
  readSolarEnergyProviders,
  readSolarForecastSamples,
  readWeatherForecast,
  readWeatherForecastSources,
  upsertDynamicPriceSnapshot,
  upsertWeatherForecast,
} from "../../daemon/src/database";
import { estimateDynamicPriceTarget } from "../../daemon/src/dynamic-price-target";
import { formatBatteryStrategyStatusSummary } from "../../daemon/src/strategy-log";

import { createBatteryPlugin } from "./battery-plugins";
import { readSelectedDaemonLogs } from "./daemon-log";
import {
  type DiscoveredDevice,
  discoverDevices,
  discoverHostDevices,
  getPreferredDiscoveryTarget,
} from "./discover";
import {
  SINGLE_BATTERY_LIMIT_ERROR,
  createBattery,
  createDynamicPriceSource,
  createMeter,
  createSite,
  createSolarEnergyProvider,
  createWeatherForecastSource,
  deleteBattery,
  deleteDynamicPriceSource,
  deleteMeter,
  deleteSite,
  deleteSolarEnergyProvider,
  deleteWeatherForecastSource,
  getBattery,
  getSolarEnergyProvider,
  listBatteries,
  listDynamicPriceSources,
  listMeters,
  listSites,
  listSolarEnergyProviders,
  listWeatherForecastSources,
  setBatteryEnabled,
  setBatteryMinimumDischargePercent,
  setBatteryPowerLimits,
  setHouseStrategyPlan,
  setMeterEnabled,
  updateDynamicPriceSource,
  updateSite,
  updateWeatherForecastSource,
} from "./managed-site-store";
import { getDynamicPriceSnapshot } from "./plugins/price";
import { createFixedImportPriceConfig } from "./plugins/price/fixed-import-price";
import { getSolarEnergyProviderNormalizedInfo } from "./plugins/solar-energy-provider";
import { getWeatherForecast } from "./plugins/solar-forecast";

interface ApiSuccess<T> {
  ok: true;
  data: T;
}

interface ApiFailure {
  ok: false;
  error: string;
}

function respond<T>(
  payload: ApiSuccess<T> | ApiFailure,
  outputFilePath?: string,
): void {
  const serialized = JSON.stringify(payload);

  if (outputFilePath) {
    writeFileSync(outputFilePath, serialized, "utf8");
    return;
  }

  process.stdout.write(serialized);
}

function succeed<T>(data: T, outputFilePath?: string): void {
  respond({ ok: true, data }, outputFilePath);
}

function fail(error: unknown, outputFilePath?: string): void {
  respond(
    {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    },
    outputFilePath,
  );
}

function readInput<T>(raw?: string): T {
  return raw ? (JSON.parse(raw) as T) : ({} as T);
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Missing required value: ${label}`);
  }

  return value.trim();
}

function optionalString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function requirePriceProvider(value: unknown): PriceProvider {
  if (value === undefined || value === null) {
    return "tibber";
  }

  if (value === "tibber" || value === "fixed-import-price") {
    return value;
  }

  throw new Error(`Unsupported price provider: ${String(value)}`);
}

function readPriceSourceConfig(input: Record<string, unknown>) {
  const provider = requirePriceProvider(input.provider);

  if (provider !== "fixed-import-price") {
    return null;
  }

  if (input.config && typeof input.config === "object") {
    return input.config as ReturnType<typeof createFixedImportPriceConfig>;
  }

  const fixedImportPrice = optionalNumber(input.fixedImportPrice);

  if (fixedImportPrice === null) {
    throw new Error(
      "Fixed import price provider requires fixedImportPrice or config.",
    );
  }

  return createFixedImportPriceConfig(fixedImportPrice);
}

function readDiscoveredDevice(value: unknown): DiscoveredDevice {
  if (!isDiscoveredDevice(value)) {
    throw new Error("Invalid discovered device payload.");
  }

  return value;
}

function readDiscoveredDeviceList(value: unknown): DiscoveredDevice[] {
  if (
    !Array.isArray(value) ||
    value.some((entry) => !isDiscoveredDevice(entry))
  ) {
    throw new Error("Invalid discovered device list payload.");
  }

  return value;
}

function isDiscoveredDevice(value: unknown): value is DiscoveredDevice {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Record<string, unknown>;

  return (
    (candidate.category === "battery" ||
      candidate.category === "meter" ||
      candidate.category === "solar-energy-provider") &&
    (typeof candidate.capacityWh === "number" ||
      candidate.capacityWh === null) &&
    typeof candidate.details === "string" &&
    typeof candidate.discoveryId === "string" &&
    typeof candidate.ipAddress === "string" &&
    typeof candidate.model === "string" &&
    typeof candidate.name === "string" &&
    (typeof candidate.port === "number" || candidate.port === null) &&
    (typeof candidate.powerW === "number" || candidate.powerW === null) &&
    (typeof candidate.socPercent === "number" ||
      candidate.socPercent === null) &&
    (candidate.state === "idle" ||
      candidate.state === "charging" ||
      candidate.state === "discharging" ||
      candidate.state === "connected" ||
      candidate.state === "offline" ||
      candidate.state === null)
  );
}

function inferBatteryStatus(details: string): BatteryRecord["status"] {
  const matchedState = details.match(/state\s+([^,]+)/i)?.[1]?.trim();

  if (
    matchedState === "idle" ||
    matchedState === "charging" ||
    matchedState === "discharging"
  ) {
    return matchedState;
  }

  return "idle";
}

function inferBatteryStrategyMode(details: string): BatteryStrategyMode {
  const matchedMode = details.match(/mode\s+([^,]+)/i)?.[1]?.trim();

  if (matchedMode === "self-consumption") {
    return "self-consumption";
  }

  if (matchedMode === "real-time control") {
    return "manual";
  }

  return "auto";
}

function inferBatteryPowerW(details: string): number | null {
  const matchedPower = details.match(/power\s+(-?\d+)\s*W/i)?.[1];

  if (!matchedPower) {
    return null;
  }

  const parsed = Number(matchedPower);
  return Number.isFinite(parsed) ? Math.abs(parsed) : null;
}

function parseDiscoverySerialNumber(details: string): string | null {
  const matched = details.match(/serial\s+([^,]+)/i)?.[1]?.trim() ?? null;
  return matched && matched.length > 0 ? matched : null;
}

function getExistingManagedDeviceIds(siteId: string): Set<string> {
  return new Set([
    ...listBatteries(siteId).map((battery) => battery.id),
    ...listMeters(siteId).map((meter) => meter.id),
    ...listSolarEnergyProviders(siteId).map((provider) => provider.id),
  ]);
}

function assertSingleBatteryLimit(
  siteId: string,
  discoveredDevices: DiscoveredDevice[],
  existingIds: Set<string>,
): void {
  const newBatteryIds = new Set(
    discoveredDevices
      .filter(
        (device) =>
          device.category === "battery" && !existingIds.has(device.discoveryId),
      )
      .map((device) => device.discoveryId),
  );

  if (listBatteries(siteId).length + newBatteryIds.size > 1) {
    throw new Error(SINGLE_BATTERY_LIMIT_ERROR);
  }
}

function createManagedBatteryFromDiscovered(
  discovered: DiscoveredDevice,
  siteId: string,
) {
  return createBattery(
    {
      plugin: discovered.model,
      connected: true,
      enabled: true,
      id: discovered.discoveryId,
      ipAddress: discovered.ipAddress,
      maximumChargePowerW: 800,
      maximumDischargePowerW: 800,
      minimumDischargePercent: 10,
      manualChargeTargetSoc: 100,
      manualDischargeTargetSoc: 10,
      model: discovered.model,
      name: discovered.name,
      manualPowerW: inferBatteryPowerW(discovered.details),
      manualState:
        inferBatteryStatus(discovered.details) === "offline"
          ? "idle"
          : (inferBatteryStatus(discovered.details) as BatteryManualState),
      manualTargetSoc: 100,
      status: inferBatteryStatus(discovered.details),
      strategyMode: inferBatteryStrategyMode(discovered.details),
    },
    siteId,
  );
}

function createManagedMeterFromDiscovered(
  discovered: DiscoveredDevice,
  siteId: string,
) {
  return createMeter(
    {
      connected: true,
      details: discovered.details,
      enabled: true,
      id: discovered.discoveryId,
      ipAddress: discovered.ipAddress,
      model: discovered.model,
      name: discovered.name,
    },
    siteId,
  );
}

function createManagedSolarEnergyProviderFromDiscovered(
  discovered: DiscoveredDevice,
  siteId: string,
) {
  return createSolarEnergyProvider(
    {
      connected: true,
      enabled: true,
      id: discovered.discoveryId,
      ipAddress: discovered.ipAddress,
      name: discovered.name,
      plugin: discovered.model,
      port: discovered.port,
      serialNumber: parseDiscoverySerialNumber(discovered.details),
    },
    siteId,
  );
}

function toManagedDeviceRecord(
  record: BatteryRecord | MeterRecord | SolarEnergyProviderRecord,
  now: Date,
): ManagedDeviceRecord {
  if ("plugin" in record) {
    if (!("minimumDischargePercent" in record)) {
      return {
        id: record.id,
        siteId: record.siteId,
        kind: "solar-energy-provider",
        name: record.name,
        model: record.name,
        address:
          typeof record.port === "number"
            ? `${record.ipAddress}:${record.port}`
            : record.ipAddress,
        enabled: record.enabled,
        connected: record.connected,
        state: record.connected ? "connected" : "offline",
        batteryStrategy: null,
        batteryStrategyPlan: null,
        batteryStrategySummary: null,
        batteryManualTargetMethod: null,
        batteryManualTargetDurationMinutes: null,
        batteryManualTargetEndTime: null,
        batteryManualModeActive: false,
        batteryStrategyPlanPending: false,
        batteryStrategyPlanPendingSince: null,
        maximumChargePowerW: null,
        maximumDischargePowerW: null,
        minimumDischargePercent: null,
        updatedAt: record.updatedAt,
      };
    }

    return {
      id: record.id,
      siteId: record.siteId,
      kind: "battery",
      name: record.name,
      model: record.model,
      address: record.ipAddress,
      enabled: record.enabled,
      connected: record.connected,
      state: record.connected ? record.status : "offline",
      batteryStrategy: {
        manualChargeTargetSoc: record.manualChargeTargetSoc,
        manualDischargeTargetSoc: record.manualDischargeTargetSoc,
        manualPowerW: record.manualPowerW,
        manualState: record.manualState,
        manualTargetSoc: record.manualTargetSoc,
        strategyMode: record.strategyMode,
      },
      batteryStrategyPlan: record.strategyPlan,
      batteryStrategySummary: formatBatteryStrategyStatusSummary(record, now),
      batteryManualTargetMethod:
        record.strategyRuntime.manualTargetMethod ?? null,
      batteryManualTargetDurationMinutes:
        record.strategyRuntime.manualTargetDurationMinutes ?? null,
      batteryManualTargetEndTime:
        record.strategyRuntime.manualTargetEndTime ?? null,
      batteryManualModeActive: record.manualModeActive,
      batteryStrategyPlanPending:
        record.strategyRuntime.pendingPlanSavedAt !== null,
      batteryStrategyPlanPendingSince:
        record.strategyRuntime.pendingPlanSavedAt ?? null,
      maximumChargePowerW: record.maximumChargePowerW,
      maximumDischargePowerW: record.maximumDischargePowerW,
      minimumDischargePercent: record.minimumDischargePercent,
      updatedAt: record.updatedAt,
    };
  }

  return {
    id: record.id,
    siteId: record.siteId,
    kind: "meter",
    name: record.name,
    model: record.model,
    address: record.ipAddress,
    enabled: record.enabled,
    connected: record.connected,
    state: record.connected ? "connected" : "offline",
    batteryStrategy: null,
    batteryStrategyPlan: null,
    batteryStrategySummary: null,
    batteryManualTargetMethod: null,
    batteryManualTargetDurationMinutes: null,
    batteryManualTargetEndTime: null,
    batteryManualModeActive: false,
    batteryStrategyPlanPending: false,
    batteryStrategyPlanPendingSince: null,
    maximumChargePowerW: null,
    maximumDischargePowerW: null,
    minimumDischargePercent: null,
    updatedAt: record.updatedAt,
  };
}

async function discoverForSelection(
  host: string | null,
): Promise<DiscoveredDevice[]> {
  if (host) {
    return discoverHostDevices(host, {
      host,
      logProgress: true,
      verbose: false,
    });
  }

  const target = getPreferredDiscoveryTarget();

  if (!target) {
    return [];
  }

  return discoverDevices([target.subnet], {
    host: null,
    logProgress: true,
    verbose: false,
  });
}

function loadTelemetryByDeviceId(): Map<string, ManagedDeviceTelemetryRecord> {
  const db = openDaemonDatabase();
  const telemetry = readManagedDeviceTelemetry(db);
  db.close();

  return new Map<string, ManagedDeviceTelemetryRecord>(
    telemetry.map((entry) => [entry.deviceId, entry]),
  );
}

function buildSnapshot(): DashboardSnapshot {
  const now = new Date();
  const sites = listSites();
  const telemetryByDeviceId = loadTelemetryByDeviceId();

  return {
    generatedAt: now.toISOString(),
    sites: sites.map((site) => ({
      ...site,
      devices: [
        ...listBatteries(site.id).map((record) =>
          toManagedDeviceRecord(record, now),
        ),
        ...listMeters(site.id).map((record) =>
          toManagedDeviceRecord(record, now),
        ),
        ...listSolarEnergyProviders(site.id).map((record) =>
          toManagedDeviceRecord(record, now),
        ),
      ].map((device): ManagedDeviceStatusRecord => {
        const telemetry = telemetryByDeviceId.get(device.id) ?? null;

        if (device.kind === "battery" && telemetry?.kind === "battery") {
          return {
            ...device,
            state: deriveBatteryStatusFromPower(telemetry.powerW),
            telemetry,
          };
        }

        return {
          ...device,
          telemetry,
        };
      }),
      dynamicPriceSources: listDynamicPriceSources(site.id),
      weatherSources: listWeatherForecastSources(site.id),
    })),
  };
}

function readDaemonState(): { pid: number | null; running: boolean } {
  const lockPath = getDaemonLockPath();

  if (!existsSync(lockPath)) {
    return { pid: null, running: false };
  }

  const rawPid = readFileSync(lockPath, "utf8").trim();
  const pid = Number.parseInt(rawPid, 10);

  if (Number.isNaN(pid)) {
    return { pid: null, running: false };
  }

  try {
    process.kill(pid, 0);
    return { pid, running: true };
  } catch {
    return { pid, running: false };
  }
}

function buildLiveStatus(): LiveStatusSnapshot {
  const snapshot = buildSnapshot();

  return {
    daemon: readDaemonState(),
    generatedAt: snapshot.generatedAt,
    sites: snapshot.sites,
  };
}

async function refreshWeatherForecastNow(
  siteId: string,
): Promise<WeatherForecastRecord> {
  const db = openDaemonDatabase();

  try {
    const site = readSites(db).find((entry) => entry.id === siteId);

    if (!site) {
      throw new Error(`Managed site not found: ${siteId}`);
    }

    const source =
      readWeatherForecastSources(db).find((entry) => entry.siteId === siteId) ??
      null;

    if (source === null) {
      deleteWeatherForecast(db, siteId);
      throw new Error(
        `No forecast source is configured for site ${siteId}. Select a provider and save to fetch a forecast.`,
      );
    }

    const forecast = await getWeatherForecast({
      hours: 48,
      periodMinutes: 15,
      site,
      source,
    });

    upsertWeatherForecast(db, siteId, forecast);
    return forecast;
  } finally {
    db.close();
  }
}

async function refreshDynamicPriceSnapshotNow(
  siteId: string,
): Promise<DynamicPriceSnapshotRecord> {
  const db = openDaemonDatabase();

  try {
    const site = readSites(db).find((entry) => entry.id === siteId);

    if (!site) {
      throw new Error(`Managed site not found: ${siteId}`);
    }

    const source =
      readDynamicPriceSources(db).find((entry) => entry.siteId === siteId) ??
      null;

    if (source === null) {
      throw new Error(
        `No dynamic price source is configured for site ${siteId}.`,
      );
    }

    const snapshot = await getDynamicPriceSnapshot({ site, source });
    upsertDynamicPriceSnapshot(db, siteId, snapshot);
    return snapshot;
  } finally {
    db.close();
  }
}

function resolveManualTargetSoc(input: {
  manualState: BatteryManualState | null;
  manualChargeTargetSoc: number | null;
  manualDischargeTargetSoc: number | null;
}): number | null {
  if (input.manualState === "charging") {
    return input.manualChargeTargetSoc;
  }

  if (input.manualState === "discharging") {
    return input.manualDischargeTargetSoc;
  }

  return null;
}

function clampManualTargetSoc(
  value: number,
  state: BatteryManualState | null,
  minimumDischargePercent: number,
): number {
  const minimum = state === "discharging" ? minimumDischargePercent : 5;
  return Math.max(minimum, Math.min(100, Math.round(value)));
}

function clampNullableManualTargetSoc(
  value: number | null,
  state: BatteryManualState | null,
  minimumDischargePercent: number,
): number | null {
  if (value === null) {
    return null;
  }

  return clampManualTargetSoc(value, state, minimumDischargePercent);
}

function createBatteryStrategyRuntimeForPlanSave(input: {
  now: Date;
  plan: BatteryStrategyPlanRecord;
  dynamicPriceSamples?: DynamicPriceSampleRecord[];
}) {
  const runtime = createBatteryStrategyRuntimeForPlanApply(
    input.plan,
    input.now,
    input.dynamicPriceSamples ?? [],
  );

  return runtime;
}

export async function runApiAction(
  action: string,
  input: Record<string, unknown> = {},
): Promise<unknown> {
  switch (action) {
    case "snapshot":
      return buildSnapshot();

    case "live-status":
      return buildLiveStatus();

    case "daemon-logs-list": {
      const dayKey = normalizeDayKey(optionalString(input.day));
      const limit = optionalNumber(input.limit) ?? 200;
      const range = dayKey
        ? getLocalDayIsoRange(dayKey)
        : {
            since: optionalString(input.since),
            until: optionalString(input.until),
          };

      return readSelectedDaemonLogs({
        level: null,
        limit,
        since: range.since,
        until: range.until,
      });
    }

    case "history-get-archive": {
      const siteId = requireString(input.siteId, "siteId");
      const selectedDayKey =
        normalizeDayKey(optionalString(input.day)) ?? getCurrentLocalDayKey();
      const db = openDaemonDatabase();

      try {
        const batteries = listBatteries(siteId);
        const batteryPowerSamples = readBatteryPowerSamples(db, siteId);
        const p1MeterSamples = readP1MeterSamples(db, siteId);
        const solarEnergyProviderSamples = readSolarEnergyProviderSamples(
          db,
          siteId,
        );
        const solarForecastSamples = readSolarForecastSamples(db, siteId);
        const siteLoadHistorySeries = buildHouseLoadHistorySeries({
          batteryPowerSamples,
          p1MeterSamples,
          solarEnergyProviderSamples,
        });

        return {
          batteryPowerSamples,
          batteryStrategyPlansByBatteryId: Object.fromEntries(
            batteries.map((battery) => [battery.id, battery.strategyPlan]),
          ),
          batteryStrategyHistory: readBatteryStrategyHistory(db, siteId),
          dynamicPriceSamples: readDynamicPriceSamples(db, siteId),
          p1MeterSamples,
          selectedDayExpectedSiteLoadSamples:
            buildExpectedSiteLoadSeriesForLocalDay({
              dayKey: selectedDayKey,
              historySeries: siteLoadHistorySeries,
            }),
          selectedDayKey,
          selectedDaySiteLoadSamples: fillSiteLoadSeriesForLocalDay({
            dayKey: selectedDayKey,
            points: siteLoadHistorySeries,
          }),
          siteId,
          solarEnergyProviderSamples,
          solarForecastSamples,
          solarPredictedGeneration: applySolarSeriesSmoothing(
            buildPredictedSolarGenerationSeries({
              forecastSamples: solarForecastSamples,
              solarEnergyProviderSamples,
            }),
            DEFAULT_SOLAR_PREDICTION_SMOOTHING_MODE,
          ),
          solarPredictionAlgorithmVersion: "v2",
        };
      } finally {
        db.close();
      }
    }

    case "discover":
      return discoverForSelection(optionalString(input.host ?? null));

    case "site-create":
      return createSite({
        id: requireString(input.id, "id"),
        location: requireString(input.location, "location"),
        name: requireString(input.name, "name"),
      });

    case "site-update": {
      const site = updateSite(requireString(input.id, "id"), {
        location: requireString(input.location, "location"),
        name: requireString(input.name, "name"),
      });

      if (!site) {
        throw new Error(
          `Managed site not found: ${requireString(input.id, "id")}`,
        );
      }

      return site;
    }

    case "site-delete": {
      const site = deleteSite(requireString(input.id, "id"));

      if (!site) {
        throw new Error(
          `Managed site not found: ${requireString(input.id, "id")}`,
        );
      }

      return site;
    }

    case "battery-create": {
      const siteId = requireString(input.siteId, "siteId");
      const discovered = readDiscoveredDevice(input.device);

      if (discovered.category !== "battery") {
        throw new Error(
          `Discovery id ${discovered.discoveryId} is a ${discovered.category}, not a battery.`,
        );
      }

      assertSingleBatteryLimit(
        siteId,
        [discovered],
        getExistingManagedDeviceIds(siteId),
      );

      return toManagedDeviceRecord(
        createManagedBatteryFromDiscovered(discovered, siteId),
        new Date(),
      );
    }

    case "battery-set-enabled": {
      const battery = setBatteryEnabled(
        requireString(input.id, "id"),
        input.enabled === true,
        requireString(input.siteId, "siteId"),
      );

      if (!battery) {
        throw new Error(
          `Managed battery not found: ${requireString(input.id, "id")}`,
        );
      }

      return toManagedDeviceRecord(battery, new Date());
    }

    case "battery-set-minimum-discharge-percent": {
      const battery = setBatteryMinimumDischargePercent(
        requireString(input.id, "id"),
        {
          minimumDischargePercent:
            typeof input.minimumDischargePercent === "number"
              ? input.minimumDischargePercent
              : 10,
        },
        requireString(input.siteId, "siteId"),
      );

      if (!battery) {
        throw new Error(
          `Managed battery not found: ${requireString(input.id, "id")}`,
        );
      }

      return toManagedDeviceRecord(battery, new Date());
    }

    case "battery-set-power-limits": {
      const battery = setBatteryPowerLimits(
        requireString(input.id, "id"),
        {
          maximumChargePowerW:
            typeof input.maximumChargePowerW === "number"
              ? input.maximumChargePowerW
              : 800,
          maximumDischargePowerW:
            typeof input.maximumDischargePowerW === "number"
              ? input.maximumDischargePowerW
              : 800,
        },
        requireString(input.siteId, "siteId"),
      );

      if (!battery) {
        throw new Error(
          `Managed battery not found: ${requireString(input.id, "id")}`,
        );
      }

      return toManagedDeviceRecord(battery, new Date());
    }

    case "battery-delete": {
      const battery = deleteBattery(
        requireString(input.id, "id"),
        requireString(input.siteId, "siteId"),
      );

      if (!battery) {
        throw new Error(
          `Managed battery not found: ${requireString(input.id, "id")}`,
        );
      }

      return toManagedDeviceRecord(battery, new Date());
    }

    case "house-strategy-set": {
      const siteId = requireString(input.siteId, "siteId");
      const batteries = listBatteries(siteId);
      const firstBattery = batteries[0];

      if (!firstBattery) {
        throw new Error("No batteries found for this site");
      }

      const strategyMode =
        input.strategyMode === "manual" ||
        input.strategyMode === "self-consumption" ||
        input.strategyMode === "auto"
          ? input.strategyMode
          : firstBattery.strategyMode;
      const manualState =
        input.manualState === "idle" ||
        input.manualState === "charging" ||
        input.manualState === "discharging"
          ? input.manualState
          : input.manualState === null
            ? null
            : firstBattery.manualState;
      const manualChargeTargetSoc =
        typeof input.manualChargeTargetSoc === "number"
          ? input.manualChargeTargetSoc
          : firstBattery.manualChargeTargetSoc;
      const manualDischargeTargetSoc =
        typeof input.manualDischargeTargetSoc === "number"
          ? input.manualDischargeTargetSoc
          : firstBattery.manualDischargeTargetSoc;
      const manualTargetSoc =
        typeof input.manualTargetSoc === "number"
          ? input.manualTargetSoc
          : firstBattery.manualTargetSoc;
      const manualTargetMethod =
        input.targetMethod === "soc" ||
        input.targetMethod === "duration" ||
        input.targetMethod === "end-time" ||
        input.targetMethod === "auto"
          ? input.targetMethod
          : null;
      const manualTargetDurationMinutes =
        typeof input.targetDurationMinutes === "number"
          ? input.targetDurationMinutes
          : null;
      const manualTargetEndTime =
        typeof input.targetEndTime === "string" ? input.targetEndTime : null;
      const manualLabel =
        typeof input.manualLabel === "string" &&
        input.manualLabel.trim().length > 0
          ? input.manualLabel.trim()
          : null;
      const normalizedManualState =
        strategyMode === "manual" ? manualState : null;
      const normalizedManualChargeTargetSoc =
        strategyMode === "manual" ? manualChargeTargetSoc : 100;
      const normalizedManualDischargeTargetSoc =
        strategyMode === "manual"
          ? manualDischargeTargetSoc
          : firstBattery.minimumDischargePercent;
      const normalizedManualTargetSoc =
        strategyMode === "manual" || strategyMode === "self-consumption"
          ? manualTargetSoc
          : 100;
      const manualAutoTargetByBatteryId =
        input.manualModeActive === true &&
        strategyMode !== "auto" &&
        manualTargetMethod === "auto"
          ? await buildManualAutoTargets({
              batteries: batteries.filter((battery) => battery.enabled),
              manualState: normalizedManualState,
              now: new Date(),
              siteId,
              strategyMode,
            })
          : null;

      const commands = batteries.map((battery) => {
        const autoTarget = manualAutoTargetByBatteryId?.[battery.id];
        const strategy =
          strategyMode === "auto"
            ? resolveBatteryStrategyFromPlanItem({
                item: battery.strategyPlan[0],
                minimumDischargePercent: battery.minimumDischargePercent,
                maximumChargePowerW: battery.maximumChargePowerW,
                maximumDischargePowerW: battery.maximumDischargePowerW,
              })
            : applyManualAutoTargetToStrategy(
                {
                  manualChargeTargetSoc: normalizedManualChargeTargetSoc,
                  manualDischargeTargetSoc: normalizedManualDischargeTargetSoc,
                  strategyMode,
                  manualPowerW:
                    strategyMode === "manual"
                      ? resolveBatteryManualPower(
                          battery,
                          normalizedManualState,
                        )
                      : null,
                  manualState: normalizedManualState,
                  manualTargetSoc: normalizedManualTargetSoc,
                },
                { manualState: normalizedManualState, strategyMode },
                autoTarget?.targetSocPercent ?? null,
              );
        const intent: BatteryStrategyIntent = {
          version: 1,
          strategy,
          manualModeActive:
            input.manualModeActive === true && strategyMode !== "auto",
          manualLabel,
          targetMethod: manualTargetMethod,
          targetDurationMinutes: manualTargetDurationMinutes,
          targetEndTime: manualTargetEndTime,
          autoTargetTime: autoTarget?.targetTime ?? null,
        };
        return { batteryId: battery.id, intent };
      });

      const db = new Database(getDatabasePath(), {
        readwrite: true,
        create: false,
      });
      try {
        db.exec("PRAGMA busy_timeout = 5000;");
        return enqueueBatteryStrategyCommands(db, siteId, commands);
      } finally {
        db.close();
      }
    }

    case "house-strategy-command-status": {
      const siteId = requireString(input.siteId, "siteId");
      if (
        !Array.isArray(input.ids) ||
        input.ids.length > 50 ||
        input.ids.some((id) => !Number.isSafeInteger(id) || id <= 0)
      ) {
        throw new Error(
          "ids must be an array of up to 50 positive command IDs.",
        );
      }
      const db = new Database(getDatabasePath(), { readonly: true });
      try {
        return readBatteryStrategyCommandStatuses(db, siteId, input.ids);
      } finally {
        db.close();
      }
    }

    case "house-strategy-plan-set": {
      const siteId = requireString(input.siteId, "siteId");
      const batteries = listBatteries(siteId);

      if (batteries.length === 0) {
        throw new Error("No batteries found for this site");
      }

      const strategyPlan = Array.isArray(input.strategyPlan)
        ? (input.strategyPlan as BatteryStrategyPlanRecord)
        : [];
      const now = new Date();
      const normalizedPlan = normalizeBatteryStrategyPlan({
        minimumDischargePercent: batteries[0]?.minimumDischargePercent ?? 10,
        strategy: {
          strategyMode: batteries[0]?.strategyMode ?? "self-consumption",
          manualState: batteries[0]?.manualState ?? null,
          manualPowerW: batteries[0]?.manualPowerW ?? null,
          manualChargeTargetSoc: batteries[0]?.manualChargeTargetSoc ?? 100,
          manualDischargeTargetSoc:
            batteries[0]?.manualDischargeTargetSoc ??
            batteries[0]?.minimumDischargePercent ??
            10,
          manualTargetSoc: batteries[0]?.manualTargetSoc ?? 100,
        },
        value: strategyPlan,
      });
      const db = openDaemonDatabase();
      let dynamicPriceSamples: DynamicPriceSampleRecord[] = [];

      try {
        dynamicPriceSamples = readDynamicPriceSamples(db, siteId);
      } finally {
        db.close();
      }

      const strategyRuntime = createBatteryStrategyRuntimeForPlanSave({
        now,
        plan: normalizedPlan,
        dynamicPriceSamples,
      });

      const updated = setHouseStrategyPlan(
        {
          strategyPlan: normalizedPlan,
          strategyRuntime,
        },
        siteId,
      );

      return updated.map((record) => toManagedDeviceRecord(record, now));
    }

    case "meter-create": {
      const siteId = requireString(input.siteId, "siteId");
      const discovered = readDiscoveredDevice(input.device);

      if (discovered.category !== "meter") {
        throw new Error(
          `Discovery id ${discovered.discoveryId} is a ${discovered.category}, not a meter.`,
        );
      }

      return toManagedDeviceRecord(
        createManagedMeterFromDiscovered(discovered, siteId),
        new Date(),
      );
    }

    case "solar-energy-provider-create": {
      const siteId = requireString(input.siteId, "siteId");
      const discovered = readDiscoveredDevice(input.device);

      if (discovered.category !== "solar-energy-provider") {
        throw new Error(
          `Discovery id ${discovered.discoveryId} is a ${discovered.category}, not a solar-energy-provider.`,
        );
      }

      return toManagedDeviceRecord(
        createManagedSolarEnergyProviderFromDiscovered(discovered, siteId),
        new Date(),
      );
    }

    case "discovery-add-all": {
      const siteId = requireString(input.siteId, "siteId");
      const discoveredDevices = readDiscoveredDeviceList(input.devices ?? []);

      if (discoveredDevices.length === 0) {
        throw new Error("No discovered devices were selected.");
      }

      const existingIds = getExistingManagedDeviceIds(siteId);
      assertSingleBatteryLimit(siteId, discoveredDevices, existingIds);
      let addedBatteries = 0;
      let addedMeters = 0;
      let addedSolarEnergyProviders = 0;
      let skippedDevices = 0;

      for (const discovered of discoveredDevices) {
        const candidateId = discovered.discoveryId;

        if (existingIds.has(candidateId)) {
          skippedDevices += 1;
          continue;
        }

        if (discovered.category === "battery") {
          createManagedBatteryFromDiscovered(discovered, siteId);
          addedBatteries += 1;
        } else if (discovered.category === "meter") {
          createManagedMeterFromDiscovered(discovered, siteId);
          addedMeters += 1;
        } else {
          createManagedSolarEnergyProviderFromDiscovered(discovered, siteId);
          addedSolarEnergyProviders += 1;
        }

        existingIds.add(candidateId);
      }

      return {
        addedBatteries,
        addedMeters,
        addedSolarEnergyProviders,
        skippedDevices,
      };
    }

    case "meter-set-enabled": {
      const meter = setMeterEnabled(
        requireString(input.id, "id"),
        input.enabled === true,
        requireString(input.siteId, "siteId"),
      );

      if (!meter) {
        throw new Error(
          `Managed meter not found: ${requireString(input.id, "id")}`,
        );
      }

      return toManagedDeviceRecord(meter, new Date());
    }

    case "meter-delete": {
      const meter = deleteMeter(
        requireString(input.id, "id"),
        requireString(input.siteId, "siteId"),
      );

      if (!meter) {
        throw new Error(
          `Managed meter not found: ${requireString(input.id, "id")}`,
        );
      }

      return toManagedDeviceRecord(meter, new Date());
    }

    case "solar-energy-provider-delete": {
      const provider = deleteSolarEnergyProvider(
        requireString(input.id, "id"),
        requireString(input.siteId, "siteId"),
      );

      if (!provider) {
        throw new Error(
          `Managed solar energy provider not found: ${requireString(input.id, "id")}`,
        );
      }

      return toManagedDeviceRecord(provider, new Date());
    }

    case "weather-create":
      return createWeatherForecastSource(
        {
          id: requireString(input.id, "id"),
          name: requireString(input.name, "name"),
          provider: "open-meteo",
          surface: "open-meteo-shortwave-radiation",
        },
        requireString(input.siteId, "siteId"),
      );

    case "weather-update": {
      const source = updateWeatherForecastSource(
        requireString(input.id, "id"),
        {
          name: requireString(input.name, "name"),
          provider: "open-meteo",
          surface: "open-meteo-shortwave-radiation",
        },
        requireString(input.siteId, "siteId"),
      );

      if (!source) {
        throw new Error(
          `Managed solar forecast source not found: ${requireString(input.id, "id")}`,
        );
      }

      return source;
    }

    case "weather-delete": {
      const siteId = requireString(input.siteId, "siteId");
      const source = deleteWeatherForecastSource(
        requireString(input.id, "id"),
        siteId,
      );

      if (!source) {
        throw new Error(
          `Managed solar forecast source not found: ${requireString(input.id, "id")}`,
        );
      }

      const db = openDaemonDatabase();

      try {
        deleteWeatherForecast(db, siteId);
      } finally {
        db.close();
      }

      return source;
    }

    case "weather-get-forecast": {
      const siteId = requireString(input.siteId, "siteId");
      const db = openDaemonDatabase();

      try {
        const forecast = readWeatherForecast(db, siteId);

        if (forecast === null) {
          throw new Error(
            `No solar forecast snapshot is available yet for site ${siteId}. Wait for the daemon refresh cycle or check provider configuration.`,
          );
        }

        return forecast;
      } finally {
        db.close();
      }
    }

    case "weather-refresh-forecast": {
      const siteId = requireString(input.siteId, "siteId");
      const db = openDaemonDatabase();
      let previousGeneratedAt: string | null = null;

      try {
        const site = readSites(db).find((entry) => entry.id === siteId);

        if (!site) {
          throw new Error(`Managed site not found: ${siteId}`);
        }

        const source =
          readWeatherForecastSources(db).find(
            (entry) => entry.siteId === siteId,
          ) ?? null;

        if (source === null) {
          deleteWeatherForecast(db, siteId);
          throw new Error(
            `No forecast source is configured for site ${siteId}. Select a provider and save to fetch a forecast.`,
          );
        }

        previousGeneratedAt =
          readWeatherForecast(db, siteId)?.generatedAt ?? null;
      } finally {
        db.close();
      }

      void previousGeneratedAt;
      return refreshWeatherForecastNow(siteId);
    }

    case "weather-request-refresh": {
      const siteId = requireString(input.siteId, "siteId");
      const db = openDaemonDatabase();

      try {
        const site = readSites(db).find((entry) => entry.id === siteId);

        if (!site) {
          throw new Error(`Managed site not found: ${siteId}`);
        }

        const source =
          readWeatherForecastSources(db).find(
            (entry) => entry.siteId === siteId,
          ) ?? null;

        if (source === null) {
          deleteWeatherForecast(db, siteId);
          throw new Error(
            `No forecast source is configured for site ${siteId}. Select a provider and save to fetch a forecast.`,
          );
        }
      } finally {
        db.close();
      }

      await refreshWeatherForecastNow(siteId);
      return { requested: true };
    }

    case "price-create":
      return createDynamicPriceSource(
        {
          id: requireString(input.id, "id"),
          name: requireString(input.name, "name"),
          provider: requirePriceProvider(input.provider),
          exportDeduction:
            typeof input.exportDeduction === "number"
              ? input.exportDeduction
              : undefined,
          config: readPriceSourceConfig(input),
        },
        requireString(input.siteId, "siteId"),
      );

    case "price-update": {
      const source = updateDynamicPriceSource(
        requireString(input.id, "id"),
        {
          name: requireString(input.name, "name"),
          provider: requirePriceProvider(input.provider),
          exportDeduction:
            typeof input.exportDeduction === "number"
              ? input.exportDeduction
              : undefined,
          config: readPriceSourceConfig(input),
        },
        requireString(input.siteId, "siteId"),
      );

      if (!source) {
        throw new Error(
          `Managed dynamic price source not found: ${requireString(input.id, "id")}`,
        );
      }

      return source;
    }

    case "price-delete": {
      const source = deleteDynamicPriceSource(
        requireString(input.id, "id"),
        requireString(input.siteId, "siteId"),
      );

      if (!source) {
        throw new Error(
          `Managed dynamic price source not found: ${requireString(input.id, "id")}`,
        );
      }

      return source;
    }

    case "price-get-snapshot": {
      const siteId = requireString(input.siteId, "siteId");
      const db = openDaemonDatabase();

      try {
        const snapshot = readDynamicPriceSnapshot(db, siteId);

        if (snapshot === null) {
          throw new Error(
            `No dynamic price snapshot is available yet for site ${siteId}. Wait for the daemon refresh cycle or check Tibber configuration.`,
          );
        }

        return snapshot;
      } finally {
        db.close();
      }
    }

    case "price-refresh-snapshot": {
      const siteId = requireString(input.siteId, "siteId");
      const db = openDaemonDatabase();
      let previousGeneratedAt: string | null = null;

      try {
        const site = readSites(db).find((entry) => entry.id === siteId);

        if (!site) {
          throw new Error(`Managed site not found: ${siteId}`);
        }

        const source =
          readDynamicPriceSources(db).find(
            (entry) => entry.siteId === siteId,
          ) ?? null;

        if (source === null) {
          throw new Error(
            `No dynamic price source is configured for site ${siteId}.`,
          );
        }

        previousGeneratedAt =
          readDynamicPriceSnapshot(db, siteId)?.generatedAt ?? null;
      } finally {
        db.close();
      }

      void previousGeneratedAt;
      return refreshDynamicPriceSnapshotNow(siteId);
    }

    case "price-request-refresh": {
      const siteId = requireString(input.siteId, "siteId");
      const db = openDaemonDatabase();

      try {
        const site = readSites(db).find((entry) => entry.id === siteId);

        if (!site) {
          throw new Error(`Managed site not found: ${siteId}`);
        }

        const source =
          readDynamicPriceSources(db).find(
            (entry) => entry.siteId === siteId,
          ) ?? null;

        if (source === null) {
          throw new Error(
            `No dynamic price source is configured for site ${siteId}.`,
          );
        }
      } finally {
        db.close();
      }

      await refreshDynamicPriceSnapshotNow(siteId);
      return { requested: true };
    }

    case "battery-get-normalized-info": {
      const battery = getBattery(
        requireString(input.id, "id"),
        requireString(input.siteId, "siteId"),
      );

      if (!battery) {
        throw new Error(
          `Managed battery not found: ${requireString(input.id, "id")}`,
        );
      }

      return createBatteryPlugin(battery).getNormalizedInfo();
    }

    case "solar-energy-provider-get-normalized-info": {
      const provider = getSolarEnergyProvider(
        requireString(input.id, "id"),
        requireString(input.siteId, "siteId"),
      );

      if (!provider) {
        throw new Error(
          `Managed solar energy provider not found: ${requireString(input.id, "id")}`,
        );
      }

      return getSolarEnergyProviderNormalizedInfo(provider);
    }

    case "solar-energy-provider-set-production-enabled": {
      const provider = getSolarEnergyProvider(
        requireString(input.id, "id"),
        requireString(input.siteId, "siteId"),
      );

      if (!provider) {
        throw new Error(
          `Managed solar energy provider not found: ${requireString(input.id, "id")}`,
        );
      }

      const db = openDaemonDatabase();

      try {
        return queueSolarEnergyProviderControlRequest(db, {
          providerId: provider.id,
          requestedAt: new Date().toISOString(),
          requestedEnabled: input.enabled === true,
          siteId: provider.siteId,
        });
      } finally {
        db.close();
      }
    }

    default:
      throw new Error(`Unknown API action: ${action}`);
  }
}

async function buildManualAutoTargets(input: {
  batteries: BatteryRecord[];
  manualState: BatteryManualState | null;
  now: Date;
  siteId: string;
  strategyMode: Exclude<BatteryStrategyMode, "auto">;
}): Promise<
  Record<
    string,
    {
      targetSocPercent: number | null;
      targetTime: string | null;
    }
  >
> {
  const db = openDaemonDatabase();

  try {
    const batteryPowerSamples = readBatteryPowerSamples(db, input.siteId);
    const dynamicPriceSamples = readDynamicPriceSamples(db, input.siteId);
    const p1MeterSamples = readP1MeterSamples(db, input.siteId);
    const solarEnergyProviderSamples = readSolarEnergyProviderSamples(
      db,
      input.siteId,
    );
    const solarForecastSamples = readSolarForecastSamples(db, input.siteId);
    const targets = {} as Record<
      string,
      {
        targetSocPercent: number | null;
        targetTime: string | null;
      }
    >;

    for (const battery of input.batteries) {
      const sample = await readManualAutoTargetSample(battery);
      const item = createManualAutoTargetItem({
        battery,
        manualState: input.manualState,
        strategyMode: input.strategyMode,
      });
      const dynamicPriceTargetEstimate = estimateDynamicPriceTarget({
        battery,
        batteryPowerSamples,
        dynamicPriceSamples,
        item,
        items: [item, ...battery.strategyPlan.slice(1)],
        now: input.now,
        p1MeterSamples,
        sample,
        solarEnergyProviderSamples,
        solarForecastSamples,
      });

      targets[battery.id] = {
        targetSocPercent: dynamicPriceTargetEstimate.estimatedTargetPercent,
        targetTime: dynamicPriceTargetEstimate.targetTime,
      };
    }

    return targets;
  } finally {
    db.close();
  }
}

function createManualAutoTargetItem(input: {
  battery: BatteryRecord;
  manualState: BatteryManualState | null;
  strategyMode: Exclude<BatteryStrategyMode, "auto">;
}): BatteryStrategyPlanItem {
  return {
    enabled: true,
    id: createBatteryStrategyPlanId(),
    kind: "daily",
    startTime: null,
    targetDurationMinutes: null,
    targetEndTime: null,
    targetMethod: "auto",
    triggerKind: null,
    strategyMode: input.strategyMode,
    manualState: input.manualState,
    manualPowerW: resolveBatteryManualPower(input.battery, input.manualState),
    manualChargeTargetSoc: null,
    manualDischargeTargetSoc: null,
    manualTargetSoc: null,
  };
}

function resolveBatteryManualPower(
  battery: Pick<
    BatteryRecord,
    "maximumChargePowerW" | "maximumDischargePowerW" | "manualPowerW"
  >,
  manualState: BatteryManualState | null,
): number | null {
  if (manualState === "charging") {
    return battery.maximumChargePowerW;
  }

  if (manualState === "discharging") {
    return battery.maximumDischargePowerW;
  }

  return battery.manualPowerW ?? null;
}

function normalizeDayKey(value: string | null): string | null {
  return value !== null && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function getLocalDayIsoRange(dayKey: string): { since: string; until: string } {
  const since = new Date(`${dayKey}T00:00:00`);
  const until = new Date(since);
  until.setDate(until.getDate() + 1);

  return {
    since: since.toISOString(),
    until: until.toISOString(),
  };
}

async function readManualAutoTargetSample(
  battery: BatteryRecord,
): Promise<NormalizedBatteryInfo> {
  try {
    return await createBatteryPlugin(battery).getNormalizedInfo();
  } catch {
    return {
      capacityWh: null,
      currentW: battery.manualPowerW,
      manualChargeTargetSoc: battery.manualChargeTargetSoc,
      manualDischargeTargetSoc: battery.manualDischargeTargetSoc,
      manualPowerW: battery.manualPowerW,
      manualState: battery.manualState,
      manualTargetSoc: battery.manualTargetSoc,
      model: battery.model,
      name: battery.name,
      socPercent: null,
      status: battery.status,
      strategyMode: battery.strategyMode,
    };
  }
}

function applyManualAutoTargetToStrategy(
  strategy: Pick<
    BatteryRecord,
    | "manualChargeTargetSoc"
    | "manualDischargeTargetSoc"
    | "manualPowerW"
    | "manualState"
    | "manualTargetSoc"
    | "strategyMode"
  >,
  action: Pick<BatteryRecord, "manualState" | "strategyMode">,
  targetSocPercent: number | null,
): Pick<
  BatteryRecord,
  | "manualChargeTargetSoc"
  | "manualDischargeTargetSoc"
  | "manualPowerW"
  | "manualState"
  | "manualTargetSoc"
  | "strategyMode"
> {
  if (targetSocPercent === null) {
    return strategy;
  }

  if (action.manualState === "charging") {
    return {
      ...strategy,
      manualChargeTargetSoc: targetSocPercent,
      manualTargetSoc: targetSocPercent,
    };
  }

  if (action.manualState === "discharging") {
    return {
      ...strategy,
      manualDischargeTargetSoc: targetSocPercent,
      manualTargetSoc: targetSocPercent,
    };
  }

  if (
    action.manualState === "idle" ||
    action.strategyMode === "self-consumption"
  ) {
    return {
      ...strategy,
      manualTargetSoc: targetSocPercent,
    };
  }

  return strategy;
}

export async function runApiCommand(args: string[] = []): Promise<number> {
  try {
    const action = args[0];
    const outputFilePath = args[2];

    if (!action) {
      throw new Error("Missing API action.");
    }

    succeed(
      await runApiAction(action, readInput<Record<string, unknown>>(args[1])),
      outputFilePath,
    );
    return 0;
  } catch (error) {
    fail(error, args[2]);
    return 1;
  }
}

if (import.meta.main) {
  const exitCode = await runApiCommand(process.argv.slice(2));
  process.exit(exitCode);
}
