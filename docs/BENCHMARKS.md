# Benchmarks & Scoring Methodology

Last updated: `2027-01-01` (`data/model-benchmarks.json`, schema v1).

## Sources

- Artificial Analysis Intelligence Index v5.1 / v5.1.1, including per-effort score, output tokens, and cost per task
- FrontierCode 2.0
- Terminal-Bench 4.1 (`tbench.ai`)
- Terminal-Bench-Science 0.1
- AutomationBench 1.5
- LMArena / WebDev Arena
- HLE-Diamond
- Google DeepMind SWE-sweep / FrontierSWE 2
- Vals AI SWE-bench Multimodal
- T3 Code `usage-model-rates.json` (reference API pricing per 1M tokens)

## Verified Model Snapshot (Dec 2026)

| Slug | Lab | Cost Index | API Ref (In/Out per 1M) | AA v5.1 | FrontierCode 2.0 | TB 4.1 | WebDev Arena | Notes |
| --- | --- | ---: | --- | ---: | ---: | --- | ---: | --- |
| `claude-opus-5-6` | anthropic | `2.0x` | `$4 / $20` | `65` | `57.6%` (`56.0%` med) | `70.3–73.0%` | `1914` | TB-Science `79.3%`, AutomationBench `63.0%`, HealthBench `76.7%` |
| `claude-fable-5-2` | anthropic | `4.0x` | `$8 / $40` (fast `$16 / $80`) | `62` | `50.2%` | — | — | HLE-Diamond `80.2%`, LMArena Text `1506` |
| `gpt-6.3-astra` | openai | `4.0x` | `$8 / $40` | `61` | `44.1%` | `67.3–68.2%` | `1933` | TB-Science `78.9–82.9%`, LMArena Text `1552`, SWE-bench MM `43.13%` |
| `claude-sonnet-5-6` | anthropic | `1.0x` | `$2 / $10` | `59.1` | `52.1%` | `67.9–69.4%` | — | TB-Science `74.9%` |
| `gemini-4-neon` | google | `1.5x` | `$3 / $15` | `59.1` | `46.2%` | `61.2–65.2%` | — | AutomationBench `71.0%`, SWE-sweep `39.0%` (AGY) / `12.8%` (Mini), HealthBench `75.1%` |
| `gemini-pro-orchestrator-neon` | google | `1.1x` | `$3 / $15` (ref) | — | — | — | — | Planner (Neon) + fast executor; no raw published score |
| `claude-opus-5-5` | anthropic | `2.0x` | `$4 / $20` | `55` | — | `65.8%` | `1821` | Previous-gen Opus baseline |
| `gemini-4-carbon` | google | `2.0x` | `$4 / $20` | `55` | — | — | — | FrontierSWE 2 `61.2%`, SWE-sweep Mini `9.6%` |
| `gemini-pro-orchestrator` | google | `1.4x` | `$4 / $20` (ref) | — | — | — | — | Planner (Carbon) + fast executor; no raw published score |
| `claude-sonnet-5-5` | anthropic | `1.0x` | `$2 / $10` | — | — | `63.9%` | — | Previous-gen Sonnet baseline |
| `gpt-6.2-sol` | openai | `1.0x` | `$2 / $10` | `54` | — | — | `1756` | Workhorse OpenAI tier |
| `gemini-helium` | google | `0.75x` | `$1.50 / $7.50` | `55` | `37.0%` | `60.6%` | `1754` | SWE-sweep `18.9%` (AGY) / `9.1%` (Mini); strong effort sensitivity |
| `gpt-6.1-terra` | openai | `0.5x` | `$1 / $5` | `47` | — | — | — | Fast OpenAI tier |
| `claude-haiku-5-5` | anthropic | `0.05x` | `$0.10 / $0.50` | `34` | — | — | — | Compact coding `66.8` |
| `gemini-4-hydrogen` | google | `0.75x` | `$1.50 / $7.50` | `51` | — | — | — | SWE-sweep `13.5%` (AGY) / `5.3%` (Mini) |
| `gpt-6-luna` | openai | `0.25x` | — | `24` | — | — | — | Lightweight iteration tier |

Cells marked `—` mean no verified public score was recorded in this snapshot. This table lists officially reported values for reference; routing uses the evidence below.

## Area Scores

One general number cannot route every task: GPT-6.3 Astra trails Claude Opus 5.6 on the general index but leads it on 3D, legal, and office work. Each area is scored from the public benchmarks that test it. Nobody assigns these scores by hand.

| Area | Evidence | Floor |
| --- | --- | ---: |
| `general` | General index only | 76 |
| `backend_coding` | [FrontierCode-AA 2.0 (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking), [Terminal-Bench 4.1, AA run (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking) | 78 |
| `frontend_ui` | [WebDev Arena (Elo)](https://www.benchleader.com/benchmarks/lmarena_webdev) | 78 |
| `architecture_reasoning` | [HLE-Diamond (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking), [CritPt v2 (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking) | 80 |
| `workflows_orchestration` | [AutomationBench-AA v1.5 (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking) | 74 |
| `debugging_audit` | [FrontierCode-AA 2.0 (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking), [Terminal-Bench 4.1, AA run (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking) | 80 |
| `fast_iteration` | General index only | 70 |
| `graphics_3d` | [AA-3D v2 (Elo)](https://artificialanalysis.ai/methodology/intelligence-benchmarking) | 76 |
| `writing` | [Arena creative writing (Elo)](https://www.benchleader.com/benchmarks/lmarena_text_creative) | 76 |
| `multilingual` | [Arena non-English text (Elo)](https://www.benchleader.com/benchmarks/lmarena_text_non_english) | 74 |
| `office_documents` | [GDPval-AA v2.1 (Elo)](https://artificialanalysis.ai/evaluations/gdpval-aa), [AA-Briefcase v1.1 (Elo)](https://artificialanalysis.ai/methodology/intelligence-benchmarking), [GDP.pdf v1.1 (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking) | 76 |
| `research_facts` | [AA-Omniscience v1.1 accuracy (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking), [AA-Omniscience v1.1 non-hallucination (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking) | 78 |
| `science_math` | [HLE-Diamond (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking), [CritPt v2 (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking), [Terminal-Bench-Science 0.1 (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking), [FrontierPhysics (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking) | 80 |
| `vision` | [MKA (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking) | 76 |
| `health` | [HealthBench Professional (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking) | 80 |
| `legal` | [Harvey LAB-AA (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking) | 80 |
| `finance` | [ATLAS-Finance-AA (%)](https://artificialanalysis.ai/methodology/intelligence-benchmarking) | 80 |

Floors are policy choices, not measurements; override them with `roleFloors` in your config.

Raw values live in `models[slug].evidence` in their own unit, filed under the effort that was measured. Arena boards are dated 2026-12-28 (WebDev: 2026-12-29); everything was read on 2027-01-01.

**Formula**, in `src/area-scores.mjs`:

1. **Common scale.** Each benchmark is mapped onto Intelligence Index points by matching mean and spread over every `model@effort` that has both. Fewer than 8 pairs means the benchmark is not used.
2. **Gap.** `gap = mapped benchmark - general index` at the measured effort. Between two measured efforts the gap is interpolated; outside them the nearest one is held.
3. **Blend.** `points = index[effort] + sum(gaps) / (benchmarks + 1)`. The general index counts as one more benchmark, so a single noisy source cannot decide an area alone.
4. **Score.** `clamp(34.4 + 0.87 × points, 0, 100)`. Both constants come from the least-squares line between the previous role scores and the index, so floors keep their meaning.

`scoreBasis` in each candidate says how solid the score is:

| Basis | Meaning |
| --- | --- |
| `measured` | Every input was published at this effort. |
| `estimated` | An area benchmark was published at another effort and shifted. |
| `general` | The model has no published result for this area; only its general index counts. |
| `manual` | Hand-entered `scores` from a custom benchmark file, or lab defaults for an unknown model. |

Scores at `high` effort (`~` estimated, `?` general):

| Area | `claude-opus-5-6` | `gpt-6.3-astra` | `claude-fable-5-2` | `claude-sonnet-5-6` | `gpt-6.2-sol` | `gemini-4-neon` | `gemini-helium` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `general` | 87.5 | 84.9 | 84.9 | 81.4 | 78.8 | 84.0 | 77.9 |
| `backend_coding` | 87.5~ | 84.4~ | 83.2~ | 81.6~ | 79.2~ | 82.6~ | 76.2~ |
| `frontend_ui` | 88.0 | 89.0~ | 84.0~ | 81.4? | 77.1~ | 80.4~ | 75.7~ |
| `architecture_reasoning` | 85.5~ | 85.3~ | 87.4~ | 79.4~ | 78.2~ | 81.3~ | 77.1~ |
| `workflows_orchestration` | 87.8~ | 83.9~ | 83.1~ | 81.6~ | 76.4~ | 86.1~ | 80.4~ |
| `debugging_audit` | 87.5~ | 84.4~ | 83.2~ | 81.6~ | 79.2~ | 82.6~ | 76.2~ |
| `fast_iteration` | 78.0 | 78.0 | 78.0 | 78.0 | 78.0 | 78.0 | 77.9 |
| `graphics_3d` | 85.3~ | 89.1~ | 82.5~ | 82.4~ | 82.8~ | 83.4~ | 77.9? |
| `writing` | 85.1~ | 85.2~ | 82.8~ | 82.8~ | 78.8? | 82.7~ | 77.2~ |
| `multilingual` | 84.5~ | 86.7~ | 81.5~ | 82.2~ | 78.8? | 83.5~ | 77.3~ |
| `office_documents` | 82.5~ | 88.4~ | 83.9~ | 78.5~ | 77.7~ | 80.9~ | 74.8~ |
| `research_facts` | 85.7~ | 77.7~ | 81.3~ | 81.4~ | 76.1~ | 84.3~ | 78.8~ |
| `science_math` | 86.4~ | 87.0~ | 86.7~ | 80.1~ | 78.8~ | 81.9~ | 76.6~ |
| `vision` | 86.5~ | 84.8~ | 85.1~ | 80.6~ | 78.8? | 84.8~ | 78.9~ |
| `health` | 91.7~ | 79.0~ | 83.9~ | 87.9~ | 78.9~ | 80.5~ | 77.9? |
| `legal` | 82.6~ | 94.5~ | 81.9~ | 78.7~ | 83.9~ | 80.6~ | 77.9? |
| `finance` | 88.2~ | 86.4~ | 83.1~ | 83.4~ | 77.4~ | 82.7~ | 77.9? |

**Optimization.** The area score is only the quality half. The route is still `score + efficiencyPenalty + quota + telemetry`, so a cheaper model wins whenever the quality gap is smaller than the cost gap. [Complexity](#complexity) limits how much of the score counts. `areaScoreCaps.fast_iteration = 78` stops quick tasks from paying for quality they cannot use.

**Limits**

- **Estimates run high at low effort.** GDPval-AA publishes every effort for 8 models. Predicting the lower efforts from the top one overshoots by 4.7 points at `low`, 2.9 at `medium`, 1.6 at `high`, and 0.6 at `xhigh`.
- **Some areas have no direct benchmark.** `architecture_reasoning` uses hard-reasoning tests as a stand-in, and `debugging_audit` shares its evidence with `backend_coding`.
- **`vision`, `writing`, `multilingual`, `graphics_3d`, `workflows_orchestration`, `health`, `legal`, and `finance` rest on one benchmark each.** MMMU-Pro was left out because only 5 models have it. Harvey LAB-AA scores are all low (0.6% to 17.5%), so treat the legal ranking as relative.
- **Harnesses disagree.** The official AutomationBench 1.5 puts Gemini 4 Neon (71.0%) above Claude Opus 5.6 (63.0%); the Artificial Analysis run puts Opus (91.8%) above Neon (89.3%). The Artificial Analysis run is used because it covers every model.
- **Several sources also feed the general index**, so the area and the index are not fully independent.
- **Health, legal, and finance scores rank models.** They do not replace a professional's review.

## Effort Calibration & `turnBurn`

Models do not degrade the same way at low effort. Claude Opus 5.6 keeps `59` of its `65` points at `low`, while GPT-6.3 Astra falls from `61` to `39`. Each model therefore carries its own per-effort evidence in `models[slug].efforts`.

Each cell is Intelligence Index · output tokens per task · cost per task:

| Slug | low | medium | high | xhigh | max |
| --- | ---: | ---: | ---: | ---: | ---: |
| `claude-opus-5-6` | 59 · 30.9k · $1.42 | 59 · 34.4k · — | 61 · 44.8k · $2.20 | 62 · 68.2k · $3.35 | 65 · 200k · $11.54 |
| `claude-fable-5-2` | 51 · 45.8k · — | 54 · 54.7k · — | 58 · 122k · — | 59 · 198k · — | 62 · 334k · $32.67 |
| `gpt-6.3-astra` | 39 · 3.92k · — | 54 · 9.84k · — | 58 · 17.1k · — | 59 · 23.9k · — | 61 · 52.6k · $9.33 |
| `claude-sonnet-5-6` | 46 · 24.6k · — | 49 · 32.1k · — | 54 · 56.7k · $1.40 | 57 · 100k · $2.80 | 59 · 223k · $7.96 |
| `gemini-4-neon` | 39 · 25.6k · — | 51 · 57k · — | 57 · 102k · — | 59 · 158k · $10.79 | — |
| `claude-opus-5-5` | 32 · 23.6k · — | 45 · 53.3k · — | 48 · 72.9k · — | 54 · 125k · — | 55 · 202k · $12.22 |
| `gemini-4-carbon` | 50 · 92.3k · — | 53 · 115k · — | 55 · 134k · $8.74 | — | — |
| `claude-sonnet-5-5` | 23 · 27.1k · — | 28 · 38.9k · — | 38 · 73.1k · — | 46 · 152k · — | 52 · 349k · $12.24 |
| `gpt-6.2-sol` | 36 · 8.09k · — | 48 · 16.8k · — | 51 · 23.9k · — | 52 · 27.9k · — | 54 · 45.4k · $1.14 |
| `gemini-helium` | 25 · 13.9k · — | 40 · 44.3k · — | 50 · 96.4k · — | 55 · 166k · $3.78 | — |
| `gpt-6.1-terra` | 25 · 5.58k · — | 34 · 13.7k · — | 38 · 20.5k · — | 41 · 30.2k · — | 47 · 66.3k · $1.08 |
| `claude-haiku-5-5` | 17 · 39.8k · — | 22 · 70.2k · — | 26 · 109k · — | 31 · 164k · — | 34 · 281k · $2.28 |
| `gemini-4-hydrogen` | 22 · 16k · — | 36 · 45.7k · — | 47 · 97.3k · — | 51 · 172k · $3.72 | — |
| `gpt-6-luna` | 9 · 3.53k · — | 16 · 23.5k · — | 19 · 40.7k · — | 21 · 52.7k · — | 24 · 89.6k · $0.27 |

Source: model pages at `artificialanalysis.ai/models/<slug>`, the leaderboard at `artificialanalysis.ai/leaderboards/models`, and `artificialanalysis.ai/articles/claude-opus-5-6-and-sonnet-5-6`, read 2027-01-01. The Opus 5.6 `high` cost ($2.20) comes from secondary coverage of the same index. `—` means no published value was found.

**Quality.** `effectiveBenchmarkScore` is the [area score](#area-scores) at that effort. If an effort has no published index, it is the model's best index plus a default delta (median of the measured models).

**Burn.** `turnBurn = costPerTask / $0.80`, so Opus 5.6 at `medium` is about `2x`. The cost is, in order:

1. **Measured:** the published cost at that effort.
2. **Estimated:** the cost at the nearest effort that has one, times `(token ratio) ^ 1.16`. If that effort has no published token count, a default share is used (median of the measured models).
3. **Price-only:** no published cost at all, so `baseCostIndex` is scaled by the default shares.

The exponent was fitted on the five efforts where both values are published. Leaving each one out in turn, the estimate misses by 2% to 20%. It predicts $1.33 for GPT-6.3 Astra at `medium`, against a reported $1.20 that was not used in the fit.

**Orchestrators** have no published score or cost. `proxy` scores and charges them as their planner model at `medium`, which is an assumption.

**Limits.** API cost only approximates how each subscription counts usage. Local telemetry still adjusts the result.

`efficiencyPenalty = -log2(1 + turnBurn) × efficiencyWeight × burnSensitivity`

`burnSensitivity` increases automatically as session (`5h`) usage climbs (`0.85` at `<25%`, `1.25` at `<50%`, `2.0` at `<75%`, `3.0` at `>=75%`). It is then divided by `clamp(paceRatio, 0.5, 2)`, so cost matters less when [weekly quota](#weekly-pacing-formula) would be left over and more when it would run out early. If the reset time is unknown, it adds `+0.6` at weekly usage `>= 75%` and drops by 15% (not below `0.75`) under `20%`. [Complexity](#complexity) changes some of these limits.

The router picks the highest `creditedScore + efficiencyPenalty` among efforts that still clear `roleFloors[useCase]`, unless the user explicitly pins an effort in `smart-router.config.json` (`forcedEfforts`).

## Complexity

All the differences live in one table, `COMPLEXITY_POLICY` in `src/router-engine.mjs`:

| Rule | `easy` | `normal` | `hard` |
| --- | --- | --- | --- |
| Floor | area floor `- 8` (no change for `fast_iteration`) | area floor | area floor |
| Score that counts (`creditedScore`) | up to the floor | up to the floor `+ 3`, and up to `+ 12` with a weekly surplus | all of it |
| `paceRatio` used for cost | at most `1` | at most `2` | at most `2` |
| `burnSensitivity` | no limit | no limit | at most `0.7` |
| Extra effort step at `paceRatio >= 1.5` | no | no | yes |
| Lower effort at the 5h downgrade limit or on a `slow_down` week | yes | yes | no |
| Lower effort at the 5h emergency limit | yes | yes | yes |
| Penalty inside the hard work reserve | `-30` | `-30` | `0` |
| Near-tie: the cheapest wins within | `1` | `0.5` | `0.1` |

**Weekly surplus.** Normal work gets `9 × clamp((paceRatio - 1) / 0.5, 0, 1)` extra points of credit, per pool. Quota that would be lost at the reset buys better work, and the extra disappears as soon as the pool is back on track.

The cap only affects ranking. `effectiveBenchmarkScore` is always the real score. Because near-ties go to the cheapest option, the first candidate can have a slightly lower `totalScore` than the second.

**Inferred value**, first match wins:

| Condition | Complexity |
| --- | --- |
| Role or mode `quick` | `easy` |
| Large scope, or high/critical risk that is not small scope | `hard` |
| Small scope, low/medium risk | `easy` |
| Anything else | `normal` |

Planners and auditors use `hard` when the task is hard, otherwise `normal`. An explicit `complexity` always wins for the role it was asked for.

**Hard work reserve.** `hardWorkReservePct` (default `15`) applies to the weekly and the 5h window. A pool is inside its reserve when the quota left is at or below it. The weekly reserve shrinks in a straight line to `0` over the last 24h before the reset, and the 5h reserve over the last 60 minutes. With an unknown reset it stays whole.

**Retry.** `failedAttempt` raises an inferred complexity by one level. Only candidates that score above the failed pair count as meeting the floor, and `areaScoreCaps` are ignored, since the failure showed that quality mattered. If nothing scores higher, the best other model is returned with `noUpgrade: true`.

**Order.** Usable pools before exhausted ones, then candidates that meet the floor, then `totalScore`.

**Example.** Pools on track at 5% of their 5h window:

| Task area | `easy` | `normal` | `hard` |
| --- | --- | --- | --- |
| `backend_coding`, three subscriptions | `gpt-6.1-terra@high` (`0.35x`) | `gpt-6.2-sol@xhigh` (`0.81x`) | `claude-opus-5-6@high` (`2.75x`) |
| `backend_coding`, only Claude | `claude-sonnet-5-6@low` (`0.66x`) | `claude-sonnet-5-6@high` (`1.75x`) | `claude-opus-5-6@high` (`2.75x`) |

**Limits**

- **Inference reads words, not the code.** Length alone never makes a task `hard`, but words such as "platform" do. Pass `complexity` when you know it.
- **Quota can outweigh quality between pools.** With very different quotas, hard work can go to a pool with quota to spare and get a model that scores slightly lower than the one normal work gets elsewhere. This happened in about 1% of random quota mixes, mostly in `research_facts`, by at most 3 points.
- **Cheaper implementers get more audits.** Normal work now often goes to a model below the confidence needed to skip an audit, so more light audits are offered. Passing checks (`hasAutomatedChecks`) or small scope still skip them.

## Weekly Pacing Formula

`paceRatio = (100 - weeklyUsed) / max(100 - elapsedWeeklyPct, 1)`

`1` means on track, above `1` means quota will be left over at the reset, and below `1` means it will run out early.

- **Status:** `spend_more` above `1.15`, `slow_down` below `0.87`, otherwise `on_track`.
- **Near the wall:** at `weeklyUsed >= 92%` the ratio is capped at `1`, because one heavy task could use up what is left.
- **Per day:** `perDayPct` is the quota left divided by the days left, or all of it in the last 24h.

For each active pool with usage-limit telemetry:

1. **Hard wall:** if unavailable, `5h >= 95%`, or `weekly >= 98%`, adjustment = `-60`.
2. **5h protection:** `-5` at `5h >= 70%`, `-12` at `5h >= 85%`.
3. **Weekly pace:** `clamp(log2(paceRatio) × 10, -12, +12)`.
4. **Unknown reset:** without a reset time, compare with the average pool instead: `clamp(-(weeklyUsed - avgWeeklyUsed) × 0.3, -10, +12)`.

An exhausted pool (step 1) always sorts after usable ones, even if nothing else meets the floor.

`capacityWeight` in `poolRules` scales steps 3 and 4 when they are positive. Total adjustment is clamped to `[-18, +14]` (except hard walls at `-60`).

**Example.** A pool is 81% used, 87% of its week is gone, and 22h are left. `paceRatio = 19 / 13 = 1.46`, so the status is `spend_more`, the plan is to spend the remaining 19%, and the adjustment is `log2(1.46) × 10 = +5.5`. Another pool is 60% used at 43% of its week: `40 / 57 = 0.70`, `slow_down`, `-5.1`. The first pool wins even though it is fuller.

**Effort.** `slow_down` lowers the maximum effort of heavy models by one step, except for hard work. For hard work, a ratio of `1.5` or more raises the maximum effort by one step, never above `xhigh`, except in `pro_saver` and `api_budget`. The 5h, quick-work, pool, and audit caps apply afterwards, so they still win.

**Limit.** The 5h window bounds how fast a surplus can be spent, and the router does not model it. `perDayPct` can be more than the 5h windows allow in a day.

## Shared State

Each chat thread runs its own router process, so what they share lives in files under `$T3CODE_HOME`:

- **Leases** (`smart-router-leases.json`): counting work in progress, choosing, and reserving happen under one lock file. Each lease costs its pool `-6`, up to `-18`, and lasts 10 minutes or until `route_record_outcome`.
- **Telemetry** (`smart-router-telemetry.json`): updates use the same kind of lock.
- **Usage log** (`smart-router-usage.jsonl`): one line when a quota reading changes, kept about 60 days and at most 4 MB. No averages are computed yet, because resets, gaps, and use outside the router would make them wrong.

A lock left by a crashed process, or older than 5 seconds, is removed. After waiting 2 seconds the router goes on without the lock: it still returns a model, with `leaseId: null`.

## Telemetry & Diversity

- **Bayesian telemetry:** adjusts by `clamp((0.65 × (successRate - 0.85) + 0.35 × (auditCleanRate - 0.75)) × 18, -8, +5)` using a prior weight of `3` runs.
- **Cross-family auditor diversity:** awards `+6` to labs different from the implementer's lab so audits avoid correlated blind spots.

## Smart Adaptive Verification

Defaults live in `defaultVerificationPolicy` (`data/model-benchmarks.json`) and can be overridden with `verification` in `smart-router.config.json`.

**Implementer confidence** starts at `effectiveBenchmarkScore` and is adjusted:

- `-6` when at least 2 audits are recorded and the clean rate is below `0.8` (also blocks high confidence)
- `+2` when at least 3 runs are recorded with success `>= 90%` and clean audits `>= 85%` (or no audits yet)
- `-8` for canary models and `-10` below the role floor

High confidence requires a score `>= 84`, a margin `>= 5` over the floor, and no canary, below-floor, or clean-rate warning.

**Smart mode decisions**, first match wins:

| Condition | Decision |
| --- | --- |
| Quick mode, `fast_iteration`, or `easy` complexity, risk not critical | `skip` |
| Interactive, risk not critical, scope not large | `self_check` |
| Small scope, low/medium risk | `skip` |
| Small scope, high risk, high confidence, checks pass | `self_check` |
| High confidence, scope not large, low/medium risk | `skip` if checks pass, else `self_check` |
| Checks pass, scope not large, low/medium risk | `skip` |
| Critical risk | `full` (`light` if small and checks pass) |
| Large scope | `full` if high risk, else `light` |
| High risk | `light` if high confidence, else `full` |
| Anything else (low confidence, medium scope) | `light` |

**Audit tiers** cap the auditor's effort: `light` at `medium`, `full` at `high`. User pins in `forcedEfforts` take precedence.

**Quota stress** applies when the auditor's pool is at `5h >= 70%` or `weekly >= 85%`; the weekly limit does not apply when the reset time is known, the pool is not `slow_down`, and less than `92%` is used. An unstressed auditor that clears the floor is always preferred. If none exists, `light` becomes `self_check`, and `full` becomes `light` for critical risk or `self_check` otherwise. Hard-walled pools are never used for audits. Explicitly requested audits only drop from `full` to `light`, unless every cross-family pool is hard-walled. In `always` mode, stress turns `full` into `light` and low-risk `light` into `self_check`.
