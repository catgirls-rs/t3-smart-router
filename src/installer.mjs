import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BUDGET_PROFILES,
  DEFAULT_VERIFICATION_POLICY,
  readBenchmarks,
  readLiveProviderState,
  readUserConfig,
  resolveT3Home,
  scanModelRadar,
} from "./router-engine.mjs";
import { readJson, readJsonFile } from "./shared-state.mjs";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, "..");
const MCP_SERVER_NAME = "t3-smart-router";
const WORKFLOW_FILES = ["tri-model-delivery.ts", "model-radar.ts"];
const WORKFLOW_ENGINE_SHIM = "smart-router-engine.mjs";

export const RULES_START_MARKER = "<!-- t3-smart-router:start -->";
export const RULES_END_MARKER = "<!-- t3-smart-router:end -->";

export const GLOBAL_RULES_CONTENT = [
  RULES_START_MARKER,
  "## Automatic Routing (`t3-smart-router`)",
  "",
  "When `t3-smart-router` MCP tools are available in this session:",
  "- For any non-trivial request (coding, solving workshops/exercises, debugging, UI, architecture, refactors, or short prompts with attached files like \"solve this\") — even when the user does NOT explicitly ask to delegate — briefly inspect any attached files first to determine the domain, then call `route_recommend` with a concrete `task` description and `role` (`planner`, `implementer`, `auditor`, or `quick`). Skip only for trivial greetings or 1-line factual questions.",
  "- Whenever `route_recommend` picks a better-suited model or less-used quota pool and `delegate_task` is available, proactively delegate execution via `delegate_task`, passing the returned `delegateTarget` (`providerInstanceId`, `model`, `options`) directly into `delegate_task.target` with full context and attached file paths.",
  "- Before every `delegate_task`, call `route_recommend` first and pass its returned `delegateTarget` into `delegate_task.target`.",
  "- Smart verification: follow the `verification` verdict from `route_recommend`. `skip` / `self_check` = do NOT spawn a cross-family audit (rely on local checks or live user feedback). `shouldAudit` with `confirmRequired` = briefly ask the user (cite `verification.confirmPrompt`) before spending audit quota; without `confirmRequired`, run it directly.",
  "- To run an audit, use `verification.recommendedAuditor.delegateTarget`, or call `route_recommend` with `role: \"auditor\"`, `excludeLab` set to the implementer's lab, and `auditTier`: `light` (inspect only the diff, effort capped at `medium`) or `full` (deep audit, effort capped at `high`). Never audit an audit.",
  "- Call `quota_status` before planning parallel work or whenever checking 5h/weekly headroom across pools.",
  "- Set `complexity` when you know it: `easy` = the change is known and cheap to check; `normal` = several files but a clear path; `hard` = unknown cause, real design, or an expensive error. When unsure, choose `normal`. If `reserve.active` is true, offer to defer work that can wait.",
  "- After a quality failure, call `route_recommend` again with `failedAttempt: { model, effort }` to get something stronger. Pass the returned `leaseId` to `route_record_outcome`.",
  "- Never switch models mid-thread (preserves prompt caching); route per phase or delegated subtask instead.",
  "- For large multi-phase features or full audits, prefer the `tri-model-delivery` durable workflow when available.",
  "- After a delegated task finishes, call `route_record_outcome` with `success` (and `auditClean` if audited) so future recommendations adapt from local telemetry.",
  RULES_END_MARKER,
].join("\n");

function getGlobalRuleTargets(homeDir) {
  const base = homeDir || os.homedir();
  return [
    { label: "claude", path: path.join(base, ".claude", "CLAUDE.md") },
    { label: "codex", path: path.join(base, ".codex", "AGENTS.md") },
    { label: "gemini", path: path.join(base, ".gemini", "GEMINI.md") },
  ];
}

function findManagedBlock(text) {
  const start = text.indexOf(RULES_START_MARKER);
  const end = text.indexOf(RULES_END_MARKER);
  const malformed = (start !== -1 || end !== -1) && (
    start === -1 || end <= start ||
    start !== text.lastIndexOf(RULES_START_MARKER) || end !== text.lastIndexOf(RULES_END_MARKER)
  );
  return { start, end, malformed };
}

function hasManagedBlock(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const { start, malformed } = findManagedBlock(fs.readFileSync(filePath, "utf8"));
  return !malformed && start !== -1;
}

function upsertManagedBlock(filePath, block, { dryRun = false } = {}) {
  let next;
  let mode = "create";
  if (fs.existsSync(filePath)) {
    const existing = fs.readFileSync(filePath, "utf8");
    const { start, end, malformed } = findManagedBlock(existing);
    if (malformed) return "skipped";
    if (start !== -1) {
      const afterEnd = end + RULES_END_MARKER.length;
      next = `${existing.slice(0, start)}${block}${existing.slice(afterEnd)}`;
      mode = "update";
    } else {
      const trimmed = existing.trimEnd();
      next = trimmed.length > 0 ? `${trimmed}\n\n${block}\n` : `${block}\n`;
      mode = "append";
    }
  } else {
    next = `${block}\n`;
  }

  if (!dryRun) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, next, "utf8");
  }
  return mode;
}

function removeManagedBlock(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const existing = fs.readFileSync(filePath, "utf8");
  const { start, end, malformed } = findManagedBlock(existing);
  if (malformed) return "skipped";
  if (start === -1) return null;

  const before = existing.slice(0, start).replace(/[ \t]+\n*$/, "").trimEnd();
  const after = existing.slice(end + RULES_END_MARKER.length).replace(/^\r?\n+/, "");
  const combined =
    before.length > 0 && after.length > 0
      ? `${before}\n\n${after}`
      : before.length > 0
        ? `${before}\n`
        : after;

  if (combined.trim().length === 0) {
    fs.unlinkSync(filePath);
    return "deleted";
  }
  fs.writeFileSync(filePath, combined, "utf8");
  return "stripped";
}

function readSettings(filePath) {
  try {
    const settings = readJsonFile(filePath);
    if (settings && typeof settings === "object" && !Array.isArray(settings)) return settings;
  } catch (error) {
    if (error.code === "ENOENT" && !fs.lstatSync(filePath, { throwIfNoEntry: false })) return null;
    throw new Error(`Cannot read ${filePath}. Expected a valid JSON object.`, { cause: error });
  }
  throw new Error(`Cannot read ${filePath}. Expected a valid JSON object.`);
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function installToT3({
  t3Home,
  homeDir,
  installWorkflows = false,
  installMcp = true,
  installRules = false,
  budgetProfile = "pro_balanced",
  locale = "en",
  dryRun = false,
} = {}) {
  const home = resolveT3Home(t3Home);
  const settingsPath = path.join(home, "userdata", "settings.json");
  const backupPath = `${settingsPath}.bak`;
  const configPath = path.join(home, "smart-router.config.json");
  const workflowsDir = path.join(home, "workflows");
  const engineUrl = pathToFileURL(path.join(REPO_ROOT, "src", "router-engine.mjs")).href;
  const mcpBinPath = path.join(REPO_ROOT, "bin", "t3-smart-router-mcp.mjs");

  const resolvedProfile = BUDGET_PROFILES.includes(budgetProfile) ? budgetProfile : "pro_balanced";
  const resolvedLocale = locale === "es" ? "es" : "en";

  const actions = [];
  const existingSettings = readSettings(settingsPath);
  const settings = existingSettings ?? {};
  const settingsExisted = existingSettings !== null;

  if (installMcp) {
    const mcpServers =
      settings.mcpServers && typeof settings.mcpServers === "object" && !Array.isArray(settings.mcpServers)
        ? { ...settings.mcpServers }
        : {};
    mcpServers[MCP_SERVER_NAME] = {
      enabled: true,
      transport: {
        type: "stdio",
        command: process.execPath,
        args: [mcpBinPath],
        env: [],
      },
    };
    settings.mcpServers = mcpServers;

    const eager = Array.isArray(settings.eagerMcpServers) ? [...settings.eagerMcpServers] : [];
    if (!eager.includes(MCP_SERVER_NAME)) eager.push(MCP_SERVER_NAME);
    settings.eagerMcpServers = eager;
    actions.push(`Register MCP server "${MCP_SERVER_NAME}" (eager) in ${settingsPath}`);
  }

  if (installWorkflows) {
    settings.workflowsEnabled = true;
    actions.push(`Enable workflowsEnabled=true in ${settingsPath}`);
  }

  if (settingsExisted && (installMcp || installWorkflows)) {
    actions.unshift(`Backup ${settingsPath} -> ${backupPath}`);
  }

  const createConfig = !fs.existsSync(configPath);
  if (createConfig) {
    actions.push(`Create default config ${configPath} (profile=${resolvedProfile}, locale=${resolvedLocale})`);
  } else {
    actions.push(`Keep existing config ${configPath}`);
  }

  const plannedWorkflowWrites = [];
  if (installWorkflows) {
    const shimPath = path.join(workflowsDir, "lib", WORKFLOW_ENGINE_SHIM);
    const shimContent = `// Auto-generated by t3-smart-router installer.\nexport * from ${JSON.stringify(engineUrl)};\n`;
    plannedWorkflowWrites.push({ path: shimPath, content: shimContent });
    actions.push(`Write engine shim ${shimPath}`);

    for (const file of WORKFLOW_FILES) {
      const src = path.join(REPO_ROOT, "workflows", file);
      const dest = path.join(workflowsDir, file);
      const raw = fs.readFileSync(src, "utf8");
      const rewritten = raw.replaceAll("../src/router-engine.mjs", `./lib/${WORKFLOW_ENGINE_SHIM}`);
      plannedWorkflowWrites.push({ path: dest, content: rewritten });
      actions.push(`Install workflow ${dest}`);
    }
  }

  if (!dryRun) {
    if (installMcp || installWorkflows) {
      if (settingsExisted) {
        fs.copyFileSync(settingsPath, backupPath);
      }
      writeJsonAtomic(settingsPath, settings);
    }

    if (createConfig) {
      const defaultConfig = {
        budgetProfile: resolvedProfile,
        locale: resolvedLocale,
        forcedEfforts: {},
        disabledModels: [],
        disabledInstances: [],
        roleFloors: {
          backend_coding: 78,
          frontend_ui: 78,
          architecture_reasoning: 80,
          workflows_orchestration: 74,
          debugging_audit: 80,
          fast_iteration: 70,
        },
        verification: { ...DEFAULT_VERIFICATION_POLICY },
        staleAfterDays: 7,
      };
      writeJsonAtomic(configPath, defaultConfig);
    }

    for (const item of plannedWorkflowWrites) {
      fs.mkdirSync(path.dirname(item.path), { recursive: true });
      fs.writeFileSync(item.path, item.content, "utf8");
    }
  }

  const ruleFiles = [];
  const warnings = [];
  if (installRules) {
    for (const target of getGlobalRuleTargets(homeDir)) {
      const mode = upsertManagedBlock(target.path, GLOBAL_RULES_CONTENT, { dryRun });
      if (mode === "skipped") {
        warnings.push(`Skipped ${target.path} because its t3-smart-router markers are malformed.`);
        continue;
      }
      ruleFiles.push({ label: target.label, path: target.path, mode });
      actions.push(`${mode === "create" ? "Create" : mode === "update" ? "Update" : "Append"} global rule block in ${target.path}`);
    }
  }

  return {
    ok: true,
    dryRun,
    t3Home: home,
    settingsPath,
    backupCreated: !dryRun && settingsExisted && (installMcp || installWorkflows),
    backupPath: settingsExisted ? backupPath : null,
    configPath,
    configCreated: createConfig && !dryRun,
    mcpInstalled: installMcp,
    workflowsInstalled: installWorkflows,
    rulesInstalled: installRules,
    ruleFiles,
    actions,
    warnings,
  };
}

export function uninstallFromT3({ t3Home, homeDir, removeWorkflows = false, removeRules = false } = {}) {
  const home = resolveT3Home(t3Home);
  const settingsPath = path.join(home, "userdata", "settings.json");
  const workflowsDir = path.join(home, "workflows");
  const actions = [];
  const warnings = [];

  const settings = readSettings(settingsPath);
  if (settings) {
    let changed = false;
    if (settings.mcpServers && typeof settings.mcpServers === "object" && MCP_SERVER_NAME in settings.mcpServers) {
      const mcpServers = { ...settings.mcpServers };
      delete mcpServers[MCP_SERVER_NAME];
      settings.mcpServers = mcpServers;
      changed = true;
      actions.push(`Removed mcpServers.${MCP_SERVER_NAME} from ${settingsPath}`);
    }
    if (Array.isArray(settings.eagerMcpServers) && settings.eagerMcpServers.includes(MCP_SERVER_NAME)) {
      settings.eagerMcpServers = settings.eagerMcpServers.filter((name) => name !== MCP_SERVER_NAME);
      changed = true;
      actions.push(`Removed ${MCP_SERVER_NAME} from eagerMcpServers`);
    }
    if (changed) {
      fs.copyFileSync(settingsPath, `${settingsPath}.bak`);
      writeJsonAtomic(settingsPath, settings);
    }
  }

  if (removeWorkflows) {
    const targets = [
      ...WORKFLOW_FILES.map((f) => path.join(workflowsDir, f)),
      path.join(workflowsDir, "lib", WORKFLOW_ENGINE_SHIM),
    ];
    for (const target of targets) {
      if (fs.existsSync(target)) {
        fs.unlinkSync(target);
        actions.push(`Removed ${target}`);
      }
    }
  }

  if (removeRules) {
    for (const target of getGlobalRuleTargets(homeDir)) {
      const outcome = removeManagedBlock(target.path);
      if (outcome === "skipped") {
        warnings.push(`Skipped ${target.path} because its t3-smart-router markers are malformed.`);
      } else if (outcome) {
        actions.push(`${outcome === "deleted" ? "Deleted" : "Removed managed block from"} ${target.path}`);
      }
    }
  }

  return { ok: true, t3Home: home, actions, warnings };
}

export function runDoctor({ t3Home, homeDir } = {}) {
  const home = resolveT3Home(t3Home);
  const checks = [];

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "node-version",
    ok: nodeMajor >= 22,
    detail: `Node ${process.versions.node} (requires >=22.0.0)`,
  });

  const homeExists = fs.existsSync(home);
  checks.push({
    name: "t3-home",
    ok: homeExists,
    detail: homeExists ? home : `Missing directory: ${home}`,
  });

  const live = readLiveProviderState({ t3Home: home });
  const poolNames = Object.keys(live.pools);
  checks.push({
    name: "provider-caches",
    ok: live.catalog.length > 0,
    detail:
      live.catalog.length > 0
        ? `${poolNames.length} pool(s) [${poolNames.join(", ")}], ${live.catalog.length} model(s)`
        : "No ready provider caches found under caches/",
  });

  const settingsPath = path.join(home, "userdata", "settings.json");
  const settings = readJson(settingsPath, null);
  const registration = settings?.mcpServers?.[MCP_SERVER_NAME];
  const mcpRegistered = Boolean(registration?.enabled);
  const scriptPath = registration?.transport?.args?.[0];
  const hasScriptPath = typeof scriptPath === "string" && scriptPath.trim().length > 0;
  const scriptExists = mcpRegistered && hasScriptPath && fs.existsSync(scriptPath);
  const isEager = Array.isArray(settings?.eagerMcpServers) && settings.eagerMcpServers.includes(MCP_SERVER_NAME);
  let mcpDetail = fs.existsSync(settingsPath)
    ? "Not registered yet (run: t3-route init)"
    : `settings.json not found at ${settingsPath}`;
  if (mcpRegistered) {
    if (scriptExists) mcpDetail = `Registered (eager=${isEager})`;
    else if (hasScriptPath) mcpDetail = `Registered MCP script missing at ${scriptPath}`;
    else mcpDetail = `No MCP script path in ${settingsPath}`;
  }
  checks.push({
    name: "mcp-registration",
    ok: scriptExists,
    detail: mcpDetail,
  });

  const workflowsDir = path.join(home, "workflows");
  const installedWorkflows = WORKFLOW_FILES.filter((f) => fs.existsSync(path.join(workflowsDir, f)));
  checks.push({
    name: "workflows",
    ok: true,
    detail: `workflowsEnabled=${Boolean(settings?.workflowsEnabled)}, installed=[${installedWorkflows.join(", ")}]`,
  });

  const ruleTargets = getGlobalRuleTargets(homeDir);
  const installedRules = ruleTargets.filter((t) => hasManagedBlock(t.path)).map((t) => t.label);
  checks.push({
    name: "global-rules",
    ok: true,
    detail:
      installedRules.length > 0
        ? `${installedRules.length}/${ruleTargets.length} installed (${installedRules.join(", ")})`
        : `0/${ruleTargets.length} installed (run: t3-route init --rules)`,
  });

  const configPath = path.join(home, "smart-router.config.json");
  const configCheck = { name: "user-config", ok: true };
  const defaultVerification = DEFAULT_VERIFICATION_POLICY.mode;
  try {
    const config = readUserConfig({ configPath, strict: true });
    const forcedCount = Object.keys(config.forcedEfforts).length;
    const verification = config.verification.mode ?? defaultVerification;
    configCheck.detail = `profile=${config.budgetProfile ?? "pro_balanced"}, forcedEfforts=${forcedCount}, disabledModels=${config.disabledModels.length}, verification=${verification}`;
  } catch (error) {
    if (error.code === "ENOENT" && !fs.lstatSync(configPath, { throwIfNoEntry: false })) {
      configCheck.detail = `Using built-in defaults (no ${configPath} yet), verification=${defaultVerification}`;
    } else {
      configCheck.ok = false;
      configCheck.detail = `Cannot read config at ${configPath}. Using built-in defaults.`;
    }
  }
  checks.push(configCheck);

  const benchmarks = readBenchmarks({ t3Home: home });
  const radar = scanModelRadar({ t3Home: home, liveStateOverride: live, benchmarksOverride: benchmarks });
  checks.push({
    name: "benchmarks",
    ok: !radar.staleBenchmarks,
    detail: `known=${radar.knownModelCount}, live=${radar.liveCatalogCount}, age=${radar.benchmarkAgeDays}d (max ${radar.staleAfterDays}d), new=${radar.newModels.length}`,
  });

  const requiredChecks = ["node-version", "t3-home", "provider-caches"];
  const ok = checks.filter((c) => requiredChecks.includes(c.name)).every((c) => c.ok);
  return { ok, t3Home: home, checks };
}
