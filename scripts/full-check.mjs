#!/usr/bin/env node
// scripts/full-check.mjs — the nightly full store-vs-index check (MEM-128, A5), by hand.
//
//   node scripts/full-check.mjs --summary   one line for a morning summary (reads store/.full-check.jsonl)
//   node scripts/full-check.mjs --run       run a full check NOW (takes the capture lock; exit 75 if busy)
//   node scripts/full-check.mjs --due       say whether the walker would run one now, and why
//
// The walker (scripts/timed-capture.mjs) runs it on its own once a night between 02:00 and 05:00 local
// (MEMORY_FULL_CHECK_HOURS) and whenever the embedding model changes. See lib/full-check.js.

const args = new Set(process.argv.slice(2));
const fc = await import('../lib/full-check.js');

if (args.has('--summary') || args.size === 0) {
  console.log(fc.fullCheckSummaryLine());
  process.exit(0);
}
if (args.has('--due')) {
  const d = fc.fullCheckDue();
  console.log(`${d.due ? 'due' : 'not due'}: ${d.why}`);
  process.exit(0);
}
if (args.has('--run')) {
  const cap = await import('../lib/capture-lock.js');
  const got = cap.acquireCaptureLock();
  if (!got.ok) {
    console.error(`a capture holds the capture lock (pid ${got.heldBy ?? '?'}${got.error ? `, ${got.error}` : ''}); try again in a minute`);
    process.exit(75);
  }
  try {
    const row = await fc.runFullCheck({ trigger: 'manual', log: (m) => console.error(m) });
    console.log(JSON.stringify(row));
    console.log(fc.fullCheckSummaryLine());
    process.exitCode = row.outcome === 'failed' ? 1 : 0;
  } finally {
    // The holder's duty (lib/capture-lock.js): run whatever capture was queued while we held the lock.
    const { dirname } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { reconcileIfBehind } = await import('../lib/reconcile.js');
    try {
      await cap.drainStandard({ got, codeRoot: dirname(dirname(fileURLToPath(import.meta.url))),
        log: (m) => console.error(m), reconcile: () => reconcileIfBehind({ minSec: 0 }) });
    } catch (_) { cap.releaseCaptureLock(undefined, got); }
  }
  process.exit(process.exitCode ?? 0);
}
console.error('usage: full-check.mjs --summary | --run | --due');
process.exit(2);
