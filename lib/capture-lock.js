// lib/capture-lock.js — ONE CAPTURE JOB AT A TIME, AND NOTHING ASKED FOR IS DROPPED (MEM-128, A3).
//
// THE MEASUREMENT THIS ANSWERS (2026-12-05, Daniel's 16 GB Mac). Two capture processes of ~800 MB each
// were alive at once: the 5-minute walker (scripts/timed-capture.mjs, started by every memory server
// AND by a LaunchAgent) runs its reconcile build IN ITS OWN PROCESS, while a Stop-hook
// scripts/auto-ingest.js ran another full staging-index build beside it. Two builds of the same index
// at once is 1.6 GB for one result — the second build's output simply replaces the first's.
//
// THE OLD RULE, and why it was not enough. auto-ingest already had a lock (store/.auto-ingest.lock),
// but (1) the walker's own reconcile build and the hourly audit repair never took it, and (2) a run that
// found it busy EXITED — "Second runner exits rather than queues" — so a Stop-hook capture that lost the
// race waited for the next walker tick (up to 5 minutes) and a walk that lost it did nothing at all.
//
// THE NEW RULE.
//   * ONE lock for every capture job — the SAME FILE as before (store/.auto-ingest.lock), so a process
//     still running the old code and one running this code still exclude each other during an upgrade.
//   * A job that finds it busy does not give up: it appends a "run again" request to
//     store/.capture-rerun.jsonl and tries the lock ONCE more (closing the race where the holder
//     finished between the two). If it is still busy it exits 0 — the holder owes it a pass.
//   * The holder, after its own work and BEFORE it lets go, drains that queue and runs every requested
//     pass (each as a child, with the lock PASSED to it so the child does not wait on its own parent).
//     After it lets go it looks once more; a request that slipped in between is run by whoever takes
//     the lock next — which, if nobody else holds it, is this same process.
//
// WHY NOTHING CAN BE LOST (the argument, written down so a change can be checked against it):
//   a request is appended at time t. Then either (a) the requester takes the lock on its retry and
//   drains its own request, or (b) the retry fails, so some holder H held the lock at a moment AFTER t.
//   H's release is after t, and H looks at the queue after releasing: it either finds the request (and
//   re-takes the lock to run it, or finds a newer holder G who took the lock after t and will drain it
//   during its own pass), or finds the queue already emptied by someone who ran it. Every path ends in
//   a pass that started after the request was written. A crash of the drainer leaves its claimed batch
//   in `<queue>.<pid>.draining`; the next holder adopts any whose pid is dead.
//
// WHAT "PASSED" MEANS. A child the holder spawns runs with MEMORY_CAPTURE_LOCK_PASSED=<holder pid>. The
// child proceeds WITHOUT taking the lock if, and only if, the lock file still names that pid and that pid
// is alive — so a stale variable in some environment can never let a second job in beside a real holder.

import { existsSync, readFileSync, writeFileSync, unlinkSync, appendFileSync, renameSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { ownStoreDir } from './config.js';
import { spawnSyncHidden } from './child.js';   // MEM-83: no console window on Windows

export const processAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

/** The shared lock. Deliberately the file auto-ingest has always used (see the header). */
export function captureLockPath(store = ownStoreDir()) {
  if (process.env.MEMORY_CAPTURE_LOCK) return process.env.MEMORY_CAPTURE_LOCK;
  return store ? join(store, '.auto-ingest.lock') : null;
}

/** The "run again" queue: one JSON line per request, appended (O_APPEND), drained by the holder. */
export function rerunQueuePath(store = ownStoreDir()) {
  if (process.env.MEMORY_CAPTURE_RERUN) return process.env.MEMORY_CAPTURE_RERUN;
  return store ? join(store, '.capture-rerun.jsonl') : null;
}

const readPid = (p) => { try { return parseInt(String(readFileSync(p, 'utf8')).trim(), 10); } catch { return NaN; } };

/** Who holds the lock right now (a live pid), or null. */
export function captureLockHolder(lockPath = captureLockPath()) {
  if (!lockPath || !existsSync(lockPath)) return null;
  const pid = readPid(lockPath);
  return processAlive(pid) ? pid : null;
}

/** Was the lock handed to this process by its holder? (See WHAT "PASSED" MEANS above.) */
export function lockPassedToMe(lockPath = captureLockPath()) {
  const passed = parseInt(process.env.MEMORY_CAPTURE_LOCK_PASSED || '', 10);
  if (!Number.isInteger(passed) || passed <= 0 || passed === process.pid) return false;
  return readPid(lockPath) === passed && processAlive(passed);
}

/**
 * Take the shared capture lock.
 * @returns {{ok:true, passed?:boolean, tookFrom?:number} | {ok:false, heldBy:number|null, error?:string}}
 *   `passed` — the holder handed it to us; we must NOT release it.
 */
export function acquireCaptureLock(lockPath = captureLockPath()) {
  if (!lockPath) return { ok: true, passed: false, none: true };
  if (lockPassedToMe(lockPath)) return { ok: true, passed: true };
  // ATOMIC, OR IT IS NOT A LOCK — `wx` makes creation the test (see auto-ingest's measurement: a
  // check-then-act lock let both runs proceed 8 times in 20).
  const tryWx = () => { try { writeFileSync(lockPath, String(process.pid), { flag: 'wx' }); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; } };
  try { mkdirSync(dirname(lockPath), { recursive: true }); } catch { /* the write below says */ }
  try { if (tryWx()) return { ok: true, passed: false }; }
  catch (e) { return { ok: false, heldBy: null, error: e.code || e.message }; }
  const holder = readPid(lockPath);
  if (processAlive(holder)) return { ok: false, heldBy: holder };
  // A LOCK HELD BY A DEAD PROCESS IS NOT A LOCK (a host that quit mid-run leaves one behind).
  try { unlinkSync(lockPath); } catch { /* someone else cleared it */ }
  try { if (tryWx()) return { ok: true, passed: false, tookFrom: Number.isInteger(holder) ? holder : null }; }
  catch (e) { return { ok: false, heldBy: null, error: e.code || e.message }; }
  return { ok: false, heldBy: captureLockHolder(lockPath) };   // lost the race to another run
}

/** Release only OUR lock — never one that was passed to us, never someone else's. */
export function releaseCaptureLock(lockPath = captureLockPath(), got = null) {
  if (!lockPath || (got && got.passed)) return false;
  try {
    if (readPid(lockPath) !== process.pid) return false;
    unlinkSync(lockPath);
    return true;
  } catch { return false; }
}

/**
 * Ask the current holder for another pass. Small appends with O_APPEND are atomic on every platform this
 * runs on, so two requesters cannot interleave a line.
 * @param {{kind:'ingest'|'walk', transcript?:string, timed?:boolean, source?:string}} req
 */
export function requestRerun(req, queuePath = rerunQueuePath()) {
  if (!queuePath) return false;
  try {
    mkdirSync(dirname(queuePath), { recursive: true });
    appendFileSync(queuePath, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...req }) + '\n', 'utf8');
    return true;
  } catch { return false; }
}

/** Drainer batch files: `<queue>.<owner pid>.draining[.<adopted-from pid>]`. */
const DRAINING_RE = /^(\d+)\.draining(?:\.\d+)?$/;

/** Is anything waiting? (A stat or two, so the post-release check costs nothing.) */
export function rerunPending(queuePath = rerunQueuePath()) {
  if (!queuePath) return false;
  try { if (statSync(queuePath).size > 0) return true; } catch { /* absent */ }
  // An orphaned batch from a drainer that died also counts.
  try {
    const dir = dirname(queuePath), stem = basename(queuePath) + '.';
    return readdirSync(dir).some((f) => {
      const m = f.startsWith(stem) && DRAINING_RE.exec(f.slice(stem.length));
      return m && !processAlive(parseInt(m[1], 10));
    });
  } catch { return false; }
}

/**
 * Claim every queued request (rename, so a request appended a moment later lands in a NEW queue file
 * and is not lost), plus any batch a dead drainer left behind. The claimed files are NOT deleted here:
 * the caller deletes them with finishRerunRequests() only after the passes ran, so a drainer killed
 * mid-batch leaves its batch for the next holder instead of losing it.
 *
 * Deduplicated: one pass per transcript, and a hook (untimed) request wins over a timed one — the hook
 * captures the final exchange, the timer defers it. Several walk requests are one walk.
 * @returns {{requests: Array<{kind:string, transcript?:string, timed:boolean, sources:string[]}>, claimed: string[]}}
 */
export function takeRerunRequests(queuePath = rerunQueuePath()) {
  if (!queuePath) return { requests: [], claimed: [] };
  const dir = dirname(queuePath), stem = basename(queuePath) + '.';
  const claimed = [];
  const mine = `${queuePath}.${process.pid}.draining`;
  if (!existsSync(mine)) { try { renameSync(queuePath, mine); } catch { /* nothing queued */ } }
  if (existsSync(mine)) claimed.push(mine);
  try {
    for (const f of readdirSync(dir)) {
      if (!f.startsWith(stem)) continue;
      const m = DRAINING_RE.exec(f.slice(stem.length));
      if (!m) continue;
      const owner = parseInt(m[1], 10);
      if (owner === process.pid) { if (!claimed.includes(join(dir, f))) claimed.push(join(dir, f)); continue; }
      if (processAlive(owner)) continue;
      const adopted = `${queuePath}.${process.pid}.draining.${owner}${Date.now() % 100000}`;
      try { renameSync(join(dir, f), adopted); claimed.push(adopted); } catch { /* another drainer took it */ }
    }
  } catch { /* unreadable dir: nothing to adopt */ }
  const byKey = new Map();
  for (const p of claimed) {
    let text = '';
    try { text = readFileSync(p, 'utf8'); } catch { /* vanished */ }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      if (!r || (r.kind !== 'ingest' && r.kind !== 'walk')) continue;
      if (r.kind === 'ingest' && typeof r.transcript !== 'string') continue;
      const key = r.kind === 'walk' ? 'walk' : `ingest:${r.transcript}`;
      const cur = byKey.get(key);
      const src = String(r.source || r.kind);
      if (!cur) byKey.set(key, { kind: r.kind, ...(r.transcript ? { transcript: r.transcript } : {}), timed: r.timed === true, sources: [src] });
      else { cur.timed = cur.timed && r.timed === true; if (!cur.sources.includes(src)) cur.sources.push(src); }
    }
  }
  // Ingests first (they are what somebody is waiting on), the walk last so it sees what they wrote.
  const requests = [...byKey.values()].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'walk' ? 1 : -1));
  return { requests, claimed };
}

/** The batch ran: forget it. */
export function finishRerunRequests(claimed) {
  for (const p of claimed || []) { try { unlinkSync(p); } catch { /* best effort */ } }
}

/** The pid the lock file names for this job: ours, or — for a child running on a passed lock — the holder's. */
export function lockOwnerPid(lockPath = captureLockPath()) {
  return lockPassedToMe(lockPath) ? parseInt(process.env.MEMORY_CAPTURE_LOCK_PASSED, 10) : process.pid;
}

/** The environment for a child the holder runs: the lock is passed (to the pid the LOCK FILE names, so a
 *  grandchild of a nested walk still matches), and its index build is deferred to that holder. */
export function passedLockEnv(env = process.env, { deferIndex = true } = {}) {
  return { ...env, MEMORY_CAPTURE_LOCK_PASSED: String(lockOwnerPid()),
    ...(deferIndex ? { MEMORY_INGEST_DEFER_INDEX: '1' } : {}) };
}

/** Is THIS run's index build deferred to the holder that spawned it? Only ever with a passed lock. */
export function indexDeferredToHolder(lockPath = captureLockPath()) {
  if (process.env.MEMORY_INGEST_DEFER_INDEX !== '1') return null;
  if (!lockPassedToMe(lockPath)) return null;
  return parseInt(process.env.MEMORY_CAPTURE_LOCK_PASSED, 10);
}

/**
 * THE HOLDER'S DUTY: run every queued pass, then let go, then look once more.
 *
 * Runs while the caller still holds the lock. Each request runs as a child with the lock passed and its
 * index build deferred; `reconcile()` (the caller's own one-build catch-up) runs once after each batch,
 * so N queued captures cost ONE index build instead of N. Bounded: a queue that keeps refilling (a
 * request per second for ever) is left to the next holder after `maxRounds` batches — said in the log,
 * never dropped, because the requests stay in the queue file.
 *
 * @param {object} o
 * @param {{ok:boolean, passed?:boolean}} o.got  what acquireCaptureLock returned to the caller
 * @param {(req:object)=>{status:number|null}} o.runIngest   run one 'ingest' request (a child)
 * @param {()=>{status:number|null}} o.runWalk               run one walk (a child)
 * @param {()=>Promise<any>} o.reconcile                     the caller's one index catch-up
 * @returns {Promise<{batches:number, ran:number, leftQueued:boolean}>}
 */
export async function drainThenRelease({ got, lockPath = captureLockPath(), queuePath = rerunQueuePath(),
  runIngest, runWalk, reconcile = async () => null, log = () => {}, maxRounds = Number(process.env.MEMORY_CAPTURE_RERUN_ROUNDS ?? 5) } = {}) {
  const out = { batches: 0, ran: 0, leftQueued: false };
  // A passed lock belongs to our parent: the PARENT drains. Draining here too would run passes twice.
  if (!got || !got.ok || got.passed || got.none) return out;
  let holding = true;
  try {
    for (let round = 0; round < maxRounds * 2; round++) {
      if (!holding) {
        if (!rerunPending(queuePath)) break;
        const again = acquireCaptureLock(lockPath);
        if (!again.ok) { log(`rerun requests remain; pid ${again.heldBy ?? '?'} holds the lock now and owes them a pass`); break; }
        holding = true;
      }
      while (holding && out.batches < maxRounds) {
        const { requests, claimed } = takeRerunRequests(queuePath);
        if (!requests.length) { finishRerunRequests(claimed); break; }
        out.batches++;
        log(`running ${requests.length} queued capture pass(es) for jobs that found the lock busy`);
        for (const r of requests) {
          try { if (r.kind === 'walk') runWalk(r); else runIngest(r); out.ran++; }
          catch (e) { log(`queued pass failed to start: ${e?.message || e}`); }
        }
        try { await reconcile(); } catch (e) { log(`catch-up after the queued passes failed: ${e?.message || e}`); }
        finishRerunRequests(claimed);
      }
      if (out.batches >= maxRounds && rerunPending(queuePath)) {
        log(`queue still refilling after ${maxRounds} batches; leaving it for the next holder (nothing is dropped)`);
        out.leftQueued = true;
        break;
      }
      releaseCaptureLock(lockPath, got); holding = false;
    }
  } finally {
    if (holding) releaseCaptureLock(lockPath, got);
  }
  return out;
}

/**
 * The standard drain for every holder (auto-ingest, the walker, the audit repair): queued ingests run as
 * scripts/auto-ingest.js children, a queued walk as a scripts/timed-capture.mjs child, both on the passed
 * lock; `reconcile` is the holder's one catch-up build after each batch.
 */
export function drainStandard({ got, codeRoot, env = process.env, log = () => {}, reconcile, lockPath = captureLockPath(), queuePath = rerunQueuePath() }) {
  const base = { ...env };
  delete base.MEMORY_INGEST_SINCE_MINUTES;            // a queued pass is a whole-transcript capture
  delete base.MEMORY_INGEST_DEFER_INDEX;
  delete base.MEMORY_CAPTURE_LOCK_PASSED;
  const opts = (e, timeoutMin) => ({ encoding: 'utf8', env: e, cwd: codeRoot, maxBuffer: 64 * 1024 * 1024, timeout: timeoutMin * 60 * 1000 });
  return drainThenRelease({ got, lockPath, queuePath, log, reconcile,
    // The request passed the connector gate when it was queued, so the child must not re-ask it.
    runIngest: (r) => spawnSyncHidden(process.execPath, [join(codeRoot, 'scripts', 'auto-ingest.js'), r.transcript, ...(r.timed ? ['--timed'] : [])],
      opts(passedLockEnv({ ...base, MEMORY_AUTO_INGEST: 'always' }), 10)),
    runWalk: () => spawnSyncHidden(process.execPath, [join(codeRoot, 'scripts', 'timed-capture.mjs')],
      opts({ ...passedLockEnv(base, { deferIndex: false }), MEMORY_TIMER_SOURCE: 'rerun' }, 15)) });
}
