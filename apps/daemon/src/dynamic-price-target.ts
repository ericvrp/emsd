import {
  type BatteryPowerSampleRecord,
  type BatteryRecord,
  type BatteryStrategyPlanItem,
  BatteryStrategyTriggerKind,
  DEFAULT_SOLAR_PREDICTION_SMOOTHING_MODE,
  DYNAMIC_PRICE_TARGET_BUFFER_PERCENT_PER_HOUR,
  DYNAMIC_PRICE_TARGET_MIN_SOLAR_SURPLUS_W,
  DYNAMIC_PRICE_TARGET_PERIOD_MINUTES,
  type DynamicPriceSampleRecord,
  type ExpectedSiteLoadProfile as LoadProfile,
  type NormalizedBatteryInfo,
  type P1MeterSampleRecord,
  PRICE_SELECTION_WINDOW_MS,
  type SolarEnergyProviderSampleRecord,
  type SolarForecastSampleRecord,
  applySolarSeriesSmoothing,
  buildExpectedSiteLoadProfile,
  buildHouseLoadHistorySeries,
  buildPredictedSolarGenerationSeries,
  calculateDynamicReserveFloorPercent,
  findFirstSolarSurplusWindow,
  findPriceSelections,
  findSolarSurplusBounds,
  isDelayedChargingAutoDischargeItem,
  resolveExpectedSiteLoadW,
  selectEconomicBatteryTarget,
} from "@emsd/core";
import {
  formatDaemonLogTimestamp,
  getDelayedChargeHighSocSkipReason,
  getNextPriceMarkerTriggerAt,
  getNextStrategyTriggerAt,
} from "./strategy-scheduler";

const MIN_SOLAR_SURPLUS_W = DYNAMIC_PRICE_TARGET_MIN_SOLAR_SURPLUS_W;
const DEFAULT_PERIOD_MINUTES = DYNAMIC_PRICE_TARGET_PERIOD_MINUTES;
const DELAYED_CHARGING_TRIGGER_BASE_FACTOR = 0.5;
const DELAYED_CHARGING_TRIGGER_MARGIN_FACTOR = 1.2;
const IMPORT_SHORTAGE_BUFFER_PERCENT_PER_HOUR = 0.2;
const IMPORT_SHORTAGE_TRIGGER_BASE_FACTOR = 1;
const IMPORT_SHORTAGE_TRIGGER_MARGIN_FACTOR = 1.2;

export interface DynamicPriceTargetEstimate {
  availability: "full" | "partial" | "unavailable";
  breakEvenTrace: Array<{
    expectedHouseLoadW: number | null;
    meetsBreakEven: boolean;
    predictedSolarW: number | null;
    recoveryThresholdW: number | null;
    time: string;
  }>;
  energyBuckets: Array<EnergyBucket>;
  estimatedRemainingEnergyWh: number;
  estimatedReservePercentAtTargetTime: number;
  estimatedTargetPercent: number;
  delayedChargingDetails: {
    activationMode: "charging" | "self-consumption";
    currentSocBasisPercent: number;
    effectiveFillPowerW: number;
    energyToFullWh: number;
    expectedHouseLoadAtMarkerW: number;
    expectedNetSolarFillPowerW: number;
    lowestPrice: number;
    lowPriceMarkerTime: string;
    predictedSolarAtMarkerW: number | null;
    targetChargePercent: number;
    timeToFullMinutes: number;
    triggerLeadTimeMinutes: number;
    triggerMarginFactor: number;
  } | null;
  expectedHouseLoadWh: number;
  historyStats: {
    historicalPeriodsUsed: number;
    sameWeekdayPeriodsUsed: number;
    slotCount: number;
  };
  resolvedManualState: BatteryStrategyPlanItem["manualState"];
  skipReason: string | null;
  retryOnMissingInputs?: boolean;
  startTime: string | null;
  startTimeBasisSocPercent: number | null;
  effectiveDischargePowerW: number | null;
  requiredDischargeMinutes: number | null;
  /** Warning message if the estimate encountered unexpected conditions (e.g., invalid target time). */
  warning: string | null;
  predictedSolarGenerationWh: number;
  reasoning: string;
  targetTime: string | null;
  targetTimeSignal: {
    expectedHouseLoadW: number | null;
    predictedSolarW: number | null;
    recoveryThresholdW: number | null;
  } | null;
  windowKind: "general" | "morning-export-surplus" | "evening-export-surplus";
  importShortageDetails?: ImportShortageDynamicTargetDetails | null;
}

interface SolarRecoverySignal {
  expectedHouseLoadW: number | null;
  predictedSolarW: number;
  recoveryThresholdW: number;
  time: Date;
}

interface DelayedChargingEstimate {
  activationMode: "charging" | "self-consumption";
  currentSocBasisPercent: number;
  effectiveFillPowerW: number;
  energyToFullWh: number;
  expectedHouseLoadAtMarkerW: number;
  expectedNetSolarFillPowerW: number;
  lowestPrice: number;
  lowPriceMarkerTime: Date;
  predictedSolarAtMarkerW: number | null;
  resolvedManualState: BatteryStrategyPlanItem["manualState"];
  targetPercent: number;
  timeToFullMinutes: number;
  triggerLeadTimeMinutes: number;
  triggerTime: Date;
}

interface IntervalEnergyEstimate {
  energyBuckets: EnergyBucket[];
  estimatedRemainingEnergyWh: number;
  expectedHouseLoadWh: number;
  predictedSolarGenerationWh: number;
}

interface BreakEvenTraceRow {
  expectedHouseLoadW: number | null;
  meetsBreakEven: boolean;
  predictedSolarW: number | null;
  recoveryThresholdW: number | null;
  time: string;
}

interface DelayedChargingMarkerSignal {
  expectedHouseLoadW: number;
  predictedSolarW: number | null;
  recoveryThresholdW: number;
}

export interface DelayedChargingLowPriceMarkerEligibility {
  eligible: boolean;
  expectedHouseLoadW: number;
  expectedNetSolarFillPowerW: number;
  lowPriceMarkerTime: Date | null;
  predictedSolarW: number | null;
}

export interface CurrentExpectedSolarSurplus {
  eligible: boolean;
  expectedHouseLoadW: number | null;
  minimumSolarSurplusW: number;
  periodStart: string | null;
  predictedSolarW: number | null;
  skipReason: string | null;
  surplusW: number | null;
}

export interface ImportShortageEstimate {
  availability: "full" | "partial" | "unavailable";
  chargeStartTime: string | null;
  currentSocPercent: number | null;
  expectedFullAt: string | null;
  expectedHouseLoadDuringSurplusWh: number;
  expectedHouseLoadUntilChargeStartWh: number;
  expectedSolarGenerationWh: number;
  expectedSurplusEnergyWh: number;
  historyStats: {
    historicalPeriodsUsed: number;
    sameWeekdayPeriodsUsed: number;
    slotCount: number;
  };
  projectedChargeStartSocPercent: number | null;
  projectedEndSocPercent: number | null;
  reasoning: string;
  shortageToFullPercent: number | null;
  surplusEndTime: string | null;
  triggerAt: string;
  warning: string | null;
}

export interface ImportShortageDynamicTargetDetails {
  bufferPercent: number;
  baseTargetSocPercent: number;
  currentSocPercent: number;
  effectiveChargePowerW: number;
  energyToImportWh: number;
  expectedHouseLoadBeforeSurplusWh: number;
  expectedHouseLoadDuringSurplusWh: number;
  expectedHouseLoadUntilSurplusEndWh: number;
  expectedNetDemandBeforeSurplusPercent: number;
  expectedNetDemandBeforeSurplusWh: number;
  expectedNetSolarRecoveryPercent: number;
  expectedNetSolarRecoveryWh: number;
  expectedNetSolarSurplusWh: number;
  expectedNetSolarSurplusPercent: number;
  expectedSolarGenerationBeforeSurplusWh: number;
  expectedSolarGenerationDuringSurplusWh: number;
  expectedSolarGenerationUntilSurplusEndWh: number;
  lowPriceMarkerTime: string;
  projectedEndSocWithoutImportPercent: number;
  projectedSurplusStartSocPercent: number;
  requiredChargeMinutes: number;
  shortageToFullPercent: number;
  solarSurplusStartTime: string | null;
  solarSurplusEndTime: string;
  targetSocPercent: number;
  triggerLeadTimeMinutes: number;
  triggerMarginFactor: number;
}

export interface EnergyBucket {
  time: string;
  durationMinutes: number;
  expectedHouseLoadWh: number;
  predictedSolarWh: number;
  netBatteryEnergyNeededWh: number;
  cumulativeExpectedHouseLoadWh: number;
  cumulativePredictedSolarWh: number;
  cumulativeNetBatteryEnergyNeededWh: number;
}

export function estimateDynamicPriceTarget(input: {
  battery: BatteryRecord;
  batteryPowerSamples: BatteryPowerSampleRecord[];
  dynamicPriceSamples: DynamicPriceSampleRecord[];
  items: BatteryStrategyPlanItem[];
  item: BatteryStrategyPlanItem;
  now: Date;
  p1MeterSamples: P1MeterSampleRecord[];
  sample: NormalizedBatteryInfo;
  minimumSolarSurplusWOverride?: number;
  backupReserveMarginOverride?: number;
  solarEnergyProviderSamples: SolarEnergyProviderSampleRecord[];
  solarForecastSamples: SolarForecastSampleRecord[];
  targetBufferPercentPerHourOverride?: number;
  normalizedImportExportSpread?: number | null;
}): DynamicPriceTargetEstimate {
  const fallbackTargetPercent = getFallbackTargetPercent(input);
  const fallbackTargetTime = getFallbackTargetTime(input);

  if (input.item.targetMethod !== "auto") {
    return {
      availability: "unavailable",
      breakEvenTrace: [],
      energyBuckets: [],
      estimatedRemainingEnergyWh: 0,
      estimatedReservePercentAtTargetTime: fallbackTargetPercent,
      estimatedTargetPercent: fallbackTargetPercent,
      delayedChargingDetails: null,
      expectedHouseLoadWh: 0,
      historyStats: {
        historicalPeriodsUsed: 0,
        sameWeekdayPeriodsUsed: 0,
        slotCount: 0,
      },
      startTime: input.now.toISOString(),
      startTimeBasisSocPercent: input.sample.socPercent,
      effectiveDischargePowerW: null,
      requiredDischargeMinutes: null,
      resolvedManualState: input.item.manualState,
      skipReason: null,
      predictedSolarGenerationWh: 0,
      reasoning: "a fixed target method is configured",
      targetTime: fallbackTargetTime,
      targetTimeSignal: null,
      warning: null,
      windowKind: "general",
    };
  }

  const predictedSeries = buildPredictedSolarSeries(
    input.solarForecastSamples,
    input.solarEnergyProviderSamples,
  );
  const historySeries = buildHouseLoadHistorySeries({
    batteryPowerSamples: input.batteryPowerSamples,
    p1MeterSamples: input.p1MeterSamples,
    solarEnergyProviderSamples: input.solarEnergyProviderSamples,
  });
  const loadProfile = buildExpectedSiteLoadProfile(historySeries, input.now);
  const isDelayedChargingAutoDischarge = isDelayedChargingAutoDischargeItem(
    input.item,
  );
  const windowKind = getWindowKind(input.item, input.now);
  const solarRecoverySignal = findSolarRecoveryTime({
    earliestRecoveryAt:
      windowKind === "evening-export-surplus"
        ? startOfNextDay(input.now)
        : input.now,
    minimumSolarSurplusW:
      input.minimumSolarSurplusWOverride ?? MIN_SOLAR_SURPLUS_W,
    now: input.now,
    predictedSeries,
    loadProfile,
  });
  const lowPriceMarkerTime = isDelayedChargingAutoDischarge
    ? getNextPriceMarkerTriggerAt({
        triggerKind: BatteryStrategyTriggerKind.DelayedCharging,
        now: input.now,
        dynamicPriceSamples: input.dynamicPriceSamples,
      })
    : null;
  const targetTimeBeforeCapacityCheck = resolveTargetTime({
    dynamicPriceSamples: input.dynamicPriceSamples,
    item: input.item,
    items: input.items,
    lowPriceMarkerTime,
    now: input.now,
    solarRecoveryTime: solarRecoverySignal?.time ?? null,
    windowKind,
  });
  const targetTimeSignalBeforeCapacityCheck = buildTargetTimeSignal({
    minimumSolarSurplusW:
      input.minimumSolarSurplusWOverride ?? MIN_SOLAR_SURPLUS_W,
    loadProfile,
    predictedSeries,
    targetTime: targetTimeBeforeCapacityCheck,
  });
  if (input.sample.capacityWh === null) {
    return {
      availability: "unavailable",
      breakEvenTrace: [],
      energyBuckets: [],
      estimatedRemainingEnergyWh: 0,
      estimatedReservePercentAtTargetTime: fallbackTargetPercent,
      estimatedTargetPercent: fallbackTargetPercent,
      delayedChargingDetails: null,
      expectedHouseLoadWh: 0,
      historyStats: {
        historicalPeriodsUsed: loadProfile.historicalPeriodsUsed,
        sameWeekdayPeriodsUsed: loadProfile.sameWeekdayPeriodsUsed,
        slotCount: loadProfile.expectedLoadBySlot.size,
      },
      startTime: input.now.toISOString(),
      startTimeBasisSocPercent: input.sample.socPercent,
      effectiveDischargePowerW: null,
      requiredDischargeMinutes: null,
      resolvedManualState: resolveDynamicEstimateManualState({
        item: input.item,
      }),
      skipReason: isDelayedChargingAutoDischarge
        ? `skipped: battery capacity unavailable for delayed charging item ${input.item.id}`
        : null,
      predictedSolarGenerationWh: 0,
      reasoning: "battery capacity is unavailable",
      targetTime:
        targetTimeBeforeCapacityCheck?.toISOString() ?? fallbackTargetTime,
      targetTimeSignal: isDelayedChargingAutoDischarge
        ? targetTimeSignalBeforeCapacityCheck
        : serializeSolarRecoverySignal(solarRecoverySignal),
      warning: null,
      windowKind,
    };
  }

  const delayedChargingSocBasis = isDelayedChargingAutoDischarge
    ? resolveDelayedChargingSocBasis({
        battery: input.battery,
        batteryPowerSamples: input.batteryPowerSamples,
        now: input.now,
        sampleSocPercent: input.sample.socPercent,
      })
    : null;
  if (isDelayedChargingAutoDischarge) {
    return estimateDelayedChargingAuto({
      battery: input.battery,
      capacityWh: input.sample.capacityWh,
      currentSocBasisPercent: delayedChargingSocBasis?.socPercent ?? null,
      dynamicPriceSamples: input.dynamicPriceSamples,
      item: input.item,
      loadProfile,
      lowPriceMarkerTime,
      minimumSolarSurplusW:
        input.minimumSolarSurplusWOverride ?? MIN_SOLAR_SURPLUS_W,
      predictedSeries,
    });
  }

  const reserveFloorResult = shouldUseDynamicReserveFloor(input.item)
    ? calculateDynamicReserveFloorPercent({
        backupReserveMarginPercent: input.backupReserveMarginOverride,
        batteryId: input.battery.id,
        itemId: input.item.id,
        minimumDischargePercent: input.battery.minimumDischargePercent,
        now: input.now,
        reserveUntil: targetTimeBeforeCapacityCheck ?? input.now,
        targetBufferPercentPerHour:
          input.targetBufferPercentPerHourOverride ??
          DYNAMIC_PRICE_TARGET_BUFFER_PERCENT_PER_HOUR,
      })
    : {
        reserveFloorPercent: input.battery.minimumDischargePercent,
        warning: null,
      };
  const targetTime = targetTimeBeforeCapacityCheck;

  if (targetTime === null) {
    return {
      availability: "unavailable",
      breakEvenTrace: [],
      energyBuckets: [],
      estimatedRemainingEnergyWh: 0,
      estimatedReservePercentAtTargetTime: fallbackTargetPercent,
      estimatedTargetPercent: fallbackTargetPercent,
      delayedChargingDetails: null,
      expectedHouseLoadWh: 0,
      historyStats: {
        historicalPeriodsUsed: loadProfile.historicalPeriodsUsed,
        sameWeekdayPeriodsUsed: loadProfile.sameWeekdayPeriodsUsed,
        slotCount: loadProfile.expectedLoadBySlot.size,
      },
      startTime: input.now.toISOString(),
      startTimeBasisSocPercent: input.sample.socPercent,
      effectiveDischargePowerW: null,
      requiredDischargeMinutes: null,
      resolvedManualState: resolveDynamicEstimateManualState({
        item: input.item,
      }),
      skipReason: null,
      predictedSolarGenerationWh: 0,
      reasoning: "no target horizon could be determined",
      targetTime: fallbackTargetTime,
      targetTimeSignal: serializeSolarRecoverySignal(solarRecoverySignal),
      warning: null,
      windowKind,
    };
  }

  const targetTimeSignal = buildTargetTimeSignal({
    minimumSolarSurplusW:
      input.minimumSolarSurplusWOverride ?? MIN_SOLAR_SURPLUS_W,
    loadProfile,
    predictedSeries,
    targetTime,
  });
  const intervalEnergyEstimate = buildIntervalEnergyEstimate({
    integrationEnd: targetTime,
    integrationStart: input.now,
    loadProfile,
    mode: "load-minus-solar",
    periodHours: resolvePeriodHours(input.solarForecastSamples),
    predictedSeries,
  });
  const energyBuckets = intervalEnergyEstimate?.energyBuckets ?? [];
  const expectedHouseLoadWh = intervalEnergyEstimate?.expectedHouseLoadWh ?? 0;
  const predictedSolarGenerationWh =
    intervalEnergyEstimate?.predictedSolarGenerationWh ?? 0;
  const estimatedRemainingEnergyWh =
    intervalEnergyEstimate?.estimatedRemainingEnergyWh ?? 0;
  const estimatedReservePercentAtTargetTime =
    reserveFloorResult.reserveFloorPercent;
  const estimatedTargetPercent = clampPercent(
    estimatedReservePercentAtTargetTime +
      Math.ceil(
        (estimatedRemainingEnergyWh / Math.max(1, input.sample.capacityWh)) *
          100,
      ),
    input.battery.minimumDischargePercent,
  );
  const availability =
    energyBuckets.length === 0 || loadProfile.expectedLoadBySlot.size === 0
      ? "partial"
      : "full";
  const skipReason = null;
  const breakEvenTrace = buildBreakEvenTrace({
    minimumSolarSurplusW:
      input.minimumSolarSurplusWOverride ?? MIN_SOLAR_SURPLUS_W,
    now: input.now,
    predictedSeries,
    loadProfile,
    targetTime,
  });
  const exportSurplusSkipReason = resolveExportSurplusSkipReason({
    dynamicPriceSamples: input.dynamicPriceSamples,
    item: input.item,
    normalizedImportExportSpread: input.normalizedImportExportSpread,
    now: input.now,
  });

  return {
    availability,
    breakEvenTrace,
    energyBuckets,
    estimatedRemainingEnergyWh,
    estimatedReservePercentAtTargetTime,
    estimatedTargetPercent,
    delayedChargingDetails: null,
    expectedHouseLoadWh,
    startTime: input.now.toISOString(),
    startTimeBasisSocPercent: input.sample.socPercent,
    effectiveDischargePowerW: null,
    requiredDischargeMinutes: null,
    predictedSolarGenerationWh,
    reasoning: buildReasoning({
      availability,
      expectedLoadBySlot: loadProfile.expectedLoadBySlot,
      predictedSolarGenerationWh,
      solarRecoveryTime: solarRecoverySignal?.time ?? null,
    }),
    targetTime: targetTime.toISOString(),
    targetTimeSignal,
    historyStats: {
      historicalPeriodsUsed: loadProfile.historicalPeriodsUsed,
      sameWeekdayPeriodsUsed: loadProfile.sameWeekdayPeriodsUsed,
      slotCount: loadProfile.expectedLoadBySlot.size,
    },
    resolvedManualState: resolveDynamicEstimateManualState({
      item: input.item,
      estimatedTargetPercent,
      sampleSocPercent: input.sample.socPercent,
    }),
    skipReason: exportSurplusSkipReason ?? skipReason,
    warning: reserveFloorResult.warning,
    windowKind,
  };
}

function resolveExportSurplusSkipReason(input: {
  dynamicPriceSamples: DynamicPriceSampleRecord[];
  item: BatteryStrategyPlanItem;
  normalizedImportExportSpread?: number | null | undefined;
  now: Date;
}): string | null {
  if (
    input.item.triggerKind !== BatteryStrategyTriggerKind.ExportSurplus ||
    input.normalizedImportExportSpread === null ||
    input.normalizedImportExportSpread === undefined
  ) {
    return null;
  }

  const markerPair = resolveExportSurplusHighPriceMarkerPair({
    dynamicPriceSamples: input.dynamicPriceSamples,
    now: input.now,
  });

  if (markerPair === null) {
    return null;
  }

  if (
    markerPair.currentMarkerAt.getHours() < 12 ||
    markerPair.nextMarkerAt.getHours() >= 12
  ) {
    return null;
  }

  const currentExportPrice = resolveExportPriceAtTime({
    dynamicPriceSamples: input.dynamicPriceSamples,
    markerAt: markerPair.currentMarkerAt,
    normalizedImportExportSpread: input.normalizedImportExportSpread,
  });
  const nextExportPrice = resolveExportPriceAtTime({
    dynamicPriceSamples: input.dynamicPriceSamples,
    markerAt: markerPair.nextMarkerAt,
    normalizedImportExportSpread: input.normalizedImportExportSpread,
  });

  if (
    currentExportPrice === null ||
    nextExportPrice === null ||
    nextExportPrice <= currentExportPrice
  ) {
    return null;
  }

  return `skipped: next morning high-price marker ${formatDaemonLogTimestamp(markerPair.nextMarkerAt)} has higher export price ${formatPricePerKwh(nextExportPrice)} than afternoon high-price marker ${formatDaemonLogTimestamp(markerPair.currentMarkerAt)} at ${formatPricePerKwh(currentExportPrice)}`;
}

function resolveExportSurplusHighPriceMarkerPair(input: {
  dynamicPriceSamples: DynamicPriceSampleRecord[];
  now: Date;
}): { currentMarkerAt: Date; nextMarkerAt: Date } | null {
  const highMarkers = findPriceSelections(
    input.dynamicPriceSamples.map((sample) => ({
      periodStart: sample.periodStart,
      value: sample.importPrice,
    })),
    PRICE_SELECTION_WINDOW_MS,
  )
    .highest.map((point) => new Date(point.periodStart))
    .filter((markerAt) => !Number.isNaN(markerAt.getTime()))
    .sort((left, right) => left.getTime() - right.getTime());
  const nowMs = input.now.getTime();
  let currentIndex = highMarkers.findIndex(
    (markerAt) => markerAt.getTime() === nowMs,
  );

  if (currentIndex === -1) {
    for (let index = highMarkers.length - 1; index >= 0; index -= 1) {
      const markerAt = highMarkers[index];

      if (markerAt && markerAt.getTime() <= nowMs) {
        currentIndex = index;
        break;
      }
    }
  }

  if (currentIndex === -1) {
    currentIndex = highMarkers.findIndex(
      (markerAt) => markerAt.getTime() > nowMs,
    );
  }

  const currentMarkerAt = highMarkers[currentIndex];
  const nextMarkerAt = highMarkers[currentIndex + 1];

  return currentMarkerAt && nextMarkerAt
    ? { currentMarkerAt, nextMarkerAt }
    : null;
}

function resolveExportPriceAtTime(input: {
  dynamicPriceSamples: DynamicPriceSampleRecord[];
  markerAt: Date;
  normalizedImportExportSpread: number;
}): number | null {
  const markerMs = input.markerAt.getTime();

  for (const sample of input.dynamicPriceSamples) {
    const sampleMs = new Date(sample.periodStart).getTime();

    if (Number.isNaN(sampleMs) || sampleMs !== markerMs) {
      continue;
    }

    return Number(
      (sample.importPrice - input.normalizedImportExportSpread).toFixed(5),
    );
  }

  return null;
}

function formatPricePerKwh(value: number): string {
  return `${value.toFixed(3)} EUR/kWh`;
}

type PredictedPoint = { periodStart: string; value: number | null };

function buildPredictedSolarSeries(
  solarForecastSamples: SolarForecastSampleRecord[],
  solarEnergyProviderSamples: SolarEnergyProviderSampleRecord[],
): PredictedPoint[] {
  const predicted = buildPredictedSolarGenerationSeries({
    forecastSamples: solarForecastSamples,
    solarEnergyProviderSamples,
  });
  return applySolarSeriesSmoothing(
    predicted,
    DEFAULT_SOLAR_PREDICTION_SMOOTHING_MODE,
  ).map((point, index) =>
    predicted[index]?.value === null ? predicted[index] : point,
  );
}

const ECONOMIC_PROJECTION_HOURS = 24;
const MAX_FORECAST_AGE_MS = 3 * 3_600_000;
const MAX_TARIFF_AGE_MS = 36 * 3_600_000;

interface EconomicBatteryActionInput {
  battery: BatteryRecord;
  batteryPowerSamples: BatteryPowerSampleRecord[];
  dynamicPriceSamples: DynamicPriceSampleRecord[];
  exportDeduction: number | null;
  expiresAt: Date;
  kind: "charge" | "discharge";
  limitPercent?: number;
  now: Date;
  observedAt: Date;
  p1MeterSamples: P1MeterSampleRecord[];
  sample: NormalizedBatteryInfo;
  solarEnergyProviderSamples: SolarEnergyProviderSampleRecord[];
  solarForecastSamples: SolarForecastSampleRecord[];
}

export interface EconomicActionSnapshot {
  version: 1;
  projection: Parameters<typeof selectEconomicBatteryTarget>[0] | null;
  unavailableReason: string | null;
}

type EconomicBatteryDecision =
  | { status: "unavailable" | "no-action" }
  | { status: "selected"; targetPercent: number; expiresAtMs: number };

export function assessEconomicBatteryAction(
  input: EconomicBatteryActionInput,
):
  | { status: "unavailable" | "no-action" }
  | { status: "selected"; targetPercent: number; expiresAt: Date } {
  const decision = replayEconomicBatteryAction(
    prepareEconomicBatteryAction(input),
  );
  return decision.status === "selected"
    ? {
        status: "selected",
        targetPercent: decision.targetPercent,
        expiresAt: new Date(decision.expiresAtMs),
      }
    : decision;
}

export function replayEconomicBatteryAction(
  snapshot: EconomicActionSnapshot,
): EconomicBatteryDecision {
  if (
    snapshot.version !== 1 ||
    snapshot.projection === null ||
    snapshot.unavailableReason !== null
  ) {
    return { status: "unavailable" };
  }
  const decision = selectEconomicBatteryTarget(snapshot.projection);
  return decision.status === "selected"
    ? { ...decision, expiresAtMs: snapshot.projection.expiresAtMs }
    : decision;
}

export function prepareEconomicBatteryAction(
  input: EconomicBatteryActionInput,
): EconomicActionSnapshot {
  const { capacityWh, socPercent } = input.sample;
  const { exportDeduction } = input;
  if (
    capacityWh === null ||
    socPercent === null ||
    exportDeduction === null ||
    !Number.isFinite(exportDeduction) ||
    exportDeduction < 0
  ) {
    return {
      version: 1,
      projection: null,
      unavailableReason: "Battery capacity, SoC, or export tariff unavailable.",
    };
  }

  const startMs = input.now.getTime();
  const periodMs = DEFAULT_PERIOD_MINUTES * 60_000;
  const currentBucketMs = Math.floor(startMs / periodMs) * periodMs;
  const maxEndMs = currentBucketMs + ECONOMIC_PROJECTION_HOURS * 3_600_000;
  const expiresAtMs = Math.min(
    input.expiresAt.getTime(),
    currentBucketMs + periodMs,
  );
  const isFresh = (generatedAt: string, maximumAge: number) => {
    const age = startMs - Date.parse(generatedAt);
    return age >= 0 && age <= maximumAge;
  };

  const usableForecast = input.solarForecastSamples.filter((sample) =>
    Date.parse(sample.periodStart) < currentBucketMs
      ? Date.parse(sample.generatedAt) <= startMs
      : isFresh(sample.generatedAt, MAX_FORECAST_AGE_MS),
  );
  const measuredSolar = input.solarEnergyProviderSamples.filter(
    (sample) => Date.parse(sample.observedAt) <= startMs,
  );
  const predicted = new Map(
    buildPredictedSolarSeries(usableForecast, measuredSolar).map((point) => [
      Date.parse(point.periodStart),
      point.value,
    ]),
  );
  const profile = buildExpectedSiteLoadProfile(
    buildHouseLoadHistorySeries({
      batteryPowerSamples: input.batteryPowerSamples.filter(
        (sample) => Date.parse(sample.observedAt) <= startMs,
      ),
      p1MeterSamples: input.p1MeterSamples.filter(
        (sample) => Date.parse(sample.observedAt) <= startMs,
      ),
      solarEnergyProviderSamples: measuredSolar,
    }),
    input.now,
  );
  const prices = new Map(
    input.dynamicPriceSamples
      .filter(
        (sample) =>
          sample.currency === "EUR" &&
          isFresh(sample.generatedAt, MAX_TARIFF_AGE_MS),
      )
      .map((sample) => [Date.parse(sample.periodStart), sample.importPrice]),
  );
  // Tomorrow's tariff may not have been published. Trim the missing tail,
  // but leave gaps between published quarters for validation below.
  let endMs = maxEndMs;
  while (endMs > currentBucketMs && !prices.has(endMs - periodMs)) {
    endMs -= periodMs;
  }
  if (endMs <= expiresAtMs) {
    return {
      version: 1,
      projection: null,
      unavailableReason: "No tariff horizon beyond the economic action window.",
    };
  }
  const intervals = [];
  let unavailableReason: string | null = null;
  for (let time = currentBucketMs; time < endMs; time += periodMs) {
    const solarW = predicted.get(time) ?? null;
    const importPricePerKwh = prices.get(time) ?? null;
    const loadW =
      profile.expectedLoadBySlot.size > 0
        ? resolveExpectedSiteLoadW(new Date(time), profile)
        : null;
    if (loadW === null || solarW === null || importPricePerKwh === null) {
      unavailableReason ??= `Missing ${loadW === null ? "load" : solarW === null ? "calibrated solar" : "tariff"} at ${new Date(time).toISOString()}.`;
    }
    intervals.push({
      startMs: time,
      endMs: time + periodMs,
      loadW,
      solarW,
      importPricePerKwh,
      exportPricePerKwh:
        importPricePerKwh === null ? null : importPricePerKwh - exportDeduction,
    });
  }

  return {
    version: 1,
    unavailableReason,
    projection: {
      startMs,
      endMs,
      intervals,
      expiresAtMs,
      maxStateAgeMs: 30_000,
      kind: input.kind,
      requireChargeAboveReserve: true,
      ...(input.limitPercent === undefined
        ? {}
        : { limitPercent: input.limitPercent }),
      state: {
        observedAtMs: input.observedAt.getTime(),
        capacityWh,
        storedWh: (capacityWh * socPercent) / 100,
        reserveWh: (capacityWh * input.battery.minimumDischargePercent) / 100,
        maxChargeW: input.battery.maximumChargePowerW,
        maxDischargeW: input.battery.maximumDischargePowerW,
        chargeEfficiency: 0.92,
        dischargeEfficiency: 0.92,
      },
      wearPerKwh: 0.025,
      marginPerKwh: 0.015,
    },
  };
}

export function resolveDelayedChargingLowPriceMarkerEligibility(input: {
  batteryPowerSamples: BatteryPowerSampleRecord[];
  dynamicPriceSamples: DynamicPriceSampleRecord[];
  now: Date;
  p1MeterSamples: P1MeterSampleRecord[];
  solarEnergyProviderSamples: SolarEnergyProviderSampleRecord[];
  solarForecastSamples: SolarForecastSampleRecord[];
}): DelayedChargingLowPriceMarkerEligibility {
  const lowPriceMarkerTime = getNextPriceMarkerTriggerAt({
    triggerKind: BatteryStrategyTriggerKind.DelayedCharging,
    now: input.now,
    dynamicPriceSamples: input.dynamicPriceSamples,
  });
  const predictedSeries = buildPredictedSolarSeries(
    input.solarForecastSamples,
    input.solarEnergyProviderSamples,
  );
  const historySeries = buildHouseLoadHistorySeries({
    batteryPowerSamples: input.batteryPowerSamples,
    p1MeterSamples: input.p1MeterSamples,
    solarEnergyProviderSamples: input.solarEnergyProviderSamples,
  });
  const loadProfile = buildExpectedSiteLoadProfile(historySeries, input.now);

  return resolveDelayedChargingMarkerEligibility({
    loadProfile,
    lowPriceMarkerTime,
    predictedSeries,
  });
}

export function resolveCurrentExpectedSolarSurplus(input: {
  batteryPowerSamples: BatteryPowerSampleRecord[];
  minimumSolarSurplusWOverride?: number;
  now: Date;
  p1MeterSamples: P1MeterSampleRecord[];
  solarEnergyProviderSamples: SolarEnergyProviderSampleRecord[];
  solarForecastSamples: SolarForecastSampleRecord[];
}): CurrentExpectedSolarSurplus {
  const minimumSolarSurplusW =
    input.minimumSolarSurplusWOverride ?? MIN_SOLAR_SURPLUS_W;
  const predictedSeries = buildPredictedSolarSeries(
    input.solarForecastSamples,
    input.solarEnergyProviderSamples,
  );
  const historySeries = buildHouseLoadHistorySeries({
    batteryPowerSamples: input.batteryPowerSamples,
    p1MeterSamples: input.p1MeterSamples,
    solarEnergyProviderSamples: input.solarEnergyProviderSamples,
  });
  const loadProfile = buildExpectedSiteLoadProfile(historySeries, input.now);
  const currentPredictedPoint = getPredictedPointAtOrBefore(
    predictedSeries,
    input.now,
  );
  const predictedSolarW =
    typeof currentPredictedPoint?.value === "number"
      ? Math.max(0, currentPredictedPoint.value)
      : null;
  const expectedHouseLoadW =
    loadProfile.expectedLoadBySlot.size === 0
      ? null
      : resolveExpectedSiteLoadW(input.now, loadProfile);
  const surplusW =
    predictedSolarW === null || expectedHouseLoadW === null
      ? null
      : predictedSolarW - Math.max(0, expectedHouseLoadW);
  const eligible =
    surplusW !== null && surplusW > Math.max(0, minimumSolarSurplusW);

  return {
    eligible,
    expectedHouseLoadW,
    minimumSolarSurplusW,
    periodStart: currentPredictedPoint?.periodStart ?? null,
    predictedSolarW,
    skipReason: eligible
      ? null
      : formatCurrentExpectedSolarSurplusSkipReason({
          expectedHouseLoadW,
          minimumSolarSurplusW,
          predictedSolarW,
        }),
    surplusW,
  };
}

function getPredictedPointAtOrBefore(
  predictedSeries: PredictedPoint[],
  now: Date,
): PredictedPoint | null {
  let currentPoint: PredictedPoint | null = null;

  for (const point of predictedSeries) {
    const pointAt = new Date(point.periodStart);

    if (Number.isNaN(pointAt.getTime())) {
      continue;
    }

    if (pointAt.getTime() <= now.getTime()) {
      currentPoint = point;
      continue;
    }

    break;
  }

  return currentPoint &&
    now.getTime() - new Date(currentPoint.periodStart).getTime() <
      DEFAULT_PERIOD_MINUTES * 60_000
    ? currentPoint
    : null;
}

function formatCurrentExpectedSolarSurplusSkipReason(input: {
  expectedHouseLoadW: number | null;
  minimumSolarSurplusW: number;
  predictedSolarW: number | null;
}): string {
  const predictedSolarText =
    input.predictedSolarW === null
      ? "unknown"
      : String(Math.round(input.predictedSolarW));
  const expectedLoadText =
    input.expectedHouseLoadW === null
      ? "unknown"
      : String(Math.round(input.expectedHouseLoadW));

  return `skipped: delayed-charge prep needs current expected solar above expected house load by ${Math.round(input.minimumSolarSurplusW)}W, but predicted solar is ${predictedSolarText}W and expected house load is ${expectedLoadText}W`;
}

export function formatDelayedChargingLowPriceMarkerSkipReason(
  eligibility: DelayedChargingLowPriceMarkerEligibility,
): string {
  if (eligibility.lowPriceMarkerTime === null) {
    return "skipped: no delayed charging marker resolved";
  }

  const predictedSolarText =
    eligibility.predictedSolarW === null
      ? "unknown"
      : String(Math.round(eligibility.predictedSolarW));

  return `skipped: low-price marker ${formatDaemonLogTimestamp(eligibility.lowPriceMarkerTime)} needs expected solar above expected house load, but predicted solar is ${predictedSolarText}W and expected house load is ${Math.round(eligibility.expectedHouseLoadW)}W`;
}

export function estimateImportShortage(input: {
  battery: BatteryRecord;
  batteryPowerSamples: BatteryPowerSampleRecord[];
  now: Date;
  p1MeterSamples: P1MeterSampleRecord[];
  sample: NormalizedBatteryInfo;
  solarEnergyProviderSamples: SolarEnergyProviderSampleRecord[];
  solarForecastSamples: SolarForecastSampleRecord[];
  triggerAt: Date;
}): ImportShortageEstimate {
  const predictedSeries = buildPredictedSolarSeries(
    input.solarForecastSamples,
    input.solarEnergyProviderSamples,
  );
  const historySeries = buildHouseLoadHistorySeries({
    batteryPowerSamples: input.batteryPowerSamples,
    p1MeterSamples: input.p1MeterSamples,
    solarEnergyProviderSamples: input.solarEnergyProviderSamples,
  });
  const loadProfile = buildExpectedSiteLoadProfile(historySeries, input.now);
  const historyStats = {
    historicalPeriodsUsed: loadProfile.historicalPeriodsUsed,
    sameWeekdayPeriodsUsed: loadProfile.sameWeekdayPeriodsUsed,
    slotCount: loadProfile.expectedLoadBySlot.size,
  };
  const capacityWh = input.sample.capacityWh;
  const currentSocPercent = input.sample.socPercent;

  if (capacityWh === null || capacityWh <= 0 || currentSocPercent === null) {
    return {
      availability: "unavailable",
      chargeStartTime: null,
      currentSocPercent,
      expectedFullAt: null,
      expectedHouseLoadDuringSurplusWh: 0,
      expectedHouseLoadUntilChargeStartWh: 0,
      expectedSolarGenerationWh: 0,
      expectedSurplusEnergyWh: 0,
      historyStats,
      projectedChargeStartSocPercent: null,
      projectedEndSocPercent: null,
      reasoning: "battery capacity or current charge was unavailable",
      shortageToFullPercent: null,
      surplusEndTime: null,
      triggerAt: input.triggerAt.toISOString(),
      warning: null,
    };
  }

  const firstSurplusWindow = findFirstSolarSurplusWindow({
    fallbackEndTime: endOfDay(input.triggerAt),
    predictedSeries,
    resolveExpectedLoadW: (periodStart) =>
      resolveExpectedSiteLoadW(periodStart, loadProfile),
    startAt: input.triggerAt,
  });

  if (firstSurplusWindow === null) {
    return {
      availability: predictedSeries.length === 0 ? "unavailable" : "partial",
      chargeStartTime: null,
      currentSocPercent,
      expectedFullAt: null,
      expectedHouseLoadDuringSurplusWh: 0,
      expectedHouseLoadUntilChargeStartWh: 0,
      expectedSolarGenerationWh: 0,
      expectedSurplusEnergyWh: 0,
      historyStats,
      projectedChargeStartSocPercent: null,
      projectedEndSocPercent: currentSocPercent,
      reasoning: "no expected solar surplus window was found",
      shortageToFullPercent: round2(100 - currentSocPercent),
      surplusEndTime: null,
      triggerAt: input.triggerAt.toISOString(),
      warning: null,
    };
  }

  const chargeStart = new Date(firstSurplusWindow.startTime);
  const surplusEnd = new Date(firstSurplusWindow.endTime);
  const periodHours = resolvePeriodHours(input.solarForecastSamples);
  const preChargeEnergyEstimate = buildIntervalEnergyEstimate({
    integrationEnd: chargeStart,
    integrationStart: input.triggerAt,
    loadProfile,
    mode: "load-minus-solar",
    periodHours,
    predictedSeries,
  });
  const surplusEnergyEstimate = buildIntervalEnergyEstimate({
    integrationEnd: surplusEnd,
    integrationStart: chargeStart,
    loadProfile,
    mode: "solar-minus-load",
    periodHours,
    predictedSeries,
  });
  const currentEnergyWh = capacityWh * (currentSocPercent / 100);
  const chargeStartEnergyWh = Math.max(
    0,
    currentEnergyWh - preChargeEnergyEstimate.estimatedRemainingEnergyWh,
  );
  const projectedChargeStartSocPercent = round2(
    (chargeStartEnergyWh / capacityWh) * 100,
  );
  const projectedEndEnergyWh = Math.min(
    capacityWh,
    chargeStartEnergyWh + surplusEnergyEstimate.estimatedRemainingEnergyWh,
  );
  const projectedEndSocPercent = round2(
    (projectedEndEnergyWh / capacityWh) * 100,
  );
  const shortageToFullPercent = round2(100 - projectedEndSocPercent);

  return {
    availability:
      loadProfile.expectedLoadBySlot.size === 0 ? "partial" : "full",
    chargeStartTime: chargeStart.toISOString(),
    currentSocPercent,
    expectedFullAt:
      resolveExpectedFullAt({
        capacityWh,
        chargeStartEnergyWh,
        energyBuckets: surplusEnergyEstimate.energyBuckets,
      })?.toISOString() ?? null,
    expectedHouseLoadDuringSurplusWh: surplusEnergyEstimate.expectedHouseLoadWh,
    expectedHouseLoadUntilChargeStartWh:
      preChargeEnergyEstimate.estimatedRemainingEnergyWh,
    expectedSolarGenerationWh: surplusEnergyEstimate.predictedSolarGenerationWh,
    expectedSurplusEnergyWh: surplusEnergyEstimate.estimatedRemainingEnergyWh,
    historyStats,
    projectedChargeStartSocPercent,
    projectedEndSocPercent,
    reasoning: "expected solar surplus recovery after low-price trigger",
    shortageToFullPercent,
    surplusEndTime: surplusEnd.toISOString(),
    triggerAt: input.triggerAt.toISOString(),
    warning: null,
  };
}

export function estimateImportShortageDynamicTarget(input: {
  battery: BatteryRecord;
  batteryPowerSamples: BatteryPowerSampleRecord[];
  lowPriceMarkerTime: Date;
  now: Date;
  p1MeterSamples: P1MeterSampleRecord[];
  sample: NormalizedBatteryInfo;
  solarEnergyProviderSamples: SolarEnergyProviderSampleRecord[];
  solarForecastSamples: SolarForecastSampleRecord[];
}): DynamicPriceTargetEstimate {
  const predictedSeries = buildPredictedSolarSeries(
    input.solarForecastSamples,
    input.solarEnergyProviderSamples,
  );
  const historySeries = buildHouseLoadHistorySeries({
    batteryPowerSamples: input.batteryPowerSamples,
    p1MeterSamples: input.p1MeterSamples,
    solarEnergyProviderSamples: input.solarEnergyProviderSamples,
  });
  const loadProfile = buildExpectedSiteLoadProfile(historySeries, input.now);
  const historyStats = {
    historicalPeriodsUsed: loadProfile.historicalPeriodsUsed,
    sameWeekdayPeriodsUsed: loadProfile.sameWeekdayPeriodsUsed,
    slotCount: loadProfile.expectedLoadBySlot.size,
  };
  const capacityWh = input.sample.capacityWh;
  const currentSocPercent = input.sample.socPercent;
  const availability =
    predictedSeries.length === 0
      ? "unavailable"
      : loadProfile.expectedLoadBySlot.size === 0
        ? "partial"
        : "full";
  const solarSurplusBounds =
    predictedSeries.length === 0
      ? null
      : findSolarSurplusBounds({
          fallbackEndTime: endOfDay(input.lowPriceMarkerTime),
          predictedSeries,
          resolveExpectedLoadW: (periodStart) =>
            resolveExpectedSiteLoadW(periodStart, loadProfile),
          selectedDayKey: formatLocalDayKey(input.lowPriceMarkerTime),
          startAt: input.now,
        });
  const solarSurplusStart = solarSurplusBounds?.firstStartTime
    ? new Date(solarSurplusBounds.firstStartTime)
    : null;
  const solarSurplusEnd =
    predictedSeries.length === 0
      ? null
      : solarSurplusBounds?.finalEndTime
        ? new Date(solarSurplusBounds.finalEndTime)
        : endOfDay(input.lowPriceMarkerTime);
  const baseEstimate = createImportShortageDynamicTargetBase({
    availability,
    expectedHouseLoadWh: 0,
    historyStats,
    lowPriceMarkerTime: input.lowPriceMarkerTime,
    predictedSolarGenerationWh: 0,
    sample: input.sample,
  });
  const validSolarSurplusStart =
    solarSurplusStart !== null && !Number.isNaN(solarSurplusStart.getTime())
      ? solarSurplusStart
      : null;
  const periodHours = resolvePeriodHours(input.solarForecastSamples);
  const forecastByPeriod = new Map(
    predictedSeries.map((point) => [
      new Date(point.periodStart).getTime(),
      point.value,
    ]),
  );
  const periodMs = periodHours * 3_600_000;
  let hasForecastCoverage = solarSurplusEnd !== null && periodMs > 0;
  if (solarSurplusEnd !== null && periodMs > 0) {
    for (
      let time = Math.floor(input.now.getTime() / periodMs) * periodMs;
      time < solarSurplusEnd.getTime();
      time += periodMs
    ) {
      if (typeof forecastByPeriod.get(time) !== "number") {
        hasForecastCoverage = false;
        break;
      }
    }
  }
  const intervalEnergyEstimate =
    solarSurplusEnd !== null && !Number.isNaN(solarSurplusEnd.getTime())
      ? buildIntervalEnergyEstimate({
          integrationEnd: solarSurplusEnd,
          integrationStart: input.now,
          loadProfile,
          mode: "solar-minus-load",
          periodHours,
          predictedSeries,
        })
      : null;
  const preSurplusEnergyEstimate =
    solarSurplusEnd !== null && !Number.isNaN(solarSurplusEnd.getTime())
      ? buildIntervalEnergyEstimate({
          integrationEnd: validSolarSurplusStart ?? solarSurplusEnd,
          integrationStart: input.now,
          loadProfile,
          mode: "load-minus-solar",
          periodHours,
          predictedSeries,
        })
      : null;
  const surplusRecoveryEnergyEstimate =
    solarSurplusEnd !== null &&
    !Number.isNaN(solarSurplusEnd.getTime()) &&
    validSolarSurplusStart !== null
      ? buildIntervalEnergyEstimate({
          integrationEnd: solarSurplusEnd,
          integrationStart: validSolarSurplusStart,
          loadProfile,
          mode: "solar-minus-load",
          periodHours,
          predictedSeries,
        })
      : null;

  if (capacityWh === null || capacityWh <= 0 || currentSocPercent === null) {
    return {
      ...baseEstimate,
      retryOnMissingInputs: true,
      skipReason: formatImportShortageSkipReason({
        currentSocPercent,
        lowPriceMarkerTime: input.lowPriceMarkerTime,
        reason: "battery capacity or current charge unavailable",
        solarSurplusEndTime: solarSurplusEnd,
      }),
    };
  }

  if (
    !hasForecastCoverage ||
    loadProfile.expectedLoadBySlot.size === 0 ||
    solarSurplusEnd === null ||
    intervalEnergyEstimate === null ||
    preSurplusEnergyEstimate === null
  ) {
    return {
      ...baseEstimate,
      retryOnMissingInputs: true,
      skipReason: formatImportShortageSkipReason({
        currentSocPercent,
        lowPriceMarkerTime: input.lowPriceMarkerTime,
        reason:
          "calibrated solar forecast or household load coverage unavailable",
        solarSurplusEndTime: solarSurplusEnd,
      }),
    };
  }

  const expectedNetSolarSurplusWh = round2(
    intervalEnergyEstimate.predictedSolarGenerationWh -
      intervalEnergyEstimate.expectedHouseLoadWh,
  );
  const expectedNetSolarSurplusPercent = round2(
    (expectedNetSolarSurplusWh / capacityWh) * 100,
  );
  const expectedNetDemandBeforeSurplusWh = round2(
    Math.max(
      0,
      preSurplusEnergyEstimate.expectedHouseLoadWh -
        preSurplusEnergyEstimate.predictedSolarGenerationWh,
    ),
  );
  const expectedNetDemandBeforeSurplusPercent = round2(
    (expectedNetDemandBeforeSurplusWh / capacityWh) * 100,
  );
  const expectedNetSolarRecoveryWh = round2(
    (surplusRecoveryEnergyEstimate?.predictedSolarGenerationWh ?? 0) -
      (surplusRecoveryEnergyEstimate?.expectedHouseLoadWh ?? 0),
  );
  const expectedNetSolarRecoveryPercent = round2(
    (expectedNetSolarRecoveryWh / capacityWh) * 100,
  );
  const currentEnergyWh = capacityWh * (currentSocPercent / 100);
  const projectedEnergyAtSurplusStartWh = Math.max(
    0,
    currentEnergyWh - expectedNetDemandBeforeSurplusWh,
  );
  const projectedSurplusStartSocPercent = round2(
    (projectedEnergyAtSurplusStartWh / capacityWh) * 100,
  );
  const projectedEndEnergyWithoutImportWh = Math.min(
    capacityWh,
    Math.max(0, projectedEnergyAtSurplusStartWh + expectedNetSolarRecoveryWh),
  );
  const projectedEndSocWithoutImportPercent = round2(
    (projectedEndEnergyWithoutImportWh / capacityWh) * 100,
  );
  const shortageToFullPercent = round2(
    Math.max(0, 100 - projectedEndSocWithoutImportPercent),
  );
  const baseTargetSocPercent = round2(
    Math.min(100, currentSocPercent + shortageToFullPercent),
  );
  const hoursUntilSolarSurplusEnd = Math.max(
    0,
    (solarSurplusEnd.getTime() - input.now.getTime()) / 3_600_000,
  );
  const bufferPercent = round2(
    hoursUntilSolarSurplusEnd * IMPORT_SHORTAGE_BUFFER_PERCENT_PER_HOUR,
  );
  const targetSocPercent = round2(
    shortageToFullPercent <= 0
      ? currentSocPercent
      : Math.min(100, Math.max(0, baseTargetSocPercent + bufferPercent)),
  );
  const energyToImportWh = round2(
    shortageToFullPercent <= 0
      ? 0
      : Math.max(
          0,
          capacityWh * ((targetSocPercent - currentSocPercent) / 100),
        ),
  );
  const buildImportShortageDetails = (timing: {
    effectiveChargePowerW: number;
    requiredChargeMinutes: number;
    triggerLeadTimeMinutes: number;
  }): ImportShortageDynamicTargetDetails => ({
    bufferPercent,
    baseTargetSocPercent,
    currentSocPercent,
    effectiveChargePowerW: timing.effectiveChargePowerW,
    energyToImportWh,
    expectedHouseLoadBeforeSurplusWh:
      preSurplusEnergyEstimate.expectedHouseLoadWh,
    expectedHouseLoadDuringSurplusWh:
      surplusRecoveryEnergyEstimate?.expectedHouseLoadWh ?? 0,
    expectedHouseLoadUntilSurplusEndWh:
      intervalEnergyEstimate.expectedHouseLoadWh,
    expectedNetDemandBeforeSurplusPercent,
    expectedNetDemandBeforeSurplusWh,
    expectedNetSolarRecoveryPercent,
    expectedNetSolarRecoveryWh,
    expectedNetSolarSurplusPercent,
    expectedNetSolarSurplusWh,
    expectedSolarGenerationBeforeSurplusWh:
      preSurplusEnergyEstimate.predictedSolarGenerationWh,
    expectedSolarGenerationDuringSurplusWh:
      surplusRecoveryEnergyEstimate?.predictedSolarGenerationWh ?? 0,
    expectedSolarGenerationUntilSurplusEndWh:
      intervalEnergyEstimate.predictedSolarGenerationWh,
    lowPriceMarkerTime: input.lowPriceMarkerTime.toISOString(),
    projectedEndSocWithoutImportPercent,
    projectedSurplusStartSocPercent,
    requiredChargeMinutes: timing.requiredChargeMinutes,
    shortageToFullPercent,
    solarSurplusStartTime: validSolarSurplusStart?.toISOString() ?? null,
    solarSurplusEndTime: solarSurplusEnd.toISOString(),
    targetSocPercent,
    triggerLeadTimeMinutes: timing.triggerLeadTimeMinutes,
    triggerMarginFactor: IMPORT_SHORTAGE_TRIGGER_MARGIN_FACTOR,
  });

  if (energyToImportWh <= 0) {
    return {
      ...baseEstimate,
      energyBuckets: intervalEnergyEstimate.energyBuckets,
      estimatedRemainingEnergyWh: 0,
      estimatedReservePercentAtTargetTime: currentSocPercent,
      estimatedTargetPercent: targetSocPercent,
      expectedHouseLoadWh: intervalEnergyEstimate.expectedHouseLoadWh,
      importShortageDetails: buildImportShortageDetails({
        effectiveChargePowerW: input.battery.maximumChargePowerW,
        requiredChargeMinutes: 0,
        triggerLeadTimeMinutes: 0,
      }),
      predictedSolarGenerationWh:
        intervalEnergyEstimate.predictedSolarGenerationWh,
      reasoning: `projected end-of-surplus shortage plus ${IMPORT_SHORTAGE_BUFFER_PERCENT_PER_HOUR}%/hour buffer`,
      skipReason: formatImportShortageSkipReason({
        bufferPercent,
        currentSocPercent,
        energyToImportWh,
        expectedHouseLoadUntilSurplusEndWh:
          intervalEnergyEstimate.expectedHouseLoadWh,
        expectedNetDemandBeforeSurplusWh,
        expectedNetSolarRecoveryPercent,
        expectedNetSolarRecoveryWh,
        expectedNetSolarSurplusPercent,
        expectedNetSolarSurplusWh,
        expectedSolarGenerationUntilSurplusEndWh:
          intervalEnergyEstimate.predictedSolarGenerationWh,
        lowPriceMarkerTime: input.lowPriceMarkerTime,
        reason: "current charge already meets import-shortage target",
        baseTargetSocPercent,
        projectedEndSocWithoutImportPercent,
        shortageToFullPercent,
        solarSurplusStartTime: validSolarSurplusStart,
        solarSurplusEndTime: solarSurplusEnd,
        targetSocPercent,
      }),
    };
  }

  if (input.battery.maximumChargePowerW <= 0) {
    return {
      ...baseEstimate,
      energyBuckets: intervalEnergyEstimate.energyBuckets,
      estimatedTargetPercent: targetSocPercent,
      expectedHouseLoadWh: intervalEnergyEstimate.expectedHouseLoadWh,
      importShortageDetails: buildImportShortageDetails({
        effectiveChargePowerW: input.battery.maximumChargePowerW,
        requiredChargeMinutes: 0,
        triggerLeadTimeMinutes: 0,
      }),
      predictedSolarGenerationWh:
        intervalEnergyEstimate.predictedSolarGenerationWh,
      reasoning: `projected end-of-surplus shortage plus ${IMPORT_SHORTAGE_BUFFER_PERCENT_PER_HOUR}%/hour buffer`,
      skipReason: formatImportShortageSkipReason({
        bufferPercent,
        currentSocPercent,
        energyToImportWh,
        expectedHouseLoadUntilSurplusEndWh:
          intervalEnergyEstimate.expectedHouseLoadWh,
        expectedNetDemandBeforeSurplusWh,
        expectedNetSolarRecoveryPercent,
        expectedNetSolarRecoveryWh,
        expectedNetSolarSurplusPercent,
        expectedNetSolarSurplusWh,
        expectedSolarGenerationUntilSurplusEndWh:
          intervalEnergyEstimate.predictedSolarGenerationWh,
        lowPriceMarkerTime: input.lowPriceMarkerTime,
        reason: "maximum charge power unavailable",
        baseTargetSocPercent,
        projectedEndSocWithoutImportPercent,
        shortageToFullPercent,
        solarSurplusStartTime: validSolarSurplusStart,
        solarSurplusEndTime: solarSurplusEnd,
        targetSocPercent,
      }),
    };
  }

  const requiredChargeMinutes = Math.ceil(
    (energyToImportWh / input.battery.maximumChargePowerW) * 60,
  );
  const triggerLeadTimeMinutes = Math.ceil(
    requiredChargeMinutes *
      IMPORT_SHORTAGE_TRIGGER_BASE_FACTOR *
      IMPORT_SHORTAGE_TRIGGER_MARGIN_FACTOR,
  );
  const triggerAt = new Date(
    input.lowPriceMarkerTime.getTime() - triggerLeadTimeMinutes * 60_000,
  );

  return {
    ...baseEstimate,
    delayedChargingDetails: null,
    estimatedRemainingEnergyWh: energyToImportWh,
    estimatedReservePercentAtTargetTime: currentSocPercent,
    estimatedTargetPercent: targetSocPercent,
    energyBuckets: intervalEnergyEstimate.energyBuckets,
    expectedHouseLoadWh: intervalEnergyEstimate.expectedHouseLoadWh,
    importShortageDetails: buildImportShortageDetails({
      effectiveChargePowerW: input.battery.maximumChargePowerW,
      requiredChargeMinutes,
      triggerLeadTimeMinutes,
    }),
    predictedSolarGenerationWh:
      intervalEnergyEstimate.predictedSolarGenerationWh,
    startTime: triggerAt.toISOString(),
    startTimeBasisSocPercent: currentSocPercent,
    resolvedManualState: "charging",
    skipReason: null,
    targetTime: input.lowPriceMarkerTime.toISOString(),
    reasoning: `projected end-of-surplus shortage plus ${IMPORT_SHORTAGE_BUFFER_PERCENT_PER_HOUR}%/hour buffer`,
  };
}

export function formatImportShortageEstimateForLog(input: {
  batteryId: string;
  estimate: ImportShortageEstimate;
}): string {
  const expectedFullAt = input.estimate.expectedFullAt
    ? ` expectedFullAt=${input.estimate.expectedFullAt}`
    : "";

  return `import-shortage estimate for battery ${input.batteryId}: triggerAt=${input.estimate.triggerAt} currentSoc=${formatNullablePercent(input.estimate.currentSocPercent)} chargeStart=${input.estimate.chargeStartTime ?? "unknown"} surplusEnd=${input.estimate.surplusEndTime ?? "unknown"} solarEnergy=${formatWhAsKwh(input.estimate.expectedSolarGenerationWh)} houseEnergyDuringSurplus=${formatWhAsKwh(input.estimate.expectedHouseLoadDuringSurplusWh)} surplusEnergy=${formatWhAsKwh(input.estimate.expectedSurplusEnergyWh)} houseEnergyUntilChargeStart=${formatWhAsKwh(input.estimate.expectedHouseLoadUntilChargeStartWh)} projectedChargeStartSoc=${formatNullablePercent(input.estimate.projectedChargeStartSocPercent)} projectedEndSoc=${formatNullablePercent(input.estimate.projectedEndSocPercent)} shortageToFull=${formatNullablePercent(input.estimate.shortageToFullPercent)} availability=${input.estimate.availability}${expectedFullAt}`;
}

export function formatImportShortageDynamicTargetForLog(
  estimate: DynamicPriceTargetEstimate,
): string | null {
  const details = estimate.importShortageDetails;

  if (!details) {
    return null;
  }

  const start = estimate.startTime ? new Date(estimate.startTime) : null;
  const startLabel =
    start !== null && !Number.isNaN(start.getTime())
      ? formatImportShortageTimestamp(start)
      : "unknown";

  return [
    `lowImportPriceMarker=${formatNullableImportShortageTimestamp(details.lowPriceMarkerTime)}`,
    `projection=${formatNullablePercent(details.currentSocPercent)} now -> ${formatNullablePercent(details.projectedSurplusStartSocPercent)} by solarSurplusStart=${formatNullableImportShortageTimestamp(details.solarSurplusStartTime)} after preSurplusDemand=${formatWhAsKwh(details.expectedNetDemandBeforeSurplusWh)}/${formatNullablePercent(details.expectedNetDemandBeforeSurplusPercent)}; then solarRecovery=${formatWhAsKwh(details.expectedNetSolarRecoveryWh)}/${formatNullablePercent(details.expectedNetSolarRecoveryPercent)} to projectedEndSoc=${formatNullablePercent(details.projectedEndSocWithoutImportPercent)} by solarSurplusEnd=${formatNullableImportShortageTimestamp(details.solarSurplusEndTime)}`,
    `decision=shortageToFull=${formatNullablePercent(details.shortageToFullPercent)} targetSoc=${formatNullablePercent(details.targetSocPercent)} energyToImport=${formatWhAsKwh(details.energyToImportWh)} start=${startLabel}`,
    `targetFormula=${formatNullablePercent(details.currentSocPercent)} + ${formatNullablePercent(details.shortageToFullPercent)} shortage + ${formatNullablePercent(details.bufferPercent)} buffer = ${formatNullablePercent(details.targetSocPercent)}`,
  ].join(" ");
}

function formatImportShortageSkipReason(input: {
  bufferPercent?: number | null;
  baseTargetSocPercent?: number | null;
  currentSocPercent: number | null;
  energyToImportWh?: number | null;
  expectedHouseLoadUntilSurplusEndWh?: number | null;
  expectedNetDemandBeforeSurplusWh?: number | null;
  expectedNetSolarRecoveryPercent?: number | null;
  expectedNetSolarRecoveryWh?: number | null;
  expectedNetSolarSurplusPercent?: number | null;
  expectedNetSolarSurplusWh?: number | null;
  expectedSolarGenerationUntilSurplusEndWh?: number | null;
  lowPriceMarkerTime: Date;
  projectedEndSocWithoutImportPercent?: number | null;
  reason: string;
  shortageToFullPercent?: number | null;
  solarSurplusStartTime?: Date | null;
  solarSurplusEndTime: Date | null;
  targetSocPercent?: number | null;
}): string {
  const parts = [
    `skipped: ${input.reason} for import-shortage item`,
    `marker=${formatImportShortageTimestamp(input.lowPriceMarkerTime)}`,
    `currentSoc=${formatNullablePercent(input.currentSocPercent)}`,
    `solarSurplusStart=${formatNullableImportShortageDate(input.solarSurplusStartTime ?? null)}`,
    `solarSurplusEnd=${formatNullableImportShortageDate(input.solarSurplusEndTime)}`,
  ];

  if (
    input.expectedSolarGenerationUntilSurplusEndWh !== null &&
    input.expectedSolarGenerationUntilSurplusEndWh !== undefined
  ) {
    parts.push(
      `solarUntilEnd=${formatWhAsKwh(input.expectedSolarGenerationUntilSurplusEndWh)}`,
    );
  }

  if (
    input.expectedHouseLoadUntilSurplusEndWh !== null &&
    input.expectedHouseLoadUntilSurplusEndWh !== undefined
  ) {
    parts.push(
      `loadUntilEnd=${formatWhAsKwh(input.expectedHouseLoadUntilSurplusEndWh)}`,
    );
  }

  if (
    input.expectedNetSolarSurplusWh !== null &&
    input.expectedNetSolarSurplusWh !== undefined
  ) {
    parts.push(`netUntilEnd=${formatWhAsKwh(input.expectedNetSolarSurplusWh)}`);
  }

  if (
    input.expectedNetDemandBeforeSurplusWh !== null &&
    input.expectedNetDemandBeforeSurplusWh !== undefined
  ) {
    parts.push(
      `preSurplusDemand=${formatWhAsKwh(input.expectedNetDemandBeforeSurplusWh)}`,
    );
  }

  if (
    input.expectedNetSolarRecoveryWh !== null &&
    input.expectedNetSolarRecoveryWh !== undefined
  ) {
    parts.push(
      `solarRecovery=${formatWhAsKwh(input.expectedNetSolarRecoveryWh)}`,
    );
  }

  if (
    input.expectedNetSolarSurplusPercent !== null &&
    input.expectedNetSolarSurplusPercent !== undefined
  ) {
    parts.push(
      `netUntilEndFill=${formatNullablePercent(input.expectedNetSolarSurplusPercent)}`,
    );
  }

  if (
    input.expectedNetSolarRecoveryPercent !== null &&
    input.expectedNetSolarRecoveryPercent !== undefined
  ) {
    parts.push(
      `solarRecoveryFill=${formatNullablePercent(input.expectedNetSolarRecoveryPercent)}`,
    );
  }

  if (
    input.projectedEndSocWithoutImportPercent !== null &&
    input.projectedEndSocWithoutImportPercent !== undefined
  ) {
    parts.push(
      `projectedEndSoc=${formatNullablePercent(input.projectedEndSocWithoutImportPercent)}`,
    );
  }

  if (
    input.shortageToFullPercent !== null &&
    input.shortageToFullPercent !== undefined
  ) {
    parts.push(
      `shortageToFull=${formatNullablePercent(input.shortageToFullPercent)}`,
    );
  }

  if (
    input.baseTargetSocPercent !== null &&
    input.baseTargetSocPercent !== undefined
  ) {
    parts.push(
      `baseTarget=${formatNullablePercent(input.baseTargetSocPercent)}`,
    );
  }

  if (input.bufferPercent !== null && input.bufferPercent !== undefined) {
    parts.push(`buffer=${formatNullablePercent(input.bufferPercent)}`);
  }

  if (input.targetSocPercent !== null && input.targetSocPercent !== undefined) {
    parts.push(`targetSoc=${formatNullablePercent(input.targetSocPercent)}`);
  }

  if (input.energyToImportWh !== null && input.energyToImportWh !== undefined) {
    parts.push(`energyToImport=${formatWhAsKwh(input.energyToImportWh)}`);
  }

  return parts.join(" ");
}

function createImportShortageDynamicTargetBase(input: {
  availability: DynamicPriceTargetEstimate["availability"];
  expectedHouseLoadWh: number;
  historyStats: DynamicPriceTargetEstimate["historyStats"];
  lowPriceMarkerTime: Date;
  predictedSolarGenerationWh: number;
  sample: NormalizedBatteryInfo;
}): DynamicPriceTargetEstimate {
  return {
    availability: input.availability,
    breakEvenTrace: [],
    delayedChargingDetails: null,
    effectiveDischargePowerW: null,
    energyBuckets: [],
    estimatedRemainingEnergyWh: 0,
    estimatedReservePercentAtTargetTime: input.sample.socPercent ?? 0,
    estimatedTargetPercent: input.sample.socPercent ?? 100,
    expectedHouseLoadWh: input.expectedHouseLoadWh,
    historyStats: input.historyStats,
    predictedSolarGenerationWh: input.predictedSolarGenerationWh,
    reasoning: "projected end-of-surplus shortage",
    requiredDischargeMinutes: null,
    resolvedManualState: "charging",
    skipReason: null,
    startTime: input.lowPriceMarkerTime.toISOString(),
    startTimeBasisSocPercent: input.sample.socPercent,
    targetTime: input.lowPriceMarkerTime.toISOString(),
    targetTimeSignal: null,
    warning: null,
    windowKind: "general",
  };
}

function findSolarRecoveryTime(input: {
  earliestRecoveryAt?: Date;
  minimumSolarSurplusW: number;
  now: Date;
  predictedSeries: PredictedPoint[];
  loadProfile: LoadProfile;
}): SolarRecoverySignal | null {
  const earliestRecoveryAt = input.earliestRecoveryAt ?? input.now;

  for (const point of input.predictedSeries) {
    const pointDate = new Date(point.periodStart);
    const pointMs = pointDate.getTime();

    if (Number.isNaN(pointMs) || pointMs < earliestRecoveryAt.getTime()) {
      continue;
    }

    const expectedLoadW =
      input.loadProfile.expectedLoadBySlot.size === 0
        ? null
        : resolveExpectedSiteLoadW(pointDate, input.loadProfile);
    const predictedPowerW =
      typeof point.value === "number" ? Math.max(0, point.value) : null;
    const requiredRecoveryPowerW =
      expectedLoadW === null
        ? input.minimumSolarSurplusW
        : expectedLoadW + input.minimumSolarSurplusW;

    if (predictedPowerW !== null && predictedPowerW > requiredRecoveryPowerW) {
      return {
        expectedHouseLoadW: expectedLoadW,
        predictedSolarW: predictedPowerW,
        recoveryThresholdW: requiredRecoveryPowerW,
        time: pointDate,
      };
    }
  }

  return null;
}

function buildBreakEvenTrace(input: {
  minimumSolarSurplusW: number;
  now: Date;
  predictedSeries: PredictedPoint[];
  loadProfile: LoadProfile;
  targetTime: Date;
}): BreakEvenTraceRow[] {
  return input.predictedSeries
    .filter((point) => {
      const pointMs = new Date(point.periodStart).getTime();
      return (
        !Number.isNaN(pointMs) &&
        pointMs >= input.now.getTime() &&
        pointMs <= input.targetTime.getTime()
      );
    })
    .map((point) => {
      const pointDate = new Date(point.periodStart);
      const expectedHouseLoadW =
        input.loadProfile.expectedLoadBySlot.size === 0
          ? null
          : resolveExpectedSiteLoadW(pointDate, input.loadProfile);
      const predictedSolarW =
        typeof point.value === "number" ? Math.max(0, point.value) : null;
      const recoveryThresholdW =
        expectedHouseLoadW === null
          ? input.minimumSolarSurplusW
          : expectedHouseLoadW + input.minimumSolarSurplusW;

      return {
        expectedHouseLoadW,
        meetsBreakEven:
          predictedSolarW !== null && predictedSolarW > recoveryThresholdW,
        predictedSolarW,
        recoveryThresholdW,
        time: pointDate.toISOString(),
      };
    });
}

function serializeSolarRecoverySignal(
  signal: SolarRecoverySignal | null,
): DynamicPriceTargetEstimate["targetTimeSignal"] {
  if (signal === null) {
    return null;
  }

  return {
    expectedHouseLoadW: signal.expectedHouseLoadW,
    predictedSolarW: signal.predictedSolarW,
    recoveryThresholdW: signal.recoveryThresholdW,
  };
}

function buildTargetTimeSignal(input: {
  minimumSolarSurplusW: number;
  targetTime: Date | null;
  loadProfile: LoadProfile;
  predictedSeries: PredictedPoint[];
}): DynamicPriceTargetEstimate["targetTimeSignal"] {
  if (input.targetTime === null) {
    return null;
  }

  const expectedHouseLoadW =
    input.loadProfile.expectedLoadBySlot.size === 0
      ? null
      : resolveExpectedSiteLoadW(input.targetTime, input.loadProfile);
  const predictedSolarW = getPredictedSolarPowerAtOrAfter({
    targetTime: input.targetTime,
    predictedSeries: input.predictedSeries,
  });

  return {
    expectedHouseLoadW,
    predictedSolarW,
    recoveryThresholdW:
      expectedHouseLoadW === null
        ? input.minimumSolarSurplusW
        : expectedHouseLoadW + input.minimumSolarSurplusW,
  };
}

function getPredictedSolarPowerAtOrAfter(input: {
  targetTime: Date;
  predictedSeries: PredictedPoint[];
}): number | null {
  for (const point of input.predictedSeries) {
    const pointDate = new Date(point.periodStart);

    if (Number.isNaN(pointDate.getTime())) {
      continue;
    }

    if (pointDate.getTime() < input.targetTime.getTime()) {
      continue;
    }

    return pointDate.getTime() - input.targetTime.getTime() <
      DEFAULT_PERIOD_MINUTES * 60_000 && typeof point.value === "number"
      ? Math.max(0, point.value)
      : null;
  }

  return null;
}

function estimateDelayedChargingAuto(input: {
  battery: BatteryRecord;
  capacityWh: number;
  currentSocBasisPercent: number | null;
  dynamicPriceSamples: DynamicPriceSampleRecord[];
  item: BatteryStrategyPlanItem;
  loadProfile: LoadProfile;
  lowPriceMarkerTime: Date | null;
  minimumSolarSurplusW: number;
  predictedSeries: PredictedPoint[];
}): DynamicPriceTargetEstimate {
  const historyStats = {
    historicalPeriodsUsed: input.loadProfile.historicalPeriodsUsed,
    sameWeekdayPeriodsUsed: input.loadProfile.sameWeekdayPeriodsUsed,
    slotCount: input.loadProfile.expectedLoadBySlot.size,
  };
  const baseAvailability =
    input.loadProfile.expectedLoadBySlot.size === 0 ? "partial" : "full";

  if (input.lowPriceMarkerTime === null) {
    return {
      availability: "unavailable",
      breakEvenTrace: [],
      delayedChargingDetails: null,
      effectiveDischargePowerW: null,
      energyBuckets: [],
      estimatedRemainingEnergyWh: 0,
      estimatedReservePercentAtTargetTime: 100,
      estimatedTargetPercent: 100,
      expectedHouseLoadWh: 0,
      historyStats,
      predictedSolarGenerationWh: 0,
      reasoning: "no delayed-charging marker was resolved",
      requiredDischargeMinutes: null,
      resolvedManualState: null,
      skipReason: `skipped: no delayed charging marker resolved for item ${input.item.id}`,
      startTime: null,
      startTimeBasisSocPercent: input.currentSocBasisPercent,
      targetTime: null,
      targetTimeSignal: null,
      warning: null,
      windowKind: "general",
    };
  }

  if (input.currentSocBasisPercent === null) {
    return {
      availability: "unavailable",
      breakEvenTrace: [],
      delayedChargingDetails: null,
      effectiveDischargePowerW: null,
      energyBuckets: [],
      estimatedRemainingEnergyWh: 0,
      estimatedReservePercentAtTargetTime: 100,
      estimatedTargetPercent: 100,
      expectedHouseLoadWh: 0,
      historyStats,
      predictedSolarGenerationWh: 0,
      reasoning: "no SoC basis was available for delayed charging",
      requiredDischargeMinutes: null,
      resolvedManualState: null,
      skipReason: `skipped: no SoC basis available for delayed charging item ${input.item.id}`,
      startTime: null,
      startTimeBasisSocPercent: null,
      targetTime: input.lowPriceMarkerTime.toISOString(),
      targetTimeSignal: null,
      warning: null,
      windowKind: "general",
    };
  }

  const highSocSkipReason = getDelayedChargeHighSocSkipReason({
    currentSocPercent: input.currentSocBasisPercent,
    itemDescription: `delayed charging item ${input.item.id}`,
  });

  if (highSocSkipReason !== null) {
    return {
      availability: baseAvailability,
      breakEvenTrace: [],
      delayedChargingDetails: null,
      effectiveDischargePowerW: null,
      energyBuckets: [],
      estimatedRemainingEnergyWh: 0,
      estimatedReservePercentAtTargetTime: 100,
      estimatedTargetPercent: 100,
      expectedHouseLoadWh: 0,
      historyStats,
      predictedSolarGenerationWh: 0,
      reasoning: "current charge is already high enough for delayed charging",
      requiredDischargeMinutes: null,
      resolvedManualState: null,
      skipReason: highSocSkipReason,
      startTime: null,
      startTimeBasisSocPercent: input.currentSocBasisPercent,
      targetTime: input.lowPriceMarkerTime.toISOString(),
      targetTimeSignal: null,
      warning: null,
      windowKind: "general",
    };
  }

  const lowestPrice = resolvePriceAtTime(
    input.dynamicPriceSamples,
    input.lowPriceMarkerTime,
  );

  if (lowestPrice === null) {
    return {
      availability: "unavailable",
      breakEvenTrace: [],
      delayedChargingDetails: null,
      effectiveDischargePowerW: null,
      energyBuckets: [],
      estimatedRemainingEnergyWh: 0,
      estimatedReservePercentAtTargetTime: 100,
      estimatedTargetPercent: 100,
      expectedHouseLoadWh: 0,
      historyStats,
      predictedSolarGenerationWh: 0,
      reasoning: "the delayed-charging marker price was unavailable",
      requiredDischargeMinutes: null,
      resolvedManualState: null,
      skipReason: `skipped: no delayed charging marker price resolved for item ${input.item.id}`,
      startTime: null,
      startTimeBasisSocPercent: input.currentSocBasisPercent,
      targetTime: input.lowPriceMarkerTime.toISOString(),
      targetTimeSignal: null,
      warning: null,
      windowKind: "general",
    };
  }

  const markerEligibility = resolveDelayedChargingMarkerEligibility({
    loadProfile: input.loadProfile,
    lowPriceMarkerTime: input.lowPriceMarkerTime,
    predictedSeries: input.predictedSeries,
  });
  const markerSignal =
    input.lowPriceMarkerTime === null
      ? null
      : resolveDelayedChargingMarkerSignal({
          loadProfile: input.loadProfile,
          minimumSolarSurplusW: input.minimumSolarSurplusW,
          predictedSeries: input.predictedSeries,
          targetTime: input.lowPriceMarkerTime,
        });
  if (markerSignal === null) {
    return {
      availability: "unavailable",
      breakEvenTrace: [],
      delayedChargingDetails: null,
      effectiveDischargePowerW: null,
      energyBuckets: [],
      estimatedRemainingEnergyWh: 0,
      estimatedReservePercentAtTargetTime: 100,
      estimatedTargetPercent: 100,
      expectedHouseLoadWh: 0,
      historyStats,
      predictedSolarGenerationWh: 0,
      reasoning: "no delayed-charging marker was resolved",
      requiredDischargeMinutes: null,
      resolvedManualState: null,
      skipReason: `skipped: no delayed charging marker resolved for item ${input.item.id}`,
      startTime: null,
      startTimeBasisSocPercent: input.currentSocBasisPercent,
      targetTime: null,
      targetTimeSignal: null,
      warning: null,
      windowKind: "general",
    };
  }
  const energyToFullWh = Math.max(
    0,
    input.capacityWh * ((100 - input.currentSocBasisPercent) / 100),
  );
  const expectedNetSolarFillPowerW =
    markerEligibility.expectedNetSolarFillPowerW;

  const activationMode = "self-consumption";
  const effectiveFillPowerW = expectedNetSolarFillPowerW;

  if (!markerEligibility.eligible) {
    return {
      availability:
        markerSignal.predictedSolarW === null ? "partial" : baseAvailability,
      breakEvenTrace: [],
      delayedChargingDetails: serializeDelayedChargingDetails({
        activationMode,
        currentSocBasisPercent: input.currentSocBasisPercent,
        effectiveFillPowerW: 0,
        energyToFullWh,
        expectedHouseLoadAtMarkerW: markerSignal.expectedHouseLoadW,
        expectedNetSolarFillPowerW,
        lowestPrice,
        lowPriceMarkerTime: input.lowPriceMarkerTime,
        predictedSolarAtMarkerW: markerSignal.predictedSolarW,
        targetChargePercent: 100,
        timeToFullMinutes: 0,
        triggerLeadTimeMinutes: 0,
      }),
      effectiveDischargePowerW: null,
      energyBuckets: [],
      estimatedRemainingEnergyWh: energyToFullWh,
      estimatedReservePercentAtTargetTime: 100,
      estimatedTargetPercent: 100,
      expectedHouseLoadWh: 0,
      historyStats,
      predictedSolarGenerationWh: 0,
      reasoning: "expected solar surplus at the low-price marker",
      requiredDischargeMinutes: null,
      resolvedManualState: null,
      retryOnMissingInputs:
        markerSignal.predictedSolarW === null ||
        input.loadProfile.expectedLoadBySlot.size === 0,
      skipReason: `${formatDelayedChargingLowPriceMarkerSkipReason(markerEligibility)} for item ${input.item.id}`,
      startTime: null,
      startTimeBasisSocPercent: input.currentSocBasisPercent,
      targetTime: input.lowPriceMarkerTime.toISOString(),
      targetTimeSignal: {
        expectedHouseLoadW: markerSignal.expectedHouseLoadW,
        predictedSolarW: markerSignal.predictedSolarW,
        recoveryThresholdW: markerSignal.recoveryThresholdW,
      },
      warning: null,
      windowKind: "general",
    };
  }

  const timeToFullMinutes = Math.ceil(
    (energyToFullWh / effectiveFillPowerW) * 60,
  );
  const triggerLeadTimeMinutes = Math.ceil(
    timeToFullMinutes *
      DELAYED_CHARGING_TRIGGER_BASE_FACTOR *
      DELAYED_CHARGING_TRIGGER_MARGIN_FACTOR,
  );
  const triggerTime = new Date(
    input.lowPriceMarkerTime.getTime() - triggerLeadTimeMinutes * 60_000,
  );

  return {
    availability:
      markerSignal.predictedSolarW === null ? "partial" : baseAvailability,
    breakEvenTrace: [],
    delayedChargingDetails: serializeDelayedChargingDetails({
      activationMode,
      currentSocBasisPercent: input.currentSocBasisPercent,
      effectiveFillPowerW,
      energyToFullWh,
      expectedHouseLoadAtMarkerW: markerSignal.expectedHouseLoadW,
      expectedNetSolarFillPowerW,
      lowestPrice,
      lowPriceMarkerTime: input.lowPriceMarkerTime,
      predictedSolarAtMarkerW: markerSignal.predictedSolarW,
      targetChargePercent: 100,
      timeToFullMinutes,
      triggerLeadTimeMinutes,
    }),
    effectiveDischargePowerW: null,
    energyBuckets: [],
    estimatedRemainingEnergyWh: energyToFullWh,
    estimatedReservePercentAtTargetTime: 100,
    estimatedTargetPercent: 100,
    expectedHouseLoadWh: 0,
    historyStats,
    predictedSolarGenerationWh: 0,
    reasoning: "expected net solar fill power at the low-price marker",
    requiredDischargeMinutes: null,
    resolvedManualState: null,
    skipReason: null,
    startTime: triggerTime.toISOString(),
    startTimeBasisSocPercent: input.currentSocBasisPercent,
    targetTime: input.lowPriceMarkerTime.toISOString(),
    targetTimeSignal: {
      expectedHouseLoadW: markerSignal.expectedHouseLoadW,
      predictedSolarW: markerSignal.predictedSolarW,
      recoveryThresholdW: markerSignal.recoveryThresholdW,
    },
    warning: null,
    windowKind: "general",
  };
}

function buildIntervalEnergyEstimate(input: {
  integrationEnd: Date;
  integrationStart: Date;
  loadProfile: LoadProfile;
  mode: "load-minus-solar" | "solar-minus-load";
  periodHours: number;
  predictedSeries: PredictedPoint[];
}): IntervalEnergyEstimate {
  const forecastPeriods = input.predictedSeries
    .map((point) => {
      const overlapHours = resolveIntervalOverlapHours({
        intervalEnd: input.integrationEnd,
        intervalStart: input.integrationStart,
        periodHours: input.periodHours,
        periodStart: point.periodStart,
      });

      if (overlapHours <= 0) {
        return null;
      }

      return {
        overlapHours,
        periodStart: point.periodStart,
        predictedPowerW:
          typeof point.value === "number" ? Math.max(0, point.value) : 0,
      };
    })
    .filter(
      (
        point,
      ): point is {
        overlapHours: number;
        periodStart: string;
        predictedPowerW: number;
      } => point !== null,
    );
  let cumulativeExpectedHouseLoadWh = 0;
  let cumulativePredictedSolarWh = 0;
  const energyBuckets = forecastPeriods.map((point) => {
    const durationMinutes = Math.round(point.overlapHours * 60);
    const bucketExpectedHouseLoadWh = round2(
      resolveExpectedHouseLoadWh(
        point.periodStart,
        input.loadProfile,
        point.overlapHours,
      ),
    );
    const bucketPredictedSolarWh = round2(
      point.predictedPowerW * point.overlapHours,
    );
    cumulativeExpectedHouseLoadWh = round2(
      cumulativeExpectedHouseLoadWh + bucketExpectedHouseLoadWh,
    );
    cumulativePredictedSolarWh = round2(
      cumulativePredictedSolarWh + bucketPredictedSolarWh,
    );
    const cumulativeNetBatteryEnergyNeededWh = round2(
      input.mode === "solar-minus-load"
        ? Math.max(
            0,
            cumulativePredictedSolarWh - cumulativeExpectedHouseLoadWh,
          )
        : Math.max(
            0,
            cumulativeExpectedHouseLoadWh - cumulativePredictedSolarWh,
          ),
    );

    return {
      time: point.periodStart,
      durationMinutes,
      expectedHouseLoadWh: bucketExpectedHouseLoadWh,
      predictedSolarWh: bucketPredictedSolarWh,
      netBatteryEnergyNeededWh: round2(
        input.mode === "solar-minus-load"
          ? Math.max(0, bucketPredictedSolarWh - bucketExpectedHouseLoadWh)
          : Math.max(0, bucketExpectedHouseLoadWh - bucketPredictedSolarWh),
      ),
      cumulativeExpectedHouseLoadWh,
      cumulativePredictedSolarWh,
      cumulativeNetBatteryEnergyNeededWh,
    };
  });
  const lastEnergyBucket = energyBuckets[energyBuckets.length - 1] ?? null;

  return {
    energyBuckets,
    estimatedRemainingEnergyWh:
      lastEnergyBucket?.cumulativeNetBatteryEnergyNeededWh ?? 0,
    expectedHouseLoadWh: lastEnergyBucket?.cumulativeExpectedHouseLoadWh ?? 0,
    predictedSolarGenerationWh:
      lastEnergyBucket?.cumulativePredictedSolarWh ?? 0,
  };
}

function resolvePriceAtTime(
  samples: DynamicPriceSampleRecord[],
  targetTime: Date,
): number | null {
  for (const sample of samples) {
    const sampleTime = new Date(sample.periodStart);

    if (Number.isNaN(sampleTime.getTime())) {
      continue;
    }

    if (sampleTime.getTime() === targetTime.getTime()) {
      return sample.importPrice;
    }
  }

  return null;
}

function resolveDelayedChargingMarkerSignal(input: {
  loadProfile: LoadProfile;
  minimumSolarSurplusW: number;
  predictedSeries: PredictedPoint[];
  targetTime: Date;
}): DelayedChargingMarkerSignal {
  const expectedHouseLoadW = resolveExpectedSiteLoadW(
    input.targetTime,
    input.loadProfile,
  );
  const predictedSolarW = getPredictedSolarPowerAtOrAfter({
    targetTime: input.targetTime,
    predictedSeries: input.predictedSeries,
  });

  return {
    expectedHouseLoadW,
    predictedSolarW,
    recoveryThresholdW: expectedHouseLoadW + input.minimumSolarSurplusW,
  };
}

function resolveDelayedChargingMarkerEligibility(input: {
  loadProfile: LoadProfile;
  lowPriceMarkerTime: Date | null;
  predictedSeries: PredictedPoint[];
}): DelayedChargingLowPriceMarkerEligibility {
  if (input.lowPriceMarkerTime === null) {
    return {
      eligible: false,
      expectedHouseLoadW: 0,
      expectedNetSolarFillPowerW: 0,
      lowPriceMarkerTime: null,
      predictedSolarW: null,
    };
  }

  const markerSignal = resolveDelayedChargingMarkerSignal({
    loadProfile: input.loadProfile,
    minimumSolarSurplusW: MIN_SOLAR_SURPLUS_W,
    predictedSeries: input.predictedSeries,
    targetTime: input.lowPriceMarkerTime,
  });
  const expectedNetSolarFillPowerW = round2(
    Math.max(0, markerSignal.predictedSolarW ?? 0) -
      markerSignal.expectedHouseLoadW,
  );

  return {
    eligible:
      input.loadProfile.expectedLoadBySlot.size > 0 &&
      markerSignal.predictedSolarW !== null &&
      markerSignal.predictedSolarW > markerSignal.expectedHouseLoadW,
    expectedHouseLoadW: markerSignal.expectedHouseLoadW,
    expectedNetSolarFillPowerW,
    lowPriceMarkerTime: input.lowPriceMarkerTime,
    predictedSolarW: markerSignal.predictedSolarW,
  };
}

function resolveExpectedFullAt(input: {
  capacityWh: number;
  chargeStartEnergyWh: number;
  energyBuckets: EnergyBucket[];
}): Date | null {
  if (input.chargeStartEnergyWh >= input.capacityWh) {
    const firstBucket = input.energyBuckets[0];

    return firstBucket ? new Date(firstBucket.time) : null;
  }

  let priorCumulativeSurplusWh = 0;

  for (const bucket of input.energyBuckets) {
    const currentEnergyWh =
      input.chargeStartEnergyWh + bucket.cumulativeNetBatteryEnergyNeededWh;

    if (currentEnergyWh < input.capacityWh) {
      priorCumulativeSurplusWh = bucket.cumulativeNetBatteryEnergyNeededWh;
      continue;
    }

    const bucketSurplusWh = Math.max(
      0,
      bucket.cumulativeNetBatteryEnergyNeededWh - priorCumulativeSurplusWh,
    );
    const remainingWh = Math.max(
      0,
      input.capacityWh - input.chargeStartEnergyWh - priorCumulativeSurplusWh,
    );
    const fraction = bucketSurplusWh > 0 ? remainingWh / bucketSurplusWh : 1;
    const bucketStart = new Date(bucket.time);

    if (Number.isNaN(bucketStart.getTime())) {
      return null;
    }

    return new Date(
      bucketStart.getTime() +
        Math.min(1, Math.max(0, fraction)) * bucket.durationMinutes * 60_000,
    );
  }

  return null;
}

function resolveDelayedChargingSocBasis(input: {
  battery: BatteryRecord;
  batteryPowerSamples: BatteryPowerSampleRecord[];
  now: Date;
  sampleSocPercent: number | null;
}): { socPercent: number; time: Date } | null {
  if (input.sampleSocPercent !== null) {
    return { socPercent: input.sampleSocPercent, time: input.now };
  }

  const samples = input.batteryPowerSamples
    .filter(
      (sample) =>
        sample.batteryId === input.battery.id &&
        sample.socPercent !== null &&
        new Date(sample.periodStart).getTime() <= input.now.getTime(),
    )
    .sort(
      (left, right) =>
        new Date(right.periodStart).getTime() -
        new Date(left.periodStart).getTime(),
    );

  for (const sample of samples) {
    const time = new Date(sample.periodStart);

    if (Number.isNaN(time.getTime()) || sample.socPercent === null) {
      continue;
    }

    return { socPercent: sample.socPercent, time };
  }

  return null;
}

function serializeDelayedChargingDetails(input: {
  activationMode: "charging" | "self-consumption";
  currentSocBasisPercent: number;
  effectiveFillPowerW: number;
  energyToFullWh: number;
  expectedHouseLoadAtMarkerW: number;
  expectedNetSolarFillPowerW: number;
  lowestPrice: number;
  lowPriceMarkerTime: Date;
  predictedSolarAtMarkerW: number | null;
  targetChargePercent: number;
  timeToFullMinutes: number;
  triggerLeadTimeMinutes: number;
}): DynamicPriceTargetEstimate["delayedChargingDetails"] {
  return {
    activationMode: input.activationMode,
    currentSocBasisPercent: input.currentSocBasisPercent,
    effectiveFillPowerW: input.effectiveFillPowerW,
    energyToFullWh: round2(input.energyToFullWh),
    expectedHouseLoadAtMarkerW: input.expectedHouseLoadAtMarkerW,
    expectedNetSolarFillPowerW: input.expectedNetSolarFillPowerW,
    lowestPrice: input.lowestPrice,
    lowPriceMarkerTime: input.lowPriceMarkerTime.toISOString(),
    predictedSolarAtMarkerW: input.predictedSolarAtMarkerW,
    targetChargePercent: input.targetChargePercent,
    timeToFullMinutes: input.timeToFullMinutes,
    triggerLeadTimeMinutes: input.triggerLeadTimeMinutes,
    triggerMarginFactor: DELAYED_CHARGING_TRIGGER_MARGIN_FACTOR,
  };
}

function resolveTargetTime(input: {
  dynamicPriceSamples: DynamicPriceSampleRecord[];
  item: BatteryStrategyPlanItem;
  items: BatteryStrategyPlanItem[];
  lowPriceMarkerTime: Date | null;
  now: Date;
  solarRecoveryTime: Date | null;
  windowKind: DynamicPriceTargetEstimate["windowKind"];
}): Date | null {
  const nextScheduleBoundary = getNextScheduleBoundary(input);

  if (input.item.targetMethod === "end-time" && input.item.targetEndTime) {
    const endAt = new Date(input.now);
    const [hoursPart, minutesPart] = input.item.targetEndTime.split(":");
    endAt.setHours(Number(hoursPart ?? "0"), Number(minutesPart ?? "0"), 0, 0);

    if (endAt.getTime() <= input.now.getTime()) {
      endAt.setDate(endAt.getDate() + 1);
    }

    return endAt;
  }

  if (input.item.triggerKind === BatteryStrategyTriggerKind.ExportSurplus) {
    if (input.windowKind === "evening-export-surplus") {
      return input.solarRecoveryTime ?? nextMorningFallback(input.now);
    }

    return (
      input.solarRecoveryTime ??
      nextScheduleBoundary ??
      todayNoonOrNext(input.now)
    );
  }

  if (isDelayedChargingAutoDischargeItem(input.item)) {
    return input.lowPriceMarkerTime;
  }

  if (input.item.triggerKind === BatteryStrategyTriggerKind.DelayedCharging) {
    return nextScheduleBoundary ?? endOfDay(input.now);
  }

  return nextScheduleBoundary ?? endOfDay(input.now);
}

function getNextScheduleBoundary(input: {
  dynamicPriceSamples: DynamicPriceSampleRecord[];
  item: BatteryStrategyPlanItem;
  items: BatteryStrategyPlanItem[];
  now: Date;
}): Date | null {
  const currentIndex = input.items.findIndex(
    (candidate) => candidate.id === input.item.id,
  );
  const laterItems =
    currentIndex === -1 ? [] : input.items.slice(currentIndex + 1);

  for (const candidate of laterItems) {
    const nextAt = getNextStrategyTriggerAt({
      item: candidate,
      now: input.now,
      ...(input.dynamicPriceSamples.length > 0
        ? { dynamicPriceSamples: input.dynamicPriceSamples }
        : {}),
    });

    if (nextAt !== null && nextAt.getTime() > input.now.getTime()) {
      return nextAt;
    }
  }

  return null;
}

function resolveExpectedHouseLoadWh(
  periodStart: string,
  loadProfile: LoadProfile,
  overlapHours: number,
): number {
  return resolveExpectedSiteLoadW(periodStart, loadProfile) * overlapHours;
}

function resolveIntervalOverlapHours(input: {
  intervalEnd: Date;
  intervalStart: Date;
  periodHours: number;
  periodStart: string;
}): number {
  const periodStart = new Date(input.periodStart);

  if (Number.isNaN(periodStart.getTime())) {
    return 0;
  }

  const periodEnd = new Date(
    periodStart.getTime() + input.periodHours * 3_600_000,
  );
  const overlapStartMs = Math.max(
    periodStart.getTime(),
    input.intervalStart.getTime(),
  );
  const overlapEndMs = Math.min(
    periodEnd.getTime(),
    input.intervalEnd.getTime(),
  );

  if (overlapEndMs <= overlapStartMs) {
    return 0;
  }

  return (overlapEndMs - overlapStartMs) / 3_600_000;
}

function getFallbackTargetPercent(input: {
  battery: BatteryRecord;
  item: BatteryStrategyPlanItem;
}): number {
  if (input.item.manualState === "charging") {
    return 100;
  }

  if (input.item.strategyMode === "self-consumption") {
    return input.battery.minimumDischargePercent;
  }

  return input.battery.minimumDischargePercent;
}

function getFallbackTargetTime(input: {
  dynamicPriceSamples: DynamicPriceSampleRecord[];
  item: BatteryStrategyPlanItem;
  items: BatteryStrategyPlanItem[];
  now: Date;
}): string | null {
  return (
    getNextScheduleBoundary(input)?.toISOString() ??
    endOfDay(input.now).toISOString()
  );
}

function buildReasoning(input: {
  availability: DynamicPriceTargetEstimate["availability"];
  expectedLoadBySlot: Map<string, number>;
  predictedSolarGenerationWh: number;
  solarRecoveryTime: Date | null;
}): string {
  const parts = [] as string[];

  if (input.solarRecoveryTime !== null) {
    parts.push("expected demand until solar recovery");
  } else {
    parts.push("recent site usage");
  }

  if (input.expectedLoadBySlot.size > 0) {
    parts.push("recent history");
  }

  if (input.predictedSolarGenerationWh > 0) {
    parts.push(
      input.solarRecoveryTime === null
        ? "predicted solar contribution"
        : "predicted solar recovery",
    );
  }

  if (input.availability !== "full") {
    parts.push("partial data");
  }

  return parts.join(", ");
}

function shouldUseDynamicReserveFloor(item: BatteryStrategyPlanItem): boolean {
  return item.triggerKind === BatteryStrategyTriggerKind.ExportSurplus;
}

function resolveDynamicEstimateManualState(input: {
  item: BatteryStrategyPlanItem;
  estimatedTargetPercent?: number | null;
  sampleSocPercent?: number | null;
}): BatteryStrategyPlanItem["manualState"] {
  if (!isDelayedChargingAutoDischargeItem(input.item)) {
    return input.item.manualState;
  }

  return typeof input.estimatedTargetPercent === "number" &&
    input.sampleSocPercent !== null &&
    input.sampleSocPercent !== undefined &&
    input.sampleSocPercent <= input.estimatedTargetPercent
    ? "idle"
    : "discharging";
}

function getWindowKind(
  item: BatteryStrategyPlanItem,
  now: Date,
): DynamicPriceTargetEstimate["windowKind"] {
  if (item.triggerKind !== BatteryStrategyTriggerKind.ExportSurplus) {
    return "general";
  }

  return now.getHours() >= 15
    ? "evening-export-surplus"
    : "morning-export-surplus";
}

function resolvePeriodHours(samples: SolarForecastSampleRecord[]): number {
  if (samples.length < 2) {
    return DEFAULT_PERIOD_MINUTES / 60;
  }

  const firstMs = new Date(samples[0]?.periodStart ?? "").getTime();
  const secondMs = new Date(samples[1]?.periodStart ?? "").getTime();

  if (Number.isNaN(firstMs) || Number.isNaN(secondMs) || secondMs <= firstMs) {
    return DEFAULT_PERIOD_MINUTES / 60;
  }

  return (secondMs - firstMs) / 3_600_000;
}

function clampPercent(value: number, minimum: number): number {
  return Math.max(minimum, Math.min(100, value));
}

function round2(value: number): number {
  return Number(value.toFixed(2));
}

function formatNullablePercent(value: number | null): string {
  return value === null ? "unknown" : `${round2(value)}%`;
}

function formatNullableImportShortageTimestamp(value: string | null): string {
  if (value === null) {
    return "unknown";
  }

  const date = new Date(value);

  return Number.isNaN(date.getTime())
    ? value
    : formatImportShortageTimestamp(date);
}

function formatNullableImportShortageDate(value: Date | null): string {
  return value === null ? "unknown" : formatImportShortageTimestamp(value);
}

function formatImportShortageTimestamp(date: Date): string {
  return `${date.getFullYear()}-${formatImportShortageTimePart(
    date.getMonth() + 1,
  )}-${formatImportShortageTimePart(date.getDate())} ${formatImportShortageTimePart(date.getHours())}:${formatImportShortageTimePart(date.getMinutes())}`;
}

function formatLocalDayKey(date: Date): string {
  return `${date.getFullYear()}-${formatImportShortageTimePart(
    date.getMonth() + 1,
  )}-${formatImportShortageTimePart(date.getDate())}`;
}

function formatImportShortageTimePart(value: number): string {
  return String(value).padStart(2, "0");
}

function formatWhAsKwh(value: number): string {
  return `${round2(value / 1000)}kWh`;
}

function endOfDay(now: Date): Date {
  const end = new Date(now);
  end.setHours(23, 59, 59, 999);
  return end;
}

function endOfNextDay(now: Date): Date {
  const end = endOfDay(now);
  end.setDate(end.getDate() + 1);
  return end;
}

function todayNoonOrNext(now: Date): Date {
  const noon = new Date(now);
  noon.setHours(12, 0, 0, 0);

  if (noon.getTime() > now.getTime()) {
    return noon;
  }

  noon.setDate(noon.getDate() + 1);
  return noon;
}

function nextMorningFallback(now: Date): Date {
  const fallback = new Date(now);
  fallback.setDate(fallback.getDate() + 1);
  fallback.setHours(8, 30, 0, 0);
  return fallback;
}

function startOfNextDay(now: Date): Date {
  const start = new Date(now);
  start.setDate(start.getDate() + 1);
  start.setHours(0, 0, 0, 0);
  return start;
}
