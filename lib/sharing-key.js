// lib/sharing-key.js — WHICH WINDOWS MAY SHARE ONE PROCESS (MEM-128 review, 2026-12-05).
//
// Two things share one process between Claude windows: the shared search process (MEM-125,
// lib/shared-search.js) and the shared MCP server (A9, bin/agentic-recall-connect). Both must give a
// window exactly the answers its own server would have given, so both are keyed on the SAME settings:
// this code (its real path and a stat stamp of its files), the node binary, the user's HOME, and every
// MEMORY_* / EMBED_* variable — with relative paths made absolute against THE WINDOW'S working folder
// first. Before this file the two keys disagreed (the connector's left out EMBED_* and HOME), and both
// keyed a relative MEMORY_DIR by its literal text while the shared process resolved it against its own
// folder: two projects with MEMORY_DIR=./memories shared one process that searched neither.
//
// MEMORY_QUERY_SOURCE (the label a query-log row carries) changes no answer. The search process gets it
// PER REQUEST, so it is not part of that key; the shared MCP server cannot (nc forwards bytes, not a
// window's environment), so for it the label IS part of the key: `includeQuerySource`.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CODE_ROOT } from './state-root.js';

/** Variables holding ONE path (resolved by lib/config.js and friends with path.resolve, i.e. against the cwd). */
export const PATH_VARS = new Set(['MEMORY_DIR', 'MEMORY_ROOT', 'MEMORY_OWN_STORE', 'MEMORY_INDEX', 'MEMORY_STAGING_INDEX',
  'MEMORY_HANDOFF_INDEX', 'MEMORY_PROJECTS_INDEX', 'MEMORY_LIBRARY_DIR', 'MEMORY_LIBRARY_INDEX_DIR', 'MEMORY_QUERY_LOG',
  'MEMORY_MARGIN_HISTORY', 'MEMORY_PROBE_RESULTS', 'MEMORY_MODEL_CACHE', 'MEMORY_VECTOR_CACHE', 'MEMORY_SECRETS_CONFIG',
  'MEMORY_SHARED_SEARCH_DIR', 'EMBED_HELPER_DIR']);
/** Variables holding a path.delimiter-separated LIST of paths. */
export const PATH_LIST_VARS = new Set(['MEMORY_EXTRA_PROJECT_DIRS', 'MEMORY_HANDOFF_DIRS']);
const OFF = /^(0|false|off)$/i;
const abs = (p, cwd) => (p && !OFF.test(p) && !path.isAbsolute(p) ? path.resolve(cwd, p) : p);

/** A copy of `env` with every relative path-valued setting made absolute against `cwd` (the window's folder). */
export function resolvedConfigEnv(env = process.env, cwd = process.cwd()) {
  const out = { ...env };
  for (const k of Object.keys(out)) {
    const v = out[k];
    if (typeof v !== 'string' || !v) continue;
    if (PATH_VARS.has(k)) out[k] = abs(v, cwd);
    else if (PATH_LIST_VARS.has(k)) out[k] = v.split(path.delimiter).map((p) => abs(p, cwd)).join(path.delimiter);
  }
  return out;
}

// The files whose change means "different code". Stat-only: cheap, and a changed copy of the code changes the key.
export function codeStamp(root = CODE_ROOT) {
  const parts = [];
  for (const rel of ['index.js', 'lib', 'tools', 'scripts/search-daemon.mjs', 'scripts/shared-server.mjs', 'package.json']) {
    const p = path.join(root, rel);
    let names = [];
    try { names = fs.statSync(p).isDirectory() ? fs.readdirSync(p).filter((n) => /\.(m?js|json)$/.test(n)).sort().map((n) => path.join(p, n)) : [p]; }
    catch (_) { continue; }
    for (const f of names) { try { const s = fs.statSync(f); parts.push(`${path.relative(root, f)}:${s.size}:${Math.round(s.mtimeMs)}`); } catch (_) {} }
  }
  return parts.join('|');
}

/** The settings that decide an answer, as sorted `NAME=value` lines (sharing settings themselves excluded). */
export function keyedSettings({ env = process.env, cwd = process.cwd(), includeQuerySource = false } = {}) {
  const e = resolvedConfigEnv(env, cwd);
  // MEMORY_SHARED_SEARCH*: how sharing works, not what an answer is — and the search process is started with two
  // extra of them, so keying on them made it refuse its own start.
  return Object.keys(e).filter((k) => /^(MEMORY_|EMBED_)/.test(k) && !/^MEMORY_SHARED_SEARCH/.test(k) &&
    (includeQuerySource || k !== 'MEMORY_QUERY_SOURCE')).sort().map((k) => `${k}=${e[k]}`);
}

/** The key: same code, same node, same HOME, same (resolved) MEMORY_* / EMBED_* settings → same key. 16 hex chars. */
export function sharingKey({ env = process.env, cwd = process.cwd(), includeQuerySource = false, root = CODE_ROOT } = {}) {
  let codeRoot = root; try { codeRoot = fs.realpathSync(root); } catch (_) {}
  const material = { codeRoot, stamp: codeStamp(root), node: process.version, execPath: process.execPath,
    home: env.HOME || env.USERPROFILE || '', env: keyedSettings({ env, cwd, includeQuerySource }) };
  return crypto.createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 16);
}
