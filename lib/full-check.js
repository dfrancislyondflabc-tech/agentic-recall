// lib/full-check.js — THE NIGHTLY SAFEGUARD UNDER THE QUICK PASSES (MEM-128, A5; Daniel 2026-12-05:
// "do that safeguard as well").
//
// WHAT THE QUICK PASSES TRUST. Every 5-minute walk decides whether the staging index is behind the store
// from a STAT-ONLY digest (lib/reconcile.js: file id + mtime + size). It is cheap because it never reads a
// file — and for exactly that reason it cannot see a file whose bytes changed while its size and mtime did
// not (an editor that restores mtimes, a copy tool, a clock jump, a restore from a backup), nor an index
// whose recorded listing happens to agree with a store it does not actually reflect. Since MEM-128 the
// capture build is also incremental, which is one more cheap decision a full comparison should audit.
//
// WHAT THIS DOES, once a night in a quiet hour (and at once whenever the embedding model changes): read
// EVERY store file (content hash), parse the index (no vectors), and count, by name:
//   missing  in the store, not in the index           changed  in both, hash or mtime differ
//   deleted  in the index, gone from the store        broken   an indexed chunk with no valid vector slot
// Anything found is fixed with one ordinary build (buildIndex compares every hash, so it catches all four),
// the comparison is run again to prove it, and ONE JSONL ROW is appended to store/.full-check.jsonl saying
// how many items the quick passes had missed. `fullCheckSummaryLine()` turns the newest rows into the one
// line a morning summary reads (scripts/full-check.mjs --summary prints it).
//
// It runs inside the walker, after the quick pass and the recall canary, holding the capture lock — so it
// never races a capture. It never throws to its caller; a failure is a `failed` row and the next quiet
// window retries.

import { existsSync, readFileSync, statSync, openSync, readSync, closeSync, appendFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { EMBEDDING, ownStoreDir, rootsForCorpus, stagingIndexPath } from './config.js';
import { loadCorpus, forgetCorpusCache } from './corpus.js';
import { buildIndex } from './index-store.js';

export function fullCheckLogPath(store = ownStoreDir()) {
  if (process.env.MEMORY_FULL_CHECK_LOG) return process.env.MEMORY_FULL_CHECK_LOG;
  return store ? join(store, '.full-check.jsonl') : null;
}

export function fullCheckEnabled() {
  return !['0', 'false', 'off'].includes(String(process.env.MEMORY_FULL_CHECK ?? '').toLowerCase());
}

/** The quiet window, local time, [start, end) hours. MEMORY_FULL_CHECK_HOURS="2-5" (the default). */
export function fullCheckWindow() {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(String(process.env.MEMORY_FULL_CHECK_HOURS ?? '2-5'));
  const a = m ? Number(m[1]) : 2, b = m ? Number(m[2]) : 5;
  return { start: Math.min(a, 23), end: Math.min(b, 24) };
}

const inWindow = (date, { start, end }) => {
  const h = date.getHours();
  return start <= end ? (h >= start && h < end) : (h >= start || h < end);
};

/** The newest rows of the log, oldest first (a 64 KB tail is ~200 rows). */
export function readFullCheckRows(path = fullCheckLogPath(), bytes = 64 * 1024) {
  if (!path || !existsSync(path)) return [];
  let fd = null;
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fd = openSync(path, 'r');
    readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    const rows = [];
    for (const l of lines) { if (!l.trim()) continue; try { rows.push(JSON.parse(l)); } catch { /* torn line */ } }
    return rows;
  } catch { return []; }
  finally { if (fd !== null) { try { closeSync(fd); } catch { /* best effort */ } } }
}

/**
 * Is a full check due now?
 *   - model changed since the last check   → due at once (any hour): every vector depends on it
 *   - last check ≥ MEMORY_FULL_CHECK_MIN_GAP_H (20) hours ago, and it is inside the quiet window → due
 *   - never checked                         → due in the next quiet window
 *   - MEMORY_FULL_CHECK_FORCE=1             → due (for a manual run and for tests)
 * @returns {{due:boolean, why:string}}
 */
export function fullCheckDue({ now = new Date(), rows = null, model = EMBEDDING.model } = {}) {
  if (!fullCheckEnabled()) return { due: false, why: 'disabled (MEMORY_FULL_CHECK=0)' };
  if (process.env.MEMORY_FULL_CHECK_FORCE === '1') return { due: true, why: 'forced' };
  const all = rows || readFullCheckRows();
  const last = [...all].reverse().find((r) => r && r.at);
  if (last && last.model && last.model !== model) return { due: true, why: `model changed (${last.model} -> ${model})` };
  const win = fullCheckWindow();
  if (!inWindow(now, win)) return { due: false, why: 'outside the quiet window' };
  if (!last) return { due: true, why: 'nightly (first check)' };
  const gapH = Number(process.env.MEMORY_FULL_CHECK_MIN_GAP_H ?? 20);
  const ageH = (now.getTime() - Date.parse(last.at)) / 3_600_000;
  // A clock that moved backwards (age < 0) reads as due, the same rule lib/scheduler.js applies.
  if (!(ageH >= 0) || ageH >= gapH) return { due: true, why: 'nightly' };
  // A FAILED check is retried within the same window, hourly, rather than waiting a whole day.
  if (last.outcome === 'failed' && ageH >= 1) return { due: true, why: 'retry after a failed check' };
  return { due: false, why: `last check ${ageH.toFixed(1)} h ago` };
}

/** Parse the index without its vectors: name -> {hash, mtimeMs}, plus broken-slot names and dead slots. */
function readIndexLight(out) {
  if (!out || !existsSync(out)) return { present: false, docs: new Map(), broken: [], deadSlots: 0, slots: 0, excludedNames: new Set() };
  const raw = JSON.parse(readFileSync(out, 'utf8'));
  const meta = raw.vectors || null;
  let count = null;
  if (meta) {
    count = meta.count;
    let size = -1;
    try { size = statSync(join(dirname(out), meta.file)).size; } catch { size = -1; }
    if (size !== meta.count * meta.dim * 4) count = -1;     // a sidecar that is missing or the wrong size
  }
  const docs = new Map();
  const broken = [];
  const live = new Set();
  const dense = raw.denseEnabled !== false;
  for (const d of raw.docs || []) {
    if (!d || !d.name) continue;
    docs.set(d.name, { hash: d.hash, mtimeMs: d.mtimeMs, file: d.file });
    let bad = false;
    const check = (v) => {
      if (v == null) return !dense;
      if (typeof v === 'number') {
        if (count === null || count < 0 || !Number.isInteger(v) || v < 0 || v >= count) return false;
        live.add(v); return true;
      }
      return typeof v === 'string' || Array.isArray(v);     // inline (format 1/2) vectors
    };
    for (const c of d.chunks || []) if (!check(c.vec)) bad = true;
    if (bad) broken.push(d.name);
  }
  const excludedNames = new Set((raw.excluded || []).map((e) => e && e.name).filter(Boolean));
  return { present: true, docs, broken, slots: count ?? 0, deadSlots: count > 0 ? count - live.size : 0, excludedNames };
}

/** The comparison itself: every store file (hashed) against the index. Pure read. */
export function compareStoreWithIndex({ roots = rootsForCorpus('staging'), out = stagingIndexPath() } = {}) {
  forgetCorpusCache();                     // the in-process memo is keyed on stat — exactly what we audit
  const { docs } = loadCorpus(roots);
  const idx = readIndexLight(out);
  const missing = [], changed = [], deleted = [];
  const names = new Set();
  for (const d of docs) {
    names.add(d.name);
    const i = idx.docs.get(d.name);
    if (!i) { if (!idx.excludedNames.has(d.name)) missing.push(d.name); continue; }
    if (i.hash !== d.hash || i.mtimeMs !== d.mtimeMs) changed.push(d.name);
  }
  for (const n of idx.docs.keys()) if (!names.has(n)) deleted.push(n);
  const broken = idx.broken.filter((n) => names.has(n) && !changed.includes(n));
  const total = missing.length + changed.length + deleted.length + broken.length;
  return { storeDocs: docs.length, indexDocs: idx.docs.size, indexPresent: idx.present,
    missing, changed, deleted, broken, total, slots: idx.slots, deadSlots: idx.deadSlots };
}

/**
 * Run the full check now. Appends ONE row to the log and returns it. Never throws.
 * The caller holds the capture lock (scripts/timed-capture.mjs; scripts/full-check.mjs --run takes it).
 */
export async function runFullCheck({ trigger = 'manual', roots = rootsForCorpus('staging'), out = stagingIndexPath(),
  logPath = fullCheckLogPath(), log = () => {} } = {}) {
  const t0 = Date.now();
  const base = { at: new Date().toISOString(), trigger, model: EMBEDDING.model };
  let row;
  try {
    if (!out || !roots || !roots.length) {
      row = { ...base, outcome: 'unavailable', why: 'no staging corpus configured' };
    } else {
      const c = compareStoreWithIndex({ roots, out });
      const missed = { missing: c.missing.length, changed: c.changed.length, deleted: c.deleted.length,
        broken: c.broken.length, total: c.total };
      const examples = [...c.missing, ...c.changed, ...c.deleted, ...c.broken].slice(0, 20);
      let rebuilt = null, after = null;
      const deadRatio = c.slots > 0 ? c.deadSlots / c.slots : 0;
      if (c.total > 0 || deadRatio > 0.10) {
        if (c.total > 0) log(`full check: the quick passes missed ${c.total} item(s) (${missed.missing} missing, ${missed.changed} changed, ${missed.deleted} deleted, ${missed.broken} without vectors); re-indexing`);
        else log(`full check: nothing missed; compacting the vector sidecar (${Math.round(deadRatio * 100)}% dead slots)`);
        // A model change needs a clean slate: every vector in the old index is meaningless under it.
        const rep = await buildIndex({ dir: roots, out, compactAbove: 0.10 });
        rebuilt = { docs: rep.filesIndexed, chunks: rep.chunkCount, sidecarMode: rep.sidecarMode, textsEmbedded: rep.textsEmbedded };
        if (c.total > 0) {
          const v = compareStoreWithIndex({ roots, out });
          after = { total: v.total, missing: v.missing.length, changed: v.changed.length, deleted: v.deleted.length, broken: v.broken.length };
        }
      } else {
        log(`full check: every one of ${c.storeDocs} store document(s) matches the index; the quick passes missed nothing`);
      }
      row = { ...base, outcome: 'checked', storeDocs: c.storeDocs, indexDocs: c.indexDocs, missed,
        ...(examples.length ? { examples } : {}), deadSlots: c.deadSlots, slots: c.slots,
        ...(rebuilt ? { rebuilt } : {}), ...(after ? { after } : {}) };
    }
  } catch (e) {
    row = { ...base, outcome: 'failed', error: String(e && e.message || e).slice(0, 300) };
  }
  row.ms = Date.now() - t0;
  if (logPath) {
    try { mkdirSync(dirname(logPath), { recursive: true }); appendFileSync(logPath, JSON.stringify(row) + '\n', 'utf8'); }
    catch { /* an observation that cannot be written must not fail the walk */ }
  }
  return row;
}

/**
 * ONE LINE for a morning summary. Leads with the number Daniel asked for: how many items the quick
 * passes missed. Covers every check in the last `days` (default 7) so a miss two nights ago is not
 * hidden behind a clean check last night.
 */
export function fullCheckSummaryLine({ rows = null, now = new Date(), days = 7 } = {}) {
  const all = (rows || readFullCheckRows()).filter((r) => r && r.at);
  if (!all.length) return 'agentic-recall full check: has not run yet (it runs once a night between ' +
    `${fullCheckWindow().start}:00 and ${fullCheckWindow().end}:00, and after an embedding-model change)`;
  const last = all[all.length - 1];
  const since = now.getTime() - days * 86_400_000;
  const recent = all.filter((r) => Date.parse(r.at) >= since);
  const missedRecent = recent.reduce((n, r) => n + (r.missed ? r.missed.total : 0), 0);
  const failedRecent = recent.filter((r) => r.outcome === 'failed').length;
  const when = last.at.replace('T', ' ').slice(0, 16) + 'Z';
  let head;
  if (last.outcome === 'failed') head = `LAST CHECK FAILED (${when}): ${last.error}`;
  else if (last.outcome !== 'checked') head = `last check ${when}: ${last.outcome}${last.why ? ` (${last.why})` : ''}`;
  else if (last.missed.total === 0) head = `last check ${when}: the quick passes missed 0 of ${last.storeDocs} store documents`;
  else head = `last check ${when}: the quick passes MISSED ${last.missed.total} (${last.missed.missing} missing, ` +
    `${last.missed.changed} changed, ${last.missed.deleted} deleted, ${last.missed.broken} without vectors; e.g. ` +
    `${(last.examples || []).slice(0, 3).join(', ')}) — re-indexed, ${last.after ? `${last.after.total} left` : 'not re-verified'}`;
  const tail = `; ${days}-day total missed: ${missedRecent}${failedRecent ? `, failed checks: ${failedRecent}` : ''}`;
  return `agentic-recall full check: ${head}${tail}`;
}
