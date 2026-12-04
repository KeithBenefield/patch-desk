import { releaseProgram } from './lifecycle.js';
import type { VersionBump } from './types.js';

/**
 * Release CLI. A real release requires --apply. --dry-run (also the default without
 * --apply) prints the plan and writes nothing. Push stays off unless --push is
 * passed together with --apply.
 */
const args = process.argv.slice(2);
const apply = args.includes('--apply');
const dryRun = args.includes('--dry-run') || !apply;
const push = apply && !dryRun && args.includes('--push');
const id = args.find((arg) => !arg.startsWith('--'));
const bumpArg = args.find((arg) => arg.startsWith('--bump='))?.slice('--bump='.length);
const bump: VersionBump =
  bumpArg === 'major' || bumpArg === 'minor' || bumpArg === 'patch' || bumpArg === 'none'
    ? bumpArg
    : 'patch';

if (!id) {
  console.error(
    'Usage: npm run release -- --dry-run <program-id> [--bump=patch|minor|major|none]\n' +
      '       npm run release -- --apply <program-id> [--push] [--bump=patch]'
  );
  process.exit(2);
}

if (dryRun && args.includes('--push')) {
  console.log('[release] preview ignores --push');
}

const result = await releaseProgram(id, {
  bump,
  dryRun,
  build: !dryRun,
  commit: !dryRun,
  push,
  markFindingsShipped: !dryRun,
});

console.log(`[release] ${result.dryRun ? 'preview' : 'release'} ok=${result.ok} ${result.versionBefore ?? '?'} → ${result.versionAfter ?? '?'}`);
for (const step of result.steps) {
  console.log(`  ${step.ok ? 'ok' : 'NO'} ${step.name}: ${step.detail}`);
}
if (result.error) console.error(result.error);
process.exit(result.ok ? 0 : 1);
