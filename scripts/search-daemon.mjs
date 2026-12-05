#!/usr/bin/env node
// scripts/search-daemon.mjs — THE SHARED SEARCH PROCESS (MEM-125). Started by lib/shared-search.js, never by hand.
//
// Holds ONE copy of the indexes for every Claude window that shares its key, answers the read actions of the `memory`
// tool ONE AT A TIME, and exits after MEMORY_SHARED_SEARCH_IDLE_MIN minutes (default 10) without a request, so all of
// its memory goes back to the machine. Listens on 127.0.0.1 only; every request must carry the token from its info
// file, which is written 0600 in the state directory. Starts no scheduler, no heartbeat and no capture: the windows'
// own servers keep doing those.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

if (process.env.MEMORY_SHARED_SEARCH_DAEMON !== '1') {
  console.error('search-daemon: started by lib/shared-search.js only (MEMORY_SHARED_SEARCH_DAEMON=1).');
  process.exit(2);
}

const { beginMcpRequest, endMcpRequest, withQuerySource } = await import('../lib/config.js');
const { daemonDir, daemonKey, infoPath } = await import('../lib/shared-search.js');
const { runReadAction } = await import('../tools/memory.js');
const { invalidate } = await import('../lib/search.js');
const { forgetStatCache } = await import('../lib/freshness.js');
const { log, warn } = await import('../lib/logger.js');

const KEY = daemonKey();
if (process.env.MEMORY_SHARED_SEARCH_KEY && process.env.MEMORY_SHARED_SEARCH_KEY !== KEY) {
  // The code on disk changed between the window computing its key and this process starting: refuse, the window
  // falls back to searching itself, and the next start computes a matching key.
  console.error(`search-daemon: key mismatch (window ${process.env.MEMORY_SHARED_SEARCH_KEY}, here ${KEY}) — exiting.`);
  process.exit(3);
}
const IDLE_MS = Math.max(0.05, Number(process.env.MEMORY_SHARED_SEARCH_IDLE_MIN) || 10) * 60_000;   // 0.05 min floor: tests
const INFO = infoPath(KEY);
const TOKEN = crypto.randomBytes(24).toString('hex');
const MAX_BODY = 1024 * 1024;

// One instance per key: if a live one already owns the info file, leave.
try {
  const other = JSON.parse(fs.readFileSync(INFO, 'utf8'));
  if (other && other.pid && other.pid !== process.pid) {
    let live = false; try { process.kill(other.pid, 0); live = true; } catch (e) { live = e && e.code === 'EPERM'; }
    if (live) { log(`search-daemon: ${other.pid} already serves key ${KEY} — exiting`); process.exit(0); }
  }
} catch (_) { /* no info file */ }

let lastActivity = Date.now();
let busy = false;
let served = 0;
let pendingInvalidate = false;
const queue = [];

async function pump() {
  if (busy) return;
  const job = queue.shift();
  if (!job) return;
  busy = true;
  try {
    if (pendingInvalidate) { pendingInvalidate = false; invalidate(); forgetStatCache(); }
    beginMcpRequest(job.ctx || {});
    // The WINDOW's query-log label (sent per request), not whatever this process inherited from the window that
    // started it.
    const run = () => runReadAction(job.args);
    try { job.resolve({ ok: true, result: await (job.querySource ? withQuerySource(job.querySource, run) : run()) }); }
    catch (e) { job.resolve({ ok: false, error: e && e.message ? e.message : String(e) }); }
    finally { endMcpRequest(); }
  } finally {
    busy = false; served++; lastActivity = Date.now();
    setImmediate(pump);
  }
}

function send(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': b.length });
  res.end(b);
}

const server = http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { error: 'unauthorised' });
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true, pid: process.pid, key: KEY, busy, queued: queue.length, served });
  if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
  const chunks = []; let size = 0;
  req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { req.destroy(); } else chunks.push(c); });
  req.on('end', () => {
    let body = null; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (_) { return send(res, 400, { error: 'bad json' }); }
    lastActivity = Date.now();
    if (req.url === '/invalidate') { pendingInvalidate = true; if (!busy && !queue.length) { pendingInvalidate = false; invalidate(); forgetStatCache(); } return send(res, 200, { ok: true }); }
    if (req.url !== '/call' || !body || !body.args || typeof body.args.action !== 'string') return send(res, 404, { error: 'not found' });
    new Promise((resolve) => { queue.push({ args: body.args, ctx: body.ctx, resolve,
      querySource: typeof body.querySource === 'string' && body.querySource.length <= 64 ? body.querySource : null }); pump(); })
      .then((out) => send(res, 200, out), (e) => send(res, 500, { error: String(e && e.message || e) }));
  });
});

function removeInfo() {
  try { const cur = JSON.parse(fs.readFileSync(INFO, 'utf8')); if (cur && cur.pid === process.pid) fs.rmSync(INFO, { force: true }); } catch (_) {}
}
function shutdown(why) {
  log(`search-daemon ${process.pid}: exiting (${why}) after ${served} request(s)`);
  removeInfo();
  server.close();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (e) => { warn('search-daemon uncaught: ' + (e && e.stack || e)); removeInfo(); process.exit(1); });

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  fs.mkdirSync(daemonDir(), { recursive: true });
  const tmp = INFO + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, port, token: TOKEN, key: KEY, startedAt: new Date().toISOString() }), { mode: 0o600 });
  fs.renameSync(tmp, INFO);
  log(`search-daemon ${process.pid}: serving key ${KEY} on 127.0.0.1:${port}; exits after ${IDLE_MS / 60000} idle min`);
});

setInterval(() => {
  if (!busy && !queue.length && Date.now() - lastActivity >= IDLE_MS) shutdown(`idle ${Math.round(IDLE_MS / 60000)} min`);
  // Someone else's info file (a newer start after ours was deleted)? Then we are an orphan: leave once idle.
  try { const cur = JSON.parse(fs.readFileSync(INFO, 'utf8')); if (cur.pid !== process.pid && !busy && !queue.length) shutdown('replaced'); }
  catch (_) { if (!busy && !queue.length) shutdown('info file gone'); }
}, Math.min(30_000, IDLE_MS)).unref?.();
