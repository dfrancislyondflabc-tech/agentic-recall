#!/usr/bin/env node
// scripts/shared-server.mjs — ONE agentic-recall MCP server for every Claude session on this machine
// (MEM-128, A9; Daniel 2026-12-05: "turn the 6 into 1 so that other people who install my agentic recall
// through NPM still don't have it take too much RAM").
//
// THE MEASUREMENT. Each Claude session starts its own server: `npx -y agentic-recall@2` is an npm wrapper
// (~40 MB) plus a node server (~37 MB before any index is loaded) — six sessions, ~460 MB, six schedulers
// each spawning the capture walker, six copies of every index a search loads.
//
// THE SHAPE. This process listens on a UNIX SOCKET. Each connection is one MCP session — its own McpServer,
// its own handshake and client identity — over the same stdio framing the SDK uses (StdioServerTransport
// takes any pair of streams; a socket is both). Everything below the protocol is shared, exactly as it is
// shared between requests in one session today: the loaded indexes, the vector state, the heartbeat, ONE
// scheduler. A session is attached by `bin/agentic-recall-connect`, a POSIX sh script that starts this
// process if its socket is not alive and then `exec nc -U <socket>` — so a session costs one `nc`
// (~1 MB), not ~77 MB of Node.
//
//   node scripts/shared-server.mjs --socket <path>            run in the foreground (what the daemon is)
//   node scripts/shared-server.mjs --socket <path> --spawn    start it DETACHED (own session: a client that
//                                                              is killed with its process group does not take
//                                                              it down), wait until it accepts, exit 0
//
// LIFETIME. It exits by itself after MEMORY_SHARED_SERVER_IDLE_MIN (10) minutes with no session attached,
// removing its socket and pid file first, so the next session starts a fresh one (and a fresh install's code).
// One session disconnecting closes only that session's McpServer. If this process dies, every attached
// session sees its server close (nc exits); the NEXT session to start runs the connector, which starts a new
// one. A session that was open at the time must reconnect (Claude Code: /mcp → reconnect).
//
// WHAT STAYS THE SAME: `agentic-recall` (index.js, stdio) is unchanged and remains the default. Windows has no
// sh/nc in a stock install, so it keeps the stdio server (the connector refuses there and says so).

import net from 'node:net';
import { existsSync, unlinkSync, writeFileSync, readFileSync, statSync, renameSync, openSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const argOf = (f) => { const i = argv.indexOf(f); return i === -1 ? null : argv[i + 1]; };
const SOCK = argOf('--socket') || process.env.AGENTIC_RECALL_SOCKET;
if (!SOCK) { console.error('shared-server: --socket <path> is required'); process.exit(2); }
const PIDFILE = `${SOCK}.pid`;
const LOGFILE = argOf('--log') || `${SOCK.replace(/\.sock$/, '')}.log`;
const IDLE_MS = Math.max(0, Number(process.env.MEMORY_SHARED_SERVER_IDLE_MIN ?? 10)) * 60_000;

/** Is something accepting on the socket right now? (A connect that succeeds is the only real proof.) */
function accepting(path, timeoutMs = 1500) {
  return new Promise((res) => {
    const c = net.connect(path);
    const done = (v) => { try { c.destroy(); } catch { /* gone */ } res(v); };
    c.once('connect', () => done(true));
    c.once('error', () => done(false));
    setTimeout(() => done(false), timeoutMs).unref();
  });
}

// ---- --spawn: start the daemon detached and wait for it ---------------------------------------------
if (argv.includes('--spawn')) {
  if (await accepting(SOCK)) process.exit(0);
  try { mkdirSync(dirname(LOGFILE), { recursive: true }); } catch { /* the open below says */ }
  // Rotate at start: one previous log kept, so a long-lived install's log cannot grow without bound.
  try { if (statSync(LOGFILE).size > 5 * 1024 * 1024) renameSync(LOGFILE, `${LOGFILE}.1`); } catch { /* none yet */ }
  const fd = openSync(LOGFILE, 'a');
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--socket', SOCK],
    { cwd: ROOT, env: process.env, detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
  child.unref();
  const deadline = Date.now() + Number(process.env.MEMORY_SHARED_SERVER_START_MS ?? 60_000);
  while (Date.now() < deadline) {
    if (await accepting(SOCK, 500)) process.exit(0);
    await new Promise((r) => setTimeout(r, 100));
  }
  console.error(`shared-server: the server did not start listening on ${SOCK} within the deadline — see ${LOGFILE}`);
  process.exit(1);
}

// ---- the daemon --------------------------------------------------------------------------------------
// This process IS the one shared process, so MEM-125's separate search process would only be a second
// copy of every index: searches run here.
if (process.env.MEMORY_SHARED_SEARCH === undefined) process.env.MEMORY_SHARED_SEARCH = '0';

// ONE server per socket, decided by an EXCLUSIVE lock held for this process's whole life (`<socket>.lock`, wx,
// holding the pid; a dead holder's lock is taken over). Checking "is something accepting?" alone is a race:
// two daemons started together both see nothing, and the second unlinks the first one's fresh socket file —
// measured in the first smoke test, which left a server listening on a path nobody could reach.
const LOCKFILE = `${SOCK}.lock`;
const alivePid = (pid) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function takeLock() {
  for (let i = 0; i < 2; i++) {
    try { writeFileSync(LOCKFILE, String(process.pid), { flag: 'wx', mode: 0o600 }); return true; }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    let holder = NaN; try { holder = parseInt(readFileSync(LOCKFILE, 'utf8'), 10); } catch { /* vanished */ }
    if (alivePid(holder)) return false;
    try { unlinkSync(LOCKFILE); } catch { /* raced */ }
  }
  return false;
}
let OWNER = false;
// The lock is taken BEFORE the server's modules load: measured in A10, three connectors racing each started a daemon
// and each loaded the whole server (~58 MB) before two of them found the lock taken.
if (!takeLock()) { console.error(`shared-server: another server owns ${SOCK}; exiting`); process.exit(0); }
OWNER = true;
if (existsSync(SOCK)) { try { unlinkSync(SOCK); } catch { /* the listen below says */ } }

const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
const { log, error } = await import('../lib/logger.js');
const { registerMemoryTools } = await import('../tools/memory.js');
const { memoryDir, indexPath, configWarning } = await import('../lib/config.js');
const { versionBanner, serverVersionString, serverVersion } = await import('../lib/version.js');
const { startHeartbeat } = await import('../lib/heartbeat.js');
const { startScheduler } = await import('../lib/scheduler.js');


{
  const dir = memoryDir();
  if (!process.env.MEMORY_DIR && !existsSync(dir)) {
    error(`REFUSING TO START: no memory folder is configured (MEMORY_DIR unset, ${dir} absent). Same rule as index.js.`);
    process.exit(78);
  }
}

const sessions = new Set();
let idleTimer = null;
let seq = 0;

function cleanup() {
  if (!OWNER) return;                              // never remove another server's socket
  OWNER = false;
  try { if (readFileSync(PIDFILE, 'utf8').trim() === String(process.pid)) unlinkSync(PIDFILE); } catch { /* gone */ }
  try { unlinkSync(SOCK); } catch { /* gone */ }
  try { if (readFileSync(LOCKFILE, 'utf8').trim() === String(process.pid)) unlinkSync(LOCKFILE); } catch { /* gone */ }
}
function armIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  if (sessions.size || !IDLE_MS) return;
  idleTimer = setTimeout(() => {
    if (sessions.size) return;
    log(`shared-server: no session for ${IDLE_MS / 60000} min; exiting`);
    // Socket and pid file go FIRST, so a connector arriving now starts a new server instead of
    // connecting to one that is on its way out.
    cleanup();
    listener.close();
    process.exit(0);
  }, IDLE_MS);
  idleTimer.unref?.();
}

process.on('SIGPIPE', () => { /* a session closed under a write */ });
process.on('SIGTERM', () => { log('shared-server: SIGTERM, shutting down'); cleanup(); process.exit(0); });
process.on('SIGINT', () => { cleanup(); process.exit(0); });
process.on('exit', cleanup);
process.on('uncaughtException', (err) => { error('shared-server: uncaught exception:', err && err.message); });
process.on('unhandledRejection', (reason) => { error('shared-server: unhandled rejection:', reason); });

const listener = net.createServer((socket) => {
  const id = ++seq;
  const server = new McpServer({ name: 'agentic-recall', version: serverVersion().packageVersion || '0.0.0' });
  registerMemoryTools(server);
  const transport = new StdioServerTransport(socket, socket);
  const entry = { id, server, socket, at: Date.now() };
  sessions.add(entry);
  armIdle();
  let closed = false;
  const close = (why) => {
    if (closed) return;
    closed = true;
    sessions.delete(entry);
    server.close().catch(() => { /* already closed */ });
    log(`shared-server: session ${id} closed (${why}); ${sessions.size} attached`);
    armIdle();
  };
  socket.on('error', (e) => close(`socket error ${e.code || e.message}`));
  socket.on('close', () => close('disconnected'));
  server.connect(transport)
    .then(() => log(`shared-server: session ${id} attached; ${sessions.size} attached`))
    .catch((e) => { error(`shared-server: session ${id} failed to start: ${e.message}`); socket.destroy(); });
});
listener.on('error', (e) => { error(`shared-server: cannot listen on ${SOCK}: ${e.message}`); process.exit(1); });
listener.listen(SOCK, () => {
  // Owner only: on Linux the socket may sit in a shared /tmp, and a connection IS a full MCP session.
  try { chmodSync(SOCK, 0o600); } catch { /* best effort; the directory is the second fence */ }
  try { writeFileSync(PIDFILE, String(process.pid)); } catch { /* the connector also checks the socket */ }
  startHeartbeat();
  startScheduler({ log: (m) => log(m) });
  log(versionBanner());
  const cw = configWarning();
  if (cw) log(`CONFIG: ${cw.why} — ${cw.effect}. Fix: ${cw.fix}`);
  log(`shared-server: listening on ${SOCK} (pid ${process.pid}) — ${serverVersionString()} corpus=${memoryDir()} index=${indexPath()}`);
  armIdle();
});
