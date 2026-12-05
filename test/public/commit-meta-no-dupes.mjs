// test/public/commit-meta-no-dupes.mjs — THE SESSION-COMMIT FIELDS ARE THE EXTRACTOR'S OWN (MEM-127, 2026-12-05)
//
// Measured 2026-12-05 on Daniel's store: MEM-117/118 added `sessionCommits`, `commitAttemptsFailed` and `commitRunsUnconfirmed`
// to the metadata block, but not to OWN_META, so every rewrite carried the old lines across as "metadata someone else added" AND
// wrote fresh ones: one more copy per capture (474 copies in one file, 116 files, 14,966 lines). Because the file then differed
// on every pass, every 5-minute walk rewrote 376 exchanges of one session and rebuilt the whole staging index (~800 MB jobs).
//
//   1. a capture writes each session-commit field once;
//   2. a second capture of the SAME transcript writes nothing ("wrote 0") and leaves every file byte-identical;
//   3. a file that already holds duplicated lines (the damage in the field) is repaired to one copy by the next capture.
//   CONTROL: a metadata line the extractor does NOT own (a person's note) is still carried across verbatim.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { cleanupSandbox } from './sandbox-cleanup.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TREE = dirname(dirname(HERE));
const long = (w) => (w + ' ').repeat(60).trim();
const u = (t, ts) => JSON.stringify({ type: 'user', message: { role: 'user', content: t }, timestamp: ts });
const a = (t, ts) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t }] }, timestamp: ts });
const tool = (id, cmd, ts) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: cmd } }] }, timestamp: ts });
const result = (id, out, ts) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: out }] }, timestamp: ts });
const count = (t, key) => (t.match(new RegExp(`^  ${key}:`, 'gm')) || []).length;

export async function commitMetaNoDupes({ check, group }) {
  group('session-commit metadata is written once and never piles up (MEM-127: 474 copies, 376 rewrites per walk)');
  const dir = mkdtempSync(join(tmpdir(), 'recall-commitmeta-'));
  try {
    const store = join(dir, 'store'), projects = join(dir, '.claude', 'projects', 'proj');
    for (const d of [store, projects, join(dir, 'mem')]) mkdirSync(d, { recursive: true });
    const SID = '7e57abcd-1111-4222-8333-444455556666';
    const tx = join(projects, `${SID}.jsonl`);
    writeFileSync(tx, [
      u('please commit the wear limit checker change', '2026-01-10T10:00:00Z'),
      tool('t1', 'git commit -m "wear limit checker"', '2026-01-10T10:00:05Z'),
      result('t1', '[main 3ed5fde] wear limit checker\n 1 file changed', '2026-01-10T10:00:06Z'),
      tool('t2', 'git commit -q -m "follow-up"', '2026-01-10T10:00:07Z'),
      result('t2', '', '2026-01-10T10:00:08Z'),
      a(long('Committed the wear limit checker change and a quiet follow-up commit'), '2026-01-10T10:00:10Z'),
      u('and does it read twelve speed chains too', '2026-01-10T12:00:00Z'),
      a(long('Yes the same checker reads twelve speed chains as well'), '2026-01-10T12:00:10Z'),
    ].join('\n') + '\n');
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, MEMORY_DIR: join(dir, 'mem'), MEMORY_OWN_STORE: store,
      MEMORY_INDEX: join(dir, 'curated.json'), MEMORY_STAGING_INDEX: join(dir, 'staging.json'), MEMORY_HANDOFF_INDEX: '0',
      MEMORY_PROJECTS_INDEX: '0', MEMORY_LIBRARY: '0', MEMORY_QUERY_LOG: '0', MEMORY_GIT_REPOS: '' };
    const capture = () => spawnSync(process.execPath, [join(TREE, 'scripts', 'ingest-transcript.js'), tx, '--write'], { encoding: 'utf8', cwd: TREE, env, windowsHide: true });
    const files = () => (existsSync(store) ? readdirSync(store).filter((f) => f.endsWith('.md')).sort() : []);
    const snap = () => Object.fromEntries(files().map((f) => [f, readFileSync(join(store, f), 'utf8')]));
    const wroteLine = (r) => String(r.stdout).split('\n').find((l) => /^wrote/.test(l)) || String(r.stdout).slice(-200) + String(r.stderr).slice(-200);

    const r1 = capture(); const s1 = snap();
    const marked = Object.entries(s1).filter(([, t]) => count(t, 'sessionCommits') > 0);
    check('fixture: the commit exchange carries session-commit metadata', r1.status === 0 && marked.length === 1, wroteLine(r1));
    const [mf, mt] = marked[0] || ['', ''];
    check('1. each session-commit field appears ONCE', count(mt, 'sessionCommits') === 1 && count(mt, 'commitRunsUnconfirmed') <= 1 && count(mt, 'commitAttemptsFailed') <= 1,
      `sessionCommits x${count(mt, 'sessionCommits')}, commitRunsUnconfirmed x${count(mt, 'commitRunsUnconfirmed')}`);

    const r2 = capture();
    check('2. the same transcript again: "wrote 0"', /\bwrote 0, unchanged 2\b/.test(r2.stdout), wroteLine(r2));
    check('   …and every file byte-identical', JSON.stringify(snap()) === JSON.stringify(s1));

    // 3. the damage as it exists in the field: the metadata lines repeated, plus a person's own note
    const damaged = mt.replace(/^(  sessionCommits: .*)$/m, '$1\n$1\n$1').replace(/^(  commitRunsUnconfirmed: .*)$/m, '$1\n$1').replace(/^(  sessionId: .*)$/m, '$1\n  reviewedBy: daniel');
    writeFileSync(join(store, mf), damaged);
    const r3 = capture(); const t3 = readFileSync(join(store, mf), 'utf8');
    check('3. a file with piled-up lines is repaired to one copy each by the next capture', count(t3, 'sessionCommits') === 1 && count(t3, 'commitRunsUnconfirmed') <= 1, `sessionCommits x${count(t3, 'sessionCommits')} (${wroteLine(r3)})`);
    check('CONTROL: a metadata line the extractor does not own is kept verbatim', /^  reviewedBy: daniel$/m.test(t3));
    const r4 = capture();
    check('   …and the repaired file then stays put ("wrote 0")', /\bwrote 0, unchanged 2\b/.test(r4.stdout), wroteLine(r4));
    // LINT: every metadata field the extractor writes must be in OWN_META, or it piles up again on the next rewrite.
    const src = readFileSync(join(TREE, 'scripts', 'ingest-transcript.js'), 'utf8');
    const own = new Set(((/const OWN_META = new Set\(\[([^\]]*)\]/.exec(src) || [])[1] || '').match(/'([^']+)'/g)?.map((x) => x.slice(1, -1)) || []);
    const written = [...new Set([...src.matchAll(/`  ([a-zA-Z]+): \$\{/g)].map((m) => m[1]))];
    const missing = written.filter((k) => !own.has(k));
    check('LINT: every metadata field the extractor writes is in OWN_META', written.length >= 5 && missing.length === 0, `missing: ${missing.join(', ')} (written: ${written.join(', ')})`);
  } finally {
    cleanupSandbox(dir);
  }
}
