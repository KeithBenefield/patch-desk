import { ensureDataDirs } from './store.js';
import { scanPrograms } from './scan.js';

ensureDataDirs();

const ids = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const reports = await scanPrograms(ids.length ? ids : undefined, 'cli');

for (const r of reports) {
  const flag = r.ok ? (r.status === 'clean' ? 'OK' : r.status.toUpperCase()) : 'FAIL';
  const layers = r.layers?.map((l) => `${l.id}:${l.ok ? l.findingCount : 'fail'}`).join(' ') || r.tool;
  console.log(
    `[${flag}] ${r.programName}: ${r.counts.total} findings ` +
      `(emergency ${r.counts.emergency}, normal ${r.counts.normal}, track ${r.counts.track}) ` +
      `[${layers}]` +
      (r.error ? ` — ${r.error}` : '')
  );
  for (const f of r.findings) {
    console.log(
      `  - [${f.urgency}] [${f.verdict ?? 'unclassified'}] ${f.advisoryId} ${f.package}@${f.installedVersion ?? '?'} ` +
        `${f.verdictReason ?? ''}`
    );
  }
}

const failed = reports.some((r) => !r.ok);
process.exit(failed ? 1 : 0);
