import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PatchPackageResult, ProgramConfig } from './types.js';

export type CoreDetection = 'managed' | 'unmanaged' | 'none';
export type CoreSyncMode = 'sync' | 'check';

export type CoreResultJson = {
  status: string;
  before: string;
  after: string;
  tag: string;
  message: string;
};

const RESULT_PREFIX = 'MYBOUNDARY_CORE_RESULT ';

function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

function npmRootOf(program: ProgramConfig): string | null {
  const rel = program.roots.npm;
  if (!rel) return null;
  if (path.isAbsolute(rel)) return path.normalize(rel);
  return path.resolve(repoRoot(), rel);
}

export function parseCoreResult(stdout: string): CoreResultJson {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .reverse()
    .find((l) => l.startsWith(RESULT_PREFIX));
  if (!line) throw new Error('missing MYBOUNDARY_CORE_RESULT');
  const parsed = JSON.parse(line.slice(RESULT_PREFIX.length)) as Partial<CoreResultJson>;
  if (!parsed || typeof parsed.status !== 'string') {
    throw new Error('MYBOUNDARY_CORE_RESULT missing status');
  }
  return {
    status: parsed.status,
    before: typeof parsed.before === 'string' ? parsed.before : '',
    after: typeof parsed.after === 'string' ? parsed.after : '',
    tag: typeof parsed.tag === 'string' ? parsed.tag : '',
    message: typeof parsed.message === 'string' ? parsed.message : '',
  };
}

export function detectCore(program: ProgramConfig): CoreDetection {
  const npmRoot = npmRootOf(program);
  if (!npmRoot) return 'none';
  const pkgPath = path.join(npmRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) return 'none';
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as typeof pkg;
  } catch {
    return 'none';
  }
  const hasDep = Boolean(pkg.dependencies?.['@myboundary/core'] || pkg.devDependencies?.['@myboundary/core']);
  if (!hasDep) return 'none';
  const script = path.join(npmRoot, 'scripts', 'sync-myboundary-core.ps1');
  return fs.existsSync(script) ? 'managed' : 'unmanaged';
}

/** schedule and any dry-run only check. manual and cli sync. */
export function coreModeFor(trigger: 'manual' | 'cli' | 'schedule', dryRun: boolean): CoreSyncMode {
  if (dryRun || trigger === 'schedule') return 'check';
  return 'sync';
}

function runCommand(
  command: string,
  args: string[],
  cwd: string,
  opts?: { timeoutMs?: number }
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const timeoutMs = opts?.timeoutMs ?? 180_000;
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
      if (process.platform === 'win32' && child.pid) {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          shell: true,
          windowsHide: true,
          stdio: 'ignore',
        });
      } else {
        child.kill();
      }
      finish(1);
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', (err) => {
      stderr += `\n${err.message}`;
      finish(1);
    });
    child.on('close', (code) => {
      finish(code);
    });
  });
}

export async function runCoreSync(npmRoot: string, opts: { check: boolean }): Promise<CoreResultJson> {
  const args = [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    'scripts/sync-myboundary-core.ps1',
    ...(opts.check ? ['-Check'] : []),
    '-Json',
  ];
  const res = await runCommand('powershell', args, npmRoot, { timeoutMs: 600_000 });
  try {
    return parseCoreResult(res.stdout);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    throw new Error(`${detail} (exit ${res.code ?? '?'})`);
  }
}

function hashNormalized(bytes: Buffer): string {
  const text = bytes.toString('utf8').replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function driftNote(npmRoot: string): string {
  const canonical = path.resolve(npmRoot, '..', 'myboundary', 'tools', 'consumer', 'sync-myboundary-core.ps1');
  const local = path.join(npmRoot, 'scripts', 'sync-myboundary-core.ps1');
  if (!fs.existsSync(canonical) || !fs.existsSync(local)) return '';
  const a = hashNormalized(fs.readFileSync(canonical));
  const b = hashNormalized(fs.readFileSync(local));
  return a === b ? '' : 'sync script differs from canonical';
}

export async function corePackageResult(
  program: ProgramConfig,
  trigger: 'manual' | 'cli' | 'schedule',
  dryRun: boolean
): Promise<PatchPackageResult | null> {
  const kind = detectCore(program);
  if (kind === 'none') return null;
  const npmRoot = npmRootOf(program);
  if (!npmRoot) return null;
  if (kind === 'unmanaged') {
    return {
      package: '@myboundary/core',
      status: 'failed',
      message: 'add scripts/sync-myboundary-core.ps1',
      versionBefore: null,
      versionAfter: null,
      advisoryIds: [],
    };
  }
  const mode = coreModeFor(trigger, dryRun);
  let parsed: CoreResultJson;
  try {
    parsed = await runCoreSync(npmRoot, { check: mode === 'check' });
  } catch (e) {
    return {
      package: '@myboundary/core',
      status: 'failed',
      message: e instanceof Error ? e.message : String(e),
      versionBefore: null,
      versionAfter: null,
      advisoryIds: [],
    };
  }
  const drift = driftNote(npmRoot);
  let status: PatchPackageResult['status'];
  let message: string;
  if (parsed.status === 'updated') {
    status = 'updated';
    message = `Updated ${parsed.before} → ${parsed.after}`;
  } else if (parsed.status === 'unchanged') {
    status = 'unchanged';
    message = `Current ${parsed.before || parsed.after}`;
  } else if (parsed.status === 'behind') {
    status = 'skipped';
    message =
      trigger === 'schedule' && !dryRun
        ? `core behind ${parsed.before} → ${parsed.after} (scheduled runs don't change files; run a manual patch)`
        : `would update ${parsed.before} → ${parsed.after}`;
  } else if (parsed.status === 'ahead') {
    status = 'unchanged';
    message = `Installed ${parsed.before} is ahead of ${parsed.after}`;
  } else {
    status = 'failed';
    message = parsed.message || 'core sync error';
  }
  if (drift) message = `${message}; ${drift}`;
  return {
    package: '@myboundary/core',
    status,
    message,
    versionBefore: parsed.before || null,
    versionAfter: parsed.after || null,
    advisoryIds: [],
  };
}
