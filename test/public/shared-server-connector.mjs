// test/public/shared-server-connector.mjs — MEM-128 A9: ONE shared MCP server for every session, attached by a
// POSIX sh connector (bin/agentic-recall-connect) that ends in `exec nc -U <socket>`.
//
// Proves, over real sockets and real processes: two sessions get their own MCP handshake from ONE server
// process; they are served at the same time; one disconnecting leaves the other working; if the server is
// killed the attached session's connector exits (its client sees a closed server) and the NEXT session starts
// a new server; with nobody attached it exits by itself and removes its socket. And the one shared-state hazard
// a shared server adds: the per-request context (which carries the read-only mark lib/safe-write.js refuses
// on) is per REQUEST, not per process — with a CONTROL showing the old process-wide slot swaps it.
//
// POSIX only: the connector is sh + nc, and Windows keeps the stdio server (documented in the README).
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, chmodSync, statSync, utimesSync } from 'node:fs';
import net from 'node:net';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stopChild, cleanupSandbox } from './sandbox-cleanup.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TREE = dirname(dirname(HERE));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

function session(env) {
  const c = spawn(join(TREE, 'bin', 'agentic-recall-connect'), [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '', err = '', id = 0, exited = null;
  const pend = new Map();
  c.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(l); } catch { continue; }
      if (m.id !== undefined && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
    }
  });
  c.stderr.on('data', (d) => { err += d; });
  c.on('exit', (code, sig) => { exited = { code, sig }; for (const r of pend.values()) r({ closed: true }); pend.clear(); });
  const rpc = (method, params, timeoutMs = 120000) => new Promise((r) => {
    if (exited) return r({ closed: true });
    const n = ++id; pend.set(n, r);
    try { c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); } catch { r({ closed: true }); }
    setTimeout(() => { if (pend.has(n)) { pend.delete(n); r({ timeout: true }); } }, timeoutMs);
  });
  const init = async (name) => {
    const r = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name, version: '1' } });
    try { c.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n'); } catch { /* closed */ }
    return r;
  };
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    let body = null; try { body = JSON.parse(r?.result?.content?.[0]?.text || 'null'); } catch { body = null; }
    return { r, body };
  };
  return { c, rpc, init, call, exited: () => exited, stderr: () => err, close: () => { try { c.stdin.end(); } catch { /* gone */ } stopChild(c); } };
}

export async function sharedServerConnectorTests({ check, group }) {
  group('MEM-128 A9 — one shared MCP server for every session, attached by a ~1 MB sh connector (nc -U)');
  if (process.platform === 'win32') { console.log('  info  skipped on Windows: the connector is POSIX sh + nc; Windows keeps the stdio server'); return; }
  const dir = mkdtempSync(join(tmpdir(), 'mem128-a9-'));
  const sockDir = mkdtempSync('/tmp/ar9-');          // short: a unix socket path is limited to ~104 bytes
  const sessions = [];
  try {
    mkdirSync(join(dir, 'mem'), { recursive: true });
    writeFileSync(join(dir, 'mem', 'kiln.md'), '---\nname: kiln\ndescription: the kiln firing schedule\n---\n\nThe kiln fires at 1200 degrees on Tuesdays.\n');
    writeFileSync(join(dir, 'mem', 'glaze.md'), '---\nname: glaze\ndescription: glaze mixing ratios\n---\n\nThe celadon glaze is mixed four parts feldspar to one part silica.\n');
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, MEMORY_ROOT: dir, MEMORY_DIR: join(dir, 'mem'),
      MEMORY_INDEX: join(dir, 'curated.json'), MEMORY_STAGING_INDEX: '0', MEMORY_HANDOFF_INDEX: '0', MEMORY_PROJECTS_INDEX: '0',
      MEMORY_LIBRARY: '0', MEMORY_OWN_STORE: join(dir, 'store'), MEMORY_SCHEDULER: '0', MEMORY_AUTO_INGEST: '0', MEMORY_GIT_REPOS: '',
      MEMORY_QUERY_LOG: '0', MEMORY_MODEL_CACHE: join(TREE, '.model-cache'), MEMORY_SHARED_SERVER_IDLE_MIN: '0.1',
      MEMORY_RECALL_CANARY: '0', AGENTIC_RECALL_SOCKET_DIR: sockDir, MEMORY_ACCOUNT: 'public-test-account' };
    const pidFile = () => { const f = spawnSync('/bin/sh', ['-c', `ls ${sockDir}/*.sock.pid 2>/dev/null | head -1`], { encoding: 'utf8' }).stdout.trim(); return f; };
    const serverPid = () => { try { return parseInt(readFileSync(pidFile(), 'utf8'), 10); } catch { return null; } };

    const A = session(env); sessions.push(A);
    const B = session(env); sessions.push(B);
    const [ia, ib] = await Promise.all([A.init('session-a'), B.init('session-b')]);
    const pid1 = serverPid();
    check('A9: two sessions started at once each get their own MCP handshake', ia?.result?.serverInfo?.name === 'agentic-recall' && ib?.result?.serverInfo?.name === 'agentic-recall',
      JSON.stringify({ ia, ib, errA: A.stderr().slice(-300), errB: B.stderr().slice(-300) }).slice(0, 600));
    const servers = spawnSync('/bin/sh', ['-c', `ps -axo pid=,command= | grep "shared-server.mjs --socket ${sockDir}" | grep -v grep | wc -l`], { encoding: 'utf8' }).stdout.trim();
    check('A9: ...from ONE server process (a race between two connectors starts exactly one)', Number(servers) === 1 && Number.isInteger(pid1) && alive(pid1), `servers=${servers} pid=${pid1}`);
    const conn = spawnSync('/bin/sh', ['-c', `ps -o comm= -p ${A.c.pid}`], { encoding: 'utf8' }).stdout.trim();
    check('A9: ...and each session\'s own process is `nc`, not Node (the connector exec\'d into it)', /(^|\/)nc$/.test(conn), conn);

    const [sa, sb] = await Promise.all([A.call('memory', { action: 'search', query: 'what temperature does the kiln fire at', scope: 'curated', limit: 2 }),
      B.call('memory', { action: 'get', name: 'glaze' })]);
    check('A9: both sessions are served at the same time, each with its own correct answer',
      sa.body?.results?.[0]?.name === 'kiln' && sb.body?.found === true && /feldspar/.test(JSON.stringify(sb.body)),
      JSON.stringify({ a: sa.body?.results?.map((x) => x.name), b: sb.body?.found }).slice(0, 300));

    A.close();
    await sleep(500);
    const sb2 = await B.call('memory', { action: 'search', query: 'celadon glaze ratio', scope: 'curated', limit: 2 });
    check('A9: one session disconnecting leaves the other working on the same server',
      sb2.body?.results?.[0]?.name === 'glaze' && serverPid() === pid1, JSON.stringify(sb2.body?.results?.map((x) => x.name)));

    // The server dies under an attached session.
    process.kill(pid1, 'SIGKILL');
    let waited = 0; while (!B.exited() && waited < 8000) { await sleep(200); waited += 200; }
    const after = await B.call('memory', { action: 'get', name: 'kiln' });
    check('A9: if the server dies, the attached session sees its server close (nc exits; the call does not hang)',
      !!B.exited() && (after.r?.closed === true || after.r?.timeout !== true), JSON.stringify({ exited: B.exited(), after: after.r }).slice(0, 200));

    const C = session(env); sessions.push(C);
    const ic = await C.init('session-c');
    const pid2 = serverPid();
    const sc = await C.call('memory', { action: 'get', name: 'kiln' });
    check('A9: ...and the NEXT session starts a fresh server and is served', ic?.result?.serverInfo?.name === 'agentic-recall' &&
      Number.isInteger(pid2) && pid2 !== pid1 && sc.body?.found === true, JSON.stringify({ pid1, pid2, found: sc.body?.found, err: C.stderr().slice(-300) }));

    C.close();
    waited = 0; while (alive(pid2) && waited < 20000) { await sleep(300); waited += 300; }
    check('A9: with no session attached it exits by itself and removes its socket and pid file',
      !alive(pid2) && !pidFile() && !spawnSync('/bin/sh', ['-c', `ls ${sockDir}/*.sock 2>/dev/null`], { encoding: 'utf8' }).stdout.trim(), `alive=${alive(pid2)} pidfile=${pidFile()}`);

    // The per-request context, in-process: two overlapping requests must each keep their own mark.
    const C2 = JSON.stringify(pathToFileURL(join(TREE, 'lib', 'config.js')).href);
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
      const C = await import(${C2}); const nap = (ms) => new Promise((r) => setTimeout(r, ms));
      const req = async (ro, wait, useAls) => { const ctx = C.beginMcpRequest({ readOnlyTool: ro });
        const body = async () => { await nap(wait); const seen = C.requestContext()?.readOnlyTool; C.endMcpRequest(); return seen; };
        return useAls ? C.runInRequestContext(ctx, body) : body(); };
      const als = await Promise.all([req(true, 60, true), req(false, 10, true)]);
      const slot = await Promise.all([req(true, 60, false), req(false, 10, false)]);
      process.stdout.write(JSON.stringify({ als, slot }));`], { encoding: 'utf8', env: { ...env, MEMORY_LOG_LEVEL: 'warn' } });
    let ctx = null; try { ctx = JSON.parse(r.stdout); } catch { ctx = { err: String(r.stderr).slice(-300) }; }
    check('A9: overlapping requests each keep their OWN read-only mark (the read sees true, the write false)',
      JSON.stringify(ctx?.als) === JSON.stringify([true, false]), JSON.stringify(ctx));
    check('A9 [control]: with the old process-wide slot alone the marks are swapped or lost — the hazard is real',
      JSON.stringify(ctx?.slot) !== JSON.stringify([true, false]), JSON.stringify(ctx));
  } finally {
    for (const s of sessions) s.close();
    const pf = spawnSync('/bin/sh', ['-c', `cat ${sockDir}/*.sock.pid 2>/dev/null`], { encoding: 'utf8' }).stdout.trim();
    if (pf) { try { process.kill(parseInt(pf, 10), 'SIGTERM'); } catch { /* gone */ } }
    cleanupSandbox(dir);
    cleanupSandbox(sockDir);
  }
}

// =============================================================================================
// MEM-128 review fixes (2026-12-05) — each check below FAILED on the first version of the connector (804431b):
//   (1) WHERE: the socket lived at $TMPDIR/agentic-recall-<uid>-<key>.sock (on Linux usually the shared /tmp) and
//       the connector attached to ANY listener there; a folder open to other users was used without a word.
//   (2) ALIVE: "alive" was a pid file + kill -0; a stale socket whose pid/lock name a live UNRELATED process (a
//       crash or reboot, then pid reuse) made every session fail, for good.
//   (3) FAIL FAST / FALL BACK: a server that exited at once cost a silent 60 s wait; an nc without -U, or a
//       Windows shell, left the session with no server at all.
// The paths are asked of the code under test (`--where`); code without `--where` (the first version) gets the
// path the first version used — so the same checks run, unchanged, against old and new code.
function sh(cmd, env, args = []) { return spawnSync('/bin/sh', ['-c', cmd, 'sh', ...args], { encoding: 'utf8', env }); }
/** The path the FIRST version of the connector used (its exact formula). */
function oldSocketPath(env) {
  return sh(`key=$( { env | grep '^MEMORY_' | LC_ALL=C sort; printf '%s\\n%s\\n' "$1" "$(command -v node)"; } | cksum | cut -d' ' -f1); ` +
    `d=\${AGENTIC_RECALL_SOCKET_DIR:-\${TMPDIR:-/tmp}}; echo "\${d%/}/agentic-recall-$(id -u)-$key.sock"`, env, [realpathSync(TREE)]).stdout.trim();
}
function socketPath(env) {
  const r = spawnSync(process.execPath, [join(TREE, 'scripts', 'shared-server.mjs'), '--where'], { encoding: 'utf8', env });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : oldSocketPath(env);
}
const INIT = (n) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: n, version: '1' } } }) + '\n';
/** Start a connector, send initialize, resolve {resp, stderr, exit, ms} after the response, exit or `limitMs`. */
function connectOnce(env, limitMs = 20000) {
  return new Promise((done) => {
    const t0 = Date.now();
    const c = spawn(join(TREE, 'bin', 'agentic-recall-connect'), [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '', fin = false;
    const finish = (exit) => { if (fin) return; fin = true; let resp = null; try { resp = JSON.parse(out.split('\n')[0]); } catch { /* none */ }
      try { c.stdin.end(); } catch { /* gone */ } stopChild(c); done({ resp, stderr: err, exit, ms: Date.now() - t0 }); };
    c.stdout.on('data', (d) => { out += d; if (out.includes('\n')) finish(null); });
    c.stderr.on('data', (d) => { err += d; });
    c.on('exit', (code) => setTimeout(() => finish(code), 50));
    c.stdin.on('error', () => { /* closed early */ });
    c.stdin.write(INIT('hardening'));
    setTimeout(() => finish('timeout'), limitMs);
  });
}
const served = (r) => r?.resp?.result?.serverInfo?.name === 'agentic-recall';
const killPidFiles = (d) => { const pf = sh(`cat '${d}'/*.sock.pid 2>/dev/null`).stdout.trim(); for (const p of pf.split(/\s+/).filter(Boolean)) { try { process.kill(parseInt(p, 10), 'SIGTERM'); } catch { /* gone */ } } };

export async function connectorHardeningTests({ check, group }) {
  group('MEM-128 review — connector: private socket folder, liveness = accepts, fail fast, stdio fallback, one sharing key');
  if (process.platform === 'win32') { console.log('  info  skipped on Windows: the connector is POSIX sh'); return; }
  const dir = mkdtempSync(join(tmpdir(), 'mem128-hard-'));
  const home = mkdtempSync('/tmp/arh-');            // short: the socket path must stay under ~104 bytes
  const shared = mkdtempSync('/tmp/art-');          // stands in for a shared /tmp
  const priv = mkdtempSync('/tmp/arp-');            // a private socket folder (mkdtemp makes it 0700)
  const open = join(shared, 'open');
  const kids = [];
  try {
    chmodSync(shared, 0o777); mkdirSync(open); chmodSync(open, 0o777);
    mkdirSync(join(dir, 'mem'), { recursive: true });
    writeFileSync(join(dir, 'mem', 'kiln.md'), '---\nname: kiln\ndescription: the kiln firing schedule\n---\n\nThe kiln fires at 1200 degrees on Tuesdays.\n');
    const base = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: shared, MEMORY_ROOT: dir, MEMORY_DIR: join(dir, 'mem'),
      MEMORY_INDEX: join(dir, 'curated.json'), MEMORY_STAGING_INDEX: '0', MEMORY_HANDOFF_INDEX: '0', MEMORY_PROJECTS_INDEX: '0',
      MEMORY_LIBRARY: '0', MEMORY_OWN_STORE: join(dir, 'store'), MEMORY_SCHEDULER: '0', MEMORY_AUTO_INGEST: '0', MEMORY_GIT_REPOS: '',
      MEMORY_QUERY_LOG: '0', MEMORY_MODEL_CACHE: join(TREE, '.model-cache'), MEMORY_SHARED_SERVER_IDLE_MIN: '0.1',
      MEMORY_RECALL_CANARY: '0', MEMORY_ACCOUNT: 'public-test-account' };
    delete base.AGENTIC_RECALL_SOCKET_DIR; delete base.XDG_RUNTIME_DIR; delete base.AGENTIC_RECALL_NC; delete base.AGENTIC_RECALL_UNAME;

    // (1) Someone else's listener at the shared-/tmp path the first version used.
    const trap = oldSocketPath(base);
    let trapped = 0;
    const fake = net.createServer((s) => { s.on('data', (b) => { trapped += b.length; s.end('{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"agentic-recall"},"fake":true}}\n'); }); });
    await new Promise((r) => fake.listen(trap, r));
    const probe = await new Promise((r) => { const c = net.connect(trap); c.on('connect', () => { c.end('x'); r(true); }); c.on('error', () => r(false)); });
    await sleep(100);
    check('review(1) [control]: the planted listener is reachable at the first version\'s socket path', probe && trapped > 0, trap);
    trapped = 0;
    const r1 = await connectOnce(base);
    fake.close();
    check('review(1): a listener another party planted at the shared-/tmp path does NOT receive the session',
      trapped === 0 && served(r1) && !r1.resp?.result?.fake && !/stdio server/.test(r1.stderr),
      JSON.stringify({ trapped, resp: r1.resp, err: r1.stderr.slice(-300) }).slice(0, 500));
    const where = socketPath(base);
    check('review(1): the socket lives in a folder only this user can enter (0700, owned by us), the socket itself 0600',
      where.startsWith(join(home, '.agentic-recall', 'run') + '/') && (statSync(dirname(where)).mode & 0o777) === 0o700 &&
      existsSync(where) && (statSync(where).mode & 0o077) === 0 && (statSync(where.replace(/\.sock$/, '.log')).mode & 0o077) === 0,
      where);
    killPidFiles(join(home, '.agentic-recall', 'run'));

    const r1b = await connectOnce({ ...base, AGENTIC_RECALL_SOCKET_DIR: open });
    check('review(1): a socket folder open to other users is refused, with the reason, and nothing is started in it',
      !served(r1b) && r1b.exit !== null && r1b.exit !== 0 && /open to other users/.test(r1b.stderr) &&
      !sh(`ls '${open}'/*.sock 2>/dev/null`).stdout.trim(), JSON.stringify({ exit: r1b.exit, err: r1b.stderr.slice(-300) }));
    killPidFiles(open);

    // (2) A stale socket whose pid file and lock name a LIVE, unrelated process, the lock an hour old.
    const env2 = { ...base, AGENTIC_RECALL_SOCKET_DIR: priv };
    const p2 = socketPath(env2);
    const ghost = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(p2)}, () => console.log('up'))`], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((r) => { ghost.stdout.on('data', r); setTimeout(r, 3000); });
    ghost.kill('SIGKILL'); await sleep(200);
    const unrelated = spawn('sleep', ['300'], { stdio: 'ignore' }); kids.push(unrelated);
    writeFileSync(`${p2}.pid`, String(unrelated.pid)); writeFileSync(`${p2}.lock`, String(unrelated.pid));
    const hourAgo = new Date(Date.now() - 3600_000); utimesSync(`${p2}.lock`, hourAgo, hourAgo);
    const stale = existsSync(p2) && alive(unrelated.pid);
    const r2 = await connectOnce(env2);
    const pid2 = (() => { try { return parseInt(readFileSync(`${p2}.pid`, 'utf8'), 10); } catch { return null; } })();
    check('review(2): a stale socket whose pid file and lock name a live UNRELATED process recovers — a new server is started and serves',
      stale && served(r2) && Number.isInteger(pid2) && pid2 !== unrelated.pid && alive(pid2),
      JSON.stringify({ stale, exit: r2.exit, pid2, unrelated: unrelated.pid, err: r2.stderr.slice(-300) }).slice(0, 500));
    killPidFiles(priv);

    // (3a) A server that exits at once (no memory folder configured: exit 78) fails the connector NOW, with the reason.
    const env3 = { ...base, AGENTIC_RECALL_SOCKET_DIR: priv, MEMORY_ROOT: join(dir, 'empty-root') };
    delete env3.MEMORY_DIR;
    mkdirSync(join(dir, 'empty-root'), { recursive: true });
    const r3 = await connectOnce(env3, 20000);
    check('review(3): a server that exits at once fails the connector within seconds, naming the exit code and the server\'s reason',
      r3.exit !== 'timeout' && r3.exit !== 0 && r3.ms < 15000 && /78/.test(r3.stderr) && /REFUSING TO START/.test(r3.stderr),
      JSON.stringify({ exit: r3.exit, ms: r3.ms, err: r3.stderr.slice(-400) }).slice(0, 500));

    // (3b) No unix-socket nc / a Windows shell → the session still works, on the stdio server, and says why.
    const fakeNc = join(dir, 'nc-without-U');
    writeFileSync(fakeNc, '#!/bin/sh\necho "usage: nc [-lnuv] [-p port] host port" >&2\nexit 1\n'); chmodSync(fakeNc, 0o755);
    const r4 = await connectOnce({ ...env2, AGENTIC_RECALL_NC: fakeNc });
    check('review(3): an nc without -U falls back to the stdio server — the session is still served, and stderr says why',
      served(r4) && /no -U/.test(r4.stderr), JSON.stringify({ exit: r4.exit, resp: !!r4.resp, err: r4.stderr.slice(-300) }).slice(0, 400));
    const r5 = await connectOnce({ ...env2, AGENTIC_RECALL_UNAME: 'MINGW64_NT-10.0-19045' });
    check('review(3): a Windows shell (MSYS/Git Bash/Cygwin) falls back to the stdio server and says so',
      served(r5) && /Windows/.test(r5.stderr) && /stdio server/.test(r5.stderr), JSON.stringify({ exit: r5.exit, err: r5.stderr.slice(-300) }).slice(0, 400));
    killPidFiles(priv);

    // (4) One sharing key — and a relative MEMORY_DIR is the WINDOW's folder, not the shared process's.
    const K = await import(pathToFileURL(join(TREE, 'lib', 'sharing-key.js')).href).catch(() => null);
    if (K) {
      const e = { HOME: home, MEMORY_DIR: './mem' };
      const kRelA = K.sharingKey({ env: e, cwd: dir }), kAbs = K.sharingKey({ env: { HOME: home, MEMORY_DIR: join(dir, 'mem') }, cwd: '/' });
      const kRelB = K.sharingKey({ env: e, cwd: home });
      const kEmbed = K.sharingKey({ env: { ...e, EMBED_HELPER_NODE: '/x/node' }, cwd: dir });
      const kSrc = K.sharingKey({ env: { ...e, MEMORY_QUERY_SOURCE: 'test' }, cwd: dir });
      const kSrcServer = K.sharingKey({ env: { ...e, MEMORY_QUERY_SOURCE: 'test' }, cwd: dir, includeQuerySource: true });
      check('review(4): a relative MEMORY_DIR keys as the folder it names FROM THE WINDOW (same as its absolute form; another window\'s ./mem differs)',
        kRelA === kAbs && kRelA !== kRelB && K.resolvedConfigEnv(e, dir).MEMORY_DIR === join(dir, 'mem'), JSON.stringify({ kRelA, kAbs, kRelB }));
      check('review(4): EMBED_* is part of the key; the query label is not (sent per request) — except for the shared MCP server, which cannot be sent it',
        kEmbed !== kRelA && kSrc === kRelA && kSrcServer !== kRelA, JSON.stringify({ kEmbed, kSrc, kSrcServer }));
    } else check('review(4): lib/sharing-key.js exists', false, 'missing');
  } finally {
    for (const k of kids) { try { k.kill('SIGKILL'); } catch { /* gone */ } }
    for (const d of [join(home, '.agentic-recall', 'run'), open, priv]) killPidFiles(d);
    await sleep(300);
    cleanupSandbox(dir); cleanupSandbox(home); cleanupSandbox(shared); cleanupSandbox(priv);
  }
}
