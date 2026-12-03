// MEM-126 — A SEARCH NEVER WAITS ON MEMORY PRESSURE FOR AN INLINE REBUILD.
//
// THE BUG (the author's Mac, 2026-11-28 and 11-30; found again 2026-12-03): a search over a stale curated index rebuilds
// it inline before answering, and the rebuild's passage embedding pauses while macOS memory pressure is not normal —
// up to 10 minutes (lib/embed.js waitForMemory). Three real searches were held 4.2, 10.1 and 11.5 minutes. With one
// shared search process for every window (MEM-125) every window's search queues behind such a hold.
//
// THE FIX (lib/freshness.js yieldUnderPressure): while the rebuild runs, pressure is watched; when it is not normal the
// search is answered from the index as it is, stamped stale with the reason, and the rebuild goes on in the background.
// This proves, in child processes on a sandbox corpus with the pressure probe forced:
//   1. under pressure the search answers in seconds, stamped stale, naming memory pressure;
//   2. the rebuild was NOT abandoned: once pressure is normal a later search is current and finds the edited text;
//   3. CONTROL — with the fix switched off (MEMORY_INLINE_REINDEX_PRESSURE_YIELD=0) the same search WAITS (so check 1
//      can fail, and measures the fix rather than a corpus that never rebuilds).
import { spawnSync } from 'node:child_process';
import { stopChild, cleanupSandbox } from './sandbox-cleanup.mjs';   // repo rule: tests that spawn import the cleanup helper (spawnSync + timeout ends its child itself)
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
void stopChild;

const CHILD = (root) => `
const S = await import(${JSON.stringify(pathToFileURL(join(root, 'lib', 'search.js')).href)});
const E = await import(${JSON.stringify(pathToFileURL(join(root, 'lib', 'embed.js')).href)});
const fs = await import('node:fs');
const out = {};
if (!(await E.embeddingsAvailable())) { console.log(JSON.stringify({ skip: 'no embedding model' })); process.exit(0); }
const q = (text) => S.search(text, { scope: 'curated', limit: 3 });
E._setPressureProbeForTest(async () => 1);                         // the sandbox's first build must not wait on the REAL pressure
await q('kayak roll practice');                                    // builds the index (small corpus: inline first build)
await new Promise((r) => setTimeout(r, 1100));                     // mtime granularity
fs.writeFileSync(process.env.MEMORY_DIR + '/kayak-roll.md', '---\\nname: kayak-roll\\ndescription: kayak roll\\n---\\nThe hip flick comes before the head. Practise the zebrafinch drill in the pool.\\n');
S.invalidate();
let calls = 0;
E._setPressureProbeForTest(async () => { calls++; return process.env.T_MODE === 'control' ? (calls <= 1 ? 2 : 1) : 2; });
const t0 = Date.now();
const r1 = await q('zebrafinch drill');
out.firstMs = Date.now() - t0;
out.firstStale = !!r1.indexStale;
out.firstWarning = String(r1.staleWarning || '').slice(0, 400);
out.firstReindexed = !!r1.indexReindexedInline;
E._setPressureProbeForTest(async () => 1);
const t1 = Date.now(); let r2 = null;
while (Date.now() - t1 < 90000) {
  r2 = await q('zebrafinch drill');
  if (!r2.indexStale) break;
  await new Promise((r) => setTimeout(r, 1000));
}
out.laterStale = !!(r2 && r2.indexStale);
out.laterTop = (r2 && r2.results || []).slice(0, 3).map((x) => x.name);
E._setPressureProbeForTest(null);
console.log(JSON.stringify(out));
process.exit(0);
`;

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'ar-mem126-'));
  const mem = join(dir, 'memories'); mkdirSync(mem);
  const notes = { 'kayak-roll': 'Kayak roll: hip flick, then the head comes up last.',
    'sourdough': 'Sourdough starter: feed it twice a day at room temperature.',
    'bike-chain': 'Bike chain: clean and lube it every 300 km.',
    'tomato-plants': 'Tomato plants: water at the base in the morning.' };
  for (const [n, body] of Object.entries(notes)) writeFileSync(join(mem, n + '.md'), `---\nname: ${n}\ndescription: ${n}\n---\n${body}\n`);
  return { dir, mem };
}

function runChild(mode) {
  const { dir, mem } = sandbox();
  try {
    const env = { ...process.env, MEMORY_DIR: mem, MEMORY_ROOT: join(dir, 'state'), MEMORY_SCHEDULER: '0', MEMORY_SHARED_SEARCH: '0',
      MEMORY_QUERY_LOG: join(dir, 'qlog.jsonl'), MEMORY_HANDOFF_DIRS: '', MEMORY_GIT_REPOS: '', T_MODE: mode,
      MEMORY_INLINE_REINDEX_PRESSURE_POLL_MS: '200', ...(mode === 'control' ? { MEMORY_INLINE_REINDEX_PRESSURE_YIELD: '0' } : {}) };
    mkdirSync(join(dir, 'state'), { recursive: true });
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD(ROOT)], { env, encoding: 'utf8', timeout: 240_000, cwd: ROOT });
    const line = String(r.stdout || '').trim().split('\n').filter((l) => l.startsWith('{')).pop();
    try { return JSON.parse(line); } catch (_) { return { error: `exit ${r.status} ${r.signal || ''}: ${String(r.stderr || '').split('\n').filter(Boolean).slice(-4).join(' | ').slice(0, 600)}` }; }
  } finally { cleanupSandbox(dir, { label: 'mem126' }); }
}

export async function pressureYieldTests({ check, group }) {
  group('MEM-126 — a search never waits on memory pressure for an inline rebuild');
  const fix = runChild('fix');
  if (fix.skip) { check(`skipped: ${fix.skip}`, true); return; }
  check('child ran', !fix.error, fix.error || '');
  if (fix.error) return;
  check('under memory pressure the search answers within 5 s (not held by the paused rebuild)', fix.firstMs < 5000, `${fix.firstMs} ms`);
  check('…stamped STALE, and the stamp names memory pressure as the reason', fix.firstStale && /memory pressure is WARNING/.test(fix.firstWarning), fix.firstWarning.slice(0, 200));
  check('the rebuild was not abandoned: once pressure is normal a later search is current', !fix.laterStale);
  check('…and finds the edited text (kayak-roll ranks for "zebrafinch drill")', fix.laterTop[0] === 'kayak-roll', JSON.stringify(fix.laterTop));
  const ctl = runChild('control');
  check('CONTROL child ran', !ctl.error, ctl.error || '');
  if (ctl.error) return;
  check('CONTROL: with the fix off (MEMORY_INLINE_REINDEX_PRESSURE_YIELD=0) the same search WAITS for the paused rebuild (≥ 4 s)', ctl.firstMs >= 4000 && !ctl.firstStale, `${ctl.firstMs} ms, stale=${ctl.firstStale}`);
}
