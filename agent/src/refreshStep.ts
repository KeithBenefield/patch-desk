/**
 * Lockfile-only refresh. The parent version stays; the command names the parent
 * and every package in the step. Outcome comes from the rescan, not from the
 * parent's version string.
 */

import { rangeIsReadable, versionSatisfiesRange } from './semverRange.ts';

export function refreshCommand(
  source: 'npm' | 'cargo',
  parent: string,
  packages: string[]
): { command: string; args: string[] } {
  const names = [...new Set([parent, ...packages].map((name) => name.trim()).filter(Boolean))];
  if (source === 'npm') {
    return { command: 'npm', args: ['update', ...names, '--no-fund', '--no-audit'] };
  }
  return { command: 'cargo', args: ['update', ...names.flatMap((name) => ['-p', name])] };
}

export function isVerdictRefresh(input: {
  verdictDriven: boolean;
  installed: string | null;
  targetVersion: string | null;
}): boolean {
  return Boolean(
    input.verdictDriven && input.installed && input.targetVersion && input.installed === input.targetVersion
  );
}

export type RefreshFinding = {
  advisoryId: string;
  installedVersion: string | null;
  vulnerableRange: string | null;
};

/** True when at least one advisory is gone or its installed copy is outside the range. */
export function refreshCleared(advisoryIds: string[], before: RefreshFinding[], after: RefreshFinding[]): boolean {
  for (const id of advisoryIds) {
    const rows = after.filter((row) => row.advisoryId === id);
    if (!rows.length) return true;
    const prior = before.find((row) => row.advisoryId === id);
    for (const row of rows) {
      const range = row.vulnerableRange ?? prior?.vulnerableRange ?? null;
      const installed = row.installedVersion;
      if (!installed || !range || !rangeIsReadable(range)) continue;
      if (!versionSatisfiesRange(installed, range)) return true;
    }
  }
  return false;
}

export function noChangeMessage(packageName: string): string {
  return `no change: refresh didn't move ${packageName}`;
}

export const PACKAGE_JSON_ROLLBACK = 'refresh changed package.json; rolled back';

export type RefreshJudgement = {
  status: 'failed' | 'unchanged' | 'updated';
  message: string;
  stop: boolean;
  reopen: boolean;
  rollback: boolean;
};

/** Rescan outcome for a lockfile refresh. A no-change result stops Apply all. */
export function judgeRefresh(input: {
  packageName: string;
  packageJsonChanged: boolean;
  lockChanged: boolean;
  cleared: boolean;
}): RefreshJudgement {
  if (input.packageJsonChanged) {
    return { status: 'failed', message: PACKAGE_JSON_ROLLBACK, stop: true, reopen: false, rollback: true };
  }
  if (!input.lockChanged) {
    return { status: 'unchanged', message: noChangeMessage(input.packageName), stop: true, reopen: true, rollback: false };
  }
  if (!input.cleared) {
    return {
      status: 'unchanged',
      message: `refresh didn't clear ${input.packageName}`,
      stop: true,
      reopen: true,
      rollback: false,
    };
  }
  return { status: 'updated', message: '', stop: false, reopen: false, rollback: false };
}
