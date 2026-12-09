import { expect, test } from "bun:test";
import {
  type SiteLoadPoint,
  buildExpectedSiteLoadProfile,
  buildExpectedSiteLoadSeriesForLocalDay,
  buildHouseLoadHistorySeries,
  fillSiteLoadSeriesForLocalDay,
  resolveExpectedSiteLoadW,
} from "./index";

test("resolveExpectedSiteLoadW uses a fallback profile value for missing slots", () => {
  const historySeries: SiteLoadPoint[] = [
    { periodStart: "2026-04-13T08:00:00.000Z", value: 200 },
    { periodStart: "2026-04-14T08:00:00.000Z", value: 220 },
    { periodStart: "2026-04-13T08:15:00.000Z", value: 380 },
    { periodStart: "2026-04-14T08:15:00.000Z", value: 420 },
  ];
  const profile = buildExpectedSiteLoadProfile(
    historySeries,
    new Date("2026-04-15T00:00:00.000Z"),
  );

  expect(resolveExpectedSiteLoadW("2026-04-15T09:00:00.000Z", profile)).toBe(
    305,
  );
});

test("buildExpectedSiteLoadSeriesForLocalDay builds a full selected-day series from prior history", () => {
  const historySeries: SiteLoadPoint[] = [
    { periodStart: "2026-04-13T08:00:00.000Z", value: 200 },
    { periodStart: "2026-04-14T08:00:00.000Z", value: 220 },
  ];
  const series = buildExpectedSiteLoadSeriesForLocalDay({
    dayKey: "2026-04-15",
    historySeries,
  });

  expect(series).toHaveLength(96);
  expect(
    series.find((point) => point.periodStart === "2026-04-15T08:00:00.000Z")
      ?.value,
  ).toBe(210);
});

test("buildExpectedSiteLoadProfile uses exact-slot means without neighboring smoothing", () => {
  const historySeries: SiteLoadPoint[] = [
    { periodStart: "2026-04-13T08:00:00.000Z", value: 200 },
    { periodStart: "2026-04-14T08:00:00.000Z", value: 220 },
    { periodStart: "2026-04-13T08:15:00.000Z", value: 300 },
    { periodStart: "2026-04-14T08:15:00.000Z", value: 420 },
    { periodStart: "2026-04-15T08:15:00.000Z", value: 480 },
    { periodStart: "2026-04-13T08:30:00.000Z", value: 800 },
    { periodStart: "2026-04-14T08:30:00.000Z", value: 820 },
  ];
  const profile = buildExpectedSiteLoadProfile(
    historySeries,
    new Date("2026-04-16T00:00:00.000Z"),
  );

  expect(resolveExpectedSiteLoadW("2026-04-16T08:15:00.000Z", profile)).toBe(
    400,
  );
});

test("forecast buckets switch weekday weighting at Amsterdam midnight before UTC midnight", () => {
  const prior = process.env.TZ;
  try {
    process.env.TZ = "Europe/Amsterdam";
    const mondayEvening = new Date("2026-04-20T23:45:00");
    const tuesdayMorning = new Date("2026-04-21T00:00:00");
    const profile = buildExpectedSiteLoadProfile(
      [
        { periodStart: "2026-04-13T23:45:00+02:00", value: 300 },
        { periodStart: "2026-04-14T23:45:00+02:00", value: 900 },
        { periodStart: "2026-04-13T00:00:00+02:00", value: 300 },
        { periodStart: "2026-04-14T00:00:00+02:00", value: 900 },
        { periodStart: tuesdayMorning.toISOString(), value: 20_000 },
      ],
      mondayEvening,
    );

    expect(mondayEvening.getUTCDay()).toBe(tuesdayMorning.getUTCDay());
    expect(resolveExpectedSiteLoadW(mondayEvening, profile)).toBe(500);
    expect(resolveExpectedSiteLoadW(tuesdayMorning, profile)).toBe(700);
    expect(
      resolveExpectedSiteLoadW(new Date("2026-04-22T00:00:00"), profile),
    ).toBe(600);
    expect(profile.historicalPeriodsUsed).toBe(4);
  } finally {
    if (prior === undefined) delete process.env.TZ;
    else process.env.TZ = prior;
  }
});

test("fillSiteLoadSeriesForLocalDay keeps actual samples and fills missing periods with null", () => {
  const filled = fillSiteLoadSeriesForLocalDay({
    dayKey: "2026-04-15",
    points: [{ periodStart: "2026-04-15T08:00:00.000Z", value: 250 }],
  });

  expect(filled).toHaveLength(96);
  expect(
    filled.find((point) => point.periodStart === "2026-04-15T08:00:00.000Z")
      ?.value,
  ).toBe(250);
  expect(
    filled.find((point) => point.periodStart === "2026-04-15T08:15:00.000Z")
      ?.value,
  ).toBeNull();
});

test("buildHouseLoadHistorySeries keeps zero-watt battery samples when SoC is flat", () => {
  expect(
    buildHouseLoadHistorySeries({
      batteryPowerSamples: [
        {
          batteryId: "battery-1",
          observedAt: "2026-04-21T14:00:00.000Z",
          periodStart: "2026-04-21T14:00:00.000Z",
          powerW: 0,
          siteId: "site-1",
          socPercent: 100,
        },
      ],
      p1MeterSamples: [
        {
          meterId: "meter-1",
          observedAt: "2026-04-21T14:00:00.000Z",
          periodStart: "2026-04-21T14:00:00.000Z",
          powerW: -2591,
          siteId: "site-1",
        },
      ],
      solarEnergyProviderSamples: [
        {
          observedAt: "2026-04-21T14:00:00.000Z",
          periodStart: "2026-04-21T14:00:00.000Z",
          powerW: 3057.28,
          providerId: "solar-1",
          siteId: "site-1",
        },
      ],
    }),
  ).toEqual([
    {
      periodStart: "2026-04-21T14:00:00.000Z",
      value: 466.2800000000002,
    },
  ]);
});

test("buildHouseLoadHistorySeries uses signed battery power instead of SoC movement", () => {
  expect(
    buildHouseLoadHistorySeries({
      batteryPowerSamples: [
        {
          batteryId: "battery-1",
          observedAt: "2026-04-21T14:00:00.000Z",
          periodStart: "2026-04-21T14:00:00.000Z",
          powerW: -900,
          siteId: "site-1",
          socPercent: 60,
        },
        {
          batteryId: "battery-1",
          observedAt: "2026-04-21T14:15:00.000Z",
          periodStart: "2026-04-21T14:15:00.000Z",
          powerW: -850,
          siteId: "site-1",
          socPercent: 61,
        },
      ],
      p1MeterSamples: [
        {
          meterId: "meter-1",
          observedAt: "2026-04-21T14:00:00.000Z",
          periodStart: "2026-04-21T14:00:00.000Z",
          powerW: 1000,
          siteId: "site-1",
        },
      ],
      solarEnergyProviderSamples: [
        {
          observedAt: "2026-04-21T14:00:00.000Z",
          periodStart: "2026-04-21T14:00:00.000Z",
          powerW: 0,
          providerId: "solar-1",
          siteId: "site-1",
        },
      ],
    }),
  ).toEqual([
    {
      periodStart: "2026-04-21T14:00:00.000Z",
      value: 100,
    },
  ]);
});

test("local day grids include all elapsed buckets on Amsterdam DST transitions", () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = "Europe/Amsterdam";
    const spring = fillSiteLoadSeriesForLocalDay({
      dayKey: "2026-03-29",
      points: [],
    });
    const autumn = fillSiteLoadSeriesForLocalDay({
      dayKey: "2026-10-25",
      points: [],
    });
    expect(spring).toHaveLength(92);
    expect(autumn).toHaveLength(100);
    expect(
      autumn.filter((point) => new Date(point.periodStart).getHours() === 2),
    ).toHaveLength(8);
  } finally {
    if (previous === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = previous;
    }
  }
});
