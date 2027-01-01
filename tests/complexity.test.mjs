import test from "node:test";
import assert from "node:assert/strict";
import {
  buildRoutingPlan,
  classifyTaskScope,
  classifyTaskType,
  rankModelsForUseCase,
  readBenchmarks,
  routeWarnings,
  USE_CASES,
} from "../src/router-engine.mjs";

const BUNDLED = readBenchmarks({ configOverride: {} });
const LEVELS = ["easy", "normal", "hard"];
const MODELS = {
  claudeAgent: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"],
  codex: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra"],
  "antigravity:gemini": ["gemini-4-neon", "gemini-helium"],
};

const poolAt = (weeklyUsed = 40, elapsedWeeklyPct = 40, fiveHourUsed = 5, extra = {}) => ({
  available: true, hasUsageLimits: true, weeklyUsed, elapsedWeeklyPct, fiveHourUsed,
  hoursToWeeklyReset: elapsedWeeklyPct === null ? null : (100 - elapsedWeeklyPct) * 1.68,
  hoursToFiveHourReset: 3, weeklyResetsAt: "2027-01-08T00:00:00.000Z", fiveHourResetsAt: "2027-01-01T05:00:00.000Z",
  ...extra,
});

function live(pools, models = MODELS) {
  return {
    checkedAt: "2027-01-01T00:00:00.000Z",
    pools,
    catalog: Object.keys(pools).flatMap((pool) =>
      models[pool].map((model) => ({
        driver: pool, instanceId: pool, model, pool, effortOptionId: "effort", allowedEfforts: ["low", "medium", "high", "xhigh", "max"],
      })),
    ),
  };
}

const rank = (pools, options = {}, models) =>
  rankModelsForUseCase({ useCase: "backend_coding", liveState: live(pools, models), benchmarks: BUNDLED, telemetry: { stats: {} }, ...options }).ranked;

const plan = (task, options = {}) =>
  buildRoutingPlan({
    task,
    liveStateOverride: live({ claudeAgent: poolAt(), codex: poolAt() }),
    configOverride: {},
    benchmarksOverride: BUNDLED,
    telemetryOverride: { stats: {} },
    ...options,
  });

test("harder work never gets a weaker model, with three subscriptions or only Claude", () => {
  for (const names of [Object.keys(MODELS), ["claudeAgent"]]) {
    for (const fiveHour of [5, 50, 70]) {
      for (const [weekly, elapsed] of [[40, 40], [10, 60], [60, 20]]) {
        const pools = Object.fromEntries(names.map((name) => [name, poolAt(weekly, elapsed, fiveHour)]));
        for (const useCase of USE_CASES) {
          const [easy, normal, hard] = LEVELS.map((complexity) => rank(pools, { useCase, complexity })[0]);
          const label = `${names.length} pools, 5h=${fiveHour}, week=${weekly}/${elapsed}, ${useCase}`;
          assert.ok(hard.effectiveBenchmarkScore >= normal.effectiveBenchmarkScore, `hard < normal: ${label}`);
          assert.ok(normal.effectiveBenchmarkScore >= easy.effectiveBenchmarkScore, `normal < easy: ${label}`);
          assert.ok(easy.turnBurn <= hard.turnBurn, `easy costs more than hard: ${label}`);
          if (useCase !== "fast_iteration") assert.notEqual(`${hard.model}@${hard.effort}`, "claude-opus-5-6@low", label);
        }
      }
    }
  }
});

test("a value change and a distributed system no longer get the same model", () => {
  const change = plan("Change the timeout of the API from 30 to 60 seconds");
  const design = plan("Design a distributed payments system");
  assert.deepEqual([change.complexity, change.complexitySource], ["easy", "inferred"]);
  assert.deepEqual([design.complexity, design.detectedTaskType], ["hard", "architecture_reasoning"]);
  assert.ok(change.implementer[0].turnBurn < 1);
  assert.equal(design.implementer[0].model, "claude-opus-5-6");
  assert.equal(change.verification.decision, "skip");
});

test("easy work stays cheap even when quota would be lost", () => {
  const surplus = { claudeAgent: poolAt(5, 90), codex: poolAt(5, 90) };
  assert.ok(rank(surplus, { complexity: "easy" })[0].turnBurn < 1);
  assert.deepEqual(
    rank(surplus, { complexity: "easy" })[0].effort,
    rank({ claudeAgent: poolAt(50, 50), codex: poolAt(50, 50) }, { complexity: "easy" })[0].effort,
  );
});

test("normal work buys quality only from a pool that would leave quota unused", () => {
  const pick = (weekly, elapsed) =>
    rank({ claudeAgent: poolAt(weekly, elapsed), codex: poolAt(weekly, elapsed) }, { complexity: "normal" })[0];
  const surplus = pick(10, 60);
  const onTrack = pick(50, 50);
  const behind = pick(60, 20);
  assert.ok(surplus.effectiveBenchmarkScore > onTrack.effectiveBenchmarkScore);
  assert.ok(surplus.turnBurn > onTrack.turnBurn);
  assert.ok(behind.turnBurn <= onTrack.turnBurn);
});

test("quick work keeps its own floor instead of dropping below it", () => {
  const quick = rank({ codex: poolAt(50, 50) }, { useCase: "fast_iteration", complexity: "easy" })[0];
  assert.ok(quick.effectiveBenchmarkScore >= 70, String(quick.effectiveBenchmarkScore));
});

test("a long brief is not hard by itself", () => {
  const filler = "The customer listing shows the name and the city of each person. ".repeat(12);
  assert.equal(plan(`Build the customer listing. ${filler}`).complexity, "normal");
  assert.equal(plan(`Rewrite the whole platform. ${filler}`).complexity, "hard");
});

test("the score cap changes ranking credit, never the reported score", () => {
  const opus = (complexity) => rank({ claudeAgent: poolAt() }, { complexity }).find((c) => c.model === "claude-opus-5-6");
  assert.equal(opus("easy").creditedScore, 70);
  assert.equal(opus("normal").creditedScore, 81);
  assert.equal(opus("hard").creditedScore, undefined);
  for (const level of LEVELS) assert.ok(opus(level).effectiveBenchmarkScore > 85, level);
});

test("complexity is inferred from scope and risk, and an explicit value wins", () => {
  for (const [task, options, expected] of [
    ["Build the customer listing", {}, "normal"],
    ["Build the customer listing", { scope: "small" }, "easy"],
    ["Build the customer listing", { scope: "large" }, "hard"],
    ["Build the customer listing", { risk: "critical" }, "hard"],
    ["Build the customer listing", { scope: "small", risk: "high" }, "normal"],
    ["Build the customer listing", { role: "quick" }, "easy"],
    ["Build the customer listing", { mode: "quick" }, "easy"],
    // A plan or an audit of a small change is not an easy job
    ["Build the customer listing", { scope: "small", role: "planner" }, "normal"],
    ["Build the customer listing", { scope: "small", role: "auditor" }, "normal"],
    ["Build the customer listing", { scope: "large", role: "auditor" }, "hard"],
  ]) {
    const result = plan(task, options);
    assert.deepEqual([result.complexity, result.complexitySource], [expected, "inferred"], JSON.stringify(options));
  }
  for (const role of ["implementer", "planner", "auditor", "quick"]) {
    for (const complexity of LEVELS) {
      const result = plan("Rewrite the whole platform", { role, complexity });
      assert.deepEqual([result.complexity, result.complexitySource], [complexity, "given"], role);
    }
  }
  assert.equal(plan("Fix typo", { complexity: "bogus" }).complexitySource, "inferred");
});

test("plain value changes are small in EN and ES; sentences that only look like one are not", () => {
  for (const task of [
    "Change the timeout of the API from 30 to 60 seconds",
    "Update max retries from 3 to 5",
    "Change the cache time from 30 seconds to 5 minutes",
    "Set the page size to 50",
    "Set debug to false",
    "Cambia el timeout de la API de 30 a 60 segundos",
    "Sube el límite de 10MB a 25MB",
    "Pon el tamaño de página a 50",
  ]) assert.equal(classifyTaskScope(task), "small", task);
  for (const task of [
    "Change the login from cookies to OAuth",
    "Set up the cluster to 5 nodes",
    "Build the listing page",
    "Cambia la base de datos de MySQL a Postgres",
  ]) assert.equal(classifyTaskScope(task), "medium", task);
});

test("designing a system is architecture, designing a screen is frontend, in EN and ES", () => {
  const cases = {
    architecture_reasoning: [
      "Design a distributed payments system", "Design the REST API for invoices", "Design a database for bookings",
      "Design a notification service", "Diseña un sistema distribuido de pagos", "Diseñar la API de facturas",
      "Diseño de la base de datos",
    ],
    frontend_ui: [
      "Design a landing page", "Design the dashboard for the payments system", "Create a design system with Tailwind",
      "Design service cards for the home page", "Diseña la página de servicios",
      "Design a modal",
    ],
    writing: ["Write an article about how to design a payments system"],
    general: ["Diseña la interfaz del sistema"],
    workflows_orchestration: ["Design multi-agent CRM webhook orchestration pipeline"],
  };
  for (const [area, tasks] of Object.entries(cases)) {
    for (const task of tasks) assert.equal(classifyTaskType(task), area, task);
  }
});

test("the last quota of a pool is kept for hard work until its reset is near", () => {
  const top = (codex, options = {}) => rank({ claudeAgent: poolAt(40, 40), codex }, { complexity: "normal", ...options })[0];
  const nearlySpent = poolAt(90, 80);
  const reserved = rank({ codex: nearlySpent }, { complexity: "normal" })[0];
  assert.match(reserved.reason, /reserve=-30 \(10% weekly left, kept for hard work\)/);
  assert.equal(top(nearlySpent).pool, "claudeAgent");
  assert.equal(rank({ codex: nearlySpent }, { complexity: "hard" })[0].reserve, null);

  const inReserve = (pool, config = {}) => rank({ codex: pool }, { complexity: "easy", config })[0].reserve !== null;
  assert.equal(inReserve(poolAt(84, 80)), false);
  assert.equal(inReserve(poolAt(90, 50)), true);
  // Ten percent left: inside 15% with 24h to go, outside 7.5% with 12h to go
  assert.equal(inReserve(poolAt(90, 90, 5, { hoursToWeeklyReset: 24 })), true);
  assert.equal(inReserve(poolAt(90, 90, 5, { hoursToWeeklyReset: 12 })), false);
  assert.equal(inReserve(poolAt(90, null)), true);
  // The 5h window works the same over its last hour
  assert.equal(inReserve(poolAt(40, 40, 90)), true);
  assert.equal(inReserve(poolAt(40, 40, 90, { hoursToFiveHourReset: 0.5 })), false);
  assert.equal(inReserve(poolAt(40, 40, 90, { hoursToFiveHourReset: null })), true);

  assert.equal(inReserve(poolAt(90, 50), { hardWorkReservePct: 0 }), false);
  assert.equal(inReserve(poolAt(75, 50), { hardWorkReservePct: 30 }), true);
});

test("when only reserved quota is left, the answer says to defer and still names a model", () => {
  const warn = (pool, complexity) => routeWarnings(rank({ codex: pool }, { complexity })[0]);
  const weekly = warn(poolAt(90, 50), "normal").reserve;
  assert.deepEqual([weekly.active, weekly.advice, weekly.until], [true, "defer", "2027-01-08T00:00:00.000Z"]);
  assert.match(weekly.message, /kept for hard work/);
  assert.equal(warn(poolAt(40, 40, 90), "easy").reserve.until, "2027-01-01T05:00:00.000Z");
  // Both windows low: the pool is free only after the later reset
  assert.equal(warn(poolAt(90, 50, 90), "easy").reserve.until, "2027-01-08T00:00:00.000Z");
  assert.equal(warn(poolAt(90, null, 5, { weeklyResetsAt: null }), "easy").reserve.until, null);
  assert.deepEqual(warn(poolAt(90, 50), "hard"), { reserve: { active: false } });
  assert.deepEqual(warn(poolAt(), "normal"), { reserve: { active: false } });
});

test("an exhausted pool never goes first, even when it is the only one above the floor", () => {
  const models = { claudeAgent: ["claude-opus-5-6"], codex: ["gpt-6-luna"] };
  for (const exhausted of [poolAt(40, 40, 96), poolAt(99, 50), { ...poolAt(), available: false }]) {
    for (const complexity of LEVELS) {
      const ranked = rank({ claudeAgent: exhausted, codex: poolAt() }, { complexity }, models);
      assert.deepEqual(ranked.map((c) => c.pool), ["codex", "claudeAgent"], complexity);
    }
  }
  // A pool set aside for quick work is still better than an exhausted one
  const restricted = { poolRules: { codex: { allowedRoles: ["quick"] } } };
  const ranked = rank({ claudeAgent: poolAt(99, 50), codex: poolAt() }, { role: "implementer", config: restricted }, models);
  assert.equal(ranked[0].pool, "codex");
});

test("after bad work, the next answer is stronger and never the same pair", () => {
  const score = (model, effort) =>
    rank({ claudeAgent: poolAt(), codex: poolAt() }, { config: { forcedEfforts: { [model]: effort } } }).find((c) => c.model === model).effectiveBenchmarkScore;
  for (const [model, effort] of [["gpt-6.2-sol", "medium"], ["gpt-6.1-terra", "high"], ["gpt-6.2-sol", "xhigh"], ["claude-sonnet-5-6", "low"]]) {
    for (const complexity of [null, ...LEVELS]) {
      const retry = plan("Build the customer listing API", { complexity, failedAttempt: { model, effort } });
      const label = `${model}@${effort} ${complexity}`;
      assert.ok(retry.implementer[0].effectiveBenchmarkScore > score(model, effort), label);
      assert.equal(routeWarnings(retry.implementer[0]).noUpgrade, undefined, label);
    }
  }
  const small = { scope: "small", failedAttempt: { model: "gpt-6.2-sol", effort: "medium" } };
  assert.equal(plan("Build the customer listing", small).complexity, "normal");
  assert.equal(plan("Build the customer listing", { ...small, complexity: "easy" }).complexity, "easy");
  assert.equal(plan("Build the customer listing", { ...small, role: "quick" }).complexity, "normal");
  // Quick work stops counting quality at 78, but a failed 78 still has something above it
  const quick = plan("Rename it", { role: "quick", failedAttempt: { model: "gpt-6.2-sol", effort: "high" } }).quick[0];
  assert.equal(routeWarnings(quick).noUpgrade, undefined);
  assert.ok(quick.effectiveBenchmarkScore > 78);
  // Only the role that failed is escalated
  assert.ok(plan("Build the listing", small).auditor.every((c) => c.beatsFailure));
});

test("when nothing beats the failed attempt, it offers another model and says so", () => {
  const failedAttempt = { model: "claude-opus-5-6", effort: "max" };
  const both = plan("Build the customer listing API", { failedAttempt }).implementer[0];
  assert.notEqual(both.model, "claude-opus-5-6");
  assert.equal(routeWarnings(both).noUpgrade, true);

  const only = (effort, options = {}) =>
    rank({ claudeAgent: poolAt() }, { complexity: "hard", failedAttempt: { model: "claude-opus-5-6", effort }, ...options }, { claudeAgent: ["claude-opus-5-6"] })[0];
  assert.notEqual(only("high").effort, "high");
  assert.equal(routeWarnings(only("high")).noUpgrade, true);
  // The pair comes back only when it is the single thing available
  assert.equal(only("high", { config: { forcedEfforts: { "claude-opus-5-6": "high" } } }).effort, "high");
});
