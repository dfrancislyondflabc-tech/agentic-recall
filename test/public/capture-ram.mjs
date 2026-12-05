// test/public/capture-ram.mjs — MEM-128: a capture costs what changed, one capture job runs at a time,
// nothing queued is lost, and a nightly full check counts what the quick passes missed.
//
// THE MEASUREMENT BEHIND IT (2026-12-05, Daniel's 16 GB Mac): two ~800 MB capture processes at once (the
// walker's build beside a Stop-hook build), and every capture of 1-2 new exchanges wrote a NEW 222 MB
// vector sidecar (~0.6 GB of SSD writes in 8 minutes with one session active).
//
// Four groups, each with a CONTROL that shows the check can fail:
//   A4  an incremental build equals a full rebuild (same documents, same chunk texts, same vectors to
//       float tolerance, same top-5 for every query) — and it APPENDS to the old sidecar (the old bytes
//       are the new file's prefix) without loading the vector cache. Control: MEMORY_INCREMENTAL_INDEX=0
//       renumbers the sidecar and rewrites the cache, so the same two checks fail.
//   A3  a capture that finds the lock busy QUEUES instead of exiting, the holder RUNS the queued pass
//       (index included), a busy walk queues a walk that the next holder runs, and three captures started
//       at once all land. On the pre-MEM-128 code the queue file never exists and the race loses captures.
//   A5  a store file changed with its size and mtime restored is invisible to the quick pass (control:
//       the walk says the index agrees and the new word is not searchable); the full check finds it,
//       counts it (missed.changed = 1), re-indexes it, and the summary line says MISSED 1.
//   A6  the recall canary still writes its tick after every walk.
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync, utimesSync,
         copyFileSync, rmSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stopChild, cleanupSandbox } from './sandbox-cleanup.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TREE = dirname(dirname(HERE));
const FIXTURES = join(TREE, 'test', 'fixtures', 'gold-corpus');
const href = (p) => JSON.stringify(pathToFileURL(join(TREE, p)).href);

function child(env, body) {
  const src = `const IDX = await import(${href('lib/index-store.js')});
    const out = (v) => process.stdout.write('@@' + JSON.stringify(v) + '@@');
    ${body}`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', src],
    { encoding: 'utf8', env, cwd: TREE, timeout: 300000, maxBuffer: 64 << 20, windowsHide: true });
  const m = /@@([\s\S]*)@@/.exec(r.stdout || '');
  try { return m ? JSON.parse(m[1]) : { error: String(r.stderr || '').slice(-600) }; } catch (_) { return { error: 'unparsable' }; }
}

const rows = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter((l) => l.trim())
  .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : []);
const mdFiles = (d) => (existsSync(d) ? readdirSync(d).filter((f) => f.endsWith('.md')) : []);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------------------
// A4 — incremental index == full rebuild; append, no cache load
// ---------------------------------------------------------------------------------------------------------
export async function incrementalIndexTests({ check, group }) {
  group('MEM-128 A4 — an incremental capture build equals a full rebuild, appends to the sidecar, never loads the cache');
  const dir = mkdtempSync(join(tmpdir(), 'mem128-a4-'));
  try {
    const corpus = join(dir, 'corpus');
    mkdirSync(corpus, { recursive: true });
    for (const f of readdirSync(FIXTURES)) if (f.endsWith('.md')) copyFileSync(join(FIXTURES, f), join(corpus, f));
    // A long note, so a changed document has unchanged chunks to keep.
    const para = (i) => `Paragraph ${i}: the workshop logs every wheel build with the rim model, the spoke count, the measured ` +
      `tension on each side and the dish offset, so a returning wheel can be compared with the day it left. `.repeat(6);
    writeFileSync(join(corpus, 'wheel-build-log.md'), `---\nname: wheel-build-log\ndescription: how wheel builds are logged\n---\n\n` +
      Array.from({ length: 8 }, (_, i) => para(i)).join('\n\n') + '\n');
    const env = (extra = {}) => ({ ...process.env, HOME: dir, USERPROFILE: dir, MEMORY_DIR: corpus,
      MEMORY_INDEX: join(dir, 'idx.json'), MEMORY_STAGING_INDEX: '0', MEMORY_HANDOFF_INDEX: '0', MEMORY_PROJECTS_INDEX: '0',
      MEMORY_LIBRARY: '0', MEMORY_OWN_STORE: '0', MEMORY_VEC_SIDECAR: '1', MEMORY_VECTOR_CACHE: join(dir, 'vc.json'),
      MEMORY_VANISH_LOG: join(dir, 'vanish.jsonl'), MEMORY_QUERY_LOG: '0', MEMORY_INLINE_REINDEX: '0',
      MEMORY_MODEL_CACHE: join(TREE, '.model-cache'), MEMORY_LOG_LEVEL: 'warn', MEMORY_AUTHOR_CORPUS: '0', ...extra });
    const roots = JSON.stringify([{ dir: corpus, corpus: 'curated', primary: true }]);
    const build = (out, force, extra = {}) => child(env(extra), `
      const r = await IDX.buildIndex({ force: ${force}, dir: ${roots}, out: ${JSON.stringify(out)} });
      const raw = JSON.parse((await import('node:fs')).readFileSync(${JSON.stringify(out)}, 'utf8'));
      out({ ...r, excluded: undefined, sidecar: raw.vectors });`);
    const sidecarBytes = (out, meta) => readFileSync(join(dirname(out), meta.file));

    // 1. a full build: the starting state
    const A = join(dir, 'idx.json');
    const r0 = build(A, true);
    check('A4 setup: a full build over the fixture corpus writes a format-3 sidecar', r0.sidecar && r0.sidecar.count > 0, JSON.stringify(r0).slice(0, 300));
    const cacheBin = join(dir, 'vc.bin');
    const cacheBefore = existsSync(cacheBin) ? statSync(cacheBin).mtimeMs : null;
    const oldBytes = sidecarBytes(A, r0.sidecar);

    // 2. what a capture does to a corpus: one new note sorted FIRST (so a renumbering writer moves every
    //    slot), one long note grown by a paragraph, one note deleted
    const NEW_TOKEN = 'quillspoke4471';
    const mutate = () => {
      writeFileSync(join(corpus, 'aaa-new-capture.md'), `---\nname: aaa-new-capture\ndescription: a fresh capture\n---\n\n` +
        `The ${NEW_TOKEN} truing stand is calibrated every Monday before the first wheel goes on it.\n`);
      writeFileSync(join(corpus, 'wheel-build-log.md'), readFileSync(join(corpus, 'wheel-build-log.md'), 'utf8') +
        '\n' + para(99).replace('Paragraph 99', 'Paragraph ninety-nine, added later') + '\n');
      unlinkSync(join(corpus, 'chain-wear-limits.md'));
    };
    mutate();
    const r1 = build(A, false);
    check('A4: the incremental build APPENDED to the old sidecar (no full rewrite)', /^append/.test(String(r1.sidecarMode)), String(r1.sidecarMode));
    const newBytes = sidecarBytes(A, r1.sidecar);
    check('A4: the old sidecar is a byte-for-byte prefix of the new one (only the new vectors were written)',
      newBytes.length > oldBytes.length && newBytes.subarray(0, oldBytes.length).equals(oldBytes),
      `old ${oldBytes.length} new ${newBytes.length}`);
    check('A4: the vector cache was neither loaded nor rewritten', r1.vectorCacheLoaded === false &&
      (existsSync(cacheBin) ? statSync(cacheBin).mtimeMs : null) === cacheBefore, JSON.stringify({ loaded: r1.vectorCacheLoaded }));
    check('A4: the grown note kept its unchanged chunks\' vectors and only new text was embedded',
      r1.chunksReusedFromPrev >= 3 && r1.textsEmbedded > 0 && r1.textsEmbedded <= 6, JSON.stringify({ reused: r1.chunksReusedFromPrev, embedded: r1.textsEmbedded }));

    // 3. the same corpus, built from scratch
    const F = join(dir, 'full.json');
    const rf = build(F, true);
    const compare = (a, b) => child(env(), `
      const a = IDX.loadIndex(${JSON.stringify(a)}), b = IDX.loadIndex(${JSON.stringify(b)});
      const strip = (d) => { const { chunks, summaryVec, ...rest } = d; return JSON.stringify({ ...rest, texts: chunks.map((c) => c.text) }); };
      const cos = (x, y) => { let s = 0, nx = 0, ny = 0; for (let i = 0; i < x.length; i++) { s += x[i] * y[i]; nx += x[i] * x[i]; ny += y[i] * y[i]; } return s / Math.sqrt(nx * ny); };
      let fieldDiffs = [], minCos = 1, vecs = 0;
      if (a.docs.length !== b.docs.length) fieldDiffs.push('count ' + a.docs.length + ' vs ' + b.docs.length);
      const bm = new Map(b.docs.map((d) => [d.name, d]));
      for (const d of a.docs) {
        const e = bm.get(d.name); if (!e) { fieldDiffs.push('missing ' + d.name); continue; }
        if (strip(d) !== strip(e)) fieldDiffs.push('fields ' + d.name);
        const pairs = [[d.summaryVec, e.summaryVec], ...d.chunks.map((c, i) => [c.vec, e.chunks[i]?.vec])];
        for (const [x, y] of pairs) { if (!x || !y) { fieldDiffs.push('novec ' + d.name); continue; } vecs++; minCos = Math.min(minCos, cos(x, y)); }
      }
      out({ fieldDiffs, minCos, vecs, denseA: a.dense, denseB: b.dense, headerA: a.headerProblems, corpusHashEq: a.header.corpusHash === b.header.corpusHash });`);
    const cmp = compare(A, F);
    check('A4: incremental == full rebuild — same documents, same fields, same chunk texts, same corpus hash',
      Array.isArray(cmp.fieldDiffs) && cmp.fieldDiffs.length === 0 && cmp.corpusHashEq === true && cmp.denseA === true,
      JSON.stringify(cmp).slice(0, 400));
    check('A4: ...and the same vectors (every one, cosine ≥ 0.9999 to the rebuilt one)', cmp.minCos >= 0.9999 && cmp.vecs > 20, JSON.stringify({ minCos: cmp.minCos, vecs: cmp.vecs }));
    const QUERIES = ['how do I bleed the brakes', 'pawls light oil never thick grease', `${NEW_TOKEN} truing stand calibration`,
      'how are wheel builds logged with spoke tension', 'cash handling at the till', 'headset creak'];
    const top = (idx) => child(env({ MEMORY_INDEX: idx }), `const S = await import(${href('lib/search.js')});
      const r = []; for (const q of ${JSON.stringify(QUERIES)}) { const x = await S.search(q, { limit: 5, scope: 'curated' }); r.push((x.results || []).map((h) => h.name)); }
      out(r);`);
    const ta = top(A), tf = top(F);
    check('A4: ...and the same top-5 for every one of six queries (incremental vs full rebuild)',
      Array.isArray(ta) && JSON.stringify(ta) === JSON.stringify(tf) && ta[2][0] === 'aaa-new-capture', JSON.stringify({ ta, tf }).slice(0, 500));

    // 4. compaction: dead slots over the ratio -> a streamed, compacted rewrite that still equals a rebuild
    writeFileSync(join(corpus, 'wheel-build-log.md'), readFileSync(join(corpus, 'wheel-build-log.md'), 'utf8').replace('Paragraph 0:', 'Paragraph zero:'));
    const r2 = build(A, false, { MEMORY_SIDECAR_COMPACT_RATIO: '0' });
    const rf2 = build(F, true);
    const cmp2 = compare(A, F);
    check('A4: past the dead-slot ratio the sidecar is rewritten compacted, and still equals a full rebuild',
      r2.sidecarMode === 'rewrite' && r2.sidecar.count === rf2.sidecar.count && cmp2.fieldDiffs?.length === 0 && cmp2.minCos >= 0.9999,
      JSON.stringify({ mode: r2.sidecarMode, n: r2.sidecar?.count, full: rf2.sidecar?.count, cmp2 }).slice(0, 400));

    // 5. a damaged old sidecar is never trusted: the build reads it as unusable and rebuilds whole
    const meta = JSON.parse(readFileSync(A, 'utf8')).vectors;
    const sc = join(dir, meta.file);
    writeFileSync(sc, readFileSync(sc).subarray(0, meta.bytes - 4));
    const r3 = build(A, false);
    const cmp3 = compare(A, F);
    check('A4: a short old sidecar is refused (no slot is reused from it) and the rebuilt index is whole',
      r3.sidecarMode === 'rewrite' && cmp3.fieldDiffs?.length === 0 && cmp3.minCos >= 0.9999, JSON.stringify({ mode: r3.sidecarMode, cmp3 }).slice(0, 300));

    // 6. CONTROL — the old build path (feature off) on the same kind of change
    const B = join(dir, 'ctl.json');
    build(B, true);
    const ctlOld = sidecarBytes(B, JSON.parse(readFileSync(B, 'utf8')).vectors);
    const ctlCache = existsSync(cacheBin) ? statSync(cacheBin).mtimeMs : null;
    writeFileSync(join(corpus, 'aaa-control.md'), `---\nname: aaa-control\ndescription: control\n---\n\nA control note about rim tape widths that nobody has embedded yet.\n`);
    await sleep(20);
    const rc = build(B, false, { MEMORY_INCREMENTAL_INDEX: '0' });
    const ctlNew = sidecarBytes(B, rc.sidecar);
    check('A4 [control]: with MEMORY_INCREMENTAL_INDEX=0 the sidecar is rewritten and renumbered (the prefix check above would fail)',
      rc.sidecarMode === 'rewrite' && !ctlNew.subarray(0, ctlOld.length).equals(ctlOld), String(rc.sidecarMode));
    check('A4 [control]: ...and the vector cache is loaded and rewritten (the cache check above would fail)',
      rc.vectorCacheLoaded === true && (existsSync(cacheBin) ? statSync(cacheBin).mtimeMs : null) !== ctlCache, JSON.stringify({ loaded: rc.vectorCacheLoaded }));

    // The JSON is streamed to disk one document at a time (no 66 MB string). It must be the SAME BYTES as the
    // one-string form: on the real index just built, and on a payload with live vectors + slot numbers + the
    // characters JSON escapes, through a sidecar-style replacer (which must also see the vectors in the same order).
    const sj = child(env(), `
      const fs = await import('node:fs');
      const real = JSON.parse(fs.readFileSync(${JSON.stringify(A)}, 'utf8'));
      IDX.writeJsonStreamed(${JSON.stringify(join(dir, 'stream-real.json'))}, real);
      const sinkA = [], sinkB = [];
      const rep = (sink) => (k, v) => { if (v instanceof Float32Array) { sink.push(Array.from(v)); return sink.length - 1; }
        if ((k === 'vec' || k === 'summaryVec') && typeof v === 'number') return v + 1000; return v; };
      const mk = () => ({ header: { a: 1, s: 'caf\\u00e9 \\u2028 "q" \\\\ end \\n' }, denseEnabled: true, excluded: ['x'], vectors: { file: 'f', count: 3 },
        docs: [{ name: 'a', summaryVec: new Float32Array([1, 2]), chunks: [{ vec: 5, text: '\\u00fc\\n\\t' }, { vec: new Float32Array([3]) }] },
               { name: 'b', gone: undefined, chunks: [] }] });
      const one = JSON.stringify(mk(), rep(sinkA));
      IDX.writeJsonStreamed(${JSON.stringify(join(dir, 'stream-syn.json'))}, mk(), rep(sinkB));
      out({ real: fs.readFileSync(${JSON.stringify(join(dir, 'stream-real.json'))}, 'utf8') === JSON.stringify(real),
            syn: fs.readFileSync(${JSON.stringify(join(dir, 'stream-syn.json'))}, 'utf8') === one,
            sinks: JSON.stringify(sinkA) === JSON.stringify(sinkB) && sinkA.length === 2 });`);
    check('A4: the streamed index JSON is byte-identical to the one-string form (real index; vectors, slots, escapes; same vector order)',
      sj && sj.real === true && sj.syn === true && sj.sinks === true, JSON.stringify(sj));
  } finally {
    cleanupSandbox(dir);
  }
}

// ---------------------------------------------------------------------------------------------------------
// shared fixture for A3/A5/A6: a sandbox with a store, a staging index and transcripts
// ---------------------------------------------------------------------------------------------------------
const long = (s) => `${s}. ` + 'The workshop keeps a written record of it so the next mechanic does not have to ask again. '.repeat(4);
const u = (text, ts) => JSON.stringify({ type: 'user', timestamp: ts, message: { role: 'user', content: text } });
const a = (text, ts) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });

function makeSandbox(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const store = join(dir, 'store'), walkDir = join(dir, 'walk-projects'), hookDir = join(dir, 'hook-projects');
  for (const d of [store, walkDir, hookDir, join(dir, 'mem')]) mkdirSync(d, { recursive: true });
  const runLog = join(dir, 'runs.jsonl');
  const env = (extra = {}) => ({
    ...process.env, HOME: dir, USERPROFILE: dir,
    MEMORY_DIR: join(dir, 'mem'), MEMORY_OWN_STORE: store, MEMORY_INDEX: join(dir, 'curated.json'),
    MEMORY_STAGING_INDEX: join(dir, 'staging.json'), MEMORY_HANDOFF_INDEX: '0', MEMORY_PROJECTS_INDEX: '0', MEMORY_LIBRARY: '0',
    MEMORY_INGEST_LOG: runLog, MEMORY_VANISH_LOG: join(dir, 'vanish.jsonl'), MEMORY_QUERY_LOG: '0', MEMORY_GIT_REPOS: '',
    MEMORY_MODEL_CACHE: join(TREE, '.model-cache'), MEMORY_VECTOR_CACHE: join(dir, 'vc.json'), MEMORY_VEC_SIDECAR: '1',
    MEMORY_PENDING_INDEX: join(dir, 'pending.json'), MEMORY_RECONCILE_STAMP: join(dir, 'reconcile.json'),
    MEMORY_RECALL_CANARY_LOG: join(dir, 'canary.jsonl'), MEMORY_RECALL_CANARY_STATE: join(dir, 'canary-state.json'),
    MEMORY_TIMED_CAPTURE_LOCK: join(dir, 'walk.lock'), MEMORY_TIMED_CAPTURE_STAMP: join(dir, 'walk-last.json'),
    MEMORY_STORE_AUDIT_STAMP: join(dir, 'audit-last.json'), MEMORY_STORE_AUDIT_LOCK: join(dir, 'audit.lock'),
    MEMORY_STORE_AUDIT: '0', MEMORY_STORE_SNAPSHOT_DIR: join(dir, 'snapshots'),
    MEMORY_CAPTURE_RERUN: join(dir, 'rerun.jsonl'), MEMORY_FULL_CHECK_LOG: join(dir, 'full-check.jsonl'),
    MEMORY_FULL_CHECK: '0', MEMORY_AUTO_INGEST: 'always', MEMORY_INGEST_DEBOUNCE_SEC: '0', MEMORY_INFLIGHT_QUIET_MIN: '0',
    MEMORY_ACCOUNT: 'public-test-account', MEMORY_LOG_LEVEL: 'warn', MEMORY_PRUNE_ORPHANS: '0',
    MEMORY_TRANSCRIPT_DIR: walkDir, ...extra });
  let n = 0;
  const transcript = (where, token) => {
    const sid = `${(0xc0de0000 + (++n)).toString(16)}-1111-2222-3333-444455556666`;
    const p = join(where, `${sid}.jsonl`);
    const t = new Date(Date.now() - 3600_000).toISOString();
    writeFileSync(p, [u(`what is the rule for ${token}`, t), a(long(`The rule for ${token} is to torque it to five newton metres`), t)].join('\n') + '\n');
    return p;
  };
  const ingest = (tx, extra = {}) => spawnSync(process.execPath, [join(TREE, 'scripts', 'auto-ingest.js'), tx],
    { encoding: 'utf8', cwd: TREE, env: env(extra), timeout: 300000, windowsHide: true });
  const ingestAsync = (tx, extra = {}) => spawn(process.execPath, [join(TREE, 'scripts', 'auto-ingest.js'), tx],
    { cwd: TREE, env: env(extra), stdio: 'ignore', windowsHide: true });
  const walk = (extra = {}) => spawnSync(process.execPath, [join(TREE, 'scripts', 'timed-capture.mjs')],
    { encoding: 'utf8', cwd: TREE, env: env({ MEMORY_TIMER_SOURCE: 'test', ...extra }), timeout: 600000, windowsHide: true });
  const indexHas = (token) => {
    const r = child(env(), `const ix = IDX.loadIndex(process.env.MEMORY_STAGING_INDEX);
      out({ has: ix.docs.some((d) => (d.chunks || []).some((c) => String(c.text).includes(${JSON.stringify(token)}))), docs: ix.docs.length, dense: ix.dense });`);
    return r;
  };
  const storeHas = (token) => mdFiles(store).some((f) => readFileSync(join(store, f), 'utf8').includes(token));
  // A live process that is not a capture: what a busy lock looks like from outside.
  const holdLock = () => {
    const h = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore', windowsHide: true });
    writeFileSync(join(store, '.auto-ingest.lock'), String(h.pid));
    return h;
  };
  return { dir, store, walkDir, hookDir, runLog, env, transcript, ingest, ingestAsync, walk, indexHas, storeHas, holdLock };
}

// ---------------------------------------------------------------------------------------------------------
// A3 — one capture job at a time; a busy job queues, the holder runs it
// ---------------------------------------------------------------------------------------------------------
export async function captureLockTests({ check, group }) {
  group('MEM-128 A3 — ONE capture job at a time; a job that finds the lock busy queues a rerun and the holder runs it');
  const S = makeSandbox('mem128-a3-');
  let holder = null;
  try {
    // seed: one capture so a staging index exists
    const seedTx = S.transcript(S.hookDir, 'seedtoken0001');
    const s0 = S.ingest(seedTx);
    check('A3 setup: a first capture writes the store and builds the staging index', s0.status === 0 && S.indexHas('seedtoken0001').has === true,
      String(s0.stderr || '').slice(-300));

    // 1. busy lock -> queued, not dropped
    holder = S.holdLock();
    const T1 = 'hooktoken7711';
    const tx1 = S.transcript(S.hookDir, T1);
    const q = S.ingest(tx1);
    const queue = rows(join(S.dir, 'rerun.jsonl'));
    const lastRun = rows(S.runLog).filter((r) => r.trigger === 'hook').pop();
    check('A3: a Stop-hook capture that finds the lock held exits 0 having QUEUED a rerun (it used to just exit)',
      q.status === 0 && queue.length === 1 && queue[0].kind === 'ingest' && queue[0].transcript === tx1 && queue[0].timed === false,
      JSON.stringify({ status: q.status, queue, err: String(q.stderr || '').slice(-200) }));
    check('A3: ...its run-log row says so (skipped, queuedRerun: true) and it wrote nothing while the lock was held',
      lastRun && lastRun.outcome === 'skipped' && lastRun.queuedRerun === true && !S.storeHas(T1), JSON.stringify(lastRun));

    // 2. a walk that finds the lock busy queues a walk
    const w = S.walk();
    const q2 = rows(join(S.dir, 'rerun.jsonl'));
    check('A3: a walk that finds the capture lock held queues a WALK and leaves (no second build beside the holder)',
      w.status === 0 && q2.some((r) => r.kind === 'walk') && /capture lock held/.test(w.stdout || ''), JSON.stringify({ q2, out: String(w.stdout || '').slice(-300) }));

    // 3. the holder goes away; the next capture job takes the lock and runs BOTH queued passes before letting go
    stopChild(holder); holder = null;
    await sleep(200);
    const tx2 = S.transcript(S.hookDir, 'nexttoken3301');
    const n2 = S.ingest(tx2);
    const all = rows(S.runLog);
    check('A3: the next holder runs the queued capture — its exchange is in the store AND the index',
      n2.status === 0 && S.storeHas(T1) && S.indexHas(T1).has === true, String(n2.stderr || '').slice(-500));
    // After the deferred child's `stored` row, exactly ONE build follows for the batch: either the holder's
    // own catch-up (`reconciled`, after: queued passes) or — when a queued walk ran in the same batch — that
    // walk's reconcile (its `finished` row says reconcile: reconciled), after which the holder finds agreement.
    const storedAt = all.findIndex((r) => r.outcome === 'stored' && Number.isInteger(r.indexDeferredTo));
    const builds = storedAt < 0 ? [] : all.slice(storedAt + 1).filter((r) => (r.outcome === 'reconciled' && r.after === 'queued passes') ||
      (r.trigger === 'walker' && r.outcome === 'finished' && r.reconcile === 'reconciled') || r.outcome === 'captured');
    check('A3: ...the queued capture ran as a child on the PASSED lock with its build deferred — ONE build for the batch',
      storedAt >= 0 && builds.length === 1, JSON.stringify(all.slice(-8).map((r) => [r.trigger, r.outcome, r.after || r.why || '', r.reconcile || ''])));
    check('A3: ...the queued WALK ran too (a nested walker on the passed lock)',
      all.some((r) => r.trigger === 'walker' && r.outcome === 'started' && r.nested === true && r.source === 'rerun'),
      JSON.stringify(all.filter((r) => r.trigger === 'walker').slice(-4)));
    check('A3: ...and afterwards the queue is empty, no lock file and no index-pending marker are left behind',
      !existsSync(join(S.dir, 'rerun.jsonl')) && !existsSync(join(S.store, '.auto-ingest.lock')) && !existsSync(join(S.dir, 'pending.json')) &&
      !readdirSync(S.dir).some((f) => f.includes('.draining')),
      JSON.stringify(readdirSync(S.dir).concat(readdirSync(S.store).filter((f) => f.startsWith('.')))));

    // 4. three captures started at the same moment, none of them reachable by the walker: all three land
    const toks = ['racetoken0a11', 'racetoken0b22', 'racetoken0c33'];
    const txs = toks.map((t) => S.transcript(S.hookDir, t));
    const kids = txs.map((t) => S.ingestAsync(t));
    await Promise.all(kids.map((k) => new Promise((res) => { k.on('exit', res); setTimeout(res, 280000); })));
    const missingStore = toks.filter((t) => !S.storeHas(t));
    const missingIdx = toks.filter((t) => S.indexHas(t).has !== true);
    const raceRows = rows(S.runLog).slice(-30);
    check('A3: three captures started at once — every exchange lands in the store and the index (none lost to the lock)',
      missingStore.length === 0 && missingIdx.length === 0,
      JSON.stringify({ missingStore, missingIdx, rows: raceRows.map((r) => [r.pid, r.outcome, r.why || r.after || '']) }).slice(0, 700));
    check('A3: ...and at most ONE of them built while holding the lock at any moment (the others queued or ran on the passed lock)',
      raceRows.filter((r) => r.outcome === 'skipped' && /lock held/.test(r.why || '')).every((r) => r.queuedRerun === true),
      JSON.stringify(raceRows.filter((r) => r.outcome === 'skipped')));
  } finally {
    if (holder) stopChild(holder);
    cleanupSandbox(S.dir);
  }
}

// ---------------------------------------------------------------------------------------------------------
// A5 + A6 — the nightly full check finds what the quick pass cannot see; the canary keeps ticking
// ---------------------------------------------------------------------------------------------------------
export async function fullCheckTests({ check, group }) {
  group('MEM-128 A5/A6 — the nightly full check counts what the quick passes missed; the recall canary still ticks');
  const S = makeSandbox('mem128-a5-');
  try {
    const tx = S.transcript(S.walkDir, 'fullchecktoken1');
    const w0 = S.walk({ MEMORY_RECONCILE_MIN_SEC: '0' });
    check('A5 setup: a walk captures a session and builds the staging index (deferred child + one walker build)',
      w0.status === 0 && S.indexHas('fullchecktoken1').has === true, String(w0.stdout || '').slice(-400) + String(w0.stderr || '').slice(-300));
    const canary = rows(join(S.dir, 'canary.jsonl')).filter((r) => r.kind === 'tick' && r.trigger === 'timed-capture');
    check('A6: the recall canary wrote its tick after the walk, and every watched file is visible in the index',
      canary.length >= 1 && canary[canary.length - 1].pending === 0 && canary[canary.length - 1].visible >= 1, JSON.stringify(canary.slice(-1)));

    // A change the stat-only quick pass cannot see: same size, same mtime, different bytes.
    const f = mdFiles(S.store).find((x) => readFileSync(join(S.store, x), 'utf8').includes('fullchecktoken1'));
    const p = join(S.store, f);
    // A WHOLE-SECOND mtime, indexed, so it can be restored exactly (a Date round trip loses sub-ms digits,
    // and the quick pass's digest would then see a different mtime — which is not the case under test).
    const secs = Math.floor(statSync(p).mtimeMs / 1000) - 60;
    utimesSync(p, secs, secs);
    S.walk({ MEMORY_RECONCILE_MIN_SEC: '0' });
    const before = readFileSync(p, 'utf8');
    const after = before.replace('five newton metres', 'nine newton metres');
    check('A5 setup: the edit keeps the size', Buffer.byteLength(after) === Buffer.byteLength(before) && after !== before);
    writeFileSync(p, after);
    utimesSync(p, secs, secs);

    // CONTROL: the quick pass (the walk with the full check off) says the index agrees and the new text is not indexed.
    S.walk({ MEMORY_RECONCILE_MIN_SEC: '0' });
    const quick = rows(S.runLog).filter((r) => r.trigger === 'walker' && r.outcome === 'finished').pop();
    check('A5 [control]: the quick pass cannot see it — the walk reports the index agrees, and "nine newton" is not in the index',
      quick && quick.reconcile === 'agrees' && S.indexHas('nine newton').has === false, JSON.stringify(quick));

    // The full check (forced, as the 02:00-05:00 window would) finds it, counts it, fixes it.
    const w2 = S.walk({ MEMORY_FULL_CHECK: '1', MEMORY_FULL_CHECK_FORCE: '1' });
    const fc = rows(join(S.dir, 'full-check.jsonl')).pop();
    check('A5: the full check finds the change the quick pass missed and RECORDS it (missed.changed = 1, total = 1)',
      fc && fc.outcome === 'checked' && fc.missed && fc.missed.changed === 1 && fc.missed.total === 1,
      JSON.stringify(fc) + String(w2.stderr || '').slice(-300));
    check('A5: ...re-indexes it (the new text is searchable) and re-verifies 0 left',
      S.indexHas('nine newton').has === true && fc.after && fc.after.total === 0, JSON.stringify(fc?.after));
    const line = spawnSync(process.execPath, [join(TREE, 'scripts', 'full-check.mjs'), '--summary'],
      { encoding: 'utf8', cwd: TREE, env: S.env(), windowsHide: true }).stdout.trim();
    check('A5: the morning summary is ONE line that says the quick passes MISSED 1', line.split('\n').length === 1 && /MISSED 1 /.test(line), line);

    // A clean second check records 0.
    S.walk({ MEMORY_FULL_CHECK: '1', MEMORY_FULL_CHECK_FORCE: '1' });
    const fc2 = rows(join(S.dir, 'full-check.jsonl')).pop();
    check('A5: a check over an index that is current records missed 0', fc2 && fc2.outcome === 'checked' && fc2.missed.total === 0, JSON.stringify(fc2));

    // Missing and deleted, at the comparison level.
    const cmp = child(S.env(), `const FC = await import(${href('lib/full-check.js')}); const C = await import(${href('lib/config.js')});
      const fs = await import('node:fs'); const path = await import('node:path');
      const store = process.env.MEMORY_OWN_STORE; const files = fs.readdirSync(store).filter((f) => f.endsWith('.md'));
      fs.writeFileSync(path.join(store, 'x-feedface-20260101T000000000Z.md'), '---\\nname: planted\\ndescription: planted\\n---\\n\\nA planted note about valve cores.\\n');
      fs.renameSync(path.join(store, files[0]), path.join(process.env.HOME, 'moved-away.md'));
      const c = FC.compareStoreWithIndex({ roots: C.rootsForCorpus('staging'), out: C.stagingIndexPath() });
      out({ missing: c.missing.length, deleted: c.deleted.length, total: c.total });`);
    check('A5: the comparison also counts a file the index lacks (missing) and an indexed file that is gone (deleted)',
      cmp.missing === 1 && cmp.deleted === 1 && cmp.total === 2, JSON.stringify(cmp));

    // Scheduling rules.
    const due = child(S.env({ MEMORY_FULL_CHECK: '1' }), `const FC = await import(${href('lib/full-check.js')});
      const at = (h) => { const d = new Date(2026, 11, 5, h, 30); return d; };
      const row = (h, extra = {}) => ({ at: at(h).toISOString(), model: 'm1', outcome: 'checked', ...extra });
      out({
        firstInWindow: FC.fullCheckDue({ now: at(3), rows: [], model: 'm1' }).due,
        firstOutside: FC.fullCheckDue({ now: at(14), rows: [], model: 'm1' }).due,
        recent: FC.fullCheckDue({ now: at(4), rows: [row(3)], model: 'm1' }).due,
        dayLater: FC.fullCheckDue({ now: new Date(at(3).getTime() + 24 * 3600e3), rows: [row(3)], model: 'm1' }).due,
        modelChanged: FC.fullCheckDue({ now: at(14), rows: [row(3)], model: 'm2' }),
        disabled: (process.env.MEMORY_FULL_CHECK = '0', FC.fullCheckDue({ now: at(3), rows: [], model: 'm1' }).due)
      });`);
    check('A5 schedule: due in the 02:00-05:00 window when never run, not outside it; not again within 20 h; due a day later',
      due.firstInWindow === true && due.firstOutside === false && due.recent === false && due.dayLater === true, JSON.stringify(due));
    check('A5 schedule: due at ANY hour when the embedding model changed; never when MEMORY_FULL_CHECK=0',
      due.modelChanged && due.modelChanged.due === true && /model changed/.test(due.modelChanged.why) && due.disabled === false, JSON.stringify(due));
  } finally {
    cleanupSandbox(S.dir);
  }
}

// ---------------------------------------------------------------------------------------------------------
// MEM-128 review (12-05): a TIMED walk that finds ANOTHER WALK running leaves without queuing a rerun. Before this,
// two servers whose ticks collided started a second walk 0.1 s after the first (scheduler-e2e MEM-83 failed 2 of 3
// checks: gaps [4,4,0.1,3.9,0.1,3.9], 7 starts for a ceiling of 5). Event captures still queue (A3 above).
// ---------------------------------------------------------------------------------------------------------
export async function walkerCollisionTests({ check, group }) {
  group('MEM-128 review — a timed walk that finds another walk running does not queue a second walk');
  const S = makeSandbox('mem128-wcol-');
  let h = null;
  try {
    h = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore', windowsHide: true });
    writeFileSync(join(S.dir, 'walk.lock'), String(h.pid));            // MEMORY_TIMED_CAPTURE_LOCK: a live walker
    const w = S.walk();
    const q = rows(join(S.dir, 'rerun.jsonl'));
    const last = rows(S.runLog).filter((r) => r.trigger === 'walker').pop();
    check('walk vs walk: the timed walk exits 0 and says another walk is running',
      w.status === 0 && /walker lock held.*another walk is running/.test(w.stdout || ''), String(w.stdout || '').slice(-300));
    check('walk vs walk: ...and queues NO walk for the holder (the running walk covers the store)',
      !q.some((r) => r.kind === 'walk'), JSON.stringify(q));
    check('walk vs walk: ...and its run-log row says skipped, queuedRerun false',
      last && last.outcome === 'skipped' && last.why === 'walker lock held' && last.queuedRerun === false, JSON.stringify(last));
    // control: the same walk with the walker lock free walks (so the check above is not just "nothing ran")
    stopChild(h); h = null;
    (await import('node:fs')).rmSync(join(S.dir, 'walk.lock'), { force: true });   // the stand-in walker is gone
    const w2 = S.walk();
    const started = rows(S.runLog).filter((r) => r.trigger === 'walker' && r.outcome === 'started');
    check('walk vs walk: [control] with no other walk running the same walk runs', w2.status === 0 && started.length >= 1,
      String(w2.stdout || '').slice(-300));
  } finally {
    if (h) stopChild(h);
    cleanupSandbox(S.dir);
  }
}
