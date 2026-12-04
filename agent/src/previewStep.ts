/**
 * Preview an npm step in a throwaway folder. The app's own files are only read.
 * Cargo steps are not previewed.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyMoves } from './dedupeMajor.ts';
import { directNamesFromPackageJson } from './depChain.ts';
import { refreshCommand } from './refreshStep.ts';
import { workspacePackageJsons } from './rollback.ts';

export function defaultPreviewRun(
  command: string,
  args: string[],
  cwd: string,
  opts?: { timeoutMs?: number }
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const timeoutMs = opts?.timeoutMs ?? 120_000;
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      shell: true,
      windowsHide: true,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      stderr += `\n[timeout after ${timeoutMs}ms]`;
      child.kill();
      finish(null);
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

export type CommandRun = (
  command: string,
  args: string[],
  cwd: string,
  opts?: { timeoutMs?: number }
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export const PREVIEW_FAILED = "Couldn't preview this step; it will follow the block and rollback rules.";
export const PREVIEW_TOUCHED_APP = 'Preview changed the app lock or package.json. Stopped.';

/** Flags the real `npm install <pkg>@<version>` uses. `--no-save` stays: on npm 11 it still writes the lockfile. */
export function npmInstallArgs(name: string, version: string): string[] {
  return ['install', `${name}@${version}`, '--no-fund', '--no-audit', '--no-save'];
}

/**
 * Preview adds lockfile-only and ignore-scripts, and drops `--no-save`.
 * `npm install pkg@version --package-lock-only --no-save` leaves the lock on the
 * already-installed version ("up to date"), so the temp copy never shows the move.
 */
export function withPreviewFlags(args: string[]): string[] {
  const extra = ['--package-lock-only', '--ignore-scripts'];
  return [...args.filter((arg) => arg !== '--no-save' && !extra.includes(arg)), ...extra];
}

export type AppFingerprint = {
  packageJson: string | null;
  packageLock: string | null;
  modulesLockMtime: number | null;
};

function sha256(file: string): string | null {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function appFingerprint(root: string): AppFingerprint {
  const modulesLock = path.join(root, 'node_modules', '.package-lock.json');
  let modulesLockMtime: number | null = null;
  if (fs.existsSync(modulesLock) && fs.statSync(modulesLock).isFile()) {
    modulesLockMtime = fs.statSync(modulesLock).mtimeMs;
  }
  return {
    packageJson: sha256(path.join(root, 'package.json')),
    packageLock: sha256(path.join(root, 'package-lock.json')),
    modulesLockMtime,
  };
}

export function fingerprintChanged(before: AppFingerprint, after: AppFingerprint): boolean {
  return (
    before.packageJson !== after.packageJson ||
    before.packageLock !== after.packageLock ||
    before.modulesLockMtime !== after.modulesLockMtime
  );
}

export type PreviewRequest = {
  npmRoot: string;
  programId: string;
  target: string;
  version: string;
  refresh: boolean;
  children: string[];
  run: CommandRun;
  tempRoot?: string;
};

export type PreviewOutcome =
  | { ok: true; labels: string[]; blocked: string[] }
  | { ok: false; line: string; error: string };

function copyFile(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

export async function previewNpmStep(input: PreviewRequest): Promise<PreviewOutcome> {
  const beforePrint = appFingerprint(input.npmRoot);
  const stamp = `${input.programId}-${Date.now()}`;
  const dir = path.join(input.tempRoot ?? os.tmpdir(), 'security-desk-preview', stamp);
  const lockPath = path.join(input.npmRoot, 'package-lock.json');
  const beforeLock = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, 'utf8') : '';
  let outcome: PreviewOutcome = { ok: false, line: PREVIEW_FAILED, error: 'preview did not finish' };
  try {
    fs.mkdirSync(dir, { recursive: true });
    copyFile(path.join(input.npmRoot, 'package.json'), path.join(dir, 'package.json'));
    if (fs.existsSync(lockPath)) copyFile(lockPath, path.join(dir, 'package-lock.json'));
    const npmrc = path.join(input.npmRoot, '.npmrc');
    if (fs.existsSync(npmrc)) copyFile(npmrc, path.join(dir, '.npmrc'));
    for (const file of workspacePackageJsons(input.npmRoot)) {
      if (!fs.existsSync(file)) continue;
      const rel = path.relative(input.npmRoot, file);
      copyFile(file, path.join(dir, rel));
    }
    const real = input.refresh
      ? refreshCommand('npm', input.target, input.children).args
      : npmInstallArgs(input.target, input.version);
    const args = withPreviewFlags(real);
    let result: { code: number | null; stdout: string; stderr: string };
    try {
      result = await input.run('npm', args, dir, { timeoutMs: 120_000 });
    } catch (err) {
      outcome = { ok: false, line: PREVIEW_FAILED, error: err instanceof Error ? err.message : String(err) };
      return outcome;
    }
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout || 'npm preview failed').trim().slice(0, 400);
      outcome = { ok: false, line: PREVIEW_FAILED, error: detail || 'npm preview failed' };
      return outcome;
    }
    const afterLockPath = path.join(dir, 'package-lock.json');
    const afterLock = fs.existsSync(afterLockPath) ? fs.readFileSync(afterLockPath, 'utf8') : '';
    const directs = new Set<string>();
    for (const file of [path.join(input.npmRoot, 'package.json'), ...workspacePackageJsons(input.npmRoot)]) {
      if (!fs.existsSync(file)) continue;
      for (const name of directNamesFromPackageJson(fs.readFileSync(file, 'utf8'))) directs.add(name);
    }
    const moves = classifyMoves({
      beforeLock,
      afterLock,
      target: input.target,
      targetVersion: input.version,
      packageJsonChanged: false,
      directDependencies: [...directs],
    });
    if (fingerprintChanged(beforePrint, appFingerprint(input.npmRoot))) {
      outcome = { ok: false, line: PREVIEW_TOUCHED_APP, error: PREVIEW_TOUCHED_APP };
      return outcome;
    }
    outcome = {
      ok: true,
      labels: moves.filter((move) => move.kind === 'dependency' || move.kind === 'dedupe').map((move) => move.label),
      blocked: moves
        .filter((move) => move.kind === 'block')
        .map((move) => `blocked (major): ${move.package} ${move.from} → ${move.to} changes the major version.`),
    };
    return outcome;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const cache = new Map<string, PreviewOutcome>();

export function previewCacheKey(programId: string, target: string, version: string, refresh: boolean, lockHash: string): string {
  return `${programId}\0${target}\0${version}\0${refresh ? '1' : '0'}\0${lockHash}`;
}

export function clearPreviewCache(programId?: string): void {
  if (!programId) {
    cache.clear();
    return;
  }
  for (const key of [...cache.keys()]) {
    if (key.startsWith(`${programId}\0`)) cache.delete(key);
  }
}

export async function previewNpmStepCached(input: PreviewRequest): Promise<PreviewOutcome> {
  const lockPath = path.join(input.npmRoot, 'package-lock.json');
  const lockHash = sha256(lockPath) ?? '';
  const key = previewCacheKey(input.programId, input.target, input.version, input.refresh, lockHash);
  const hit = cache.get(key);
  if (hit) return hit;
  const outcome = await previewNpmStep(input);
  cache.set(key, outcome);
  return outcome;
}
