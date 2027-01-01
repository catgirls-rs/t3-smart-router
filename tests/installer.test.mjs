import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  GLOBAL_RULES_CONTENT,
  installToT3,
  RULES_END_MARKER,
  RULES_START_MARKER,
  runDoctor,
  uninstallFromT3,
} from "../src/installer.mjs";
import { BUDGET_PROFILES, readUserConfig, USE_CASES } from "../src/router-engine.mjs";

const CLI_BIN = fileURLToPath(new URL("../bin/t3-route.mjs", import.meta.url));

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

function makeInstallerHomes(t) {
  const t3Home = makeTempT3Home();
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-sr-userhome-"));
  t.after(() => {
    fs.rmSync(t3Home, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  return { t3Home, homeDir };
}

function runCli({ t3Home, homeDir }, ...args) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    encoding: "utf8",
    env: { ...process.env, T3CODE_HOME: t3Home, HOME: homeDir, USERPROFILE: homeDir },
  });
}

function snapshotHome(dir) {
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((entry) => {
    const filePath = path.join(entry.parentPath, entry.name);
    return [path.relative(dir, filePath), entry.isDirectory() ? null : fs.readFileSync(filePath)];
  }));
}

test("installToT3 backs up settings, preserves existing MCP, installs workflows, passes doctor, and uninstalls cleanly", () => {
  const home = makeTempT3Home();
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-sr-userhome-"));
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
    const configCheck = runDoctor({ t3Home: home, homeDir }).checks.find((c) => c.name === "user-config");
    assert.ok(configCheck.detail.includes("verification=smart"));

    assert.equal(fs.existsSync(path.join(home, "workflows", "tri-model-delivery.ts")), true);
    assert.equal(fs.existsSync(path.join(home, "workflows", "model-radar.ts")), true);
    assert.equal(fs.existsSync(path.join(home, "workflows", "lib", "smart-router-engine.mjs")), true);

    const triContent = fs.readFileSync(path.join(home, "workflows", "tri-model-delivery.ts"), "utf8");
    assert.ok(triContent.includes("./lib/smart-router-engine.mjs"));
    assert.ok(!triContent.includes("../src/router-engine.mjs"));

    // Doctor passes
    const doctor = runDoctor({ t3Home: home, homeDir });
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
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("install and uninstall preserve existing settings when settings.json starts with a BOM", (t) => {
  const homes = makeInstallerHomes(t);
  const settingsPath = path.join(homes.t3Home, "userdata", "settings.json");
  const original = fs.readFileSync(settingsPath, "utf8");
  const withBom = `\uFEFF${original}`;
  fs.writeFileSync(settingsPath, withBom);

  const readSettings = () => JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  installToT3(homes);
  assert.equal(fs.readFileSync(`${settingsPath}.bak`, "utf8"), withBom);
  const { mcpServers, eagerMcpServers, ...otherSettings } = readSettings();
  const expected = JSON.parse(original);
  assert.deepEqual(otherSettings, { theme: expected.theme });
  assert.deepEqual(mcpServers["existing-mcp"], expected.mcpServers["existing-mcp"]);
  assert.deepEqual(eagerMcpServers, ["existing-mcp", "t3-smart-router"]);

  installToT3(homes);
  assert.equal(JSON.parse(fs.readFileSync(`${settingsPath}.bak`, "utf8")).theme, expected.theme);
  fs.writeFileSync(settingsPath, `\uFEFF${fs.readFileSync(settingsPath, "utf8")}`);
  uninstallFromT3(homes);
  assert.deepEqual(readSettings(), expected);
});

test("readUserConfig accepts a UTF-8 BOM", (t) => {
  const { t3Home } = makeInstallerHomes(t);
  fs.writeFileSync(path.join(t3Home, "smart-router.config.json"), '\uFEFF{"budgetProfile":"api_budget"}');
  assert.equal(readUserConfig({ t3Home }).budgetProfile, "api_budget");
});

for (const [description, content] of [
  ["malformed JSON", '{"theme":"dark",}'],
  ["an array", "[]"],
  ["null", "null"],
  ["a scalar", '"dark"'],
]) {
  test(`invalid settings (${description}) block init and uninstall before any write`, (t) => {
    const homes = makeInstallerHomes(t);
    const { t3Home, homeDir } = homes;
    const settingsPath = path.join(t3Home, "userdata", "settings.json");
    installToT3({ ...homes, installRules: true, installWorkflows: true });
    fs.unlinkSync(path.join(t3Home, "smart-router.config.json"));
    fs.writeFileSync(settingsPath, content);
    const t3Before = snapshotHome(t3Home);
    const homeBefore = snapshotHome(homeDir);

    for (const args of [["init"], ["init", "--dry-run", "--no-mcp"], ["uninstall"]]) {
      const result = runCli(homes, ...args, "--workflows", "--rules");
      assert.equal(result.status, 1, `${args.join(" ")} should fail: ${result.stderr}`);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr.trim().split(/\r?\n/).length, 1);
      assert.ok(result.stderr.includes(settingsPath));
      assert.match(result.stderr, /JSON object/);
      assert.deepEqual(snapshotHome(t3Home), t3Before);
      assert.deepEqual(snapshotHome(homeDir), homeBefore);
    }
  });
}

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

for (const [description, markers] of [
  ["unmatched start", [RULES_START_MARKER]],
  ["unmatched end", [RULES_END_MARKER]],
  ["reversed", [RULES_END_MARKER, RULES_START_MARKER]],
  ["repeated start", [RULES_START_MARKER, RULES_START_MARKER, RULES_END_MARKER]],
  ["repeated end", [RULES_START_MARKER, RULES_END_MARKER, RULES_END_MARKER]],
  ["two pairs", [RULES_START_MARKER, RULES_END_MARKER, RULES_START_MARKER, RULES_END_MARKER]],
]) {
  test(`install and uninstall preserve rule files with ${description} markers`, (t) => {
    const homes = makeInstallerHomes(t);
    const codexPath = path.join(homes.homeDir, ".codex", "AGENTS.md");
    const claudePath = path.join(homes.homeDir, ".claude", "CLAUDE.md");
    const original = Buffer.from(["\uFEFF# Notes\r\n", ...markers, "Always run tests.\r\n"].join("\r\n"));
    fs.mkdirSync(path.dirname(codexPath));
    fs.writeFileSync(codexPath, original);

    const assertSkipped = (result) => {
      assert.deepEqual(fs.readFileSync(codexPath), original);
      assert.equal(result.warnings?.length, 1);
      assert.ok(result.warnings[0].includes(codexPath));
    };
    const dry = installToT3({ ...homes, installRules: true, dryRun: true });
    assert.deepEqual(fs.readFileSync(codexPath), original);
    assert.equal(fs.existsSync(claudePath), false);
    assertSkipped(installToT3({ ...homes, installRules: true }));
    assertSkipped(dry);
    assert.ok(fs.readFileSync(claudePath, "utf8").includes(GLOBAL_RULES_CONTENT));
    assert.match(runDoctor(homes).checks.find((c) => c.name === "global-rules").detail, /^2\/3 installed/);
    assertSkipped(uninstallFromT3({ ...homes, removeRules: true }));
    assert.equal(fs.existsSync(claudePath), false);
  });
}

test("init and uninstall print a warning for a rule file they skip", (t) => {
  const homes = makeInstallerHomes(t);
  const rulePath = path.join(homes.homeDir, ".codex", "AGENTS.md");
  fs.mkdirSync(path.dirname(rulePath));
  const original = `${RULES_START_MARKER}\nAlways run tests.\n`;
  fs.writeFileSync(rulePath, original);

  for (const command of ["init", "uninstall"]) {
    const result = runCli(homes, command, "--rules");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /warning/i);
    assert.ok(result.stderr.includes(rulePath));

    const jsonResult = runCli(homes, command, "--rules", "--json");
    assert.equal(jsonResult.status, 0, jsonResult.stderr);
    assert.ok(JSON.parse(jsonResult.stdout).warnings.some((warning) => warning.includes(rulePath)));
    assert.equal(fs.readFileSync(rulePath, "utf8"), original);
  }
});

for (const command of ["init", "uninstall"]) {
  test(`${command} rejects a missing --t3-home value before making changes`, (t) => {
    const homes = makeInstallerHomes(t);
    installToT3({ ...homes, installRules: true, installWorkflows: true });
    const t3Before = snapshotHome(homes.t3Home);
    const homeBefore = snapshotHome(homes.homeDir);

    for (const flags of [
      ["--t3-home"],
      ["--t3-home", "--json"],
      ["--t3-home", homes.t3Home, "--t3-home"],
      ["--t3-home", ""],
    ]) {
      const result = runCli(homes, command, "--workflows", "--rules", ...flags);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /--t3-home/);
      assert.deepEqual(snapshotHome(homes.t3Home), t3Before);
      assert.deepEqual(snapshotHome(homes.homeDir), homeBefore);
    }
  });
}

for (const [command, flag, invalid, choices] of [
  ["recommend", "--role", "audtior", ["planner", "implementer", "auditor", "quick"]],
  ["recommend", "--type", "backend", ["auto", ...USE_CASES]],
  ["recommend", "--profile", "balanced", BUDGET_PROFILES],
  ["init", "--profile", "balanced", BUDGET_PROFILES],
  ["init", "--locale", "fr", ["en", "es"]],
]) {
  test(`${command} validates ${flag} and lists its allowed values`, (t) => {
    const homes = makeInstallerHomes(t);
    const t3Before = snapshotHome(homes.t3Home);
    const homeBefore = snapshotHome(homes.homeDir);
    const args = command === "recommend" ? [command, "Build an API"] : [command, "--workflows", "--rules"];

    for (const flags of [[flag, invalid], [flag], [flag, "--json"], [flag, choices[0], flag, invalid]]) {
      const result = runCli(homes, ...args, ...flags);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.includes(flag));
      assert.ok(result.stderr.includes(choices.join("|")));
      assert.deepEqual(snapshotHome(homes.t3Home), t3Before);
      assert.deepEqual(snapshotHome(homes.homeDir), homeBefore);
    }

    const valid = runCli(homes, ...args, flag, choices.at(-1), "--json");
    assert.equal(valid.status, 0, valid.stderr);
    assert.doesNotThrow(() => JSON.parse(valid.stdout));
  });
}

test("recommend rejects a missing --exclude-lab value", (t) => {
  const homes = makeInstallerHomes(t);
  for (const flags of [["--exclude-lab"], ["--exclude-lab", "--json"]]) {
    const result = runCli(homes, "recommend", "Build an API", ...flags);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /--exclude-lab/);
  }
});

test("doctor warns for an unreadable user config without changing its exit status", (t) => {
  const homes = makeInstallerHomes(t);
  const configPath = path.join(homes.t3Home, "smart-router.config.json");
  const configCheck = () => runDoctor(homes).checks.find((check) => check.name === "user-config");
  assert.equal(configCheck().ok, true);

  const assertConfigWarning = () => {
    const check = configCheck();
    assert.equal(check.ok, false);
    assert.ok(check.detail.includes(configPath));
    const result = runCli(homes, "doctor");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\[WARN\] user-config/);
    assert.ok(result.stdout.includes(configPath));
  };

  for (const content of ['{"locale":"en",}', "null"]) {
    fs.writeFileSync(configPath, content);
    assertConfigWarning();
  }
  fs.unlinkSync(configPath);
  fs.mkdirSync(configPath);
  assertConfigWarning();
});

test("doctor warns for a missing registered MCP script without changing required checks", (t) => {
  const homes = makeInstallerHomes(t);
  const { settingsPath } = installToT3(homes);
  const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  const missingScript = path.join(homes.t3Home, "missing", "t3-smart-router-mcp.mjs");
  settings.mcpServers["t3-smart-router"].transport.args = [missingScript];
  fs.writeFileSync(settingsPath, JSON.stringify(settings));

  const result = runCli(homes, "doctor");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[WARN\] mcp-registration/);
  assert.ok(result.stdout.includes(missingScript));

  const doctor = runDoctor(homes);
  assert.equal(doctor.ok, true);
  assert.equal(doctor.checks.find((check) => check.name === "mcp-registration").ok, false);

  fs.unlinkSync(path.join(homes.t3Home, "caches", "codex.json"));
  const resultWithoutCaches = runCli(homes, "doctor", "--json");
  assert.equal(resultWithoutCaches.status, 1, resultWithoutCaches.stderr);
  const report = JSON.parse(resultWithoutCaches.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.checks.find((check) => check.name === "provider-caches").ok, false);
});
