// lib/index-store.js — build / load / persist .memory-index.json
//
// THE HEADER IS THE POINT. Vectors are meaningless without the exact recipe
// that produced them. The header records that recipe, and the loader REFUSES
// the dense half of any index whose header does not match the running
// contract, field for field — logging which field disagreed. A refused index
// degrades to BM25-only; it never silently returns wrong neighbours.
//
// Incremental: per-file mtime+hash. Unchanged files keep their vectors, so a
// rebuild after editing one memory re-embeds one memory.

import { dirname, join, basename } from 'node:path';
import { readFileSync, writeFileSync, existsSync, statSync, renameSync, unlinkSync, mkdirSync, openSync, readSync, closeSync, appendFileSync, readdirSync,
         fstatSync, writeSync, copyFileSync, utimesSync, constants as FS } from 'node:fs';
import { EMBEDDING, INDEX_FORMAT_VERSION, INDEX_FORMAT_VERSION_SIDECAR, vecSidecarEnabled, indexPath, stagingIndexPath, memoryDir, memoryRoots,
         CORPORA, rootsForCorpus, indexPathForCorpus } from './config.js';
import { loadCorpus, sha256, sourceListingOf } from './corpus.js';
import { chunkBodyDetailed, embedPassages, embedQuery, embeddingsAvailable, embeddingsDisabledReason } from './embed.js';
import { guard, guardValue, isFailedClosed } from './secrets.js';
import { log, warn, error } from './logger.js';
import { loadCache, flushCache, cacheGet, cacheSet } from './vector-cache.js';
import { isVec, toVec, vecReplacer, hydrateIndex, slotReplacer } from './vec.js';

// TEST SEAM (MEM-91). Called with (doc, record) for every document just before the record is
// guarded and pushed. A test plants a throw here to prove that ONE failing document is left out
// by name and the other N are still written. Never set outside a test.
let DOC_HOOK = null;
export function _setIndexDocHookForTests(fn) { DOC_HOOK = typeof fn === 'function' ? fn : null; }

function expectedHeader(corpusHash, chunkCount, docCount, sourceListing = null, skipped = null, failedCount = 0, formatVersion = INDEX_FORMAT_VERSION) {
  return {
    formatVersion,
    model: EMBEDDING.model,
    queryPrefix: EMBEDDING.queryPrefix,
    pooling: EMBEDDING.pooling,
    normalize: EMBEDDING.normalize,
    dim: EMBEDDING.dim,
    chunkWords: EMBEDDING.chunkWords,
    chunkOverlapWords: EMBEDDING.chunkOverlapWords,
    chunkCount,
    docCount,
    corpusHash,
    // WHAT THIS INDEX WAS BUILT FROM, cheaply comparable. {count, digest} over the corpus FILE
    // LISTING (id + mtime + size), see lib/corpus.js sourceListingOf. A writer deciding whether to
    // rebuild reads these 4 KB and one stat pass instead of parsing 130 MB of vectors.
    //
    // Deliberately NOT a formatVersion bump. It is additive, no reader requires it, and an index
    // built before this line simply has no `sourceListing` — which the callers read as "cannot
    // tell", and a check that cannot tell reconciles. The cost of that is one extra staging
    // rebuild, once, on an old index.
    sourceListing,
    // WHAT THE CORPUS HELD AND THIS INDEX DOES NOT (MEM-56). Present only when something was
    // skipped, so an ordinary index is byte-for-byte what it was before this field existed —
    // additive in exactly the way `sourceListing` above is. It exists so `sourceListing.count`
    // and `docCount` can differ HONESTLY: N files on disk, N-k documents, and k named.
    ...(skipped && skipped.empty ? { skipped } : {}),
    // HOW MANY DOCUMENTS THIS BUILD LEFT OUT BECAUSE THEY FAILED (MEM-91). A COUNT ONLY — the
    // header is read through a 4 KB window (indexHeaderOnDisk), and a header that does not close
    // inside it reads as "no source listing", which is a rebuild on every tick. The names and the
    // reasons live in `excluded`, where lib/freshness.js already looks.
    ...(failedCount ? { docsFailed: failedCount } : {}),
    builtAt: new Date().toISOString()
  };
}

/**
 * Fields that MUST match for stored vectors to mean anything.
 *
 * `formatVersion` is different in kind from the other seven. Those describe the RECIPE — which
 * model, which prefix, which pooling — and a mismatch means the stored numbers were produced by
 * something else, so they must match field-for-field. `formatVersion` describes only the
 * ENCODING: how the same numbers are written down. A reader that understands an encoding may
 * use it; one that does not must refuse BY NAME rather than quietly find no vectors.
 */
const CONTRACT_FIELDS = ['formatVersion', 'model', 'queryPrefix', 'pooling', 'normalize', 'dim', 'chunkWords', 'chunkOverlapWords'];

/** Encodings THIS build can read. Both, so an existing v1 index needs no rebuild. */
export const ACCEPTED_FORMAT_VERSIONS = new Set([1, 2, INDEX_FORMAT_VERSION_SIDECAR]);   // 3 = vector sidecar (MEM-115)

export function validateHeader(header) {
  if (!header || typeof header !== 'object') return ['header missing or not an object'];
  const want = {
    formatVersion: INDEX_FORMAT_VERSION,
    model: EMBEDDING.model,
    queryPrefix: EMBEDDING.queryPrefix,
    pooling: EMBEDDING.pooling,
    normalize: EMBEDDING.normalize,
    dim: EMBEDDING.dim,
    chunkWords: EMBEDDING.chunkWords,
    chunkOverlapWords: EMBEDDING.chunkOverlapWords
  };
  const problems = [];
  for (const f of CONTRACT_FIELDS) {
    if (f === 'formatVersion') {
      // Accept any encoding we can decode — NOT just our own. A newer index than this build
      // understands is named explicitly here so the operator is told to upgrade, rather than
      // being left with a dense=false server that still answers.
      if (!ACCEPTED_FORMAT_VERSIONS.has(header[f])) {
        problems.push(`formatVersion: index is format ${JSON.stringify(header[f])}, this build reads ${[...ACCEPTED_FORMAT_VERSIONS].join(' or ')} — upgrade the server, or rebuild with \`npm run index -- --force\``);
      }
      continue;
    }
    if (header[f] !== want[f]) {
      problems.push(`${f}: index has ${JSON.stringify(header[f])}, runtime expects ${JSON.stringify(want[f])}`);
    }
  }
  return problems;
}

export function corpusHashOf(docs) {
  return sha256(docs.map((d) => `${d.file}:${d.hash}`).sort().join('|'));
}

/**
 * Build (or incrementally refresh) the index.
 * Returns a report: counts, excluded files (named), timings.
 */
// DEFAULTS TO THE PRIMARY ROOTS ONLY, and that is load-bearing rather than
// tidy. memoryRoots() returns EVERY root, so a caller taking the default while
// a staging store exists silently builds one mixed index — which is the precise
// thing measured to cost three memories their answer and 0.145 MRR. It happened
// here: scripts/build-index.js took the default and produced 114 curated + 22
// staging in .memory-index.json. Use buildAllIndexes() to build both, properly
// separated; pass `dir` explicitly to build any other set.
/**
 * Documents in the index currently on disk, WITHOUT parsing it.
 *
 * The staging index is 56 MB; parsing it to answer "how many documents did you have a moment
 * ago" would cost more than the build this guard protects. The header is the first object in
 * the file, so a few KB is always enough. Returns null when it cannot tell — and a guard that
 * cannot tell must not block a build.
 */
function headerBytes(out) {
  try {
    if (!existsSync(out)) return null;
    const fd = openSync(out, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const n = readSync(fd, buf, 0, 4096, 0);
      return buf.toString('utf8', 0, n);
    } finally { closeSync(fd); }
  } catch { return null; }
}

// 🟥 THE HEADER IS AT THE START, WHICH IS EXACTLY WHY IT CANNOT BE TRUSTED ALONE.
//
// MEM-51 (campaign C, C-1, HIGH). Truncate a staging index to 60% of its bytes and every cheap
// reader above still succeeds: the header prefix is intact, so `sourceListing.digest` matches the
// live store, so scripts/auto-ingest.js's no-op test finds nothing to do and logs "index agrees
// with the store, untouched" — twice, in two passes — while loadIndex cannot parse the file and
// staging answers ZERO ROWS, permanently. Reproduced 2/2. The one repair path staging has is the
// path the header-only read blinds.
//
// WHY THE TAIL AND NOT A RECORDED BYTE LENGTH. The obvious fix is for the writer to record the
// file's own length — but the header is written FIRST, so at header time the length is not known.
// Getting it would mean either serialising twice (a second JSON.stringify of a 71 MB payload) or
// a sidecar file, which is a new thing to lose, a new thing to leave behind, and a new way for an
// index copied by hand to look corrupt when it is fine. The tail is free, needs no format change,
// and — decisively — an index written by ANY older version of this code already passes it: a
// complete JSON.stringify of an object always ends in `}`. Backward compatible by construction.
//
// TWO CHEAP PROOFS, in the order of what they cost:
//   1. the last non-whitespace byte is `}`  — one 64-byte read. Catches every truncation that
//      does not land on a closing brace.
//   2. the file is at least as large as its own docCount could possibly make it — free, the stat
//      is already taken. MEASURED on this machine: the SMALLEST document record in the live
//      curated index is 5,518 bytes and in the 2,921-document staging index 5,363; a record with
//      every field null and no chunks at all is 570. The floor below uses 100 bytes/document, a
//      5.7x margin on the theoretical minimum, so it can only ever fire on a file that has lost
//      most of itself — it is the second net, not the first.
// Neither proves the middle of the file parses. Nothing cheap can. What they do is convert the
// silent, permanent failure into "cannot tell", and a reader that cannot tell reconciles.
const INDEX_TAIL_BYTES = 64;
const MIN_BYTES_PER_DOC = 100;
const MIN_DOCS_FOR_SIZE_FLOOR = 100;

/**
 * What the index FILE on disk is, without parsing it: absent, whole, or corrupt.
 *
 * `whole` is a NECESSARY condition, never a sufficient one — a file can end in `}` and still be
 * damaged in the middle. Callers use it the safe way round: !whole ⇒ do not believe the header.
 * Returns { exists, bytes, whole, why } and never throws.
 */
export function indexFileState(out) {
  const state = { path: out, exists: false, bytes: 0, whole: false, why: null };
  if (!out) { state.why = 'no index path'; return state; }
  try {
    if (!existsSync(out)) { state.why = 'no index file'; return state; }
    const st = statSync(out);
    state.exists = true;
    state.bytes = st.size;
    if (st.size === 0) { state.why = 'the index file is zero bytes'; return state; }
    const want = Math.min(INDEX_TAIL_BYTES, st.size);
    const buf = Buffer.alloc(want);
    const fd = openSync(out, 'r');
    try { readSync(fd, buf, 0, want, st.size - want); } finally { closeSync(fd); }
    const tail = buf.toString('utf8').replace(/\s+$/, '');
    if (!tail.endsWith('}')) {
      state.why = `the index file does not end in '}' — it is truncated (${st.size} bytes on disk)`;
      return state;
    }
    state.whole = true;
    return state;
  } catch (e) {
    // An unreadable file is not a whole one, and a check that throws must not become a new way
    // for a build or a query to fail.
    state.why = `the index file could not be checked (${e.code || e.message})`;
    return state;
  }
}

/**
 * The index's HEADER OBJECT, parsed, without parsing the index. Same 4 KB read as the two
 * single-field readers that used to each own a regex.
 *
 * The header is the first key of the payload (buildIndex writes {header, denseEnabled, excluded,
 * docs} in that order), so brace-matching from `"header":` reaches the end of it inside the first
 * few hundred bytes. Returns null when the head does not parse — a caller that cannot tell what
 * the index was built from must treat that as "reconcile", never as "unchanged".
 */
export function indexHeaderOnDisk(out) {
  // WHOLE FIRST, HEADER SECOND (MEM-51). The header of a truncated file reads perfectly, so
  // every caller of this function — the reconcile's no-op test above all — believed a corpse.
  // A file that cannot be shown to be whole reads as null: "cannot tell", which every caller
  // already treats as "reconcile".
  const state = indexFileState(out);
  if (!state.exists || !state.whole) return null;
  const text = headerBytes(out);
  if (!text) return null;
  const at = text.indexOf('"header"');
  if (at === -1) return null;
  const open = text.indexOf('{', at);
  if (open === -1) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      let header;
      try { header = JSON.parse(text.slice(open, i + 1)); } catch { return null; }
      // THE SECOND NET. A truncation that happens to land on a `}` passes the tail check; a file
      // that has lost most of itself cannot also be big enough to hold the documents its own
      // header claims. See MIN_BYTES_PER_DOC for the measurement behind the constant.
      //
      // BOUNDED TO INDEXES BIG ENOUGH FOR THE ARITHMETIC TO BE SAFE, because the first version of
      // this was not and it turned three (a77) canary checks red: a hand-written header may
      // legitimately carry a docCount its `docs` array does not (that fixture states docCount 3
      // over an empty docs array in ~250 bytes), and at three documents the floor buys nothing the
      // tail check has not already caught. At a hundred it is the second net on a real corpus.
      if (Number.isFinite(header.docCount) && header.docCount >= MIN_DOCS_FOR_SIZE_FLOOR &&
          state.bytes < header.docCount * MIN_BYTES_PER_DOC) {
        return null;
      }
      return header;
    }
  }
  return null;                          // the header did not close inside 4 KB
}

function previousDocCount(out) {
  const h = indexHeaderOnDisk(out);
  if (h && Number.isFinite(h.docCount)) return h.docCount;
  // FALLBACK, KEPT ON PURPOSE — and now doing a SECOND job. This is a guard against overwriting a
  // live index, so it must not start returning "cannot tell" for a header shape the parser above
  // happens not to handle. Since MEM-51 the parser also returns null for a TRUNCATED file, and the
  // regex below still reads its docCount: exactly right here, because a torn index is still
  // evidence that documents existed, and a build that finds zero must still refuse to replace it.
  const text = headerBytes(out);
  const m = text && text.match(/"docCount"\s*:\s*(\d+)/);
  return m ? Number(m[1]) : null;
}

/**
 * When the index file on disk was built, WITHOUT parsing it. Same 4 KB read as previousDocCount().
 *
 * 🟥 WHY THIS EXISTS. The server caches the parsed index per scope for the life of the process
 * (CACHES in lib/search.js), and the staleness check compares CORPUS FILES against the CACHED
 * index. Nothing compared the cached index against the index FILE. Curated hid it -- reindexInline
 * repairs and reloads -- but the staging rebuild is declared too expensive to run inline, so its
 * cached copy could be arbitrarily old.
 *
 * Measured 2026-09-03: the on-disk index had been rebuilt at 13:36Z; the server was answering from
 * the copy it loaded at 06:51Z, SEVEN HOURS stale. Same query, same minute: through the server
 * `latest("MEMORY-MCP-TEST-PLAN-2026-09-03.md")` returned 0 mentions and the words "No document in
 * any corpus mentions every term"; against the on-disk index it returned 2. A confident, correct-
 * sounding ABSENCE is the worst thing a memory system can say, and the answer was already on disk.
 *
 * Returns null when it cannot tell, and a check that cannot tell must not change behaviour.
 */
export function indexBuiltAtOnDisk(out) {
  const h = indexHeaderOnDisk(out);
  if (h && typeof h.builtAt === 'string') return h.builtAt;
  // MEM-51: NOT for a file that cannot be shown to be whole. The regex below is a tolerance for
  // an unusual header SHAPE, not a way back in for a truncated file — adopting the build time of
  // an index that will not load is how a server concludes it is up to date with a corpse.
  if (!indexFileState(out).whole) return null;
  const text = headerBytes(out);
  const m = text && text.match(/"builtAt"\s*:\s*"([^"]+)"/);
  return m ? m[1] : null;
}

// ---- INCREMENTAL CAPTURE (MEM-128, A4) -------------------------------------------------------------
//
// MEASURED 2026-12-05 on Daniel's Mac: every capture that wrote anything rebuilt the whole staging index,
// and the build's peak (~800 MB) was mostly things it did not need — the PREVIOUS 222 MB vector sidecar
// read whole into memory (every vector was then reused unchanged), the 257 MB vector cache read whole (to
// look up the handful of new chunks), and a SECOND 222 MB buffer to write a new sidecar that was ~99.99%
// the old one, renumbered. That last part was also ~222 MB of SSD writes per capture.
//
// What changed, and what did not:
//   * The previous index is parsed WITHOUT reading its sidecar. A reused document keeps its vector SLOT
//     NUMBERS; only the old sidecar's file descriptor is held (so a concurrent sweep cannot take the bytes
//     away from under us), and its size is checked against the header exactly as readSidecar checks it.
//   * A changed document reuses, chunk by chunk, every vector whose TEXT is unchanged in its own previous
//     record (the in-flight exchange that grew by one paragraph re-embeds one chunk, not forty) — the same
//     pure-function-of-text argument lib/vector-cache.js makes, without loading the cache.
//   * The vector cache is loaded only when a build has more than MEMORY_CACHE_LAZY_MIN (256) texts left to
//     embed after that — a rebuild from scratch, a model switch, a mass rename — which is where it pays.
//     Vectors a small capture embeds are not added to it; the nightly full check (lib/full-check.js) seeds
//     the cache from the index, so it stays complete for the day it is needed.
//   * The new sidecar is the old one CLONED (APFS clonefile: shared blocks, ~0 bytes written; elsewhere a
//     kernel copy, never through this process's memory) with the new vectors APPENDED, under a new name —
//     so format 3 is unchanged, every existing reader reads it, and a reader holding the OLD index still
//     finds its own old sidecar untouched. Vectors of changed/deleted documents become dead slots; once
//     they pass MEMORY_SIDECAR_COMPACT_RATIO (25%) of the file, the build rewrites it compacted — STREAMED
//     from the old file in 1 MB pieces, never as one buffer.
//   * Everything else — loadCorpus over every file, every hash compared, every guard above and below, the
//     JSON written whole and renamed atomically — is exactly as before. Search results after an
//     incremental build equal a full rebuild's (test/public/incremental-index.mjs proves it on a fixture).
//
// Kill switch: MEMORY_INCREMENTAL_INDEX=0 restores the previous build path (hydrated previous index, cache
// always loaded, sidecar always rewritten — still streamed).
export function incrementalIndexEnabled() {
  return !['0', 'false', 'off'].includes(String(process.env.MEMORY_INCREMENTAL_INDEX ?? '').toLowerCase());
}
const SIDECAR_COMPACT_RATIO = () => {
  const n = Number(process.env.MEMORY_SIDECAR_COMPACT_RATIO);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0.25;
};
const CACHE_LAZY_MIN = () => {
  const n = Number(process.env.MEMORY_CACHE_LAZY_MIN);
  return Number.isFinite(n) && n >= 0 ? n : 256;
};

/**
 * The previous index for REUSE: parsed, its vectors left as slot numbers into a sidecar we hold OPEN.
 * Returns { raw, sidecar } (sidecar null for a format 1/2 index, whose inline vectors are hydrated as
 * before), or null when the index is missing or does not load — exactly when readIndexRaw returns null.
 */
function readIndexForReuse(path) {
  if (!existsSync(path)) return null;
  let raw;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { warnUnreadable(path, e); return null; }                     // same warning as readIndexRaw
  if (!raw || typeof raw !== 'object') return null;
  if (!raw.vectors) {
    try { return { raw: hydrateIndex(raw), sidecar: null }; }
    catch (e) { warn(`index file at ${path} exists but is CORRUPT — it does not parse (${e.message}) and will be rebuilt`); return null; }
  }
  const meta = raw.vectors;
  let fd = null;
  try {
    if (typeof meta.file !== 'string' || meta.file.includes('/') || meta.file.includes('\\')) throw new Error('vector sidecar entry is malformed');
    if (meta.dim !== EMBEDDING.dim) throw new Error(`vector sidecar is ${meta.dim} wide, contract expects ${EMBEDDING.dim}`);
    const p = join(dirname(path), meta.file);
    try { fd = openSync(p, 'r'); } catch (e) { throw new Error(`vector sidecar ${meta.file} is missing (${e.code || e.message})`); }
    const size = fstatSync(fd).size;
    if (size !== meta.count * meta.dim * 4 || size !== meta.bytes) {
      throw new Error(`vector sidecar ${meta.file} is ${size} bytes, the index expects ${meta.count * meta.dim * 4}`);
    }
    // Every slot must point inside the file — the same check hydrateIndex makes, without the views.
    const ok = (x) => {
      if (x == null) return x;
      if (typeof x !== 'number') return toVec(x);
      if (!Number.isInteger(x) || x < 0 || x >= meta.count) throw new Error(`vector slot ${x} is outside the sidecar (${meta.count} vectors)`);
      return x;
    };
    for (const d of raw.docs || []) {
      if (d.summaryVec != null) d.summaryVec = ok(d.summaryVec);
      for (const c of d.chunks || []) if (c.vec != null) c.vec = ok(c.vec);
    }
    return { raw, sidecar: { fd, path: p, file: meta.file, count: meta.count, bytes: size } };
  } catch (e) {
    if (fd !== null) { try { closeSync(fd); } catch (_) { /* best effort */ } }
    warn(`index file at ${path} exists but is CORRUPT — it does not parse (${e.message}) and will be rebuilt`);
    return null;
  }
}

const VEC_BATCH = 256;   // vectors per write: 1 MB at 1024 dims

// MEMORY_BUILD_MEM_TRACE=1: one line per build phase with this process's RSS/heap — how the MEM-128 numbers were found.
/** Write JSON.stringify(payload, replacer) to `path` without ever holding the whole string: the keys before `docs`
 *  in one piece, then each document. `docs` must be the payload's LAST key (buildIndex puts it there). Byte-identical
 *  to the one-string form: JSON.stringify of an object is `{` + its members joined by `,` + `}`, in key order, and an
 *  array element that serialises to undefined becomes `null`. The replacer sees every value the one-string form
 *  shows it, in the same order (a document is offered with key '' instead of its index; no replacer here reads it). */
export function writeJsonStreamed(path, payload, replacer) {
  const { docs, ...head } = payload;
  if (!Array.isArray(docs) || Object.keys(payload).at(-1) !== 'docs') throw new Error('writeJsonStreamed: docs must be the last key, an array');
  const headJson = JSON.stringify(head, replacer);
  const fd = openSync(path, 'w');
  try {
    const parts = [headJson === '{}' ? '{"docs":[' : `${headJson.slice(0, -1)},"docs":[`];
    let pending = parts[0].length;
    const flush = () => { if (parts.length) { writeSync(fd, parts.join('')); parts.length = 0; pending = 0; } };
    for (let i = 0; i < docs.length; i++) {
      const one = JSON.stringify(docs[i], replacer);
      const s = (i ? ',' : '') + (one === undefined ? 'null' : one);
      parts.push(s); pending += s.length;
      if (pending >= 4 * 1024 * 1024) flush();
    }
    parts.push(']}');
    flush();
  } finally { closeSync(fd); }
}

const memTrace = (phase) => {
  if (process.env.MEMORY_BUILD_MEM_TRACE !== '1') return;
  const m = process.memoryUsage();
  log(`build memory @${phase}: rss ${(m.rss / 1048576).toFixed(0)} MB, heap ${(m.heapUsed / 1048576).toFixed(0)} MB, external ${(m.external / 1048576).toFixed(0)} MB, arrayBuffers ${(m.arrayBuffers / 1048576).toFixed(0)} MB`);
};

/** Copy `bytes` from an open fd into an open fd, 1 MB at a time. */
function streamCopy(srcFd, dstFd, bytes) {
  const buf = Buffer.allocUnsafe(Math.min(bytes, 1 << 20) || 1);
  for (let pos = 0; pos < bytes;) {
    const n = readSync(srcFd, buf, 0, Math.min(buf.length, bytes - pos), pos);
    if (n <= 0) throw new Error(`vector sidecar ended at ${pos} of ${bytes} bytes`);
    let w = 0; while (w < n) w += writeSync(dstFd, buf, w, n - w, pos + w);
    pos += n;
  }
}

/**
 * Write the sidecar for `sink` (each entry a fresh Float32Array or an old SLOT read from `prev.fd`), to
 * `dst`, starting at vector `base` — after cloning the old file there when `base` > 0 (append mode).
 * Returns how the old bytes got there: 'clone' | 'copy' | null.
 */
function writeSidecarFile(dst, sink, { prev = null, base = 0 } = {}) {
  const dim = EMBEDDING.dim, vb = dim * 4;
  let how = null;
  if (base > 0) {
    // APFS: clonefile(2), shared blocks. Elsewhere copy_file_range/CopyFile in the kernel. ENOENT (a
    // concurrent build swept the old name after we opened it) falls back to the fd we hold.
    try { copyFileSync(prev.path, dst, FS.COPYFILE_FICLONE); if (statSync(dst).size === prev.bytes) how = 'clone'; } catch (_) { how = null; }
    if (!how) {
      const dfd = openSync(dst, 'w');
      try { streamCopy(prev.fd, dfd, prev.bytes); } finally { closeSync(dfd); }
      how = 'copy';
    }
    // NOW, not after the append: a clone carries its source's (old) mtime, and a concurrent build's
    // sidecar sweep removes `<index>.<id>.f32.<pid>.tmp` files that look 10 minutes old.
    try { const now = new Date(); utimesSync(dst, now, now); } catch (_) { /* best effort */ }
  }
  const fd = openSync(dst, base > 0 ? 'r+' : 'w');
  try {
    const buf = Buffer.allocUnsafe(Math.min(Math.max(sink.length, 1), VEC_BATCH) * vb);
    let filled = 0, at = base * vb;
    const flush = () => { let w = 0; while (w < filled) w += writeSync(fd, buf, w, filled - w, at + w); at += filled; filled = 0; };
    for (const v of sink) {
      if (typeof v === 'number') {
        if (!prev) throw new Error(`vector slot ${v} but no previous sidecar is open`);
        const n = readSync(prev.fd, buf, filled, vb, v * vb);
        if (n !== vb) throw new Error(`vector slot ${v} could not be read from ${prev.file}`);
      } else {
        if (v.length !== dim) throw new Error(`vector has ${v.length} values, contract expects ${dim}`);
        Buffer.from(v.buffer, v.byteOffset, v.byteLength).copy(buf, filled);
      }
      filled += vb;
      if (filled === buf.length) flush();
    }
    if (filled) flush();
  } finally { closeSync(fd); }
  const want = (base + sink.length) * vb;
  const got = statSync(dst).size;
  if (got !== want) throw new Error(`vector sidecar written as ${got} bytes, expected ${want}`);
  // A clone keeps its source's timestamps; this file is new, and the sidecar sweep ages files by mtime.
  try { const now = new Date(); utimesSync(dst, now, now); } catch (_) { /* best effort */ }
  return how;
}

export async function buildIndex({ force = false, dir = rootsForCorpus('curated'), out = indexPath(),
  allowEmpty = false, allowShrink = false, compactAbove = null } = {}) {
  let prevSidecar = null;
  try {
    return await buildIndexInner({ force, dir, out, allowEmpty, allowShrink, compactAbove,
      holdSidecar: (sc) => { prevSidecar = sc; } });
  } finally {
    if (prevSidecar) { try { closeSync(prevSidecar.fd); } catch (_) { /* best effort */ } }
  }
}

async function buildIndexInner({ force, dir, out, allowEmpty, allowShrink, compactAbove, holdSidecar }) {
  const t0 = Date.now();
  if (isFailedClosed()) {
    throw new Error('secrets-exclude.json unreadable — refusing to index (fail closed)');
  }

  // 🟥 GUARD 1 — AN EMPTY ROOT LIST IS NOT AN INSTRUCTION TO ERASE THE INDEX.
  //
  // This is not hypothetical. On 2026-09-01 a caller passed `rootsForScope('handoff')`, which
  // returns [] whenever MEMORY_HANDOFF_DIRS is unset (DEFAULT_HANDOFF_DIRS is empty by design,
  // so the library ships no one person's directories). buildIndex accepted it, indexed nothing,
  // and atomically renamed a 0-document index over a live one holding 147 documents. It reported
  //     index built: 0 files, 0 chunks, 3.33s, 0.00 MB, dense=true
  // which is indistinguishable from a successful build — `dense=true` on an index with no
  // vectors, and no error anywhere. The data came back only because MEMORY_HANDOFF_DIRS happened
  // to be recoverable from a Claude config file.
  //
  // There is no legitimate call that means "index nothing, and overwrite what is there".
  const rootList = Array.isArray(dir) ? dir : [dir].filter(Boolean);
  if (!rootList.length && !allowEmpty) {
    throw new Error(
      `refusing to build ${out} from an EMPTY root list — that would replace the existing index with nothing. ` +
      'A corpus name whose roots are unconfigured resolves to [] (handoff needs MEMORY_HANDOFF_DIRS; ' +
      'library categories need their directory to exist). Configure the roots, or pass allowEmpty:true ' +
      'if an empty index is genuinely what you want.');
  }

  // 🟥 STAT THE SOURCE BEFORE READING IT, NOT AFTER WRITING THE INDEX.
  //
  // This digest is the claim "the index on disk matches this file listing". Computing it AFTER the
  // build would stamp the state of the folder at the END of a 14-second rebuild, which includes
  // edits this index does NOT contain — and a later check comparing against it would find them
  // equal and skip the rebuild that would have picked them up. Silently losing a memory is the
  // failure mode; a redundant rebuild is not. So take it here, before loadCorpus reads anything,
  // and be wrong only in the safe direction.
  const sourceListing = sourceListingOf(dir);

  memTrace('start');
  const { docs, excluded, skipped } = loadCorpus(dir);
  memTrace('corpus loaded');
  // ONE LINE, NAMING THEM (MEM-56). An empty file in a store is either a writer that died between
  // create and write or a stray `touch`; either way the build that walked past it says so.
  if (skipped?.empty) {
    warn(`${skipped.empty} file(s) in this corpus hold no content at all and are NOT indexed: ` +
      skipped.names.join(', ') + (skipped.empty > skipped.names.length ? `, …and ${skipped.empty - skipped.names.length} more` : '') +
      '. They used to become zero-chunk documents that inflated docCount and named themselves nowhere.');
  }

  // 🟥 GUARD 2 — a build that finds NOTHING where there was SOMETHING is a configuration
  // accident, not a corpus that emptied itself. Roots can exist and still yield no documents:
  // a directory renamed, a volume not mounted, a filter that matched everything. Cheap header
  // read, so it costs nothing on the 56 MB index it most needs to protect.
  const prevCount = previousDocCount(out);
  if (docs.length === 0 && prevCount > 0 && !allowShrink) {
    throw new Error(
      `refusing to overwrite ${out}: it holds ${prevCount} document(s) and this build found 0. ` +
      `Roots checked: ${rootList.map((r) => (typeof r === 'string' ? r : r.dir)).join(', ') || '(none)'}. ` +
      'That is almost always a path that moved or a drive that is not mounted. ' +
      'Pass allowShrink:true if the corpus really is empty now.');
  }
  // A large drop is suspicious but legitimate often enough (a real cleanup) that refusing it
  // would train people to pass the flag by reflex, which is how a guard stops guarding.
  if (prevCount > 0 && docs.length > 0 && docs.length < prevCount / 2) {
    warn(`index ${out}: document count is dropping ${prevCount} -> ${docs.length}. ` +
      'Proceeding — but if that is not deliberate, stop and check the roots before this is committed.');
  }
  const corpusHash = corpusHashOf(docs);

  // Reuse vectors for files whose mtime+hash are unchanged.
  // Slot reuse needs a sidecar WRITER (a format-2 file must never be handed slot numbers); the lazy cache
  // and the chunk-level reuse below help either format.
  const incremental = !force && incrementalIndexEnabled();
  let prev = null, prevSidecar = null;
  if (incremental && vecSidecarEnabled()) {
    const r = readIndexForReuse(out);
    if (r) { prev = r.raw; prevSidecar = r.sidecar; holdSidecar(prevSidecar); }
  } else if (!force) {
    prev = readIndexRaw(out);
  }
  const prevOk = prev && validateHeader(prev.header).length === 0;
  memTrace('previous index parsed');
  // Slot numbers mean something only beside the sidecar that holds them, under the SAME contract.
  if (!prevOk) prevSidecar = null;

  // ---- VANISH REPORT — SHADOW ONLY ---------------------------------------
  //
  // The second net under a lost memory, at a different moment: commit-memories catches a
  // deletion when it is committed, this catches it when the index is rebuilt. Both exist
  // because the loss is otherwise silent — an index simply comes back smaller.
  //
  // It REPORTS AND NOTHING ELSE. No refusal, no restore, no effect on what is written; the
  // guards above already refuse the catastrophic shapes. This one names individual documents,
  // which is the case those cannot see.
  //
  // Deliberately only on the incremental path: `prev` is already parsed there, so the report
  // is free. On a --force build the previous index is not read at all, and parsing a 56 MB
  // file purely to diff names would cost more than the observation is worth — that path is
  // covered by the zero-document guard above instead.
  if (prevOk && !['0', 'false', 'off'].includes(String(process.env.MEMORY_VANISH_REPORT || '').toLowerCase())) {
    try {
      const now = new Set(docs.map((d) => d.name));
      const gone = (prev.docs || []).map((d) => d.name).filter((n) => n && !now.has(n));
      if (gone.length) {
        warn(`${gone.length} document(s) present in the last index are GONE from the corpus: ` +
          gone.slice(0, 15).join(', ') + (gone.length > 15 ? `, …and ${gone.length - 15} more` : '') +
          '. If that was not deliberate, stop before this index is written over the old one — ' +
          'the memory folder is version-controlled (npm run memories-status).');
          // 🟥 AND WRITE IT DOWN. warn() is console.error, and this runs inside auto-ingest, whose
          // stderr the hook host inherits and keeps nowhere. So the report existed only as a line
          // nobody would ever read — MEM-23 recorded it as "no log exists; it cannot graduate
          // against a bar it cannot feed", and that was right.
          //
          // The point of this report is to be readable AFTER the fact: "when did those memories
          // disappear" is a question asked days later, when any console is long gone. Append-only
          // JSONL, the same shape as store/.ingest-runs.jsonl, which works.
          //
          // Fail-open deliberately: an observation that cannot be written must never fail a build.
          try {
            appendFileSync(process.env.MEMORY_VANISH_LOG || join(dirname(out), '.vanish-report.jsonl'),
              JSON.stringify({ at: new Date().toISOString(), index: out, vanished: gone.length,
                names: gone.slice(0, 200), previousDocs: (prev.docs || []).length,
                currentDocs: docs.length }) + '\n');
          } catch (_) { /* a sink that cannot be written must not stop the build */ }
      }
    } catch (_) { /* an observation must never be able to fail a build */ }
  }
  const reusable = new Map();
  if (prevOk) {
    // 🟥 KEYED BY NAME, NOT FILE. `file` was a safe key only while every file
    // produced exactly ONE document. Section children share their parent's file,
    // so a file key made all 138 collide with the parent's cached entry -- and
    // because they also inherited its hash and mtimeMs, the guard below passed
    // and each child was handed the parent's 517 chunks, vectors included. The
    // index then blew past V8's maximum string length and JSON.stringify threw
    // `RangeError: Invalid string length`.
    // Names are unique (lib/corpus.js warns on duplicates, and section children
    // disambiguate their slugs), so this is the identity that was always meant.
    for (const d of prev.docs || []) {
      if (d.hash && Array.isArray(d.chunks)) reusable.set(d.name, d);
    }
  } else if (prev) {
    warn('previous index header does not match the current contract — re-embedding everything');
  }

  const dense = await embeddingsAvailable();

  // 🟥 HARD RULE (Daniel, 2026-08-30): ONLY THE CORRECT MODEL INDEXES.
  // "make sure that if the right model is down, that some lesser model does not index.
  //  I rather just wait to index if the good model is down."
  //
  // The model is LOCAL, but local is not the same as cannot-fail. lib/embed.js caches its
  // disabledReason for the LIFE OF THE PROCESS, so one transient failure at startup makes
  // every later rebuild in that process BM25-only. Other real causes: a Node upgrade or
  // npm install breaking the native binding (the sharp/onnxruntime class), a missing
  // .model-cache falling back to a network fetch, memory pressure at load.
  //
  // What a degraded rebuild costs: a STALE dense index still has correct vectors for
  // everything except the handful of changed files. A BM25-only rebuild throws away
  // semantic matching for the ENTIRE corpus — and overwrites the vectors that proved it.
  // So: refuse, leave the existing index serving, and wait. There is deliberately NO env
  // override; an escape hatch is how "temporarily" becomes permanent.
  //
  // freshness.js already refuses this for the inline path; this is the same rule for the
  // deliberate one (npm run index, memory({action:"index"}), the Stop hook, dream).
  if (!dense) {
    throw new Error(
      `REFUSING TO INDEX: the embedding model is unavailable — ${embeddingsDisabledReason() || 'reason unknown'}\n` +
      `  Nothing was written. Any existing index at ${out} is UNCHANGED and still serving.\n` +
      `  A stale dense index beats a fresh keyword-only one, so this waits for the model.\n` +
      `  Fix: ensure .model-cache holds ${EMBEDDING.model} and that onnxruntime/sharp load, then re-run.`);
  }

  // ...and it must be the model this index CLAIMS, not merely some embedder. The header
  // records model + dim; a vector of the wrong width means the running embedder is not the
  // one the contract names, which would silently poison every comparison in the index.
  {
    const probe = await embedQuery('dimension check');
    if (!probe || probe.length !== EMBEDDING.dim) {
      throw new Error(
        `REFUSING TO INDEX: the live embedder returned ${probe ? probe.length : 'no'} dimensions, ` +
        `but the contract declares ${EMBEDDING.dim} for ${EMBEDDING.model}.\n` +
        `  Nothing was written; the existing index is UNCHANGED.\n` +
        `  Mixing vector widths or models makes every similarity in the index meaningless.`);
    }
  }

  // Vectors keyed by the TEXT they encode, so a rebuild costs only what actually
  // changed and an interrupt keeps what it computed. Flushed every
  // CACHE_FLUSH_EVERY newly embedded documents — the checkpointing this build
  // never had.
  // MEM-128: lazily, and only for a big batch (see the INCREMENTAL CAPTURE note above).
  const lazyCache = incremental && prevOk;
  let vcache = lazyCache ? null : loadCache();
  let leftToEmbed = 0;
  const CACHE_FLUSH_EVERY = Number(process.env.MEMORY_CACHE_FLUSH_EVERY ?? 50);
  let sinceFlush = 0;

  let reused = 0, embedded = 0, chunkCount = 0, chunksReusedFromPrev = 0, textsEmbedded = 0;
  const outDocs = [];

  let truncatedDocs = 0;
  // 🟥 ONE DOCUMENT MUST NEVER WEDGE THE WHOLE INDEX (MEM-91). From 2026-09-18 20:49 to 09-22 a
  // single store file made every build throw, and every capture run for four days wrote its
  // exchanges and then refused the index — 1,122 `failed` rows, four days of conversations on disk
  // and unsearchable. A document that fails on its own is left out BY NAME (in `excluded`, where
  // lib/freshness.js already looks, so it is not re-judged as "added" on every query) and the
  // other N are written. Two limits keep that honest: an EMBED failure is systemic (the model or
  // the runtime, never the document) and still refuses the build — consistent with the model
  // guard above; and past a small cap the build refuses too, because "most documents failed" is a
  // broken build, not a few broken documents.
  const failedDocs = [];
  const failCap = Math.max(3, Math.ceil(docs.length * 0.01));
  for (const d of docs) {
    let stage = 'chunk';
    try {
    const before = reusable.get(d.name);
    let chunks, summaryVec, chunksTruncated = null;
    if (before && before.hash === d.hash && before.mtimeMs === d.mtimeMs && before.chunks.length) {
      chunks = before.chunks;
      summaryVec = before.summaryVec ?? null;
      // Carried, or the stamp would vanish on the first rebuild that reused the document and a
      // reader would be told the whole body was embedded when it was not.
      chunksTruncated = before.chunksTruncated || null;
      reused++;
    } else {
      const { chunks: texts, total: wouldBe, truncated: capped } = chunkBodyDetailed(d.body);
      if (capped) {
        chunksTruncated = { kept: texts.length, total: wouldBe };
        truncatedDocs++;
        // ONE LINE PER TRUNCATED DOCUMENT, naming the file and the arithmetic. The existing
        // "biggest file" warning fires only when one document dominates an index; this one fires
        // whenever a single document was actually cut, which is the thing an author can act on.
        warn(`${d.name}: ${wouldBe} chunks is over the per-document cap of ${texts.length} ` +
          `(MEMORY_MAX_CHUNKS_PER_DOC) — the first ${texts.length} are indexed and embedded, the rest of the ` +
          'body is not. The document stays findable and get() still returns all of it; raise the cap, ' +
          'or split the file, if the tail needs to be searchable.');
      }
      // A doc-level "what is this memory about" vector, embedded alongside the
      // body chunks. Without it, max-over-chunks quietly favours long runbooks:
      // 60 chunks get 60 chances to score, a 3-line standing rule gets one.
      const summaryText = `${d.name.replace(/[-_]/g, ' ')}. ${d.description}`;
      let vecs = null, sVec = null;
      if (dense) {
        // Ask the cache first and embed only what it lacks. A frontmatter-only
        // edit changes the FILE hash (so the doc lands here) while every chunk
        // TEXT is identical — all cache hits, costing nothing. That case took
        // 43.8 minutes before this existed.
        const wanted = [summaryText, ...texts];
        // MEM-128: this document's OWN previous record first — a vector is a pure function of its text,
        // so an unchanged chunk of a changed file keeps its vector (as a slot, when the old sidecar is
        // held). Only an UNREDACTED stored text is a faithful copy of the text that was embedded.
        let known = wanted.map(() => null);
        if (lazyCache && before) {
          const byText = new Map();
          for (const c of before.chunks || []) {
            if (c && c.vec != null && typeof c.text === 'string' && !c.text.includes('[REDACTED')) byText.set(c.text, c.vec);
          }
          const prevSummary = `${String(before.name || '').replace(/[-_]/g, ' ')}. ${before.description}`;
          if (before.summaryVec != null && prevSummary === summaryText && !prevSummary.includes('[REDACTED')) known[0] = before.summaryVec;
          for (let i = 1; i < wanted.length; i++) {
            const v = byText.get(wanted[i]);
            if (v != null) { known[i] = v; chunksReusedFromPrev++; }
          }
        }
        let missingIdx = known.map((v, i) => (v != null ? -1 : i)).filter((i) => i >= 0);
        if (!vcache && missingIdx.length && leftToEmbed + missingIdx.length > CACHE_LAZY_MIN()) {
          log(`more than ${CACHE_LAZY_MIN()} texts to embed in this build — loading the vector cache`);
          vcache = loadCache();
        }
        if (vcache) {
          for (const i of missingIdx) known[i] = cacheGet(vcache, wanted[i]);
          missingIdx = known.map((v, i) => (v != null ? -1 : i)).filter((i) => i >= 0);
        }
        if (missingIdx.length) {
          stage = 'embed';
          const fresh = await embedPassages(missingIdx.map((i) => wanted[i]));   // PASSAGES: no prefix.
          stage = 'assemble';
          if (fresh) {
            leftToEmbed += missingIdx.length;
            textsEmbedded += missingIdx.length;
            missingIdx.forEach((wIdx, k) => { known[wIdx] = fresh[k]; if (vcache) cacheSet(vcache, wanted[wIdx], fresh[k]); });
          }
        }
        if (known[0] != null) { sVec = known[0]; vecs = known.slice(1); }
      }
      summaryVec = sVec;
      chunks = texts.map((text, i) => ({
        text: guard(text, 'index-chunk'),           // pattern guard, index time
        vec: vecs ? vecs[i] : null
      }));
      if (texts.length) embedded++;
      if (vcache && ++sinceFlush >= CACHE_FLUSH_EVERY) { flushCache(vcache); sinceFlush = 0; }
    }
    stage = 'assemble';

    const rec = {
      name: d.name,
      file: d.file,
      // The absolute path, so a search hit can name WHERE it came from. That is
      // the whole provenance story for a handoff document, whose file id is a
      // namespaced basename and whose folder is the thing worth knowing.
      sourcePath: d.path || null,
      readOnly: !!d.readOnly,
      description: guard(d.description, 'index-description'),
      descriptionSynthesised: d.descriptionSynthesised,
      // PHASE B -- carried so a section hit can name its parent, and so the
      // long-document correction can recognise a child at scoring time. The
      // first version of this relied on `parentName` being present at search
      // time; it is not, because this list is what survives into the index,
      // and the correction silently never fired.
      parentName: d.parentName,
      heading: d.heading,
      isSectionParent: d.isSectionParent,
      hasFrontmatter: d.hasFrontmatter,
      type: d.type,
      tier: d.tier,
      root: d.root || null,
      sessionId: d.sessionId || null,
      account: d.account || null,
      project: d.project || null,
      sessionTitle: d.sessionTitle || null,
      ts: d.ts || null,
      // STILL BEING WRITTEN WHEN CAPTURED. Same class of loss as modifiedSource below:
      // lib/corpus.js:318 has parsed `metadata.inFlight` since it was introduced, and this
      // projection dropped it — so `latest`'s inFlight row flag and `sessions`' lastInFlight
      // could only ever fire for a file read DIRECTLY from the store (lib/unindexed.js), never
      // for one that had been indexed. Found by a (a76) fixture whose in-flight exchange came
      // back unflagged the moment the index caught up with it.
      inFlight: d.inFlight === true,
      inMemoryIndex: d.inMemoryIndex,
      // PHASE 3a (dark) — probe fields survive into the index so probe_status
      // and the sweep can enumerate configured probes without re-reading the
      // corpus. Verdicts NEVER live here; they live in the sidecar.
      ...(d.appliesTo ? { appliesTo: d.appliesTo } : {}),   // MEM-120: only on rules, so every other record is unchanged
      probe: d.probe || null,
      probeExpected: d.probeExpected ?? null,
      asOf: d.asOf || null,
      validUntil: d.validUntil || null,
      modified: d.modified,
      // WHERE `modified` CAME FROM. lib/corpus.js has carried this since the 2026-08-19
      // backfill and the index dropped it, so every reader saw a date with no provenance and
      // corpusClock() could only call the curated corpus 'mtime'. A recorded metadata.modified
      // with a declared source is a weaker claim than a captured `ts` and a much stronger one
      // than a file mtime; that difference is only sayable if the field survives the build.
      modifiedSource: d.modifiedSource ?? null,
      mtimeMs: d.mtimeMs,
      size: d.size,
      hash: d.hash,
      headings: d.headings.map((h) => guard(h, 'index-heading')),
      // Phase 4b: key facts must survive into the index, or a built index
      // silently loses the field the sidecar supplied.
      ...(d.keyFacts && d.keyFacts.length ? { keyFacts: d.keyFacts.map((f) => guard(f, 'index-key-fact')) } : {}),
      links: d.links,
      backlinks: d.backlinks,
      scrubbedSections: d.scrubbedSections,
      // ONLY WHEN IT HAPPENED (MEM-52). Absent on every document under the cap, so an index over a
      // corpus nothing truncates is byte-for-byte what it was before this field existed.
      ...(chunksTruncated ? { chunksTruncated } : {}),
      summaryVec,
      chunks
    };
    stage = 'guard';
    if (DOC_HOOK) DOC_HOOK(d, rec);
    // 🟥 GUARD THE RECORD, FIELD BY FIELD — NEVER THE SERIALIZED FILE (MEM-91).
    //
    // Until 2026-09-22 the "belt and braces" sweep below ran the credential regexes over the WHOLE
    // serialized index as one string. `url-embedded-credential` then matched ACROSS FIELDS: one
    // exchange's description ended `chrome://extensions.`, no whitespace followed until the
    // `"account":"…@…"` field five fields later, and the regex read
    //     chrome://extensions.","descriptionSynthesised":false,…,"account":"someone@
    // as scheme://user:password@ — deleted six fields, broke the JSON, and the build threw on every
    // run for four days. Per-field guarding could never see it: `://` was in one field and `@` in
    // another. guardValue walks the record and guards each STRING on its own, so a pattern sees
    // exactly one field's text; typed arrays (the vectors, Float32Array on every path here — reused
    // via hydrateIndex, cached via toVec, fresh via new Float32Array) pass through by reference and
    // are never scanned, so the base64 clipping the old sweep had to defend against cannot happen.
    // Idempotent on the fields guarded above (patterns skip an existing [REDACTED:…] marker), and
    // it now also covers the fields that were never guarded: sessionTitle, name, parentName,
    // heading, sourcePath, links.
    const safe = guardValue(rec, 'index-file');
    // A NAME THAT MATCHED A CREDENTIAL PATTERN is an existing exposure (e.g. `sk-learn-…` looks like
    // a prefixed API key), not something this change introduced: the redacted `file` no longer
    // matches the file on disk, so lib/freshness.js reports it as `added` on every query. Say so.
    if (safe.name !== rec.name || safe.file !== rec.file) {
      warn(`doc ${rec.file}: its NAME or FILE matched a credential pattern and was redacted in the index — ` +
        'it will read as stale on every query until the file is renamed');
    }
    outDocs.push(safe);
    chunkCount += rec.chunks.length;
    } catch (e) {
      // An embedding failure is the MODEL or the RUNTIME, never this document: dropping documents
      // whenever the model hiccups would make an outage look like a corpus that quietly shrank, and
      // their mtimes would be older than the new builtAt, so freshness would never retry them.
      if (stage === 'embed') throw e;
      const msg = String(e && e.message || e).slice(0, 200);
      failedDocs.push({ name: d.name, file: d.file, stage, error: msg });
      warn(`doc ${d.name} (${d.file}): ${stage} — ${msg}. NOT in this index; the other ${docs.length - 1} are written.`);
      if (failedDocs.length > failCap) {
        throw new Error(`refusing to write ${out}: ${failedDocs.length} documents failed (cap ${failCap}); ` +
          `first: ${failedDocs[0].name} (${failedDocs[0].stage}: ${failedDocs[0].error}). The existing index is UNCHANGED.`);
      }
    }
  }

  memTrace('documents assembled');
  if (vcache) {
    flushCache(vcache);   // MEM-116: only when something was added (it used to rewrite all 190 MB on every build)
    log(`vector cache: ${vcache.hits} hits, ${vcache.misses} embedded, ${vcache.vectors.size} stored`);
  } else {
    log(`vector cache not loaded (incremental build): ${chunksReusedFromPrev} chunk vector(s) reused from changed documents' own records, ${textsEmbedded} text(s) embedded`);
  }

  // The documents this build left out, NAMED, beside the ones the corpus loader excluded — same
  // list, same shape, because lib/freshness.js reads `excluded` to decide what it need not
  // re-judge. `excluded` comes from the memoised loadCorpus; never push into it, build a copy.
  const excludedOut = failedDocs.length
    ? [...excluded, ...failedDocs.map((f) => ({ file: f.file, name: f.name, reason: `index-build-failed (${f.stage}): ${f.error}` }))]
    : excluded;

  // Fail closed at the END too: a config made unreadable MID-build would have turned guard() into a
  // no-op for the documents after it, and the check at the top of this function cannot see that.
  if (isFailedClosed()) throw new Error('secrets-exclude.json became unreadable during the build — refusing to write (fail closed)');

  // `header` stays the FIRST key: indexHeaderOnDisk reads the header out of the first 4 KB.
  const sidecar = vecSidecarEnabled();
  const payload = guardValue({
    header: expectedHeader(corpusHash, chunkCount, outDocs.length, sourceListing, skipped, failedDocs.length,
      sidecar ? INDEX_FORMAT_VERSION_SIDECAR : INDEX_FORMAT_VERSION),
    denseEnabled: dense,
    excluded: excludedOut
  }, 'index-file');
  payload.docs = outDocs;                                  // every record already guarded above

  // vecReplacer, ALWAYS: a bare JSON.stringify turns a Float32Array into {"0":0.12,...} —
  // valid JSON, no error, and the next load finds no vectors and silently drops to BM25-only.
  // Nothing rewrites this string afterwards, so it is valid JSON by construction — no reparse.
  //
  // FORMAT 3 (MEM-115): the vectors go to ONE binary sidecar, written and renamed into place BEFORE the JSON that names
  // it, under a name of its own (`<index>.<stamp>.f32`). A reader therefore never pairs an index with a sidecar that is
  // not its own: the old JSON keeps naming the old sidecar until the rename, and old sidecars are swept only once they
  // are 10 minutes old (a reader opens the sidecar milliseconds after the JSON).
  // MEM-128: the JSON is STREAMED to its temp file one document at a time (writeJsonStreamed) instead of built as one
  // 66 MB string first — measured on the author's store, that string was the build's largest single step (+264 MB RSS,
  // 463 -> 727 MB). Same bytes either way (tested); MEMORY_INDEX_STREAM_WRITE=0 builds the one string as before.
  // With streaming the sink fills WHILE the JSON temp is written, so the sidecar is written after it — still renamed
  // into place BEFORE the JSON that names it (the invariant above).
  const streamWrite = process.env.MEMORY_INDEX_STREAM_WRITE !== '0';
  let json = null;
  let replacer = vecReplacer;
  let afterJson = null;
  let sidecarName = null;
  let sidecarMode = null, sidecarAppended = 0, sidecarDeadSlots = 0, sidecarOldBytes = null;
  if (sidecar) {
    const sink = [];
    payload.vectors = null;                                   // reserved here so the key precedes `docs`
    const docsOut = payload.docs; delete payload.docs;
    payload.docs = docsOut;
    // MEM-128: APPEND when the old sidecar is held and few of its slots have died; otherwise REWRITE,
    // compacted and streamed. Either way a vector field ends up a slot number into the NEW file.
    let live = null;
    if (prevSidecar) {
      live = new Set();
      for (const d of outDocs) {
        if (typeof d.summaryVec === 'number') live.add(d.summaryVec);
        for (const c of d.chunks || []) if (typeof c.vec === 'number') live.add(c.vec);
      }
      sidecarDeadSlots = prevSidecar.count - live.size;
    }
    const ratio = compactAbove ?? SIDECAR_COMPACT_RATIO();
    const append = !!prevSidecar && process.env.MEMORY_SIDECAR_APPEND !== '0' && prevSidecar.count > 0 &&
      sidecarDeadSlots <= ratio * prevSidecar.count;
    const base = append ? prevSidecar.count : 0;
    // The sidecar's size is known BEFORE serialising (fresh vectors by occurrence, plus — when rewriting —
    // each distinct old slot once), so its entry goes into the payload now and the 66 MB JSON string is
    // built once, instead of built and then copied by a .replace() to insert it.
    let fresh = 0;
    const oldSlots = new Set();
    for (const d of outDocs) {
      for (const v of [d.summaryVec, ...(d.chunks || []).map((c) => c.vec)]) {
        if (isVec(v)) fresh++;
        else if (typeof v === 'number') oldSlots.add(v);
      }
    }
    const count = base + fresh + (append ? 0 : oldSlots.size);
    sidecarName = `${basename(out)}.${Date.now().toString(36)}${process.pid.toString(36)}.f32`;
    payload.vectors = { file: sidecarName, count, dim: EMBEDDING.dim, bytes: count * EMBEDDING.dim * 4 };
    const docsOut2 = payload.docs; delete payload.docs; payload.docs = docsOut2;   // `vectors` stays before `docs`
    const remap = new Map();
    replacer = (key, value) => {
      if (isVec(value)) {
        if (value.length !== EMBEDDING.dim) throw new Error(`vector has ${value.length} values, contract expects ${EMBEDDING.dim}`);
        sink.push(value);
        return base + sink.length - 1;
      }
      if ((key === 'vec' || key === 'summaryVec') && typeof value === 'number') {
        if (!prevSidecar) throw new Error(`vector slot ${value} with no previous sidecar held`);
        if (append) return value;                              // the clone holds it at the same slot
        let n = remap.get(value);
        if (n === undefined) { n = sink.length; sink.push(value); remap.set(value, n); }
        return n;
      }
      return value;
    };
    afterJson = () => {
      if (base + sink.length !== count) throw new Error(`vector sidecar: ${base + sink.length} vectors serialised, ${count} counted`);
      try { mkdirSync(dirname(out), { recursive: true }); } catch (_) { /* the write below reports it */ }
      const tmpVec = join(dirname(out), `${sidecarName}.${process.pid}.tmp`);
      let how;
      try { how = writeSidecarFile(tmpVec, sink, { prev: prevSidecar, base }); }
      catch (e) { try { unlinkSync(tmpVec); } catch (_) { /* best effort */ } throw e; }
      renameSync(tmpVec, join(dirname(out), sidecarName));
      sidecarMode = append ? `append (${how})` : 'rewrite';
      sidecarAppended = append ? sink.length : 0;
      sidecarOldBytes = prevSidecar ? prevSidecar.bytes : null;
    };
  }
  if (!streamWrite) {
    json = JSON.stringify(payload, replacer);
    if (afterJson) afterJson();
    memTrace('serialized');
  }
  // ATOMIC WRITE. Two Claude sessions can end at the same moment, both firing
  // the SessionEnd ingest hook, and this file is 120 MB — a direct write to the
  // final path lets a reader observe a half-written index, which parses as
  // garbage and gets refused. rename(2) is atomic within a filesystem, so a
  // reader sees either the whole old index or the whole new one, never a seam.
  // The temp name carries the pid so two writers cannot share a scratch file.
  // CREATE THE INDEX'S DIRECTORY. A library category's index lives wherever
  // MEMORY_LIBRARY_INDEX_DIR points, and that directory does not exist until something makes it
  // — so `import` into a new category succeeded, told the caller to build the index, and the
  // build then failed on ENOENT for a directory the caller had configured on purpose. Making it
  // is not a guess about intent; refusing to make it was.
  try { mkdirSync(dirname(out), { recursive: true }); } catch (_) { /* the write below reports it */ }
  const tmpOut = `${out}.${process.pid}.tmp`;
  // SWEEP TEMPS STRANDED BY A CRASH. writeFileSync below is the only moment this temp exists —
  // measured at 53 ms for the 67 MB staging index — but a process killed inside that window
  // (Claude Desktop quitting mid-build is the realistic case) leaves an index-sized file behind
  // with a pid in its name that nothing will ever revisit. Silent disk growth, never a
  // correctness problem: nothing in this codebase reads *.tmp.
  //
  // Swept by AGE, deliberately, not by pid liveness. A live writer's temp is milliseconds old,
  // so an hour of margin cannot race one; pids meanwhile get recycled and mean nothing at all
  // across machines sharing a directory. Best effort throughout — a sweep that cannot read the
  // directory must never stop the build that was actually asked for.
  try {
    const dir = dirname(out), stem = `${basename(out)}.`;
    const cutoff = Date.now() - 3600_000;
    for (const f of readdirSync(dir)) {
      if (!f.startsWith(stem) || !f.endsWith('.tmp') || f === basename(tmpOut)) continue;
      if (!/^\d+\.tmp$/.test(f.slice(stem.length))) continue;   // only `<index>.<pid>.tmp`
      try { if (statSync(join(dir, f)).mtimeMs < cutoff) unlinkSync(join(dir, f)); } catch (_) { /* best effort */ }
    }
  } catch (_) { /* a sweep that fails leaves the build untouched */ }
  // A FAILURE HERE IS A SETUP PROBLEM, NOT A BUG, and it should read like one. Pointing
  // MEMORY_INDEX somewhere unwritable produced a raw EACCES stack trace out of node:fs, which
  // tells a newcomer nothing about what they did or how to fix it. The cause is almost always
  // the directory, so name it and say what to do.
  try {
    if (json !== null) writeFileSync(tmpOut, json, 'utf8');
    else { writeJsonStreamed(tmpOut, payload, replacer); memTrace('serialized'); }
  } catch (e) {
    if (json === null) { try { unlinkSync(tmpOut); } catch (_) { /* never created */ } }
    if (!e || !e.code) throw e;                    // a serialising error (bad vector), not a setup problem
    const why = e && e.code === 'EACCES' ? 'no permission to write there'
      : e && e.code === 'ENOSPC' ? 'the disk is full'
      : e && e.code === 'ENOENT' ? 'that directory does not exist'
      : e && e.message;
    const err = new Error(
      `cannot write the index to ${out} — ${why}. ` +
      'Point MEMORY_INDEX at a writable path (or fix the permissions on that directory). ' +
      'The corpus itself was not touched.');
    err.cause = e;
    throw err;
  }
  if (json === null && afterJson) {
    try { afterJson(); } catch (e) { try { unlinkSync(tmpOut); } catch (_) { /* best effort */ } throw e; }
  }
  try {
    renameSync(tmpOut, out);
  } catch (e) {
    try { unlinkSync(tmpOut); } catch (_) { /* best effort */ }
    if (sidecarName) { try { unlinkSync(join(dirname(out), sidecarName)); } catch (_) { /* best effort */ } }
    throw e;
  }
  sweepSidecars(out, sidecarName);
  memTrace('written');

  // 🟥 A CONFIGURED ROOT THAT DOES NOT EXIST IS A MISCONFIGURATION, NOT AN EMPTY CORPUS.
  //
  // lib/corpus.js resolves each root with realpathSync and `continue`s when that throws, so a typo
  // in `memoryDir` produced a completely silent, successful, EMPTY index: `files indexed: 0`,
  // exit 0, and -- measured -- ZERO occurrences of "not exist", "missing", "ENOENT", "warn" or
  // "error" anywhere in the output. A user who mistypes their path gets a green build and an empty
  // memory with nothing to pull on.
  //
  // Recorded here rather than thrown: a fresh install legitimately has no store yet (see 021f481),
  // and throwing would turn that back into the stack trace that commit removed. The CALLER decides
  // -- scripts/build-index.js treats a missing root as a failure and an empty-but-present root as a
  // warning, which is the distinction that matters.
  const missingRoots = (Array.isArray(dir) ? dir : [dir])
    .map((r) => (typeof r === 'string' ? r : r && r.dir))
    .filter(Boolean)
    .filter((d) => !existsSync(d));

  const seconds = (Date.now() - t0) / 1000;
  const report = {
    indexPath: out,
    corpusDir: dir,
    missingRoots,
    filesIndexed: outDocs.length,
    filesExcluded: excludedOut.length,
    filesSkippedEmpty: skipped?.empty || 0,
    skipped: skipped?.empty ? skipped : null,
    excluded: excludedOut,
    // Documents this build left out because they FAILED (MEM-91) — named, with the stage and the
    // error, so a caller can tell "the corpus loader refused it" from "the build broke on it".
    filesFailed: failedDocs.length,
    failed: failedDocs.length ? failedDocs : null,
    filesReused: reused,
    filesEmbedded: embedded,
    // How many documents hit the per-document chunk cap (MEM-52). 0 on every corpus measured on
    // this machine; a non-zero number is the thing an author would want to see in the report.
    filesChunkTruncated: truncatedDocs,
    chunkCount,
    denseEnabled: dense,
    denseDisabledReason: dense ? null : embeddingsDisabledReason(),
    sectionsScrubbed: outDocs.filter((d) => d.scrubbedSections?.length)
      .map((d) => ({ file: d.file, sections: d.scrubbedSections })),
    buildSeconds: Number(seconds.toFixed(2)),
    indexBytes: statSync(out).size,
    corpusHash,
    // MEM-128 — how this build wrote its vectors, and what it avoided.
    incremental,
    vectorCacheLoaded: !!vcache,
    chunksReusedFromPrev,
    textsEmbedded,
    sidecarMode,
    sidecarAppended,
    sidecarDeadSlots,
    sidecarOldBytes
  };
  log(`index built: ${report.filesIndexed} files, ${report.chunkCount} chunks, ${report.buildSeconds}s, ${(report.indexBytes / 1e6).toFixed(2)} MB, dense=${dense}`);

  // NAME THE FILE THAT COST THE TIME. Dropping one large export into the notes folder is an
  // ordinary accident, and it is silent: measured, a single 4.6 MB file alongside twelve normal
  // notes produced 4,562 of 4,574 chunks, took the build from about a second to 163, and grew
  // the index from 0.2 MB to 43 MB — with nothing in the output pointing at it.
  //
  // It is NOT refused and NOT excluded. Retrieval handles it correctly (measured: 6/6 questions
  // still answered by the right note, and the giant never entered a top-3 it did not belong in),
  // so this is the user's corpus and their decision. What they were missing is which file to
  // decide ABOUT.
  const biggest = outDocs.map((d) => ({ name: d.name, n: (d.chunks || []).length }))
    .sort((a, b) => b.n - a.n)[0];
  if (biggest && chunkCount >= 200 && biggest.n / chunkCount >= 0.25) {
    warn(`${biggest.name} produced ${biggest.n} of ${chunkCount} chunks ` +
      `(${Math.round(100 * biggest.n / chunkCount)}% of this index, and most of the ${report.buildSeconds}s build). ` +
      'One very large file does this. Retrieval handles it — long documents are corrected for, and it ' +
      'stays findable — but if the rebuild time bothers you, that is the file to move out or split.');
  }
  return report;
}

// FORMAT 3 (MEM-115): the sidecar a parsed index names, as ONE Float32Array. Anything that does not match what the
// index says — missing, a different size, a different width — THROWS, so the caller reports the index corrupt and it is
// rebuilt; it must never load as an index without vectors.
function readSidecar(indexFile, meta) {
  if (!meta || typeof meta.file !== 'string' || meta.file.includes('/') || meta.file.includes('\\')) throw new Error('vector sidecar entry is malformed');
  if (meta.dim !== EMBEDDING.dim) throw new Error(`vector sidecar is ${meta.dim} wide, contract expects ${EMBEDDING.dim}`);
  const p = join(dirname(indexFile), meta.file);
  let b;
  try { b = readFileSync(p); } catch (e) { throw new Error(`vector sidecar ${meta.file} is missing (${e.code || e.message})`); }
  if (b.byteLength !== meta.count * meta.dim * 4 || b.byteLength !== meta.bytes) {
    throw new Error(`vector sidecar ${meta.file} is ${b.byteLength} bytes, the index expects ${meta.count * meta.dim * 4}`);
  }
  // Large reads are never pooled, so the offset is 0 and the view is free; copy if it ever is not 4-aligned.
  return b.byteOffset % 4 === 0 ? new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4)
    : new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

// Old sidecars of THIS index, other than the one just written, once they are 10 minutes old. Best effort: a sweep
// that fails leaves a file behind, never breaks the build. Also runs after a format-2 build, so switching the
// sidecar off cleans up after itself.
export const SIDECAR_SWEEP_AGE_MS = 10 * 60_000;
function sweepSidecars(out, keep, now = Date.now()) {
  try {
    const dir = dirname(out), stem = `${basename(out)}.`;
    for (const f of readdirSync(dir)) {
      if (!f.startsWith(stem) || f === keep) continue;
      if (!/^[0-9a-z]+\.f32(\.\d+\.tmp)?$/.test(f.slice(stem.length))) continue;
      try { if (now - statSync(join(dir, f)).mtimeMs >= SIDECAR_SWEEP_AGE_MS) unlinkSync(join(dir, f)); } catch (_) { /* best effort */ }
    }
  } catch (_) { /* best effort */ }
}

/** The parsed, hydrated index file (vectors as Float32Array, whatever the format) — for tools that read an index
 *  themselves (scripts/seed-vector-cache.js). null when it is missing or does not load. */
export function readIndexFile(path) { return readIndexRaw(path); }

function readIndexRaw(path) {
  if (!existsSync(path)) return null;
  try {
    // hydrateIndex converts EVERY vector to Float32Array. See lib/vec.js for why this is
    // the parse site and not loadIndex: the build-reuse path reads this same object.
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    return hydrateIndex(raw, raw && raw.vectors ? readSidecar(path, raw.vectors) : null);
  } catch (e) {
    warnUnreadable(path, e);
    return null;
  }
}

// NAME THE TRUNCATION, AND NAME THE FILE (MEM-51/MEM-59). "index file unreadable" next to a
// caller saying "no index file — run `npm run index`" sent the campaign-C tester looking for
// a missing file that was sitting right there at full path with 60% of its bytes.
function warnUnreadable(path, e) {
  const state = indexFileState(path);
  warn(state.exists && !state.whole
    ? `index file at ${path} exists but is TRUNCATED (${state.bytes} bytes on disk, and the file does not end in '}') — it does not parse (${e.message}) and will be rebuilt`
    : `index file at ${path} exists but is CORRUPT — it does not parse (${e.message}) and will be rebuilt`);
}

/**
 * Load the index for querying.
 * Never throws on a bad header: returns { dense:false, headerProblems:[...] }
 * so the caller can serve BM25-only and say why.
 */
export function loadIndex(path = indexPath()) {
  const raw = readIndexRaw(path);
  if (!raw) {
    // MISSING AND CORRUPT ARE DIFFERENT STATES AND THEY NEED DIFFERENT ADVICE (MEM-51, MEM-59).
    // `present:false` stays false either way — an index that will not parse cannot serve a query,
    // and every caller downstream is right to treat it as unusable. What changes is what is SAID,
    // and the `corrupt` flag callers can branch on: a corrupt file proves this corpus was indexable
    // a moment ago, which is what lets lib/freshness.js repair it without the first-build bound.
    const state = indexFileState(path);
    const corrupt = state.exists;
    return {
      present: false, dense: false, corrupt,
      indexFileState: state,
      headerProblems: [corrupt
        ? `the index file at ${path} exists but is unreadable (${state.whole ? 'corrupt' : 'truncated'}) — it will be rebuilt`
        : 'no index file — run `npm run index`'],
      docs: [], excluded: []
    };
  }

  const problems = validateHeader(raw.header);
  if (problems.length) {
    error(`INDEX HEADER REFUSED — dense retrieval disabled, BM25-only. Mismatches: ${problems.join('; ')}. Fix: npm run index -- --force`);
  }
  const dense = problems.length === 0 && raw.denseEnabled !== false &&
                (raw.docs || []).some((d) => d.chunks?.some((c) => isVec(c.vec)));

  return {
    present: true,
    dense,
    headerProblems: problems,
    header: raw.header,
    docs: raw.docs || [],
    excluded: raw.excluded || []
  };
}

/**
 * Build EVERY index: one per corpus, each into its own file.
 *
 * THREE now — curated, staging, handoff. Separate files mean separate BM25
 * statistics AND separate corpus-derived constants, which is the entire point:
 * blending staging cost MRR 0.826 -> 0.681, and blending the handoff documents
 * cost 0.8194 -> 0.7986 plus an absence verdict, purely by moving the p90 chunk
 * count the long-document correction is derived from. See lib/config.js.
 *
 * Returns one report per index built.
 */
export async function buildAllIndexes({ force = false } = {}) {
  const roots = memoryRoots();
  const reports = [];
  for (const name of CORPORA) {
    const dir = rootsForCorpus(name, roots);
    const out = indexPathForCorpus(name);
    if (!out) continue;                                   // that corpus is switched off
    if (name !== 'curated' && !dir.length) continue;      // curated always builds, even empty
    reports.push({ scope: name, ...(await buildIndex({ force, dir, out })) });
  }
  return reports;
}
