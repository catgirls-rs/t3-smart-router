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

Cells marked `—` mean no verified public score was recorded in this snapshot. See `data/model-benchmarks.json` for normalized 0–100 role scores across `backend_coding`, `frontend_ui`, `architecture_reasoning`, `workflows_orchestration`, `debugging_audit`, and `fast_iteration`.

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
| `claude-opus-5-5` | — | — | — | — | 55 · — · $12.22 |
| `gemini-4-carbon` | 50 · 92.3k · — | 53 · 115k · — | 55 · 134k · $8.74 | — | — |
| `gpt-6.2-sol` | 36 · 8.09k · — | 48 · 16.8k · — | 51 · 23.9k · — | 52 · 27.9k · — | 54 · 45.4k · $1.14 |
| `gemini-helium` | 25 · 13.9k · — | 40 · 44.3k · — | 50 · 96.4k · — | 55 · 166k · $3.78 | — |
| `gpt-6.1-terra` | — | — | — | — | 47 · — · $1.08 |
| `claude-haiku-5-5` | 17 · 39.8k · — | 22 · 70.2k · — | 26 · 109k · — | 31 · 164k · — | 34 · 281k · $2.28 |
| `gemini-4-hydrogen` | 22 · 16k · — | 36 · 45.7k · — | 47 · 97.3k · — | 51 · 172k · $3.72 | — |
| `gpt-6-luna` | — | — | — | — | 24 · — · $0.27 |

Source: model pages at `artificialanalysis.ai/models/<slug>`, the leaderboard at `artificialanalysis.ai/leaderboards/models`, and `artificialanalysis.ai/articles/claude-opus-5-6-and-sonnet-5-6`, read 2027-01-01. The Opus 5.6 `high` cost ($2.20) comes from secondary coverage of the same index. `—` means no published value was found.

**Quality.** `effectiveBenchmarkScore = clamp(roleScore + (aaIndex[effort] - peakAaIndex) × 0.87, 0, 100)`. `0.87` is the least-squares slope between role scores (mean of backend, architecture, and debugging) and the index across the 13 models that have both.

**Burn.** `turnBurn = costPerTask / $0.80`, so Opus 5.6 at `medium` is about `2x`. The cost is, in order:

1. **Measured:** the published cost at that effort.
2. **Estimated:** the cost at the nearest effort that has one, times `(token ratio) ^ 1.16`. If that effort has no published token count, a default share is used (median of the measured models).
3. **Price-only:** no published cost at all, so `baseCostIndex` is scaled by the default shares.

The exponent was fitted on the five efforts where both values are published. Leaving each one out in turn, the estimate misses by 2% to 20%. It predicts $1.33 for GPT-6.3 Astra at `medium`, against a reported $1.20 that was not used in the fit.

**Orchestrators** have no published score or cost. `costProxy` charges them as their planner model at `medium`, which is an assumption.

**Limits.** The index measures general intelligence, not only coding, and API cost only approximates how each subscription counts usage. Local telemetry still adjusts the result.

`efficiencyPenalty = -log2(1 + turnBurn) × efficiencyWeight × burnSensitivity`

`burnSensitivity` increases automatically as session (`5h`) usage climbs (`0.85` at `<25%`, `1.25` at `<50%`, `2.0` at `<75%`, `3.0` at `>=75%`) and adds `+0.6` when weekly usage `>= 75%` outside an expiry-harvest window.

The router picks the highest `effectiveBenchmarkScore + efficiencyPenalty` among efforts that still clear `roleFloors[useCase]`, unless the user explicitly pins an effort in `smart-router.config.json` (`forcedEfforts`).

## Cross-Pool Co-Draining Formula

For each active pool with usage-limit telemetry:

1. **Hard wall:** if unavailable, `5h >= 95%`, or `weekly >= 98%`, adjustment = `-60`.
2. **5h protection:** `-5` at `5h >= 70%`, `-12` at `5h >= 85%`.
3. **Cross-pool equalizer:** `clamp(-(weeklyUsed - avgWeeklyUsed) × 0.3, -10, +12)`.
4. **Pace delta:** `paceDelta = weeklyUsed - elapsedWeeklyPct`.
   - Ahead of pace (`> +15%`): `-min(6, (paceDelta - 15) × 0.2)`
   - Behind pace (`< -15%`): `+min(5, (-paceDelta - 15) × 0.15)`
5. **Expiry harvest:** when `0 < hoursToWeeklyReset <= 28`, `weeklyUsed < 92%`, and `5h < 82%`, add `+4` and soften negative pace penalties by `× 0.3` to avoid wasting expiring weekly quota.

Total adjustment is clamped to `[-18, +14]` (except hard walls at `-60`).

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
| Quick mode or `fast_iteration`, risk not critical | `skip` |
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

**Quota stress** applies when the auditor's pool is at `5h >= 70%` or `weekly >= 85%`; the weekly limit does not apply during expiry harvest. An unstressed auditor that clears the floor is always preferred. If none exists, `light` becomes `self_check`, and `full` becomes `light` for critical risk or `self_check` otherwise. Hard-walled pools are never used for audits. Explicitly requested audits only drop from `full` to `light`, unless every cross-family pool is hard-walled. In `always` mode, stress turns `full` into `light` and low-risk `light` into `self_check`.
