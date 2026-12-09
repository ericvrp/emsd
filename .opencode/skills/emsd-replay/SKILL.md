---
name: emsd-replay
description: Use EMSD replay archives, decision journals, and telemetry to answer what a battery strategy did, why it skipped, what an updated algorithm would do, or whether it beats manufacturer self-consumption. Covers Import shortage, Export surplus, Delayed charging, prep, manual Now Mode, solar curtailment, and archive coverage.
---

# EMSD replay and strategy debugging

Run commands from the EMSD repository root. Read [question workflows](references/questions.md) to choose the evidence, then [strategy checks](references/strategies.md) for the item involved. Check `BATTERY_STRATEGY_IMPROVEMENT_PLAN.md` and current code for implementation and rollout status; dated entries can describe superseded behavior.

1. Establish the question, site/battery, local time and date range, strategy item, and whether manual interventions should be preserved or replaced in the simulation. Use Europe/Amsterdam for this installation, and convert to UTC for archives. Specify the offset for an ambiguous local hour during the DST fall-back.
2. Select the most direct evidence: exact captured decision, observed telemetry/history, as-of simulation, or hindsight estimate. Label each result accordingly. For a missed action, distinguish scheduling and eligibility, economic selection, device acknowledgement, and actual power/SoC response.
3. Check coverage first. Read each overlapping UTC month, including the preceding month if a revision, starting state, or completed interval could cross the boundary. Report the first and last usable data and material gaps. Stale telemetry, missing forecasts, and unpriced quarters are not zero production or free electricity.
4. Open archives and the operational database read-only. Keep comparisons offline; don't start production, refresh live providers, change strategy settings, or send device commands as part of replay.
5. Report the answer first, with the time and journal ID or coverage window, key inputs, and uncertainty. For savings comparisons, give a common baseline, energy/cost/throughput/SoC outcomes, and any terminal SoC imbalance.
