# t3-smart-router

[![CI](https://github.com/catgirls-rs/t3-smart-router/actions/workflows/ci.yml/badge.svg)](https://github.com/catgirls-rs/t3-smart-router/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](./package.json)

Zero-dependency, multi-quota, effort-aware model router for **T3 Code**.

Ships as an **MCP server** (4 tools), a **CLI** (`t3-route`), and **2 optional durable workflows** (`tri-model-delivery`, `model-radar`). Requires **Node >= 22** and zero npm packages.

## Why

T3 Code's native fallback only switches from your default model to a fallback once a quota pool hits `100%`. When you juggle multiple subscriptions (Pro, Max, Codex, Antigravity, multi-account instances, or API-backed providers), that causes two problems:

1. **Unbalanced quota burn** — one pool hits its 5-hour or weekly wall while another resets unused.
2. **Overspending effort** — `max` can cost several times more than `low` for a small gain, and the gain differs by model. Claude Opus 5.6 keeps 59 of its 65 index points at `low` for about an eighth of the cost, while GPT-6.3 Astra drops from 61 to 39. The router uses [published per-effort data](./docs/BENCHMARKS.md#effort-calibration--turnburn) for each model.

`t3-smart-router` reads every ready provider cache in `$T3CODE_HOME/caches/*.json`, dynamically picks the optimal `(providerInstanceId, model, effort)` pair per subtask, paces each pool so its weekly quota is used up by its reset (not lost, not gone early), tracks local Bayesian outcomes, and alerts you when new models appear or benchmarks turn stale.

## Not Only Code

Every task is matched to one of 17 areas, in English or Spanish, and each area is scored from the public benchmarks that test it: backend, frontend, 3D, architecture, automation, debugging, quick edits, writing, translation, office documents, research, science and math, vision, health, legal, finance, and a general default. The best model for a contract is not the best one for an API, and a cheaper model wins when the quality gap does not justify the cost. See [how area scores work](./docs/BENCHMARKS.md#area-scores), including what is estimated.

## Quickstart

```bash
git clone https://github.com/catgirls-rs/t3-smart-router.git
cd t3-smart-router
node ./bin/t3-route.mjs init --workflows --rules
```

Passing `--rules` adds a small, marker-fenced auto-routing block to `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, and `~/.gemini/GEMINI.md` (scoped to activate only when `t3-smart-router` MCP tools are available in the session), while the MCP server also advertises routing guidance via `initialize.instructions`. Together, your orchestrator automatically calls `route_recommend` -> `delegate_task` without needing manual prompt reminders.

If a rule file has unmatched, reversed, or repeated markers, `init --rules` and `uninstall --rules` skip it and warn with the file path.

Check your setup (read-only):

```bash
node ./bin/t3-route.mjs doctor
node ./bin/t3-route.mjs status
node ./bin/t3-route.mjs recommend "Build responsive catalog modal" --role implementer
```

`doctor` warns if the router config is unreadable or the registered MCP script is missing. Its exit status still depends on the Node version, T3 home, and provider caches.

To use the CLI from anywhere, run `npm link` inside the repo (or install globally once published) so `t3-route` and `t3-smart-router-mcp` are on your `PATH`.

> **Safe install:** `init` writes a backup at `$T3CODE_HOME/userdata/settings.json.bak`, preserves all existing MCP servers and settings, and only creates `$T3CODE_HOME/smart-router.config.json` if it does not already exist. Use `--dry-run` to preview changes first.
> `init` and `uninstall` require any existing `settings.json` to be a valid JSON object, with or without a UTF-8 BOM. Invalid settings stop the command before it makes changes, including during `init --dry-run`.

## 4 MCP Tools

Registered automatically as `t3-smart-router` in `settings.json` (`eagerMcpServers`):

| Tool | Purpose |
| --- | --- |
| `route_recommend` | Returns the ranked `model@effort` pair and a ready-to-use `delegateTarget` for `delegate_task`, plus top fallbacks, pool snapshots, and a `verification` verdict. Also returns `complexity`, `reserve`, and `leaseId`. |
| `quota_status` | Summarizes 5h/session usage, weekly/cycle usage, hours to reset, and a weekly plan per pool: how much to spend per day, and whether to spend more, stay on track, or slow down. |
| `route_record_outcome` | Records task success and clean-audit verdicts into `$T3CODE_HOME/smart-router-telemetry.json` for Bayesian re-ranking. |
| `model_radar_check` | Zero-token scan comparing live provider caches against `data/model-benchmarks.json` to flag new slugs or stale scores. |

## Easy, Normal, Hard

Strong models are worth their cost only on work that needs them. Each task has a `complexity`:

| `complexity` | When | What the router does |
| --- | --- | --- |
| `easy` | The change is known and cheap to check. | Takes the cheapest model that is good enough, even when quota is left over. |
| `normal` | Several files, but a clear path. Use it when unsure. | Pays for a little more quality, and for much more when weekly quota would be left unused. |
| `hard` | Unknown cause, real design, or an expensive error. | Pays for quality, and keeps high effort until the 5h window is almost used up. |

Without it, the router infers it from scope and risk: a small safe change is `easy`, large or risky work is `hard`.

- **Reserve.** The last 15% of each pool's weekly and 5h quota is kept for hard work, and released as the reset gets close. If nothing better is left, `reserve.advice` is `"defer"`, with the reset time in `reserve.until`. It is advice: a model is always returned. Change it with `hardWorkReservePct`.
- **Retry.** After bad work, call again with `failedAttempt: { model, effort }`. The answer is stronger, or says `noUpgrade: true` when nothing better is available.
- **Several threads at once.** Every chat thread shares one file of work in progress, so threads that route at the same moment spread over your pools. Pass `leaseId` to `route_record_outcome` to free the slot early; otherwise it expires after 10 minutes.

```bash
t3-route recommend "Change the timeout of the API from 30 to 60 seconds"
t3-route recommend "Find why orders are charged twice" --complexity hard
t3-route recommend "Build the orders page" --failed gpt-6.2-sol@high
```

See [the exact rules](./docs/BENCHMARKS.md#complexity).

## Weekly Pacing

Each subscription resets on its own day, so used percent alone is misleading: a pool at 81% with 87% of its week gone has quota to spare. One number compares quota left with time left:

`paceRatio = (100 - weeklyUsed) / max(100 - elapsedWeeklyPct, 1)`

Here that is `19 / 13 = 1.46`: quota will be left over, so the router prefers this pool and worries less about cost. At `1.5` or more, [hard work](#easy-normal-hard) may also go one effort step higher, up to `xhigh`, except on the saver profiles. Easy work never spends a surplus. Below `1` it does the opposite. `t3-route status` shows the plan:

| `Plan` | `paceRatio` | Meaning |
| --- | --- | --- |
| `spend more` | above `1.15` (and under 92% used) | Quota will be lost at the reset. |
| `on track` | `0.87` to `1.15` | Keep going. |
| `slow down` | below `0.87` | Quota will run out early. |
| `n/a` | unknown | No reset time; the pool is compared with the average instead. |

`Per day` is how much weekly quota to spend each day to finish at the reset.

**Limit:** the 5h window bounds how fast a surplus can be spent, and the router does not model that. A large surplus close to the reset may be impossible to finish. See [the exact rules](./docs/BENCHMARKS.md#weekly-pacing-formula).

## CLI Commands

```bash
t3-route status [--t3-home <path>] [--json]
t3-route recommend "<task>" [--role planner|implementer|auditor|quick] [--type auto|...] [--profile pro_balanced|pro_saver|max_plan|max_quality|api_budget] [--exclude-lab <lab>] [--json]
                   [--complexity auto|easy|normal|hard] [--failed <model@effort>]
                   [--scope auto|small|medium|large] [--risk auto|low|medium|high|critical] [--interactive] [--checks-pass] [--files <n>]
                   [--verify auto|smart_confirm|smart|off|always] [--audit-tier auto|light|full]
t3-route radar [--t3-home <path>] [--json]
t3-route doctor [--t3-home <path>] [--json]
t3-route init [--workflows] [--rules] [--no-mcp] [--profile <profile>] [--locale en|es] [--dry-run]
t3-route uninstall [--workflows] [--rules] [--t3-home <path>]
```

Options that take a value require one before the next flag. The CLI exits with an error for missing values or invalid choices.

## Smart Adaptive Verification

Auditing every change with a second model family wastes quota. `route_recommend` returns a `verification` verdict, computed locally with zero tokens, that says whether an audit is worth it:

| `decision` | Meaning |
| --- | --- |
| `skip` | No verification beyond normal work: small, quick, or already covered by passing checks. |
| `self_check` | The implementer runs local checks, or the user reviews live. No auditor is spawned. |
| `cross_family_light` | Diff-only audit by another lab, effort capped at `medium`. |
| `cross_family_full` | Deep adversarial audit by another lab, effort capped at `high`. |

The verdict combines task risk and scope (detected in English and Spanish), whether the session is interactive, whether checks pass, and confidence in the implementer (benchmark margin over the floor plus local telemetry).

| Mode | Behavior |
| --- | --- |
| `smart_confirm` (default) | Audits only when warranted and asks the user before spending audit quota (`confirmRequired: true`, `confirmPrompt`). |
| `smart` | Same decisions, without asking. |
| `off` | No audits unless the task explicitly asks for one. |
| `always` | Audits every task: `full` for critical risk or large scope, otherwise `light`. |

- **Explicit requests win.** Asking for an audit, code review, or second opinion runs one in any mode, without a confirmation prompt.
- **Quota stress.** When the auditor's pool reaches `70%` of its 5h window or `85%` weekly, light audits become `self_check` and critical full audits become `light`. The weekly limit is ignored when the pool's [plan](#weekly-pacing) is `on track` or `spend more`, because its quota lasts until the reset, unless `92%` is already used. With no usable cross-family auditor, the verdict is `self_check`.
- **Saver profiles.** `pro_saver` and `api_budget` skip optional light audits on low/medium risk.
- **Pins win over caps.** A model listed in `forcedEfforts` keeps its pinned effort even in a light audit.

Optional `route_recommend` inputs (CLI flag in parentheses): `scope` (`--scope`), `risk` (`--risk`), `interactive` (`--interactive`), `hasAutomatedChecks` (`--checks-pass`), `filesChanged` (`--files`), `verificationMode` (`--verify`), and, for `role: "auditor"`, `auditTier` (`--audit-tier`). Without `auditTier`, auditor routes use `light` unless risk is high/critical or scope is large.

```bash
t3-route recommend "Rotate the JWT signing secret in production"
t3-route recommend "Audit the diff" --role auditor --exclude-lab anthropic --audit-tier light
```

Set defaults under `verification` in the user config. See [docs/BENCHMARKS.md](./docs/BENCHMARKS.md#smart-adaptive-verification) for the exact rules.

## 5 Budget Profiles

The 5h downgrade does not apply to [hard work](#easy-normal-hard); the emergency limit always does.

| Profile | `efficiencyWeight` | Heavy Max Effort | Mid Max Effort | Workhorse Max Effort | 5h Downgrade / Emergency | Intended Plan |
| --- | ---: | --- | --- | --- | --- | --- |
| `pro_balanced` (default) | `3.4` | `high` | `high` | `xhigh` | `50%` / `75%` | Standard Pro tiers with tight 5h windows |
| `pro_saver` | `5.5` | `medium` | `medium` | `high` | `35%` / `60%` | End-of-week conservation |
| `max_plan` | `2.0` | `xhigh` (`high` if `5h >= 50%`) | `xhigh` | `xhigh` | `65%` / `85%` | High-capacity subscriptions (Max / Pro+) |
| `max_quality` | `1.4` | `xhigh` (`high` if `5h >= 35%` or the weekly plan is `slow down`) | `xhigh` | `xhigh` | `65%` / `85%` | Critical launches when quota is fresh |
| `api_budget` | `6.2` | `medium` | `medium` | `high` | `40%` / `65%` | Pay-per-token API cost control |

## User Configuration (`$T3CODE_HOME/smart-router.config.json`)

Keep personal preferences out of the repo defaults. See [`examples/smart-router.config.example.json`](./examples/smart-router.config.example.json):

```json
{
  "budgetProfile": "pro_balanced",
  "locale": "en",
  "forcedEfforts": {
    "gemini-4-neon": "xhigh"
  },
  "disabledModels": [],
  "disabledInstances": [],
  "roleFloors": {
    "backend_coding": 78,
    "frontend_ui": 78,
    "architecture_reasoning": 80,
    "workflows_orchestration": 74,
    "debugging_audit": 80,
    "fast_iteration": 70
  },
  "hardWorkReservePct": 15,
  "verification": {
    "mode": "smart_confirm",
    "lightAuditMaxEffort": "medium",
    "fullAuditMaxEffort": "high",
    "auditorPoolStress5h": 70,
    "auditorPoolStressWeekly": 85
  },
  "staleAfterDays": 7
}
```

- `forcedEfforts`: pin specific model slugs to an effort level (must be supported by that model's live option descriptor).
- `disabledModels`: exclude by slug (`"gpt-6-luna"`) or instance/slug (`"codex/gpt-6-luna"`).
- `disabledInstances`: skip whole provider instances (e.g., `"claude-personal"`).
- `poolRules`: restrict or weight specific pools (wildcards like `"*:3p"` supported) with `allowedRoles`, `allowedUseCases`, `maxEffort`, `maxParallel`, and `capacityWeight`. Built-in defaults keep `"*:3p"` conservative (`capacityWeight: 0.45`, `maxParallel: 1`) without blocking Antigravity-only setups.
- `roleFloors`: override minimum effective benchmark score per task type before falling back.
- `hardWorkReservePct`: share of each quota window kept for hard work (default `15`, `0` turns it off).
- `verification`: audit policy (`mode`, confidence thresholds, `skip*` toggles, per-tier effort caps, and quota-stress limits). Omitted or invalid keys use the defaults.
- `staleAfterDays`: days before `model-radar` treats benchmark data as stale (default `7`).

The router also writes three local files in `$T3CODE_HOME`: `smart-router-leases.json` (work in progress), `smart-router-telemetry.json` (outcomes), and `smart-router-usage.jsonl` (quota readings from about the last 60 days; nothing uses them yet). The router never saves your task text; telemetry keeps only the `reason` a caller sends.

In addition, `route_record_outcome` supports `failureType: "quality" | "quota" | "infra"` (auto-detected from `reason` when omitted) so quota/rate-limit walls never penalize model quality scores.

## Universal Provider & Multi-Account Discovery

The router scans every `*.json` file in `$T3CODE_HOME/caches/` where `driver` and `instanceId` are strings, `installed !== false`, and `status === "ready"`:

- `antigravity` driver instances split into `${instanceId}:gemini` and `${instanceId}:3p`.
- All other drivers (`claudeAgent`, `codex`, `cursor`, `opencode`, `githubCopilot`, `kiro`, `pi`, `muse`, `grok`, plus multi-account instances like `claude-work` and `claude-personal`) map to `${instanceId}`.
- Session windows are matched by `kind === "session"`, `windowDurationMins <= 600`, or standard IDs (`five_hour`, `primary`, `session`, `*-5h`).
- Weekly/cycle windows are matched by `kind === "weekly" | "monthly"`, `windowDurationMins > 600`, or IDs (`seven_day`, `secondary`, `weekly`, `monthly`, `totalPercentUsed`, `apiPercentUsed`, `*-weekly`). Flat `usageLimits.totalPercentUsed` / `apiPercentUsed` fields are supported as fallback.

## Durable Workflows (`--workflows`)

1. **`tri-model-delivery`** (`full`, `quick`, `audit` modes) — dynamically routes planner, implementer, and, when the verification policy calls for it, a **cross-family auditor**. In `full` mode it pauses for plan approval via `ask()`, where you can also approve with or without an audit; under `smart_confirm` it asks again before spending audit quota (light, full, or skip). Light audits read only the diff. Optional payload fields: `verification`, `scope`, `risk`, `interactive`. It passes canonical `[{ id, value }]` effort options, and records telemetry.
2. **`model-radar`** (`every("24 hours")`) — skips at **0 tokens** when no new model slugs exist and benchmarks are newer than `staleAfterDays` (`7`). Otherwise researches public benchmarks and asks before writing `active` or `canary` updates.

> **Why phase-based routing?** Switching models mid-thread invalidates prompt caches (50k–200k tokens). Routing per workflow phase or subtask (`delegate_task`) keeps prompt caching intact.

## Development

```bash
npm test
npm run doctor
```

MIT © 2026 t3-smart-router contributors. See [CONTRIBUTING.md](./CONTRIBUTING.md) and [docs/BENCHMARKS.md](./docs/BENCHMARKS.md).
