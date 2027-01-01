// Turns published benchmarks into one comparable 0-100 score per task area, model, and effort.
// Method and limits: docs/BENCHMARKS.md, "Area scores".

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];

const DEFAULTS = {
  rolePointsPerAaPoint: 0.87,
  roleScoreAtZero: 34.4,
  minCalibrationPairs: 8,
  defaultAaDeltas: { low: -15, medium: -7.5, high: -4, xhigh: -2.5, max: 0 },
};

const round1 = (n) => Math.round(n * 10) / 10;
const clampScore = (n) => Math.max(0, Math.min(100, n));
const mean = (xs) => xs.reduce((sum, x) => sum + x, 0) / xs.length;
const deviation = (xs) => {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
};

function settings(benchmarks) {
  return { ...DEFAULTS, ...(benchmarks.effortCalibration ?? {}) };
}

const calibrationCache = new WeakMap();

/**
 * Maps each benchmark's own unit (Elo, percent) onto Intelligence Index points by matching mean and
 * spread over the model@effort pairs that have both. Too few pairs, or no spread, means no mapping.
 */
export function calibrateBenchmarks(benchmarks) {
  const cached = calibrationCache.get(benchmarks);
  if (cached) return cached;

  const { minCalibrationPairs } = settings(benchmarks);
  const maps = {};
  for (const id of Object.keys(benchmarks.evidenceSources ?? {})) {
    const raw = [];
    const index = [];
    for (const model of Object.values(benchmarks.models ?? {})) {
      for (const [effort, value] of Object.entries(model.evidence?.[id] ?? {})) {
        const aaIndex = model.efforts?.[effort]?.aaIndex;
        if (typeof value !== "number" || typeof aaIndex !== "number") continue;
        raw.push(value);
        index.push(aaIndex);
      }
    }
    if (raw.length < minCalibrationPairs || deviation(raw) === 0) continue;
    const slope = deviation(index) / deviation(raw);
    maps[id] = { slope, offset: mean(index) - slope * mean(raw), pairs: raw.length };
  }
  calibrationCache.set(benchmarks, maps);
  return maps;
}

function indexAt(profile, effort, cal) {
  const own = profile.efforts?.[effort]?.aaIndex;
  if (typeof own === "number") return { value: own, measured: true };
  const peak = Math.max(...Object.values(profile.efforts).map((e) => e.aaIndex));
  return { value: peak + (cal.defaultAaDeltas[effort] ?? 0), measured: false };
}

// How far the model sits above or below its general index on one benchmark. Between two measured
// efforts the gap is interpolated; outside them it is held at the nearest one.
function benchmarkGap(profile, values, map, effort, cal) {
  const points = Object.entries(values)
    .map(([name, value]) => ({
      at: EFFORT_ORDER.indexOf(name),
      gap: value * map.slope + map.offset - indexAt(profile, name, cal).value,
    }))
    .sort((a, b) => a.at - b.at);
  const at = EFFORT_ORDER.indexOf(effort);
  const above = points.find((p) => p.at >= at);
  const below = points.findLast((p) => p.at <= at);
  if (!above || !below) return (above ?? below).gap;
  if (above.at === below.at) return above.gap;
  return below.gap + ((at - below.at) / (above.at - below.at)) * (above.gap - below.gap);
}

/**
 * Score of one model profile at one effort for one task area. A null effort means the model has no
 * effort selector: published evidence is read at `medium`, hand-entered scores as they are.
 *
 * `basis` tells how solid it is: `measured` (every input was published at this effort), `estimated`
 * (an area benchmark was published at another effort and shifted), `general` (no area benchmark for
 * this model, so only its general index counts), or `manual` (hand-entered `scores`).
 */
export function resolveAreaScore(model, area, effort, benchmarks) {
  const cal = settings(benchmarks);
  let profile = model ?? {};
  let atEffort = effort ?? "medium";
  let viaProxy = false;
  const proxied = profile.proxy && benchmarks.models?.[profile.proxy.model];
  if (proxied) {
    atEffort = profile.proxy.effort;
    profile = proxied;
    viaProxy = true;
  }

  const cap = benchmarks.areaScoreCaps?.[area] ?? 100;
  const finish = (score, basis) => ({ score: round1(Math.min(cap, clampScore(score))), basis });

  if (!profile.efforts || Object.keys(profile.efforts).length === 0) {
    const delta = (cal.defaultAaDeltas[effort] ?? 0) * cal.rolePointsPerAaPoint;
    return finish(manualScore(profile.scores, area) + delta, "manual");
  }

  const index = indexAt(profile, atEffort, cal);
  const maps = calibrateBenchmarks(benchmarks);
  const gaps = [];
  let measured = index.measured && !viaProxy;
  let hasAreaBenchmarks = false;
  for (const [id, source] of Object.entries(benchmarks.evidenceSources ?? {})) {
    if (!source.areas.includes(area) || !maps[id]) continue;
    hasAreaBenchmarks = true;
    const values = profile.evidence?.[id];
    if (!values) continue;
    if (typeof values[atEffort] !== "number") measured = false;
    gaps.push(benchmarkGap(profile, values, maps[id], atEffort, cal));
  }

  // The general index enters as one more benchmark, with a gap of zero. It steadies areas that have
  // a single noisy source.
  const points = index.value + gaps.reduce((sum, gap) => sum + gap, 0) / (gaps.length + 1);
  const basis =
    hasAreaBenchmarks && gaps.length === 0 ? "general" : measured ? "measured" : "estimated";
  return finish(cal.roleScoreAtZero + points * cal.rolePointsPerAaPoint, basis);
}

// Hand-entered scores may predate an area; the mean of the ones given stands in for it.
function manualScore(scores, area) {
  if (typeof scores?.[area] === "number") return scores[area];
  const known = Object.values(scores ?? {}).filter((v) => typeof v === "number");
  return known.length > 0 ? mean(known) : 75;
}
