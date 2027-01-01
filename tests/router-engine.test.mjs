import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  USE_CASES,
  buildRoutingPlan,
  calibrateBenchmarks,
  classifyTaskRisk,
  classifyTaskScope,
  classifyTaskType,
  computeQuotaAdjustment,
  computeTelemetryAdjustment,
  detectExplicitAuditRequest,
  detectInteractiveSignals,
  evaluateVerificationPolicy,
  rankModelsForUseCase,
  readBenchmarks,
  readLiveProviderState,
  readUserConfig,
  recordTelemetry,
  resolveAreaScore,
  resolveEffortBurn,
  resolveVerificationPolicy,
  scanModelRadar,
  upsertBenchmarkModels,
  weeklyPace,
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
  // Spanish accents must not split "botón" into "bot" (workflows_orchestration)
  assert.equal(classifyTaskType("Cambiar el color del botón del formulario"), "frontend_ui");
  assert.equal(classifyTaskType("Crear bot de WhatsApp para soporte"), "workflows_orchestration");
});

test("co-draining favors pools with quota to spare before their reset over one running out early", () => {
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
  const geminiAdj = computeQuotaAdjustment(liveStateOverride.pools["antigravity:gemini"], plan.avgWeeklyUsed);
  assert.ok(ag3pAdj.adjustment > 0, `expected positive adj for 0% pool, got ${ag3pAdj.adjustment}`);
  assert.ok(claudeAdj.adjustment > 0, `expected positive adj for 81% used at 87% elapsed, got ${claudeAdj.adjustment}`);
  assert.ok(geminiAdj.adjustment < 0, `expected negative adj for 60% used at 43% elapsed, got ${geminiAdj.adjustment}`);
  assert.notEqual(plan.implementer[0].pool, "antigravity:gemini");
});

const pacedPool = (weeklyUsed, elapsedWeeklyPct, fiveHourUsed = 5) => ({
  available: true, hasUsageLimits: true, fiveHourUsed, weeklyUsed, elapsedWeeklyPct,
  hoursToWeeklyReset: (100 - elapsedWeeklyPct) * 1.68, paceDelta: weeklyUsed - elapsedWeeklyPct,
});

test("weeklyPace compares quota left with time left until the reset", () => {
  const status = (used, elapsed) => weeklyPace(pacedPool(used, elapsed)).status;
  assert.equal(status(74.4, 56.1), "slow_down");
  assert.equal(status(2, 0.6), "on_track");
  assert.equal(status(81, 87), "spend_more");
  // Nearly empty pools never count as surplus, however close the reset is
  assert.equal(status(95, 99), "on_track");
  assert.ok(computeQuotaAdjustment(pacedPool(95, 99), 30).adjustment <= 0);

  assert.equal(weeklyPace({ ...pacedPool(5, 10), hoursToWeeklyReset: 150.2 }).perDayPct, 15.2);
  assert.equal(weeklyPace({ ...pacedPool(81, 87), hoursToWeeklyReset: 12 }).perDayPct, 19);
  assert.equal(weeklyPace({ ...pacedPool(50, 50), elapsedWeeklyPct: null }), null);
  assert.equal(weeklyPace({ ...pacedPool(50, 50), hoursToWeeklyReset: null }), null);
});

test("a fuller pool near its reset beats a less used one that is ahead of schedule", () => {
  const efforts = ["low", "medium", "high"];
  const pools = { nearReset: pacedPool(81, 87), ahead: pacedPool(50, 15) };
  const pick = (livePools) => rankModelsForUseCase({
    useCase: "backend_coding",
    liveState: {
      pools: livePools,
      catalog: Object.keys(livePools).map((pool) => (
        { driver: "codex", instanceId: pool, model: "gpt-6.3-astra", pool, effortOptionId: "reasoningEffort", allowedEfforts: efforts }
      )),
    },
    benchmarks: readBenchmarks({ configOverride: {} }),
    telemetry: { stats: {} },
  }).ranked[0].pool;
  assert.equal(pick(pools), "nearReset");

  // Without a reset time the router can only compare used quota
  const unknown = Object.fromEntries(
    Object.entries(pools).map(([name, p]) => [name, { ...p, elapsedWeeklyPct: null, hoursToWeeklyReset: null, paceDelta: null }]),
  );
  assert.equal(pick(unknown), "ahead");
});

test("weekly surplus raises effort for hard work, deficit lowers it for the rest, and caps still win", () => {
  const pick = (pool, extra = {}) => rankModelsForUseCase({
    useCase: "architecture_reasoning",
    liveState: {
      pools: { codex: pool },
      catalog: [{ driver: "codex", instanceId: "codex", model: "gpt-6.3-astra", pool: "codex", effortOptionId: "reasoningEffort", allowedEfforts: ["low", "medium", "high", "xhigh", "max"] }],
    },
    benchmarks: readBenchmarks({ configOverride: {} }),
    telemetry: { stats: {} },
    ...extra,
  }).ranked[0].effort;
  const surplus = (fiveHourUsed) => pacedPool(10, 60, fiveHourUsed);

  const hard = { complexity: "hard" };

  assert.equal(pick(surplus(5), hard), "xhigh");
  // Normal work may use the surplus too, but never the extra effort step
  assert.equal(pick(surplus(5)), "high");
  assert.equal(pick(pacedPool(50, 50), hard), "high");
  // 60% used is under the old 75% threshold, but far too much for 20% of the week
  assert.equal(pick(pacedPool(60, 20)), "medium");
  assert.equal(pick(pacedPool(60, 20), hard), "high");

  assert.equal(pick(surplus(55)), "medium");
  assert.equal(pick(surplus(55), hard), "high");
  assert.equal(pick(surplus(80), hard), "low");
  assert.equal(pick(surplus(5), { ...hard, effortCap: "medium" }), "medium");
  assert.equal(pick(surplus(5), { ...hard, preferFast: true }), "medium");
  // Someone on a saver profile chose to save, even with quota to spare
  assert.equal(pick(surplus(5), { ...hard, budgetProfile: "pro_saver" }), "medium");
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
    "office_documents",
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

// --- Smart Adaptive Verification -------------------------------------------------------------

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
const atMost = (effort, cap) => EFFORT_ORDER.indexOf(effort) <= EFFORT_ORDER.indexOf(cap);

const VERIFY_POOL = {
  available: true, hasUsageLimits: true, fiveHourUsed: 5, weeklyUsed: 10, usedPercent: 10,
  fiveHourResetsAt: null, weeklyResetsAt: null, elapsedWeeklyPct: null, hoursToWeeklyReset: null, paceDelta: null,
};
const HIGH_CONF = { instanceId: "claudeAgent", model: "claude-opus-5-6", lab: "anthropic", effectiveBenchmarkScore: 94, meetsFloor: true, isNewProvisional: false };
const LOW_CONF = { ...HIGH_CONF, effectiveBenchmarkScore: 82 };
const MEDIUM_TASK = "Build the customer listing endpoint";

function verifyLiveState(codexPool = {}) {
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  return {
    checkedAt: new Date().toISOString(),
    pools: { claudeAgent: VERIFY_POOL, codex: { ...VERIFY_POOL, ...codexPool } },
    catalog: [
      { driver: "claudeAgent", instanceId: "claudeAgent", model: "claude-opus-5-6", pool: "claudeAgent", effortOptionId: "effort", allowedEfforts: efforts },
      { driver: "codex", instanceId: "codex", model: "gpt-6.3-astra", pool: "codex", effortOptionId: "reasoningEffort", allowedEfforts: efforts },
    ],
  };
}

function verify(overrides = {}) {
  const { codexPool, ...rest } = overrides;
  return evaluateVerificationPolicy({
    task: MEDIUM_TASK,
    detectedTaskType: "backend_coding",
    implementer: LOW_CONF,
    liveState: verifyLiveState(codexPool),
    benchmarks: readBenchmarks({ configOverride: {} }),
    telemetry: { stats: {} },
    ...rest,
  });
}

test("classifyTaskRisk is bilingual with critical > high > low precedence", () => {
  const cases = {
    critical: ["Fix XSS in the comment form", "Corregir permisos de usuarios", "Rename the production deploy script", "Integrar pagos con Stripe", "Ejecutar migración", "Contabilidad y facturas"],
    high: ["Fix race condition in the worker", "Crear consulta en la base de datos", "Repair XLSX formula with SI.ERROR", "Refactor the button component"],
    low: ["Fix typo", "Cambiar color del botón", "Ajuste menor en textos", "Update README"],
    medium: ["Build the customer listing page", "", undefined],
  };
  for (const [risk, tasks] of Object.entries(cases)) {
    for (const task of tasks) assert.equal(classifyTaskRisk(task), risk, `${task}`);
  }
  // Whole words only
  assert.equal(classifyTaskRisk("List blocks by author"), "medium");
});

test("classifyTaskScope honors filesChanged, bilingual patterns, prompt size, and mode", () => {
  assert.equal(classifyTaskScope("Rewrite the platform", { filesChanged: 3 }), "small");
  assert.equal(classifyTaskScope("typo", { filesChanged: 10 }), "medium");
  assert.equal(classifyTaskScope("typo", { filesChanged: 11 }), "large");
  assert.equal(classifyTaskScope("typo", { filesChanged: Number.NaN }), "small");
  for (const t of ["Rewrite the billing module", "Rediseño de la app", "Crear desde cero un CRM", "Multi-phase rollout", "End-to-end flow"]) {
    assert.equal(classifyTaskScope(t), "large", t);
  }
  for (const t of ["Tiny change", "Cambio pequeño", "Hotfix header", "Add a button", "Cambiar el color"]) {
    assert.equal(classifyTaskScope(t), "small", t);
  }
  assert.equal(classifyTaskScope("Make the button full-width, minor"), "small");
  assert.equal(classifyTaskScope("x".repeat(600)), "large");
  assert.equal(classifyTaskScope("Do:\n1. a\n2. b\n3) c\n- d"), "large");
  assert.equal(classifyTaskScope("Do:\n1. a\n2. b\n3. c"), "medium");
  assert.equal(classifyTaskScope(MEDIUM_TASK), "medium");
  assert.equal(classifyTaskScope(MEDIUM_TASK, { mode: "quick" }), "small");
  assert.equal(classifyTaskScope(MEDIUM_TASK, { detectedTaskType: "fast_iteration" }), "small");
});

test("interactive and explicit-audit detectors are bilingual without false positives", () => {
  for (const t of ["Iterate on the hero", "Vamos viendo el diseño", "Trabajemos tú a tú", "ajustemos el margen", "Paso a paso", "Prototype a card"]) {
    assert.equal(detectInteractiveSignals(t), true, t);
  }
  for (const t of [MEDIUM_TASK, "Add delivery address", ""]) assert.equal(detectInteractiveSignals(t), false, t);

  for (const t of ["Audit the repo", "Haz una auditoría del código", "Verifícalo a fondo", "Please double-check this", "Quiero una segunda opinión", "Do a code review", "Revisión profunda", "Don't forget to audit it"]) {
    assert.equal(detectExplicitAuditRequest(t), true, t);
  }
  for (const t of ["Build Postgres REST API endpoint with JWT auth", "Add an audit log table", "Crear registro de auditoría", "Fix it, skip the audit", "Hazlo sin auditoría", "Don't run an audit", "Preview the page"]) {
    assert.equal(detectExplicitAuditRequest(t), false, t);
  }
});

test("resolveVerificationPolicy merges defaults, benchmarks, config, and override; ignores invalid values", () => {
  assert.equal(resolveVerificationPolicy().mode, "smart_confirm");
  const benchmarks = { defaultVerificationPolicy: { mode: "always", auditorPoolStress5h: 60 } };
  assert.equal(resolveVerificationPolicy(benchmarks).mode, "always");
  const merged = resolveVerificationPolicy(benchmarks, { verification: { mode: "smart", auditorPoolStressWeekly: "x", lightAuditMaxEffort: "ultra" } });
  assert.equal(merged.mode, "smart");
  assert.equal(merged.auditorPoolStress5h, 60);
  assert.equal(merged.auditorPoolStressWeekly, 85);
  assert.equal(merged.lightAuditMaxEffort, "medium");
  assert.equal(resolveVerificationPolicy(benchmarks, {}, "off").mode, "off");
  assert.equal(resolveVerificationPolicy(benchmarks, {}, "bogus").mode, "always");

  const home = makeTempHome();
  try {
    const configFile = path.join(home, "smart-router.config.json");
    fs.writeFileSync(configFile, "{}");
    assert.deepEqual(readUserConfig({ t3Home: home }).verification, {});
    fs.writeFileSync(configFile, JSON.stringify({ verification: { mode: "off", skipSmallScope: "no", minConfidenceToSkip: 90 } }));
    assert.deepEqual(readUserConfig({ t3Home: home }).verification, { mode: "off", minConfidenceToSkip: 90 });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("verification skips or self-checks quick, small, interactive, high-confidence, and checked work", () => {
  const cases = [
    [{ mode: "quick" }, "skip"],
    [{ role: "quick", risk: "high" }, "skip"],
    [{ detectedTaskType: "fast_iteration" }, "skip"],
    [{ interactive: true }, "self_check"],
    [{ task: "Iterate on the listing", interactive: null }, "self_check"],
    [{ scope: "small" }, "skip"],
    [{ filesChanged: 2 }, "skip"],
    [{ implementer: HIGH_CONF }, "self_check"],
    [{ implementer: HIGH_CONF, hasAutomatedChecks: true }, "skip"],
    [{ implementer: HIGH_CONF, hasAutomatedChecks: true, scope: "small", risk: "high" }, "self_check"],
    [{ hasAutomatedChecks: true }, "skip"],
  ];
  for (const [overrides, decision] of cases) {
    const v = verify(overrides);
    const label = JSON.stringify(overrides);
    assert.equal(v.decision, decision, label);
    assert.equal(v.shouldAudit, false, label);
    assert.equal(v.confirmRequired, false, label);
    assert.equal(v.auditTier, null, label);
    assert.equal(v.recommendedAuditor, null, label);
    assert.equal(v.estimatedAuditBurn, null, label);
    assert.equal(v.confirmPrompt, null, label);
    assert.ok(v.reasons.length > 0, label);
  }
  // Critical risk is never skipped by quick or interactive signals
  assert.equal(verify({ mode: "quick", risk: "critical" }).shouldAudit, true);
  assert.equal(verify({ interactive: true, risk: "critical" }).shouldAudit, true);
});

test("large work gets a light audit and critical work a full audit, with confirmation only in smart_confirm", () => {
  for (const [overrides, decision, cap] of [
    [{ scope: "large", implementer: HIGH_CONF }, "cross_family_light", "medium"],
    [{ risk: "critical", implementer: HIGH_CONF }, "cross_family_full", "high"],
    [{ risk: "high", implementer: HIGH_CONF }, "cross_family_light", "medium"],
    [{ risk: "high" }, "cross_family_full", "high"],
    [{ risk: "high", scope: "large", implementer: HIGH_CONF }, "cross_family_full", "high"],
    [{ risk: "critical", scope: "small", hasAutomatedChecks: true }, "cross_family_light", "medium"],
  ]) {
    const v = verify({ ...overrides, budgetProfile: "max_plan" });
    assert.equal(v.decision, decision, JSON.stringify(overrides));
    assert.equal(v.confirmRequired, true);
    assert.ok(v.confirmPrompt.includes("gpt-6.3-astra") && !v.confirmPrompt.includes("\n"));
    assert.equal(v.recommendedAuditor.lab, "openai");
    assert.ok(atMost(v.recommendedAuditor.effort, cap), v.recommendedAuditor.effort);
    assert.equal(v.recommendedAuditor.delegateTarget.options.reasoningEffort, v.recommendedAuditor.effort);
    assert.equal(v.estimatedAuditBurn, v.recommendedAuditor.turnBurn);

    const smart = verify({ ...overrides, verificationMode: "smart" });
    assert.equal(smart.decision, decision);
    assert.equal(smart.confirmRequired, false);
    assert.equal(smart.confirmPrompt, null);
  }
});

test("explicit audit requests bypass confirmation; off skips and always audits", () => {
  const explicit = verify({ task: "Haz una auditoría del listado", implementer: HIGH_CONF });
  assert.equal(explicit.explicitAudit, true);
  assert.equal(explicit.shouldAudit, true);
  assert.equal(explicit.confirmRequired, false);
  assert.equal(verify({ role: "auditor", risk: "high" }).decision, "cross_family_full");

  const off = verify({ verificationMode: "off", risk: "critical" });
  assert.equal(off.decision, "self_check");
  assert.equal(off.shouldAudit, false);
  assert.equal(verify({ verificationMode: "off", scope: "small" }).decision, "skip");

  const always = verify({ config: { verification: { mode: "always" } }, scope: "small", implementer: HIGH_CONF });
  assert.equal(always.decision, "cross_family_light");
  assert.equal(always.confirmRequired, false);
  assert.equal(verify({ verificationMode: "always", scope: "large" }).decision, "cross_family_full");
});

test("low-confidence, canary, below-floor, and poorly audited implementers trigger a light audit", () => {
  const telemetryFor = (bucket) => ({ stats: { "claudeAgent/claude-opus-5-6": { backend_coding: bucket } } });
  for (const overrides of [
    { implementer: LOW_CONF },
    { implementer: { ...HIGH_CONF, isNewProvisional: true } },
    { implementer: { ...HIGH_CONF, meetsFloor: false } },
    { implementer: HIGH_CONF, telemetry: telemetryFor({ runs: 4, successes: 4, audits: 2, cleanAudits: 1 }) },
    { implementer: null },
  ]) {
    const v = verify(overrides);
    assert.equal(v.decision, "cross_family_light", JSON.stringify(overrides));
    assert.equal(v.highConfidence, false);
  }
  const good = verify({ implementer: { ...HIGH_CONF, effectiveBenchmarkScore: 83 }, telemetry: telemetryFor({ runs: 4, successes: 4, audits: 0, cleanAudits: 0 }) });
  assert.equal(good.implementerConfidence, 85);
  assert.equal(good.highConfidence, true);
  // Frontier models at operating effort (e.g. gpt-6.3-astra@high = 87 on backend_coding) skip routine audits
  const frontierBackend = verify({ implementer: { ...HIGH_CONF, model: "gpt-6.3-astra", lab: "openai", effectiveBenchmarkScore: 87 } });
  assert.equal(frontierBackend.decision, "self_check");
  assert.equal(frontierBackend.highConfidence, true);
});

test("auditor pool stress degrades audits, except when weekly quota lasts until the reset", () => {
  for (const codexPool of [{ fiveHourUsed: 70 }, { weeklyUsed: 85 }]) {
    const light = verify({ codexPool });
    assert.equal(light.decision, "self_check");
    assert.equal(light.auditorPoolStressed, true);
    assert.equal(light.downgradedByStress, true);

    const critical = verify({ codexPool, risk: "critical" });
    assert.equal(critical.decision, "cross_family_light");
    assert.equal(critical.downgradedByStress, true);
    assert.equal(critical.confirmRequired, true);
    assert.ok(atMost(critical.recommendedAuditor.effort, "medium"));

    assert.equal(verify({ codexPool, risk: "high" }).decision, "self_check");
    assert.equal(verify({ codexPool, risk: "critical", config: { verification: { downgradeUnderStress: false } } }).decision, "cross_family_full");
  }

  const surplus = verify({ codexPool: pacedPool(88, 93) });
  assert.equal(surplus.decision, "cross_family_light");
  assert.equal(surplus.auditorPoolStressed, false);
  assert.equal(verify({ codexPool: pacedPool(88, 50) }).auditorPoolStressed, true);
  // Nearly spent: an audit could hit the wall even if the reset is close
  assert.equal(verify({ codexPool: pacedPool(93, 97) }).auditorPoolStressed, true);

  // Hard-walled pools never audit, even when critical or explicitly requested
  for (const overrides of [{ risk: "critical" }, { role: "auditor" }, { verificationMode: "always" }]) {
    const walled = verify({ codexPool: { fiveHourUsed: 95 }, ...overrides });
    assert.equal(walled.decision, "self_check");
    assert.equal(walled.downgradedByStress, true);
  }
});

test("saver profiles skip optional light audits but keep high-stakes ones", () => {
  for (const budgetProfile of ["pro_saver", "api_budget"]) {
    const optional = verify({ budgetProfile });
    assert.equal(optional.decision, "self_check");
    assert.equal(optional.downgradedByStress, true);
    assert.equal(verify({ budgetProfile, risk: "critical" }).decision, "cross_family_full");
    assert.equal(verify({ budgetProfile, risk: "high", implementer: HIGH_CONF }).decision, "cross_family_light");
  }
});

test("effortCap bounds effort but forcedEfforts pins win", () => {
  const args = {
    useCase: "debugging_audit",
    liveState: verifyLiveState(),
    benchmarks: readBenchmarks({ configOverride: {} }),
    telemetry: { stats: {} },
    budgetProfile: "max_quality",
  };
  for (const c of rankModelsForUseCase({ ...args, effortCap: "low" }).ranked) assert.equal(c.effort, "low");
  const pinned = rankModelsForUseCase({ ...args, effortCap: "low", config: { forcedEfforts: { "gpt-6.3-astra": "xhigh" } } });
  assert.equal(pinned.ranked.find((c) => c.model === "gpt-6.3-astra").effort, "xhigh");
});

test("buildRoutingPlan attaches a verdict for the model that will do the work", () => {
  const base = { liveStateOverride: verifyLiveState(), configOverride: {}, telemetryOverride: { stats: {} } };
  const plan = buildRoutingPlan({ ...base, task: "Rotate JWT credentials" });
  assert.equal(plan.verification.decision, "cross_family_full");
  assert.notEqual(plan.verification.recommendedAuditor.lab, plan.implementer[0].lab);
  assert.ok(plan.auditorLight.every((c) => atMost(c.effort, "medium")));
  assert.ok(plan.auditor.every((c) => atMost(c.effort, "high")));

  // excludeLab names the audited lab for auditors, and the disallowed lab for implementers
  for (const lab of ["anthropic", "openai"]) {
    const audit = buildRoutingPlan({ ...base, task: "Check the change", role: "auditor", excludeLab: lab });
    assert.notEqual(audit.verification.recommendedAuditor.lab, lab);
    const impl = buildRoutingPlan({ ...base, task: "Rotate JWT credentials", excludeLab: lab });
    assert.equal(impl.verification.recommendedAuditor.lab, lab);
  }
});

const BUNDLED = readBenchmarks({ configOverride: {} });
const areaScore = (slug, area, effort) => resolveAreaScore(BUNDLED.models[slug], area, effort, BUNDLED);

test("effort evidence is per model: Opus 5.6 keeps its quality at low, GPT-6.3 Astra does not", () => {
  const drop = (slug) => areaScore(slug, "general", "max").score - areaScore(slug, "general", "low").score;
  assert.ok(drop("claude-opus-5-6") < 6, `opus ${drop("claude-opus-5-6")}`);
  assert.ok(drop("gpt-6.3-astra") > 15, `astra ${drop("gpt-6.3-astra")}`);
});

test("burn uses published cost, then a token-scaled estimate, then the price index", () => {
  assert.deepEqual(resolveEffortBurn("claude-opus-5-6", "low", BUNDLED), { turnBurn: 1.78, burnSource: "measured" });

  const astra = resolveEffortBurn("gpt-6.3-astra", "medium", BUNDLED);
  assert.equal(astra.burnSource, "estimated");
  const reportedBurn = 1.2 / 0.8;
  assert.ok(Math.abs(astra.turnBurn / reportedBurn - 1) < 0.2, `astra medium ${astra.turnBurn}`);

  const unpublished = resolveEffortBurn("some-new-model", "medium", BUNDLED, 1);
  assert.deepEqual([unpublished.turnBurn, unpublished.burnSource], [1, "price-only"]);
});

test("more effort never costs less or scores lower, in any area, for any bundled model", () => {
  for (const [slug, profile] of Object.entries(BUNDLED.models)) {
    if (!profile.efforts) continue;
    const efforts = Object.keys(profile.efforts);
    for (let i = 1; i < efforts.length; i += 1) {
      const [lower, higher] = [efforts[i - 1], efforts[i]];
      assert.ok(
        resolveEffortBurn(slug, higher, BUNDLED).turnBurn > resolveEffortBurn(slug, lower, BUNDLED).turnBurn,
        `${slug} burn at ${higher}`,
      );
      for (const area of USE_CASES) {
        assert.ok(
          areaScore(slug, area, higher).score >= areaScore(slug, area, lower).score,
          `${slug} ${area} at ${higher}`,
        );
      }
    }
  }
});

test("bundled evidence is complete: known areas, measured index, enough pairs, a floor per area", () => {
  const maps = calibrateBenchmarks(BUNDLED);
  for (const [id, source] of Object.entries(BUNDLED.evidenceSources)) {
    assert.ok(maps[id], `${id} has too few pairs to calibrate`);
    assert.match(source.url, /^https:/);
    for (const area of source.areas) assert.ok(USE_CASES.includes(area), `${id}: ${area}`);
  }
  for (const [slug, model] of Object.entries(BUNDLED.models)) {
    assert.equal(model.scores, undefined, `${slug} must not carry hand-entered scores`);
    for (const [id, values] of Object.entries(model.evidence ?? {})) {
      assert.ok(BUNDLED.evidenceSources[id], `${slug}: unknown benchmark ${id}`);
      for (const effort of Object.keys(values)) assert.ok(model.efforts[effort], `${slug} ${id}@${effort}`);
    }
  }
  for (const area of USE_CASES) assert.equal(typeof BUNDLED.roleFloors[area], "number", area);
});

test("area scores follow area benchmarks, not the general index", () => {
  const at = (slug, area) => areaScore(slug, area, "max").score;
  assert.ok(at("claude-opus-5-6", "general") > at("gpt-6.3-astra", "general"));
  for (const area of ["graphics_3d", "legal", "office_documents"]) {
    assert.ok(at("gpt-6.3-astra", area) > at("claude-opus-5-6", area), area);
  }
  for (const area of ["health", "workflows_orchestration", "research_facts"]) {
    assert.ok(at("claude-opus-5-6", area) > at("gpt-6.3-astra", area), area);
  }
});

test("area score calibrates by mean and spread, blends the index, and labels its basis", () => {
  const indexes = [40, 44, 48, 52, 56, 60, 64, 68];
  const benchmarks = {
    evidenceSources: {
      elo: { label: "Elo", areas: ["writing"] },
      sparse: { label: "Sparse", areas: ["writing", "vision"] },
    },
    models: Object.fromEntries(indexes.map((aaIndex, i) => [
      `m${i}`,
      { efforts: { low: { aaIndex: aaIndex - 10 }, max: { aaIndex } }, evidence: { elo: { max: 1000 + aaIndex * 10 } } },
    ])),
  };
  benchmarks.models.m0.evidence.sparse = { max: 1 };
  const score = (model, area, effort) => resolveAreaScore(model, area, effort, benchmarks);

  // A benchmark that agrees with the index changes nothing, and a shifted effort is an estimate.
  assert.deepEqual(score(benchmarks.models.m5, "writing", "max"), { score: 86.6, basis: "measured" });
  assert.deepEqual(score(benchmarks.models.m5, "writing", "low"), { score: 77.9, basis: "estimated" });
  // 10 index points above its own index on the benchmark counts half: the index is the other vote.
  const specialist = { efforts: { max: { aaIndex: 50 } }, evidence: { elo: { max: 1600 } } };
  assert.equal(score(specialist, "writing", "max").score, 82.3);
  // One reading cannot be calibrated, so the area falls back to the index.
  assert.equal(calibrateBenchmarks(benchmarks).sparse, undefined);
  assert.equal(score({ efforts: { max: { aaIndex: 50 } } }, "writing", "max").basis, "general");
  // Older files with hand-entered scores keep working, including for areas they never listed.
  assert.deepEqual(score({ scores: { backend_coding: 90, frontend_ui: 80 } }, "backend_coding", "max"), { score: 90, basis: "manual" });
  assert.equal(score({ scores: { backend_coding: 90, frontend_ui: 80 } }, "writing", "max").score, 85);
});

test("classifyTaskType covers non-programming work in EN and ES and defaults to general", () => {
  const cases = {
    writing: ["Escribe un artículo sobre seguridad informática", "Write a cover letter for a design job"],
    multilingual: ["Traduce este texto al inglés", "Translate the onboarding emails into French"],
    office_documents: ["Haz un informe en Word con los resultados del trimestre", "Create a PowerPoint about climate change"],
    research_facts: ["Investiga con fuentes quién inventó la radio", "Research the history of printing with citations"],
    graphics_3d: ["Crear una escena 3D en Three.js con shaders", "Build a Godot video game"],
    vision: ["Lee el texto de esta foto escaneada", "Describe what is in this image"],
    legal: ["Revisa las cláusulas de este contrato de arriendo", "Draft an NDA"],
    health: ["Arma una rutina de gimnasio", "Explain the symptoms of this disease"],
    finance: ["Calcula impuestos y flujo de caja del negocio", "Value this stock portfolio"],
    science_math: ["Resuelve esta integral de cálculo", "Prove this algebra theorem"],
    general: ["Dame ideas para el cumpleaños de mi mamá", "What should I name my cat?"],
    // The deliverable decides, not the subject it is about.
    frontend_ui: ["Crear landing web para una clínica médica"],
    backend_coding: ["Implementa la función de pagos", "Refactor the module and add tests"],
  };
  for (const [area, tasks] of Object.entries(cases)) {
    for (const task of tasks) assert.equal(classifyTaskType(task), area, task);
  }
});

test("quick work stops paying for quality past its cap; non-code work is audited in its own area", () => {
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  const pool = { available: true, hasUsageLimits: true, fiveHourUsed: 5, weeklyUsed: 30, hoursToWeeklyReset: 90, paceDelta: 0 };
  const base = {
    configOverride: {},
    telemetryOverride: { stats: {} },
    liveStateOverride: {
      checkedAt: new Date().toISOString(),
      pools: { codex: pool, claudeAgent: pool },
      catalog: [
        { driver: "codex", instanceId: "codex", model: "gpt-6.2-sol", pool: "codex", effortOptionId: "reasoningEffort", allowedEfforts: efforts },
        { driver: "claudeAgent", instanceId: "claudeAgent", model: "claude-opus-5-6", pool: "claudeAgent", effortOptionId: "effort", allowedEfforts: efforts },
      ],
    },
  };
  const code = buildRoutingPlan({ ...base, task: "Implement the payments API" });
  assert.equal(code.implementer[0].model, "claude-opus-5-6");
  assert.equal(code.quick[0].model, "gpt-6.2-sol");
  assert.equal(code.auditorUseCase, "debugging_audit");

  const contract = buildRoutingPlan({ ...base, task: "Draft an NDA" });
  assert.equal(contract.implementer[0].model, "gpt-6.2-sol");
  assert.deepEqual([contract.plannerUseCase, contract.auditorUseCase], ["legal", "legal"]);
});

test("Opus 5.6 keeps high for hard work until the 5h emergency, and orchestrators pay their planner's cost", () => {
  const pick = (model, pool, fiveHourUsed, allowedEfforts) => rankModelsForUseCase({
    useCase: "backend_coding",
    liveState: {
      pools: { [pool]: { available: true, hasUsageLimits: true, fiveHourUsed, weeklyUsed: 40, hoursToWeeklyReset: 90, paceDelta: 0 } },
      catalog: [{ driver: pool, instanceId: pool, model, pool, effortOptionId: allowedEfforts ? "effort" : null, allowedEfforts: allowedEfforts ?? [] }],
    },
    benchmarks: readBenchmarks({ configOverride: {} }),
    telemetry: { stats: {} },
    complexity: "hard",
  }).ranked[0];
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  assert.equal(pick("claude-opus-5-6", "claudeAgent", 10, efforts).effort, "high");
  assert.equal(pick("claude-opus-5-6", "claudeAgent", 60, efforts).effort, "high");
  assert.equal(pick("claude-opus-5-6", "claudeAgent", 76, efforts).effort, "low");
  assert.ok(pick("gemini-pro-orchestrator-neon", "antigravity:gemini", 10).turnBurn > 3);
});

test("upsertBenchmarkModels merges new evidence and keeps what an update omits", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-sr-upsert-"));
  const benchmarksPath = path.join(dir, "bench.json");
  const efforts = { low: { aaIndex: 40, costUsd: 1 } };
  const evidence = { elo: { low: 1000 }, pct: { low: 50 } };
  fs.writeFileSync(benchmarksPath, JSON.stringify({ models: { x: { efforts, evidence } } }));
  upsertBenchmarkModels([{ slug: "x", label: "X", evidence: { elo: { max: 1200 } } }], "active", { benchmarksPath, configOverride: {} });
  const saved = JSON.parse(fs.readFileSync(benchmarksPath, "utf8")).models.x;
  assert.deepEqual(saved.efforts, efforts);
  assert.deepEqual(saved.evidence, { elo: { low: 1000, max: 1200 }, pct: { low: 50 } });
  fs.rmSync(dir, { recursive: true, force: true });
});
