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
  recordTelemetry,
  resolveAuditTier,
  resolveLeasesPath,
  resolvePoolRule,
  resolveUsageLogPath,
  resolveVerificationPolicy,
  RISK_LEVELS,
  routeWarnings,
  scanModelRadar,
  SCOPE_LEVELS,
  toDelegateTarget,
  USE_CASES,
  VERIFICATION_MODES,
  weeklyPace,
} from "./router-engine.mjs";
import { createLeaseStore } from "./shared-state.mjs";
import { logUsage } from "./usage-log.mjs";

const SERVER_INFO = {
  name: "t3-smart-router",
  version: "0.5.0",
};

const DEFAULT_LEASE_TTL_MS = 10 * 60 * 1000;

function leaseStoreFor(opts) {
  return createLeaseStore({
    filePath: resolveLeasesPath(opts),
    memory: Array.isArray(opts.inFlightState) ? opts.inFlightState : null,
  });
}

export const SERVER_INSTRUCTIONS = [
  "Automatic model & effort routing via t3-smart-router:",
  "- For any non-trivial request (coding, solving workshops/exercises, debugging, UI, architecture, refactors, or analyzing attached files) — even when the user does NOT explicitly mention delegation — briefly inspect any attached files to understand the domain, then call `route_recommend` FIRST with a concrete `task` description and `role` (`planner`, `implementer`, `auditor`, or `quick`). Skip only for trivial greetings or 1-line factual questions.",
  "- If `route_recommend` selects a better-suited model or less-used quota pool and `delegate_task` is available, proactively delegate execution via `delegate_task` passing the returned `delegateTarget` (`providerInstanceId`, `model`, `options`) directly into `delegate_task.target` along with full context and attached file paths.",
  "- Before any `delegate_task` call, always use `route_recommend` first to pick the optimal target.",
  "- Smart verification: inspect the `verification` verdict (`skip`, `self_check`, `cross_family_light`, `cross_family_full`) returned by `route_recommend` for the implementation. Pass `scope`, `risk`, `interactive`, `hasAutomatedChecks`, or `filesChanged` when you know them.",
  "- When `verification.shouldAudit` is `false` (`skip` / `self_check`): do NOT spawn a cross-family auditor; rely on local tests/checks or live user feedback.",
  "- When `verification.shouldAudit` and `verification.confirmRequired` are both `true`: briefly ask the user before spawning the auditor, citing `verification.confirmPrompt` (or the reason, auditor `model@effort`, and burn). When `confirmRequired` is `false`, run the audit without asking.",
  "- To run an audit, use `verification.recommendedAuditor.delegateTarget`, or call `route_recommend` with `role: \"auditor\"`, `excludeLab` set to the implementer's lab, and `auditTier` (`\"light\"` = diff-only, capped at `medium`; `\"full\"` = deep audit, capped at `high`). Never audit an audit.",
  "- Call `quota_status` before parallel planning or whenever checking remaining 5h/weekly capacity across pools.",
  "- Set `complexity` when you know it: `easy` = the change is known and cheap to check; `normal` = several files but a clear path; `hard` = unknown cause, real design, or an expensive error. When unsure, choose `normal`. If `reserve.active` is true, offer to defer work that can wait.",
  "- After a quality failure, call `route_recommend` again with `failedAttempt: { model, effort }` to get something stronger. Pass the returned `leaseId` to `route_record_outcome`.",
  "- Never switch models mid-thread (preserves prompt cache); route per phase or delegated subtask instead.",
  "- After a delegated task finishes, call `route_record_outcome` with its outcome (`success`, and `auditClean` when audited) so routing improves from local telemetry.",
].join("\n");

export const TOOLS = [
  {
    name: "route_recommend",
    description:
      "Recommend the optimal model@effort pair (with delegateTarget ready for delegate_task) by combining benchmarks, 5h/weekly quota pacing, cross-pool co-draining, Bayesian telemetry, and cross-family diversity.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Concrete description of the task to perform or delegate." },
        role: {
          type: "string",
          enum: ["planner", "implementer", "auditor", "quick"],
          description: "Subtask role (default: implementer).",
        },
        taskType: {
          type: "string",
          enum: ["auto", ...USE_CASES],
          description: "Task category override (default: auto).",
        },
        mode: {
          type: "string",
          enum: ["full", "quick", "audit"],
          description: "Workflow execution mode (default: full).",
        },
        budgetProfile: {
          type: "string",
          enum: BUDGET_PROFILES,
          description: "Cost-vs-quality optimization profile (default: config budgetProfile or pro_balanced).",
        },
        excludeLab: {
          type: "string",
          description: "Exclude a model lab (e.g., anthropic, openai, google, deepseek) for cross-family audits.",
        },
        scope: {
          type: "string",
          enum: ["auto", ...SCOPE_LEVELS],
          description: "Change size for the verification verdict (default: auto, inferred from task/filesChanged).",
        },
        risk: {
          type: "string",
          enum: ["auto", ...RISK_LEVELS],
          description: "Risk level for the verification verdict (default: auto, inferred from task).",
        },
        interactive: {
          type: "boolean",
          description: "True when the user is iterating live and reviewing results (default: inferred from task).",
        },
        hasAutomatedChecks: {
          type: "boolean",
          description: "True when automated tests/checks cover the change and pass (default: false).",
        },
        filesChanged: {
          type: "number",
          description: "Number of files changed, used to infer scope.",
        },
        verificationMode: {
          type: "string",
          enum: ["auto", ...VERIFICATION_MODES],
          description: "Verification mode override (default: auto, uses config verification.mode or smart_confirm).",
        },
        auditTier: {
          type: "string",
          enum: ["auto", ...AUDIT_TIERS],
          description: "Only for role=auditor: light (diff-only, effort <= medium) or full (deep, effort <= high). Default: auto.",
        },
        complexity: {
          type: "string",
          enum: COMPLEXITY_LEVELS,
          description:
            "easy: the change is known and cheap to check. normal: several files but a clear path. hard: unknown cause, real design, or an expensive error. Unsure: normal. Default: inferred from scope and risk.",
        },
        failedAttempt: {
          type: "object",
          description: "The model and effort that just gave bad work on this task. Asks for something stronger.",
          properties: { model: { type: "string" }, effort: { type: "string" } },
          required: ["model"],
          additionalProperties: false,
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
  },
  {
    name: "quota_status",
    description:
      "Read live quota windows across every ready T3 Code provider cache, including 5h/session usage, weekly/cycle usage, hours to reset, and a weekly plan per pool (how much to spend per day, and whether to spend more or slow down).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "route_record_outcome",
    description:
      "Record a task or audit outcome to update the router's local Bayesian telemetry.",
    inputSchema: {
      type: "object",
      properties: {
        instanceId: { type: "string", description: "T3 Code provider instanceId." },
        model: { type: "string", description: "Model slug executed." },
        useCase: { type: "string", enum: USE_CASES },
        role: { type: "string", description: "planner, implementer, auditor, or quick." },
        success: { type: "boolean" },
        failureType: {
          type: "string",
          enum: ["quality", "quota", "infra"],
          description: "Classify failures so quota/rate-limit walls do not penalize model quality scores.",
        },
        auditClean: { type: "boolean" },
        reason: { type: "string" },
        complexity: { type: "string", enum: COMPLEXITY_LEVELS, description: "The complexity route_recommend returned." },
        leaseId: { type: "string", description: "The leaseId route_recommend returned, to free that pool slot." },
      },
      required: ["instanceId", "model", "useCase", "success"],
      additionalProperties: false,
    },
  },
  {
    name: "model_radar_check",
    description:
      "Scan live T3 Code provider caches (0 tokens) against model-benchmarks.json to detect newly released models or stale benchmark data.",
    inputSchema: {
      type: "object",
      properties: {
        maxBenchmarkAgeDays: {
          type: "number",
          description: "Days before benchmarks are flagged stale (default: config or 7).",
        },
      },
      additionalProperties: false,
    },
  },
];

function summarizeCandidate(c) {
  return {
    providerInstanceId: c.instanceId,
    model: c.model,
    label: c.label,
    lab: c.lab,
    pool: c.pool,
    effort: c.effort,
    turnBurn: c.turnBurn,
    effectiveBenchmarkScore: c.effectiveBenchmarkScore,
    ...(c.creditedScore === undefined ? {} : { creditedScore: c.creditedScore }),
    efficiencyPenalty: c.efficiencyPenalty,
    quotaAdjustment: c.quotaAdjustment,
    inFlightPenalty: c.inFlightPenalty ?? 0,
    diversityBonus: c.diversityBonus,
    totalScore: c.totalScore,
    isNewProvisional: c.isNewProvisional,
    reason: c.reason,
    delegateTarget: toDelegateTarget(c),
  };
}

function handleQuotaStatus(opts = {}) {
  const nowMs = opts.nowFn ? opts.nowFn() : Date.now();
  const inFlightByPool = leaseStoreFor(opts).count(nowMs);
  const config = readUserConfig(opts);
  const benchmarks = readBenchmarks({ ...opts, configOverride: config });
  const live = readLiveProviderState({ ...opts, configOverride: config, nowMs });
  logUsage(resolveUsageLogPath(opts), live.pools, nowMs);
  const activePools = Object.values(live.pools).filter((p) => p.available && p.hasUsageLimits !== false);
  const avgWeeklyUsed =
    activePools.length > 0
      ? Math.round((activePools.reduce((s, p) => s + p.weeklyUsed, 0) / activePools.length) * 10) / 10
      : 0;

  const pools = {};
  const entries = [];
  for (const [name, pool] of Object.entries(live.pools)) {
    const poolRule = resolvePoolRule(name, benchmarks, config);
    const q = computeQuotaAdjustment(pool, avgWeeklyUsed, poolRule);
    const pace = weeklyPace(pool);
    pools[name] = {
      ...pool,
      pace,
      inFlightCount: inFlightByPool[name] ?? 0,
      quotaAdjustment: q.adjustment,
      quotaDetail: q.detail,
    };
    if (pool.available && pool.hasUsageLimits !== false) {
      entries.push({ name, adjustment: q.adjustment, weeklyUsed: pool.weeklyUsed, fiveHourUsed: pool.fiveHourUsed });
    }
  }
  entries.sort((a, b) => b.adjustment - a.adjustment);
  const preferPool = entries[0]?.name ?? null;
  const protectPool = entries[entries.length - 1]?.name ?? null;
  const weeklyPlan = entries
    .filter(({ name }) => pools[name].pace)
    .map(({ name }) => {
      const { perDayPct, status } = pools[name].pace;
      return ` ${name}: spend ~${perDayPct}%/day (${status.replace("_", " ")}).`;
    })
    .join("");

  return {
    checkedAt: live.checkedAt,
    avgWeeklyUsed,
    pools,
    summary:
      preferPool && protectPool
        ? `Prefer: ${preferPool} (${pools[preferPool].weeklyUsed}% wk, ${pools[preferPool].fiveHourUsed}% 5h). Protect: ${protectPool} (${pools[protectPool].weeklyUsed}% wk, ${pools[protectPool].fiveHourUsed}% 5h).${weeklyPlan}`
        : Object.keys(pools).length > 0
          ? "Active providers detected without quota window telemetry."
          : "No active provider caches available.",
  };
}

function handleRouteRecommend(args = {}, opts = {}) {
  const task = typeof args.task === "string" ? args.task : "";
  if (!task.trim()) {
    throw new Error("The 'task' field is required.");
  }
  const role = ["planner", "implementer", "auditor", "quick"].includes(args.role)
    ? args.role
    : "implementer";
  const mode = ["full", "quick", "audit"].includes(args.mode) ? args.mode : "full";
  const config = readUserConfig(opts);
  const budgetProfile = BUDGET_PROFILES.includes(args.budgetProfile)
    ? args.budgetProfile
    : (config.budgetProfile ?? "pro_balanced");
  const taskType = typeof args.taskType === "string" ? args.taskType : "auto";
  const excludeLab =
    typeof args.excludeLab === "string" && args.excludeLab.trim()
      ? args.excludeLab.trim().toLowerCase()
      : null;

  const nowMs = opts.nowFn ? opts.nowFn() : Date.now();
  const leaseTtlMs = typeof opts.leaseTtlMs === "number" ? opts.leaseTtlMs : DEFAULT_LEASE_TTL_MS;
  // Read everything first, so other processes only wait for the choice itself.
  const benchmarks = readBenchmarks({ ...opts, configOverride: config });
  const telemetry = readTelemetry(opts);
  const liveState = readLiveProviderState({ ...opts, configOverride: config, nowMs });
  logUsage(resolveUsageLogPath(opts), liveState.pools, nowMs);

  // Lease only the routed model; verification.recommendedAuditor may never run.
  const { leaseId, plan, auditTier, candidates } = leaseStoreFor(opts).reserve(nowMs, leaseTtlMs, (inFlightByPool) => {
    const plan = buildRoutingPlan({
      ...opts,
      task,
      taskType,
      mode,
      budgetProfile,
      configOverride: config,
      benchmarksOverride: benchmarks,
      telemetryOverride: telemetry,
      liveStateOverride: liveState,
      inFlightByPool,
      nowMs,
      role,
      excludeLab,
      scope: args.scope,
      risk: args.risk,
      interactive: args.interactive,
      hasAutomatedChecks: args.hasAutomatedChecks,
      filesChanged: args.filesChanged,
      verificationMode: args.verificationMode,
      complexity: args.complexity,
      failedAttempt: args.failedAttempt,
    });
    const auditTier =
      role === "auditor" ? resolveAuditTier(args.auditTier, plan.verification) : null;
    let candidates = auditTier === "light" ? plan.auditorLight : (plan[role] ?? plan.implementer);

    if (excludeLab) {
      const useCase =
        role === "auditor"
          ? plan.auditorUseCase
          : role === "quick"
            ? "fast_iteration"
            : role === "planner"
              ? plan.plannerUseCase
              : plan.implUseCase;
      const distinctLabs = Array.from(
        new Set(
          liveState.catalog.map((e) => benchmarks.models?.[e.model]?.lab).filter(Boolean),
        ),
      );
      const otherLabs = distinctLabs.filter((l) => l !== excludeLab);
      candidates = rankModelsForUseCase({
        useCase,
        role,
        liveState,
        benchmarks,
        telemetry,
        config,
        excludeLabs: [excludeLab],
        diversityBonusLabs: role === "auditor" ? otherLabs : [],
        preferFast: role === "quick" || mode === "quick",
        budgetProfile: plan.budgetProfile,
        inFlightByPool,
        complexity: plan.complexity,
        failedAttempt: plan.failedAttempt,
        ...(auditTier
          ? auditTierLimits(resolveVerificationPolicy(benchmarks, config), auditTier)
          : {}),
      }).ranked.slice(0, 6);
    }
    const top = candidates[0];
    if (!top) {
      throw new Error("No eligible models available in ready provider caches.");
    }
    return { plan, auditTier, candidates, pool: top.pool, modelKey: `${top.instanceId}/${top.model}` };
  });
  const top = candidates[0];

  return {
    checkedAt: plan.checkedAt,
    role,
    mode,
    budgetProfile: plan.budgetProfile,
    detectedTaskType: plan.detectedTaskType,
    complexity: plan.complexity,
    complexitySource: plan.complexitySource,
    excludeLab,
    auditTier,
    avgWeeklyUsed: plan.avgWeeklyUsed,
    newModelsDetected: plan.newModelsDetected,
    recommended: summarizeCandidate(top),
    delegateTarget: toDelegateTarget(top),
    leaseId,
    ...routeWarnings(top),
    fallbacks: candidates.slice(1, 4).map(summarizeCandidate),
    pools: plan.pools,
    verification: plan.verification,
  };
}

function handleRecordOutcome(args = {}, opts = {}) {
  const instanceId = String(args.instanceId ?? "");
  const model = String(args.model ?? "");
  leaseStoreFor(opts).release(
    { leaseId: typeof args.leaseId === "string" ? args.leaseId : null, modelKey: `${instanceId}/${model}` },
    opts.nowFn ? opts.nowFn() : Date.now(),
  );
  return recordTelemetry(
    {
      instanceId,
      model,
      useCase: String(args.useCase ?? "general"),
      role: typeof args.role === "string" ? args.role : "delegate",
      success: args.success !== false,
      failureType: typeof args.failureType === "string" ? args.failureType : undefined,
      auditClean: typeof args.auditClean === "boolean" ? args.auditClean : undefined,
      reason: typeof args.reason === "string" ? args.reason : undefined,
      complexity: args.complexity,
    },
    opts,
  );
}

function handleRadarCheck(args = {}, opts = {}) {
  const maxDays =
    typeof args.maxBenchmarkAgeDays === "number" && Number.isFinite(args.maxBenchmarkAgeDays)
      ? args.maxBenchmarkAgeDays
      : null;
  return scanModelRadar({ ...opts, maxBenchmarkAgeDays: maxDays });
}

export function handleRpcMessage(msg, opts = {}) {
  if (!msg || typeof msg !== "object") return null;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    if (method === "initialize") {
      const protocolVersion =
        typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
          instructions: SERVER_INSTRUCTIONS,
        },
      };
    }

    if (method === "notifications/initialized" || isNotification) {
      return null;
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    }

    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments ?? {};
      let payload;
      if (name === "route_recommend") payload = handleRouteRecommend(args, opts);
      else if (name === "quota_status") payload = handleQuotaStatus(opts);
      else if (name === "route_record_outcome") payload = handleRecordOutcome(args, opts);
      else if (name === "model_radar_check") payload = handleRadarCheck(args, opts);
      else {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: `Unknown tool: ${name}` }],
          },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    if (isNotification) return null;
    if (method === "tools/call") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        },
      };
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    };
  }
}

export function startMcpServer(opts = {}) {
  let framingMode = null;
  let buffer = Buffer.alloc(0);

  function writeMessage(obj) {
    if (!obj) return;
    const json = JSON.stringify(obj);
    if (framingMode === "content-length") {
      const byteLen = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  function drainBuffer() {
    while (buffer.length > 0) {
      const preview = buffer.subarray(0, 32).toString("utf8").trimStart();
      if (!preview) {
        buffer = Buffer.alloc(0);
        return;
      }

      if (framingMode === "content-length" || preview.startsWith("Content-Length:")) {
        framingMode = "content-length";
        const sepIdx = buffer.indexOf("\r\n\r\n");
        const altIdx = sepIdx === -1 ? buffer.indexOf("\n\n") : -1;
        const headerEnd = sepIdx !== -1 ? sepIdx : altIdx;
        const endLen = sepIdx !== -1 ? 4 : 2;
        if (headerEnd === -1) return;

        const headerStr = buffer.subarray(0, headerEnd).toString("utf8");
        const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!match) {
          buffer = buffer.subarray(headerEnd + endLen);
          continue;
        }
        const length = Number(match[1]);
        const msgEnd = headerEnd + endLen + length;
        if (buffer.length < msgEnd) return;
        const bodyStr = buffer.subarray(headerEnd + endLen, msgEnd).toString("utf8");
        buffer = buffer.subarray(msgEnd);
        try {
          const response = handleRpcMessage(JSON.parse(bodyStr), opts);
          writeMessage(response);
        } catch (err) {
          process.stderr.write(`[t3-smart-router] invalid JSON body: ${err}\n`);
        }
      } else {
        framingMode = "newline";
        const nlIdx = buffer.indexOf("\n");
        if (nlIdx === -1) return;
        const line = buffer.subarray(0, nlIdx).toString("utf8").trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (!line) continue;
        try {
          const response = handleRpcMessage(JSON.parse(line), opts);
          writeMessage(response);
        } catch (err) {
          process.stderr.write(`[t3-smart-router] invalid JSON line: ${err}\n`);
        }
      }
    }
  }

  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    drainBuffer();
  });

  process.stdin.on("error", (err) => {
    process.stderr.write(`[t3-smart-router] stdin error: ${err}\n`);
  });

  process.stdin.resume();
}
