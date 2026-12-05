// MEM-125 — ONE SEARCH PROCESS FOR EVERY CLAUDE WINDOW, AND THE SAME ANSWERS AS BEFORE.
//
// Real servers over stdio in a sandbox. Proves: (1) two windows' searches — including two DIFFERENT searches fired at
// the same moment — return byte-identical results to a window searching on its own (only the process-identity field
// `serverStartedAt` may differ); (2) the index is loaded ONCE, in the shared process, and in neither window; (3) every
// query-log row still names the WINDOW that asked (its procId), not the shared process; (4) a window that cannot use
// the shared process answers by itself, identically, and an ACTION error is returned as that error, not re-run;
// (5) a write in one window is seen by the next shared search from another; (6) the shared process exits when idle and
// removes its info file — so its memory goes back.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { stopChild, cleanupSandbox } from './sandbox-cleanup.mjs';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const NL = String.fromCharCode(10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MEMORIES = {
  'wheel-truing': ['how to true a bicycle wheel', 'Seat the spokes first, then work opposite pairs a quarter turn at a time until the rim runs straight.'],
  'brake-bleed': ['how to bleed hydraulic brakes', 'Bleed from the caliper upward and keep the reservoir topped up, or air re-enters the line and the lever goes soft.'],
  'sourdough-starter': ['keeping a sourdough starter alive', 'Feed it equal weights of flour and water once a day at room temperature.'],
  'tax-deadline': ['when quarterly estimated taxes are due', 'Estimated payments fall in mid April, mid June, mid September and mid January.'],
  'guitar-setup': ['adjusting guitar action and intonation', 'Set the truss rod for a little neck relief first, then saddle height, then intonation at the twelfth fret.']
};
const QUERIES = ['my rim wobbles side to side when it spins', 'the brake lever feels spongy',
  'how often do I feed the flour and water culture', 'adjusting action and intonation on a guitar'];

function startServer(env) {
  const srv = spawn(process.execPath, [join(ROOT, 'index.js')], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let buf = '', err = ''; const pending = new Map(); let id = 0;
  srv.stdout.on('data', (d) => { buf += d; let i;
    while ((i = buf.indexOf(NL)) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try { const m = JSON.parse(line); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } catch { /* not a frame */ } } });
  srv.stderr.on('data', (d) => { err += d; });
  const call = (method, params) => new Promise((res, rej) => {
    const n = ++id; pending.set(n, res);
    srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + NL);
    setTimeout(() => { if (pending.has(n)) { pending.delete(n); rej(new Error('timeout ' + method)); } }, 180000);
  });
  const init = async () => {
    await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mem125', version: '1' } });
    srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + NL);
  };
  const tool = async (name, args) => {
    const r = await call('tools/call', { name, arguments: args });
    const text = r.result?.content?.[0]?.text || '';
    let j = null; try { j = JSON.parse(text); } catch (_) {}
    return { j, isError: !!r.result?.isError, text };
  };
  return { srv, init, tool, stderr: () => err };
}

// Fields that name the PROCESS that answered, or time it (not the answer): removed before comparing.
// Measured: `indexCheckMs` is 0 on one run and 1 on the next, in the same window.
function norm(j) {
  return JSON.stringify(j, (k, v) => (k === 'serverStartedAt' || /Ms$/.test(k) || k === 'ms' ? undefined : v));
}

export async function sharedSearchTests({ check, group }) {
  group('MEM-125 — one shared search process: same answers, one index copy, window identity kept, exits when idle');
  const dir = mkdtempSync(join(tmpdir(), 'mem125-'));
  const mem = join(dir, 'memory'); mkdirSync(mem, { recursive: true });
  for (const [name, [desc, body]] of Object.entries(MEMORIES)) {
    writeFileSync(join(mem, name + '.md'), '---' + NL + 'name: ' + name + NL + 'description: ' + JSON.stringify(desc) + NL +
      'metadata:' + NL + '  type: project' + NL + '---' + NL + body + NL);
  }
  const ss = join(dir, 'ss');
  const base = { ...process.env, MEMORY_DIR: mem, MEMORY_INDEX: join(dir, 'idx.json'), MEMORY_OWN_STORE: join(dir, 'store'),
    MEMORY_STAGING_INDEX: '0', MEMORY_HANDOFF_INDEX: '0', MEMORY_PROJECTS_INDEX: '0', MEMORY_AUTHOR_CORPUS: '0',
    MEMORY_ROOT: join(dir, 'root'), MEMORY_QUERY_LOG: join(dir, 'qlog.jsonl'), MEMORY_SHARED_SEARCH_DIR: ss,
    MEMORY_SHARED_SEARCH_IDLE_MIN: '0.1' };
  mkdirSync(join(dir, 'root'), { recursive: true });
  const servers = [];
  let daemonPid = null;
  try {
    const b = spawnSync(process.execPath, [join(ROOT, 'scripts', 'build-index.js')], { env: base, encoding: 'utf8', windowsHide: true });
    check('(setup) the sandbox index builds', b.status === 0, String(b.stderr || '').slice(-200));

    // ---- the baseline: a window searching on its own, exactly as before MEM-125 ----
    const solo = startServer({ ...base, MEMORY_SHARED_SEARCH: '0' }); servers.push(solo);
    await solo.init();
    const want = [];
    for (const q of QUERIES) want.push(norm((await solo.tool('memory', { action: 'search', query: q, limit: 3 })).j));
    const wantErr = await solo.tool('memory', { action: 'get', name: 'no-such-memory-anywhere' });
    await stopChild(solo.srv);

    // ---- two windows sharing one search process ----
    const A = startServer({ ...base, MEMORY_SHARED_SEARCH: '1' }); servers.push(A);
    const B = startServer({ ...base, MEMORY_SHARED_SEARCH: '1' }); servers.push(B);
    await Promise.all([A.init(), B.init()]);
    // two DIFFERENT searches fired at the same moment, one from each window
    const [a0, b1] = await Promise.all([A.tool('memory', { action: 'search', query: QUERIES[0], limit: 3 }),
      B.tool('memory', { action: 'search', query: QUERIES[1], limit: 3 })]);
    const a2 = await A.tool('memory', { action: 'search', query: QUERIES[2], limit: 3 });
    const b3 = await B.tool('memory', { action: 'search', query: QUERIES[3], limit: 3 });
    const got = [a0, b1, a2, b3].map((r) => norm(r.j));
    check('every shared answer is IDENTICAL to the window searching on its own (two different searches at the same moment included)',
      got.every((g, i) => g === want[i]) && want.every((w) => w && w.length > 50), got.map((g, i) => g === want[i]).join(','));

    const infos = existsSync(ss) ? readdirSync(ss).filter((f) => /^daemon-.*\.json$/.test(f)) : [];
    let info = null; try { info = JSON.parse(readFileSync(join(ss, infos[0]), 'utf8')); daemonPid = info.pid; } catch (_) {}
    const dlog = existsSync(join(ss, 'daemon.log')) ? readFileSync(join(ss, 'daemon.log'), 'utf8') : '';
    check('ONE shared process served both windows (one info file, one start in its log)',
      infos.length === 1 && !!info && (dlog.match(/serving key/g) || []).length === 1, JSON.stringify({ infos, starts: (dlog.match(/serving key/g) || []).length }));
    check('the index was loaded in the shared process ONLY — neither window loaded a copy',
      /index loaded \[/.test(dlog) && !/index loaded \[/.test(A.stderr()) && !/index loaded \[/.test(B.stderr()), dlog.slice(-300));

    const rows = existsSync(join(dir, 'qlog.jsonl')) ? readFileSync(join(dir, 'qlog.jsonl'), 'utf8').trim().split(NL).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
    const searchRows = rows.filter((r) => r.mode && r.procId && QUERIES.includes(r.q));
    const procs = new Set(searchRows.map((r) => String(r.procId).split('@')[0]));
    check('every query-log row names the WINDOW that asked (its procId), never the shared process',
      procs.has(String(A.srv.pid)) && procs.has(String(B.srv.pid)) && !procs.has(String(daemonPid)) && searchRows.every((r) => r.src === 'live'),
      JSON.stringify({ procs: [...procs], A: A.srv.pid, B: B.srv.pid, daemon: daemonPid, srcs: [...new Set(searchRows.map((r) => r.src))] }));

    const gotErr = await A.tool('memory', { action: 'get', name: 'no-such-memory-anywhere' });
    check('an ACTION error comes back as that same error (not re-run in the window)',
      gotErr.isError === wantErr.isError && gotErr.text === wantErr.text && !/running it in this window/.test(A.stderr()), gotErr.text.slice(0, 200));

    // ---- a window that cannot use the shared process answers by itself, identically ----
    writeFileSync(join(dir, 'not-a-dir'), 'x');
    const C = startServer({ ...base, MEMORY_SHARED_SEARCH: '1', MEMORY_SHARED_SEARCH_DIR: join(dir, 'not-a-dir', 'ss'), MEMORY_INDEX: join(dir, 'idx.json') }); servers.push(C);
    await C.init();
    const c0 = await C.tool('memory', { action: 'search', query: QUERIES[0], limit: 3 });
    check('[fallback] a window that cannot start the shared process answers by itself — the same answer, and it says so in its log',
      norm(c0.j) === want[0] && /running it in this window/.test(C.stderr()),
      (() => { const a = norm(c0.j), b = want[0] || ''; let i = 0; while (i < a.length && a[i] === b[i]) i++; return 'differs at ' + i + ': got ' + a.slice(Math.max(0, i - 80), i + 120) + ' | want ' + b.slice(Math.max(0, i - 80), i + 120); })());

    // ---- a write in window A is seen by the next shared search from window B ----
    const extra = join(dir, 'incoming'); mkdirSync(extra, { recursive: true });
    writeFileSync(join(extra, 'kayak-roll.md'), '---' + NL + 'name: kayak-roll' + NL + 'description: "how to do an eskimo roll in a kayak"' + NL +
      'metadata:' + NL + '  type: project' + NL + '---' + NL + 'Tuck forward, sweep the paddle out to the side and snap the hips to bring the boat upright.' + NL);
    const imp = await A.tool('memory_write', { action: 'import', path: join(extra, 'kayak-roll.md') });
    const idx = await A.tool('memory_write', { action: 'index', wait: true });
    const after = await B.tool('memory', { action: 'search', query: 'rolling a capsized kayak back upright', limit: 3 });
    const names = [...(after.j?.results || []), ...(Array.isArray(after.j?.bestWeak) ? after.j.bestWeak : after.j?.bestWeak ? [after.j.bestWeak] : [])].map((r) => r.name);
    check('a memory written in one window is found by the next shared search from another window',
      !imp.isError && !idx.isError && names.some((n) => /kayak-roll$/.test(n)), JSON.stringify({ imp: imp.text.slice(0, 120), names }));

    // ---- the shared process exits when idle, and takes its info file with it ----
    // On Windows stopChild's tree kill (taskkill /T) also takes the shared process down - it is in the window's process
    // tree even though it is spawned detached - so it never reaches its idle exit and its info file stays (CI 2.3.0:
    // left [], files [daemon-*.json]). Here we test the IDLE exit, so on Windows only the window processes are stopped
    // (as when a client closes them), and the shared process must leave by itself. The finally block still kills trees.
    const stopWindowOnly = (c) => new Promise((res) => { if (!c || c.exitCode !== null || c.signalCode !== null) return res(); const t = setTimeout(res, 5000); c.once('exit', () => { clearTimeout(t); res(); }); try { c.kill(); } catch (_) { clearTimeout(t); res(); } });
    for (const s of servers) await (process.platform === 'win32' ? stopWindowOnly(s.srv) : stopChild(s.srv));
    // Every shared process this test started (an idle one may have exited mid-test and a later search started another).
    const pids = () => (readdirSync(ss).filter((f) => /^daemon-.*\.json$/.test(f)).map((f) => { try { return JSON.parse(readFileSync(join(ss, f), 'utf8')).pid; } catch { return null; } }).filter(Boolean));
    const live = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
    let left = [];
    for (let i = 0; i < 80; i++) { left = [daemonPid, ...pids()].filter((p) => p && live(p)); if (!left.length && !pids().length) break; await sleep(500); }
    check('the shared process EXITS after its idle time and removes its info file (its memory goes back)',
      !left.length && !pids().length, JSON.stringify({ left, files: readdirSync(ss) }));
  } finally {
    for (const s of servers) { try { await stopChild(s.srv); } catch (_) {} }
    if (daemonPid) { try { process.kill(daemonPid, 'SIGTERM'); } catch (_) {} }
    try { for (const f of readdirSync(ss).filter((x) => /^daemon-.*\.json$/.test(x))) { try { process.kill(JSON.parse(readFileSync(join(ss, f), 'utf8')).pid, 'SIGTERM'); } catch (_) {} } } catch (_) {}
    cleanupSandbox(dir, { label: 'mem125' });
  }
}
