// Files shared by every chat thread, since each thread runs its own router process.
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const LOCK_WAIT_MS = 2000;
const LOCK_STALE_MS = 5000;
// Windows reports these while another process is replacing or deleting the same file. Elsewhere they
// mean a real permission problem, so waiting would not help.
const BUSY_CODES = new Set(process.platform === "win32" ? ["EPERM", "EACCES", "EBUSY"] : []);

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => Atomics.wait(sleepCell, 0, 0, ms);

function retryBusy(action) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return action();
    } catch (err) {
      if (!BUSY_CODES.has(err.code) || attempt >= 10) throw err;
      sleep(5 + attempt * 5);
    }
  }
}

export function readJsonFile(filePath) {
  const text = retryBusy(() => fs.readFileSync(filePath, "utf8"));
  return JSON.parse(text.replace(/^\uFEFF/, ""));
}

export function readJson(filePath, fallback) {
  try {
    return readJsonFile(filePath);
  } catch {
    return fallback;
  }
}

export function writeTextAtomic(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, text, "utf8");
    retryBusy(() => fs.renameSync(tmpPath, filePath));
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function writeJson(filePath, payload) {
  writeTextAtomic(filePath, JSON.stringify(payload, null, 2) + "\n");
}

function isProcessGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err.code === "ESRCH";
  }
}

function isStale(lockPath) {
  let ageMs;
  try {
    ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
  } catch {
    return false;
  }
  // A clock set back makes a lock look like it comes from the future.
  if (Math.abs(ageMs) > LOCK_STALE_MS) return true;
  const owner = readJson(lockPath, null);
  return owner?.host === os.hostname() && Number.isInteger(owner.pid) && isProcessGone(owner.pid);
}

function createLockFile(lockPath) {
  const token = randomUUID();
  try {
    fs.writeFileSync(lockPath, JSON.stringify({ token, pid: process.pid, host: os.hostname() }), { flag: "wx" });
    return token;
  } catch (err) {
    if (err.code === "EEXIST" || BUSY_CODES.has(err.code)) return null;
    throw err;
  }
}

function releaseLock(lockPath, token) {
  // If this process stalled past the stale limit, the lock now belongs to someone else.
  if (readJson(lockPath, null)?.token !== token) return;
  try {
    retryBusy(() => fs.unlinkSync(lockPath));
  } catch {
    // It goes stale and the next process recovers it.
  }
}

// Only one process at a time may remove a stale lock. Without this, a second one could delete the
// fresh lock that the first one had just taken.
function recoverStaleLock(lockPath) {
  const guardPath = `${lockPath}.recover`;
  const guard = createLockFile(guardPath);
  if (!guard) {
    if (isStale(guardPath)) fs.rmSync(guardPath, { force: true });
    return;
  }
  try {
    if (isStale(lockPath)) fs.rmSync(lockPath, { force: true });
  } finally {
    releaseLock(guardPath, guard);
  }
}

function acquireLock(lockPath, waitMs) {
  const deadline = Date.now() + waitMs;
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    for (;;) {
      const token = createLockFile(lockPath);
      if (token) return token;
      if (isStale(lockPath)) recoverStaleLock(lockPath);
      if (Date.now() >= deadline) return null;
      sleep(5 + Math.random() * 15);
    }
  } catch {
    return null;
  }
}

/**
 * Runs `action(locked)` while no other process holds the lock. If the lock cannot be taken in time,
 * the action still runs with `locked = false`, so a broken disk never stops the router.
 */
export function withFileLock(lockPath, action, { waitMs = LOCK_WAIT_MS } = {}) {
  const token = acquireLock(lockPath, waitMs);
  try {
    return action(token !== null);
  } finally {
    if (token) releaseLock(lockPath, token);
  }
}

// --- In-flight leases: work already sent to a pool that its quota does not show yet ------------

const active = (leases, nowMs) =>
  (Array.isArray(leases) ? leases : []).filter((l) => l && typeof l.pool === "string" && l.expiresAt > nowMs);

function countByPool(leases) {
  const counts = {};
  for (const lease of leases) counts[lease.pool] = (counts[lease.pool] ?? 0) + 1;
  return counts;
}

/** Leases in `filePath`, or in the `memory` array when a caller keeps them to itself. */
export function createLeaseStore({ filePath, memory = null }) {
  const read = () => (memory ? memory : readJson(filePath, { leases: [] })?.leases);
  const write = (leases) =>
    memory ? memory.splice(0, memory.length, ...leases) : writeJson(filePath, { schemaVersion: 1, leases });
  const exclusive = (action) => (memory ? action(true) : withFileLock(`${filePath}.lock`, action));

  const save = (leases) => {
    try {
      write(leases);
      return true;
    } catch {
      return false;
    }
  };

  return {
    count: (nowMs) => countByPool(active(read(), nowMs)),

    /**
     * Calls `choose(inFlightByPool)`, which returns `{ pool, modelKey, ... }`, and leases that pool
     * before any other process can count again. `leaseId` is null when the lease was not saved.
     */
    reserve(nowMs, ttlMs, choose) {
      return exclusive((locked) => {
        const leases = active(read(), nowMs);
        const choice = choose(countByPool(leases));
        const lease = { id: randomUUID(), pool: choice.pool, modelKey: choice.modelKey, expiresAt: nowMs + ttlMs };
        const saved = locked && save([...leases, lease]);
        return { ...choice, leaseId: saved ? lease.id : null };
      });
    },

    /** Without an id, frees the oldest lease of that model. */
    release({ leaseId, modelKey }, nowMs) {
      exclusive((locked) => {
        const leases = active(read(), nowMs);
        const index = leases.findIndex((l) => (leaseId ? l.id === leaseId : l.modelKey === modelKey));
        if (locked && index !== -1) save(leases.toSpliced(index, 1));
      });
    },
  };
}
