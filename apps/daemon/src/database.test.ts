import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  completeSolarEnergyProviderControlRequest,
  insertDaemonLog,
  markSolarEnergyProviderControlRequestRunning,
  openDaemonDatabase,
  queueSolarEnergyProviderControlRequest,
  readBatteries,
  readBatteryPowerSamples,
  readCurrentDynamicPriceSamples,
  readDaemonLogs,
  readDynamicPriceSamples,
  readLatestSolarEnergyProviderControlRequests,
  readManagedDeviceTelemetry,
  readMeters,
  readP1MeterSamples,
  readPendingSolarEnergyProviderControlRequests,
  readSites,
  readSolarEnergyProviderSamples,
  readSolarEnergyProviders,
  readSolarForecastSamples,
  readWeatherForecast,
  upsertDynamicPriceSnapshot,
  upsertManagedDeviceTelemetry,
  upsertWeatherForecast,
} from "./database";

test("openDaemonDatabase migrates dynamic price tables to generic price tables", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "emsd-daemon-price-migration-"));
  const databasePath = join(tempDir, "emsd.sqlite");
  const oldDb = new Database(databasePath);

  oldDb.exec(`
    CREATE TABLE sites (id TEXT PRIMARY KEY, name TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO sites (id, name, location, created_at, updated_at) VALUES ('home', 'Home', '', '2026-04-07T00:00:00.000Z', '2026-04-07T00:00:00.000Z');
    CREATE TABLE dynamic_price_sources (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, provider TEXT NOT NULL DEFAULT 'tibber', home_id TEXT, export_deduction REAL NOT NULL DEFAULT 0.13, name TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO dynamic_price_sources (id, site_id, provider, home_id, export_deduction, name, updated_at) VALUES ('price-main', 'home', 'tibber', NULL, 0.13, 'Tibber', '2026-04-07T00:00:00.000Z');
    CREATE TABLE dynamic_price_snapshots (site_id TEXT PRIMARY KEY, generated_at TEXT NOT NULL, price_json TEXT NOT NULL);
    INSERT INTO dynamic_price_snapshots (site_id, generated_at, price_json) VALUES ('home', '2026-04-07T01:00:00.000Z', '{"generatedAt":"2026-04-07T01:00:00.000Z"}');
    CREATE TABLE dynamic_price_samples (site_id TEXT NOT NULL, period_start TEXT NOT NULL, generated_at TEXT NOT NULL, currency TEXT NOT NULL, import_price REAL NOT NULL, PRIMARY KEY(site_id, period_start));
    INSERT INTO dynamic_price_samples (site_id, period_start, generated_at, currency, import_price) VALUES ('home', '2026-04-07T00:00:00.000Z', '2026-04-07T01:00:00.000Z', 'EUR', 0.25);
  `);
  oldDb.close();

  const db = openDaemonDatabase(databasePath);
  const sourceCount = db
    .query<{ count: number }, []>("SELECT COUNT(*) as count FROM price_sources")
    .get()?.count;
  const sampleCount = db
    .query<{ count: number }, []>("SELECT COUNT(*) as count FROM price_samples")
    .get()?.count;
  const oldTableCount = db
    .query<{ count: number }, []>(
      "SELECT COUNT(*) as count FROM sqlite_master WHERE type = 'table' AND name IN ('dynamic_price_sources', 'dynamic_price_snapshots', 'dynamic_price_samples')",
    )
    .get()?.count;

  db.close();
  rmSync(tempDir, { recursive: true, force: true });

  expect(sourceCount).toBe(1);
  expect(sampleCount).toBe(1);
  expect(oldTableCount).toBe(0);
});

test("openDaemonDatabase creates the SQLite file and empty managed tables", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "emsd-daemon-test-"));
  const databasePath = join(tempDir, "emsd.sqlite");

  const db = openDaemonDatabase(databasePath);
  const sites = readSites(db);
  const batteries = readBatteries(db);
  const meters = readMeters(db);

  db.close();

  expect(existsSync(databasePath)).toBe(true);
  expect(sites).toHaveLength(0);
  expect(batteries).toHaveLength(0);
  expect(meters).toHaveLength(0);

  rmSync(tempDir, { recursive: true, force: true });
});

test("daemon logs can be inserted and read back", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "emsd-daemon-test-"));
  const databasePath = join(tempDir, "emsd.sqlite");
  const db = openDaemonDatabase(databasePath);

  insertDaemonLog(db, {
    category: "generic",
    level: "info",
    message: "daemon started",
    loggedAt: "2026-05-19T12:00:00.000Z",
  });
  insertDaemonLog(db, {
    category: "generic",
    level: "warn",
    message: "battery offline",
    loggedAt: "2026-05-19T12:01:00.000Z",
  });

  const logs = readDaemonLogs(db);

  db.close();

  expect(logs).toEqual([
    {
      category: "generic",
      id: 1,
      level: "info",
      message: "daemon started",
      loggedAt: "2026-05-19T12:00:00.000Z",
    },
    {
      category: "generic",
      id: 2,
      level: "warn",
      message: "battery offline",
      loggedAt: "2026-05-19T12:01:00.000Z",
    },
  ]);

  rmSync(tempDir, { recursive: true, force: true });
});

test("managed device telemetry can be upserted and read back", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "emsd-daemon-test-"));
  const databasePath = join(tempDir, "emsd.sqlite");
  const db = openDaemonDatabase(databasePath);

  upsertManagedDeviceTelemetry(db, {
    deviceId: "battery-1",
    siteId: "main-house",
    kind: "battery",
    capacityWh: 9600,
    powerW: -950,
    productionControlStatus: null,
    socPercent: 62,
    state: "discharging",
    observedAt: "2026-04-05T16:45:00.000Z",
  });

  const telemetry = readManagedDeviceTelemetry(db);

  db.close();

  expect(telemetry).toEqual([
    {
      deviceId: "battery-1",
      siteId: "main-house",
      kind: "battery",
      capacityWh: 9600,
      powerW: -950,
      productionControlStatus: null,
      socPercent: 62,
      state: null,
      observedAt: "2026-04-05T16:45:00.000Z",
    },
  ]);

  rmSync(tempDir, { recursive: true, force: true });
});

test("battery telemetry preserves last known capacity when a later update omits it", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "emsd-daemon-test-"));
  const databasePath = join(tempDir, "emsd.sqlite");
  const db = openDaemonDatabase(databasePath);

  upsertManagedDeviceTelemetry(db, {
    deviceId: "battery-1",
    siteId: "main-house",
    kind: "battery",
    capacityWh: 9600,
    powerW: -950,
    productionControlStatus: null,
    socPercent: 62,
    state: "discharging",
    observedAt: "2026-04-05T16:45:00.000Z",
  });
  upsertManagedDeviceTelemetry(db, {
    deviceId: "battery-1",
    siteId: "main-house",
    kind: "battery",
    capacityWh: null,
    powerW: -900,
    productionControlStatus: null,
    socPercent: 61,
    state: "discharging",
    observedAt: "2026-04-05T16:50:00.000Z",
  });

  const telemetry = readManagedDeviceTelemetry(db);

  db.close();

  expect(telemetry).toEqual([
    {
      deviceId: "battery-1",
      siteId: "main-house",
      kind: "battery",
      capacityWh: 9600,
      powerW: -900,
      productionControlStatus: null,
      socPercent: 61,
      state: null,
      observedAt: "2026-04-05T16:50:00.000Z",
    },
  ]);

  rmSync(tempDir, { recursive: true, force: true });
});

test("solar energy provider control requests can be queued and completed", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "emsd-daemon-test-"));
  const databasePath = join(tempDir, "emsd.sqlite");
  const db = openDaemonDatabase(databasePath);

  const queued = queueSolarEnergyProviderControlRequest(db, {
    providerId: "solar-1",
    requestedAt: "2026-04-05T16:45:00.000Z",
    requestedEnabled: false,
    siteId: "main-house",
  });

  expect(readPendingSolarEnergyProviderControlRequests(db)).toEqual([queued]);

  markSolarEnergyProviderControlRequestRunning(
    db,
    queued.id,
    "2026-04-05T16:46:00.000Z",
  );

  expect(readPendingSolarEnergyProviderControlRequests(db)).toEqual([]);

  completeSolarEnergyProviderControlRequest(db, {
    message: "done",
    requestId: queued.id,
    status: "completed",
    updatedAt: "2026-04-05T16:47:00.000Z",
  });

  const completed = db
    .query<
      {
        message: string | null;
        status: string;
        updated_at: string;
      },
      [number]
    >(
      "SELECT status, message, updated_at FROM solar_energy_provider_control_requests WHERE id = ?1",
    )
    .get(queued.id);

  db.close();

  expect(completed).toEqual({
    message: "done",
    status: "completed",
    updated_at: "2026-04-05T16:47:00.000Z",
  });

  rmSync(tempDir, { recursive: true, force: true });
});

test("readLatestSolarEnergyProviderControlRequests returns the newest request per provider", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "emsd-daemon-test-"));
  const databasePath = join(tempDir, "emsd.sqlite");
  const db = openDaemonDatabase(databasePath);

  queueSolarEnergyProviderControlRequest(db, {
    providerId: "solar-1",
    requestedAt: "2026-04-05T16:45:00.000Z",
    requestedEnabled: true,
    siteId: "main-house",
  });
  const newestForSolar1 = queueSolarEnergyProviderControlRequest(db, {
    providerId: "solar-1",
    requestedAt: "2026-04-05T16:55:00.000Z",
    requestedEnabled: false,
    siteId: "main-house",
  });
  const onlyForSolar2 = queueSolarEnergyProviderControlRequest(db, {
    providerId: "solar-2",
    requestedAt: "2026-04-05T16:50:00.000Z",
    requestedEnabled: true,
    siteId: "main-house",
  });

  const requests = readLatestSolarEnergyProviderControlRequests(db);

  db.close();

  expect(requests).toEqual([newestForSolar1, onlyForSolar2]);

  rmSync(tempDir, { recursive: true, force: true });
});

test("solar forecast snapshots can be upserted and read back", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "emsd-daemon-test-"));
  const databasePath = join(tempDir, "emsd.sqlite");
  const db = openDaemonDatabase(databasePath);

  db.query(
    "INSERT INTO sites (id, name, location, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
  ).run(
    "main-house",
    "Main House",
    "52.367600, 4.904100",
    "2026-04-07T00:00:00.000Z",
    "2026-04-07T00:00:00.000Z",
  );

  upsertWeatherForecast(db, "main-house", {
    generatedAt: "2026-04-07T11:50:00.000Z",
    hours: 48,
    location: "52.367600, 4.904100",
    metricLabel: "Solar irradiance",
    periodMinutes: 15,
    points: [
      {
        airTempC: 12.4,
        cloudOpacityPercent: 35,
        ghiWm2: 410,
        period: "PT15M",
        periodEnd: "2026-04-07T12:00:00.000Z",
        value: 410,
      },
    ],
    provider: "open-meteo",
    providerLabel: "Open-Meteo",
    sourceId: null,
    sourceName: "Open-Meteo",
    unitLabel: "W/m²",
  });

  const forecast = readWeatherForecast(db, "main-house");

  db.close();

  expect(forecast).toEqual({
    generatedAt: "2026-04-07T11:50:00.000Z",
    hours: 48,
    location: "52.367600, 4.904100",
    metricLabel: "Solar irradiance",
    periodMinutes: 15,
    points: [
      {
        airTempC: 12.4,
        cloudOpacityPercent: 35,
        ghiWm2: 410,
        period: "PT15M",
        periodEnd: "2026-04-07T12:00:00.000Z",
        value: 410,
      },
    ],
    provider: "open-meteo",
    providerLabel: "Open-Meteo",
    sourceId: null,
    sourceName: "Open-Meteo",
    unitLabel: "W/m²",
  });

  rmSync(tempDir, { recursive: true, force: true });
});

test("openDaemonDatabase adds telemetry columns for older schemas", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "emsd-daemon-test-"));
  const databasePath = join(tempDir, "emsd.sqlite");
  const db = openDaemonDatabase(databasePath);

  db.exec("DROP TABLE device_telemetry;");
  db.exec(`
    CREATE TABLE device_telemetry (
      device_id TEXT PRIMARY KEY,
      site_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      power_w REAL,
      soc_percent REAL,
      gas_m3 REAL,
      state TEXT,
      observed_at TEXT NOT NULL
    );
  `);
  db.close();

  const migratedDb = openDaemonDatabase(databasePath);
  const columns = migratedDb
    .query<{ name: string }, []>("PRAGMA table_info(device_telemetry)")
    .all()
    .map((column) => column.name);

  migratedDb.close();

  expect(columns).toContain("capacity_wh");
  expect(columns).toContain("production_control_status");

  rmSync(tempDir, { recursive: true, force: true });
});

test("openDaemonDatabase adds solar provider port support for older schemas", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "emsd-daemon-test-"));
  const databasePath = join(tempDir, "emsd.sqlite");
  const db = openDaemonDatabase(databasePath);

  db.exec("DROP TABLE solar_energy_providers;");
  db.exec(`
    CREATE TABLE solar_energy_providers (
      id TEXT PRIMARY KEY,
      site_id TEXT NOT NULL,
      name TEXT NOT NULL,
      plugin TEXT NOT NULL,
      ip_address TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      connected INTEGER NOT NULL,
      serial_number TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  db.close();

  const migratedDb = openDaemonDatabase(databasePath);
  migratedDb
    .query(
      "INSERT INTO solar_energy_providers (id, site_id, name, plugin, ip_address, port, enabled, connected, serial_number, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
    )
    .run(
      "solar-1",
      "home",
      "Huawei SUN2000",
      "huawei-sun2000-modbus",
      "192.168.1.60",
      6607,
      1,
      1,
      "HV1234567890",
      "2026-04-07T00:00:00.000Z",
    );

  const providers = readSolarEnergyProviders(migratedDb);
  const columns = migratedDb
    .query<{ name: string }, []>("PRAGMA table_info(solar_energy_providers)")
    .all()
    .map((column) => column.name);

  migratedDb.close();

  expect(columns).toContain("port");
  expect(providers).toEqual([
    {
      id: "solar-1",
      siteId: "home",
      name: "Huawei SUN2000",
      plugin: "huawei-sun2000-modbus",
      ipAddress: "192.168.1.60",
      port: 6607,
      enabled: true,
      connected: true,
      serialNumber: "HV1234567890",
      updatedAt: "2026-04-07T00:00:00.000Z",
    },
  ]);

  rmSync(tempDir, { recursive: true, force: true });
});

test("dynamic price samples are stored per 15-minute period and trimmed to 30 days", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "emsd-daemon-test-"));
  const databasePath = join(tempDir, "emsd.sqlite");
  const db = openDaemonDatabase(databasePath);
  const expiredStartAt = createUtcTimestampDaysAgo(31, 11, 30);
  const retainedStartAt = createUtcTimestampDaysAgo(1, 11, 45);
  const generatedAt = createUtcTimestampDaysAgo(1, 11, 50);

  upsertDynamicPriceSnapshot(db, "main-house", {
    currency: "EUR",
    exportDeduction: 0.13,
    generatedAt,
    points: [
      {
        currency: "EUR",
        importPrice: 0.31,
        startsAt: expiredStartAt,
      },
      {
        currency: "EUR",
        importPrice: 0.29,
        startsAt: retainedStartAt,
      },
    ],
    provider: "tibber",
    providerLabel: "Tibber",
    siteId: "main-house",
    sourceId: null,
    sourceName: "Tibber",
  });

  const samples = readDynamicPriceSamples(db, "main-house");

  db.close();

  expect(samples).toEqual([
    {
      siteId: "main-house",
      periodStart: retainedStartAt,
      generatedAt,
      currency: "EUR",
      importPrice: 0.29,
    },
  ]);

  rmSync(tempDir, { recursive: true, force: true });
});

test("live price reads exclude older horizons and reject snapshots after source edits or switches", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "emsd-daemon-test-"));
  const db = openDaemonDatabase(join(tempDir, "emsd.sqlite"));
  const now = new Date().toISOString();
  const next = new Date(Date.now() + 900_000).toISOString();
  try {
    db.query(
      "INSERT INTO sites (id, name, created_at, updated_at) VALUES ('site-1', 'House', ?1, ?1)",
    ).run(now);
    db.query(
      "INSERT INTO price_sources (id, site_id, name, provider, updated_at) VALUES ('source-1', 'site-1', 'Tibber', 'tibber', ?1)",
    ).run(now);
    const snapshot = {
      currency: "EUR",
      exportDeduction: 0.13,
      generatedAt: now,
      points: [{ currency: "EUR", importPrice: 0.25, startsAt: now }],
      provider: "tibber" as const,
      providerLabel: "Tibber",
      siteId: "site-1",
      sourceId: "source-1",
      sourceName: "Tibber",
      sourceUpdatedAt: now,
    };
    upsertDynamicPriceSnapshot(db, "site-1", {
      ...snapshot,
      points: [
        ...snapshot.points,
        { currency: "EUR", importPrice: 0.3, startsAt: next },
      ],
    });
    upsertDynamicPriceSnapshot(db, "site-1", snapshot);
    expect(readDynamicPriceSamples(db, "site-1")).toHaveLength(2);
    expect(readCurrentDynamicPriceSamples(db, "site-1")).toMatchObject([
      { periodStart: now, importPrice: 0.25 },
    ]);

    db.query(
      "UPDATE price_sources SET updated_at = ?1 WHERE id = 'source-1'",
    ).run(next);
    expect(readCurrentDynamicPriceSamples(db, "site-1")).toEqual([]);
    db.query(
      "UPDATE price_sources SET id = 'source-2', updated_at = ?1 WHERE id = 'source-1'",
    ).run(now);
    expect(readCurrentDynamicPriceSamples(db, "site-1")).toEqual([]);
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("solar forecast samples use the beginning of the forecast period", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "emsd-daemon-test-"));
  const databasePath = join(tempDir, "emsd.sqlite");
  const db = openDaemonDatabase(databasePath);
  const siteCreatedAt = createUtcTimestampDaysAgo(1, 0, 0);
  const generatedAt = createUtcTimestampDaysAgo(1, 11, 50);
  const periodStart = createUtcTimestampDaysAgo(1, 11, 45);
  const periodEnd = createUtcTimestampDaysAgo(1, 12, 0);

  db.query(
    "INSERT INTO sites (id, name, location, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
  ).run(
    "main-house",
    "Main House",
    "52.367600, 4.904100",
    siteCreatedAt,
    siteCreatedAt,
  );

  upsertWeatherForecast(db, "main-house", {
    generatedAt,
    hours: 48,
    location: "52.367600, 4.904100",
    metricLabel: "Solar irradiance",
    periodMinutes: 15,
    points: [
      {
        airTempC: 12.4,
        cloudOpacityPercent: 35,
        ghiWm2: 410,
        period: "PT15M",
        periodEnd,
        value: 410,
      },
    ],
    provider: "open-meteo",
    providerLabel: "Open-Meteo",
    sourceId: null,
    sourceName: "Open-Meteo",
    unitLabel: "W/m²",
  });

  const samples = readSolarForecastSamples(db, "main-house");

  db.close();

  expect(samples).toEqual([
    {
      siteId: "main-house",
      periodStart,
      generatedAt,
      value: 410,
      ghiWm2: 410,
      airTempC: 12.4,
      cloudOpacityPercent: 35,
    },
  ]);

  rmSync(tempDir, { recursive: true, force: true });
});

test("sparse meter and battery samples report no interval power, while solar averaging is unchanged", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "emsd-daemon-test-"));
  const databasePath = join(tempDir, "emsd.sqlite");
  const db = openDaemonDatabase(databasePath);
  const meterObservedAt1 = createUtcTimestampDaysAgo(1, 16, 46);
  const meterObservedAt2 = createUtcTimestampDaysAgo(1, 16, 59);
  const batteryObservedAt = createUtcTimestampDaysAgo(1, 16, 47);
  const solarObservedAt1 = createUtcTimestampDaysAgo(1, 16, 52);
  const solarObservedAt2 = createUtcTimestampDaysAgo(1, 16, 58);
  const periodStart = createUtcTimestampDaysAgo(1, 16, 45);

  upsertManagedDeviceTelemetry(db, {
    deviceId: "meter-1",
    siteId: "main-house",
    kind: "meter",
    capacityWh: null,
    powerW: -420,
    productionControlStatus: null,
    socPercent: null,
    state: null,
    observedAt: meterObservedAt1,
  });
  upsertManagedDeviceTelemetry(db, {
    deviceId: "meter-1",
    siteId: "main-house",
    kind: "meter",
    capacityWh: null,
    powerW: -390,
    productionControlStatus: null,
    socPercent: null,
    state: null,
    observedAt: meterObservedAt2,
  });
  upsertManagedDeviceTelemetry(db, {
    deviceId: "battery-1",
    siteId: "main-house",
    kind: "battery",
    capacityWh: 9600,
    powerW: 950,
    productionControlStatus: null,
    socPercent: 62,
    state: "charging",
    observedAt: batteryObservedAt,
  });
  upsertManagedDeviceTelemetry(db, {
    deviceId: "solar-provider-1",
    siteId: "main-house",
    kind: "solar-energy-provider",
    capacityWh: null,
    powerW: 2200,
    productionControlStatus: "enabled",
    socPercent: null,
    state: null,
    observedAt: solarObservedAt1,
  });
  upsertManagedDeviceTelemetry(db, {
    deviceId: "solar-provider-1",
    siteId: "main-house",
    kind: "solar-energy-provider",
    capacityWh: null,
    powerW: 1600,
    productionControlStatus: "enabled",
    socPercent: null,
    state: null,
    observedAt: solarObservedAt2,
  });

  const meterSamples = readP1MeterSamples(db, "main-house");
  const batterySamples = readBatteryPowerSamples(db, "main-house");
  const solarEnergyProviderSamples = readSolarEnergyProviderSamples(
    db,
    "main-house",
  );

  db.close();

  expect(meterSamples).toEqual([
    {
      siteId: "main-house",
      meterId: "meter-1",
      periodStart,
      observedAt: meterObservedAt2,
      powerW: null,
      coveredMs: 0,
      positiveWh: 0,
      negativeWh: 0,
    },
  ]);
  expect(batterySamples).toEqual([
    {
      siteId: "main-house",
      batteryId: "battery-1",
      periodStart,
      observedAt: batteryObservedAt,
      powerW: null,
      coveredMs: 0,
      positiveWh: 0,
      negativeWh: 0,
      socPercent: 62,
    },
  ]);
  expect(solarEnergyProviderSamples).toEqual([
    {
      siteId: "main-house",
      providerId: "solar-provider-1",
      periodStart,
      observedAt: solarObservedAt2,
      powerW: 1900,
    },
  ]);

  rmSync(tempDir, { recursive: true, force: true });
});

test("a brief end-of-quarter spike contributes only its elapsed energy", () => {
  const db = openDaemonDatabase(":memory:");
  try {
    const start = createUtcTimestampDaysAgo(1, 16, 45);
    const startMs = Date.parse(start);
    const at = (seconds: number) =>
      new Date(startMs + seconds * 1000).toISOString();
    const write = (seconds: number, gridW: number, batteryW: number) => {
      const common = {
        siteId: "main-house",
        observedAt: at(seconds),
        state: null,
        productionControlStatus: null,
      };
      upsertManagedDeviceTelemetry(db, {
        ...common,
        deviceId: "meter-1",
        kind: "meter",
        powerW: gridW,
        capacityWh: null,
        socPercent: null,
      });
      upsertManagedDeviceTelemetry(db, {
        ...common,
        deviceId: "battery-1",
        kind: "battery",
        powerW: batteryW,
        capacityWh: 9600,
        socPercent: 62,
      });
    };
    for (let seconds = 0; seconds < 895; seconds += 5)
      write(seconds, 400, -600);
    write(895, 4000, 3000);
    write(895, 9999, 9999);
    write(890, 9999, 9999);
    expect(
      readManagedDeviceTelemetry(db).find((row) => row.kind === "meter")
        ?.powerW,
    ).toBe(4000);
    write(905, 400, -600);

    const meters = readP1MeterSamples(db, "main-house");
    const batteries = readBatteryPowerSamples(db, "main-house");
    expect(meters).toMatchObject([
      { periodStart: start, coveredMs: 900_000, powerW: 420, positiveWh: 105 },
      { periodStart: at(900), coveredMs: 5000, powerW: null },
    ]);
    expect(batteries[0]).toMatchObject({
      periodStart: start,
      observedAt: at(895),
      coveredMs: 900_000,
      powerW: -580,
      socPercent: 62,
    });
    expect(batteries[0]?.positiveWh).toBeCloseTo((3000 * 5) / 3600);
    expect(batteries[0]?.negativeWh).toBeCloseTo((600 * 895) / 3600);
    expect(batteries[1]).toMatchObject({ coveredMs: 5000, powerW: null });
    expect(
      readManagedDeviceTelemetry(db).find((row) => row.kind === "meter")
        ?.powerW,
    ).toBe(400);
  } finally {
    db.close();
  }
});

test("pre-aggregation history keeps its original power and has unknown coverage", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "emsd-interval-migration-"));
  const path = join(tempDir, "emsd.sqlite");
  const periodStart = createUtcTimestampDaysAgo(1, 16, 45);
  const old = new Database(path);
  try {
    old.exec(`CREATE TABLE p1_meter_samples (
      site_id TEXT, meter_id TEXT, period_start TEXT, observed_at TEXT, power_w REAL,
      PRIMARY KEY (site_id, meter_id, period_start)
    )`);
    old
      .query(
        "INSERT INTO p1_meter_samples VALUES ('main-house', 'meter', ?1, ?1, 500)",
      )
      .run(periodStart);
  } finally {
    old.close();
  }

  const legacyView = new Database(path, { readonly: true });
  const expected = readP1MeterSamples(legacyView, "main-house");
  legacyView.close();
  const upgraded = openDaemonDatabase(path);
  try {
    expect(expected).toMatchObject([{ periodStart, powerW: 500 }]);
    expect(readP1MeterSamples(upgraded, "main-house")).toEqual(expected);
    expect(expected[0]?.coveredMs).toBeUndefined();
  } finally {
    upgraded.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

function createUtcTimestampDaysAgo(
  daysAgo: number,
  hours: number,
  minutes: number,
): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - daysAgo);
  date.setUTCHours(hours, minutes, 0, 0);
  return date.toISOString();
}
