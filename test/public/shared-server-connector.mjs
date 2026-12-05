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
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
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
