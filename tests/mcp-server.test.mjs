import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { handleRpcMessage } from "../src/mcp-server.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const MCP_BIN = path.resolve(TEST_DIR, "..", "bin", "t3-smart-router-mcp.mjs");
const CLI_BIN = path.resolve(TEST_DIR, "..", "bin", "t3-route.mjs");

function createMockHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "t3-sr-mcp-"));
  fs.mkdirSync(path.join(home, "caches"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "caches", "codex.json"),
    JSON.stringify({
      driver: "codex",
      instanceId: "codex",
      installed: true,
      status: "ready",
      models: [
        {
          slug: "gpt-6.3-astra",
          name: "GPT-6.3-Astra",
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                type: "select",
                options: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
              },
            ],
          },
        },
      ],
      usageLimits: {
        windows: [
          { id: "primary", kind: "session", windowDurationMins: 300, usedPercent: 5 },
          { id: "secondary", kind: "weekly", windowDurationMins: 10080, usedPercent: 10 },
        ],
      },
    }),
  );
  return home;
}

function runNewlineSession(home) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_BIN], {
      env: { ...process.env, T3CODE_HOME: home },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      const messages = stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      resolve({ code, stderr, messages });
    });

    const requests = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "quota_status", arguments: {} } },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "route_recommend",
          arguments: { task: "Build responsive dashboard modal", role: "implementer" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "route_record_outcome",
          arguments: { instanceId: "codex", model: "gpt-6.3-astra", useCase: "frontend_ui", success: true, auditClean: true },
        },
      },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "model_radar_check", arguments: {} } },
    ];

    for (const r of requests) child.stdin.write(`${JSON.stringify(r)}\n`);
    child.stdin.end();
  });
}

function encodeFrame(obj) {
  const body = JSON.stringify(obj);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

function parseFrames(raw) {
  const buf = Buffer.from(raw, "utf8");
  const out = [];
  let offset = 0;
  while (offset < buf.length) {
    const sep = buf.indexOf("\r\n\r\n", offset);
    if (sep === -1) break;
    const header = buf.subarray(offset, sep).toString("utf8");
    const len = Number(/Content-Length:\s*(\d+)/i.exec(header)[1]);
    const start = sep + 4;
    out.push(JSON.parse(buf.subarray(start, start + len).toString("utf8")));
    offset = start + len;
  }
  return out;
}

function runContentLengthSession(home) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_BIN], {
      env: { ...process.env, T3CODE_HOME: home },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stderr, messages: parseFrames(stdout) });
    });

    child.stdin.write(encodeFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
    child.stdin.write(encodeFrame({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "quota_status", arguments: {} } }));
    child.stdin.end();
  });
}

test("MCP server works E2E with newline-delimited JSON-RPC", async () => {
  const home = createMockHome();
  try {
    const res = await runNewlineSession(home);
    assert.equal(res.code, 0);
    assert.equal(res.stderr, "");
    assert.equal(res.messages.length, 6);

    const init = res.messages.find((m) => m.id === 1).result;
    assert.equal(init.serverInfo.version, "0.5.0");
    assert.equal(typeof init.instructions, "string");
    assert.ok(init.instructions.includes("route_recommend"));
    assert.ok(init.instructions.includes("delegateTarget"));
    assert.ok(init.instructions.includes("verification.shouldAudit"));
    assert.ok(init.instructions.includes("confirmRequired"));

    const tools = res.messages.find((m) => m.id === 2).result.tools.map((t) => t.name);
    assert.deepEqual(tools, ["route_recommend", "quota_status", "route_record_outcome", "model_radar_check"]);

    const quota = JSON.parse(res.messages.find((m) => m.id === 3).result.content[0].text);
    assert.equal(quota.pools.codex.weeklyUsed, 10);

    const rec = JSON.parse(res.messages.find((m) => m.id === 4).result.content[0].text);
    assert.equal(rec.detectedTaskType, "frontend_ui");
    assert.equal(rec.delegateTarget.providerInstanceId, "codex");
    assert.equal(rec.delegateTarget.model, "gpt-6.3-astra");
    assert.ok(rec.delegateTarget.options?.reasoningEffort);

    assert.equal(typeof rec.verification.shouldAudit, "boolean");
    assert.ok(rec.verification.reasons.length > 0);

    const tel = JSON.parse(res.messages.find((m) => m.id === 5).result.content[0].text);
    assert.equal(tel.recorded, true);
    assert.ok(fs.existsSync(path.join(home, "smart-router-telemetry.json")));

    const radar = JSON.parse(res.messages.find((m) => m.id === 6).result.content[0].text);
    assert.equal(radar.liveCatalogCount, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("MCP server works E2E with Content-Length framing", async () => {
  const home = createMockHome();
  try {
    const res = await runContentLengthSession(home);
    assert.equal(res.code, 0);
    assert.equal(res.stderr, "");
    assert.equal(res.messages.length, 2);
    assert.equal(res.messages[0].result.serverInfo.name, "t3-smart-router");
    const quota = JSON.parse(res.messages[1].result.content[0].text);
    assert.equal(quota.pools.codex.fiveHourUsed, 5);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("MCP server spreads consecutive parallel route_recommend calls and releases lease on outcome", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "t3-sr-burst-"));
  fs.mkdirSync(path.join(home, "caches"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "caches", "antigravity.json"),
    JSON.stringify({
      driver: "antigravity",
      instanceId: "antigravity",
      installed: true,
      status: "ready",
      models: [
        {
          slug: "claude-opus-5-6",
          name: "Claude Opus 5.6",
          capabilities: {
            optionDescriptors: [
              { id: "thought_level", type: "select", options: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
            ],
          },
        },
      ],
      usageLimits: {
        windows: [
          { id: "3p-5h", kind: "session", windowDurationMins: 300, usedPercent: 0 },
          { id: "3p-weekly", kind: "weekly", windowDurationMins: 10080, usedPercent: 0 },
        ],
      },
    }),
  );
  fs.writeFileSync(
    path.join(home, "caches", "codex.json"),
    JSON.stringify({
      driver: "codex",
      instanceId: "codex",
      installed: true,
      status: "ready",
      models: [
        {
          slug: "gpt-6.3-astra",
          name: "GPT-6.3-Astra",
          capabilities: {
            optionDescriptors: [
              { id: "reasoningEffort", type: "select", options: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
            ],
          },
        },
      ],
      usageLimits: {
        windows: [
          { id: "primary", kind: "session", windowDurationMins: 300, usedPercent: 0 },
          { id: "secondary", kind: "weekly", windowDurationMins: 10080, usedPercent: 0 },
        ],
      },
    }),
  );

  try {
    const res = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [MCP_BIN], {
        env: { ...process.env, T3CODE_HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
      child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => {
        resolve({
          code,
          stderr,
          messages: stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)),
        });
      });

      const reqs = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "route_recommend", arguments: { task: "Build responsive dashboard modal", role: "implementer" } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "route_recommend", arguments: { task: "Build API endpoint in Node", role: "implementer" } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "quota_status", arguments: {} } },
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "route_record_outcome", arguments: { instanceId: "codex", model: "gpt-6.3-astra", useCase: "frontend_ui", success: false, failureType: "quota", reason: "5h limit" } } },
        { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "quota_status", arguments: {} } },
      ];
      for (const r of reqs) child.stdin.write(`${JSON.stringify(r)}\n`);
      child.stdin.end();
    });

    assert.equal(res.code, 0);
    assert.equal(res.stderr, "");
    const rec1 = JSON.parse(res.messages.find((m) => m.id === 2).result.content[0].text);
    const rec2 = JSON.parse(res.messages.find((m) => m.id === 3).result.content[0].text);
    assert.notEqual(rec1.recommended.pool, rec2.recommended.pool);

    const qBefore = JSON.parse(res.messages.find((m) => m.id === 4).result.content[0].text);
    assert.equal(qBefore.pools.codex.inFlightCount, 1);
    assert.equal(qBefore.pools["antigravity:3p"].inFlightCount, 1);

    const tel = JSON.parse(res.messages.find((m) => m.id === 5).result.content[0].text);
    assert.equal(tel.countedInQuality, false);
    assert.equal(tel.failureType, "quota");

    const qAfter = JSON.parse(res.messages.find((m) => m.id === 6).result.content[0].text);
    assert.equal(qAfter.pools.codex.inFlightCount, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("quota_status and CLI status share the same weekly plan and pool rules", () => {
  const home = createMockHome();
  try {
    const cachePath = path.join(home, "caches", "codex.json");
    const codex = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    // Half the week left, 90% of the quota left
    codex.usageLimits.windows[1].resetsAt = new Date(Date.now() + 84 * 3600_000).toISOString();
    fs.writeFileSync(cachePath, JSON.stringify(codex));
    fs.writeFileSync(
      path.join(home, "caches", "other.json"),
      JSON.stringify({ ...codex, instanceId: "other", usageLimits: { windows: [{ id: "secondary", kind: "weekly", usedPercent: 10 }] } }),
    );
    fs.writeFileSync(
      path.join(home, "smart-router.config.json"),
      JSON.stringify({ poolRules: { codex: { capacityWeight: 0.5 } } }),
    );

    const res = handleRpcMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "quota_status", arguments: {} } },
      { t3Home: home, inFlightState: [] },
    );
    const quota = JSON.parse(res.result.content[0].text);
    assert.deepEqual(quota.pools.codex.pace, { ratio: 1.8, status: "spend_more", perDayPct: 25.7 });
    assert.equal(quota.pools.other.pace, null);
    assert.match(quota.summary, /codex: spend ~25\.7%\/day \(spend more\)/);
    assert.doesNotMatch(quota.summary, /other: spend/);

    const cli = (...flags) => spawnSync(process.execPath, [CLI_BIN, "status", "--t3-home", home, ...flags], { encoding: "utf8" }).stdout;
    const row = JSON.parse(cli("--json")).pools.find((p) => p.pool === "codex");
    assert.deepEqual(row.pace, quota.pools.codex.pace);
    assert.equal(row.quotaAdjustment, quota.pools.codex.quotaAdjustment);
    const table = cli();
    assert.match(table, /^codex .*25\.7% \| spend more/m);
    assert.match(table, /^other .*n\/a \| n\/a/m);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("route_recommend returns verification, honors auditTier, and never leases the recommended auditor", () => {
  const home = createMockHome();
  try {
    const codex = JSON.parse(fs.readFileSync(path.join(home, "caches", "codex.json"), "utf8"));
    fs.writeFileSync(
      path.join(home, "caches", "claudeAgent.json"),
      JSON.stringify({ ...codex, driver: "claudeAgent", instanceId: "claudeAgent", models: [{ ...codex.models[0], slug: "claude-opus-5-6" }] }),
    );
    fs.writeFileSync(path.join(home, "smart-router.config.json"), JSON.stringify({ budgetProfile: "max_quality" }));

    const call = (name, args = {}, inFlightState = []) => {
      const res = handleRpcMessage(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        { t3Home: home, inFlightState },
      );
      assert.notEqual(res.result.isError, true, res.result.content[0].text);
      return JSON.parse(res.result.content[0].text);
    };
    const recommend = (args, state) => call("route_recommend", { task: "Build customer listing", ...args }, state);

    // The auditor pool must stay unleased
    const state = [];
    const critical = recommend({ risk: "critical" }, state);
    assert.equal(critical.verification.decision, "cross_family_full");
    assert.equal(critical.verification.confirmRequired, true);
    assert.notEqual(critical.verification.recommendedAuditor.pool, critical.recommended.pool);
    assert.deepEqual(state.map((l) => l.pool), [critical.recommended.pool]);
    const pools = call("quota_status", {}, state).pools;
    assert.equal(pools[critical.verification.recommendedAuditor.pool].inFlightCount, 0);

    // Optional inputs reach the policy
    assert.equal(recommend({ scope: "small", risk: "low" }).verification.decision, "skip");
    assert.equal(recommend({ interactive: true }).verification.decision, "self_check");
    assert.equal(recommend({ hasAutomatedChecks: true }).verification.decision, "skip");
    assert.equal(recommend({ filesChanged: 20 }).verification.scope, "large");
    assert.equal(recommend({ risk: "critical", verificationMode: "off" }).verification.shouldAudit, false);
    assert.equal(recommend({ risk: "critical", verificationMode: "smart" }).verification.confirmRequired, false);

    // Audit tiers cap effort with and without excludeLab
    for (const extra of [{}, { excludeLab: "anthropic" }]) {
      const light = recommend({ role: "auditor", auditTier: "light", risk: "critical", ...extra });
      assert.equal(light.auditTier, "light");
      for (const c of [light.recommended, ...light.fallbacks]) assert.ok(["low", "medium"].includes(c.effort), c.effort);
      const full = recommend({ role: "auditor", auditTier: "full", ...extra });
      for (const c of [full.recommended, ...full.fallbacks]) assert.ok(["low", "medium", "high"].includes(c.effort), c.effort);
      assert.equal(recommend({ role: "auditor", ...extra }).auditTier, "light");
      assert.equal(recommend({ role: "auditor", risk: "high", ...extra }).auditTier, "full");
    }
    const excluded = recommend({ role: "auditor", excludeLab: "anthropic" });
    assert.equal(excluded.recommended.lab, "openai");
    assert.equal(excluded.verification.recommendedAuditor.lab, "openai");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
