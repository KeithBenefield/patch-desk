import { ensureDataDirs } from './store.js';
import { scanPrograms } from './scan.js';
import { classifyDailyScan } from './dailyScanResult.js';

/**
 * One-shot daily scan. Autopatch stays off. Does not start the UI, Apply, Release,
 * or register a Scheduled Task. Results stay local under data/ (gitignored);
 * nothing is committed or pushed.
 */

ensureDataDirs();

console.log('[daily-scan] autopatch off; scanning all programs');
const reports = await scanPrograms(undefined, 'cli');

for (const r of reports) {
  const flag = r.ok ? (r.status === 'clean' ? 'OK' : r.status.toUpperCase()) : 'FAIL';
  console.log(
    `[${flag}] ${r.programName}: ${r.counts.total} findings ` +
      `(emergency ${r.counts.emergency}, normal ${r.counts.normal}, track ${r.counts.track})` +
      (r.error ? ` — ${r.error}` : '')
  );
}

const result = classifyDailyScan({
  scanFailed: reports.some((r) => !r.ok),
  committed: false,
  pushed: false,
});
console.log(`[daily-scan] exit-reason: ${result.reason}`);
console.log('[daily-scan] results kept local under data/ (nothing committed or pushed)');
process.stdout.write('', () => {
  process.exit(result.code);
});
