import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { handleRpcMessage } from "../src/mcp-server.mjs";
import { logUsage } from "../src/usage-log.mjs";

const CLI_BIN = fileURLToPath(new URL("../bin/t3-route.mjs", import.meta.url));
const MCP_BIN = fileURLToPath(new URL("../bin/t3-smart-router-mcp.mjs", import.meta.url));
const HARD_TASK = { task: "Build the customer listing API", complexity: "hard" };

function withHome(run) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "t3-sr-shared-"));
  const file = (name) => path.join(home, name);
  fs.mkdirSync(file("caches"));
  const setQuota = (instanceId, model, weeklyUsed) =>
    fs.writeFileSync(
      path.join(home, "caches", `${instanceId}.json`),
      JSON.stringify({
        driver: instanceId, instanceId, installed: true, status: "ready",
        models: [{ slug: model, capabilities: { optionDescriptors: [{ id: "effort", type: "select", options: [{ id: "low" }, { id: "medium" }, { id: "high" }] }] } }],
        usageLimits: { windows: [
          { id: "five_hour", kind: "session", usedPercent: 5 },
          { id: "seven_day", kind: "weekly", usedPercent: weeklyUsed, resetsAt: "2099-01-01T00:00:00.000Z" },
        ] },
      }),
    );
  setQuota("claudeAgent", "claude-opus-5-6", 10);
  setQuota("codex", "gpt-6.3-astra", 10);
  const call = (name, args = {}) => {
    const res = handleRpcMessage({ id: 1, method: "tools/call", params: { name, arguments: args } }, { t3Home: home });
    assert.notEqual(res.result.isError, true, res.result.content[0].text);
    return JSON.parse(res.result.content[0].text);
  };
  const readJson = (name) => JSON.parse(fs.readFileSync(file(name), "utf8"));
  const cleanup = () => fs.rmSync(home, { recursive: true, force: true });
  return Promise.resolve(run({ home, file, call, readJson, setQuota })).finally(cleanup);
}

/** Starts one MCP process per thread, waits until all are up, then sends every request at once. */
async function inParallelThreads(home, requestsPerThread) {
  const threads = requestsPerThread.map((requests) => {
    const child = spawn(process.execPath, [MCP_BIN], { env: { ...process.env, T3CODE_HOME: home } });
    let out = "";
    const ready = new Promise((resolve) => child.stdout.on("data", (chunk) => { out += chunk; resolve(); }));
    const done = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", () => resolve(out.trim().split("\n").map((l) => JSON.parse(l)).filter((m) => m.id !== 0)));
    });
    child.stdin.write(`${JSON.stringify({ id: 0, method: "ping" })}\n`);
    return { child, requests, ready, done };
  });
  await Promise.all(threads.map((t) => t.ready));
  for (const { child, requests } of threads) {
    child.stdin.end(requests.map(([name, args]) => `${JSON.stringify({ id: 1, method: "tools/call", params: { name, arguments: args } })}\n`).join(""));
  }
  const replies = (await Promise.all(threads.map((t) => t.done))).flat();
  return replies.map((m) => {
    assert.notEqual(m.result.isError, true, m.result.content[0].text);
    return JSON.parse(m.result.content[0].text);
  });
}

function deadPid() {
  return spawnSync(process.execPath, ["-e", ""]).pid;
}

test("threads routing at the same moment spread over pools and keep every lease", () =>
  withHome(async ({ home, file, readJson }) => {
    // A crashed thread left its lock behind, so every thread also races to recover it.
    fs.writeFileSync(file("smart-router-leases.json.lock"), JSON.stringify({ token: "x", pid: deadPid(), host: os.hostname() }));
    const routes = await inParallelThreads(home, Array.from({ length: 8 }, () => [["route_recommend", HARD_TASK]]));
    const perPool = Object.groupBy(routes, (r) => r.recommended.pool);
    assert.deepEqual(Object.keys(perPool).sort(), ["claudeAgent", "codex"]);
    for (const [pool, list] of Object.entries(perPool)) assert.ok(list.length >= 2, `${pool}: ${list.length}`);

    const saved = readJson("smart-router-leases.json").leases.map((l) => l.id).sort();
    assert.deepEqual(saved, routes.map((r) => r.leaseId).sort());
    assert.deepEqual(fs.readdirSync(home).filter((name) => /\.(lock|recover)$|\.tmp\./.test(name)), []);
  }));

test("threads recording at the same moment lose no telemetry", () =>
  withHome(async ({ home, readJson }) => {
    const outcome = ["route_record_outcome", { instanceId: "codex", model: "gpt-6.3-astra", useCase: "backend_coding", success: true, complexity: "hard" }];
    await inParallelThreads(home, Array.from({ length: 6 }, () => Array(8).fill(outcome)));
    const telemetry = readJson("smart-router-telemetry.json");
    assert.equal(telemetry.stats["codex/gpt-6.3-astra"].backend_coding.runs, 48);
    assert.equal(telemetry.recent.length, 48);
    assert.equal(telemetry.recent[0].complexity, "hard");
  }));

test("a lease is freed by its id, or by model when the id is missing", () =>
  withHome(({ call }) => {
    const outcome = { model: "claude-opus-5-6", instanceId: "claudeAgent", useCase: "backend_coding", success: true };
    const inFlight = () => call("quota_status").pools.claudeAgent.inFlightCount;
    const onlyClaude = { ...HARD_TASK, excludeLab: "openai" };
    const first = call("route_recommend", onlyClaude);
    call("route_recommend", onlyClaude);
    assert.equal(inFlight(), 2);

    call("route_record_outcome", { ...outcome, leaseId: first.leaseId });
    assert.equal(inFlight(), 1);
    // Already freed: it must not take the other thread's lease with it
    call("route_record_outcome", { ...outcome, leaseId: first.leaseId });
    assert.equal(inFlight(), 1);
    call("route_record_outcome", outcome);
    assert.equal(inFlight(), 0);
  }));

test("an old lock is recovered, and a live one only delays routing for a moment", () =>
  withHome(({ call, file }) => {
    const lock = file("smart-router-leases.json.lock");
    const heldByMe = JSON.stringify({ token: "x", pid: process.pid, host: os.hostname() });

    fs.writeFileSync(lock, heldByMe);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    assert.equal(typeof call("route_recommend", HARD_TASK).leaseId, "string");
    assert.equal(fs.existsSync(lock), false);

    fs.writeFileSync(lock, heldByMe);
    const startedAt = Date.now();
    const cpuBefore = process.cpuUsage();
    const route = call("route_recommend", HARD_TASK);
    const waitedMs = Date.now() - startedAt;
    const cpuMs = process.cpuUsage(cpuBefore).user / 1000;
    assert.equal(route.leaseId, null);
    assert.ok(route.delegateTarget.model);
    assert.ok(waitedMs < 4000, `waited ${waitedMs}ms`);
    assert.ok(cpuMs < waitedMs / 2, `used ${cpuMs}ms of CPU in ${waitedMs}ms`);
    assert.equal(fs.readFileSync(lock, "utf8"), heldByMe);
  }));

test("routing survives damaged shared files", () =>
  withHome(({ call, file }) => {
    fs.writeFileSync(file("smart-router-leases.json"), "{not json");
    fs.mkdirSync(file("smart-router-usage.jsonl"));
    assert.equal(typeof call("route_recommend", HARD_TASK).leaseId, "string");
    assert.equal(call("quota_status").pools.codex.weeklyUsed, 10);
  }));

test("quota readings are logged only when they change, without the task", () =>
  withHome(({ call, file, setQuota }) => {
    const lines = () => fs.readFileSync(file("smart-router-usage.jsonl"), "utf8").trim().split("\n");
    call("route_recommend", HARD_TASK);
    call("quota_status");
    call("quota_status");
    assert.equal(lines().length, 1);
    setQuota("codex", "gpt-6.3-astra", 11);
    call("quota_status");
    assert.equal(lines().length, 2);
    assert.deepEqual(JSON.parse(lines()[1]).pools.codex, {
      weeklyUsed: 11, weeklyResetsAt: "2099-01-01T00:00:00.000Z", fiveHourUsed: 5, fiveHourResetsAt: null,
    });
    assert.ok(!lines().join("").includes("customer"));
  }));

test("the usage log drops old lines and stays bounded", () =>
  withHome(({ file }) => {
    const log = file("usage.jsonl");
    const day = 24 * 3600_000;
    const now = Date.parse("2027-06-01T00:00:00Z");
    const pool = (weeklyUsed) => ({ codex: { weeklyUsed, weeklyResetsAt: null, fiveHourUsed: 0, fiveHourResetsAt: null } });
    const line = (ageDays, weeklyUsed, padding = "") => `${JSON.stringify({ at: new Date(now - ageDays * day).toISOString(), pools: pool(weeklyUsed), padding })}\n`;

    fs.writeFileSync(log, line(90, 1) + line(61.5, 2) + line(30, 3));
    assert.equal(logUsage(log, pool(4), now), true);
    assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l).pools.codex.weeklyUsed), [3, 4]);

    // An unused 5h window reports a reset that moves at every read
    assert.equal(logUsage(log, { codex: { ...pool(4).codex, fiveHourResetsAt: "2027-06-01T05:00:00Z" } }, now), false);

    fs.writeFileSync(log, line(1, 5, "x".repeat(1000)).repeat(5000));
    logUsage(log, pool(6), now);
    assert.ok(fs.statSync(log).size < 3 * 1024 * 1024);
    assert.equal(logUsage(log, pool(6), now), false);
  }));

test("MCP and CLI agree on complexity, reserve, and retries, with and without excludeLab", () =>
  withHome(({ home, call, file, setQuota }) => {
    const cli = (...flags) =>
      JSON.parse(spawnSync(process.execPath, [CLI_BIN, "recommend", HARD_TASK.task, "--t3-home", home, "--json", ...flags], { encoding: "utf8" }).stdout);
    const retry = { model: "gpt-6.3-astra", effort: "low" };
    for (const [args, flags] of [[{}, []], [{ excludeLab: "anthropic" }, ["--exclude-lab", "anthropic"]]]) {
      fs.rmSync(file("smart-router-leases.json"), { force: true });
      const viaMcp = call("route_recommend", { task: HARD_TASK.task, scope: "small", failedAttempt: retry, ...args });
      const viaCli = cli("--scope", "small", "--failed", "gpt-6.3-astra@low", ...flags);
      for (const route of [viaMcp, viaCli]) {
        assert.deepEqual([route.complexity, route.complexitySource, route.noUpgrade], ["normal", "inferred", undefined]);
        assert.deepEqual(route.reserve, { active: false });
      }
      assert.deepEqual(viaMcp.delegateTarget, viaCli.recommended.delegateTarget);
      assert.notDeepEqual([viaMcp.recommended.model, viaMcp.recommended.effort], [retry.model, retry.effort]);
    }
    assert.equal(cli("--complexity", "easy").complexitySource, "given");

    setQuota("claudeAgent", "claude-opus-5-6", 90);
    setQuota("codex", "gpt-6.3-astra", 90);
    const reserve = () => call("route_recommend", { task: HARD_TASK.task, complexity: "normal" }).reserve;
    assert.deepEqual([reserve().active, reserve().until], [true, "2099-01-01T00:00:00.000Z"]);
    fs.writeFileSync(file("smart-router.config.json"), JSON.stringify({ hardWorkReservePct: "lots" }));
    assert.equal(reserve().active, true);
    fs.writeFileSync(file("smart-router.config.json"), JSON.stringify({ hardWorkReservePct: 0 }));
    assert.equal(reserve().active, false);
  }));
