import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  GLOBAL_RULES_CONTENT,
  installToT3,
  RULES_END_MARKER,
  RULES_START_MARKER,
  runDoctor,
  uninstallFromT3,
} from "../src/installer.mjs";

function makeTempT3Home() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "t3-sr-install-"));
  fs.mkdirSync(path.join(home, "userdata"), { recursive: true });
  fs.mkdirSync(path.join(home, "caches"), { recursive: true });

  fs.writeFileSync(
    path.join(home, "userdata", "settings.json"),
    JSON.stringify(
      {
        theme: "dark",
        mcpServers: {
          "existing-mcp": {
            enabled: true,
            transport: { type: "stdio", command: "node", args: ["existing.mjs"], env: [] },
          },
        },
        eagerMcpServers: ["existing-mcp"],
      },
      null,
      2,
    ),
    "utf8",
  );

  fs.writeFileSync(
    path.join(home, "caches", "codex.json"),
    JSON.stringify({
      driver: "codex",
      instanceId: "codex",
      installed: true,
      status: "ready",
      models: [{ slug: "gpt-6.3-astra", name: "GPT-6.3-Astra", capabilities: { optionDescriptors: [] } }],
      usageLimits: {
        windows: [
          { id: "primary", kind: "session", windowDurationMins: 300, usedPercent: 0 },
          { id: "secondary", kind: "weekly", windowDurationMins: 10080, usedPercent: 12 },
        ],
      },
    }),
    "utf8",
  );

  return home;
}

test("installToT3 backs up settings, preserves existing MCP, installs workflows, passes doctor, and uninstalls cleanly", () => {
  const home = makeTempT3Home();
  try {
    // Dry run makes no changes
    const dry = installToT3({ t3Home: home, installWorkflows: true, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(fs.existsSync(path.join(home, "userdata", "settings.json.bak")), false);
    assert.equal(fs.existsSync(path.join(home, "smart-router.config.json")), false);

    // Real install
    const res = installToT3({ t3Home: home, installWorkflows: true, budgetProfile: "max_plan", locale: "en" });
    assert.equal(res.ok, true);
    assert.equal(res.backupCreated, true);
    assert.equal(res.configCreated, true);

    const backup = JSON.parse(fs.readFileSync(path.join(home, "userdata", "settings.json.bak"), "utf8"));
    assert.ok(backup.mcpServers["existing-mcp"]);
    assert.equal(backup.mcpServers["t3-smart-router"], undefined);

    const updated = JSON.parse(fs.readFileSync(path.join(home, "userdata", "settings.json"), "utf8"));
    assert.equal(updated.theme, "dark");
    assert.equal(updated.workflowsEnabled, true);
    assert.ok(updated.mcpServers["existing-mcp"]);
    assert.ok(updated.mcpServers["t3-smart-router"]);
    assert.deepEqual(updated.eagerMcpServers, ["existing-mcp", "t3-smart-router"]);

    const cfg = JSON.parse(fs.readFileSync(path.join(home, "smart-router.config.json"), "utf8"));
    assert.equal(cfg.budgetProfile, "max_plan");
    assert.equal(cfg.verification.mode, "smart_confirm");

    // Re-installing never overwrites an existing config
    fs.writeFileSync(path.join(home, "smart-router.config.json"), JSON.stringify({ verification: { mode: "smart" } }));
    installToT3({ t3Home: home, installWorkflows: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "smart-router.config.json"), "utf8")), { verification: { mode: "smart" } });
    const configCheck = runDoctor({ t3Home: home }).checks.find((c) => c.name === "user-config");
    assert.ok(configCheck.detail.includes("verification=smart"));

    assert.equal(fs.existsSync(path.join(home, "workflows", "tri-model-delivery.ts")), true);
    assert.equal(fs.existsSync(path.join(home, "workflows", "model-radar.ts")), true);
    assert.equal(fs.existsSync(path.join(home, "workflows", "lib", "smart-router-engine.mjs")), true);

    const triContent = fs.readFileSync(path.join(home, "workflows", "tri-model-delivery.ts"), "utf8");
    assert.ok(triContent.includes("./lib/smart-router-engine.mjs"));
    assert.ok(!triContent.includes("../src/router-engine.mjs"));

    // Doctor passes
    const doctor = runDoctor({ t3Home: home });
    assert.equal(doctor.ok, true);
    assert.equal(doctor.checks.find((c) => c.name === "mcp-registration").ok, true);

    // Uninstall cleans cleanly and preserves existing MCP
    const un = uninstallFromT3({ t3Home: home, removeWorkflows: true });
    assert.equal(un.ok, true);
    const after = JSON.parse(fs.readFileSync(path.join(home, "userdata", "settings.json"), "utf8"));
    assert.ok(after.mcpServers["existing-mcp"]);
    assert.equal(after.mcpServers["t3-smart-router"], undefined);
    assert.deepEqual(after.eagerMcpServers, ["existing-mcp"]);
    assert.equal(fs.existsSync(path.join(home, "workflows", "tri-model-delivery.ts")), false);
    assert.equal(fs.existsSync(path.join(home, "workflows", "model-radar.ts")), false);
    assert.equal(fs.existsSync(path.join(home, "workflows", "lib", "smart-router-engine.mjs")), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("installToT3 --rules preserves user notes, is idempotent, updates doctor, and uninstalls cleanly", () => {
  const t3Home = makeTempT3Home();
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "t3-sr-userhome-"));
  try {
    const claudeMd = path.join(fakeHome, ".claude", "CLAUDE.md");
    const codexMd = path.join(fakeHome, ".codex", "AGENTS.md");
    const geminiMd = path.join(fakeHome, ".gemini", "GEMINI.md");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, "# My Personal Notes\n\nKeep TypeScript strict.\n", "utf8");

    // Dry run must not touch global rule files
    const dry = installToT3({ t3Home, homeDir: fakeHome, installRules: true, dryRun: true });
    assert.equal(dry.rulesInstalled, true);
    assert.equal(fs.existsSync(codexMd), false);
    assert.equal(fs.existsSync(geminiMd), false);
    assert.ok(!fs.readFileSync(claudeMd, "utf8").includes(RULES_START_MARKER));

    // Real install
    const res = installToT3({ t3Home, homeDir: fakeHome, installRules: true });
    assert.equal(res.ok, true);
    assert.equal(res.ruleFiles.length, 3);
    const claudeText = fs.readFileSync(claudeMd, "utf8");
    assert.ok(claudeText.includes("# My Personal Notes"));
    assert.ok(claudeText.includes("Keep TypeScript strict."));
    assert.ok(claudeText.includes(RULES_START_MARKER));
    assert.ok(claudeText.includes(RULES_END_MARKER));
    assert.ok(claudeText.includes(GLOBAL_RULES_CONTENT));
    for (const term of ["Smart verification", "`verification`", "self_check", "confirmRequired", "excludeLab", "auditTier"]) {
      assert.ok(GLOBAL_RULES_CONTENT.includes(term), term);
    }
    assert.equal(fs.existsSync(codexMd), true);
    assert.equal(fs.existsSync(geminiMd), true);

    // Second install must be idempotent (single marker pair)
    installToT3({ t3Home, homeDir: fakeHome, installRules: true });
    const claudeTwice = fs.readFileSync(claudeMd, "utf8");
    assert.equal(claudeTwice.split(RULES_START_MARKER).length - 1, 1);
    assert.equal(claudeTwice.split(RULES_END_MARKER).length - 1, 1);

    // Doctor reports 3/3 global rules installed
    const doctor = runDoctor({ t3Home, homeDir: fakeHome });
    const rulesCheck = doctor.checks.find((c) => c.name === "global-rules");
    assert.ok(rulesCheck.detail.startsWith("3/3 installed"));
    assert.ok(doctor.checks.find((c) => c.name === "user-config").detail.includes("verification=smart_confirm"));

    // Uninstall removes only managed block, restoring user notes and deleting empty created files
    const un = uninstallFromT3({ t3Home, homeDir: fakeHome, removeRules: true });
    assert.equal(un.ok, true);
    const claudeAfter = fs.readFileSync(claudeMd, "utf8");
    assert.equal(claudeAfter, "# My Personal Notes\n\nKeep TypeScript strict.\n");
    assert.equal(fs.existsSync(codexMd), false);
    assert.equal(fs.existsSync(geminiMd), false);
  } finally {
    fs.rmSync(t3Home, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
