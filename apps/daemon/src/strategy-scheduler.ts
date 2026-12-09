import {
  BatteryStrategyTriggerKind,
  DYNAMIC_PRICE_TARGET_PERIOD_MINUTES,
  PRICE_SELECTION_WINDOW_MS,
  findPriceSelections,
  isBatteryStrategyPriceTrigger,
  isDelayedChargingAutoDischargeItem,
  resolveActiveManualState,
} from "@emsd/core";
import type {
  BatteryRecord,
  BatteryStrategyPlanItem,
  BatteryStrategyRuntimeRecord,
  DynamicPriceSampleRecord,
  NormalizedBatteryInfo,
} from "@emsd/core";

const PRICE_TRIGGER_ELIGIBILITY_WINDOW_MS = 30 * 60 * 1000;
const DELAYED_CHARGE_MAX_SOC_PERCENT = 100;

const AUTOMATIC_ACTION_MAX_DURATION_MS = 2 * 60 * 60_000;
const AUTOMATIC_ACTION_CONFIRMATION_MS = 2 * 60_000;
const AUTOMATIC_ACTION_MIN_STALL_MS = 10 * 60_000;
const AUTOMATIC_ACTION_PROGRESS_PERCENT = 1;
const PRICE_BUCKET_MS = DYNAMIC_PRICE_TARGET_PERIOD_MINUTES * 60_000;

export function getProjectedEconomicActionKind(
  item: BatteryStrategyPlanItem,
): "charge" | "discharge" | null {
  if (item.targetMethod !== "auto") return null;
  if (item.triggerKind === BatteryStrategyTriggerKind.ImportShortage)
    return "charge";
  if (item.triggerKind === BatteryStrategyTriggerKind.ExportSurplus)
    return "discharge";
  return null;
}

export function getProjectedEconomicActionExpiry(
  item: BatteryStrategyPlanItem,
  markerAt: Date,
  now: Date,
): Date | null {
  if (
    !getProjectedEconomicActionKind(item) ||
    markerAt.getTime() > now.getTime()
  )
    return null;
  const expiry = getAutomaticActionExpiry({
    item,
    now,
    markerAt,
    prepHandoffAt: null,
  });
  return expiry && expiry.getTime() > now.getTime() ? expiry : null;
}

export function getAutomaticActionExpiry(input: {
  item: BatteryStrategyPlanItem;
  now: Date;
  markerAt: Date;
  prepHandoffAt: Date | null;
}): Date | null {
  const { item, now, markerAt, prepHandoffAt } = input;
  const maxEnd = now.getTime() + AUTOMATIC_ACTION_MAX_DURATION_MS;
  if (isDelayedChargePrepItem(item)) {
    return prepHandoffAt === null
      ? null
      : new Date(Math.min(maxEnd, prepHandoffAt.getTime()));
  }
  if (!isBatteryStrategyPriceTrigger(item.triggerKind)) {
    return null;
  }
  return new Date(
    isDelayedChargingAutoDischargeItem(item)
      ? maxEnd
      : Math.min(maxEnd, markerAt.getTime() + PRICE_BUCKET_MS),
  );
}

export function getAutomaticActionStopReason(input: {
  battery: BatteryRecord;
  item: BatteryStrategyPlanItem | null;
  now: Date;
  sample: NormalizedBatteryInfo | null;
}): string | null {
  const { battery, item, now, sample } = input;
  const runtime = battery.strategyRuntime;
  if (runtime.pendingAutomaticWriteItemId) {
    return "automatic device write was not committed";
  }
  if (!runtime.activeItemId) {
    return null;
  }
  if (!item?.enabled) {
    return "active plan item was removed or disabled";
  }
  if (
    !isBatteryStrategyPriceTrigger(item.triggerKind) &&
    !isDelayedChargePrepItem(item)
  ) {
    return null;
  }
  const expiry = Date.parse(runtime.activeExpiresAt ?? "");
  if (!Number.isFinite(expiry) || expiry <= now.getTime()) {
    return "automatic action deadline elapsed or missing";
  }
  const startedAt = Date.parse(runtime.activeStartedAt ?? "");
  if (!Number.isFinite(startedAt)) {
    return "automatic action start time missing";
  }
  if (
    battery.strategyMode === "manual" &&
    (battery.manualState === "charging" ||
      battery.manualState === "discharging") &&
    !runtime.activeObservedAt &&
    now.getTime() - startedAt >= AUTOMATIC_ACTION_CONFIRMATION_MS &&
    sample?.status !== battery.manualState
  ) {
    return "automatic action did not produce the requested power direction";
  }
  return null;
}

export function getAutomaticActionProgress(input: {
  battery: BatteryRecord;
  item: BatteryStrategyPlanItem;
  runtime: BatteryStrategyRuntimeRecord;
  sample: NormalizedBatteryInfo;
  now: Date;
}):
  | { status: "progress"; progressAt: string; socPercent: number }
  | { status: "stalled" }
  | null {
  const { battery, item, runtime, now, sample } = input;
  if (
    !isBatteryStrategyPriceTrigger(item.triggerKind) ||
    battery.strategyMode !== "manual" ||
    (battery.manualState !== "charging" &&
      battery.manualState !== "discharging") ||
    !runtime.activeObservedAt
  ) {
    return null;
  }

  const anchorSoc =
    runtime.activeProgressSocPercent ?? runtime.activeStartSocPercent;
  const soc = sample.socPercent;
  const direction = battery.manualState === "charging" ? 1 : -1;
  if (
    typeof soc === "number" &&
    Number.isFinite(soc) &&
    soc >= 0 &&
    soc <= 100 &&
    (anchorSoc === null ||
      (soc - anchorSoc) * direction >= AUTOMATIC_ACTION_PROGRESS_PERCENT)
  ) {
    return {
      status: "progress",
      progressAt: now.toISOString(),
      socPercent: soc,
    };
  }

  // Whole-percent telemetry can legitimately stay flat at low power; allow
  // twice the nominal time to move one point, with a ten-minute minimum.
  const powerW = battery.manualPowerW;
  const capacityWh = sample.capacityWh;
  const nominalWaitMs =
    powerW && powerW > 0 && capacityWh && capacityWh > 0
      ? ((2 * ((capacityWh * AUTOMATIC_ACTION_PROGRESS_PERCENT) / 100)) /
          powerW) *
        3_600_000
      : 0;
  const lastProgressAt =
    runtime.activeLastProgressAt ?? runtime.activeObservedAt;
  if (
    now.getTime() - Date.parse(lastProgressAt) >=
    Math.max(AUTOMATIC_ACTION_MIN_STALL_MS, nominalWaitMs)
  ) {
    return { status: "stalled" };
  }

  if (anchorSoc !== null && runtime.activeProgressSocPercent == null) {
    return {
      status: "progress",
      progressAt: lastProgressAt,
      socPercent: anchorSoc,
    };
  }
  return null;
}

export function formatDaemonLogTimestamp(date: Date = new Date()): string {
  return `${formatLocalDate(date)} ${formatLocalTime(date)}`;
}

export function getDaemonTimeZoneLabel(date: Date = new Date()): string {
  void date;
  return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "local";
}

export function isItemAlreadyTriggeredToday(input: {
  runtime: BatteryStrategyRuntimeRecord;
  itemId: string;
  triggerAt: Date;
}): boolean {
  const lastTriggeredAt = input.runtime.lastTriggeredAtByItemId[input.itemId];
  const recordedAt =
    input.runtime.lastTriggeredRecordedAtByItemId?.[input.itemId];

  if (typeof lastTriggeredAt !== "string") {
    return false;
  }

  const lastMarker = new Date(lastTriggeredAt);
  // Older runtimes used the final millisecond of the local day as a
  // suppression sentinel. It was never a real price or daily marker.
  if (
    lastMarker.getHours() === 23 &&
    lastMarker.getMinutes() === 59 &&
    lastMarker.getSeconds() === 59 &&
    lastMarker.getMilliseconds() === 999
  ) {
    return false;
  }
  const lastTriggerTime = lastMarker.getTime();
  const triggerTime = input.triggerAt.getTime();

  // An exact marker match is already handled, even if charging began on
  // the previous local day. Preserve the local-day check for other entries.
  if (!recordedAt || lastTriggerTime === triggerTime) {
    return lastTriggerTime >= triggerTime;
  }

  const recordedDate = new Date(recordedAt);
  const triggerDate = input.triggerAt;

  if (
    !Number.isNaN(recordedDate.getTime()) &&
    formatLocalDate(recordedDate) !== formatLocalDate(triggerDate)
  ) {
    return false;
  }

  return lastTriggerTime >= triggerTime;
}

export function getStrategyRuntimeTriggerAt(input: {
  item: BatteryStrategyPlanItem;
  targetTime?: string | null;
  triggerAt: Date;
}): Date {
  if (
    input.item.triggerKind !== BatteryStrategyTriggerKind.ImportShortage &&
    !isDelayedChargingAutoDischargeItem(input.item)
  ) {
    return input.triggerAt;
  }

  if (!input.targetTime) {
    return input.triggerAt;
  }

  const targetAt = new Date(input.targetTime);

  return Number.isNaN(targetAt.getTime()) ? input.triggerAt : targetAt;
}

export function getDelayedChargeHighSocSkipReason(input: {
  currentSocPercent: number | null;
  itemDescription: string;
}): string | null {
  if (
    input.currentSocPercent === null ||
    input.currentSocPercent < DELAYED_CHARGE_MAX_SOC_PERCENT
  ) {
    return null;
  }

  return `skipped: current charge is already ${input.currentSocPercent}% for ${input.itemDescription}`;
}

export function shouldCompleteScheduledItem(input: {
  battery: BatteryRecord;
  item: BatteryStrategyPlanItem;
  now: Date;
  runtime: BatteryStrategyRuntimeRecord;
  sample: NormalizedBatteryInfo;
}): boolean {
  return getScheduledItemCompletion(input) !== null;
}

export interface ScheduledItemCompletion {
  reason:
    | "missing-start-time"
    | "duration-elapsed"
    | "end-time-reached"
    | "idle-target-reached"
    | "self-consumption-target-reached"
    | "charge-target-reached"
    | "discharge-target-reached";
  nowAt: string;
  observedAt: string | null;
  startedAt: string | null;
  state: BatteryStrategyPlanItem["manualState"];
  status: NormalizedBatteryInfo["status"];
  socPercent: number | null;
  targetDurationMinutes?: number | null;
  targetSoc?: number;
  endAt?: string;
}

export function getScheduledItemCompletion(input: {
  battery: BatteryRecord;
  item: BatteryStrategyPlanItem;
  now: Date;
  runtime: BatteryStrategyRuntimeRecord;
  sample: NormalizedBatteryInfo;
}): ScheduledItemCompletion | null {
  const { battery, item, now, runtime, sample } = input;

  if (isDelayedChargePrepItem(item)) {
    return null;
  }

  const startedAt = runtime.activeStartedAt;
  const activeManualState = resolveActiveManualState({
    fallbackManualState: item.manualState,
    resolvedManualState: runtime.activeResolvedManualState,
    targetMethod: item.targetMethod,
  });
  const activeTargetSoc = runtime.activeTargetSocPercent;

  if (!startedAt) {
    return {
      reason: "missing-start-time",
      nowAt: now.toISOString(),
      observedAt: runtime.activeObservedAt,
      startedAt: null,
      state: activeManualState,
      status: sample.status,
      socPercent: sample.socPercent,
    };
  }

  if (item.targetMethod === "duration") {
    if (item.targetDurationMinutes === null) {
      return {
        reason: "duration-elapsed",
        nowAt: now.toISOString(),
        observedAt: runtime.activeObservedAt,
        startedAt,
        state: activeManualState,
        status: sample.status,
        socPercent: sample.socPercent,
        targetDurationMinutes: null,
      };
    }

    return now.getTime() >=
      new Date(startedAt).getTime() + item.targetDurationMinutes * 60000
      ? {
          reason: "duration-elapsed",
          nowAt: now.toISOString(),
          observedAt: runtime.activeObservedAt,
          startedAt,
          state: activeManualState,
          status: sample.status,
          socPercent: sample.socPercent,
          targetDurationMinutes: item.targetDurationMinutes,
        }
      : null;
  }

  if (item.targetMethod === "end-time") {
    const endAt = getScheduledEndAt(item, startedAt);

    if (endAt === null) {
      return {
        reason: "end-time-reached",
        nowAt: now.toISOString(),
        observedAt: runtime.activeObservedAt,
        startedAt,
        state: activeManualState,
        status: sample.status,
        socPercent: sample.socPercent,
      };
    }

    return now.getTime() >= endAt.getTime()
      ? {
          reason: "end-time-reached",
          nowAt: now.toISOString(),
          observedAt: runtime.activeObservedAt,
          startedAt,
          state: activeManualState,
          status: sample.status,
          socPercent: sample.socPercent,
          endAt: endAt.toISOString(),
        }
      : null;
  }

  if (item.strategyMode === "manual" && activeManualState === "charging") {
    const targetSoc = activeTargetSoc ?? item.manualChargeTargetSoc ?? 100;

    if (sample.socPercent !== null && sample.socPercent >= targetSoc) {
      return {
        reason: "charge-target-reached",
        nowAt: now.toISOString(),
        observedAt: runtime.activeObservedAt,
        startedAt,
        state: activeManualState,
        status: sample.status,
        socPercent: sample.socPercent,
        targetSoc,
      };
    }

    return null;
  }

  if (item.strategyMode === "manual" && activeManualState === "discharging") {
    const targetSoc =
      activeTargetSoc ??
      item.manualDischargeTargetSoc ??
      battery.minimumDischargePercent;

    if (sample.socPercent !== null && sample.socPercent <= targetSoc) {
      return {
        reason: "discharge-target-reached",
        nowAt: now.toISOString(),
        observedAt: runtime.activeObservedAt,
        startedAt,
        state: activeManualState,
        status: sample.status,
        socPercent: sample.socPercent,
        targetSoc,
      };
    }

    return null;
  }

  if (item.strategyMode === "manual" && activeManualState === "idle") {
    const targetSoc =
      activeTargetSoc ??
      item.manualTargetSoc ??
      battery.minimumDischargePercent;

    if (sample.socPercent !== null && sample.socPercent <= targetSoc) {
      return {
        reason: "idle-target-reached",
        nowAt: now.toISOString(),
        observedAt: runtime.activeObservedAt,
        startedAt,
        state: activeManualState,
        status: sample.status,
        socPercent: sample.socPercent,
        targetSoc,
      };
    }

    return null;
  }

  if (item.strategyMode === "self-consumption") {
    const targetSoc = activeTargetSoc ?? item.manualTargetSoc;

    if (targetSoc === null || sample.socPercent === null) {
      return null;
    }

    const startSoc = runtime.activeStartSocPercent;
    const reachedTarget =
      startSoc !== null
        ? startSoc <= targetSoc
          ? sample.socPercent >= targetSoc
          : sample.socPercent <= targetSoc
        : sample.socPercent === targetSoc;

    if (!reachedTarget) {
      return null;
    }

    return {
      reason: "self-consumption-target-reached",
      nowAt: now.toISOString(),
      observedAt: runtime.activeObservedAt,
      startedAt,
      state: activeManualState,
      status: sample.status,
      socPercent: sample.socPercent,
      targetSoc,
    };
  }

  return null;
}

export function formatScheduledItemCompletion(
  completion: ScheduledItemCompletion,
): string {
  const parts = [
    `reason=${completion.reason}`,
    `state=${completion.state ?? "none"}`,
    `status=${completion.status}`,
    `soc=${formatNullableNumber(completion.socPercent)}`,
  ];

  if (completion.targetSoc !== undefined) {
    parts.push(`targetSoc=${formatNullableNumber(completion.targetSoc)}`);
  }

  if (completion.targetDurationMinutes !== undefined) {
    parts.push(
      `duration=${completion.targetDurationMinutes === null ? "none" : `${completion.targetDurationMinutes}m`}`,
    );
  }

  if (completion.startedAt !== null) {
    parts.push(`startedAt=${completion.startedAt}`);
  }

  if (completion.observedAt !== null) {
    parts.push(`observedAt=${completion.observedAt}`);
  }

  if (completion.endAt !== undefined) {
    parts.push(`endAt=${completion.endAt}`);
  }

  parts.push(`nowAt=${completion.nowAt}`);

  return parts.join(" ");
}

export function shouldSkipScheduledItem(
  item: BatteryStrategyPlanItem,
  triggerAt: Date,
  now: Date,
): boolean {
  if (isDelayedChargePrepItem(item)) {
    return false;
  }

  if (
    isBatteryStrategyPriceTrigger(item.triggerKind) &&
    now.getTime() >= triggerAt.getTime() + PRICE_TRIGGER_ELIGIBILITY_WINDOW_MS
  ) {
    return true;
  }

  if (item.targetMethod === "duration") {
    return (
      item.targetDurationMinutes !== null &&
      now.getTime() >= triggerAt.getTime() + item.targetDurationMinutes * 60000
    );
  }

  if (item.targetMethod === "end-time") {
    const endAt = getScheduledEndAt(item, triggerAt.toISOString());
    return endAt !== null && now.getTime() >= endAt.getTime();
  }

  return false;
}

export function shouldSkipDelayedSocItemBecauseLaterItemIsDue(input: {
  dynamicPriceSamples?: DynamicPriceSampleRecord[];
  items: BatteryStrategyPlanItem[];
  currentIndex: number;
  currentTriggerAt: Date;
  now: Date;
  runtime: BatteryStrategyRuntimeRecord;
}): boolean {
  const currentItem = input.items[input.currentIndex];

  if (!currentItem || !isSocTargetItem(currentItem)) {
    return false;
  }

  for (const laterItem of input.items.slice(input.currentIndex + 1)) {
    const laterTriggerAt = getStrategyTriggerAt({
      item: laterItem,
      now: input.now,
      ...(input.dynamicPriceSamples
        ? { dynamicPriceSamples: input.dynamicPriceSamples }
        : {}),
    });

    if (
      laterTriggerAt === null ||
      laterTriggerAt.getTime() <= input.currentTriggerAt.getTime() ||
      input.now.getTime() < laterTriggerAt.getTime()
    ) {
      continue;
    }

    if (
      isItemAlreadyTriggeredToday({
        runtime: input.runtime,
        itemId: laterItem.id,
        triggerAt: laterTriggerAt,
      })
    ) {
      continue;
    }

    return true;
  }

  return false;
}

export function getTodayTriggerAt(
  item: BatteryStrategyPlanItem,
  now: Date,
): Date | null {
  if (
    item.kind !== "daily" ||
    item.triggerKind !== BatteryStrategyTriggerKind.DailyTime ||
    !item.startTime
  ) {
    return null;
  }

  const [hoursPart, minutesPart] = item.startTime.split(":");
  const triggerAt = new Date(now);
  triggerAt.setHours(
    Number(hoursPart ?? "0"),
    Number(minutesPart ?? "0"),
    0,
    0,
  );
  return triggerAt;
}

export function getStrategyTriggerAt(input: {
  item: BatteryStrategyPlanItem;
  now: Date;
  dynamicPriceSamples?: DynamicPriceSampleRecord[];
}): Date | null {
  const { item, now, dynamicPriceSamples = [] } = input;

  if (item.triggerKind === BatteryStrategyTriggerKind.DailyTime) {
    return getTodayTriggerAt(item, now);
  }

  if (item.triggerKind === BatteryStrategyTriggerKind.DelayedChargePrep) {
    return getDelayedChargePrepTriggerAt({ now, dynamicPriceSamples });
  }

  if (item.triggerKind === BatteryStrategyTriggerKind.SolarProductionControl) {
    return null;
  }

  if (!isBatteryStrategyPriceTrigger(item.triggerKind)) {
    return null;
  }

  if (isDelayedChargingAutoDischargeItem(item)) {
    return getLowPriceAutoTriggerAt({ now, dynamicPriceSamples });
  }

  if (item.triggerKind === BatteryStrategyTriggerKind.ImportShortage) {
    return getImportShortageTriggerAt({
      triggerKind: item.triggerKind,
      now,
      dynamicPriceSamples,
    });
  }

  return getPriceMarkerTriggerAt({
    triggerKind: item.triggerKind,
    now,
    dynamicPriceSamples,
  });
}

export function getNextStrategyTriggerAt(input: {
  item: BatteryStrategyPlanItem;
  now: Date;
  dynamicPriceSamples?: DynamicPriceSampleRecord[];
}): Date | null {
  const { item, now, dynamicPriceSamples = [] } = input;

  if (item.triggerKind === BatteryStrategyTriggerKind.DailyTime) {
    return getTodayTriggerAt(item, now);
  }

  if (item.triggerKind === BatteryStrategyTriggerKind.DelayedChargePrep) {
    return getDelayedChargePrepTriggerAt({ now, dynamicPriceSamples });
  }

  if (item.triggerKind === BatteryStrategyTriggerKind.SolarProductionControl) {
    return null;
  }

  if (!isBatteryStrategyPriceTrigger(item.triggerKind)) {
    return null;
  }

  if (isDelayedChargingAutoDischargeItem(item)) {
    return getNextLowPriceAutoTriggerAt({ now, dynamicPriceSamples });
  }

  return getNextPriceMarkerTriggerAt({
    triggerKind: item.triggerKind,
    now,
    dynamicPriceSamples,
  });
}

export function getScheduledEndAt(
  item: BatteryStrategyPlanItem,
  startedAt: string,
): Date | null {
  if (item.targetEndTime === null) {
    return null;
  }

  const [hoursPart, minutesPart] = item.targetEndTime.split(":");
  const startDate = new Date(startedAt);
  const endAt = new Date(startDate);
  endAt.setHours(Number(hoursPart ?? "0"), Number(minutesPart ?? "0"), 0, 0);

  if (endAt.getTime() <= startDate.getTime()) {
    endAt.setDate(endAt.getDate() + 1);
  }

  return endAt;
}

export function getEconomicActionWindowEnd(now: Date): string {
  return new Date(
    (Math.floor(now.getTime() / PRICE_BUCKET_MS) + 1) * PRICE_BUCKET_MS,
  ).toISOString();
}

export function isEconomicActionWindowReserved(
  runtime: BatteryStrategyRuntimeRecord,
  now: Date,
): boolean {
  return Date.parse(runtime.economicActionWindowUntil ?? "") > now.getTime();
}

export function needsCompletionTracking(
  item: BatteryStrategyPlanItem,
): boolean {
  if (item.triggerKind === BatteryStrategyTriggerKind.SolarProductionControl) {
    return false;
  }

  if (
    isBatteryStrategyPriceTrigger(item.triggerKind) ||
    isDelayedChargePrepItem(item)
  ) {
    return true;
  }

  if (item.targetMethod === "duration" || item.targetMethod === "end-time") {
    return true;
  }

  if (item.strategyMode === "self-consumption") {
    return item.manualTargetSoc !== null;
  }

  return (
    item.strategyMode === "manual" &&
    item.manualState !== null &&
    (item.manualState === "idle" ||
      item.manualState === "charging" ||
      item.manualState === "discharging")
  );
}

export function describeStrategyPlanItem(
  item: BatteryStrategyPlanItem | null | undefined,
): string {
  if (!item) {
    return "<none>";
  }

  const parts = [
    `id=${item.id}`,
    `kind=${item.kind}`,
    `mode=${item.strategyMode}`,
  ];

  if (item.triggerKind) {
    parts.push(`trigger=${item.triggerKind}`);
  }

  if (item.startTime) {
    parts.push(`start=${item.startTime}`);
  }

  if (item.manualState) {
    parts.push(`state=${item.manualState}`);
  }

  if (item.targetMethod) {
    parts.push(`target=${item.targetMethod}`);
  }

  if (item.targetDurationMinutes !== null) {
    parts.push(`duration=${item.targetDurationMinutes}m`);
  }

  if (item.targetEndTime) {
    parts.push(`end=${item.targetEndTime}`);
  }

  if (item.manualChargeTargetSoc !== null) {
    parts.push(`chargeSoc=${item.manualChargeTargetSoc}`);
  }

  if (item.manualDischargeTargetSoc !== null) {
    parts.push(`dischargeSoc=${item.manualDischargeTargetSoc}`);
  }

  if (item.manualPowerW !== null) {
    parts.push(`powerW=${item.manualPowerW}`);
  }

  return parts.join(" ");
}

export function shouldMarkScheduledItemObserved(input: {
  item: BatteryStrategyPlanItem;
  runtime: BatteryStrategyRuntimeRecord;
  sample: NormalizedBatteryInfo;
}): boolean {
  if (
    isDelayedChargingAutoDischargeItem(input.item) &&
    input.runtime.activeResolvedManualState === null
  ) {
    return false;
  }

  const activeManualState = resolveActiveManualState({
    fallbackManualState: input.item.manualState,
    resolvedManualState: input.runtime.activeResolvedManualState,
    targetMethod: input.item.targetMethod,
  });

  if (
    input.runtime.activeObservedAt !== null ||
    !shouldWaitForObservedStart(input.item, activeManualState)
  ) {
    return false;
  }

  return (
    (activeManualState === "charging" && input.sample.status === "charging") ||
    (activeManualState === "discharging" &&
      input.sample.status === "discharging")
  );
}

export function shouldWaitForObservedStart(
  item: BatteryStrategyPlanItem,
  activeManualState: BatteryStrategyPlanItem["manualState"] = item.manualState,
): boolean {
  if (item.triggerKind === BatteryStrategyTriggerKind.SolarProductionControl) {
    return false;
  }

  return (
    item.strategyMode === "manual" &&
    (activeManualState === "charging" || activeManualState === "discharging")
  );
}

export function hasCurrentPriceInterval(
  samples: DynamicPriceSampleRecord[],
  now: Date,
): boolean {
  const active = getActiveDynamicPriceSampleAtOrBefore(samples, now);
  return (
    active !== null &&
    Number.isFinite(active.importPrice) &&
    now.getTime() - Date.parse(active.periodStart) < PRICE_BUCKET_MS
  );
}

export function getSolarProductionControlDecision(input: {
  item: BatteryStrategyPlanItem;
  now: Date;
  dynamicPriceSamples: DynamicPriceSampleRecord[];
  normalizedImportExportSpread: number | null;
}): {
  desiredEnabled: boolean;
  exportPrice: number;
  importPrice: number;
  triggerAt: Date;
  expiresAt: Date;
} | null {
  if (
    !input.item.enabled ||
    input.item.triggerKind !== BatteryStrategyTriggerKind.SolarProductionControl
  ) {
    return null;
  }

  if (
    input.normalizedImportExportSpread === null ||
    !Number.isFinite(input.normalizedImportExportSpread)
  ) {
    return null;
  }

  const activeSample = getActiveDynamicPriceSampleAtOrBefore(
    input.dynamicPriceSamples,
    input.now,
  );

  if (activeSample === null) {
    return null;
  }

  const triggerAt = new Date(activeSample.periodStart);

  const expiresAt = new Date(triggerAt.getTime() + PRICE_BUCKET_MS);
  if (
    !Number.isFinite(expiresAt.getTime()) ||
    expiresAt <= input.now ||
    !Number.isFinite(activeSample.importPrice)
  ) {
    return null;
  }

  const exportPrice =
    activeSample.importPrice - input.normalizedImportExportSpread;

  return {
    desiredEnabled: exportPrice > 0,
    exportPrice,
    importPrice: activeSample.importPrice,
    triggerAt,
    expiresAt,
  };
}

function isSocTargetItem(item: BatteryStrategyPlanItem): boolean {
  return (
    item.strategyMode === "manual" &&
    (item.manualState === "charging" || item.manualState === "discharging") &&
    (item.targetMethod === null ||
      item.targetMethod === "soc" ||
      item.targetMethod === "auto")
  );
}

function getLowPriceAutoTriggerAt(input: {
  now: Date;
  dynamicPriceSamples: DynamicPriceSampleRecord[];
}): Date | null {
  const triggerMarkers = getPriceMarkersOnOrAfterDay({
    triggerKind: BatteryStrategyTriggerKind.DelayedCharging,
    now: input.now,
    dynamicPriceSamples: input.dynamicPriceSamples,
  });
  let latestDueMarker: Date | null = null;

  for (const markerAt of triggerMarkers) {
    if (markerAt.getTime() <= input.now.getTime()) {
      latestDueMarker = markerAt;
    }
  }

  if (latestDueMarker !== null) {
    return latestDueMarker;
  }

  return triggerMarkers[0] ?? null;
}

function getNextLowPriceAutoTriggerAt(input: {
  now: Date;
  dynamicPriceSamples: DynamicPriceSampleRecord[];
}): Date | null {
  for (const markerAt of getPriceMarkersOnOrAfterDay({
    triggerKind: BatteryStrategyTriggerKind.DelayedCharging,
    now: input.now,
    dynamicPriceSamples: input.dynamicPriceSamples,
  })) {
    if (markerAt.getTime() >= input.now.getTime()) {
      return markerAt;
    }
  }

  return null;
}

function getPriceMarkerTriggerAt(input: {
  triggerKind:
    | BatteryStrategyTriggerKind.DelayedCharging
    | BatteryStrategyTriggerKind.ExportSurplus
    | BatteryStrategyTriggerKind.ImportShortage;
  now: Date;
  dynamicPriceSamples: DynamicPriceSampleRecord[];
}): Date | null {
  const todayMarkers = getPriceMarkersForToday(input);

  if (todayMarkers.length === 0) {
    return null;
  }

  let latestDueMarker: Date | null = null;

  for (const markerAt of todayMarkers) {
    if (markerAt.getTime() <= input.now.getTime()) {
      latestDueMarker = markerAt;
    }
  }

  if (latestDueMarker !== null) {
    return latestDueMarker;
  }

  return todayMarkers[0] ?? null;
}

function getImportShortageTriggerAt(input: {
  triggerKind: BatteryStrategyTriggerKind.ImportShortage;
  now: Date;
  dynamicPriceSamples: DynamicPriceSampleRecord[];
}): Date | null {
  const markers = getPriceMarkersOnOrAfterDay(input);
  let latestEligibleMarker: Date | null = null;

  for (const markerAt of markers) {
    if (markerAt.getTime() > input.now.getTime()) {
      return latestEligibleMarker ?? markerAt;
    }

    if (
      input.now.getTime() <
      markerAt.getTime() + PRICE_TRIGGER_ELIGIBILITY_WINDOW_MS
    ) {
      latestEligibleMarker = markerAt;
    }
  }

  return latestEligibleMarker;
}

export function getNextPriceMarkerTriggerAt(input: {
  triggerKind:
    | BatteryStrategyTriggerKind.DelayedCharging
    | BatteryStrategyTriggerKind.ExportSurplus
    | BatteryStrategyTriggerKind.ImportShortage;
  now: Date;
  dynamicPriceSamples: DynamicPriceSampleRecord[];
}): Date | null {
  const upcomingMarkers = isLowPriceTriggerKind(input.triggerKind)
    ? getPriceMarkersOnOrAfterDay(input)
    : getPriceMarkersForToday(input);

  for (const markerAt of upcomingMarkers) {
    if (markerAt.getTime() >= input.now.getTime()) {
      return markerAt;
    }
  }

  return null;
}

export function getLowPriceAutoTriggerAtForMarker(input: {
  dynamicPriceSamples: DynamicPriceSampleRecord[];
  markerAt: Date;
}): Date | null {
  void input.dynamicPriceSamples;
  return input.markerAt;
}

export function getPriceMarkersForToday(input: {
  triggerKind:
    | BatteryStrategyTriggerKind.DelayedCharging
    | BatteryStrategyTriggerKind.ExportSurplus
    | BatteryStrategyTriggerKind.ImportShortage;
  now: Date;
  dynamicPriceSamples: DynamicPriceSampleRecord[];
}): Date[] {
  const selections = findPriceSelections(
    input.dynamicPriceSamples.map((sample) => ({
      periodStart: sample.periodStart,
      value: sample.importPrice,
    })),
    PRICE_SELECTION_WINDOW_MS,
  );
  const markerPeriodStarts = isLowPriceTriggerKind(input.triggerKind)
    ? selections.lowest.map((point) => point.periodStart)
    : selections.highest.map((point) => point.periodStart);

  return markerPeriodStarts
    .map((periodStart) => new Date(periodStart))
    .filter(
      (markerAt) =>
        !Number.isNaN(markerAt.getTime()) &&
        formatLocalDate(markerAt) === formatLocalDate(input.now),
    )
    .sort((left, right) => left.getTime() - right.getTime());
}

function getPriceMarkersOnOrAfterDay(input: {
  triggerKind:
    | BatteryStrategyTriggerKind.DelayedCharging
    | BatteryStrategyTriggerKind.ExportSurplus
    | BatteryStrategyTriggerKind.ImportShortage;
  now: Date;
  dynamicPriceSamples: DynamicPriceSampleRecord[];
}): Date[] {
  const minimumDay = formatLocalDate(input.now);

  return getAllPriceMarkers(input).filter(
    (markerAt) => formatLocalDate(markerAt) >= minimumDay,
  );
}

function getAllPriceMarkers(input: {
  triggerKind:
    | BatteryStrategyTriggerKind.DelayedCharging
    | BatteryStrategyTriggerKind.ExportSurplus
    | BatteryStrategyTriggerKind.ImportShortage;
  dynamicPriceSamples: DynamicPriceSampleRecord[];
}): Date[] {
  const selections = findPriceSelections(
    input.dynamicPriceSamples.map((sample) => ({
      periodStart: sample.periodStart,
      value: sample.importPrice,
    })),
    PRICE_SELECTION_WINDOW_MS,
  );
  const markerPeriodStarts = isLowPriceTriggerKind(input.triggerKind)
    ? selections.lowest.map((point) => point.periodStart)
    : selections.highest.map((point) => point.periodStart);

  return markerPeriodStarts
    .map((periodStart) => new Date(periodStart))
    .filter((markerAt) => !Number.isNaN(markerAt.getTime()))
    .sort((left, right) => left.getTime() - right.getTime());
}

function isLowPriceTriggerKind(
  triggerKind: BatteryStrategyTriggerKind,
): boolean {
  return (
    triggerKind === BatteryStrategyTriggerKind.DelayedCharging ||
    triggerKind === BatteryStrategyTriggerKind.ImportShortage
  );
}

function getActiveDynamicPriceSampleAtOrBefore(
  samples: DynamicPriceSampleRecord[],
  now: Date,
): DynamicPriceSampleRecord | null {
  let activeSample: DynamicPriceSampleRecord | null = null;

  for (const sample of samples) {
    const sampleAt = new Date(sample.periodStart);

    if (Number.isNaN(sampleAt.getTime())) {
      continue;
    }

    if (sampleAt.getTime() <= now.getTime()) {
      activeSample = sample;
      continue;
    }

    break;
  }

  return activeSample;
}

export function isDelayedChargePrepItem(
  item: Pick<
    BatteryStrategyPlanItem,
    "manualState" | "strategyMode" | "targetMethod" | "triggerKind"
  >,
): boolean {
  return (
    item.strategyMode === "manual" &&
    item.manualState === "idle" &&
    item.targetMethod === "auto" &&
    item.triggerKind === BatteryStrategyTriggerKind.DelayedChargePrep
  );
}

export function getDelayedChargePrepSkipReason(input: {
  delayedChargingItemId: string;
  delayedChargingMarkerTime: string | null;
  delayedChargingSkipReason: string | null;
  delayedChargingStartTime: string | null;
  currentSocPercent: number | null;
  now: Date;
  prepItemId: string;
  runtime: BatteryStrategyRuntimeRecord;
}): string | null {
  const highSocSkipReason = getDelayedChargeHighSocSkipReason({
    currentSocPercent: input.currentSocPercent,
    itemDescription: `delayed-charge prep item ${input.prepItemId}`,
  });

  if (highSocSkipReason !== null) {
    return highSocSkipReason;
  }

  if (input.delayedChargingSkipReason !== null) {
    return input.delayedChargingSkipReason;
  }

  if (input.delayedChargingStartTime === null) {
    return `skipped: no delayed charging start resolved for delayed-charge prep item ${input.prepItemId}`;
  }

  const delayedChargingTriggerAt = new Date(input.delayedChargingStartTime);

  if (Number.isNaN(delayedChargingTriggerAt.getTime())) {
    return `skipped: invalid delayed charging start ${input.delayedChargingStartTime} for delayed-charge prep item ${input.prepItemId}`;
  }

  const delayedChargingMarkerAt = input.delayedChargingMarkerTime
    ? new Date(input.delayedChargingMarkerTime)
    : delayedChargingTriggerAt;

  if (Number.isNaN(delayedChargingMarkerAt.getTime())) {
    return `skipped: invalid delayed charging marker ${input.delayedChargingMarkerTime} for delayed-charge prep item ${input.prepItemId}`;
  }

  const delayedChargingLastTriggeredRecordedAt =
    input.runtime.lastTriggeredRecordedAtByItemId?.[
      input.delayedChargingItemId
    ];

  if (
    isItemAlreadyTriggeredToday({
      runtime: input.runtime,
      itemId: input.delayedChargingItemId,
      triggerAt: delayedChargingMarkerAt,
    })
  ) {
    const lastTriggeredAt =
      typeof delayedChargingLastTriggeredRecordedAt === "string"
        ? new Date(delayedChargingLastTriggeredRecordedAt)
        : null;
    const lastTriggeredLabel =
      lastTriggeredAt !== null && !Number.isNaN(lastTriggeredAt.getTime())
        ? formatDaemonLogTimestamp(lastTriggeredAt)
        : "an unknown time";

    return `skipped: delayed charging item ${input.delayedChargingItemId} was already marked triggered at ${lastTriggeredLabel} for marker ${formatDaemonLogTimestamp(delayedChargingMarkerAt)} while evaluating delayed-charge prep item ${input.prepItemId}`;
  }

  if (input.now.getTime() >= delayedChargingTriggerAt.getTime()) {
    return `skipped: delayed charging start ${formatDaemonLogTimestamp(delayedChargingTriggerAt)} is already due for delayed-charge prep item ${input.prepItemId}`;
  }

  return null;
}

function getDelayedChargePrepTriggerAt(input: {
  now: Date;
  dynamicPriceSamples: DynamicPriceSampleRecord[];
}): Date | null {
  const lowMarkers = getPriceMarkersOnOrAfterDay({
    triggerKind: BatteryStrategyTriggerKind.DelayedCharging,
    now: input.now,
    dynamicPriceSamples: input.dynamicPriceSamples,
  });
  const upcomingLowMarker = lowMarkers.find(
    (markerAt) => markerAt.getTime() >= input.now.getTime(),
  );
  if (!upcomingLowMarker) {
    return null;
  }
  const highMarkers = getPriceMarkersOnOrAfterDay({
    triggerKind: BatteryStrategyTriggerKind.ExportSurplus,
    now: input.now,
    dynamicPriceSamples: input.dynamicPriceSamples,
  });
  let priorHighMarker: Date | null = null;
  for (const markerAt of highMarkers) {
    if (markerAt.getTime() < upcomingLowMarker.getTime()) {
      priorHighMarker = markerAt;
    }
  }
  if (priorHighMarker === null) {
    return null;
  }
  return new Date(priorHighMarker.getTime() + 60 * 60 * 1000);
}

function formatLocalDate(date: Date): string {
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join("-");
}

function formatLocalTime(date: Date): string {
  return [
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join(":");
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function formatNullableNumber(value: number | null): string {
  return value === null ? "unknown" : String(value);
}
