// A local history of quota readings. Nothing reads it yet: resets, gaps, and use outside the router
// make averages unreliable until there is enough data.
import * as fs from "node:fs";
import { withFileLock, writeTextAtomic } from "./shared-state.mjs";

const KEEP_MS = 60 * 24 * 60 * 60 * 1000;
// Trimming rewrites the file, so it waits for a full extra day of old lines.
const TRIM_SLACK_MS = 24 * 60 * 60 * 1000;
const MAX_BYTES = 4 * 1024 * 1024;
const SLICE_BYTES = 64 * 1024;

function snapshotPools(pools) {
  const snapshot = {};
  for (const [name, pool] of Object.entries(pools)) {
    if (pool.hasUsageLimits === false) continue;
    snapshot[name] = {
      weeklyUsed: pool.weeklyUsed,
      weeklyResetsAt: pool.weeklyResetsAt ?? null,
      fiveHourUsed: pool.fiveHourUsed,
      fiveHourResetsAt: pool.fiveHourResetsAt ?? null,
    };
  }
  return snapshot;
}

// Providers report an unused 5h window as resetting "5 hours from now", which moves at every read.
function comparable(pools) {
  return JSON.stringify(
    Object.entries(pools ?? {}).map(([name, p]) => [name, { ...p, fiveHourResetsAt: p.fiveHourUsed > 0 ? p.fiveHourResetsAt : null }]),
  );
}

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** First and last snapshots, without reading the whole file. */
function readEnds(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return { size: 0, first: null, last: null };
  }
  try {
    const { size } = fs.fstatSync(fd);
    const slice = (start) => {
      const buffer = Buffer.alloc(Math.min(SLICE_BYTES, size));
      return buffer.toString("utf8", 0, fs.readSync(fd, buffer, 0, buffer.length, start));
    };
    return {
      size,
      first: parseLine(slice(0).split("\n")[0]),
      last: parseLine(slice(Math.max(0, size - SLICE_BYTES)).trimEnd().split("\n").at(-1)),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function trim(filePath, nowMs, maxBytes) {
  const lines = fs
    .readFileSync(filePath, "utf8")
    .split("\n")
    .filter((line) => Date.parse(parseLine(line)?.at) >= nowMs - KEEP_MS);
  let bytes = 0;
  let start = lines.length;
  while (start > 0 && bytes < maxBytes) bytes += Buffer.byteLength(lines[(start -= 1)]) + 1;
  writeTextAtomic(filePath, lines.slice(start).map((line) => `${line}\n`).join(""));
}

/** Appends the pools' quota if it changed since the last line. Returns whether it did; never throws. */
export function logUsage(filePath, livePools, nowMs) {
  try {
    const pools = snapshotPools(livePools);
    const isNew = () => comparable(readEnds(filePath).last?.pools) !== comparable(pools);
    if (Object.keys(pools).length === 0 || !isNew()) return false;
    return withFileLock(
      `${filePath}.lock`,
      (locked) => {
        if (!locked || !isNew()) return false;
        fs.appendFileSync(filePath, `${JSON.stringify({ at: new Date(nowMs).toISOString(), pools })}\n`);
        const { size, first } = readEnds(filePath);
        if (size > MAX_BYTES) trim(filePath, nowMs, MAX_BYTES / 2);
        else if (Date.parse(first?.at) < nowMs - KEEP_MS - TRIM_SLACK_MS) trim(filePath, nowMs, MAX_BYTES);
        return true;
      },
      { waitMs: 250 },
    );
  } catch {
    return false;
  }
}
