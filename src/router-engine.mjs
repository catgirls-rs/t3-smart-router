import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAreaScore } from "./area-scores.mjs";
import { readJson as safeReadJson, readJsonFile, withFileLock, writeJson as safeWriteJson } from "./shared-state.mjs";

export { calibrateBenchmarks, resolveAreaScore } from "./area-scores.mjs";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BENCHMARKS_PATH = path.resolve(MODULE_DIR, "..", "data", "model-benchmarks.json");

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const USE_CASES = [
  "general",
  "backend_coding",
  "frontend_ui",
  "architecture_reasoning",
  "workflows_orchestration",
  "debugging_audit",
  "fast_iteration",
  "graphics_3d",
  "writing",
  "multilingual",
  "office_documents",
  "research_facts",
  "science_math",
  "vision",
  "health",
  "legal",
  "finance",
];

// Programming work is planned as architecture and audited as debugging. Any other area is planned
// and audited by whoever is best at that area.
const PLANNED_AS_ARCHITECTURE = new Set([
  "backend_coding",
  "debugging_audit",
  "fast_iteration",
  "graphics_3d",
]);
const AUDITED_AS_CODE = new Set([
  ...PLANNED_AS_ARCHITECTURE,
  "frontend_ui",
  "architecture_reasoning",
  "workflows_orchestration",
]);

export function plannerUseCaseFor(useCase) {
  return PLANNED_AS_ARCHITECTURE.has(useCase) ? "architecture_reasoning" : useCase;
}

export function auditorUseCaseFor(useCase) {
  return !useCase || AUDITED_AS_CODE.has(useCase) ? "debugging_audit" : useCase;
}

export const BUDGET_PROFILES = [
  "pro_balanced",
  "pro_saver",
  "max_plan",
  "max_quality",
  "api_budget",
];

export const ROUTING_ROLES = ["planner", "implementer", "auditor", "quick"];

const STANDARD_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export const VERIFICATION_MODES = ["smart_confirm", "smart", "off", "always"];
export const RISK_LEVELS = ["low", "medium", "high", "critical"];
export const SCOPE_LEVELS = ["small", "medium", "large"];
export const AUDIT_TIERS = ["light", "full"];

export const DEFAULT_VERIFICATION_POLICY = Object.freeze({
  mode: "smart_confirm",
  minConfidenceToSkip: 84,
  minMarginOverFloorToSkip: 5,
  minTelemetryCleanRateToSkip: 0.8,
  skipInInteractive: true,
  skipInQuickMode: true,
  skipSmallScope: true,
  skipWhenChecksPass: true,
  lightAuditMaxEffort: "medium",
  fullAuditMaxEffort: "high",
  auditorPoolStress5h: 70,
  auditorPoolStressWeekly: 85,
  downgradeUnderStress: true,
});

/**
 * Everything that differs between an easy, a normal, and a hard task. Ranking reads this table and
 * never branches on the level's name.
 */
export const COMPLEXITY_POLICY = Object.freeze({
  easy: {
    floorOffset: -8,
    creditAboveFloor: 0,
    surplusCredit: 0,
    maxPaceRatio: 1,
    maxBurnSensitivity: Infinity,
    surplusEffortStep: false,
    earlyDowngrades: true,
    reservePenalty: -30,
    nearTie: 1,
  },
  normal: {
    floorOffset: 0,
    creditAboveFloor: 3,
    surplusCredit: 9,
    maxPaceRatio: 2,
    maxBurnSensitivity: Infinity,
    surplusEffortStep: false,
    earlyDowngrades: true,
    reservePenalty: -30,
    nearTie: 0.5,
  },
  hard: {
    floorOffset: 0,
    creditAboveFloor: Infinity,
    surplusCredit: 0,
    maxPaceRatio: 2,
    maxBurnSensitivity: 0.7,
    surplusEffortStep: true,
    earlyDowngrades: false,
    reservePenalty: 0,
    nearTie: 0.1,
  },
});
export const COMPLEXITY_LEVELS = Object.keys(COMPLEXITY_POLICY);

const DEFAULT_HARD_WORK_RESERVE_PCT = 15;
const WEEKLY_RESERVE_FADE_HOURS = 24;
const FIVE_HOUR_RESERVE_FADE_HOURS = 1;

const EFFORT_OPTION_IDS = ["thought_level", "effort", "reasoningEffort"];

const SESSION_WINDOW_IDS = new Set(["five_hour", "primary", "session"]);
const WEEKLY_WINDOW_IDS = new Set([
  "seven_day",
  "secondary",
  "weekly",
  "monthly",
  "totalPercentUsed",
  "apiPercentUsed",
]);

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function effortIndex(eff) {
  const idx = STANDARD_EFFORTS.indexOf(eff);
  return idx === -1 ? 1 : idx;
}

function capEffort(currentMax, cap) {
  return effortIndex(cap) < effortIndex(currentMax) ? cap : currentMax;
}

function stepDownEffort(eff, steps = 1) {
  return STANDARD_EFFORTS[Math.max(0, effortIndex(eff) - steps)];
}

// This close to the weekly wall, one heavy task can hit it.
const WEEKLY_NEARLY_SPENT = 92;
// People on these profiles asked to save, so a surplus never raises their effort cap.
const SAVER_PROFILES = new Set(["pro_saver", "api_budget"]);

/**
 * Weekly quota left compared with weekly time left. Above 1, quota will be left over at the reset;
 * below 1, it runs out early. Null when the reset time is unknown.
 */
export function weeklyPace(pool) {
  if (typeof pool?.elapsedWeeklyPct !== "number" || typeof pool.hoursToWeeklyReset !== "number") return null;
  const remaining = 100 - pool.weeklyUsed;
  let ratio = round2(remaining / Math.max(100 - pool.elapsedWeeklyPct, 1));
  if (pool.weeklyUsed >= WEEKLY_NEARLY_SPENT) ratio = Math.min(ratio, 1);
  return {
    ratio,
    status: ratio > 1.15 ? "spend_more" : ratio < 0.87 ? "slow_down" : "on_track",
    perDayPct: round1(remaining / Math.max(pool.hoursToWeeklyReset / 24, 1)),
  };
}

/**
 * Highest score that still counts for this difficulty. A pool about to leave weekly quota unused
 * may spend it on more quality, in full once it has 1.5 times the quota its remaining time needs.
 */
function creditCap(policy, floor, pool) {
  const surplus = clamp(((weeklyPace(pool)?.ratio ?? 1) - 1) / 0.5, 0, 1);
  return floor + policy.creditAboveFloor + policy.surplusCredit * surplus;
}

export function resolveT3Home(t3Home) {
  return t3Home || process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
}

export function resolveConfigPath({ t3Home, configPath } = {}) {
  return configPath || path.join(resolveT3Home(t3Home), "smart-router.config.json");
}

export function resolveLeasesPath({ t3Home } = {}) {
  return path.join(resolveT3Home(t3Home), "smart-router-leases.json");
}

export function resolveUsageLogPath({ t3Home } = {}) {
  return path.join(resolveT3Home(t3Home), "smart-router-usage.jsonl");
}

export function resolveTelemetryPath({ t3Home, telemetryPath } = {}) {
  return telemetryPath || path.join(resolveT3Home(t3Home), "smart-router-telemetry.json");
}

/** Keep only known verification keys whose values have the right type. */
function sanitizeVerificationConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const clean = {};
  for (const [key, fallback] of Object.entries(DEFAULT_VERIFICATION_POLICY)) {
    const value = raw[key];
    const valid =
      key === "mode"
        ? VERIFICATION_MODES.includes(value)
        : typeof fallback === "string"
          ? STANDARD_EFFORTS.includes(value)
          : typeof fallback === "number"
            ? Number.isFinite(value)
            : typeof value === "boolean";
    if (valid) clean[key] = value;
  }
  return clean;
}

function isPercent(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

export function readUserConfig({ t3Home, configPath, strict = false } = {}) {
  const filePath = resolveConfigPath({ t3Home, configPath });
  const raw = strict ? readJsonFile(filePath) : safeReadJson(filePath, {});
  if (strict && (!raw || typeof raw !== "object" || Array.isArray(raw))) {
    throw new Error(`Expected a JSON object in ${filePath}.`);
  }
  if (!raw || typeof raw !== "object") return {};
  return {
    budgetProfile: typeof raw.budgetProfile === "string" ? raw.budgetProfile : undefined,
    locale: raw.locale === "es" ? "es" : raw.locale === "en" ? "en" : undefined,
    forcedEfforts:
      raw.forcedEfforts && typeof raw.forcedEfforts === "object" && !Array.isArray(raw.forcedEfforts)
        ? raw.forcedEfforts
        : {},
    disabledModels: Array.isArray(raw.disabledModels)
      ? raw.disabledModels.filter((x) => typeof x === "string")
      : [],
    disabledInstances: Array.isArray(raw.disabledInstances)
      ? raw.disabledInstances.filter((x) => typeof x === "string")
      : [],
    poolRules:
      raw.poolRules && typeof raw.poolRules === "object" && !Array.isArray(raw.poolRules)
        ? raw.poolRules
        : {},
    roleFloors:
      raw.roleFloors && typeof raw.roleFloors === "object" && !Array.isArray(raw.roleFloors)
        ? raw.roleFloors
        : {},
    verification: sanitizeVerificationConfig(raw.verification),
    hardWorkReservePct: isPercent(raw.hardWorkReservePct) ? raw.hardWorkReservePct : undefined,
    staleAfterDays:
      typeof raw.staleAfterDays === "number" && Number.isFinite(raw.staleAfterDays) && raw.staleAfterDays > 0
        ? raw.staleAfterDays
        : undefined,
    benchmarksPath: typeof raw.benchmarksPath === "string" && raw.benchmarksPath.trim()
      ? raw.benchmarksPath.trim()
      : undefined,
  };
}

export function readBenchmarks(opts = {}) {
  const config = opts.configOverride ?? readUserConfig(opts);
  const filePath = opts.benchmarksPath || config.benchmarksPath || DEFAULT_BENCHMARKS_PATH;
  const loaded = safeReadJson(filePath, {
    schemaVersion: 1,
    updatedAt: new Date(0).toISOString(),
    roleFloors: {
      backend_coding: 78,
      frontend_ui: 78,
      architecture_reasoning: 80,
      workflows_orchestration: 74,
      debugging_audit: 80,
      fast_iteration: 70,
    },
    adoptionPolicy: {
      promoteMinGain: 2.5,
      parityMinDelta: -1.0,
      parityCostReductionPct: 30,
      canaryBonus: 2.0,
      canaryMinRuns: 5,
      staleAfterDays: 7,
    },
    budgetProfiles: {
      pro_balanced: {
        efficiencyWeight: 3.4,
        maxEffortHeavy: "high",
        maxEffortMid: "high",
        maxEffortWorkhorse: "xhigh",
        sessionDowngradeThreshold: 50,
        sessionEmergencyThreshold: 75,
      },
    },
    defaultVerificationPolicy: { ...DEFAULT_VERIFICATION_POLICY },
    models: {},
  });

  if (config.roleFloors && Object.keys(config.roleFloors).length > 0) {
    loaded.roleFloors = { ...(loaded.roleFloors ?? {}), ...config.roleFloors };
  }
  if (typeof config.staleAfterDays === "number") {
    loaded.adoptionPolicy = {
      ...(loaded.adoptionPolicy ?? {}),
      staleAfterDays: config.staleAfterDays,
    };
  }
  return loaded;
}

export function readTelemetry(opts = {}) {
  if (opts.telemetryOverride) return opts.telemetryOverride;
  return safeReadJson(resolveTelemetryPath(opts), {
    schemaVersion: 1,
    updatedAt: new Date(0).toISOString(),
    stats: {},
    recent: [],
  });
}

function wildcardMatches(pattern, value) {
  if (pattern === value) return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

export function resolvePoolRule(poolName, benchmarks = {}, config = {}) {
  const merged = {};
  const sources = [benchmarks?.defaultPoolRules, config?.poolRules];
  for (const src of sources) {
    if (!src || typeof src !== "object") continue;
    for (const [pattern, rule] of Object.entries(src)) {
      if (!rule || typeof rule !== "object" || pattern === poolName || !pattern.includes("*")) continue;
      if (wildcardMatches(pattern, poolName)) Object.assign(merged, rule);
    }
    if (src[poolName] && typeof src[poolName] === "object") {
      Object.assign(merged, src[poolName]);
    }
  }
  return merged;
}

const QUOTA_FAILURE_RE = /\b(quota|rate[- ]?limit|5[- ]?hour|weekly limit|usage limit|429|capacity|exhausted|cooldown|third-party quota)\b/i;
const INFRA_FAILURE_RE = /\b(timeout|timed out|network|econn|502|503|504|process exited)\b/i;

export function classifyFailureType(entry) {
  if (entry.success !== false) return null;
  if (["quality", "quota", "infra"].includes(entry.failureType)) return entry.failureType;
  const reason = typeof entry.reason === "string" ? entry.reason : "";
  if (QUOTA_FAILURE_RE.test(reason)) return "quota";
  if (INFRA_FAILURE_RE.test(reason)) return "infra";
  return "quality";
}

export function recordTelemetry(entry, opts = {}) {
  const telemetryPath = resolveTelemetryPath(opts);
  return withFileLock(`${telemetryPath}.lock`, () => updateTelemetry(entry, telemetryPath, opts));
}

function updateTelemetry(entry, telemetryPath, opts) {
  const nowIso = new Date().toISOString();
  const data = readTelemetry({ ...opts, telemetryPath, telemetryOverride: undefined });
  if (!data.stats || typeof data.stats !== "object") data.stats = {};
  if (!Array.isArray(data.recent)) data.recent = [];

  const modelKey = `${entry.instanceId}/${entry.model}`;
  const useCase = USE_CASES.includes(entry.useCase) ? entry.useCase : "general";
  if (!data.stats[modelKey]) data.stats[modelKey] = {};
  if (!data.stats[modelKey][useCase]) {
    data.stats[modelKey][useCase] = {
      runs: 0,
      successes: 0,
      audits: 0,
      cleanAudits: 0,
      quotaFailures: 0,
      infraFailures: 0,
      lastRunAt: null,
    };
  }

  const bucket = data.stats[modelKey][useCase];
  if (typeof bucket.quotaFailures !== "number") bucket.quotaFailures = 0;
  if (typeof bucket.infraFailures !== "number") bucket.infraFailures = 0;

  const failureType = classifyFailureType(entry);
  const countedInQuality = failureType !== "quota" && failureType !== "infra";

  if (countedInQuality) {
    bucket.runs += 1;
    if (entry.success !== false) bucket.successes += 1;
    if (typeof entry.auditClean === "boolean") {
      bucket.audits += 1;
      if (entry.auditClean) bucket.cleanAudits += 1;
    }
  } else if (failureType === "quota") {
    bucket.quotaFailures += 1;
  } else if (failureType === "infra") {
    bucket.infraFailures += 1;
  }
  bucket.lastRunAt = nowIso;

  data.recent.unshift({
    at: nowIso,
    modelKey,
    useCase,
    role: entry.role ?? "unknown",
    complexity: COMPLEXITY_LEVELS.includes(entry.complexity) ? entry.complexity : null,
    success: entry.success !== false,
    failureType,
    auditClean: typeof entry.auditClean === "boolean" ? entry.auditClean : null,
    reason: entry.reason ?? null,
  });
  data.recent = data.recent.slice(0, 120);
  data.updatedAt = nowIso;
  safeWriteJson(telemetryPath, data);
  return { recorded: true, countedInQuality, failureType, modelKey, useCase, bucket, telemetryPath };
}

// New readings replace old ones per benchmark and effort; the rest stay.
function mergeEvidence(prev = {}, next = {}) {
  const merged = { ...prev };
  for (const [id, values] of Object.entries(next)) merged[id] = { ...prev[id], ...values };
  return merged;
}

export function upsertBenchmarkModels(entries, statusOverride, opts = {}) {
  const config = opts.configOverride ?? readUserConfig(opts);
  const filePath = opts.benchmarksPath || config.benchmarksPath || DEFAULT_BENCHMARKS_PATH;
  const data = readBenchmarks({ ...opts, benchmarksPath: filePath, configOverride: config });
  if (!data.models || typeof data.models !== "object") data.models = {};
  const nowIso = new Date().toISOString();
  const updated = [];

  for (const item of entries) {
    if (!item || typeof item.slug !== "string" || !item.slug.trim()) continue;
    const slug = item.slug.trim();
    const prev = data.models[slug] ?? {};
    const status = statusOverride ?? item.status ?? prev.status ?? "canary";
    const scores = { ...(prev.scores ?? {}) };
    if (item.scores && typeof item.scores === "object") {
      for (const uc of USE_CASES) {
        const val = item.scores[uc];
        if (typeof val === "number" && Number.isFinite(val)) {
          scores[uc] = clamp(Math.round(val), 0, 100);
        }
      }
    }
    const next = {
      label: item.label ?? prev.label ?? slug,
      lab: item.lab ?? prev.lab ?? inferLabFromSlug(slug),
      tier: item.tier ?? prev.tier ?? "workhorse",
      baseCostIndex:
        typeof item.baseCostIndex === "number" && Number.isFinite(item.baseCostIndex)
          ? item.baseCostIndex
          : (prev.baseCostIndex ?? 1.5),
      status,
      releasedAt: item.releasedAt ?? prev.releasedAt ?? nowIso.slice(0, 10),
      apiRefPer1M: item.apiRefPer1M ?? prev.apiRefPer1M ?? null,
      raw: { ...(prev.raw ?? {}), ...(item.raw ?? {}) },
    };
    if (Object.keys(scores).length > 0) next.scores = scores;
    if (item.efforts ?? prev.efforts) next.efforts = item.efforts ?? prev.efforts;
    if (item.evidence || prev.evidence) next.evidence = mergeEvidence(prev.evidence, item.evidence);
    if (item.proxy ?? prev.proxy) next.proxy = item.proxy ?? prev.proxy;
    if (prev.forcedEffort && !item.forcedEffort) next.forcedEffort = prev.forcedEffort;
    else if (item.forcedEffort) next.forcedEffort = item.forcedEffort;
    if (item.notes ?? prev.notes) next.notes = item.notes ?? prev.notes;
    data.models[slug] = next;
    updated.push({ slug, status });
  }

  data.updatedAt = nowIso;
  safeWriteJson(filePath, data);
  return { updatedAt: nowIso, updated, benchmarksPath: filePath };
}

// Strip spreadsheet error-wrapper function names so SI.ERROR/IFERROR do not trigger debugging_audit.
function normalizeTaskText(task) {
  return `${task ?? ""}`
    .normalize("NFC")
    .toLowerCase()
    .replace(/\b(?:si\.error|iferror|iserror|isna|si\.nd|onerror)\b/g, " ");
}

// `\b` treats accented letters as boundaries, so word lists use Unicode-aware edges instead.
function words(list) {
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${list.replaceAll("\\w", "[\\p{L}\\p{N}_]")})(?![\\p{L}\\p{N}_])`, "u");
}

const SYSTEM_NOUNS =
  "systems?|apis?|(?:micro)?services?|databases?|schemas?|backends?|architectures?|sistemas?|(?:micro)?servicios?|bases? de datos|esquemas?|arquitecturas?";
// Words between "design" and what is designed. A preposition ends the object: in "design the page for
// the API", the page is what gets designed.
const DESIGN_OBJECT = "(?:(?!(?:for|of|in|on|with|to|and|para|de|del|en|con|y)\\s)[^\\s.,;:]+\\s+){0,4}?";
const SYSTEM_DESIGN_RE = words(
  [
    `(?:re)?design(?:s|ed|ing)?\\s+${DESIGN_OBJECT}(?:${SYSTEM_NOUNS})`,
    `(?:re)?dise[nñ](?:a|ar|ando|e|emos)\\s+${DESIGN_OBJECT}(?:${SYSTEM_NOUNS})`,
    `dise[nñ]o\\s+(?:de\\s+|del\\s+)?(?:la\\s+|las\\s+|los\\s+|una?\\s+)?(?:${SYSTEM_NOUNS})`,
    `(?:${SYSTEM_NOUNS}) design`,
  ].join("|"),
);
const VISUAL_DESIGN_RE = words(
  "ui|ux|css|tailwind|visual(?:es)?|responsive|landing|pages?|p[aá]ginas?|layouts?|logos?|icons?|[ií]conos?|cards?|tarjetas?|buttons?|bot[oó]n(?:es)?|mockups?|design systems?|sistemas? de dise[nñ]o",
);

export function classifyTaskType(task) {
  // Classify strictly on task text so repo paths like "acme-web" never bias toward frontend_ui.
  const text = normalizeTaskText(task);

  // On a tie the earlier rule wins: what is being produced comes before its subject matter.
  const rules = [
    {
      useCase: "writing",
      patterns: [
        words("art[ií]culos?|articles?|ensayos?|essays?|cuentos?|short stor(?:y|ies)|poemas?|poems?|novelas?|novels?|gui[oó]n(?:es)?|screenplays?|newsletters?|blog posts?|entradas? de blog|comunicados?|press releases?|discursos?|speech"),
        words("redacta\\w*|redacci[oó]n|copywriting|storytelling|ghostwrit\\w*|proofread\\w*|cartas?|cover letters?|tweets?|hilos?|captions?"),
      ],
    },
    {
      useCase: "debugging_audit",
      patterns: [
        /\baudit(or[ií]a|ar)?\b/,
        /\bseguridad\b|\bsecurity\b|\bvuln(erabilidad|erability)?\b|\bowasp\b|\bcve\b|\bpentest\b/,
        /\bbug\b|\bregression\b|\bregresi[oó]n\b|\bcrash\b|\bdebug\b|\bfix\b|\bfallo\b|\berror\b|\bdiagnost\w*\b/,
        /\bcode review\b|\breview\b|\brevisar\b|\binspect\b|\btrace\b/,
      ],
    },
    {
      useCase: "multilingual",
      patterns: [
        words("traduc\\w*|traduzca\\w*|translat\\w*|subt[ií]tulos|subtitles"),
        words("(?:al|del|into|from|to) (?:ingl[eé]s|espa[nñ]ol|franc[eé]s|portugu[eé]s|alem[aá]n|italiano|japon[eé]s|chino|english|spanish|french|portuguese|german|italian|japanese|chinese)"),
      ],
    },
    {
      useCase: "office_documents",
      patterns: [
        words("excel|xlsx|csv|pivot\\w*|spreadsheets?|hojas? de c[aá]lculo|power ?bi|google sheets"),
        words("pdfs?|docx|word|pptx|powerpoint|slides?|diapositivas?|presentaci[oó]n(?:es)?|presentations?"),
        words("informes?|memos?|actas?|minutes|hojas? de vida|curr[ií]culum|resume|cotizaci[oó]n(?:es)?|propuestas?|proposals?|invoice template"),
      ],
    },
    {
      useCase: "research_facts",
      patterns: [
        words("investiga(?:r|ci[oó]n)?|research|fuentes|sources|citations?|citas|bibliograf[ií]a|literature"),
        words("fact[- ]?check\\w*|verifica(?:r)? (?:los )?(?:datos|hechos)|qui[eé]n (?:fue|es|invent[oó])|who (?:is|was|invented)|cu[aá]ndo|historia de|history of"),
      ],
    },
    {
      useCase: "graphics_3d",
      patterns: [
        words("3d|three\\.?js|webgl|webgpu|shaders?|blender|meshes|voxel"),
        words("unity|unreal|godot|videojuegos?|video ?games?|gameplay|game engine"),
      ],
    },
    {
      useCase: "backend_coding",
      patterns: [
        /\bbackend\b|\bapi\b|\bendpoint\b|\brest\b|\bgraphql\b|\bgrpc\b/,
        /\bpostgres\w*\b|\bsqlite\b|\bsql\b|\bprisma\b|\bdrizzle\b|\bmongo\w*\b|\bdatabase\b|\bbase de datos\b/,
        /\bdataset\b|\bdata analysis\b|\ban[aá]lisis de datos\b|\bpandas\b|\bdataframe\b/,
        words("c[oó]digo|cod(?:e|ing)|refactor\\w*|implement\\w*|funci[oó]n|functions?|script|m[oó]dulos?|modules?|librer[ií]a|library|cli|apps?|aplicaci[oó]n|typescript|javascript|tests?|sdk|compil\\w*|deploy\\w*|program(?:a|ar|aci[oó]n|ming)"),
        /\bpost\b|\bget\b|\bput\b|\bpatch\b|\bdelete\b|\bserver\b|\bservidor\b|\bnode\b|\bpython\b|\bjava\b|\bgolang\b|\brust\b|\bgradle\b/,
        /\bdocker\b|\bkubernetes\b|\bvps\b|\bnginx\b|\bssl\b|\bauth\b|\btoken\b|\bjwt\b|\bredis\b|\bmicroservice\w*\b|\bqueue\b/,
      ],
    },
    {
      useCase: "frontend_ui",
      patterns: [
        /\bfrontend\b|\bui\b|\bux\b|\bcss\b|\btailwind\b|\breact\b|\bvue\b|\bsvelte\b|\bnext\.?js\b|\bastro\b/,
        /\blanding\b|\bweb\b|\bdesign\b|\bdise[nñ]o\b|\bresponsive\b|\bmodal\b|\bdashboard\b|\bcatalogo\b|\bcatálogo\b/,
        /\bcanvas\b|\bsvg\b|\bgsap\b|\banimation\b|\banimaci[oó]n\b|\bhtml\b/,
        /\bscreenshot\b|\bcaptura\b|\bcomponente?\b|\bp[aá]gina\b|\bpage\b|\blayout\b|\btheme\b|\bchart\b/,
        /(?<![\p{L}\p{N}_])(?:buttons?|bot[oó]n(?:es)?|colou?rs?|padding|spacing)(?![\p{L}\p{N}_])/u,
      ],
    },
    {
      useCase: "workflows_orchestration",
      patterns: [
        /\bworkflow\b|\borchestr\w*\b|\borquest\w*\b|\bpipeline\b|\bautomat\w*\b|\bcrm\b|\bci\/cd\b/,
        /\bwhatsapp\b|\bslack\b|\bwebhook\b|\bagent\b|\bagente\b|\bmulti[- ]?agent\b|\bsubagent\b/,
        /(?<![\p{L}\p{N}_])(?:cron|schedule|hand[- ]?off|router|quota|cuota|bot)(?![\p{L}\p{N}_])/u,
      ],
    },
    {
      useCase: "architecture_reasoning",
      patterns: [
        /\barquitectura\b|\barchitecture\b|\brfc\b|\btechnical design\b|\bdise[nñ]o t[eé]cnico\b|\bplan\b/,
        /\bmigration\b|\bmigraci[oó]n\b|\bstrateg\w*\b|\bestrategia\b|\bschema\b|\besquema\b|\bdata model\b|\bmodelo de datos\b/,
        /\bcomparison\b|\bcomparativa\b|\bevaluation\b|\bevaluaci[oó]n\b|\btrade[- ]?off\b|\bdecision(es)?\b|\broadmap\b/,
      ],
    },
    {
      useCase: "fast_iteration",
      patterns: [
        /\br[aá]pido\b|\bquick\b|\btiny\b|\btypo\b|\brename\b|\brenombra\w*\b|\bminor\b|\bajuste menor\b/,
        /\bcopia\b|\btextos?\b|\bcopy\b|\breadme\b|\bchangelog\b|\bformat\w*\b|\blint\b/,
        /\bsmall\b|\bpeque[nñ]o\b|\btrivial\b|\bone[- ]?liner\b|\bcleanup\b|\bdocstring\b/,
      ],
    },
    {
      useCase: "vision",
      patterns: [
        words("im[aá]gen(?:es)?|images?|fotos?|photos?|fotograf[ií]as?|pictures?"),
        words("ocr|escanead[oa]s?|scanned|handwrit\\w*|manuscritos?|diagram(?:a|as|s)?"),
      ],
    },
    {
      useCase: "legal",
      patterns: [
        words("legal(?:es)?|leyes|ley|law|abogad[oa]s?|lawyers?|jur[ií]dic[oa]s?|lawsuit|litigation"),
        words("contratos?|contracts?|cl[aá]usulas?|clauses?|nda|tutela|derecho de petici[oó]n|t[eé]rminos y condiciones|terms of service"),
      ],
    },
    {
      useCase: "health",
      patterns: [
        words("salud|health|m[eé]dic[oa]s?|medical|cl[ií]nic[oa]s?|clinical|pacientes?|patients?"),
        words("s[ií]ntomas?|symptoms?|enfermedad(?:es)?|diseases?|medicamentos?|medication|dosis|dosage|nutrici[oó]n|nutrition|rutina de (?:ejercicio|gimnasio)|workout"),
      ],
    },
    {
      useCase: "finance",
      patterns: [
        words("finan(?:zas|cier[oa]s?|ce|cial)|inversi[oó]n(?:es)?|invest(?:ment|ments|ing)|acciones|stocks?|portfolio"),
        words("impuestos?|tax(?:es)?|contabilidad|accounting|balance general|balance sheet|flujo de caja|cash ?flow|presupuestos?|budget|valuation|valoraci[oó]n"),
      ],
    },
    {
      useCase: "science_math",
      patterns: [
        words("matem[aá]ticas?|math\\w*|ecuaci[oó]n(?:es)?|equations?|integral(?:es)?|derivadas?|derivatives?|teoremas?|theorems?|[aá]lgebra|c[aá]lculo|calculus|estad[ií]stica|statistics"),
        words("f[ií]sica|physics|qu[ií]mica|chemistry|biolog[ií]a|biology|cient[ií]fic[oa]s?|scientific|termodin[aá]mica|thermodynamics"),
      ],
    },
  ];

  let best = { useCase: "general", hits: 0 };
  for (const rule of rules) {
    let hits = 0;
    for (const pat of rule.patterns) {
      if (pat.test(text)) hits += 1;
    }
    if (hits > best.hits) {
      best = { useCase: rule.useCase, hits };
    }
  }
  // "design" alone counts as visual and "API" as code, but designing a system is architecture.
  if (
    ["frontend_ui", "backend_coding", "general"].includes(best.useCase) &&
    SYSTEM_DESIGN_RE.test(text) &&
    !VISUAL_DESIGN_RE.test(text)
  ) {
    return "architecture_reasoning";
  }
  return best.useCase;
}

export function inferLabFromSlug(slug) {
  const s = slug.toLowerCase();
  if (s.includes("claude") || s.includes("opus") || s.includes("sonnet") || s.includes("haiku") || s.includes("fable")) {
    return "anthropic";
  }
  if (
    s.includes("gpt") ||
    s.includes("astra") ||
    s.includes("sol") ||
    s.includes("terra") ||
    s.includes("luna") ||
    /^o[1-9](-|$)/.test(s)
  ) {
    return "openai";
  }
  if (s.includes("gemini") || s.includes("neon") || s.includes("carbon") || s.includes("helium") || s.includes("hydrogen")) {
    return "google";
  }
  if (s.includes("deepseek")) return "deepseek";
  if (s.includes("qwen")) return "qwen";
  if (s.includes("grok")) return "xai";
  return "other";
}

function poolForModel(driver, instanceId, slug) {
  if (driver === "antigravity") {
    return slug.toLowerCase().startsWith("gemini") ? `${instanceId}:gemini` : `${instanceId}:3p`;
  }
  return instanceId;
}

function isSessionWindow(w) {
  if (!w || typeof w !== "object") return false;
  if (w.kind === "session") return true;
  if (typeof w.windowDurationMins === "number" && w.windowDurationMins > 0 && w.windowDurationMins <= 600) {
    return true;
  }
  const id = typeof w.id === "string" ? w.id : "";
  return SESSION_WINDOW_IDS.has(id) || id.endsWith("-5h");
}

function isWeeklyWindow(w) {
  if (!w || typeof w !== "object") return false;
  if (w.kind === "weekly" || w.kind === "monthly") return true;
  if (typeof w.windowDurationMins === "number" && w.windowDurationMins > 600) return true;
  const id = typeof w.id === "string" ? w.id : "";
  return WEEKLY_WINDOW_IDS.has(id) || id.endsWith("-weekly");
}

function extractNormalizedWindows(usageLimits) {
  const list = Array.isArray(usageLimits?.windows) ? usageLimits.windows.filter(Boolean) : [];
  if (list.length > 0) return list;

  // Fallback for providers reporting flat percentage fields instead of windows[]
  const synthetic = [];
  if (typeof usageLimits?.totalPercentUsed === "number" && Number.isFinite(usageLimits.totalPercentUsed)) {
    synthetic.push({
      id: "totalPercentUsed",
      kind: "weekly",
      usedPercent: usageLimits.totalPercentUsed,
      resetsAt: usageLimits.resetsAt ?? null,
    });
  } else if (typeof usageLimits?.apiPercentUsed === "number" && Number.isFinite(usageLimits.apiPercentUsed)) {
    synthetic.push({
      id: "apiPercentUsed",
      kind: "weekly",
      usedPercent: usageLimits.apiPercentUsed,
      resetsAt: usageLimits.resetsAt ?? null,
    });
  }
  return synthetic;
}

function analyzeWindow(matches, durationFallbackMs, nowMs) {
  if (matches.length === 0) {
    return { present: false, used: 0, resetsAt: null, elapsedPct: null, hoursToReset: null };
  }
  let maxUsed = 0;
  let primaryWin = matches[0];
  for (const w of matches) {
    let used =
      typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent)
        ? clamp(w.usedPercent, 0, 100)
        : 0;
    if (typeof w.resetsAt === "string") {
      const resetMs = Date.parse(w.resetsAt);
      if (Number.isFinite(resetMs) && resetMs <= nowMs) {
        used = 0;
      }
    }
    if (used >= maxUsed) {
      maxUsed = used;
      primaryWin = w;
    }
  }

  let resetsAt = typeof primaryWin.resetsAt === "string" ? primaryWin.resetsAt : null;
  let elapsedPct = null;
  let hoursToReset = null;
  if (resetsAt) {
    const resetMs = Date.parse(resetsAt);
    if (Number.isFinite(resetMs) && resetMs > nowMs) {
      const windowMs =
        typeof primaryWin.windowDurationMins === "number" && primaryWin.windowDurationMins > 0
          ? primaryWin.windowDurationMins * 60 * 1000
          : durationFallbackMs;
      const startMs = resetMs - windowMs;
      elapsedPct = round1(clamp(((nowMs - startMs) / windowMs) * 100, 0, 100));
      hoursToReset = round1((resetMs - nowMs) / HOUR_MS);
    } else if (Number.isFinite(resetMs) && resetMs <= nowMs) {
      resetsAt = null;
      maxUsed = 0;
      elapsedPct = 0;
      hoursToReset = null;
    }
  }

  return {
    present: true,
    used: round1(maxUsed),
    resetsAt,
    elapsedPct,
    hoursToReset,
  };
}

function summarizePool(sessionWindows, weeklyWindows, nowMs) {
  const five = analyzeWindow(sessionWindows, 5 * HOUR_MS, nowMs);
  const week = analyzeWindow(weeklyWindows, WEEK_MS, nowMs);
  const hasUsageLimits = five.present || week.present;
  const paceDelta = week.elapsedPct === null ? null : round1(week.used - week.elapsedPct);
  return {
    available: true,
    hasUsageLimits,
    fiveHourUsed: five.used,
    weeklyUsed: week.used,
    usedPercent: round1(Math.max(five.used, week.used)),
    fiveHourResetsAt: five.resetsAt,
    hoursToFiveHourReset: five.hoursToReset,
    weeklyResetsAt: week.resetsAt,
    elapsedWeeklyPct: week.elapsedPct,
    hoursToWeeklyReset: week.hoursToReset,
    paceDelta,
  };
}

export function readLiveProviderState(arg = {}) {
  const opts = typeof arg === "number" ? { nowMs: arg } : (arg ?? {});
  const nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();
  const t3Home = resolveT3Home(opts.t3Home);
  const cachesDir = opts.cachesDir || path.join(t3Home, "caches");
  const config = opts.configOverride ?? readUserConfig({ t3Home, configPath: opts.configPath });
  const disabledInstances = new Set(config.disabledInstances ?? []);
  const disabledModels = new Set(config.disabledModels ?? []);

  const pools = {};
  const catalog = [];

  let files = [];
  try {
    files = fs.readdirSync(cachesDir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return { checkedAt: new Date(nowMs).toISOString(), pools, catalog };
  }

  for (const file of files) {
    const parsed = safeReadJson(path.join(cachesDir, file), null);
    if (!parsed || typeof parsed !== "object") continue;
    if (typeof parsed.driver !== "string" || typeof parsed.instanceId !== "string") continue;
    if (parsed.installed === false) continue;
    if (parsed.status && parsed.status !== "ready") continue;

    const { driver, instanceId } = parsed;
    if (disabledInstances.has(instanceId)) continue;

    const windows = extractNormalizedWindows(parsed.usageLimits);
    if (driver === "antigravity") {
      const geminiWins = windows.filter((w) => String(w.id ?? "").toLowerCase().includes("gemini"));
      const thirdPartyWins = windows.filter((w) => String(w.id ?? "").toLowerCase().includes("3p"));
      pools[`${instanceId}:gemini`] = summarizePool(
        geminiWins.filter(isSessionWindow),
        geminiWins.filter(isWeeklyWindow),
        nowMs,
      );
      pools[`${instanceId}:3p`] = summarizePool(
        thirdPartyWins.filter(isSessionWindow),
        thirdPartyWins.filter(isWeeklyWindow),
        nowMs,
      );
    } else {
      pools[instanceId] = summarizePool(
        windows.filter(isSessionWindow),
        windows.filter(isWeeklyWindow),
        nowMs,
      );
    }

    if (Array.isArray(parsed.models)) {
      for (const m of parsed.models) {
        if (!m || typeof m.slug !== "string" || m.isLegacy === true) continue;
        if (disabledModels.has(m.slug) || disabledModels.has(`${instanceId}/${m.slug}`)) continue;

        const descriptors = Array.isArray(m.capabilities?.optionDescriptors)
          ? m.capabilities.optionDescriptors
          : [];
        const effortDesc = descriptors.find(
          (d) => d && d.type === "select" && EFFORT_OPTION_IDS.includes(d.id),
        );
        const rawOpts = Array.isArray(effortDesc?.options)
          ? effortDesc.options.map((o) => o?.id).filter((id) => typeof id === "string")
          : [];
        const allowedEfforts = rawOpts.filter((id) => STANDARD_EFFORTS.includes(id));

        catalog.push({
          driver,
          instanceId,
          model: m.slug,
          cacheName: m.name ?? m.slug,
          pool: poolForModel(driver, instanceId, m.slug),
          effortOptionId: effortDesc ? effortDesc.id : null,
          allowedEfforts,
        });
      }
    }
  }

  return { checkedAt: new Date(nowMs).toISOString(), pools, catalog };
}

export function inferProvisionalProfile(slug, benchmarks) {
  const s = slug.toLowerCase();
  const models = benchmarks.models ?? {};
  const canaryBonus = benchmarks.adoptionPolicy?.canaryBonus ?? 2.0;

  let templateSlug = null;
  if (s.includes("claude-opus") && models["claude-opus-5-6"]) templateSlug = "claude-opus-5-6";
  else if (s.includes("claude-sonnet") && models["claude-sonnet-5-6"]) templateSlug = "claude-sonnet-5-6";
  else if (s.includes("claude-fable") && models["claude-fable-5-2"]) templateSlug = "claude-fable-5-2";
  else if (s.includes("claude-haiku") && models["claude-haiku-5-5"]) templateSlug = "claude-haiku-5-5";
  else if (s.includes("astra") && models["gpt-6.3-astra"]) templateSlug = "gpt-6.3-astra";
  else if (s.includes("sol") && models["gpt-6.2-sol"]) templateSlug = "gpt-6.2-sol";
  else if (s.includes("terra") && models["gpt-6.1-terra"]) templateSlug = "gpt-6.1-terra";
  else if (s.includes("luna") && models["gpt-6-luna"]) templateSlug = "gpt-6-luna";
  else if (s.includes("neon") && models["gemini-4-neon"]) templateSlug = "gemini-4-neon";
  else if ((s.includes("carbon") || s === "gemini-pro-orchestrator") && models["gemini-4-carbon"]) templateSlug = "gemini-4-carbon";
  else if (s.includes("hydrogen") && models["gemini-4-hydrogen"]) templateSlug = "gemini-4-hydrogen";
  else if (s.startsWith("gemini") && models["gemini-helium"]) templateSlug = "gemini-helium";

  const lab = templateSlug ? models[templateSlug].lab : inferLabFromSlug(slug);
  const labDefaults = {
    deepseek: { backend_coding: 83, frontend_ui: 74, architecture_reasoning: 84, workflows_orchestration: 76, debugging_audit: 82, fast_iteration: 82 },
    qwen: { backend_coding: 81, frontend_ui: 78, architecture_reasoning: 79, workflows_orchestration: 76, debugging_audit: 79, fast_iteration: 85 },
    xai: { backend_coding: 80, frontend_ui: 78, architecture_reasoning: 82, workflows_orchestration: 76, debugging_audit: 81, fast_iteration: 80 },
  };


  return {
    label: `${slug} (canary)`,
    lab,
    tier: templateSlug ? models[templateSlug].tier : "workhorse",
    baseCostIndex: templateSlug ? (models[templateSlug].baseCostIndex ?? 1.5) : 1.0,
    status: "canary",
    templateUsed: templateSlug,
    isNewProvisional: true,
    scoreBonus: templateSlug ? canaryBonus : 0,
    ...(templateSlug ? {} : { scores: labDefaults[lab] ?? { general: 78 } }),
  };
}

function isHardWalled(pool) {
  return !pool || !pool.available || pool.fiveHourUsed >= 95 || pool.weeklyUsed >= 98;
}

/**
 * The part of a pool's quota kept for hard work, when what is left has fallen inside it. Close to a
 * reset there is nothing left to save for, so the reserve fades to zero. Null outside the reserve.
 */
export function hardWorkReserve(pool, reservePct = DEFAULT_HARD_WORK_RESERVE_PCT) {
  if (!pool || pool.hasUsageLimits === false) return null;
  const windows = [
    { name: "weekly", used: pool.weeklyUsed, hours: pool.hoursToWeeklyReset, fade: WEEKLY_RESERVE_FADE_HOURS, resetsAt: pool.weeklyResetsAt },
    { name: "5h", used: pool.fiveHourUsed, hours: pool.hoursToFiveHourReset, fade: FIVE_HOUR_RESERVE_FADE_HOURS, resetsAt: pool.fiveHourResetsAt },
  ].filter(({ used, hours, fade }) => {
    const reserve = reservePct * (typeof hours === "number" ? clamp(hours / fade, 0, 1) : 1);
    return reserve > 0 && 100 - used <= reserve;
  });
  if (windows.length === 0) return null;
  return {
    detail: windows.map(({ name, used }) => `${round1(100 - used)}% ${name} left`).join(", "),
    // Both windows must reset before the pool is free again.
    until: windows.map((w) => w.resetsAt).filter(Boolean).sort().at(-1) ?? null,
  };
}

/**
 * Warnings about the chosen candidate: even the best one would spend quota kept for hard work, or
 * nothing available beats the attempt that failed.
 */
export function routeWarnings(candidate) {
  const { reserve, beatsFailure } = candidate;
  return {
    reserve: reserve
      ? {
          active: true,
          advice: "defer",
          until: reserve.until,
          message: `The best option is low on quota (${candidate.pool}: ${reserve.detail}), and the rest is kept for hard work. If this task can wait, do it after the reset.`,
        }
      : { active: false },
    ...(beatsFailure ? {} : { noUpgrade: true }),
  };
}

export function computeQuotaAdjustment(pool, avgWeeklyUsed, poolRule = {}) {
  if (isHardWalled(pool)) {
    return { adjustment: -60, detail: "hard-wall" };
  }
  if (pool.hasUsageLimits === false) {
    return { adjustment: 0, detail: "no-limit-data" };
  }

  let fiveHourPenalty = 0;
  if (pool.fiveHourUsed >= 85) fiveHourPenalty = -12;
  else if (pool.fiveHourUsed >= 70) fiveHourPenalty = -5;

  // Without a reset time, comparing with the average pool is the best signal left.
  const pace = weeklyPace(pool);
  let weeklyDelta = pace
    ? clamp(Math.log2(pace.ratio) * 10, -12, 12)
    : clamp(-(pool.weeklyUsed - avgWeeklyUsed) * 0.3, -10, 12);
  let capNote = null;
  if (
    weeklyDelta > 0 &&
    typeof poolRule?.capacityWeight === "number" &&
    Number.isFinite(poolRule.capacityWeight)
  ) {
    const weight = clamp(poolRule.capacityWeight, 0.05, 2.0);
    weeklyDelta *= weight;
    if (weight !== 1) capNote = `cap=${round2(weight)}`;
  }

  const total = round1(clamp(fiveHourPenalty + weeklyDelta, -18, 14));
  const parts = [
    pace
      ? `pace=${weeklyDelta >= 0 ? "+" : ""}${round1(weeklyDelta)}(x${pace.ratio})`
      : `eq=${round1(weeklyDelta)}`,
  ];
  if (capNote) parts.push(capNote);
  if (fiveHourPenalty !== 0) parts.push(`5h=${fiveHourPenalty}`);
  return { adjustment: total, detail: parts.join(",") };
}

export function computeTelemetryAdjustment(telemetry, modelKey, useCase) {
  const bucket = telemetry?.stats?.[modelKey]?.[useCase];
  if (!bucket || bucket.runs === 0) return 0;
  const prior = 3;
  const successRate = (bucket.successes + prior * 0.85) / (bucket.runs + prior);
  const auditCleanRate =
    bucket.audits > 0
      ? (bucket.cleanAudits + prior * 0.75) / (bucket.audits + prior)
      : 0.75;
  const combined = 0.65 * (successRate - 0.85) + 0.35 * (auditCleanRate - 0.75);
  return round1(clamp(combined * 18, -8, 5));
}

const DEFAULT_EFFORT_CALIBRATION = {
  usdPerBurnUnit: 0.8,
  costTokenExponent: 1.16,
  defaultTokenShares: { low: 0.14, medium: 0.18, high: 0.35, xhigh: 0.53, max: 1 },
};

/**
 * Quota burn for one model at one effort.
 * Published numbers win. A missing cost is scaled by output tokens from the nearest effort with a
 * published cost; `burnSource` says which path was used.
 */
export function resolveEffortBurn(modelSlug, effort, benchmarks = {}, baseCostIndex = 1.5) {
  const cal = { ...DEFAULT_EFFORT_CALIBRATION, ...(benchmarks.effortCalibration ?? {}) };
  const profile = benchmarks.models?.[modelSlug] ?? {};
  const efforts = profile.efforts ?? {};
  const own = efforts[effort];

  const toBurn = (usd) => round2(usd / cal.usdPerBurnUnit);
  if (typeof own?.costUsd === "number") {
    return { turnBurn: toBurn(own.costUsd), burnSource: "measured" };
  }

  const share = cal.defaultTokenShares;
  const anchors = Object.entries(efforts)
    .filter(([, e]) => typeof e.costUsd === "number")
    .map(([name, e]) => ({
      costUsd: e.costUsd,
      tokenRatio:
        own?.outputTokensK && e.outputTokensK
          ? own.outputTokensK / e.outputTokensK
          : (share[effort] ?? 1) / (share[name] ?? 1),
    }))
    .sort((a, b) => Math.abs(Math.log(a.tokenRatio)) - Math.abs(Math.log(b.tokenRatio)));
  if (anchors.length > 0) {
    const { costUsd, tokenRatio } = anchors[0];
    return {
      turnBurn: toBurn(costUsd * tokenRatio ** cal.costTokenExponent),
      burnSource: "estimated",
    };
  }

  // No published cost: scale the API price index, which is anchored at medium effort.
  const ratio = (share[effort] ?? share.medium) / share.medium;
  return {
    turnBurn: round2(baseCostIndex * ratio ** cal.costTokenExponent),
    burnSource: "price-only",
  };
}

export function evaluateBestEffortForModel({
  entry,
  modelSlug,
  scoreAt,
  baseCostIndex,
  useCase,
  floor,
  pool,
  benchmarks,
  budgetProfile = "pro_balanced",
  preferFast = false,
  forcedEffort = null,
  poolMaxEffort = null,
  effortCap = null,
  complexity = "normal",
  failedAttempt = null,
}) {
  const policy = COMPLEXITY_POLICY[complexity];
  const maxCredit = creditCap(policy, floor, pool);
  const profiles = benchmarks.budgetProfiles ?? {};
  const profileCfg = profiles[budgetProfile] ?? profiles.pro_balanced ?? {
    efficiencyWeight: 3.4,
    maxEffortHeavy: "high",
    maxEffortMid: "high",
    maxEffortWorkhorse: "xhigh",
    sessionDowngradeThreshold: 50,
    sessionEmergencyThreshold: 75,
  };

  const fiveHour = pool?.fiveHourUsed ?? 0;
  const weekly = pool?.weeklyUsed ?? 0;
  const pace = weeklyPace(pool);
  const weeklyTight = (threshold) => (pace ? pace.status === "slow_down" : weekly >= threshold);

  let burnSensitivity = fiveHour < 25 ? 0.85 : fiveHour < 50 ? 1.25 : fiveHour < 75 ? 2.0 : 3.0;
  if (pace) burnSensitivity /= clamp(pace.ratio, 0.5, policy.maxPaceRatio);
  else if (weekly >= 75) burnSensitivity += 0.6;
  else if (weekly < 20 && policy.maxPaceRatio > 1) burnSensitivity = Math.max(0.75, burnSensitivity * 0.85);
  burnSensitivity = round2(Math.min(burnSensitivity, policy.maxBurnSensitivity));

  const hasSelector = Boolean(
    entry.effortOptionId && Array.isArray(entry.allowedEfforts) && entry.allowedEfforts.length > 0,
  );
  if (!hasSelector) {
    const proxy = benchmarks.models?.[modelSlug]?.proxy ?? { model: modelSlug, effort: "medium" };
    const { turnBurn } = resolveEffortBurn(proxy.model, proxy.effort, benchmarks, baseCostIndex);
    const { score, basis } = scoreAt(null);
    const efficiencyPenalty = round1(-Math.log2(1 + turnBurn) * profileCfg.efficiencyWeight * burnSensitivity);
    return {
      effort: "auto",
      options: [],
      turnBurn,
      effectiveBenchmarkScore: score,
      scoreBasis: basis,
      efficiencyPenalty,
      burnSensitivity,
    };
  }

  const isHeavy = baseCostIndex >= 2.0;
  const isWorkhorse = baseCostIndex <= 1.0;

  let maxEffort = isHeavy
    ? profileCfg.maxEffortHeavy
    : isWorkhorse
      ? profileCfg.maxEffortWorkhorse
      : (profileCfg.maxEffortMid ?? "high");

  // Spend a clear surplus on quality. This runs first so every cap below still wins.
  if (policy.surplusEffortStep && pace?.ratio >= 1.5 && !SAVER_PROFILES.has(budgetProfile) && effortIndex(maxEffort) < effortIndex("xhigh")) {
    maxEffort = STANDARD_EFFORTS[effortIndex(maxEffort) + 1];
  }
  if (budgetProfile === "max_plan" && isHeavy && fiveHour >= 50) {
    maxEffort = capEffort(maxEffort, "high");
  }
  if (budgetProfile === "max_quality" && isHeavy && (fiveHour >= 35 || weeklyTight(70))) {
    maxEffort = capEffort(maxEffort, "high");
  }
  if (fiveHour >= profileCfg.sessionEmergencyThreshold) {
    maxEffort = capEffort(maxEffort, isHeavy ? "low" : "medium");
  } else if (policy.earlyDowngrades && fiveHour >= profileCfg.sessionDowngradeThreshold) {
    maxEffort = capEffort(maxEffort, isHeavy ? "medium" : "high");
  }
  if (policy.earlyDowngrades && weeklyTight(75) && isHeavy) {
    maxEffort = stepDownEffort(maxEffort, 1);
  }
  if (preferFast || useCase === "fast_iteration") {
    maxEffort = capEffort(maxEffort, isHeavy ? "medium" : "high");
  }
  if (poolMaxEffort && STANDARD_EFFORTS.includes(poolMaxEffort)) {
    maxEffort = capEffort(maxEffort, poolMaxEffort);
  }
  if (STANDARD_EFFORTS.includes(effortCap)) {
    maxEffort = capEffort(maxEffort, effortCap);
  }

  let candidateEfforts;
  if (forcedEffort && entry.allowedEfforts.includes(forcedEffort)) {
    candidateEfforts = [forcedEffort];
  } else {
    candidateEfforts = entry.allowedEfforts.filter((eff) => effortIndex(eff) <= effortIndex(maxEffort));
    if (candidateEfforts.length === 0) {
      candidateEfforts = [entry.allowedEfforts[0]];
    }
  }
  const untried = candidateEfforts.filter((eff) => entry.model !== failedAttempt?.model || eff !== failedAttempt.effort);
  if (untried.length > 0) candidateEfforts = untried;

  const evaluated = candidateEfforts.map((eff) => {
    const { turnBurn } = resolveEffortBurn(modelSlug, eff, benchmarks, baseCostIndex);
    const { score: effectiveBenchmarkScore, basis: scoreBasis } = scoreAt(eff);
    const efficiencyPenalty = round1(-Math.log2(1 + turnBurn) * profileCfg.efficiencyWeight * burnSensitivity);
    const netValue = round1(Math.min(effectiveBenchmarkScore, maxCredit) + efficiencyPenalty);
    return {
      effort: eff,
      options: [{ id: entry.effortOptionId, value: eff }],
      turnBurn,
      effectiveBenchmarkScore,
      scoreBasis,
      efficiencyPenalty,
      burnSensitivity,
      netValue,
    };
  });

  const reachesFloor = evaluated.filter((e) => e.effectiveBenchmarkScore >= floor);
  const beatsFailure = evaluated.filter((e) => !(e.effectiveBenchmarkScore <= failedAttempt?.score));
  const both = reachesFloor.filter((e) => beatsFailure.includes(e));
  const pickPool = [both, reachesFloor, beatsFailure].find((list) => list.length > 0) ?? evaluated;
  return orderByValue(pickPool, (e) => e.netValue, policy.nearTie)[0];
}

/** Best value first, but among options within `nearTie` of the best one left, the cheapest goes first. */
function orderByValue(items, valueOf, nearTie) {
  const rest = [...items];
  const ordered = [];
  while (rest.length > 0) {
    const best = Math.max(...rest.map(valueOf));
    const next = rest
      .filter((item) => best - valueOf(item) <= nearTie + 1e-9)
      .sort((a, b) => a.turnBurn - b.turnBurn || b.effectiveBenchmarkScore - a.effectiveBenchmarkScore)[0];
    ordered.push(next);
    rest.splice(rest.indexOf(next), 1);
  }
  return ordered;
}

// Scores one model profile for one area, including the head start given to a model we know little about.
function areaScorer(slug, useCase, benchmarks) {
  const profile = benchmarks.models?.[slug] ?? inferProvisionalProfile(slug, benchmarks);
  const scoringProfile = benchmarks.models?.[profile.templateUsed] ?? profile;
  const scoreAt = (effort) => {
    const { score, basis } = resolveAreaScore(scoringProfile, useCase, effort, benchmarks);
    return { score: round1(clamp(score + (profile.scoreBonus ?? 0), 0, 100)), basis };
  };
  return { profile, scoreAt };
}

export function rankModelsForUseCase({
  useCase,
  role = null,
  liveState,
  benchmarks,
  telemetry,
  config = {},
  excludeLabs = [],
  diversityBonusLabs = [],
  preferFast = false,
  budgetProfile = "pro_balanced",
  inFlightByPool = {},
  effortCap = null,
  complexity = "normal",
  failedAttempt = null,
}) {
  const level = COMPLEXITY_LEVELS.includes(complexity) ? complexity : "normal";
  const policy = COMPLEXITY_POLICY[level];
  const activePools = Object.values(liveState.pools).filter((p) => p.available && p.hasUsageLimits !== false);
  const avgWeeklyUsed =
    activePools.length > 0
      ? round1(activePools.reduce((sum, p) => sum + p.weeklyUsed, 0) / activePools.length)
      : 0;

  // An area with a score cap already has a floor set for easy work.
  const floorOffset = benchmarks.areaScoreCaps?.[useCase] === undefined ? policy.floorOffset : 0;
  const floor = (benchmarks.roleFloors?.[useCase] ?? 75) + floorOffset;
  const reservePct = config.hardWorkReservePct ?? benchmarks.hardWorkReservePct ?? DEFAULT_HARD_WORK_RESERVE_PCT;
  // Area caps say extra quality is wasted. A failure proves it was not, so compare without them.
  const scoring = failedAttempt ? { ...benchmarks, areaScoreCaps: {} } : benchmarks;
  const failed = failedAttempt
    ? { ...failedAttempt, score: areaScorer(failedAttempt.model, useCase, scoring).scoreAt(failedAttempt.effort).score }
    : null;
  const ranked = [];
  const restrictedFallback = [];

  for (const entry of liveState.catalog) {
    const { profile, scoreAt } = areaScorer(entry.model, useCase, scoring);
    const lab = profile.lab ?? inferLabFromSlug(entry.model);
    if (excludeLabs.includes(lab)) continue;

    const poolRule = resolvePoolRule(entry.pool, benchmarks, config);
    const disallowedByRole = Boolean(
      role && Array.isArray(poolRule.allowedRoles) && !poolRule.allowedRoles.includes(role),
    );
    const disallowedByUseCase = Boolean(
      Array.isArray(poolRule.allowedUseCases) && !poolRule.allowedUseCases.includes(useCase),
    );
    const isRestricted = disallowedByRole || disallowedByUseCase;

    const offeredEfforts = entry.effortOptionId && entry.allowedEfforts?.length > 0 ? entry.allowedEfforts : [null];
    const benchmarkScore = Math.max(...offeredEfforts.map((eff) => scoreAt(eff).score));
    const baseCostIndex = typeof profile.baseCostIndex === "number" ? profile.baseCostIndex : 1.5;

    const forcedEffort = config.forcedEfforts?.[entry.model] ?? profile.forcedEffort ?? null;
    const pool = liveState.pools[entry.pool];
    const effPick = evaluateBestEffortForModel({
      entry,
      modelSlug: profile.templateUsed ?? entry.model,
      scoreAt,
      baseCostIndex,
      useCase,
      floor,
      pool,
      benchmarks,
      budgetProfile,
      preferFast,
      forcedEffort,
      poolMaxEffort: typeof poolRule.maxEffort === "string" ? poolRule.maxEffort : null,
      effortCap,
      complexity: level,
      failedAttempt: failed,
    });

    const reserve = policy.reservePenalty === 0 ? null : hardWorkReserve(pool, reservePct);
    const reservePenalty = reserve ? policy.reservePenalty : 0;
    const quota = computeQuotaAdjustment(pool, avgWeeklyUsed, poolRule);
    const activeOnPool = Math.max(0, Number(inFlightByPool?.[entry.pool] ?? 0));
    let inFlightPenalty = 0;
    let burstDetail = null;
    if (typeof poolRule.maxParallel === "number" && activeOnPool >= poolRule.maxParallel) {
      inFlightPenalty = -45;
      burstDetail = `burst=capped(${activeOnPool}/${poolRule.maxParallel})`;
    } else if (activeOnPool > 0) {
      inFlightPenalty = -Math.min(18, activeOnPool * 6);
      burstDetail = `burst=${inFlightPenalty}(x${activeOnPool})`;
    }

    const modelKey = `${entry.instanceId}/${entry.model}`;
    const telemetryAdjustment = computeTelemetryAdjustment(telemetry, modelKey, useCase);
    const diversityBonus = diversityBonusLabs.includes(lab) ? 6 : 0;
    const trueScore = effPick.effectiveBenchmarkScore;
    const creditedScore = round1(Math.min(trueScore, creditCap(policy, floor, pool)));
    const beatsFailure = !(trueScore <= failed?.score);
    const meetsFloor = trueScore >= floor && beatsFailure;
    const totalScore = round1(
      creditedScore +
        effPick.efficiencyPenalty +
        quota.adjustment +
        reservePenalty +
        inFlightPenalty +
        telemetryAdjustment +
        diversityBonus,
    );

    const reasonParts = [
      `${effPick.effort} (burn=${effPick.turnBurn}x, eff=${effPick.efficiencyPenalty})`,
      `bench=${trueScore}/${benchmarkScore}${creditedScore < trueScore ? ` credited=${creditedScore}` : ""}${effPick.scoreBasis === "measured" ? "" : ` ${effPick.scoreBasis}`}`,
      `quota=${quota.adjustment >= 0 ? "+" : ""}${quota.adjustment} (${entry.pool}:${pool?.weeklyUsed ?? 100}%w/${pool?.fiveHourUsed ?? 100}%5h, ${quota.detail})`,
    ];
    if (reserve) reasonParts.push(`reserve=${reservePenalty} (${reserve.detail}, kept for hard work)`);
    if (burstDetail) reasonParts.push(burstDetail);
    if (isRestricted) reasonParts.push("pool-restricted-fallback");
    if (forcedEffort && effPick.effort === forcedEffort) reasonParts.push("pinned");
    if (telemetryAdjustment !== 0) reasonParts.push(`tel=${telemetryAdjustment >= 0 ? "+" : ""}${telemetryAdjustment}`);
    if (diversityBonus > 0) reasonParts.push(`div=+${diversityBonus}`);
    if (trueScore < floor) reasonParts.push(`below-floor(<${floor})`);
    if (!beatsFailure) reasonParts.push(`not-above-failed(${failed.model}@${failed.effort ?? "auto"}=${failed.score})`);
    if (profile.isNewProvisional) reasonParts.push("new-canary");

    const baseLabel = profile.label ?? entry.cacheName ?? entry.model;
    const label = entry.instanceId === entry.driver ? baseLabel : `${baseLabel} [${entry.instanceId}]`;

    const candidate = {
      instanceId: entry.instanceId,
      model: entry.model,
      label:
        entry.driver === "antigravity" && lab !== "google"
          ? `${label} (3P)`
          : label,
      lab,
      pool: entry.pool,
      effort: effPick.effort,
      options: effPick.options,
      turnBurn: effPick.turnBurn,
      baseCostIndex,
      benchmarkScore,
      effectiveBenchmarkScore: trueScore,
      ...(creditedScore < trueScore ? { creditedScore } : {}),
      scoreBasis: effPick.scoreBasis,
      efficiencyPenalty: effPick.efficiencyPenalty,
      quotaAdjustment: quota.adjustment,
      hardWalled: isHardWalled(pool),
      reserve,
      inFlightPenalty,
      telemetryAdjustment,
      diversityBonus,
      totalScore,
      meetsFloor,
      beatsFailure,
      isNewProvisional: Boolean(profile.isNewProvisional),
      reason: reasonParts.join(" | "),
    };

    if (isRestricted) restrictedFallback.push(candidate);
    else ranked.push(candidate);
  }

  // An exhausted pool cannot do the work, so pools kept for other roles step in before it.
  const finalList = ranked.some((c) => !c.hardWalled) ? ranked : [...ranked, ...restrictedFallback];
  // Repeating the failed model at the same quality or less is the last resort among usable options.
  const tier = (c) =>
    (c.hardWalled ? 8 : 0) +
    (c.model === failed?.model && !c.beatsFailure ? 4 : 0) +
    (c.effectiveBenchmarkScore >= floor ? 0 : 2) +
    (c.beatsFailure ? 0 : 1);
  const tiers = [...new Set(finalList.map(tier))].sort((a, b) => a - b);

  return {
    avgWeeklyUsed,
    floor,
    ranked: tiers.flatMap((t) => orderByValue(finalList.filter((c) => tier(c) === t), (c) => c.totalScore, policy.nearTie)),
  };
}

// --- Smart Adaptive Verification Policy -------------------------------------------------------

// JS `\b` is ASCII-only, so it misses boundaries next to accented letters ("tú", "botón").
function wordRe(...alternatives) {
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternatives.join("|")})(?![\\p{L}\\p{N}_])`, "u");
}

const CRITICAL_RISK_RE = wordRe(
  "security|seguridad",
  "auth|authentication|authorization|autenticaci[oó]n|autorizaci[oó]n|oauth2?|jwt|rbac|acls?|permissions?|permisos?",
  "crypto|cryptography|encrypt(?:s|ed|ion)?|cifrado|secrets?|credentials?|credencial(?:es)?",
  "owasp|xss|csrf|sqli|injections?|inyecci[oó]n|pentest|vuln(?:s|erabilidad(?:es)?|erability|erabilities)?",
  "payments?|pagos?|billing|stripe|checkout|invoices?|facturas?|financial|financier[oa]s?|ledger|accounting|contabilidad",
  "production|producci[oó]n|deploy(?:s|ed|ing|ment|ments)?|despliegues?|desplegar",
  "migrations?|migraci[oó]n|migraciones|schema drop|drop (?:schema|table|database)|destructive|destructiv[oa]s?",
  "terraform|kubernetes|backups?|restore",
);

const HIGH_RISK_RE = wordRe(
  "databases?|bases? de datos|sql|concurrency|concurrencia|race conditions?|locks?|locking|distributed|distribuid[oa]s?",
  "cache invalidation|state machines?|parsers?|compilers?",
  "ooxml|xlsx|formulas?|f[oó]rmulas?|pivot\\p{L}*",
  "compliance|gdpr|hipaa|webhooks?|queues?|workers?",
  "refactor(?:s|ed|ing|iza|izar|izaci[oó]n)?",
);

const LOW_RISK_RE = wordRe(
  "typos?|renam(?:e|es|ed|ing)|renombra\\p{L}*|readme|docs?|documentation|documentaci[oó]n|copy|textos?",
  "comments?|comentarios?|docstrings?|format(?:s|ting)?|formato|lint(?:ing)?|css|colou?rs?|spacing|padding|icons?|labels?",
  "changelog|examples?|mocks?|quick|r[aá]pid[oa]s?|peque[nñ][oa]s?|minor|trivial|ajustes? menor(?:es)?",
  "buttons?|bot[oó]n|botones",
);

const LARGE_SCOPE_RE = wordRe(
  "full(?![- ]?(?:width|height|screen|bleed))|complete|entire|whole|end[- ]?to[- ]?end|e2e",
  "multi[- ]?(?:file|phase|step|module|service|agent)s?|from scratch|desde cero|rewrite|reescribir",
  "redesign|redise[nñ](?:o|ar)|arquitectura|architecture|migrations?|migraci[oó]n|sistema completo",
  "platform|plataforma|major refactor|refactorizaci[oó]n completa|big plan|plan grande|epic|roadmap",
);

// A plain value change: "change X from 30 to 60", "set X to 5", "cambia X de 30 a 60".
const VALUE = "[\"'`]?(?:[-+$€]?\\d[\\p{L}\\p{N}.,%]*|true|false|on|off)[\"'`]?";
const UNIT = "(?: (?:ms|millis\\p{L}*|milisegundos?|s|secs?|seconds?|segundos?|mins?|minut\\p{L}+|hours?|horas?|days?|d[ií]as?|px|rem|em|[kmg]b|percent|por ciento|%))?";
const SMALL_SCOPE_RE = wordRe(
  `(?:change|set|update|bump|increase|decrease|raise|lower|reduce) (?:\\S+ ){1,8}?from ${VALUE}${UNIT} to ${VALUE}`,
  `(?:change|set(?! up)) (?:\\S+ ){1,6}?to ${VALUE}`,
  `(?:cambia|sube|baja|aumenta|reduce|actualiza|reduci|subi)r? (?:\\S+ ){1,8}?de ${VALUE}${UNIT} a ${VALUE}`,
  `(?:cambia|pon|pone|establece|fija|ajusta)r? (?:\\S+ ){1,6}?a ${VALUE}`,
  "small|peque[nñ][oa]s?|tiny|quick|r[aá]pid[oa]s?|single[- ]?file|un archivo|one[- ]?liner|minor|menor(?:es)?",
  "tweaks?|ajustes?|typos?|renam(?:e|ing)|renombra\\p{L}*|hotfix|patch|solo cambia\\p{L}*|just update|only change",
  "add (?:a )?button|cambia(?:r)? (?:el )?color|update (?:the )?text",
);

const INTERACTIVE_RE = wordRe(
  "live|en vivo|iterat\\p{L}*|t[uú] a t[uú]|preview|prototype|prototipo|playground|tweak\\p{L}*|ajust\\p{L}*",
  "polish|pulir|explor\\p{L}*|draft|borrador|interactive|interactiv[oa]|step by step|paso a paso|vamos viendo",
);

const AUDIT_WORDS = "audit(?:or[ií]a|ar)?|aud[ií]ta(?:lo|la)?|code review|cross[- ]?family|security review|pentest";
const EXPLICIT_AUDIT_RE = wordRe(
  AUDIT_WORDS,
  "verify thoroughly|verif[ií]ca(?:r|lo|la|rlo|rla)? a fondo|double[- ]?check",
  "second opinion|segunda opini[oó]n|revisi[oó]n profunda",
);
// "audit log" is a product feature and "skip the audit" is an opt-out; neither requests an audit.
const NON_REQUEST_AUDIT_RE = new RegExp(
  [
    wordRe("audit[- ]?(?:log|trail|event|table|record|history|entr)\\p{L}*").source,
    wordRe("(?:log|logs|registros?|tablas?|historial|bit[aá]cora) de auditor[ií]a").source,
    wordRe(
      `(?:without|skip|no|sin|do not|don['’]t|no hagas|omite|omitir) (?:(?:do|run|an?|the|any|una?|la|full|cross[- ]?family) ){0,3}(?:${AUDIT_WORDS})`,
    ).source,
  ].join("|"),
  "gu",
);

export function classifyTaskRisk(task) {
  const text = normalizeTaskText(task);
  if (CRITICAL_RISK_RE.test(text)) return "critical";
  if (HIGH_RISK_RE.test(text)) return "high";
  if (LOW_RISK_RE.test(text)) return "low";
  return "medium";
}

export function classifyTaskScope(
  task,
  { filesChanged = null, mode = "full", detectedTaskType = null, longPromptScope = "large" } = {},
) {
  if (typeof filesChanged === "number" && Number.isFinite(filesChanged)) {
    if (filesChanged <= 3) return "small";
    return filesChanged <= 10 ? "medium" : "large";
  }
  const text = normalizeTaskText(task);
  const listItems = text.match(/^\s*(?:[-*•]|\d+[.)])\s+/gm)?.length ?? 0;
  if (LARGE_SCOPE_RE.test(text)) return "large";
  if (text.length >= 600 || listItems >= 4) return longPromptScope;
  if (SMALL_SCOPE_RE.test(text)) return "small";
  if (mode === "quick" || detectedTaskType === "fast_iteration") return "small";
  return "medium";
}

/** How hard a task looks from its size and risk, for callers that did not say. */
export function inferComplexity({ scope, risk }) {
  const risky = risk === "high" || risk === "critical";
  if (scope === "large" || (risky && scope !== "small")) return "hard";
  return scope === "small" && !risky ? "easy" : "normal";
}

/** Complexity of one role's part of the task. Plans and audits are not easier because the change is. */
function complexityForRole(role, taskComplexity) {
  if (role === "quick") return "easy";
  if (role === "planner" || role === "auditor") return taskComplexity === "hard" ? "hard" : "normal";
  return taskComplexity;
}

function nextComplexity(level) {
  return COMPLEXITY_LEVELS[Math.min(COMPLEXITY_LEVELS.indexOf(level) + 1, COMPLEXITY_LEVELS.length - 1)];
}

/** `{ model, effort }` of a try that gave bad work, or null when it is not usable. */
function parseFailedAttempt(raw) {
  const model = typeof raw?.model === "string" ? raw.model.trim() : "";
  if (!model) return null;
  return { model, effort: STANDARD_EFFORTS.includes(raw.effort) ? raw.effort : null };
}

export function detectInteractiveSignals(task) {
  return INTERACTIVE_RE.test(normalizeTaskText(task));
}

export function detectExplicitAuditRequest(task) {
  return EXPLICIT_AUDIT_RE.test(normalizeTaskText(task).replace(NON_REQUEST_AUDIT_RE, " "));
}

export function resolveVerificationPolicy(benchmarks = {}, config = {}, overrideMode = null) {
  const policy = {
    ...DEFAULT_VERIFICATION_POLICY,
    ...sanitizeVerificationConfig(benchmarks?.defaultVerificationPolicy),
    ...sanitizeVerificationConfig(config?.verification),
  };
  if (VERIFICATION_MODES.includes(overrideMode)) policy.mode = overrideMode;
  return policy;
}

/** Audit tier for an auditor route: explicit tier wins, otherwise "full" only for high stakes. */
export function resolveAuditTier(auditTier, { riskLevel, scope } = {}) {
  if (AUDIT_TIERS.includes(auditTier)) return auditTier;
  return riskLevel === "critical" || riskLevel === "high" || scope === "large" ? "full" : "light";
}

/** Ranking parameters that bound an audit's cost for its tier. */
export function auditTierLimits(policy, auditTier) {
  return auditTier === "light"
    ? { effortCap: policy.lightAuditMaxEffort, preferFast: true }
    : { effortCap: policy.fullAuditMaxEffort, preferFast: false };
}

export function toDelegateTarget(candidate) {
  const options = {};
  for (const opt of candidate.options ?? []) {
    if (opt && typeof opt.id === "string") options[opt.id] = opt.value;
  }
  return {
    providerInstanceId: candidate.instanceId,
    model: candidate.model,
    ...(Object.keys(options).length > 0 ? { options } : {}),
  };
}

function assessImplementerConfidence({ implementer, telemetry, useCase, floor, policy }) {
  const base = implementer?.effectiveBenchmarkScore ?? 75;
  let score = base;
  let telemetryCaution = false;

  const bucket = telemetry?.stats?.[`${implementer?.instanceId}/${implementer?.model}`]?.[useCase];
  if (bucket) {
    const cleanRate = bucket.audits > 0 ? bucket.cleanAudits / bucket.audits : 1;
    if (bucket.audits >= 2 && cleanRate < policy.minTelemetryCleanRateToSkip) {
      score -= 6;
      telemetryCaution = true;
    } else if (bucket.runs >= 3 && bucket.successes / bucket.runs >= 0.9 && cleanRate >= 0.85) {
      score += 2;
    }
  }
  if (implementer?.isNewProvisional) score -= 8;
  if (implementer?.meetsFloor === false) score -= 10;

  const confidence = round1(clamp(score, 0, 100));
  const highConfidence =
    confidence >= policy.minConfidenceToSkip &&
    base - floor >= policy.minMarginOverFloorToSkip &&
    !implementer?.isNewProvisional &&
    implementer?.meetsFloor !== false &&
    !telemetryCaution;
  return { confidence, highConfidence, telemetryCaution };
}

/** Zero-quota outcomes for smart modes; returns null when an audit is warranted. */
function matchSmartSkipGate({ policy, mode, role, complexity, detectedTaskType, risk, scope, interactive, checksPass, highConfidence }) {
  const routine = risk === "low" || risk === "medium";
  const quick = complexity === "easy" || mode === "quick" || role === "quick" || detectedTaskType === "fast_iteration";

  if (policy.skipInQuickMode && quick && risk !== "critical") {
    return { decision: "skip", reason: "Quick or easy task without critical risk." };
  }
  if (policy.skipInInteractive && interactive && risk !== "critical" && scope !== "large") {
    return { decision: "self_check", reason: "Interactive session: live user feedback replaces a separate audit." };
  }
  if (policy.skipSmallScope && scope === "small" && routine) {
    return { decision: "skip", reason: `Small scope with ${risk} risk.` };
  }
  if (scope === "small" && risk === "high" && highConfidence && checksPass) {
    return { decision: "self_check", reason: "Small high-risk change by a high-confidence implementer with passing checks." };
  }
  if (highConfidence && scope !== "large" && routine) {
    return {
      decision: checksPass ? "skip" : "self_check",
      reason: `High-confidence implementer on ${risk}-risk work${checksPass ? " with passing checks" : "; local checks are enough"}.`,
    };
  }
  if (policy.skipWhenChecksPass && checksPass && scope !== "large" && routine) {
    return { decision: "skip", reason: `Automated checks pass on ${risk}-risk work.` };
  }
  return null;
}

function pickSmartAuditTier({ risk, scope, checksPass, highConfidence }) {
  if (risk === "critical") return scope === "small" && checksPass ? "light" : "full";
  if (scope === "large") return risk === "high" ? "full" : "light";
  if (risk === "high") return highConfidence ? "light" : "full";
  return "light";
}

export function evaluateVerificationPolicy({
  task = "",
  mode = "full",
  role = "implementer",
  detectedTaskType = null,
  implUseCase = null,
  implementer = null,
  floor = 78,
  liveState,
  benchmarks,
  telemetry,
  config = {},
  budgetProfile = "pro_balanced",
  inFlightByPool = {},
  scope = "auto",
  risk = "auto",
  interactive = null,
  hasAutomatedChecks = false,
  filesChanged = null,
  verificationMode = null,
  complexity = null,
} = {}) {
  const policy = resolveVerificationPolicy(benchmarks, config, verificationMode);
  const riskLevel = RISK_LEVELS.includes(risk) ? risk : classifyTaskRisk(task);
  const scopeLevel = SCOPE_LEVELS.includes(scope)
    ? scope
    : classifyTaskScope(task, { filesChanged, mode, detectedTaskType });
  const isInteractive = typeof interactive === "boolean" ? interactive : detectInteractiveSignals(task);
  const checksPass = hasAutomatedChecks === true;
  const explicitAudit = mode === "audit" || role === "auditor" || detectExplicitAuditRequest(task);

  const { confidence, highConfidence, telemetryCaution } = assessImplementerConfidence({
    implementer,
    telemetry,
    useCase: implUseCase || detectedTaskType || "general",
    floor,
    policy,
  });

  const pools = liveState?.pools ?? {};
  const isStressed = (p) =>
    isHardWalled(p) ||
    (p.hasUsageLimits !== false &&
      (p.fiveHourUsed >= policy.auditorPoolStress5h ||
        p.weeklyUsed >= Math.max(WEEKLY_NEARLY_SPENT, policy.auditorPoolStressWeekly) ||
        (p.weeklyUsed >= policy.auditorPoolStressWeekly &&
          (weeklyPace(p)?.status ?? "slow_down") === "slow_down")));

  const pickAuditor = (tier) => {
    const { ranked } = rankModelsForUseCase({
      useCase: auditorUseCaseFor(detectedTaskType ?? implUseCase),
      role: "auditor",
      liveState: { pools, catalog: liveState?.catalog ?? [] },
      benchmarks: benchmarks ?? {},
      telemetry,
      config,
      excludeLabs: implementer?.lab ? [implementer.lab] : [],
      budgetProfile,
      inFlightByPool,
      complexity: complexityForRole("auditor", complexity ?? inferComplexity({ scope: scopeLevel, risk: riskLevel })),
      ...auditTierLimits(policy, tier),
    });
    return (
      ranked.find((c) => c.meetsFloor && !isStressed(pools[c.pool])) ??
      ranked.find((c) => !isHardWalled(pools[c.pool])) ??
      null
    );
  };

  const reasons = [];
  let decision = null;
  let targetTier = null;
  let auditor = null;
  let auditorPoolStressed = false;
  let downgradedByStress = false;

  if (explicitAudit) {
    targetTier = resolveAuditTier("auto", { riskLevel, scope: scopeLevel });
    reasons.push("Audit explicitly requested.");
  } else if (policy.mode === "off") {
    decision = scopeLevel === "small" ? "skip" : "self_check";
    reasons.push("Cross-family verification is turned off.");
  } else if (policy.mode === "always") {
    targetTier = riskLevel === "critical" || scopeLevel === "large" ? "full" : "light";
    reasons.push("Verification mode is set to always audit.");
  } else {
    const gate = matchSmartSkipGate({
      policy,
      mode,
      role,
      complexity,
      detectedTaskType,
      risk: riskLevel,
      scope: scopeLevel,
      interactive: isInteractive,
      checksPass,
      highConfidence,
    });
    if (gate) {
      decision = gate.decision;
      reasons.push(gate.reason);
    } else {
      targetTier = pickSmartAuditTier({ risk: riskLevel, scope: scopeLevel, checksPass, highConfidence });
      if (riskLevel === "critical" || riskLevel === "high") reasons.push(`${riskLevel} risk.`);
      if (scopeLevel === "large") reasons.push("Large scope.");
      if (!highConfidence) reasons.push(`Implementer confidence ${confidence} is not high enough to skip an audit.`);
    }
  }
  if (telemetryCaution) reasons.push("Implementer has a low clean-audit rate in local telemetry.");

  if (targetTier) {
    const degradeToSelfCheck = (reason) => {
      decision = "self_check";
      auditor = null;
      downgradedByStress = true;
      reasons.push(reason);
    };
    const degradeToLight = (reason) => {
      targetTier = "light";
      auditor = pickAuditor("light");
      downgradedByStress = true;
      reasons.push(reason);
    };

    const smart = !explicitAudit && policy.mode !== "always";
    auditor = pickAuditor(targetTier);
    auditorPoolStressed = !auditor || isStressed(pools[auditor.pool]);

    if (!auditor) {
      degradeToSelfCheck("No cross-family auditor with available quota.");
    } else if (policy.downgradeUnderStress && auditorPoolStressed) {
      if (targetTier === "full" && (!smart || riskLevel === "critical")) {
        degradeToLight(`Auditor pool ${auditor.pool} is under quota stress: full audit reduced to light.`);
      } else if (smart || (!explicitAudit && riskLevel === "low")) {
        degradeToSelfCheck(`Auditor pool ${auditor.pool} is under quota stress: audit replaced by self-check.`);
      }
    } else if (
      smart &&
      targetTier === "light" &&
      (budgetProfile === "pro_saver" || budgetProfile === "api_budget") &&
      riskLevel !== "critical" &&
      riskLevel !== "high"
    ) {
      degradeToSelfCheck(`Budget profile ${budgetProfile} skips optional light audits.`);
    }
    decision ??= `cross_family_${targetTier}`;
  }

  const shouldAudit = decision === "cross_family_light" || decision === "cross_family_full";
  const auditTier = shouldAudit ? targetTier : null;
  const confirmRequired = shouldAudit && !explicitAudit && policy.mode === "smart_confirm";
  const recommendedAuditor = shouldAudit
    ? {
        providerInstanceId: auditor.instanceId,
        model: auditor.model,
        label: auditor.label,
        lab: auditor.lab,
        pool: auditor.pool,
        effort: auditor.effort,
        turnBurn: auditor.turnBurn,
        effectiveBenchmarkScore: auditor.effectiveBenchmarkScore,
        reason: auditor.reason,
        delegateTarget: toDelegateTarget(auditor),
      }
    : null;

  return {
    decision,
    shouldAudit,
    confirmRequired,
    auditTier,
    policyMode: policy.mode,
    riskLevel,
    scope: scopeLevel,
    interactive: isInteractive,
    hasAutomatedChecks: checksPass,
    explicitAudit,
    implementerConfidence: confidence,
    highConfidence,
    auditorPoolStressed,
    downgradedByStress,
    estimatedAuditBurn: recommendedAuditor?.turnBurn ?? null,
    recommendedAuditor,
    confirmPrompt: confirmRequired
      ? `Run a ${auditTier} cross-family audit with ${auditor.label} (${auditor.model}@${auditor.effort}, ~${auditor.turnBurn}x burn on ${auditor.pool})? Risk: ${riskLevel}, scope: ${scopeLevel}.`
      : null,
    reasons,
  };
}

export function buildRoutingPlan({
  task = "",
  taskType = "auto",
  mode = "full",
  budgetProfile = null,
  t3Home,
  configPath,
  benchmarksPath,
  telemetryPath,
  liveStateOverride = null,
  configOverride = null,
  benchmarksOverride = null,
  telemetryOverride = null,
  inFlightByPool = {},
  nowMs = Date.now(),
  scope = "auto",
  risk = "auto",
  interactive = null,
  hasAutomatedChecks = false,
  filesChanged = null,
  verificationMode = null,
  role = "implementer",
  excludeLab = null,
  complexity = null,
  failedAttempt = null,
} = {}) {
  const config = configOverride ?? readUserConfig({ t3Home, configPath });
  const benchmarks =
    benchmarksOverride ?? readBenchmarks({ t3Home, configPath, benchmarksPath, configOverride: config });
  const telemetry =
    telemetryOverride ?? readTelemetry({ t3Home, telemetryPath });
  const liveState =
    liveStateOverride ?? readLiveProviderState({ nowMs, t3Home, configPath, configOverride: config });

  const requestedProfile = budgetProfile || config.budgetProfile || "pro_balanced";
  const resolvedProfile = benchmarks.budgetProfiles?.[requestedProfile]
    ? requestedProfile
    : "pro_balanced";

  const detectedTaskType =
    taskType && taskType !== "auto" && USE_CASES.includes(taskType)
      ? taskType
      : classifyTaskType(task);

  const plannerUseCase = plannerUseCaseFor(detectedTaskType);
  const auditorUseCase = auditorUseCaseFor(detectedTaskType);

  const implUseCase = mode === "quick" ? "fast_iteration" : detectedTaskType;

  const riskLevel = RISK_LEVELS.includes(risk) ? risk : classifyTaskRisk(task);
  const scopeLevel = SCOPE_LEVELS.includes(scope)
    ? scope
    : classifyTaskScope(task, { filesChanged, mode, detectedTaskType });
  // Agents write long briefs for simple work, so length alone does not make a task hard.
  const sizeForComplexity = SCOPE_LEVELS.includes(scope)
    ? scope
    : classifyTaskScope(task, { filesChanged, mode, detectedTaskType, longPromptScope: "medium" });
  const given = COMPLEXITY_LEVELS.includes(complexity) ? complexity : null;
  const taskComplexity = given ?? (mode === "quick" ? "easy" : inferComplexity({ scope: sizeForComplexity, risk: riskLevel }));
  const failed = parseFailedAttempt(failedAttempt);
  // What the caller said applies to the role it asked about. The other roles only see the task.
  const forRole = (name) => {
    const inferred = complexityForRole(name, taskComplexity);
    if (name !== role) return { role: name, complexity: inferred };
    return { role: name, complexity: given ?? (failed ? nextComplexity(inferred) : inferred), failedAttempt: failed };
  };
  const routed = forRole(role);

  const plannerRank = rankModelsForUseCase({
    useCase: plannerUseCase,
    ...forRole("planner"),
    liveState,
    benchmarks,
    telemetry,
    config,
    budgetProfile: resolvedProfile,
    inFlightByPool,
  });

  const implRank = rankModelsForUseCase({
    useCase: implUseCase,
    ...forRole("implementer"),
    liveState,
    benchmarks,
    telemetry,
    config,
    preferFast: mode === "quick",
    budgetProfile: resolvedProfile,
    inFlightByPool,
  });

  const topImplLab = implRank.ranked[0]?.lab ?? null;
  const distinctLabs = Array.from(new Set(implRank.ranked.map((r) => r.lab)));
  const otherLabs = topImplLab ? distinctLabs.filter((l) => l !== topImplLab) : [];

  const policy = resolveVerificationPolicy(benchmarks, config, verificationMode);
  const rankAuditors = (tier) =>
    rankModelsForUseCase({
      useCase: auditorUseCase,
      ...forRole("auditor"),
      liveState,
      benchmarks,
      telemetry,
      config,
      diversityBonusLabs: otherLabs,
      budgetProfile: resolvedProfile,
      inFlightByPool,
      ...auditTierLimits(policy, tier),
    });
  const auditorRank = rankAuditors("full");
  const auditorLightRank = rankAuditors("light");

  const quickRank = rankModelsForUseCase({
    useCase: "fast_iteration",
    ...forRole("quick"),
    liveState,
    benchmarks,
    telemetry,
    config,
    preferFast: true,
    budgetProfile: resolvedProfile,
    inFlightByPool,
  });

  // Judge the model that will actually do the work. For audits, `excludeLab` names the lab of the
  // implementer being audited; otherwise it filters who may implement.
  const isQuickRole = role === "quick";
  const workerRank = isQuickRole ? quickRank : implRank;
  const implementer =
    role === "auditor" && excludeLab
      ? (workerRank.ranked.find((c) => c.lab === excludeLab) ?? { lab: excludeLab })
      : role !== "planner" && excludeLab
        ? (workerRank.ranked.find((c) => c.lab !== excludeLab) ?? null)
        : (workerRank.ranked[0] ?? null);

  const verification = evaluateVerificationPolicy({
    task,
    mode,
    role,
    detectedTaskType,
    implUseCase: isQuickRole ? "fast_iteration" : implUseCase,
    implementer,
    floor: workerRank.floor,
    liveState,
    benchmarks,
    telemetry,
    config,
    budgetProfile: resolvedProfile,
    inFlightByPool,
    scope: scopeLevel,
    risk: riskLevel,
    interactive,
    hasAutomatedChecks,
    verificationMode,
    complexity: routed.complexity,
  });

  const newModelsDetected = Array.from(
    new Map(
      liveState.catalog
        .filter((e) => !benchmarks.models?.[e.model])
        .map((e) => [e.model, `${e.instanceId}/${e.model}`]),
    ).values(),
  );

  return {
    checkedAt: liveState.checkedAt,
    budgetProfile: resolvedProfile,
    detectedTaskType,
    plannerUseCase,
    implUseCase,
    auditorUseCase,
    complexity: routed.complexity,
    complexitySource: given ? "given" : "inferred",
    failedAttempt: failed,
    avgWeeklyUsed: implRank.avgWeeklyUsed,
    pools: liveState.pools,
    newModelsDetected,
    planner: plannerRank.ranked.slice(0, 6),
    implementer: implRank.ranked.slice(0, 6),
    auditor: auditorRank.ranked.slice(0, 6),
    auditorLight: auditorLightRank.ranked.slice(0, 6),
    quick: quickRank.ranked.slice(0, 6),
    verification,
  };
}

export function scanModelRadar({
  nowMs = Date.now(),
  maxBenchmarkAgeDays = null,
  t3Home,
  configPath,
  benchmarksPath,
  liveStateOverride = null,
  configOverride = null,
  benchmarksOverride = null,
} = {}) {
  const config = configOverride ?? readUserConfig({ t3Home, configPath });
  const benchmarks =
    benchmarksOverride ?? readBenchmarks({ t3Home, configPath, benchmarksPath, configOverride: config });
  const liveState =
    liveStateOverride ?? readLiveProviderState({ nowMs, t3Home, configPath, configOverride: config });
  const staleDays =
    maxBenchmarkAgeDays ?? config.staleAfterDays ?? benchmarks.adoptionPolicy?.staleAfterDays ?? 7;
  const updatedMs = Date.parse(benchmarks.updatedAt ?? "");
  const benchmarkAgeDays = Number.isFinite(updatedMs)
    ? round1(Math.max(0, (nowMs - updatedMs) / DAY_MS))
    : 999;

  const seen = new Set();
  const newModels = [];
  for (const entry of liveState.catalog) {
    if (seen.has(entry.model)) continue;
    seen.add(entry.model);
    if (!benchmarks.models?.[entry.model]) {
      const provisional = inferProvisionalProfile(entry.model, benchmarks);
      newModels.push({
        slug: entry.model,
        instanceId: entry.instanceId,
        label: entry.cacheName,
        lab: provisional.lab,
        pool: entry.pool,
        templateUsed: provisional.templateUsed,
      });
    }
  }

  return {
    checkedAt: new Date(nowMs).toISOString(),
    benchmarkUpdatedAt: benchmarks.updatedAt ?? null,
    benchmarkAgeDays,
    staleAfterDays: staleDays,
    hasNewModels: newModels.length > 0,
    staleBenchmarks: benchmarkAgeDays >= staleDays,
    newModels,
    knownModelCount: Object.keys(benchmarks.models ?? {}).length,
    liveCatalogCount: seen.size,
  };
}
