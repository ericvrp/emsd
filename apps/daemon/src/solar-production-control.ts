import type { Database } from "bun:sqlite";
import {
  BatteryStrategyTriggerKind,
  type ManagedDeviceTelemetryRecord,
} from "@emsd/core";
import { setSolarEnergyProviderProductionEnabled } from "../../ems/src/plugins/solar-energy-provider";
import {
  readBatteries,
  readCurrentDynamicPriceSamples,
  readDynamicPriceSources,
  readLatestSolarEnergyProviderControlRequests,
  readManagedDeviceTelemetry,
  readMeters,
  readSolarEnergyProviders,
} from "./database";
import { getSolarProductionControlDecision } from "./strategy-scheduler";

const CURTAILMENT_RETRY_MS = 30_000;
const MAX_TELEMETRY_AGE_MS = 15_000;
const MIN_REMAINING_EXPORT_W = 100;

function hasFreshPower(
  reading: ManagedDeviceTelemetryRecord | undefined,
  now: Date,
): reading is ManagedDeviceTelemetryRecord & { powerW: number } {
  if (
    !reading ||
    typeof reading.powerW !== "number" ||
    !Number.isFinite(reading.powerW) ||
    reading.state === "offline"
  )
    return false;
  const ageMs = now.getTime() - Date.parse(reading.observedAt);
  return ageMs >= 0 && ageMs <= MAX_TELEMETRY_AGE_MS;
}

interface Curtailment {
  site_id: string;
  provider_id: string;
  expires_at: string;
  status: "applying" | "curtailed" | "restoring" | "cooldown";
  retry_at: string | null;
}

function providerKey(siteId: string, providerId: string): string {
  return JSON.stringify([siteId, providerId]);
}

export function clearSolarCurtailment(
  db: Database,
  siteId: string,
  providerId: string,
): void {
  db.query(
    "DELETE FROM solar_curtailments WHERE site_id = ?1 AND provider_id = ?2",
  ).run(siteId, providerId);
}

function saveCurtailment(db: Database, curtailment: Curtailment): void {
  db.query(`
    INSERT INTO solar_curtailments (site_id, provider_id, expires_at, status, retry_at)
    VALUES (?1, ?2, ?3, ?4, ?5)
    ON CONFLICT(site_id, provider_id) DO UPDATE SET
      expires_at = excluded.expires_at, status = excluded.status, retry_at = excluded.retry_at
  `).run(
    curtailment.site_id,
    curtailment.provider_id,
    curtailment.expires_at,
    curtailment.status,
    curtailment.retry_at,
  );
}

export async function reconcileSolarProductionControl(
  db: Database,
  {
    clock = () => new Date(),
    setProduction = setSolarEnergyProviderProductionEnabled,
    logError,
  }: {
    clock?: () => Date;
    setProduction?: typeof setSolarEnergyProviderProductionEnabled;
    logError: (message: string) => void;
  },
): Promise<void> {
  const batteries = readBatteries(db);
  const activeRules = new Map(
    batteries.flatMap((battery) => {
      if (!battery.enabled || battery.manualModeActive) return [];
      const rule = battery.strategyPlan.find(
        (item) =>
          item.enabled &&
          item.triggerKind ===
            BatteryStrategyTriggerKind.SolarProductionControl,
      );
      return rule ? [[battery.siteId, rule] as const] : [];
    }),
  );
  const curtailments = db
    .query<Curtailment, []>("SELECT * FROM solar_curtailments")
    .all();
  if (activeRules.size === 0 && curtailments.length === 0) return;

  const sources = readDynamicPriceSources(db);
  const providers = readSolarEnergyProviders(db);
  const meters = readMeters(db);
  const telemetry = readManagedDeviceTelemetry(db);
  // One cutoff per site: never spend the same metered export on two providers.
  const occupiedSites = new Set(
    curtailments
      .filter((entry) => entry.status !== "cooldown")
      .map((entry) => entry.site_id),
  );
  const leases = new Map(
    curtailments.map((entry) => [
      providerKey(entry.site_id, entry.provider_id),
      entry,
    ]),
  );
  const lastManualRequest = new Map(
    readLatestSolarEnergyProviderControlRequests(db).map((entry) => [
      providerKey(entry.siteId, entry.providerId),
      entry,
    ]),
  );

  for (const provider of providers) {
    const { siteId, id } = provider;
    const key = providerKey(siteId, id);
    const lease = leases.get(key);
    leases.delete(key);
    const manualRequest = lastManualRequest.get(key);
    if (manualRequest?.status === "pending") continue;

    const now = clock();
    const rule = activeRules.get(siteId);
    const decision =
      rule && provider.enabled
        ? getSolarProductionControlDecision({
            item: rule,
            now,
            dynamicPriceSamples: readCurrentDynamicPriceSamples(db, siteId),
            normalizedImportExportSpread:
              sources.find((source) => source.siteId === siteId)
                ?.exportDeduction ?? null,
          })
        : null;

    const status = telemetry.find(
      (entry) =>
        entry.deviceId === id &&
        entry.siteId === siteId &&
        entry.kind === "solar-energy-provider",
    );
    const safeSurplus =
      decision &&
      !decision.desiredEnabled &&
      hasFreshPower(status, now) &&
      status.powerW >= 0 &&
      hasSiteSurplus(siteId, now, status.powerW);

    // An applying lease can be left by a daemon restart or a partial write.
    // Always recover it before entrusting another curtailment to the provider.
    if (lease && lease.status !== "cooldown") {
      if (
        lease.status === "curtailed" &&
        Date.parse(lease.expires_at) > now.getTime() &&
        safeSurplus
      ) {
        continue;
      }
      if (lease.retry_at && Date.parse(lease.retry_at) > now.getTime())
        continue;
      await restoreProduction(provider, lease);
      continue;
    }

    if (lease?.retry_at && Date.parse(lease.retry_at) > now.getTime()) continue;
    if (lease) clearSolarCurtailment(db, siteId, id);
    if (!decision || !safeSurplus || occupiedSites.has(siteId)) continue;
    if (
      manualRequest?.status === "completed" &&
      Date.parse(manualRequest.updatedAt) >= decision.triggerAt.getTime()
    )
      continue;
    if (
      status.productionControlStatus !== "enabled" ||
      status.powerW <= 0 ||
      (manualRequest?.status === "completed" &&
        !manualRequest.requestedEnabled &&
        Date.parse(status.observedAt) <= Date.parse(manualRequest.updatedAt))
    )
      continue;

    const pending: Curtailment = {
      site_id: siteId,
      provider_id: id,
      expires_at: decision.expiresAt.toISOString(),
      status: "applying",
      retry_at: null,
    };
    const claimed = db
      .transaction(() => {
        const current = db
          .query(
            "SELECT 1 FROM solar_energy_providers WHERE site_id = ?1 AND id = ?2 AND enabled = 1",
          )
          .get(siteId, id);
        if (!current) return false;
        saveCurtailment(db, pending);
        return true;
      })
      .immediate();
    if (!claimed) continue;
    occupiedSites.add(siteId);
    try {
      const result = await setProduction(provider, false);
      if (result?.productionControlStatus !== "disabled") {
        throw new Error("Provider did not confirm production was disabled.");
      }
      saveCurtailment(db, { ...pending, status: "curtailed" });
    } catch (error) {
      logError(`solar curtailment failed for ${id}: ${String(error)}`);
      await restoreProduction(provider, pending);
    }
  }

  for (const removed of leases.values()) {
    if (removed.status === "cooldown") {
      clearSolarCurtailment(db, removed.site_id, removed.provider_id);
    }
  }

  function hasSiteSurplus(
    siteId: string,
    now: Date,
    providerPowerW: number,
  ): boolean {
    const siteMeters = meters.filter(
      (meter) => meter.siteId === siteId && meter.enabled,
    );
    if (siteMeters.length !== 1) return false;
    const grid = telemetry.find(
      (entry) =>
        entry.siteId === siteId &&
        entry.kind === "meter" &&
        entry.deviceId === siteMeters[0]?.id,
    );
    if (
      !hasFreshPower(grid, now) ||
      -grid.powerW - providerPowerW < MIN_REMAINING_EXPORT_W
    ) {
      return false;
    }

    // Forecasts don't justify spilling solar while a battery has room now.
    // Battery output must not be mistaken for exportable PV.
    return batteries
      .filter((battery) => battery.siteId === siteId)
      .every((battery) => {
        const reading = telemetry.find(
          (entry) =>
            entry.siteId === siteId &&
            entry.kind === "battery" &&
            entry.deviceId === battery.id,
        );
        return (
          !battery.manualModeActive &&
          hasFreshPower(reading, now) &&
          reading.socPercent === 100 &&
          reading.powerW === 0
        );
      });
  }

  async function restoreProduction(
    provider: (typeof providers)[number],
    lease: Curtailment,
  ): Promise<void> {
    saveCurtailment(db, { ...lease, status: "restoring", retry_at: null });
    let restored = false;
    try {
      const result = await setProduction(provider, true);
      restored = result?.productionControlStatus === "enabled";
      if (!restored)
        throw new Error("Provider did not confirm production was enabled.");
    } catch (error) {
      logError(
        `solar production recovery failed for ${provider.id}: ${String(error)}`,
      );
    }
    saveCurtailment(db, {
      ...lease,
      status: restored ? "cooldown" : "restoring",
      retry_at: new Date(
        clock().getTime() + CURTAILMENT_RETRY_MS,
      ).toISOString(),
    });
  }
}
