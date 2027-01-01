#!/usr/bin/env node
import { installToT3, runDoctor, uninstallFromT3 } from "../src/installer.mjs";
import {
  AUDIT_TIERS,
  auditTierLimits,
  BUDGET_PROFILES,
  buildRoutingPlan,
  COMPLEXITY_LEVELS,
  computeQuotaAdjustment,
  rankModelsForUseCase,
  readBenchmarks,
  readLiveProviderState,
  readTelemetry,
  readUserConfig,
  resolveAuditTier,
  resolvePoolRule,
  resolveVerificationPolicy,
  RISK_LEVELS,
  routeWarnings,
  ROUTING_ROLES,
  scanModelRadar,
  SCOPE_LEVELS,
  toDelegateTarget,
  USE_CASES,
  VERIFICATION_MODES,
  weeklyPace,
} from "../src/router-engine.mjs";

const VERSION = "0.5.0";
const args = process.argv.slice(2);
const cmd = args[0] ?? "--help";

function getFlag(name, fallback = null, choices) {
  const first = args.indexOf(name);
  if (first === -1) return fallback;
  const expected = choices ? ` Expected one of ${choices.join("|")}.` : "";
  for (let index = first; index !== -1; index = args.indexOf(name, index + 1)) {
    const value = args[index + 1];
    if (!value || value.startsWith("--")) {
      console.error(`Missing value for ${name}.${expected}`);
      process.exit(1);
    }
    if (choices && !choices.includes(value)) {
      console.error(`Invalid ${name} value: ${value}.${expected}`);
      process.exit(1);
    }
  }
  return args[first + 1];
}

function getChoiceFlag(name, choices) {
  return getFlag(name, "auto", ["auto", ...choices]);
}

function getFilesFlag() {
  if (!args.includes("--files")) return null;
  const raw = getFlag("--files");
  if (!/^\d+$/.test(raw)) {
    console.error(`Invalid --files value: ${raw}. Expected a non-negative integer.`);
    process.exit(1);
  }
  return Number(raw);
}

function getFailedFlag() {
  if (!args.includes("--failed")) return null;
  const raw = getFlag("--failed");
  const match = /^([^@\s]+)@([a-z]+)$/.exec(raw);
  if (!match) {
    console.error(`Invalid --failed value: ${raw}. Expected model@effort.`);
    process.exit(1);
  }
  return { model: match[1], effort: match[2] };
}

function runInstaller(operation, options) {
  try {
    const result = operation(options);
    if (!asJson) {
      for (const warning of result.warnings) console.warn(`Warning: ${warning}`);
    }
    return result;
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

const asJson = args.includes("--json");
const t3Home = getFlag("--t3-home");

function showHelp() {
  console.log(`t3-smart-router v${VERSION}

Usage:
  t3-route status [--t3-home <path>] [--json]
  t3-route recommend "<task>" [--role ${ROUTING_ROLES.join("|")}] [--type auto|...] [--profile ${BUDGET_PROFILES.join("|")}] [--exclude-lab <lab>] [--complexity ${COMPLEXITY_LEVELS.join("|")}] [--failed <model@effort>] [verification flags] [--t3-home <path>] [--json]
  t3-route radar [--t3-home <path>] [--json]
  t3-route doctor [--t3-home <path>] [--json]
  t3-route init [--workflows] [--rules] [--no-mcp] [--profile <profile>] [--locale en|es] [--dry-run] [--t3-home <path>] [--json]
  t3-route uninstall [--workflows] [--rules] [--t3-home <path>] [--json]
  t3-route --version
  t3-route --help

Difficulty flags (recommend):
  --complexity <auto|${COMPLEXITY_LEVELS.join("|")}>
      How hard the task is (default: inferred from scope and risk)
  --failed <model@effort>
      This pair gave bad work on the task: ask for something stronger

Verification flags (recommend):
  --scope <auto|${SCOPE_LEVELS.join("|")}>
      Change size (default: inferred)
  --risk <auto|${RISK_LEVELS.join("|")}>
      Risk level (default: inferred)
  --interactive
      User is iterating live
  --checks-pass
      Automated tests/checks pass
  --files <n>
      Number of files changed (infers scope)
  --verify <auto|${VERIFICATION_MODES.join("|")}>
      Verification mode override
  --audit-tier <auto|${AUDIT_TIERS.join("|")}>
      With --role auditor: light = diff-only (<= medium), full = deep (<= high)`);
}

if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  showHelp();
  process.exit(0);
}

if (cmd === "--version" || cmd === "-v") {
  console.log(VERSION);
  process.exit(0);
}

if (cmd === "doctor") {
  const report = runDoctor({ t3Home });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`t3-smart-router doctor | T3CODE_HOME=${report.t3Home}`);
    for (const c of report.checks) {
      console.log(`  [${c.ok ? "OK" : "WARN"}] ${c.name.padEnd(18)} ${c.detail}`);
    }
  }
  process.exit(report.ok ? 0 : 1);
}

if (cmd === "init") {
  const result = runInstaller(installToT3, {
    t3Home,
    installWorkflows: args.includes("--workflows"),
    installMcp: !args.includes("--no-mcp"),
    installRules: args.includes("--rules"),
    budgetProfile: getFlag("--profile", "pro_balanced", BUDGET_PROFILES),
    locale: getFlag("--locale", "en", ["en", "es"]),
    dryRun: args.includes("--dry-run"),
  });
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`t3-smart-router init${result.dryRun ? " (dry-run)" : ""} | T3CODE_HOME=${result.t3Home}`);
    for (const action of result.actions) {
      console.log(`  - ${action}`);
    }
  }
  process.exit(0);
}

if (cmd === "uninstall") {
  const result = runInstaller(uninstallFromT3, {
    t3Home,
    removeWorkflows: args.includes("--workflows"),
    removeRules: args.includes("--rules"),
  });
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`t3-smart-router uninstall | T3CODE_HOME=${result.t3Home}`);
    if (result.actions.length === 0) {
      console.log("  Nothing to remove.");
    } else {
      for (const action of result.actions) console.log(`  - ${action}`);
    }
  }
  process.exit(0);
}

if (cmd === "status") {
  const config = readUserConfig({ t3Home });
  const benchmarks = readBenchmarks({ t3Home, configOverride: config });
  const live = readLiveProviderState({ t3Home, configOverride: config });
  const active = Object.values(live.pools).filter((p) => p.available && p.hasUsageLimits !== false);
  const avg =
    active.length > 0
      ? Math.round((active.reduce((s, p) => s + p.weeklyUsed, 0) / active.length) * 10) / 10
      : 0;
  const rows = Object.entries(live.pools).map(([pool, p]) => {
    const q = computeQuotaAdjustment(p, avg, resolvePoolRule(pool, benchmarks, config));
    return { pool, ...p, pace: weeklyPace(p), quotaAdjustment: q.adjustment, quotaDetail: q.detail };
  });
  if (asJson) {
    console.log(JSON.stringify({ checkedAt: live.checkedAt, avgWeeklyUsed: avg, pools: rows }, null, 2));
  } else {
    console.log(`T3 Code Quotas (${live.checkedAt}) | Avg weekly: ${avg}%`);
    console.log("Pool                 | 5h    | Week  | Reset   | Per day | Plan       | Adj");
    console.log("---------------------+-------+-------+---------+---------+------------+-------");
    for (const r of rows) {
      const five = r.hasUsageLimits === false ? "  n/a" : `${r.fiveHourUsed}%`.padStart(5);
      const week = r.hasUsageLimits === false ? "  n/a" : `${r.weeklyUsed}%`.padStart(5);
      const hrs = r.hoursToWeeklyReset === null ? "    n/a" : `${r.hoursToWeeklyReset}h`.padStart(7);
      const perDay = (r.pace ? `${r.pace.perDayPct}%` : "n/a").padStart(7);
      const plan = (r.pace?.status.replace("_", " ") ?? "n/a").padEnd(10);
      const adj = `${r.quotaAdjustment >= 0 ? "+" : ""}${r.quotaAdjustment}`.padStart(6);
      console.log(`${r.pool.padEnd(20)} | ${five} | ${week} | ${hrs} | ${perDay} | ${plan} | ${adj}`);
    }
  }
  process.exit(0);
}

if (cmd === "radar") {
  const res = scanModelRadar({ t3Home });
  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(
      `Model Radar | known=${res.knownModelCount} | live=${res.liveCatalogCount} | age=${res.benchmarkAgeDays}d (max ${res.staleAfterDays}d) | new=${res.newModels.length} | stale=${res.staleBenchmarks}`,
    );
    for (const m of res.newModels) {
      console.log(`  + NEW: ${m.instanceId}/${m.slug} (${m.label}, template=${m.templateUsed ?? "none"})`);
    }
    if (res.newModels.length === 0 && !res.staleBenchmarks) {
      console.log("  Up to date (0 tokens needed).");
    }
  }
  process.exit(0);
}

if (cmd === "recommend") {
  const task = args[1];
  if (!task || task.startsWith("--")) {
    console.error("Missing task description.");
    showHelp();
    process.exit(1);
  }
  const role = getFlag("--role", "implementer", ROUTING_ROLES);
  const taskType = getChoiceFlag("--type", USE_CASES);
  const profile = getFlag("--profile", null, BUDGET_PROFILES);
  const excludeLab = getFlag("--exclude-lab");
  const requestedAuditTier = getChoiceFlag("--audit-tier", AUDIT_TIERS);

  const options = {
    task,
    taskType,
    role,
    excludeLab,
    scope: getChoiceFlag("--scope", SCOPE_LEVELS),
    risk: getChoiceFlag("--risk", RISK_LEVELS),
    interactive: args.includes("--interactive") ? true : null,
    hasAutomatedChecks: args.includes("--checks-pass"),
    filesChanged: getFilesFlag(),
    verificationMode: getChoiceFlag("--verify", VERIFICATION_MODES),
    complexity: getChoiceFlag("--complexity", COMPLEXITY_LEVELS),
    failedAttempt: getFailedFlag(),
  };
  const config = readUserConfig({ t3Home });
  const plan = buildRoutingPlan({
    ...options,
    t3Home,
    budgetProfile: profile ?? config.budgetProfile ?? "pro_balanced",
    configOverride: config,
  });
  const { verification } = plan;
  const auditTier = role === "auditor" ? resolveAuditTier(requestedAuditTier, verification) : null;
  let list =
    auditTier === "light"
      ? plan.auditorLight
      : Array.isArray(plan[role])
        ? plan[role]
        : plan.implementer;
  if (excludeLab) {
    const benchmarks = readBenchmarks({ t3Home, configOverride: config });
    const telemetry = readTelemetry({ t3Home });
    const liveState = readLiveProviderState({ t3Home, configOverride: config });
    const uc =
      role === "auditor"
        ? plan.auditorUseCase
        : role === "quick"
          ? "fast_iteration"
          : role === "planner"
            ? plan.plannerUseCase
            : plan.implUseCase;
    const distinctLabs = Array.from(
      new Set(liveState.catalog.map((e) => benchmarks.models?.[e.model]?.lab).filter(Boolean)),
    );
    const otherLabs = distinctLabs.filter((l) => l !== excludeLab);
    list = rankModelsForUseCase({
      useCase: uc,
      role,
      liveState,
      benchmarks,
      telemetry,
      config,
      excludeLabs: [excludeLab],
      diversityBonusLabs: role === "auditor" ? otherLabs : [],
      preferFast: role === "quick",
      budgetProfile: plan.budgetProfile,
      complexity: plan.complexity,
      failedAttempt: plan.failedAttempt,
      ...(auditTier ? auditTierLimits(resolveVerificationPolicy(benchmarks, config), auditTier) : {}),
    }).ranked.slice(0, 6);
  }

  const top3 = list.slice(0, 3);
  const warnings = top3[0] ? routeWarnings(top3[0]) : {};
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          detectedTaskType: plan.detectedTaskType,
          role,
          complexity: plan.complexity,
          complexitySource: plan.complexitySource,
          budgetProfile: plan.budgetProfile,
          excludeLab,
          auditTier,
          ...warnings,
          recommended: top3[0] ? { ...top3[0], delegateTarget: toDelegateTarget(top3[0]) } : null,
          alternatives: top3.slice(1).map((c) => ({ ...c, delegateTarget: toDelegateTarget(c) })),
          verification,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `Route | type=${plan.detectedTaskType} | role=${role} | complexity=${plan.complexity} (${plan.complexitySource}) | profile=${plan.budgetProfile}${excludeLab ? ` | exclude=${excludeLab}` : ""}${auditTier ? ` | audit-tier=${auditTier}` : ""}`,
    );
    top3.forEach((c, i) => {
      console.log(
        `  #${i + 1} ${c.instanceId}/${c.model}@${c.effort}  score=${c.totalScore}  burn=${c.turnBurn}x  target=${JSON.stringify(toDelegateTarget(c))}`,
      );
      console.log(`     ${c.reason}`);
    });
    if (warnings.reserve?.active) {
      console.log(`Reserve | ${warnings.reserve.message} Reset: ${warnings.reserve.until ?? "unknown"}`);
    }
    if (warnings.noUpgrade) console.log("Retry | Nothing available beats the attempt that failed.");
    console.log(
      `Verification | decision=${verification.decision} | risk=${verification.riskLevel} | scope=${verification.scope} | confidence=${verification.implementerConfidence} | mode=${verification.policyMode}`,
    );
    console.log(`     ${verification.reasons.join(" ")}`);
    if (verification.shouldAudit) {
      const auditor = verification.recommendedAuditor;
      console.log(
        `     Auditor: ${auditor.providerInstanceId}/${auditor.model}@${auditor.effort}  burn=${auditor.turnBurn}x  target=${JSON.stringify(auditor.delegateTarget)}`,
      );
      if (verification.confirmRequired) console.log(`     Confirm: ${verification.confirmPrompt}`);
    }
  }
  process.exit(0);
}

console.error(`Unknown subcommand: ${cmd}`);
showHelp();
process.exit(1);
