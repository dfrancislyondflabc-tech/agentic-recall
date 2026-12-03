// lib/shared-search.js — ONE SEARCH PROCESS FOR EVERY CLAUDE WINDOW (MEM-125, 2026-12-03).
//
// 🟥 WHY. Every Claude window starts its own copy of this server. An idle copy is small (~33 MB), but a copy that has
// searched holds its own copy of the index — ~1–1.5 GB, measured peaks of 3 GB — and Node keeps much of that after the
// idle unload (measured on the author's Mac 2026-12-03: a 2.2.0 server holding 891 MB of heap, all in swap, a day after
// its last search). Four windows that searched in the same ten minutes held four copies. The embedder already runs as
// ONE shared helper that exits when idle (lib/embed-helper-client.js); this does the same for the index.
//
// HOW. The READ actions of the `memory` tool are sent to one background process (scripts/search-daemon.mjs) that holds
// one copy of the indexes, runs ONE request at a time (the per-request identity in lib/config.js is process-global, so
// two interleaved requests would stamp each other's log rows), and EXITS after MEMORY_SHARED_SEARCH_IDLE_MIN minutes
// (default 10) without a request — so its memory really goes back to the machine.
//
// SAME ANSWERS. Same code, same index files, same configuration: the process is keyed by a hash of the code (path,
// version, file stamps), the node version and every MEMORY_* / EMBED_* variable, so a window with a different
// configuration or a different copy of the code gets its OWN process, never someone else's. Writes (`memory_write`)
// stay in the window's own process; afterwards the window tells a running search process to drop its caches.
//
// NEVER WORSE THAN BEFORE. If the process cannot be started or reached, or dies mid-request, the window runs the action
// itself exactly as it did before this file existed. An error raised BY the action (a bad argument, an unknown name) is
// returned as that error — never re-run locally. MEMORY_SHARED_SEARCH=0 turns the whole thing off.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawnHidden } from './child.js';
import { ROOT } from './config.js';
import { CODE_ROOT } from './state-root.js';
import { warn } from './logger.js';

export const FORWARDED_ACTIONS = new Set(['search', 'latest', 'sessions', 'thread', 'verify', 'get', 'neighbors', 'probe_status']);
const START_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = Number(process.env.MEMORY_SHARED_SEARCH_CALL_TIMEOUT_MS) || 10 * 60_000;

export function sharedSearchEnabled() {
  if (process.env.MEMORY_SHARED_SEARCH_DAEMON === '1') return false;          // the daemon never forwards to itself
  const v = process.env.MEMORY_SHARED_SEARCH;
  return !(v === '0' || /^(off|false)$/i.test(String(v || '')));
}

export function daemonDir() { return process.env.MEMORY_SHARED_SEARCH_DIR || path.join(ROOT, '.shared-search'); }

// The files whose change means "different code". Stat-only: cheap, and a changed copy of the code changes the key.
function codeStamp() {
  const parts = [];
  for (const rel of ['lib', 'tools', 'scripts/search-daemon.mjs', 'package.json']) {
    const p = path.join(CODE_ROOT, rel);
    let names = [];
    try { names = fs.statSync(p).isDirectory() ? fs.readdirSync(p).filter((n) => /\.(m?js|json)$/.test(n)).sort().map((n) => path.join(p, n)) : [p]; }
    catch (_) { continue; }
    for (const f of names) { try { const s = fs.statSync(f); parts.push(`${path.relative(CODE_ROOT, f)}:${s.size}:${Math.round(s.mtimeMs)}`); } catch (_) {} }
  }
  return parts.join('|');
}

let _key = null;
/** Which search process this window may share: same code, same node, same MEMORY_* / EMBED_* configuration. */
export function daemonKey() {
  if (_key) return _key;
  // The sharing settings themselves (MEMORY_SHARED_SEARCH*) do not change an answer, so they are not part of the key —
  // the daemon is started with two extra of them, and keying on those made it refuse its own start.
  const env = Object.keys(process.env).filter((k) => /^(MEMORY_|EMBED_)/.test(k) && !/^MEMORY_SHARED_SEARCH/.test(k) && k !== 'MEMORY_QUERY_SOURCE')
    .sort().map((k) => `${k}=${process.env[k]}`);
  let codeRoot = CODE_ROOT; try { codeRoot = fs.realpathSync(CODE_ROOT); } catch (_) {}
  const h = crypto.createHash('sha256').update(JSON.stringify({ codeRoot, stamp: codeStamp(), node: process.version, home: process.env.HOME || process.env.USERPROFILE || '', env })).digest('hex');
  _key = h.slice(0, 16);
  return _key;
}

export function infoPath(key = daemonKey()) { return path.join(daemonDir(), `daemon-${key}.json`); }
function lockPath(key = daemonKey()) { return path.join(daemonDir(), `start-${key}.lock`); }
function readInfo() { try { return JSON.parse(fs.readFileSync(infoPath(), 'utf8')); } catch (_) { return null; } }

class TransportError extends Error {}

function request(info, method, urlPath, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    // agent:false — a FRESH connection per request. Node's default agent keeps sockets alive and reuses them; measured
    // 2026-12-03, a window's /call written onto a kept-alive socket was RESET when the search process came back from
    // a 6.6 s synchronous index load and closed its idle sockets — the window then searched by itself (a second copy).
    const req = http.request({ host: '127.0.0.1', port: info.port, method, path: urlPath, timeout: timeoutMs, agent: false,
      headers: { Authorization: `Bearer ${info.token}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) } }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {}
        if (res.statusCode === 200 && j) resolve(j); else reject(new TransportError(`search process HTTP ${res.statusCode}`));
      });
      res.on('error', (e) => reject(new TransportError(e.message)));
    });
    req.on('timeout', () => req.destroy(new TransportError('search process timed out')));
    req.on('error', (e) => reject(e instanceof TransportError ? e : new TransportError(e.message)));
    if (data) req.write(data);
    req.end();
  });
}

function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; } }

// EB-475's lesson: a LIVE process that is slow to answer is BUSY, not dead. Only a dead pid or a refused connection
// means "start one" — otherwise a busy search process would get a sibling, and two copies is what this file prevents.
async function alive(info) {
  if (!info || !info.port || !info.token || info.key !== daemonKey()) return false;
  if (!pidAlive(info.pid)) return false;
  try { const h = await request(info, 'GET', '/health', null, 3000); return !!(h && h.ok && h.key === daemonKey()); }
  catch (e) { return /timed out/i.test(String(e && e.message)); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// After a failed start, this window searches by itself for a while instead of waiting a minute on every call.
let _failedUntil = 0;
async function ensure() {
  let info = readInfo();
  if (await alive(info)) return info;
  if (Date.now() < _failedUntil) throw new TransportError('shared search process failed to start recently');
  try { return await start(); }
  catch (e) { _failedUntil = Date.now() + 5 * 60_000; throw e; }
}

async function start() {
  let info = null;
  fs.mkdirSync(daemonDir(), { recursive: true });
  let haveLock = false, exited = null;
  try { fs.writeFileSync(lockPath(), String(process.pid), { flag: 'wx' }); haveLock = true; }
  catch (_) {
    try { if (Date.now() - fs.statSync(lockPath()).mtimeMs > START_TIMEOUT_MS) { fs.rmSync(lockPath(), { force: true }); fs.writeFileSync(lockPath(), String(process.pid), { flag: 'wx' }); haveLock = true; } } catch (_) {}
  }
  try {
    if (haveLock) {
      const logFile = path.join(daemonDir(), 'daemon.log');
      try { if (fs.statSync(logFile).size > 5 * 1024 * 1024) fs.renameSync(logFile, logFile + '.1'); } catch (_) {}
      const logFd = fs.openSync(logFile, 'a');
      const child = spawnHidden(process.execPath, [path.join(CODE_ROOT, 'scripts', 'search-daemon.mjs')],
        { cwd: CODE_ROOT, detached: true, stdio: ['ignore', logFd, logFd], env: { ...process.env, MEMORY_SHARED_SEARCH_DAEMON: '1', MEMORY_SHARED_SEARCH_KEY: daemonKey() } });
      child.on('exit', (code) => { exited = code == null ? 'signal' : code; });
      child.unref();
      fs.closeSync(logFd);
    }
    const t0 = Date.now();
    while (Date.now() - t0 < START_TIMEOUT_MS) {
      info = readInfo();
      if (await alive(info)) return info;
      // The process we started is gone without serving: stop waiting now (its reason is in daemon.log).
      if (exited !== null) throw new TransportError(`search process exited (${exited}) before serving (see ${path.join(daemonDir(), 'daemon.log')})`);
      await sleep(250);
    }
    throw new TransportError('search process did not start within 60 s (see ' + path.join(daemonDir(), 'daemon.log') + ')');
  } finally { if (haveLock) { try { fs.rmSync(lockPath(), { force: true }); } catch (_) {} } }
}

/**
 * Run one read action in the shared search process. Resolves to the action's result. Rejects with:
 *  - an Error whose `actionError` is true when the ACTION failed (return it to the caller as-is), or
 *  - a TransportError when the process could not be used (the caller runs the action itself).
 */
export async function callShared(args, ctx) {
  let info = await ensure();
  let r;
  try { r = await request(info, 'POST', '/call', { args, ctx }, CALL_TIMEOUT_MS); }
  catch (e) {
    // It may have idled out (or died) between the health check and the call: once more, from a fresh start.
    if (!(e instanceof TransportError) || pidAlive(info.pid)) throw e;
    info = await ensure();
    r = await request(info, 'POST', '/call', { args, ctx }, CALL_TIMEOUT_MS);
  }
  if (r.ok) return r.result;
  const err = new Error(r.error || 'search process error'); err.actionError = true;
  throw err;
}

export function isTransportError(e) { return e instanceof TransportError || !(e && e.actionError); }

/** After a write in this window: a RUNNING search process drops its caches. Never starts one; never throws. */
export async function notifySharedInvalidate() {
  if (!sharedSearchEnabled()) return false;
  const info = readInfo();
  if (!info || info.key !== daemonKey() || !pidAlive(info.pid)) return false;
  try { await request(info, 'POST', '/invalidate', {}, 5000); return true; }
  catch (e) { warn('shared search: could not tell the search process to refresh after a write: ' + e.message); return false; }
}
