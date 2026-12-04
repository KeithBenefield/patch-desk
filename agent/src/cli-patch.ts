import { ensureDataDirs } from './store.js';
import { applyPatches } from './patch.js';
import type { AutoPatchPolicy } from './types.js';

ensureDataDirs();

const args = process.argv.slice(2);
// Avoid short flags (-n / -e): npm steals them. Prefer long forms or env.
const dryRun =
  args.includes('--preview') ||
  args.includes('--dry-run') ||
  process.env.SECURITY_DESK_DRY_RUN === '1';
const emergencyOnly =
  args.includes('--emergency') || process.env.SECURITY_DESK_EMERGENCY === '1';
const ids = args.filter((a) => !a.startsWith('-'));

const policy: AutoPatchPolicy | 'manual' = emergencyOnly ? 'emergency' : 'manual';

const job = await applyPatches({
  programIds: ids.length ? ids : undefined,
  policy,
  dryRun,
  rescan: true,
  trigger: 'cli',
});

console.log(
  `[patch] updated=${job.summary.packagesUpdated} unchanged=${job.summary.packagesUnchanged} ` +
    `failed=${job.summary.packagesFailed} skipped=${job.summary.packagesSkipped}`
);

for (const p of job.programs) {
  console.log(`\n${p.programName}${p.error ? ` ERROR: ${p.error}` : ''}`);
  for (const pkg of p.packages) {
    console.log(
      `  [${pkg.status}] ${pkg.package} ${pkg.versionBefore ?? '?'} → ${pkg.versionAfter ?? '?'} — ${pkg.message}`
    );
  }
}

process.exit(job.summary.packagesFailed > 0 ? 1 : 0);
