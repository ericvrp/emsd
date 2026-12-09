# Choose the workflow by question

| Question | Start with | What it can establish |
| --- | --- | --- |
| Why did it start or skip at a particular time? | Decision journal, strategy history, daemon logs | Recorded eligibility, selected target or skip reason, then whether a command was acknowledged and observed |
| Did that action or shadow candidate help? | Captured-decision outcome comparison | Projected alternatives and observed data over their shared covered interval |
| What would a new algorithm have done last week or this time last year? | Monthly archive | As-of simulation when the necessary revisions and state exist; otherwise a labeled hindsight estimate or a coverage gap |
| Would it have charged just before I did? | Manual strategy history and the latest usable inputs before the start | A point-in-time comparison with and without the tariff-marker gate, using the same starting SoC |
| Did replay capture work after restart? | Archive event counts, timestamps, file sizes, interval coverage, and daemon logs | Evidence of appends and any missing or stale input; one file is not proof of sustained collection |

## Exact decision and observed outcome

```sh
bun run dynamic-price-target:evaluate -- --list-decisions
bun run dynamic-price-target:evaluate -- --list-decisions --shadow-only --with-marker
bun run dynamic-price-target:evaluate -- --replay-decision=42
bun run dynamic-price-target:evaluate -- --shadow-decision=42
```

Replace `42` with the ID from the listing. Use the unfiltered list for missed actions; `--with-marker` hides no-marker records. The short-term economic journal covers Import shortage and Export surplus and is bounded by both age and row count. A missing row does not prove a rule was disabled or a decision never occurred. Exact replay uses the saved projection or screening outcome. A shadow selection was never sent to the device. Check `battery_strategy_history` and `daemon_logs` in the operational DB (use Bun SQLite with `readonly: true`) for applied mode, acknowledgements, failures and manual overrides.

The outcome comparison uses the capture's prices and stops at gaps. Compare the same reported interval across modeled and observed results. Call out partial data, mixed modes, and manual intervention. An observed-vs-modeled cost difference is not measured counterfactual savings.

## Monthly archive and multi-day simulation

```sh
bun scripts/read-replay-archive.ts 2026-12
TZ=Europe/Amsterdam bun scripts/replay-battery.ts BATTERY_ID 2026-12-09T08:30:00Z 2026-12-10T00:00:00Z
```

Replace the example with each relevant UTC month. The JSON Lines events come from monthly SQLite files next to the operational DB, under `replay/` (`data/replay/` by default). Summarize selected fields rather than dumping household settings or telemetry into a response.

- Use the archive event's `observedAt` as the availability cutoff. For each site and decision time, use the latest price/weather snapshots actually captured by then. Snapshot `generatedAt` can be older than a startup or rollover seed; it doesn't justify using the revision before capture.
- Quarter frames hold settings, runtime, telemetry, and the preceding completed interval. Use actual capture and sample timestamps; `quarterStart` is a bucket label. A stale `connected` reading is not a successful fresh poll. For actual outcomes, align on `completedInterval.periodStart`; it can belong to the previous month. Future observations are outcomes only, never decision inputs.
- Check expected UTC quarters against captured frames, gaps in contiguous published prices and PV inputs, coverage of measured intervals, and usable starting SoC. Report counts and timestamps by input kind. Retention covers the current UTC month and 15 preceding months; a missing file can also mean capture had not begun or was down. Compare file size with recorded event counts when assessing growth.
- Use `scripts/replay-battery.ts` with the selected battery ID and explicit offsets. It reconstructs the forecast and load inputs at quarter capture, compares four independent SoC trajectories, and scores them against measured quarter-average load/PV. It skips detected manual overrides, consumes no live commands, and restarts from fresh observed SoC only after a gap or physical setting change. Read the reported gaps, terminal stored-energy difference, and observed SoC separately. It also checks archived marker eligibility for automatic Import shortage and Export surplus when observations are usable, but does not reproduce the whole scheduler or execute those saved plans.
- Where as-of evidence is absent, use retained prices/forecasts only as a **hindsight estimate**, with assumptions about publication and settings stated. Do not silently fill holes with later forecast revisions or today's settings.

## Point-in-time hindsight diagnostic

```sh
TZ=Europe/Amsterdam bun run dynamic-price-target:evaluate -- --strategy=import-shortage --date=2026-12-08 --time=03:10:56 --marker-percentage=10 --verbose=meta,why,history
```

Replace the example with the requested strategy and verified timestamp/SoC. Available strategy values include `import-shortage`, `export-surplus`, `delayed-charging`, and `delayed-charge-prep`. This path reads retained operational history; setting a historical date does not make it an as-of replay. For a manual start, use the immediate pre-start timestamp from history, not a rounded quarter or the later price marker. The standard command is not a marker-free dispatch planner: use an offline projection with identical inputs to test a marker-free start separately.


For the overnight candidate benchmark, run
`TZ=Europe/Amsterdam bun scripts/evaluate-winter-manual-starts.ts BATTERY_ID FROM_ISO TO_ISO`.
This compares immediate release, hold, and a scheduled contiguous charge against self-consumption at each actual start. Check `startingSocAgeMinutes` before using a result; the retained data, current battery configuration and assumed tariff publication make all these results hindsight.
