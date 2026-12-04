import { execFileSync } from 'node:child_process';

/** Short git hash for the checkout that is running. `unknown` when git is missing. */
export function gitShortHash(cwd: string): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'unknown';
  }
}
