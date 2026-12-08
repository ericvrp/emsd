# Battery strategy improvement plan

## Status — 2026-12-08

Initial battery-strategy review and deeper control/data review completed; implementation pending. This repository-root file is the ongoing checklist. The live installation uses `data/emsd.sqlite` (SQLite). Read-only queries confirm one enabled Indevolt battery, a 10% minimum discharge setting, 2,400 W configured in both directions, and a Tibber price source with an export deduction of 0.135/kWh. Export surplus and Import shortage are disabled; Delayed-charge prep and Delayed charging are enabled. No live settings or application code were changed. Baseline: `bun run test` passed 258 tests (45 core, 116 daemon, 97 EMS). The targeted run that also included evaluator tests passed 81 tests.

## Findings and review evidence

| Priority | Finding | Source |
| --- | --- | --- |
| High | Import shortage uses a low-price marker to decide when to charge, but receives no prices to decide whether it should. It targets a projected 100% by the end of solar surplus, plus a buffer when short, including on days with little or no surplus. It ignores conversion losses, cycling wear, and the value of the energy it will actually displace. | `apps/daemon/src/dynamic-price-target.ts:1015,1178–1218,1339–1371`; live caller `apps/daemon/src/index.ts:1058` |
| High | Delayed charging with a non-positive marker results in maximum-power charging to 100%. The start can precede the marker, and neither the actual rates while charging nor total forecast solar headroom cap it. Positive-price delayed charging selects self-consumption; a 100% end condition in this branch does not imply a forced grid charge. | `apps/daemon/src/dynamic-price-target.ts:1920–1933,2029–2076`; `apps/daemon/src/index.ts:1820–1841` |
| High | Export surplus compares certain consecutive high markers but does not check the actual value of selling versus keeping the energy for later load or replenishing it. Missing capacity can fall back to the minimum discharge target; missing forecast buckets can omit household demand entirely. A discharge target already at or above SoC can still send a command. | `apps/daemon/src/dynamic-price-target.ts:337–361,456–532,538–588,2087–2179,2502–2514,2566–2572` |
| High | Indevolt rounds the commanded SoC to a whole percent, but the daemon compares telemetry to the unrounded target. A command for 99.05% can stop at 99% while the scheduler waits for 99.05%. The price eligibility window only gates starts; an active charge/discharge has no price-window expiry. Prep also has no completion path if its handoff never happens. | `apps/ems/src/battery-plugins.ts:88–107,686–692`; `apps/daemon/src/index.ts:1555–1558`; `apps/daemon/src/strategy-scheduler.ts:124–135,219–248,350–360` |
| High | A stored price marker can be treated as untriggered when its recorded activation was on the previous local day. Reproduced inline: a 03:15 marker recorded at 23:55 the previous evening returns false from `isItemAlreadyTriggeredToday`. Import shortage's suppression of the other built-ins is tied to the local start day and writes into the same trigger ledger without updating their recorded timestamps. Use distinct marker identity and suppression data. | `apps/daemon/src/strategy-scheduler.ts:29–77,547–579`; `apps/daemon/src/index.ts:1593–1605` |
| Medium | Historical evaluation loads the latest saved forecast/price rows without an as-of filter; newer revisions overwrite the prior versions. It also synthesizes a marker at the reference time for Import shortage when none is available, which the live scheduler does not do. It opens the DB through the writable daemon initializer. | `scripts/evaluate-dynamic-price-target.ts:357–359,444–469,564–579`; `apps/daemon/src/database.ts:231–238,678–694,776–788` |

Log cases for regression scenarios and diagnostic checks:

- Local Oct 21 00:36: Import shortage started at 13% and targeted 100% for the 03:15 marker; the log estimated 0.90 kWh of solar recovery and 5.25 kWh to import. This confirms a forced charge, not the actual grid energy consumed or that sunlight would have filled the battery that day.
- Local Oct 21 11:22: Import shortage commanded 99.05%, a real input to the whole-percent rounding mismatch. The log does not establish that rounding was the cause of any later mode transition.
- Oct 23 17:00 UTC: Export surplus logged a start and completion at a 100% discharge target milliseconds apart. Treat a target with no available discharge volume as a skip.
- Nov 24 and Nov 30 logs identify Delayed charging in self-consumption mode. Keep commanded grid charging separate from solar charging and manual actions in analysis.
- Do not infer forecast accuracy on these dates from today’s saved rows. Use the logged projections, available as-of inputs, and synthetic fixtures.

### Deeper review: control, inputs, and operations

| Priority | Finding | Source |
| --- | --- | --- |
| High | **Forecast units are mixed.** Open-Meteo writes irradiance in W/m² into both `value` and `ghiWm2`. Import shortage uses raw `value` as watts when a calibrated PV prediction is missing; even when it exists, the code takes the larger number across these incompatible units. The delayed-charging marker can also fall back to raw irradiance and accepts the first forecast at or after the marker with no maximum gap. All 3,070 non-null irradiance rows examined had `value = ghi_wm2`. | `apps/ems/src/plugins/solar-forecast/open-meteo.ts:103–115`; `apps/daemon/src/dynamic-price-target.ts:675–699,1703–1742` |
| High | **Now Mode can report success when the battery rejected a command.** The API catches device write failures, then saves the requested strategy and history anyway. The daemon also writes strategies, so a schedule and Now Mode can overlap; schedule state and runtime are updated separately without a plan revision check. Indevolt enters manual mode before writing direction, power and target, so a failed multi-write can leave partial device state. | `apps/ems/src/api.ts:938–946,1022–1068`; `apps/ems/src/managed-site-store.ts:909–944`; `apps/daemon/src/index.ts:1542–1548,1610–1621`; `apps/ems/src/battery-plugins.ts:102–107` |
| High | **Battery disable does not prevent commands.** The enabled flag is saved, but daemon scheduling and house-level Now Mode operate on battery lists that include disabled devices. Keep monitoring policy separate from control eligibility. | `apps/ems/src/managed-site-store.ts:734–763,2211–2245`; `apps/daemon/src/index.ts:270–289,360–386`; `apps/ems/src/api.ts:938–946,1022–1047` |
| High | **Timed Now Mode can remain stuck if the requested power never appears.** The clock begins when the command is recorded, but restoration checks `manualModeStarted` before expiration; charging/discharging requires matching live power to set that flag. A target already reached or a rejected command can therefore leave automation blocked. Separately, a missing battery poll skips all scheduling, including fallback/expiry. | `apps/daemon/src/index.ts:280–302,688–698,721–736`; `apps/ems/src/managed-site-store.ts:852–856,906–934` |
| High | **Tariff data is not bounded by the current source or priced interval.** Tibber's selector ignores the saved `source.homeId`, using only the environment override or first home. The scheduler reads tariff rows by site; rows omitted by a source change or shorter refresh can linger. Solar production control uses the last timestamp at or before now with no interval end, can curtail at zero export value while PV would serve load or charge the battery, and returns without restoring production when the rule is disabled. A failed request can also be suppressed for that interval because the marker is recorded when the request is queued. | `apps/ems/src/plugins/price/tibber.ts:141–164`; `apps/daemon/src/database.ts:737–805`; `apps/daemon/src/strategy-scheduler.ts:704–748,961–982`; `apps/daemon/src/index.ts:507–568,1665–1788` |
| Medium | **The strategy uses inconsistent power histories.** Meter and battery records keep the last reading per 15-minute bucket, while solar averages all valid readings; the load model adds them as if they were aligned averages. The last reading can turn a short spike into apparent quarter-hour demand. The model also weights the decision day's weekday for the entire horizon, even tomorrow. | `apps/daemon/src/database.ts:1840–1919`; `packages/core/src/site-load.ts:40–72,75–128` |
| Medium | **Daylight-saving time drops historical buckets.** The day grid advances via local `setMinutes`; under `TZ=Europe/Amsterdam`, 2026-10-25 returned 96 quarter-hours instead of 100. The fixed-price provider also produces a fixed 48 elapsed hours from local midnight and cannot match a single slot such as 23:00–06:00. | `packages/core/src/site-load.ts:230–250`; `apps/ems/src/plugins/price/fixed-import-price.ts:89–112,130–150` |
| Medium | **Slow or failed I/O can interfere with price windows and fill the database.** Regular telemetry waits for forecast/price refresh when the poll starts it; a rejected per-device task can release the outer `Promise.all` early while siblings still run. The web bridge limits output but has no elapsed timeout. SQLite held about 1.10 million daemon log rows (~191 MiB of message text), including ~261,000 entries with the same battery poll failure prefix and >300,000 repetitions of a full-battery skip across two item IDs. Strategy logs outlive the 30-day energy samples, so they cannot reconstruct old outcomes by themselves. | `apps/daemon/src/index.ts:226–279,461–490,2184–2214`; `apps/web/lib/ems-bridge.ts:135–220`; `apps/daemon/src/database.ts:227–229,514–524` |
| Medium | **Solar backtests can use future data and repeat expensive work.** Solar prediction computes a maximum from every supplied generation sample for each predicted point; for a historical decision that ceiling can include future generation. The scheduler rebuilds long site histories and forecasts from retained rows as it evaluates strategies. | `packages/core/src/solar-prediction.ts:259–273,381–420`; `apps/daemon/src/index.ts:874–949,1058–1069` |

The DST and cross-midnight results were reproduced with local inline calls. The log counts and forecast-row check came from read-only SQLite queries; no hardware commands were issued. Whether the configured minimum discharge is also enforced in Indevolt's native self-consumption mode needs a device readback: that plugin path only sends the mode switch (`apps/ems/src/battery-plugins.ts:83–86`).

## How to use this checklist

- Check a box (`[x]`) only when the behavior is implemented, tested, and observed on live/shadow data.
- Keep the evidence source next to each item when marking it done (commit, test name, log date).
- Do not check a parent item until all of its sub-items are done.

## Implementation order

- [ ] **1. Make automated actions bounded and repeatable.**
  - [ ] Persist the effective hardware-rounded SoC target and use that same value for validation, command, status, and completion
  - [ ] Re-run profitability/headroom checks after rounding before commanding
  - [ ] Give every action its own expiry, separate from price-marker time and forecast horizon
  - [ ] Stop at expiry, when fresher data invalidates the decision, or on stalled/unconfirmed action; return to self-consumption
  - [ ] Handle daemon restart and failed/partial device writes without leaving a stale active action
  - [ ] Bound delayed-charge prep by its specific handoff/window and release it if the paired delayed-charging decision is no longer viable
  - [ ] Deduplicate actions by price window across midnight (no double-trigger on 03:15-type markers)
  - [ ] Distinguish temporary missing/stale inputs (retry) from a completed decision (do not retry)
  - [ ] Disabling a built-in takes effect on its active action through the normal plan-save path
- [ ] **2. Add a shared, time-ordered SoC projection.**
  - [ ] Start from fresh state and walk price/forecast/load buckets through the next solar recovery and expensive demand, including tomorrow when relevant
  - [ ] Compare baseline self-consumption against each action candidate (no-action trajectory)
  - [ ] Model per-direction efficiency, charge/discharge power limits, configured reserve, usable capacity, and solar spill
  - [ ] Include house load in every covered bucket and track data gaps explicitly
  - [ ] Fall back to self-consumption when required inputs are unavailable or stale
  - [ ] Reserve headroom from forecast surplus *after household load*; distinguish bright day vs light-load vs low-solar day
  - [ ] Treat 100% as a battery limit, not the default goal of a grid purchase
- [ ] **3. Give import and export the same economic decision.**
  - [ ] Use actual all-in interval import prices and net export rates for every decision
  - [ ] Require each incremental grid-charge tranche to have an identified later use (avoided retail import or net export revenue where allowed)
  - [ ] Enforce `later value − import price / (charge efficiency × discharge efficiency) > wear cost + minimum margin` per delivered kWh
  - [ ] Configure/measure efficiency and wear; validate tariff mapping and keep conservative settings pending calibration
  - [ ] Compare against the no-action trajectory, including foregone solar capture and alternative uses of stored energy
  - [ ] Never select an unprofitable interval just because a moving-average marker is nearby; never extend a profitable action into a later unprofitable rate
  - [ ] Handle zero and negative rates explicitly, with no automatic full-charge exception by default
  - Note: at 85% round trip, import at 0.200/kWh costs 0.235/kWh delivered before wear; a later rate of 0.240/kWh leaves only ~0.005/kWh.
- [ ] **4. Wire strategy roles through the daemon and EMS evaluator.**
  - [ ] Import shortage buys only the profitable amount needed before solar recovery or to offset identified expensive load, including an explicit reserve guard
  - [ ] Delayed charging lets solar fill the battery and delegates any forced grid-charge decision to the common gate in (3)
  - [ ] Export surplus sells only truly spare energy when net compensation exceeds the value of keeping it, including replacement cost if the house would buy it back
  - [ ] Prevent competing built-ins from simultaneously using the same headroom or stored energy
  - [ ] Replace blanket same-day suppression with action/window-level arbitration once the shared projection from (2) is in place
  - [ ] Preserve explicit user schedules, manual overrides, Now Mode, and UI controls
- [ ] **5. Validate live behavior before enabling.**
  - [ ] Make `dynamic-price-target:evaluate` read-only and use the exact same candidate selection as the daemon, including missing markers
  - [ ] Clearly label hindsight runs; use as-of data for savings claims and log decision inputs or bounded forecast/price snapshots for prospective validation
  - [ ] Add regression cases:
    - [ ] Sunny tomorrow → zero unnecessary grid energy (no charge to 100% when solar would fill it)
    - [ ] Cloudy day with profitable partial top-up
    - [ ] Narrow spread after losses and wear → no action
    - [ ] Negative rates with solar headroom
    - [ ] Reserve shortfall before sunshine
    - [ ] Missing/gapped forecast, price, or load data → safe fallback
    - [ ] Cross-midnight repeated markers → single action
    - [ ] Rounded hardware target (e.g. 99.05% → 99%) completes correctly
    - [ ] Stale active plan / restart recovery
    - [ ] Lost prep handoff (prep without delayed charging)
    - [ ] Export with no surplus → skip, no discharge command
  - [ ] Run shadow decisions for Import shortage and Export surplus vs current self-consumption; log expected vs observed bill cost, energy throughput, solar spill, reserve, rates, and reason per action/skip
  - [ ] Enable Import shortage first, verify, then Export surplus; confirm the combined plan never sells energy the house soon needs to buy back

### Additional work before rollout

- [ ] **Command ownership and recovery (phase 1).**
  - [ ] Daemon owns battery writes; EMS submits a versioned intent and returns pending/applied/failed per battery
  - [ ] Keep requested vs observed state distinct so API/history cannot imply a failed command succeeded
  - [ ] Reconcile after timeout/restart/partial writes; single transaction for applied-state + runtime updates
  - [ ] Cover interleaved manual commands and plan saves
  - [ ] Reject commands for disabled batteries; keep monitoring policy separate
  - [ ] Timed overrides expire independently of observed power; reconcile lingering device command on reconnect
  - [ ] Missing battery poll does not skip fallback/expiry handling
  - [ ] Verify native reserve enforcement on Indevolt before relying on it
- [ ] **Units and current rates (phases 2–3).**
  - [ ] Remove raw-irradiance (W/m²) substitution for solar power (W); keep weather vs calibrated AC output distinct
  - [ ] Validate interval coverage, observation age, units, and source identity at the decision boundary
  - [ ] Use actual marginal import/export rates for the configured contract, including energy-dependent taxes/fees
  - [ ] Treat missing tomorrow prices as normal no-action/re-evaluate, not an error fill
  - [ ] Retain historical data for analysis without leaking it into live tariff windows
  - [ ] Test Tibber home selection, source switching, shortened horizons, and timestamp gaps
- [ ] **Solar production control (before enabling that separate rule).**
  - [ ] Make curtailment an expiring site-level decision, not a latched marker
  - [ ] Never curtail PV that would serve on-site load or charge the battery within headroom
  - [ ] Keep curtailment consistent with the battery solar forecast/headroom
  - [ ] Restore production when rates disappear, the built-in is disabled, or a request fails
  - [ ] Do not suppress a failed request for the whole price interval
- [ ] **History and operations (phase 5 / follow-up).**
  - [ ] Measure interval energy from meter totals or aggregated power readings with coverage/outage checks; keep real-time state separate
  - [ ] Select the historical household profile for each target's local weekday (not the decision day for the whole horizon)
  - [ ] Add DST fall-back/spring-forward fixture days and define the weekday for overnight tariffs
  - [ ] Decouple cloud refresh from local control; enforce network deadlines and avoid overlapping ticks on per-device failure
  - [ ] Bound the web bridge (elapsed timeout) and cap output
  - [ ] Deduplicate repeated notices and summarize persistent failures
  - [ ] Bound diagnostic log retention while keeping decision records needed for replay
  - [ ] Profile baseline read patterns before changing history/forecast loading

## Implementation handoff

Start with effective hardware targets, deadline handling independent of telemetry, and cross-midnight deduplication; contain failed writes and reject commands for disabled batteries before live rollout. Correct the forecast units before comparing solar/headroom results. Update this file after each patch with status, regression test results, assumptions that still require measurement, and rollout state.
