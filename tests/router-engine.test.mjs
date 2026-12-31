import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildRoutingPlan,
  classifyTaskType,
  computeQuotaAdjustment,
  computeTelemetryAdjustment,
  readLiveProviderState,
  recordTelemetry,
  scanModelRadar,
} from "../src/router-engine.mjs";

function makeTempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-sr-engine-"));
  fs.mkdirSync(path.join(dir, "caches"), { recursive: true });
  return dir;
}

function writeCache(home, fileName, payload) {
  fs.writeFileSync(
    path.join(home, "caches", fileName),
    JSON.stringify(payload, null, 2),
    "utf8",
  );
}

function makeModel(slug, optionId = "effort", efforts = ["low", "medium", "high", "xhigh", "max"]) {
  return {
    slug,
    name: slug,
    capabilities: optionId
      ? {
          optionDescriptors: [
            {
              id: optionId,
              type: "select",
              options: efforts.map((id) => ({ id })),
            },
          ],
        }
      : { optionDescriptors: [] },
  };
}

test("classifyTaskType is bilingual EN+ES and ignores repo paths", () => {
  assert.equal(classifyTaskType("Build Postgres REST API endpoint with JWT auth"), "backend_coding");
  assert.equal(classifyTaskType("Crear endpoint backend con base de datos SQL y docker"), "backend_coding");
  assert.equal(classifyTaskType("Build responsive Tailwind React modal layout"), "frontend_ui");
  assert.equal(classifyTaskType("Diseñar componente visual responsive con animación CSS"), "frontend_ui");
  assert.equal(classifyTaskType("Run strict security audit and check OWASP regression"), "debugging_audit");
  assert.equal(classifyTaskType("Auditoría de seguridad y diagnóstico de error"), "debugging_audit");
  assert.equal(classifyTaskType("Design multi-agent CRM webhook orchestration pipeline"), "workflows_orchestration");
  assert.equal(classifyTaskType("Orquestar workflow de automatización con subagentes"), "workflows_orchestration");
  assert.equal(classifyTaskType("Write architecture RFC for migration strategy"), "architecture_reasoning");
  assert.equal(classifyTaskType("Plan de arquitectura y migración de esquema"), "architecture_reasoning");
  assert.equal(classifyTaskType("Quick typo fix in README changelog"), "fast_iteration");
  assert.equal(classifyTaskType("Ajuste menor rápido en textos del readme"), "fast_iteration");
  // Ensure path-like strings never sneak into classification (function accepts task only)
  assert.equal(classifyTaskType("Add REST endpoint for invoices"), "backend_coding");
});

test("co-draining favors underused pools over exhausted 81/60/1/0 pools", () => {
  const nowMs = Date.parse("2026-12-31T18:00:00Z");
  const liveStateOverride = {
    checkedAt: new Date(nowMs).toISOString(),
    pools: {
      "claudeAgent": {
        available: true, hasUsageLimits: true, fiveHourUsed: 1, weeklyUsed: 81, usedPercent: 81,
        fiveHourResetsAt: null, weeklyResetsAt: new Date(nowMs + 22 * 3600_000).toISOString(),
        elapsedWeeklyPct: 87, hoursToWeeklyReset: 22, paceDelta: -6,
      },
      "antigravity:gemini": {
        available: true, hasUsageLimits: true, fiveHourUsed: 25, weeklyUsed: 60, usedPercent: 60,
        fiveHourResetsAt: null, weeklyResetsAt: new Date(nowMs + 96 * 3600_000).toISOString(),
        elapsedWeeklyPct: 43, hoursToWeeklyReset: 96, paceDelta: 17,
      },
      "codex": {
        available: true, hasUsageLimits: true, fiveHourUsed: 0, weeklyUsed: 1, usedPercent: 1,
        fiveHourResetsAt: null, weeklyResetsAt: new Date(nowMs + 143 * 3600_000).toISOString(),
        elapsedWeeklyPct: 15, hoursToWeeklyReset: 143, paceDelta: -14,
      },
      "antigravity:3p": {
        available: true, hasUsageLimits: true, fiveHourUsed: 0, weeklyUsed: 0, usedPercent: 0,
        fiveHourResetsAt: null, weeklyResetsAt: new Date(nowMs + 120 * 3600_000).toISOString(),
        elapsedWeeklyPct: 28, hoursToWeeklyReset: 120, paceDelta: -28,
      },
    },
    catalog: [
      { driver: "claudeAgent", instanceId: "claudeAgent", model: "claude-opus-5-6", pool: "claudeAgent", effortOptionId: "effort", allowedEfforts: ["low", "medium", "high", "xhigh", "max"] },
      { driver: "antigravity", instanceId: "antigravity", model: "claude-opus-5-5", pool: "antigravity:3p", effortOptionId: "thought_level", allowedEfforts: ["low", "medium", "high"] },
      { driver: "antigravity", instanceId: "antigravity", model: "gemini-4-neon", pool: "antigravity:gemini", effortOptionId: "thought_level", allowedEfforts: ["low", "medium", "high", "xhigh"] },
      { driver: "codex", instanceId: "codex", model: "gpt-6.3-astra", pool: "codex", effortOptionId: "reasoningEffort", allowedEfforts: ["low", "medium", "high", "xhigh", "max"] },
    ],
  };

  const plan = buildRoutingPlan({
    task: "Build backend Postgres endpoint",
    liveStateOverride,
    configOverride: {},
    nowMs,
  });

  // Average weekly = (81+60+1+0)/4 = 35.5%
  assert.equal(plan.avgWeeklyUsed, 35.5);
  const ag3pAdj = computeQuotaAdjustment(liveStateOverride.pools["antigravity:3p"], plan.avgWeeklyUsed);
  const claudeAdj = computeQuotaAdjustment(liveStateOverride.pools["claudeAgent"], plan.avgWeeklyUsed);
  assert.ok(ag3pAdj.adjustment > 0, `expected positive adj for 0% pool, got ${ag3pAdj.adjustment}`);
  assert.ok(claudeAdj.adjustment < 0, `expected negative adj for 81% pool, got ${claudeAdj.adjustment}`);
  assert.ok(plan.implementer[0].pool === "antigravity:3p" || plan.implementer[0].pool === "codex");
});

test("5h stress downgrades heavy models and respects pro_balanced/pro_saver/max_plan caps", () => {
  const catalog = [
    { driver: "claudeAgent", instanceId: "claudeAgent", model: "claude-opus-5-6", pool: "claudeAgent", effortOptionId: "effort", allowedEfforts: ["low", "medium", "high", "xhigh", "max"] },
  ];
  const freshPool = {
    available: true, hasUsageLimits: true, fiveHourUsed: 10, weeklyUsed: 10, usedPercent: 10,
    fiveHourResetsAt: null, weeklyResetsAt: null, elapsedWeeklyPct: null, hoursToWeeklyReset: null, paceDelta: null,
  };
  const stressedPool = { ...freshPool, fiveHourUsed: 80, usedPercent: 80 };

  const balancedFresh = buildRoutingPlan({
    task: "Backend API refactor",
    budgetProfile: "pro_balanced",
    liveStateOverride: { checkedAt: new Date().toISOString(), pools: { claudeAgent: freshPool }, catalog },
    configOverride: {},
  }).implementer[0];
  assert.ok(["low", "medium", "high"].includes(balancedFresh.effort));

  const saverFresh = buildRoutingPlan({
    task: "Backend API refactor",
    budgetProfile: "pro_saver",
    liveStateOverride: { checkedAt: new Date().toISOString(), pools: { claudeAgent: freshPool }, catalog },
    configOverride: {},
  }).implementer[0];
  assert.ok(["low", "medium"].includes(saverFresh.effort));

  const balancedStressed = buildRoutingPlan({
    task: "Backend API refactor",
    budgetProfile: "pro_balanced",
    liveStateOverride: { checkedAt: new Date().toISOString(), pools: { claudeAgent: stressedPool }, catalog },
    configOverride: {},
  }).implementer[0];
  assert.equal(balancedStressed.effort, "low");

  const maxPlanFresh = buildRoutingPlan({
    task: "Architecture RFC for distributed cache",
    budgetProfile: "max_plan",
    liveStateOverride: { checkedAt: new Date().toISOString(), pools: { claudeAgent: freshPool }, catalog },
    configOverride: {},
  }).planner[0];
  assert.ok(["low", "medium", "high", "xhigh"].includes(maxPlanFresh.effort));
});

test("default benchmarks are neutral for gemini-4-neon; forcedEfforts config pins it", () => {
  const catalog = [
    { driver: "antigravity", instanceId: "antigravity", model: "gemini-4-neon", pool: "antigravity:gemini", effortOptionId: "thought_level", allowedEfforts: ["low", "medium", "high", "xhigh"] },
  ];
  const stressedPool = {
    available: true, hasUsageLimits: true, fiveHourUsed: 90, weeklyUsed: 80, usedPercent: 90,
    fiveHourResetsAt: null, weeklyResetsAt: null, elapsedWeeklyPct: null, hoursToWeeklyReset: null, paceDelta: null,
  };

  const neutral = buildRoutingPlan({
    task: "Orchestrate multi-agent workflow",
    budgetProfile: "pro_saver",
    liveStateOverride: { checkedAt: new Date().toISOString(), pools: { "antigravity:gemini": stressedPool }, catalog },
    configOverride: {},
  }).planner[0];
  assert.notEqual(neutral.effort, "xhigh");

  const pinned = buildRoutingPlan({
    task: "Orchestrate multi-agent workflow",
    budgetProfile: "pro_saver",
    liveStateOverride: { checkedAt: new Date().toISOString(), pools: { "antigravity:gemini": stressedPool }, catalog },
    configOverride: { forcedEfforts: { "gemini-4-neon": "xhigh" } },
  }).planner[0];
  assert.equal(pinned.effort, "xhigh");
  assert.deepEqual(pinned.options, [{ id: "thought_level", value: "xhigh" }]);
});

test("universal discovery handles partial providers, multi-account claude, and non-cache JSON", () => {
  const home = makeTempHome();
  try {
    // Non-provider probe file must be skipped safely
    writeCache(home, "codex-local-probe.json", { ping: true });
    // Disabled provider must be skipped
    writeCache(home, "cursor.json", { driver: "cursor", instanceId: "cursor", installed: false, status: "disabled", models: [makeModel("cursor-fast")] });
    // Two separate Claude accounts
    writeCache(home, "claude-work.json", {
      driver: "claudeAgent",
      instanceId: "claude-work",
      installed: true,
      status: "ready",
      models: [makeModel("claude-opus-5-6")],
      usageLimits: { windows: [{ id: "five_hour", kind: "session", windowDurationMins: 300, usedPercent: 20 }, { id: "seven_day", kind: "weekly", windowDurationMins: 10080, usedPercent: 75 }] },
    });
    writeCache(home, "claude-personal.json", {
      driver: "claudeAgent",
      instanceId: "claude-personal",
      installed: true,
      status: "ready",
      models: [makeModel("claude-opus-5-6")],
      usageLimits: { windows: [{ id: "five_hour", kind: "session", windowDurationMins: 300, usedPercent: 0 }, { id: "seven_day", kind: "weekly", windowDurationMins: 10080, usedPercent: 5 }] },
    });

    const live = readLiveProviderState({ t3Home: home, configOverride: {} });
    assert.deepEqual(Object.keys(live.pools).sort(), ["claude-personal", "claude-work"]);
    assert.equal(live.catalog.length, 2);

    const plan = buildRoutingPlan({ task: "Implement backend API", t3Home: home });
    assert.equal(plan.implementer[0].instanceId, "claude-personal");

    // Disabled instance filter
    const filtered = readLiveProviderState({
      t3Home: home,
      configOverride: { disabledInstances: ["claude-personal"] },
    });
    assert.deepEqual(Object.keys(filtered.pools), ["claude-work"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("scanModelRadar detects new model gpt-6.4-astra and staleAfterDays=7", () => {
  const freshMs = Date.parse("2027-01-02T00:00:00Z");
  const staleMs = Date.parse("2027-01-10T00:00:00Z");
  const liveStateOverride = {
    checkedAt: new Date(freshMs).toISOString(),
    pools: { codex: { available: true, hasUsageLimits: true, fiveHourUsed: 0, weeklyUsed: 0, usedPercent: 0, fiveHourResetsAt: null, weeklyResetsAt: null, elapsedWeeklyPct: null, hoursToWeeklyReset: null, paceDelta: null } },
    catalog: [{ driver: "codex", instanceId: "codex", model: "gpt-6.4-astra", cacheName: "GPT-6.4 Astra", pool: "codex", effortOptionId: "reasoningEffort", allowedEfforts: ["low", "medium", "high", "xhigh"] }],
  };

  const freshScan = scanModelRadar({ nowMs: freshMs, liveStateOverride, configOverride: {} });
  assert.equal(freshScan.hasNewModels, true);
  assert.equal(freshScan.staleBenchmarks, false);
  assert.equal(freshScan.staleAfterDays, 7);
  assert.equal(freshScan.newModels[0].slug, "gpt-6.4-astra");
  assert.equal(freshScan.newModels[0].templateUsed, "gpt-6.3-astra");

  const staleScan = scanModelRadar({ nowMs: staleMs, liveStateOverride, configOverride: {} });
  assert.equal(staleScan.staleBenchmarks, true);
});

test("Bayesian telemetry persists inside isolated temp T3CODE_HOME and shifts score", () => {
  const home = makeTempHome();
  try {
    let res;
    for (let i = 0; i < 6; i += 1) {
      res = recordTelemetry(
        { instanceId: "codex", model: "gpt-6.3-astra", useCase: "frontend_ui", role: "implementer", success: true, auditClean: true },
        { t3Home: home },
      );
    }
    assert.equal(res.recorded, true);
    const telemetry = JSON.parse(fs.readFileSync(res.telemetryPath, "utf8"));
    const boost = computeTelemetryAdjustment(telemetry, "codex/gpt-6.3-astra", "frontend_ui");
    assert.ok(boost > 0, `expected positive boost, got ${boost}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("classifyTaskType handles SI.ERROR/IFERROR and Excel/CSV analytics without audit false positive", () => {
  assert.equal(
    classifyTaskType("Solve Excel CSV workshop with SI.ERROR/IFERROR formulas and PivotTables"),
    "backend_coding",
  );
  assert.equal(
    classifyTaskType("Perform a strict OOXML and formula audit of Taller.xlsx"),
    "debugging_audit",
  );
});

test("poolRules restrict antigravity:3p to quick/fast_iteration capped at medium while allowing fallback", () => {
  const freshPool = {
    available: true, hasUsageLimits: true, fiveHourUsed: 0, weeklyUsed: 0, usedPercent: 0,
    fiveHourResetsAt: null, weeklyResetsAt: null, elapsedWeeklyPct: null, hoursToWeeklyReset: null, paceDelta: null,
  };
  const liveStateOverride = {
    checkedAt: new Date().toISOString(),
    pools: {
      "antigravity:3p": freshPool,
      codex: { ...freshPool, weeklyUsed: 10, usedPercent: 10 },
      claudeAgent: { ...freshPool, weeklyUsed: 40, usedPercent: 40 },
    },
    catalog: [
      { driver: "antigravity", instanceId: "antigravity", model: "claude-opus-5-5", pool: "antigravity:3p", effortOptionId: "thought_level", allowedEfforts: ["low", "medium", "high"] },
      { driver: "antigravity", instanceId: "antigravity", model: "claude-sonnet-5-5", pool: "antigravity:3p", effortOptionId: "thought_level", allowedEfforts: ["low", "medium", "high"] },
      { driver: "codex", instanceId: "codex", model: "gpt-6.3-astra", pool: "codex", effortOptionId: "reasoningEffort", allowedEfforts: ["low", "medium", "high", "xhigh"] },
      { driver: "claudeAgent", instanceId: "claudeAgent", model: "claude-opus-5-6", pool: "claudeAgent", effortOptionId: "effort", allowedEfforts: ["low", "medium", "high", "xhigh"] },
    ],
  };
  const configOverride = {
    poolRules: {
      "antigravity:3p": {
        allowedRoles: ["quick"],
        allowedUseCases: ["fast_iteration"],
        maxEffort: "medium",
        maxParallel: 1,
        capacityWeight: 0.35,
      },
    },
  };

  const plan = buildRoutingPlan({
    task: "Build responsive dashboard modal",
    liveStateOverride,
    configOverride,
  });
  assert.notEqual(plan.implementer[0].pool, "antigravity:3p");
  assert.notEqual(plan.planner[0].pool, "antigravity:3p");
  assert.notEqual(plan.auditor[0].pool, "antigravity:3p");
  const quick3p = plan.quick.find((c) => c.pool === "antigravity:3p");
  assert.ok(quick3p, "expected antigravity:3p to remain eligible for quick role");
  assert.ok(["low", "medium"].includes(quick3p.effort), `expected <= medium effort, got ${quick3p.effort}`);
});

test("in-flight parallel spread shifts second burst call off capped pool", () => {
  const freshPool = {
    available: true, hasUsageLimits: true, fiveHourUsed: 0, weeklyUsed: 0, usedPercent: 0,
    fiveHourResetsAt: null, weeklyResetsAt: null, elapsedWeeklyPct: null, hoursToWeeklyReset: null, paceDelta: null,
  };
  const liveStateOverride = {
    checkedAt: new Date().toISOString(),
    pools: {
      "antigravity:3p": freshPool,
      codex: { ...freshPool, weeklyUsed: 5, usedPercent: 5 },
    },
    catalog: [
      { driver: "antigravity", instanceId: "antigravity", model: "claude-opus-5-5", pool: "antigravity:3p", effortOptionId: "thought_level", allowedEfforts: ["low", "medium", "high"] },
      { driver: "codex", instanceId: "codex", model: "gpt-6.3-astra", pool: "codex", effortOptionId: "reasoningEffort", allowedEfforts: ["low", "medium", "high"] },
    ],
  };

  // Default *:3p rule sets maxParallel: 1
  const burstPlan = buildRoutingPlan({
    task: "Build responsive dashboard modal",
    liveStateOverride,
    configOverride: {},
    inFlightByPool: { "antigravity:3p": 1 },
  });
  assert.equal(burstPlan.implementer[0].pool, "codex");
  const capped = burstPlan.implementer.find((c) => c.pool === "antigravity:3p");
  assert.equal(capped.inFlightPenalty, -45);
});

test("recordTelemetry ignores quota and infra failures for quality score", () => {
  const home = makeTempHome();
  try {
    const q1 = recordTelemetry(
      {
        instanceId: "antigravity",
        model: "claude-opus-5-5",
        useCase: "frontend_ui",
        role: "implementer",
        success: false,
        reason: "antigravity:3p 5-hour third-party quota limit reached mid-run",
      },
      { t3Home: home },
    );
    const q2 = recordTelemetry(
      {
        instanceId: "antigravity",
        model: "claude-opus-5-5",
        useCase: "frontend_ui",
        role: "implementer",
        success: false,
        failureType: "quota",
        reason: "stopped early",
      },
      { t3Home: home },
    );
    assert.equal(q1.countedInQuality, false);
    assert.equal(q1.failureType, "quota");
    assert.equal(q2.countedInQuality, false);
    assert.equal(q2.bucket.runs, 0);
    assert.equal(q2.bucket.quotaFailures, 2);

    const telemetry = JSON.parse(fs.readFileSync(q2.telemetryPath, "utf8"));
    assert.equal(
      computeTelemetryAdjustment(telemetry, "antigravity/claude-opus-5-5", "frontend_ui"),
      0,
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
