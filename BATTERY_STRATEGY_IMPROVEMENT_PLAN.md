# Battery strategy improvement plan

## Status — 2026-12-09

The read-only as-of replay runner and winter candidate comparison are implemented. Keep manufacturer-style self-consumption as the baseline and fallback. The six-night hindsight test justifies continued testing of scheduled charging and hold; the live archive is still too short for a savings claim or rollout. No live battery rules or production process changed during this increment.

### Original baseline — 2026-12-08

Initial battery-strategy review and deeper control/data review completed. Phase 1 control changes, the first data corrections, and the shared projection engine are implemented offline; see the increment log below. This repository-root file is the ongoing checklist. The live installation uses `data/emsd.sqlite` (SQLite). Read-only queries confirm one enabled Indevolt battery, a 10% minimum discharge setting, 2,400 W configured in both directions, and a Tibber price source with an export deduction of 0.135/kWh. Export surplus and Import shortage are disabled; Delayed-charge prep and Delayed charging are enabled. The review changed no live settings or application code. Baseline: `bun run test` passed 258 tests (45 core, 116 daemon, 97 EMS). The targeted run that also included evaluator tests passed 81 tests.

## Implementation log

### As-of replay runner and winter benchmark — 2026-12-09

- `TZ=Europe/Amsterdam bun scripts/replay-battery.ts BATTERY_ID START_ISO END_ISO` reads overlapping UTC archive months and up to 14 days of warm-up. It uses revisions captured by each decision, checks the price source identity/version, uses captured settings and shared calibrated PV/load assembly, and prices covered intervals at published tariffs. Measured load/PV is used only for scoring. Each policy carries independent simulated SoC across quarters/days; observed SoC seeds a new segment only after a gap or physical setting change. Detected manual windows are excluded; retained strategy history supplements quarter snapshots when available. Coverage requires one monitored battery, one enabled grid meter and recent solar samples for enabled providers. The report exposes gaps, bill, wear, throughput, PV spill, reserve, peak SoC and terminal stored-energy difference.
- The offline candidate compares self-consumption, immediate charge/release, immediate charge/hold, and scheduling a contiguous charge of up to two hours. It searches feasible starts and targets, favors later equal-value starts, tests release before high-priced demand, accounts for conversion losses and wear, rejects lost solar capture and reserve-only charging, and reassesses commitments when revisions change. This is a bounded search over one contiguous charge and selected release times, not an exhaustive optimizer over split charging/discharge slots. The runner also reports archived eligibility and projected assessments for the existing economic built-ins where data permits; it does not emulate all scheduler or device behavior.
- Exact Export surplus journal capture #42 still reproduces no-action. The archive runner explicitly reports that its decision instant (Dec 8 16:45 CET) predates the first frame; it cannot cross-check that capture from independent as-of inputs. In an overlapping quarter (Dec 9 10:00 CET), the archive finds no Import shortage marker and only a future Export surplus marker, consistent with no eligible marker in journal #254 and #253. Neither journal entry ran a projection. The intermediate observed report through Dec 9 10:15 CET estimated EUR 2.525 observed vs EUR 2.348 projected, with both ending at 10% SoC. The remaining horizon was not yet observed; this was a skip under both modeled paths, not a savings result.
- First archive follow-up: 32 KiB, three frames (09:45–10:15 CET), three price and three weather events at the time checked. One approximately 15-minute window (10:00–10:15 CET) could be scored, at EUR 0.050 under all four policies; forecast load history was insufficient. An earlier interval lacked usable solar during the Enphase outage. This verifies appends and gap reporting, not long-term storage growth or forecast coverage.
- Overnight hindsight command: `TZ=Europe/Amsterdam bun scripts/evaluate-winter-manual-starts.ts 260a2a3e9527 2026-11-25 2026-12-09`. Relative to self-consumption, net modeled benefits after wear and required margin:

  | Manual start (CET) | Immediate | Hold | Scheduled | Scheduled start (CET) | SoC at highest price, immediate → scheduled |
  | --- | ---: | ---: | ---: | --- | ---: |
  | Dec 2 04:21 | €0.00 | €0.15 | €0.15 | Dec 2 04:21 | 10% → 43% |
  | Dec 2 23:30 | €0.86 | €2.28 | €2.41 | Dec 3 04:00 | 10% → 50% |
  | Dec 3 23:38 | €0.56 | €1.35 | €1.50 | Dec 4 04:15 | 10% → 27% |
  | Dec 4 23:11 | €0.00 | €0.00 | €0.06 | Dec 5 03:30 | 10% → 44% |
  | Dec 6 23:54 | €0.34 | €0.54 | €0.64 | Dec 7 02:00 | 45% → 75% |
  | Dec 8 03:10 | €0.09 | €0.36 | €0.36 | Dec 8 03:30 | 10% → 64% |

  Every path ended at 10%. Dec 8's starting SoC was about 71 minutes old, so treat that row as sensitivity evidence. The other pre-start SoC readings were 0.7–11.1 minutes old. These are modeled forecasts using retained revisions and assumed publication. They are separate alternatives per night, not measured savings or results from a continuous winter run.
- Strategy disposition: retain self-consumption as default. Keep the winter candidate offline pending covered multi-day evidence. Export surplus #42 appropriately skipped; that verifies one conservative decision, not an export savings case. Delayed charging remains solar-only; prep still needs evidence that its extra headroom captures PV that self-consumption would have spilled, after any buyback. Do not infer either benefit from a mode label. Keep curtailment separate.
- Offline verification: cross-month tariff revision, manual-window/gap handling, later equal-price selection, and a 25-hour dispatch fixture. All 326 repository tests, 29 focused replay/evaluator tests, and core/daemon/EMS typechecks passed. Updated Enphase HTTPS-only discovery also found the gateway on port 443; the running daemon was left in place.

### Replay archive and winter dispatch — 2026-12-09

- First production check after the user's `bun prod` restart: the December archive was 20 KiB with one weather snapshot, one tariff snapshot, and one 09:45 CET quarter frame. The frame contained the previous quarter's meter, battery, and solar rows; its latest Enphase telemetry was from 09:32 CET. Enphase polling was already failing before the restart and both HTTP and HTTPS failed to connect during the check. Initial archive capture is verified; sustained coverage and growth still need measurement. See the [replay skill](.opencode/skills/emsd-replay/SKILL.md) for question- and strategy-specific workflows.

- The daemon now records replay inputs by default. It writes compressed records to monthly SQLite files in `data/replay/` (next to the operational database). It records successful price and weather revisions with the time they were saved, and captures battery/device settings, runtime, telemetry and the preceding completed interval at the first finished poll of each UTC quarter. This supplies candidate inputs even when the strategy was disabled or there was no tariff marker. Downtime and failed observations leave gaps. Current snapshots are seeded at startup/month rollover; their capture time does not imply they were known earlier. The short-term economic journal still holds the exact projection used by individual decisions. No environment variable is needed for either archive or shadow collection.
- Keep the current UTC month and 15 preceding calendar months; rotation deletes expired month files, not individual rows. Each SQLite file is capped at 32 MiB (512 MiB total database-file cap, plus transient SQLite journals and backups). Archive write failures are logged and do not stop control. At the configured 15-minute cadence, a read-only sample compressed to 1,613 bytes for weather, 807 bytes for tariffs, and 1,565 bytes for a quarter frame including sample observations. At highest scheduled cadence for 16 months, this is about 178 MiB of compressed payload; budget **200–275 MiB** including SQLite overhead and variation for the current household. Measure monthly file growth after deployment. Reaching the cap drops new archive records for that month rather than discarding retained evidence.
- Inspect a month read-only with `bun scripts/read-replay-archive.ts YYYY-MM` (JSON Lines). Start forward collection on the next daemon restart. Older data cannot be backfilled with forecasts or rates that were never retained. The next replay increment should reconstruct point-in-time inputs across months and simulate a complete trajectory, including manual overrides and revision changes.
- Added a simulation-only charge-hold policy. The fixture keeps stored energy through cheaper demand and reduces the modeled bill relative to immediate self-consumption. On the six recorded overnight manual starts, a hindsight sweep of reachable charge targets (up to two hours) and release quarters found a positive modeled benefit after wear/margin for **five of six** hold scenarios; the widened no-hold comparison had a positive candidate in four. The modeled gains for the best hold were approximately €0.17, €2.50, €1.35, €0.00, €0.55 and €0.43 in chronological order. These comparisons use retained forecasts, fixed starting SoC, and published-day tariff assumptions; they are neither measured savings nor a dispatch rule. The current greedy selector can reject the first increment even when a wider target search finds a profitable action.
- Strategy judgment: use self-consumption as the benchmark and fallback. Import shortage is too restrictive for winter when it requires a marker then immediately releases a small top-up. Test a shared planner that buys in cheap feasible quarters, prefers later charging at equal rates, holds only energy needed for expensive demand, and replans when prices or PV change. Verify Indevolt can hold charge reliably before issuing hold commands. Export surplus should remain conservative when future demand or replacement cost is uncertain. Delayed-charge prep needs to demonstrate better solar capture or a lower total bill; keep it subordinate to winter import planning. Curtailment should preserve useful on-site solar and remain a separate control.
- Verification: 322 repository tests passed. A subsequent focused run of 20 tests checked automatic archive collection, provider timeouts, monthly rotation, and the hold model. Core and daemon typechecks and `git diff --check` passed. No live rules or production process changed.

### 2026-12-08 — Phase 1, first increment

- Scheduled Indevolt actions use the same whole-percent target for the device write and persisted runtime. The scheduler checks that an automatic charge or discharge still has room to act at the rounded target and uses that target for completion. Profitability and solar headroom checks remain pending.
- An exact match on a stored marker timestamp remains deduplicated across local midnight. The existing suppression ledger remains in place pending separate suppression state.
- Timed Now Mode restoration can be attempted after an unsuccessful telemetry poll and before any matching power has been observed. The daemon skips automatic control for disabled batteries and restores the fallback when an active plan item is disabled or removed on a successful poll. EMS command ownership and disable enforcement remain pending.
- A rejected Indevolt manual write triggers a best-effort return to self-consumption. If that request also fails, the error includes both failures. Restart reconciliation and verification of native reserve enforcement still need work.
- Offline evidence: `bun run test` passed 261 tests (45 core, 118 daemon, 98 EMS), including “a marker handled before local midnight is still handled after midnight”, “Indevolt scheduled charging completes at the effective whole-percent target”, and “Indevolt restores self-consumption after a rejected manual target write”.
- Rollout: no hardware commands, live/shadow observation, or configuration changes. The running production process was left in place. Live/shadow verification is tracked separately in phase 5.

### 2026-12-08 — Forecast, tariff, and evaluator corrections

- Automatic Delayed charging selects self-consumption even at a non-positive marker; it no longer forces a full grid charge. A common economic gate for any future grid charge remains pending.
- Strategy estimates use calibrated PV output rather than raw irradiance. Prep and delayed-charging marker lookups reject gaps of a quarter-hour or more; Import shortage skips and retries when required forecast coverage or load history is missing. Full freshness checks and shared SoC projection remain pending.
- Live scheduling reads the current price-source snapshot only. A source edit invalidates the old snapshot, and a shorter refresh no longer leaks older price rows into live scheduling. Tibber uses the saved home ID when there is no environment override. Actual tariff interval expiry and contract calibration remain pending.
- The evaluator opens SQLite read-only, labels hindsight runs, and reports no action when Import shortage has no marker. Historical snapshot capture and full daemon/evaluator candidate parity remain pending.
- Local-day history includes 92/100 quarter-hours on Amsterdam spring/fall transitions. Solar calibration computes prior generation ceilings once per series and excludes generation at or after each prediction bucket. Telemetry ticks no longer wait for cloud refresh, and hold the poll guard until every per-device task settles.
- Offline evidence: `bun run test` passed 263 tests; 59 targeted tests passed including evaluator tests. Core, daemon, and EMS typechecks passed. Regression cases cover negative-price solar charging, uncalibrated/gapped PV, shortened tariff horizons and source edits, and DST.
- Rollout: production was left running with no hardware commands or configuration changes. Live/shadow verification is tracked separately in phase 5.

### 2026-12-08 — Automatic action deadlines and write recovery

- Price-triggered actions and Delayed-charge prep now persist a separate expiry. Forced price actions end by the marker quarter-hour's end, with a two-hour ceiling; solar-only Delayed charging has the two-hour ceiling. Prep expires by its paired handoff and releases early if the paired decision or expected solar surplus disappears. The two-hour ceiling and two-minute power-confirmation timeout are initial guardrails to verify in shadow runs.
- The daemon returns expired or unconfirmed actions to self-consumption, including after a restart or unsuccessful telemetry poll. An older active built-in without a deadline is released on the next daemon tick. Forced battery actions require a current tariff quarter-hour; a gap does not inherit the previous rate. Profitability revalidation and detection of a stall after initial confirmation remain pending.
- The daemon records a pending automatic write before contacting the battery. On success it commits applied state and runtime together, provided the same plan still applies. An uncommitted write causes self-consumption recovery on a later tick; the pending record remains if recovery fails. This covers daemon-initiated built-ins; direct EMS writes and hardware races still require command ownership.
- Import shortage's same-day suppression now has its own runtime field, separate from the marker ledger. Existing saved marker records remain readable. Action/window-level arbitration still depends on the shared projection.
- Offline evidence: 269 tests passed, including deadline recovery after restart with no telemetry, lost prep handoff, uncommitted device writes, unconfirmed discharge, separate suppression, and missing tariff quarters. Core, daemon, and EMS typechecks passed.
- Rollout: production was left running with no hardware commands or configuration changes. Live/shadow verification is tracked separately in phase 5.

### 2026-12-08 — Shared SoC projection and overnight tariffs

- Added `packages/core/src/battery-projection.ts`: compare baseline self-consumption with a bounded charge/discharge target across ordered load, calibrated solar and tariff intervals. It models directional efficiency, capacity, reserve, power limits, grid energy, solar spill and bill cost, and reports stale state or the first missing interval. It stops modeling forced operation when the target or deadline is reached.
- The projection accepts explicit efficiencies and a caller-selected horizon. Live horizon assembly, economic tranche selection, wear/margin calibration, and daemon/evaluator integration remain pending. Projection fixture costs are model results, not measured savings.
- Fixed import tariffs cover today and tomorrow by local calendar day. Overnight slots use the weekday on which they start. Tests cover both Amsterdam DST transitions, overnight weekday matching, and Tibber saved-home selection and override.
- Offline evidence: 275 tests passed; core, daemon, and EMS typechecks passed. Production stayed running and no hardware commands were issued.

### Economic gate for Import shortage and Export surplus

- Automatic Import shortage and Export surplus now pass their rounded strategy limit through the shared projection before sending a command. The gate tests successive reachable whole-percent targets against self-consumption, stops at the first unprofitable tranche, and ends any accepted command at the current tariff quarter-hour boundary or the existing deadline, whichever comes first.
- A grid purchase must displace later retail import after conversion losses. Export is rejected when it would leave less stored energy than baseline at the end of the projection or when later replacement cost erases the benefit. Both decisions must cover wear and a minimum margin. Fresh battery state and 24 hours of contiguous EUR tariffs and calibrated PV are required; missing tomorrow prices yield no command.
- Pending calibration: 92% charge and discharge efficiency, EUR 0.025/kWh wear, EUR 0.015/kWh margin, and net export modeled as all-in import less the configured deduction. These are conservative model inputs, not measured hardware performance or verified contract terms. Existing markers and legacy target estimates still bound the candidates; active revalidation when data changes within a quarter and full action/window arbitration remain pending.
- The read-only evaluator reports the same economic assessment separately from the legacy estimate. Retained inputs can be newer than the reference time, so a hindsight run may lack the as-of data needed to produce an economic decision.
- Offline evidence: 280 tests passed (54 core, 126 daemon, 100 EMS), plus 20 evaluator tests; core, daemon, and EMS typechecks passed. Tests cover profitable partial top-up, narrow spreads, sunny recovery, export replacement cost, stale telemetry, missing tomorrow tariffs, and quarter-hour expiry. No rules were enabled and no hardware commands were issued.

### Active economic action revalidation

- Import shortage and Export surplus persist the tariff and forecast revision that approved the action. The daemon rechecks the remaining whole-percent target on input changes using fresh battery state and the original deadline. A changed input without fresh telemetry, unavailable coverage, a smaller approved target, or a shorter approved deadline releases the action to self-consumption.
- Restoration clears the active runtime after a successful device write and preserves the original marker to prevent a repeat action. A rejected restoration leaves the old revision and active runtime in place so the daemon can retry.
- Offline evidence: both scheduler regressions in `apps/daemon/src/active-economic-action.test.ts` exercise the real SQLite and RPC paths with mocked hardware. An Import shortage tariff revision and an Export surplus forecast revision each send an Indevolt self-consumption write and clear persisted active state. All 282 repository tests and core, daemon, and EMS typechecks passed. Production stayed running and no hardware commands were issued.

### Daemon-owned Now Mode commands

- EMS submits a persisted versioned intent per battery and returns command IDs with status. `house-strategy-command-status` returns the pending, running, applied, or failed result for those IDs. The web action reports queued requests as queued and surfaces immediate submission failures.
- The daemon claims intents before scheduling and commits applied state, runtime, history, and command status together after the device acknowledges the write. A rejection is recorded as failed; the requested strategy does not enter applied state or history. Interrupted or partial writes reconcile to self-consumption before automation resumes, without replaying the interrupted intent.
- Plan saves cancel older pending or in-flight Now Mode requests. Disabled batteries still report telemetry and cannot receive queued commands. If a battery is disabled during an uncertain write, recovery waits until control is enabled again.
- Offline evidence: 286 repository tests passed (54 core, 128 daemon, 104 EMS). API regressions cover rejection without applied state or history, a plan save during an RPC, disabled batteries, and restart without replay. Core, daemon, EMS, and web typechecks passed. Production stayed running; the upgraded daemon will initialize the new queue table at startup.

### Confirmed automatic action stall detection

- Confirmed price-triggered charge and discharge actions persist the last meaningful SoC movement and its timestamp. A one-percentage-point advance in the commanded direction resets the timer. The stall window is at least ten minutes, with a longer allowance when the configured power and observed capacity imply that one point takes longer. The existing action deadline still applies independently when telemetry is missing.
- On a stall, the daemon returns the device to self-consumption, clears the active progress state after the write succeeds, and preserves the price marker. Sub-percentage jitter does not extend the action.
- Offline evidence: both Import shortage and Export surplus scheduler regressions read progress back from SQLite, hold it through jitter, assert the self-consumption RPC, and run another scheduler pass on the same marker without another write. All 288 repository tests passed (54 core, 130 daemon, 104 EMS); core, daemon, and EMS typechecks passed. Production stayed running and no hardware commands were issued.

### Prospective economic decision capture and replay

- Automatic Import shortage and Export surplus now record the device, marker, input timestamps, screening reason or economic assessment, and decision outcome. Projection records contain the exact battery state, deadline, efficiencies, costs, and up to 96 intervals of modeled household load, calibrated PV and import/export rates. Screened-out candidates record the reason without claiming they ran the projection.
- The SQLite journal coalesces repeated equivalent skips/retries within a tariff quarter. It retains at most 2,048 records and prunes entries older than 30 days when new decisions are written.
- The read-only evaluator supports `--list-decisions` and `--replay-decision=<id>`. Replay uses the captured versioned projection input exclusively; it does not read current tariff or forecast tables. The recorded outcome is a scheduler decision, not a measured bill result or hardware acknowledgement.
- Offline evidence: Import shortage replays its original 0.100 EUR/kWh input after a revision to 0.400 EUR/kWh; Export surplus replays with its original expected solar after the forecast loses that recovery. Both original assessments still match, as do the revised no-action assessments. Retention and retry coalescing tests passed. A CLI fixture replay printed `selected 52% ... (matches recorded assessment)`. All 289 repository tests, 21 evaluator tests, and core/daemon/EMS typechecks passed. Production stayed running; no live hardware writes or shadow rollout took place.

- Shadow collection now also records one check per strategy per quarter during eligible self-consumption when no marker is found. It distinguishes missing current-source tariff coverage from a covered quarter with no eligible marker and stores tariff bucket count and horizon. These checks are audit evidence; they do not have a projection to replay. They share the 30-day age limit but have a separate 2,048-row cap, so they cannot crowd out the 2,048 other decisions. The existing SQLite database holds both the captured inputs and the observed meter and battery history needed by the evaluator.
- Use `--list-decisions --shadow-only --with-marker` to find marker decisions among the routine checks. Offline verification: 318 repository tests passed, including both strategies recording missing-tariff checks without hardware writes, and retention preserving older decisions despite a full no-marker quota. The targeted 34 scheduler, journal and evaluator tests and daemon typecheck also passed. The new checks start after deploying the updated daemon with shadow collection enabled; live capture and outcome verification remain open.

### Use published tariffs without requiring a full day ahead

- Economic projections for Import shortage and Export surplus now look up to 24 hours ahead and stop at the last available tariff quarter within that horizon. They still require a priced interval beyond the command window and reject interior gaps or missing load/solar within the modeled interval. The existing per-target savings, replacement-energy, and reserve guards still apply. New economic charge targets must exceed the reserve floor; the decision snapshot records this rule so older snapshots replay with their original behavior.
- Offline evidence: 62 targeted tests and core/daemon typechecks passed. The shorter-tariff regression selects a profitable top-up with sufficient published data and rejects a gap or a horizon ending with the command window. Applying the new policy in memory to Dec 9's 04:30 capture (#148) changes “unavailable” to “no-action” using the 78 published quarters through midnight CET. Production settings were unchanged.

### Economic action-window arbitration

- Removed Import shortage's blanket same-day suppression. Forced Import shortage and Export surplus share a per-battery reservation for the current tariff quarter. The daemon claims it in the same SQLite transaction as the pending write and refuses a competing claim based on stale runtime, while a write is uncommitted, or while an economic action is still active.
- Early completion, recovery, and plan saves retain the reservation until the quarter ends. A contender can be evaluated from fresh battery state in a later quarter without having its own marker consumed by the conflict. Prep and solar-only handoffs remain available. Historical end-of-day suppression entries no longer retire real markers.
- Offline evidence: SQLite tests declined competing claims during the first write, after early recovery, and at the next quarter from stale state. A fresh next-quarter claim succeeded. Scheduler regressions with both built-ins enabled deferred the competing strategy after stall recovery and sent no second RPC. All 289 repository tests and core/daemon/EMS typechecks passed. Production stayed running and no hardware commands were issued.

### Projection-derived Import shortage and Export surplus targets

- New automatic Import shortage and Export surplus candidates no longer run the legacy estimators to set a target, reject a candidate, or calculate a charge lead time. Price markers identify eligible quarters. The shared projection searches the whole-percent targets reachable before the quarter ends, bounded by configured hardware power, reserve and capacity. Later retail displacement or export value, solar recovery, conversion losses and wear determine where the search stops.
- Revalidation still uses the already applied target as an upper bound on the amount of remaining work. The evaluator's economic result uses the same marker eligibility and projection as the daemon; the old estimate is displayed as a diagnostic only. Captured snapshots remain replayable with or without a target bound.
- Offline evidence: scheduler regressions applied a profitable 25% → 29% Import shortage top-up despite the old end-of-solar estimate skipping it, and a 100% → 95% Export surplus discharge despite the old next-morning-marker veto. Both tests checked the mocked hardware target and captured inputs, which contain no legacy target limit. All 291 repository tests, 21 evaluator tests, and core/daemon/EMS typechecks passed. Production stayed running and no hardware commands were issued.

### Read-only shadow outcome comparison

- List captures with `bun run dynamic-price-target:evaluate -- --list-decisions`, then compare a capture with `bun run dynamic-price-target:evaluate -- --shadow-decision=<id>`. The report shows projected self-consumption, the captured candidate if selected, and observed outcomes over the same contiguous interval. It uses the captured import/export rates even if the retained tariff history has changed.
- Reports compare grid imports/exports, AC battery throughput, estimated bill cost, sampled minimum and ending SoC, and the configured reserve. Strategy history identifies recorded self-consumption where coverage permits. Incomplete intervals and gaps are not extrapolated. Observed energy estimates use retained power readings, not interval energy totals; observed solar spill cannot be reliably separated from battery export and is left unavailable. The report does not claim measured savings.
- Offline evidence: Import shortage and Export surplus fixtures both measured 100 Wh of import, 100 Wh of export, 55 Wh of battery throughput, and EUR 0.012 of modeled observed cost using the capture, despite revised tariffs in SQLite. Tests checked recorded mode, minimum SoC, cutoff at a missing meter interval, and the CLI against a read-only fixture. All 291 repository tests, 24 evaluator/shadow tests, and core/daemon/EMS typechecks passed.
- Rollout: production stayed running. This tool reports on existing captures; it does not generate decisions for disabled strategies or enable hardware writes. Prospective shadow collection and live verification remain open.

### Prospective economic shadow collection

- Opt in at daemon startup with `EMSD_SHADOW_ECONOMICS=1` (for example, on the next intended `bun prod` restart), or pass `--shadow-economics` to the daemon entrypoint. During observed self-consumption, the daemon independently evaluates eligible Import shortage and Export surplus candidates, including disabled rules, using the live tariff and forecast inputs and the same projection as real actions.
- Shadow assessment issues no device commands, consumes no markers, and writes no applied strategy, history, or action reservation. It does not change the live enable flags or ordinary controls. It records one resolved comparison per strategy and eligible quarter; temporarily unavailable inputs can be retried after one minute. Results are alternatives, so their projected benefits should not be added together.
- Find captures with `bun run dynamic-price-target:evaluate -- --list-decisions --shadow-only`; compare a captured ID with `--shadow-decision=<id>` after observations accumulate. The existing report identifies mixed or unknown recorded modes when real controls intervened.
- Offline evidence: both disabled built-ins produced one replayable selected shadow record and zero device RPCs or battery state changes. Tests also cover manual telemetry exclusion, retry cadence, and opt-in parsing. All 295 repository tests, 24 evaluator/shadow tests, and core/daemon/EMS typechecks passed. Production stayed running; live capture and verification have not been started.

### Bucket-local household load and first shadow startup

- Household demand now weights matching historical weekdays for each forecast bucket, keeping the decision timestamp as the history cutoff throughout the horizon. If a weekday has no match for that clock slot, the forecast falls back to the all-days slot mean and then the site-wide mean.
- Offline evidence: an Amsterdam regression crosses local midnight while still on the same UTC weekday and switches the forecast from 500 W to 700 W. A daemon regression confirms those weekday-specific values reach the captured projection. All 297 repository tests and core, daemon, and EMS typechecks passed.
- Live observation, 2026-12-08 12:30 CET: Eric restarted production with `EMSD_SHADOW_ECONOMICS=1`; the daemon reported shadow collection enabled. A read-only check found fresh battery telemetry, self-consumption, 96 current-source price buckets, and zero retained shadow records. The next visible Export surplus marker was 16:45 CET; no upcoming Import shortage marker was reported. Both economic built-ins were enabled in the saved plan. Shadow collection is additive and does not inhibit those live rules. No live configuration was changed during this check.

### Coverage-aware meter and battery intervals

- Meter and battery history now integrates each power reading until the next timely observation and splits energy at quarter-hour boundaries. Gaps over 30 seconds and null readings do not add coverage. A quarter exposes average power only with at least 80% coverage; signed energy totals and covered duration are stored separately from live power and the latest SoC. The coverage and gap thresholds can be verified during rollout.
- Legacy buckets remain readable and keep their original values with unknown coverage. Shadow reports use directional aggregates for single-meter import/export and battery throughput where available. Those reports still estimate energy over uncovered or partial time; multi-meter grid figures use net power.
- Offline evidence: a five-second 4,000 W spike at the end of a 400 W quarter produces a 420 W estimate (105 Wh), not a 4,000 W quarter. Tests verify the battery's direction change, boundary splitting, sparse-reading gaps, duplicate readings, legacy migration and shadow totals. All 299 repository tests, 24 evaluator/shadow tests, and core/daemon/EMS typechecks passed. Production stayed running; the upgraded daemon will migrate history columns on its next restart.

### Prospective shadow check — 2026-12-08 12:35 CET

- The read-only evaluator (`--list-decisions --shadow-only`) returned an empty table. A separate SQLite count grouped by strategy also returned no rows. Neither Import shortage nor Export surplus had a retained capture to compare against observed energy, cost, or reserve. This is not a no-action assessment or rollout verification.
- Battery telemetry was current at 12:35:11 CET and showed self-consumption without a manual override. Both economic rules were still enabled. The next visible Export surplus marker was 16:45 CET; no upcoming Import shortage marker was reported. The 96 current-source tariff buckets ended with the 23:45 CET quarter, so the 24-hour projection would lack tomorrow's rates if the tariff horizon had not expanded by the next marker.
- No live rules, daemon process, or device settings were changed. Shadow comparison and rollout checklist items remain open.
- Follow-up at 12:45 CET: `--list-decisions --shadow-only` was still empty and a read-only query across all retained shadow rows counted 0. No completed captures were available for energy, cost, or reserve comparison. Telemetry was current at 12:45:41 CET, the next visible Export surplus marker remained 16:45 CET, and current-source tariffs still ended with the 23:45 CET quarter. Both live economic rules remained enabled and were not changed.
- Follow-up at 12:52 CET: the shadow-only evaluator returned an empty table and a separate read-only SQLite query printed `Retained shadow decisions: 0`. Neither strategy had a completed capture for observed energy, cost, or reserve comparison. No live rules changed; prospective comparison and staged rollout remain open.

### Post-window shadow comparison — 2026-12-08 17:05:08 CET

- The shadow-only evaluator and independent read-only SQLite query found 32 retained shadow rows: 31 no-marker checks and one replayable decision. The 16:45 Import shortage check (#43) found no eligible marker despite 192 current-source tariff buckets extending through the Dec 9 23:45 CET quarter.
- Export surplus #42 evaluated the 16:45 marker and skipped: “No profitable reachable target.” `--replay-decision=42` reproduced no-action. `--shadow-decision=42` matched self-consumption from 16:45 to 17:00 CET with no reported gap. Projected vs observed: grid import/export both rounded to 0.0 Wh, estimated bill cost approximately EUR 0.000 for both, battery throughput 107.0 vs 55.0 Wh, and minimum/end SoC 39.1% vs 40.0%, both above the 10.0% reserve. Observed solar spill is unavailable. The observed energy and cost are estimates.
- The comparison is partial because the captured projection ends Dec 9 at 16:45 CET. A read-only follow-up is scheduled for Dec 9 at 16:50 CET. No live rules changed; this result does not verify staged rollout.

### EMS web bridge deadlines

- EMS calls from the web bridge now have a 30-second elapsed deadline, with 90 seconds for network discovery. The existing 10 MiB cap per stdout/stderr stream remains in place. A deadline or output-cap failure terminates the child, including its process group on POSIX, and returns a bridge error without accepting partial output. Ordinary EMS error responses still retain their output for decoding.
- Offline evidence: all 12 web library tests passed, including a partial-output timeout, POSIX descendant termination, separate stdout/stderr cap checks, and successful and ordinary-error responses. Web typecheck with incremental output disabled and `git diff --check` passed. Production stayed running and no live rules were changed.

### Cloud refresh deadlines and poll isolation

- Daemon weather and tariff refreshes now run independently, with a 10-second deadline per provider request covering both headers and the response body. On deadline, the daemon aborts the request and ignores late results. A failed refresh leaves the previous snapshot in place. Local telemetry and strategy ticks remain independent of cloud refresh, and each telemetry tick holds its guard until all device tasks settle.
- Offline evidence: subprocess regressions separately stalled an Open-Meteo and a Tibber response body. Before each deadline, the other provider had persisted its snapshot, multiple battery polls had run, and the pending strategy had been acknowledged. A late successful body was not saved. All 301 repository tests and core, daemon, and EMS typechecks passed. Production stayed running and no hardware commands were issued.

### Bounded diagnostic log retention

- The daemon prunes diagnostic logs older than 30 days and keeps at most the newest 50,000 rows, ordered by timestamp and then ID. Startup and periodic maintenance remove up to 5,000 rows per transaction; the daemon yields between batches and checks once per minute after a backlog clears. Pruning frees SQLite pages for reuse and does not compact the database file.
- Offline evidence: the retention regression removed old rows in batches, enforced the count cap for tied timestamps, and replayed an economic decision using its unchanged captured inputs after both passes. All 302 repository tests and core, daemon, and EMS typechecks passed. Production stayed running; live pruning will start on the next daemon restart.

### Rate-limited daemon notices and failures

- Repeated scheduler skip notices, verbose diagnostics, warnings, and errors now emit the first occurrence immediately and group identical messages by severity. Repeats produce a counted summary at most once per minute, including when a burst stops before the next flush. The in-memory tracker is bounded to 512 messages; strategy changes and lifecycle notices still log immediately.
- Offline evidence: deterministic tests verified the first notice and failure, repeat counts across successive windows, and distinct failures. A daemon subprocess with failing battery telemetry verified the first error and multiple summaries on both stderr and SQLite. All 304 repository tests and core, daemon, and EMS typechecks passed. Production stayed running and no live rules were changed.

### Solar curtailment expiry and recovery

- The daemon now reconciles solar production once per site/provider on each poll. A curtailment requires a current-source tariff for the active quarter and recent confirmation that production is enabled. The daemon saves ownership before issuing the disable command. It restores owned production at quarter expiry, when tariff coverage disappears or changes source, when the rule is disabled, or after an unconfirmed disable. Unconfirmed restores retry after 30 seconds; failed writes no longer latch the price marker for the full quarter.
- Offline evidence: seven regression cases passed, covering expiry despite another negative quarter, missing and invalidated tariffs, disabling the rule, an interrupted write, restoration retry, and a provider already disabled independently. All 308 repository tests and daemon and EMS typechecks passed. Production stayed running. Older curtailments have no ownership record and cannot be distinguished reliably from manual disables. On-site load and battery headroom guards still need implementation before rollout.

### Solar curtailment load and battery guards

- Full provider shutoff requires one enabled site grid meter, fresh power readings (at most 15 seconds old), and at least 100 W of measured export remaining after subtracting the candidate provider's production. The daemon curtails at most one provider per site so two cutoffs cannot spend the same measured surplus. It rechecks the guard during curtailment and restores production if export is no longer sufficient or telemetry becomes unavailable.
- Every managed battery must report 100% SoC and zero power, with no active manual override. This protects immediate charging headroom regardless of the solar forecast and prevents battery discharge from being counted as surplus PV. The initial thresholds are conservative and remain subject to live verification.
- Offline evidence: all 16 solar-control tests and all 317 repository tests passed. Regressions covered PV needed for load, battery headroom and discharge, missing or stale telemetry, automatic restoration, and competing providers. Daemon typecheck and `git diff --check` passed. No live rules were changed.

## Baseline findings and review evidence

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

- Check a box (`[x]`) when implementation is complete. Record offline evidence where available; live/shadow and test-use verification are separate rollout tasks.
- Keep the evidence source next to each item when marking it done (commit, test name, log date).
- Do not check a parent item until all of its sub-items are done.

## Implementation order

- [x] **1. Make automated actions bounded and repeatable.**
  - [x] Persist the effective hardware-rounded SoC target and use that same value for validation, command, status, and completion — Indevolt whole-percent completion regression
  - [x] Re-run profitability/headroom checks after rounding before commanding — economic gate uses whole-percent targets and compares solar spill
  - [x] Give price-driven forced actions and prep a separate expiry; keep explicit daily/manual schedule end semantics — scheduler deadline and handoff regressions
  - [x] Stop at expiry, when fresher data invalidates the decision, or on stalled/unconfirmed action; return to self-consumption — scheduler deadline, revalidation, and stall regressions
    - [x] Revalidate active Import shortage and Export surplus after tariff or forecast revisions — scheduler tests assert the self-consumption RPC and cleared runtime
    - [x] Track confirmed SoC progress and retire a stalled action without repeating its marker — charge and discharge stall regressions
  - [x] Recover persisted interrupted automatic writes and expired actions after restart — scheduler pending-write/expiry regressions; live confirmation remains below
  - [x] Bound delayed-charge prep by its specific handoff/window and release it if the paired delayed-charging decision is no longer viable — prep handoff expiry regression
  - [x] Deduplicate actions by price window across midnight (no double-trigger on 03:15-type markers) — cross-midnight marker regression
  - [x] Distinguish retryable input gaps from completed economic decisions — no-marker journal reasons, unavailable inputs and marker-deduplication regressions
  - [x] Stop active automation when its saved item is removed or disabled — daemon active-item stop guard; device write failure remains retryable
- [x] **2. Add a shared, time-ordered SoC projection.**
  - [x] Start from fresh state and project up to 24 hours of available price/forecast/load buckets, including published tomorrow prices — daemon projection and shortened-tariff regressions
  - [x] Compare baseline self-consumption against each action candidate (no-action trajectory) — shared projection fixtures; live integration in phase 4
  - [x] Model per-direction efficiency, charge/discharge power limits, configured reserve, usable capacity, and solar spill — shared projection fixtures
  - [x] Include house load in every covered bucket and track data gaps explicitly — shared projection rejects missing load, solar, or tariffs
  - [x] Skip unavailable economic starts and release invalidated active economic actions to self-consumption — contiguous-data and revalidation regressions
  - [x] Evaluate headroom from forecast PV net of household load — baseline/candidate spill comparison and sunny-recovery fixture
  - [x] Treat 100% as a battery limit, not the default goal of a grid purchase — projection-derived target regression
- [ ] **3. Give import and export the same economic decision.**
  - [ ] Use actual all-in interval import prices and net export rates for every decision
  - [x] Require each incremental grid-charge tranche to have an identified later use (avoided retail import or net export revenue where allowed) — marginal later retail displacement check
  - [x] Apply wear and margin per delivered kWh to the marginal modeled bill benefit after losses — shared economic gate and narrow-spread regression; tariff calibration remains open
  - [ ] Configure/measure efficiency and wear; validate tariff mapping and keep conservative settings pending calibration
  - [x] Compare against the no-action trajectory, including foregone solar capture and alternative uses of stored energy — economic projection tests
  - [x] Never select an unprofitable interval just because a moving-average marker is nearby; never extend a profitable action into a later unprofitable rate — current-quarter gate and expiry regression
  - [x] Handle zero and negative rates explicitly, with no automatic full-charge exception by default — solar-only delayed charging and economic gate regressions
  - Note: at 85% round trip, import at 0.200/kWh costs 0.235/kWh delivered before wear; a later rate of 0.240/kWh leaves only ~0.005/kWh.
- [x] **4. Wire strategy roles through the daemon and EMS evaluator.**
  - [x] Import shortage buys only the profitable amount needed before solar recovery or to offset identified expensive load, including an explicit reserve guard — 25% → 29% scheduler regression
  - [x] Keep Delayed charging solar-only; forced grid purchases belong to Import shortage — negative-price Delayed charging regression
  - [x] Export surplus sells only truly spare energy when net compensation exceeds the value of keeping it, including replacement cost if the house would buy it back — 95% scheduler target and export replacement-cost regressions
  - [x] Prevent competing built-ins from simultaneously using the same headroom or stored energy — persisted per-battery reservation and competing-claim regressions
  - [x] Replace blanket same-day suppression with action/window-level arbitration once the shared projection from (2) is in place — tariff-quarter arbitration and legacy suppression regression
  - [x] Preserve explicit schedules and Now Mode through the existing plan and daemon-owned intent paths — interleaved command/plan and rejected-write regressions
- [ ] **5. Validate live behavior before enabling.**
  - [x] Make the economic evaluator read-only and share target selection and marker eligibility — captured-decision replay and missing-marker regressions
  - [x] Label hindsight runs and retain exact decisions and bounded as-of inputs — evaluator, journal and archive replay runner; savings verification remains below
    - [x] Capture bounded economic decision inputs and replay without newer tariff or forecast data — scheduler replay and journal retention regressions
  - [x] Add regression cases:
    - [x] Sunny tomorrow → zero unnecessary grid energy (no charge to 100% when solar would fill it) — economic gate sunny-recovery fixture
    - [x] Cloudy day with profitable partial top-up — economic gate partial top-up fixture
    - [x] Narrow spread after losses and wear → no action — economic gate narrow-spread fixture
    - [x] Negative rates with solar headroom — negative-price Delayed charging and solar spill fixtures
    - [x] Reserve shortfall before sunshine — economic gate rejects export below reserve even with profitable current rates and abundant solar later; all 9 projection tests passed
    - [x] Missing/gapped forecast, price, or load data → safe fallback — projection and economic-gate coverage fixtures
    - [x] Cross-midnight repeated markers → single action — cross-midnight marker regression
    - [x] Rounded hardware target (e.g. 99.05% → 99%) completes correctly — Indevolt whole-percent completion regression
    - [x] Stale active plan / restart recovery — persisted expiry and uncommitted-write regressions
    - [x] Lost prep handoff (prep without delayed charging) — prep handoff expiry regression
    - [x] Export with no spare energy or with expensive replacement → skip — reserve and replacement-cost regressions; exact skip #42
  - [ ] Run shadow decisions for Import shortage and Export surplus vs current self-consumption; log expected vs observed bill cost, energy throughput, solar spill, reserve, rates, and reason per action/skip
    - [x] Add a read-only report comparing captured decisions to observed energy, cost, and reserve — shadow report and CLI regressions
    - [x] Collect prospective decisions for disabled economic strategies without device writes — disabled Import shortage and Export surplus shadow scheduler regressions
  - [ ] Enable Import shortage first, verify, then Export surplus; confirm the combined plan never sells energy the house soon needs to buy back

### Additional work before rollout

- [ ] **Command ownership and recovery (phase 1).**
  - [x] Daemon owns battery writes; EMS submits a versioned intent and returns pending/applied/failed per battery — Now Mode queue and command-status API tests
  - [x] Keep requested vs observed state distinct so API/history cannot imply a failed command succeeded — rejected Now Mode regression
  - [x] Reconcile after timeout/restart/partial writes; single transaction for applied-state + runtime updates — persisted Now Mode recovery and atomic applied-state commit
  - [x] Cover interleaved manual commands and plan saves — plan save during device write regression
  - [x] Reject commands for disabled batteries; keep monitoring policy separate — disabled Now Mode regression; telemetry remains independent
  - [x] Timed overrides expire independently of observed power; failed restore remains pending for retry on later polls — daemon restore guard
  - [x] Missing battery poll does not skip fallback/expiry handling — scheduler no-telemetry expiry and daemon restore path
  - [ ] Verify native reserve enforcement on Indevolt before relying on it
- [ ] **Units and current rates (phases 2–3).**
  - [x] Remove raw-irradiance (W/m²) substitution for solar power (W); keep weather vs calibrated AC output distinct — uncalibrated/gapped PV regressions
  - [ ] Validate interval coverage, observation age, units, and source identity at the decision boundary
  - [ ] Use actual marginal import/export rates for the configured contract, including energy-dependent taxes/fees
  - [x] Treat missing tomorrow prices as normal no-action/re-evaluate, not an error fill — daemon economic-gate coverage regression
  - [x] Retain historical data for analysis without leaking it into live tariff windows — shortened-horizon and source-switch regression
  - [x] Test Tibber home selection, source switching, shortened horizons, and timestamp gaps — price plugin, daemon database and scheduler tests
- [x] **Solar production control safeguards (implementation).**
  - [x] Make curtailment an expiring site-level decision, not a latched marker
  - [x] Never curtail PV that would serve on-site load or charge the battery within headroom — measured residual export and full-battery guards
  - [x] Keep curtailment consistent with the battery solar forecast/headroom — measured headroom takes priority over forecast surplus
  - [x] Restore production when rates disappear, the built-in is disabled, or a request fails
  - [x] Do not suppress a failed request for the whole price interval
- [ ] **History and operations (phase 5 / follow-up).**
  - [x] Archive quarter-hour replay inputs and successful tariff/forecast revisions by default; expire whole UTC months after 16 retained month files
  - [x] Reconstruct as-of inputs and carry independent winter-policy SoC trajectories across multiple days — replay runner and 25-hour fixture
  - [ ] Reproduce a journal projection from an overlapping archive capture (no-marker screening cross-checked at #253/#254), and benchmark the full saved built-ins (including delayed charging and prep) over covered periods
  - [ ] Measure real monthly storage growth and capture gaps after deployment
  - [x] Measure interval energy from meter totals or aggregated power readings with coverage/outage checks; keep real-time state separate — spike, gap, boundary, and migration regressions
  - [x] Select the historical household profile for each target's local weekday — Amsterdam midnight and daemon projection regressions
  - [x] Add DST fall-back/spring-forward fixture days and define the weekday for overnight tariffs — Amsterdam day grids and fixed-tariff tests
  - [x] Decouple cloud refresh from local control; enforce network deadlines and avoid overlapping ticks on per-device failure — stalled weather/tariff subprocess tests and the existing all-settled telemetry guard
  - [x] Bound the web bridge (elapsed timeout) and cap output — subprocess deadline, descendant termination, and output-cap regressions
  - [x] Deduplicate repeated notices and summarize persistent failures — repeat-window and daemon stderr/SQLite regressions
  - [x] Bound diagnostic log retention while keeping decision records needed for replay — age/count pruning and captured-decision replay regression
  - [ ] Profile baseline read patterns before changing history/forecast loading

## Implementation handoff

1. After more uninterrupted archive collection, run covered multi-day winter comparisons and cross-check a journal decision whose timestamp overlaps the archive. Recheck #42 once its observation horizon closes. Measure file growth and gaps across a full month.
2. Keep the existing built-ins under read-only review: compare Export surplus against the cost of later buyback, and give Delayed charging/prep credit only for additional PV capture or lower bills. Profile live read patterns only if changing history loading or if polling shows a bottleneck.
3. Before changing live dispatch, verify Indevolt reserve and hold/release support, confirm contract marginal import/export rates, calibrate efficiency/wear, and collect prospective evidence. Enable and verify in stages only after those checks.
