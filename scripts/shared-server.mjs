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
//   node scripts/shared-server.mjs --ensure    what the connector runs: find this configuration's socket in the
//                                               PRIVATE run folder, start the server if nothing accepts there
//                                               (DETACHED: a client killed with its process group does not take it
//                                               down), wait until it accepts, print the socket path, exit 0.
//                                               Exit 3 = sharing is not possible here (the connector then runs
//                                               the stdio server); any other non-zero = failed, reason on stderr.
//   node scripts/shared-server.mjs --where     print the socket path this configuration uses (tests, diagnosis)
//   node scripts/shared-server.mjs --socket <path>   run in the foreground (what the daemon is)
//
// WHERE (MEM-128 review). Socket, pid, lock and log live in a folder only this user can enter:
// $XDG_RUNTIME_DIR/agentic-recall when XDG_RUNTIME_DIR is set and ours, else ~/.agentic-recall/run (made 0700);
// AGENTIC_RECALL_SOCKET_DIR overrides. The folder's owner and mode are CHECKED, and the socket's owner is checked
// before anything connects to it. The first version used $TMPDIR, else /tmp — on Linux that is the shared /tmp,
// where another user could put a listener at the (guessable, `ps`-visible) socket path and receive the session.
//
// ALIVE = THE SOCKET ACCEPTS. A pid proves nothing after a crash or a reboot: the number may now belong to an
// unrelated process. The lock records pid, a random token and the start time; a holder counts only while its pid
// lives AND it either accepts on the socket or is still inside its start-up grace. Only the holder whose token is
// in the lock removes the files.
//
// LIFETIME. It exits by itself after MEMORY_SHARED_SERVER_IDLE_MIN (10) minutes with no session attached,
// removing its socket and pid file first, so the next session starts a fresh one (and a fresh install's code).
// One session disconnecting closes only that session's McpServer. If this process dies, every attached
// session sees its server close (nc exits); the NEXT session to start runs the connector, which starts a new
// one. A session that was open at the time must reconnect (Claude Code: /mcp → reconnect).
//
// WHAT STAYS THE SAME: `agentic-recall` (index.js, stdio) is unchanged and remains the default. Windows has no
// sh/nc in a stock install; under MSYS/Cygwin, or where `nc -U` is missing, the connector says so and runs the
// stdio server for that session instead.

import net from 'node:net';
import { existsSync, unlinkSync, writeFileSync, readFileSync, statSync, lstatSync, renameSync, openSync, closeSync, fchmodSync,
  mkdirSync, chmodSync, readSync } from 'node:fs';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const argOf = (f) => { const i = argv.indexOf(f); return i === -1 ? null : argv[i + 1]; };
const START_MS = Number(process.env.MEMORY_SHARED_SERVER_START_MS ?? 60_000);
const IDLE_MS = Math.max(0, Number(process.env.MEMORY_SHARED_SERVER_IDLE_MIN ?? 10)) * 60_000;
const UID = typeof process.getuid === 'function' ? process.getuid() : null;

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

class Refusal extends Error { constructor(msg, code = 1) { super(msg); this.exitCode = code; } }

/** A folder only this user can enter, or a Refusal saying exactly what is wrong with it. */
function checkPrivate(d) {
  let st;
  try { st = lstatSync(d); } catch (e) { throw new Refusal(`cannot use ${d}: ${e.code || e.message}`); }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Refusal(`${d} is not a plain folder (a symlink or a file); refusing to put the socket there`);
  if (UID !== null && st.uid !== UID) throw new Refusal(`${d} belongs to uid ${st.uid}, not to you (uid ${UID}); refusing to put the socket there`);
  if (UID !== null && (st.mode & 0o077)) {
    throw new Refusal(`${d} is open to other users (mode ${(st.mode & 0o777).toString(8)}); it must be private — run: chmod 700 '${d}'`);
  }
  return d;
}

/** The private run folder: AGENTIC_RECALL_SOCKET_DIR, else $XDG_RUNTIME_DIR/agentic-recall, else ~/.agentic-recall/run. */
export function runDir(env = process.env) {
  if (env.AGENTIC_RECALL_SOCKET_DIR) {
    const d = resolve(env.AGENTIC_RECALL_SOCKET_DIR);
    try { mkdirSync(d, { recursive: true, mode: 0o700 }); } catch { /* checkPrivate says */ }
    return checkPrivate(d);
  }
  const xdg = env.XDG_RUNTIME_DIR;
  if (xdg && isAbsolute(xdg)) {
    let ours = false;
    try { const st = statSync(xdg); ours = st.isDirectory() && (UID === null || st.uid === UID); } catch { /* unusable */ }
    if (ours) {
      const d = join(xdg, 'agentic-recall');
      try { mkdirSync(d, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw new Refusal(`cannot create ${d}: ${e.code || e.message}`); }
      return checkPrivate(d);
    }
  }
  const d = join(homedir(), '.agentic-recall', 'run');
  try { mkdirSync(d, { recursive: true, mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw new Refusal(`cannot create ${d}: ${e.code || e.message}`); }
  return checkPrivate(d);
}

/** absent | ours | foreign (another user's, or not a socket we may replace). */
function socketState(p) {
  let st;
  try { st = lstatSync(p); } catch (e) { return e.code === 'ENOENT' ? 'absent' : 'foreign'; }
  if (UID !== null && st.uid !== UID) return 'foreign';
  return st.isSocket() ? 'ours' : 'stale';
}

/** The last lines of the log, for a failure message. */
function logTail(file, bytes = 2048) {
  let fd = null;
  try {
    const size = statSync(file).size, start = Math.max(0, size - bytes), buf = Buffer.alloc(size - start);
    fd = openSync(file, 'r'); readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8').split('\n').filter((l) => l.trim()).slice(-8).map((l) => `    ${l}`).join('\n');
  } catch { return '    (no log)'; } finally { if (fd !== null) { try { closeSync(fd); } catch { /* best effort */ } } }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- --ensure / --where: what the connector runs --------------------------------------------------
if (argv.includes('--ensure') || argv.includes('--where')) {
  const fail = (e) => { process.stderr.write(`agentic-recall-connect: ${e.message || e}\n`); process.exit(e.exitCode || 1); };
  try {
    const { sharingKey, resolvedConfigEnv } = await import('../lib/sharing-key.js');
    // The shared server cannot see a window's environment (nc forwards bytes), so the query-log label is keyed too.
    const key = sharingKey({ includeQuerySource: true });
    const dir = runDir();
    const sock = join(dir, `agentic-recall-${key}.sock`);
    // sun_path is 104 bytes on macOS/BSD, 108 on Linux (with the NUL): past it, listen/connect fail or truncate.
    if (Buffer.byteLength(sock) > 103) {
      throw new Refusal(`the socket path ${sock} is ${Buffer.byteLength(sock)} bytes, over the 103 a unix socket allows (set AGENTIC_RECALL_SOCKET_DIR to a shorter private folder)`, 3);
    }
    if (argv.includes('--where')) { process.stdout.write(sock + '\n'); process.exit(0); }
    const logFile = sock.replace(/\.sock$/, '.log');
    const ready = async (ms) => socketState(sock) === 'ours' && await accepting(sock, ms);
    if (socketState(sock) === 'foreign') throw new Refusal(`${sock} exists and is not this user's socket; refusing to connect to it`);
    if (await ready(1500)) { process.stdout.write(sock + '\n'); process.exit(0); }

    // Rotate at start: one previous log kept, so a long-lived install's log cannot grow without bound.
    try { if (statSync(logFile).size > 5 * 1024 * 1024) renameSync(logFile, `${logFile}.1`); } catch { /* none yet */ }
    const fd = openSync(logFile, 'a', 0o600);
    try { fchmodSync(fd, 0o600); } catch { /* best effort; the folder is private anyway */ }
    // The window's relative paths are resolved against ITS folder here: the server runs in the code's folder.
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--socket', sock],
      { cwd: ROOT, env: resolvedConfigEnv(process.env), detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
    let exited = null;
    child.on('exit', (code, sig) => { exited = { code, sig }; });
    child.on('error', (e) => { exited = { code: null, sig: null, error: e.message }; });
    child.unref();
    closeSync(fd);
    const deadline = Date.now() + START_MS;
    while (Date.now() < deadline) {
      if (await ready(500)) { process.stdout.write(sock + '\n'); process.exit(0); }
      // WATCH THE CHILD: a server that exits before it serves fails the connector NOW, with its reason — not after
      // the whole start-up deadline. Exit 0 means another server owns this socket (a race): keep waiting for it.
      if (exited && exited.code !== 0) {
        throw new Refusal(`the shared server exited before serving (${exited.error || (exited.sig ? `signal ${exited.sig}` : `exit code ${exited.code}`)}). Last lines of ${logFile}:\n${logTail(logFile)}`);
      }
      await sleep(100);
    }
    throw new Refusal(`the shared server did not start listening on ${sock} within ${START_MS / 1000} s. Last lines of ${logFile}:\n${logTail(logFile)}`);
  } catch (e) { fail(e); }
}

// ---- the daemon --------------------------------------------------------------------------------------
const SOCK = argOf('--socket') || process.env.AGENTIC_RECALL_SOCKET;
if (!SOCK) { console.error('shared-server: --ensure, --where or --socket <path> is required'); process.exit(2); }
const PIDFILE = `${SOCK}.pid`;
// This process IS the one shared process, so MEM-125's separate search process would only be a second
// copy of every index: searches run here.
if (process.env.MEMORY_SHARED_SEARCH === undefined) process.env.MEMORY_SHARED_SEARCH = '0';

// ONE server per socket, decided by an EXCLUSIVE lock held for this process's whole life (`<socket>.lock`, wx).
// Checking "is something accepting?" alone is a race: two daemons started together both see nothing, and the
// second unlinks the first one's fresh socket file — measured in the first smoke test, which left a server
// listening on a path nobody could reach.
//
// WHO HOLDS IT. The lock holds {pid, token, startedAt}. A holder counts only while its pid is alive AND it either
// accepts on the socket or is still inside its start-up grace (START_MS). A pid alone is not proof: after a crash
// (SIGKILL, the OOM killer) or a reboot the files stay, and the number can belong to an unrelated process — the
// first version then refused to start, for good. Old-format locks (a bare pid) are read the same way.
const LOCKFILE = `${SOCK}.lock`;
const TOKEN = randomBytes(12).toString('hex');
const alivePid = (pid) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function readLock() {
  try {
    const t = readFileSync(LOCKFILE, 'utf8').trim();
    if (t.startsWith('{')) { const j = JSON.parse(t); return { pid: Number(j.pid), token: j.token ?? null, startedAt: j.startedAt ?? null }; }
    return { pid: parseInt(t, 10), token: null, startedAt: null };
  } catch { return null; }
}
const lockIsMine = () => readLock()?.token === TOKEN;
async function takeLock() {
  for (let i = 0; i < 3; i++) {
    try { writeFileSync(LOCKFILE, JSON.stringify({ pid: process.pid, token: TOKEN, startedAt: Date.now() }), { flag: 'wx', mode: 0o600 }); return true; }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    const h = readLock();
    let age = Infinity; try { age = Date.now() - statSync(LOCKFILE).mtimeMs; } catch { /* vanished: retry */ }
    if (h && alivePid(h.pid) && (age < START_MS || await accepting(SOCK))) return false;
    try { unlinkSync(LOCKFILE); } catch { /* raced */ }
  }
  return false;
}
let OWNER = false;
// The lock is taken BEFORE the server's modules load: measured in A10, three connectors racing each started a daemon
// and each loaded the whole server (~58 MB) before two of them found the lock taken.
if (!(await takeLock())) { console.error(`shared-server: another server owns ${SOCK}; exiting`); process.exit(0); }
OWNER = true;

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

// Still ours after the module load? Two daemons that both found the same stale lock can both have cleared it; the
// later writer's lock is the one on disk, and the other leaves here before it touches the socket.
if (!lockIsMine()) { OWNER = false; console.error(`shared-server: another server took ${SOCK} while this one loaded; exiting`); process.exit(0); }
if (existsSync(SOCK)) { try { unlinkSync(SOCK); } catch { /* the listen below says */ } }

const sessions = new Set();
let idleTimer = null;
let seq = 0;

function cleanup() {
  if (!OWNER) return;
  OWNER = false;
  // Never remove another server's files: if a newer server took the lock over (ours looked dead to it — e.g. our
  // socket file was deleted from under us), the socket, pid file and lock are ITS now.
  if (!lockIsMine()) return;
  try { if (readFileSync(PIDFILE, 'utf8').trim() === String(process.pid)) unlinkSync(PIDFILE); } catch { /* gone */ }
  try { unlinkSync(SOCK); } catch { /* gone */ }
  try { unlinkSync(LOCKFILE); } catch { /* gone */ }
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
  try { writeFileSync(PIDFILE, String(process.pid), { mode: 0o600 }); } catch { /* the connector also checks the socket */ }
  startHeartbeat();
  startScheduler({ log: (m) => log(m) });
  log(versionBanner());
  const cw = configWarning();
  if (cw) log(`CONFIG: ${cw.why} — ${cw.effect}. Fix: ${cw.fix}`);
  log(`shared-server: listening on ${SOCK} (pid ${process.pid}) — ${serverVersionString()} corpus=${memoryDir()} index=${indexPath()}`);
  armIdle();
});
