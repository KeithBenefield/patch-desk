import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './paths.js';
import {
  loadLatestReport,
  loadPrograms,
  resolveCargoRoot,
  resolveNpmRoot,
  setOverride,
} from './store.js';
import { scanProgram } from './scan.js';
import { RUSQLITE_FOR_CURRENT_SQLITE } from './sqlite.js';
import { finishJob, progressInRange, startJob, updateJob } from './jobs.js';
import { corePackageResult } from './myboundaryCore.js';
import { readCargoPackageVersion as readPackageVersion, readNpmPackageVersion, readPeerDependents } from './installedVersion.js';
import {
  decideApply,
  isDowngrade,
  isMajorChange,
  mergePeerDependents,
  parsePreciseTarget,
  peersFromNpmLs,
} from './semverGuard.js';
import {
  fileBytesEqual,
  manifestsChanged,
  planAfterAdvisoryRemains,
  planAfterVerifyFailure,
  restoreFiles,
  snapshotManifests,
  type ByteFile,
} from './rollback.js';
import {
  isVerdictRefresh,
  judgeRefresh,
  refreshCleared,
  refreshCommand,
} from './refreshStep.js';
import { npmInstallArgs } from './previewStep.js';
import {
  classifyDedupe,
  classifyMoves,
  decideMoves,
  dedupeDecision,
  dedupeCopiesFromCargoMetadata,
  dedupeCopiesFromNpmLock,
  type DedupeCopy,
} from './dedupeMajor.js';
import { directNamesFromPackageJson } from './depChain.js';
import {
  configMentionFiles,
  packageNamesFromNpmLock,
  removalNotes,
  removedPackageNames,
} from './removedNote.js';
import { nonApplyError, planChangedAfterRescan } from './applyOrder.js';
import { runCargoGate, runNpmGate } from './gates.js';
import type { ApplyOrderStep } from './types.js';

/** The API returns this as 400. Non-apply verdicts are not installed. */
export class PatchRejectedError extends Error {
  readonly status = 400;
}

export { parsePreciseTarget };
import type {
  AutoPatchPolicy,
  Finding,
  PatchApplyRequest,
  PatchJobResult,
  PatchPackageResult,
  ProgramConfig,
  ProgramScanReport,
  Urgency,
} from './types.js';

const CRATE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const NPM_NAME = /^(@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]{1,128}$/;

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

function urgencyAllowed(u: Urgency, policy: AutoPatchPolicy | 'manual'): boolean {
  if (policy === 'off') return false;
  if (policy === 'emergency') return u === 'emergency';
  if (policy === 'emergency_and_normal') return u === 'emergency' || u === 'normal';
  // manual: emergency + normal with a fix (never track without fix)
  return u === 'emergency' || u === 'normal';
}

export function selectPatchableFindings(
  findings: Finding[],
  opts: {
    policy: AutoPatchPolicy | 'manual';
    advisoryIds?: string[];
    packages?: string[];
  }
): Finding[] {
  return findings.filter((f) => {
    if (
      f.planStatus === 'shipped' ||
      f.planStatus === 'accepted_risk' ||
      f.planStatus === 'blocked' ||
      f.planStatus === 'open_with_note' ||
      f.planStatus === 'applied'
    ) {
      return false;
    }
    if (f.verdict !== 'apply' || !f.applyTarget) return false;
    if (f.blockReason) return false;
    if (!urgencyAllowed(f.urgency, opts.policy)) return false;
    if (opts.advisoryIds?.length && !opts.advisoryIds.includes(f.advisoryId)) return false;
    if (opts.packages?.length && !opts.packages.includes(f.package)) return false;
    const npm = f.source === 'npm';
    if (npm && !NPM_NAME.test(f.package)) return false;
    if (!npm && !CRATE_NAME.test(f.package)) return false;
    return true;
  });
}

type PatchTarget = { source: 'cargo' | 'npm'; package: string };

function uniqueTargets(findings: Finding[]): PatchTarget[] {
  const seen = new Set<string>();
  const out: PatchTarget[] = [];
  for (const f of findings) {
    const source = f.source === 'npm' ? 'npm' : 'cargo';
    // sqlite findings patch via cargo update of rusqlite / libsqlite3-sys
    const key = `${source}:${f.package}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ source, package: f.package });
  }
  return out;
}

/**
 * Prefer `name@installed` so multi-version lockfiles (e.g. two quick-xml) are unambiguous.
 */
function packageSpec(packageName: string, installed: string | null): string {
  if (installed && /^[0-9]/.test(installed)) return `${packageName}@${installed}`;
  return packageName;
}

function cmpVer(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n.replace(/[^0-9].*$/, ''), 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n.replace(/[^0-9].*$/, ''), 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** Cargo caret: "0.32" ⇒ >=0.32.0 <0.33.0 */
function caretAllows(req: string, target: string): boolean {
  const floor = req.replace(/^\s*[\^~=]?\s*/, '').trim();
  const [maj, min] = floor.split('.').map((n) => parseInt(n, 10) || 0);
  const [tmaj, tmin] = target.split('.').map((n) => parseInt(n, 10) || 0);
  if (maj !== tmaj) return false;
  if (maj === 0) return min === tmin;
  return tmin >= min;
}

function setDirectDepVersion(
  toml: string,
  depName: string,
  version: string
): { text: string; before: string } | null {
  const name = depName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const table = new RegExp(
    `^([ \\t]*${name}[ \\t]*=[ \\t]*\\{[^}\\n]*?[ \\t]version[ \\t]*=[ \\t]*")([^"]+)(")`,
    'm'
  );
  const m1 = toml.match(table);
  if (m1?.[2] != null) {
    return { text: toml.replace(table, `$1${version}$3`), before: m1[2] };
  }
  const simple = new RegExp(`^([ \\t]*${name}[ \\t]*=[ \\t]*")([^"]+)(")`, 'm');
  const m2 = toml.match(simple);
  if (m2?.[2] != null) {
    return { text: toml.replace(simple, `$1${version}$3`), before: m2[2] };
  }
  return null;
}

function bumpManifestDep(
  cargoRoot: string,
  depName: string,
  version: string
): { ok: boolean; before: string | null; detail: string } {
  const tomlPath = path.join(cargoRoot, 'Cargo.toml');
  if (!fs.existsSync(tomlPath)) {
    return { ok: false, before: null, detail: `Cargo.toml missing at ${tomlPath}` };
  }
  const raw = fs.readFileSync(tomlPath, 'utf8');
  const bumped = setDirectDepVersion(raw, depName, version);
  if (!bumped) {
    return {
      ok: false,
      before: null,
      detail: `${depName} not found as a direct dependency in Cargo.toml`,
    };
  }
  if (bumped.before === version || caretAllows(bumped.before, version)) {
    if (cmpVer(bumped.before.replace(/^\s*[\^~=]?\s*/, ''), version) >= 0) {
      return {
        ok: true,
        before: bumped.before,
        detail: `Cargo.toml already allows ${depName} ${version} (req ${bumped.before})`,
      };
    }
  }
  fs.writeFileSync(tomlPath, bumped.text);
  return {
    ok: true,
    before: bumped.before,
    detail: `Cargo.toml ${depName} ${bumped.before} → ${version}`,
  };
}

async function cargoUpdatePackage(
  cargoRoot: string,
  packageName: string,
  patchedVersions: string | null,
  opts?: { unlocked?: boolean }
): Promise<{ ok: boolean; stdout: string; stderr: string; before: string | null; after: string | null }> {
  const before = readPackageVersion(cargoRoot, packageName);
  const precise = parsePreciseTarget(patchedVersions);
  const spec = opts?.unlocked ? packageName : packageSpec(packageName, before);

  // 1) Try precise target when advisory publishes a floor version
  if (before && precise && isDowngrade(before, precise)) {
    return {
      ok: false,
      stdout: '',
      stderr: `blocked downgrade: ${packageName} ${before} -> ${precise}`,
      before,
      after: before,
    };
  }

  if (precise) {
    const preciseResult = await runCommand(
      'cargo',
      ['update', '-p', spec, '--precise', precise],
      cargoRoot
    );
    const afterPrecise = readPackageVersion(cargoRoot, packageName);
    if (preciseResult.code === 0 && afterPrecise && afterPrecise !== before) {
      return {
        ok: true,
        stdout: preciseResult.stdout,
        stderr: preciseResult.stderr,
        before,
        after: afterPrecise,
      };
    }
    // If precise failed because of semver constraints, still try plain update on the same spec
    if (preciseResult.code !== 0) {
      // fall through
    }
  }

  const result = await runCommand('cargo', ['update', '-p', spec], cargoRoot);
  const after = readPackageVersion(cargoRoot, packageName);
  const ok = result.code === 0;
  return {
    ok,
    stdout: result.stdout,
    stderr: result.stderr + (ok ? '' : `\nexit ${result.code}`),
    before,
    after,
  };
}

async function npmUpdatePackage(
  npmRoot: string,
  packageName: string,
  patchedVersions: string | null
): Promise<{ ok: boolean; stdout: string; stderr: string; before: string | null; after: string | null }> {
  const before = readNpmPackageVersion(npmRoot, packageName);
  const precise = parsePreciseTarget(patchedVersions);
  const npmArgs = npmInstallArgs(packageName, precise ?? '0.0.0').slice(3);

  if (before && precise && isDowngrade(before, precise)) {
    return {
      ok: false,
      stdout: '',
      stderr: `blocked downgrade: ${packageName} ${before} -> ${precise}`,
      before,
      after: before,
    };
  }

  if (before && precise && isMajorChange(before, precise)) {
    return {
      ok: false,
      stdout: '',
      stderr: `blocked: ${packageName} ${before} → ${precise} changes the major version`,
      before,
      after: before,
    };
  }

  if (precise) {
    const spec = `${packageName}@${precise}`;
    const installed = await runCommand('npm', ['install', spec, ...npmArgs], npmRoot, {
      timeoutMs: 180_000,
    });
    const afterPrecise = readNpmPackageVersion(npmRoot, packageName);
    if (installed.code === 0 && afterPrecise && afterPrecise !== before) {
      return {
        ok: true,
        stdout: installed.stdout,
        stderr: installed.stderr,
        before,
        after: afterPrecise,
      };
    }
  }

  const result = await runCommand('npm', ['update', packageName, ...npmArgs], npmRoot, {
    timeoutMs: 180_000,
  });
  const after = readNpmPackageVersion(npmRoot, packageName);
  const ok = result.code === 0;
  return {
    ok,
    stdout: result.stdout,
    stderr: result.stderr + (ok ? '' : `\nexit ${result.code}`),
    before,
    after,
  };
}

function npmDedupeCopies(root: string): DedupeCopy[] {
  const file = path.join(root, 'package-lock.json');
  if (!fs.existsSync(file)) return [];
  return dedupeCopiesFromNpmLock(fs.readFileSync(file, 'utf8'));
}

function snapText(snapshot: ByteFile[], root: string, name: string): string | null {
  const full = path.normalize(path.join(root, name)).toLowerCase();
  const file = snapshot.find((row) => path.normalize(row.path).toLowerCase() === full);
  if (!file?.bytes) return null;
  return file.bytes.toString('utf8');
}

function anyPackageJsonChanged(snapshot: ByteFile[]): boolean {
  for (const file of snapshot) {
    if (path.basename(file.path) !== 'package.json') continue;
    const now = fs.existsSync(file.path) && fs.statSync(file.path).isFile() ? fs.readFileSync(file.path) : null;
    if (!fileBytesEqual(file.bytes, now)) return true;
  }
  return false;
}

function directsInSnapshot(snapshot: ByteFile[]): string[] {
  const names = new Set<string>();
  for (const file of snapshot) {
    if (path.basename(file.path) !== 'package.json' || !file.bytes) continue;
    for (const name of directNamesFromPackageJson(file.bytes.toString('utf8'))) names.add(name);
  }
  return [...names];
}

async function judgeMajor(input: {
  source: 'npm' | 'cargo';
  root: string | null;
  before: DedupeCopy[];
  manual: boolean;
  confirmed: string[];
  target: string;
  targetVersion: string | null;
  beforeLock: string | null;
  packageJsonChanged: boolean;
  directDependencies: string[];
}): Promise<{ rollback: string | null; note: string }> {
  if (!input.root || !input.before.length) return { rollback: null, note: '' };
  if (input.source === 'cargo' || !input.beforeLock) {
    const after = input.source === 'npm' ? npmDedupeCopies(input.root) : await cargoDedupeCopies(input.root);
    return dedupeDecision(classifyDedupe(input.before, after), input.manual, input.confirmed);
  }
  if (input.packageJsonChanged) {
    return { rollback: 'refresh changed package.json; rolled back', note: '' };
  }
  const afterLock = fs.readFileSync(path.join(input.root, 'package-lock.json'), 'utf8');
  const moves = classifyMoves({
    beforeLock: input.beforeLock,
    afterLock,
    target: input.target,
    targetVersion: input.targetVersion || input.target,
    packageJsonChanged: false,
    directDependencies: input.directDependencies,
  });
  const decision = decideMoves(moves, input.manual, input.confirmed);
  return { rollback: decision.rollback, note: decision.notes.join('; ') };
}

async function cargoDedupeCopies(root: string): Promise<DedupeCopy[]> {
  const meta = await runCommand('cargo', ['metadata', '--locked', '--format-version', '1'], root, {
    timeoutMs: 180_000,
  });
  if (meta.code !== 0 || !meta.stdout.trim()) return [];
  return dedupeCopiesFromCargoMetadata(meta.stdout);
}

function removalNote(root: string | null, beforeNames: string[]): string {
  if (!root || !beforeNames.length) return '';
  const lock = path.join(root, 'package-lock.json');
  if (!fs.existsSync(lock)) return '';
  const removed = removedPackageNames(beforeNames, packageNamesFromNpmLock(fs.readFileSync(lock, 'utf8')));
  if (!removed.length) return '';
  return removalNotes(removed, configMentionFiles(root)).join('; ');
}

function snapChanged(snapshot: ByteFile[], root: string, name: string): boolean {
  const full = path.normalize(path.join(root, name)).toLowerCase();
  const file = snapshot.find((row) => path.normalize(row.path).toLowerCase() === full);
  if (!file) return false;
  const now = fs.existsSync(file.path) && fs.statSync(file.path).isFile() ? fs.readFileSync(file.path) : null;
  return !fileBytesEqual(file.bytes, now);
}

/** One update command. The parent stays in the list, and npm is allowed to write the lockfile. */
async function refreshLockfile(
  source: 'npm' | 'cargo',
  root: string,
  parent: string,
  packages: string[]
): Promise<{ ok: boolean; stdout: string; stderr: string; before: string | null; after: string | null }> {
  const before = source === 'npm' ? readNpmPackageVersion(root, parent) : readPackageVersion(root, parent);
  const cmd = refreshCommand(source, parent, packages);
  const result = await runCommand(cmd.command, cmd.args, root, { timeoutMs: 180_000 });
  const after = source === 'npm' ? readNpmPackageVersion(root, parent) : readPackageVersion(root, parent);
  const ok = result.code === 0;
  return {
    ok,
    stdout: result.stdout,
    stderr: result.stderr + (ok ? '' : `\nexit ${result.code}`),
    before,
    after,
  };
}

async function optionalCargoCheck(cargoRoot: string): Promise<{ ok: boolean; detail: string }> {
  const r = await runCommand('cargo', ['check', '--message-format=short'], cargoRoot);
  const detail = (r.stderr || r.stdout).trim().slice(0, 2000);
  return { ok: r.code === 0, detail: detail || `exit ${r.code}` };
}

function savePatchJob(job: PatchJobResult): void {
  const dir = path.join(DATA_DIR, 'patches');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = job.finishedAt.replace(/[:.]/g, '-');
  fs.writeFileSync(path.join(dir, `${stamp}-${job.trigger}.json`), `${JSON.stringify(job, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'latest.json'), `${JSON.stringify(job, null, 2)}\n`);
}

export async function applyPatches(req: PatchApplyRequest): Promise<PatchJobResult> {
  const startedAt = new Date().toISOString();
  const policy = req.policy ?? 'manual';
  const rescan = req.rescan !== false;
  const verifyBuild = req.verifyBuild === true;
  const dryRun = req.dryRun === true;

  const allPrograms = loadPrograms();
  const selected = req.programIds?.length
    ? allPrograms.filter((p) => req.programIds!.includes(p.id))
    : allPrograms.filter((p) => p.enabled);

  startJob({
    kind: 'patch',
    label: dryRun ? 'Previewing patches…' : 'Applying patches…',
    detail: selected.map((p) => p.name).join(', ') || 'no programs',
    stepTotal: selected.length,
  });

  const programResults: PatchJobResult['programs'] = [];

  try {
    for (let i = 0; i < selected.length; i++) {
      const program = selected[i]!;
      updateJob({
        percent: progressInRange(2, 92, i, Math.max(1, selected.length)),
        step: i + 1,
        stepTotal: selected.length,
        label: dryRun ? `Preview ${program.name}` : `Patching ${program.name}`,
        detail: `Program ${i + 1} of ${selected.length}`,
        programId: program.id,
        programName: program.name,
      });
      programResults.push(
        await patchOneProgram(program, {
          policy,
          advisoryIds: req.advisoryIds,
          packages: req.packages,
          dryRun,
          rescan,
          verifyBuild,
          applyOrderMode: req.applyOrderMode,
          confirmDedupe: req.confirmDedupe,
          confirmMajor: req.confirmMajor,
          trigger: req.trigger ?? 'manual',
          programIndex: i,
          programTotal: selected.length,
        })
      );
    }

    const finishedAt = new Date().toISOString();
    const job: PatchJobResult = {
      startedAt,
      finishedAt,
      trigger: req.trigger ?? 'manual',
      policy,
      dryRun,
      programs: programResults,
      summary: {
        programs: programResults.length,
        packagesAttempted: programResults.reduce((n, p) => n + p.packages.length, 0),
        packagesUpdated: programResults.reduce(
          (n, p) => n + p.packages.filter((x) => x.status === 'updated').length,
          0
        ),
        packagesUnchanged: programResults.reduce(
          (n, p) => n + p.packages.filter((x) => x.status === 'unchanged').length,
          0
        ),
        packagesFailed: programResults.reduce(
          (n, p) => n + p.packages.filter((x) => x.status === 'failed').length,
          0
        ),
        packagesSkipped: programResults.reduce(
          (n, p) => n + p.packages.filter((x) => x.status === 'skipped').length,
          0
        ),
      },
    };
    savePatchJob(job);
    const gateDetail = programResults
      .flatMap((row) => (row.gates ?? []).map((line) => `${row.programName}: ${line}`))
      .join(' · ');
    finishJob(
      true,
      dryRun ? 'Patch preview complete' : 'Patches finished',
      [
        `updated ${job.summary.packagesUpdated}, unchanged ${job.summary.packagesUnchanged}, failed ${job.summary.packagesFailed}`,
        gateDetail,
      ]
        .filter(Boolean)
        .join(' · ')
    );
    return job;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    finishJob(false, 'Patch failed', msg, msg);
    throw e;
  }
}

async function patchOneProgram(
  program: ProgramConfig,
  opts: {
    policy: AutoPatchPolicy | 'manual';
    advisoryIds?: string[];
    packages?: string[];
    dryRun: boolean;
    rescan: boolean;
    verifyBuild: boolean;
    applyOrderMode?: 'first' | 'all';
    confirmDedupe?: string[];
    confirmMajor?: string[];
    trigger: PatchJobResult['trigger'];
    programIndex: number;
    programTotal: number;
  }
): Promise<PatchJobResult['programs'][0]> {
  const cargoRoot = resolveCargoRoot(program);
  const npmRoot = resolveNpmRoot(program);
  const hasCargo = Boolean(cargoRoot && fs.existsSync(path.join(cargoRoot, 'Cargo.toml')));
  const hasNpm = Boolean(npmRoot && fs.existsSync(path.join(npmRoot, 'package.json')));
  const base: PatchJobResult['programs'][0] = {
    programId: program.id,
    programName: program.name,
    cargoRoot: cargoRoot ?? undefined,
    packages: [],
    report: null,
    gates: [],
    error: undefined,
  };

  // Percent band for this program within the fleet job
  const bandFrom = progressInRange(2, 90, opts.programIndex, Math.max(1, opts.programTotal));
  const bandTo = progressInRange(2, 90, opts.programIndex + 1, Math.max(1, opts.programTotal));

  if (!program.enabled) {
    base.error = 'Program disabled';
    return base;
  }
  if (!hasCargo && !hasNpm) {
    base.error = 'No cargo or npm root';
    return base;
  }

  const coreResult = await corePackageResult(program, opts.trigger, opts.dryRun);

  let report = loadLatestReport(program.id);
  const missingVerdict = Boolean(report?.findings.some((f) => !f.verdict));
  if (!report || !report.findings.length || missingVerdict) {
    updateJob({
      percent: bandFrom + 2,
      label: `Scanning ${program.name}`,
      detail: 'Need findings before patching',
      programId: program.id,
      programName: program.name,
    });
    report = await scanProgram(program, opts.trigger === 'schedule' ? 'schedule' : 'manual');
  }

  const rejected = nonApplyError(report.findings, opts.advisoryIds);
  if (rejected) throw new PatchRejectedError(rejected);

  const targets = selectPatchableFindings(report.findings, {
    policy: opts.policy,
    advisoryIds: opts.advisoryIds,
    packages: opts.packages,
  });

  if (!targets.length) {
    base.packages = coreResult ? [coreResult] : [];
    if (opts.rescan && !opts.dryRun) {
      updateJob({
        percent: bandTo - 2,
        label: `Re-scanning ${program.name}`,
        detail: 'No patchable findings',
      });
      base.report = await scanProgram(program, opts.trigger === 'schedule' ? 'schedule' : 'manual');
    } else {
      base.report = report;
    }
    return base;
  }

  const mode = opts.applyOrderMode ?? 'all';
  const allowedIds = new Set(targets.map((f) => f.advisoryId));
  let queue: ApplyOrderStep[] = (report.applyOrder?.steps ?? [])
    .map((step) => ({
      ...step,
      advisoryIds: step.advisoryIds.filter((id) => allowedIds.has(id)),
    }))
    .filter((step) => step.advisoryIds.length);
  if (!queue.length) {
    const seen = new Set<string>();
    for (const finding of targets) {
      const target = finding.applyTarget;
      if (!target) continue;
      const key = `${target.package}@${target.version}`;
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push({
        package: target.package,
        version: target.version,
        advisoryIds: targets
          .filter((f) => f.applyTarget?.package === target.package && f.applyTarget.version === target.version)
          .map((f) => f.advisoryId),
      });
    }
  }
  if (mode === 'first') queue = queue.slice(0, 1);
  let stopReason: string | null = null;
  const packageResults: PatchPackageResult[] = [];
  let peers = npmRoot ? readPeerDependents(npmRoot) : [];
  if (!opts.dryRun && npmRoot && hasNpm) {
    const ls = await runCommand('npm', ['ls', '--json', '--depth=2'], npmRoot, { timeoutMs: 90_000 });
    if (ls.stdout.trim()) peers = mergePeerDependents(peers, peersFromNpmLs(ls.stdout));
  }
  const manifestSnap = opts.dryRun ? [] : snapshotManifests([npmRoot, cargoRoot]);
  let verifyError: string | null = null;

  for (let pi = 0; pi < queue.length && !stopReason; pi++) {
    const step = queue[pi]!;
    const related = targets.filter((f) => step.advisoryIds.includes(f.advisoryId));
    const pkg = step.package;
    const source = related.some((f) => f.source === 'npm') ? 'npm' : 'cargo';
    const target = { package: pkg, source } as const;
    const precise = step.version;
    const patchedHint = precise ? `>=${precise}` : null;
    const tool = target.source === 'npm' ? 'npm' : 'cargo';
    const before =
      target.source === 'npm'
        ? npmRoot
          ? readNpmPackageVersion(npmRoot, pkg)
          : null
        : cargoRoot
          ? readPackageVersion(cargoRoot, pkg)
          : null;

    updateJob({
      percent: progressInRange(bandFrom + 5, bandTo - 10, pi, queue.length),
      label: opts.dryRun ? `Preview ${pkg}` : `Updating ${pkg}`,
      detail: `${program.name}: ${tool} ${pi + 1} of ${queue.length}` +
        (precise ? ` → ${precise}` : ''),
      programId: program.id,
      programName: program.name,
      step: pi + 1,
      stepTotal: queue.length,
    });

    const sqliteRelated = related.some((f) => f.source === 'sqlite');
    const tomlDep = pkg === 'libsqlite3-sys' ? 'rusqlite' : pkg;
    const sqliteTarget =
      sqliteRelated && tomlDep === 'rusqlite' ? RUSQLITE_FOR_CURRENT_SQLITE : null;
    const sample = related[0];
    const verdictDriven = related.some((f) => f.verdict === 'apply' && f.applyTarget);
    const lockfileOnly = isVerdictRefresh({
      verdictDriven,
      installed: before,
      targetVersion: precise,
    });
    if (!verdictDriven) {
    const decision = decideApply({
      packageName: sqliteTarget ? tomlDep : pkg,
      installed: sqliteTarget && cargoRoot ? readPackageVersion(cargoRoot, tomlDep) ?? before : before,
      patchedVersions: sqliteTarget ? `>=${sqliteTarget}` : patchedHint,
      proposedVersion: sqliteTarget ?? sample?.proposedVersion ?? precise,
      blockReason: related.find((f) => f.blockReason)?.blockReason ?? null,
      blockDetail: related.find((f) => f.blockDetail)?.blockDetail ?? null,
      fixPackage: sample?.fixPackage ?? null,
      vulnerableRange: sample?.vulnerableRange,
      patchedVersionsAreAdvisory: sample?.patchedVersionsAreAdvisory,
      peers: target.source === 'npm' ? peers : [],
    });
    if (decision.action === 'block' || decision.action === 'skip-satisfied' || decision.action === 'open-note') {
      if (!opts.dryRun) {
        for (const f of related) {
          if (f.planStatus === 'accepted_risk') continue;
          const planStatus =
            decision.action === 'block' ? 'blocked' : decision.action === 'skip-satisfied' ? 'shipped' : 'open_with_note';
          setOverride(program.id, f.advisoryId, {
            planStatus,
            note: decision.detail,
          });
        }
      }
      packageResults.push({
        package: pkg,
        status: 'skipped',
        message:
          decision.action === 'block'
            ? `blocked (${decision.reason}): ${decision.detail}`
            : decision.detail,
        versionBefore: before,
        versionAfter: before,
        advisoryIds: related.map((r) => r.advisoryId),
      });
      continue;
    }
    }

    if (opts.dryRun) {
      const refresh = lockfileOnly ? refreshCommand(target.source, pkg, related.map((f) => f.package)) : null;
      const cmd = refresh
        ? `${refresh.command} ${refresh.args.join(' ')}`
        : target.source === 'npm'
          ? precise
            ? `npm install ${pkg}@${precise}`
            : `npm update ${pkg}`
          : sqliteTarget
            ? `set ${tomlDep} = "${sqliteTarget}" in Cargo.toml, then cargo update -p ${tomlDep}`
            : precise
              ? `cargo update -p ${pkg} --precise ${precise}`
              : `cargo update -p ${pkg}`;
      packageResults.push({
        package: pkg,
        status: 'skipped',
        message: `dry-run: would ${cmd} (advisories: ${related.map((r) => r.advisoryId).join(', ')})`,
        versionBefore: before,
        versionAfter: before,
        advisoryIds: related.map((r) => r.advisoryId),
      });
      continue;
    }

    const stepSnap = snapshotManifests([npmRoot, cargoRoot]);
    const beforeCopies: DedupeCopy[] =
      target.source === 'npm' && npmRoot
        ? npmDedupeCopies(npmRoot)
        : target.source === 'cargo' && cargoRoot
          ? await cargoDedupeCopies(cargoRoot)
          : [];

    for (const f of related) {
      setOverride(program.id, f.advisoryId, { planStatus: 'in_progress' });
    }

    let extraNote = '';
    let upd: {
      ok: boolean;
      stdout: string;
      stderr: string;
      before: string | null;
      after: string | null;
    };

    if (target.source === 'npm') {
      if (!hasNpm || !npmRoot) {
        packageResults.push({
          package: pkg,
          status: 'failed',
          message: 'npm root missing',
          versionBefore: before,
          versionAfter: before,
          advisoryIds: related.map((r) => r.advisoryId),
        });
        continue;
      }
      upd = lockfileOnly
        ? await refreshLockfile('npm', npmRoot, pkg, related.map((f) => f.package))
        : await npmUpdatePackage(npmRoot, pkg, patchedHint);
    } else {
      if (!hasCargo || !cargoRoot) {
        packageResults.push({
          package: pkg,
          status: 'failed',
          message: 'cargo root missing',
          versionBefore: before,
          versionAfter: before,
          advisoryIds: related.map((r) => r.advisoryId),
        });
        continue;
      }
      let unlocked = false;
      if (sqliteTarget) {
        const bump = bumpManifestDep(cargoRoot, tomlDep, sqliteTarget);
        extraNote = bump.detail;
        if (!bump.ok) {
          packageResults.push({
            package: pkg,
            status: 'failed',
            message: bump.detail,
            versionBefore: before,
            versionAfter: before,
            advisoryIds: related.map((r) => r.advisoryId),
          });
          continue;
        }
        unlocked = true;
      }
      upd =
        lockfileOnly && !sqliteTarget
          ? await refreshLockfile('cargo', cargoRoot, pkg, related.map((f) => f.package))
          : await cargoUpdatePackage(
              cargoRoot,
              tomlDep === 'rusqlite' ? 'rusqlite' : pkg,
              sqliteTarget ? `>=${sqliteTarget}` : patchedHint,
              { unlocked }
            );
      if (extraNote) {
        upd = {
          ...upd,
          stderr: `${extraNote}\n${upd.stderr}`.trim(),
        };
      }
    }

    if (!upd.ok) {
      packageResults.push({
        package: pkg,
        status: 'failed',
        message: [extraNote, upd.stderr || upd.stdout || `${tool} update failed`]
          .filter(Boolean)
          .join(' — ')
          .slice(0, 1500),
        versionBefore: upd.before,
        versionAfter: upd.after,
        advisoryIds: related.map((r) => r.advisoryId),
      });
      stopReason = `stopped at ${pkg}@${precise}: ${upd.stderr || upd.stdout || 'update failed'}`;
      continue;
    }

    if (lockfileOnly) {
      const root = target.source === 'npm' ? npmRoot : cargoRoot;
      const lockName = target.source === 'npm' ? 'package-lock.json' : 'Cargo.lock';
      const packageJsonChanged = target.source === 'npm' && anyPackageJsonChanged(manifestSnap);
      const lockChanged = Boolean(root && snapChanged(manifestSnap, root, lockName));
      let cleared = false;
      if (!packageJsonChanged && lockChanged) {
        const again = await scanProgram(program, opts.trigger === 'schedule' ? 'schedule' : 'manual');
        cleared = refreshCleared(
          step.advisoryIds,
          related.map((f) => ({
            advisoryId: f.advisoryId,
            installedVersion: f.installedVersion,
            vulnerableRange: f.vulnerableRange ?? null,
          })),
          again.findings.map((f) => ({
            advisoryId: f.advisoryId,
            installedVersion: f.installedVersion,
            vulnerableRange: f.vulnerableRange ?? null,
          }))
        );
      }
      const judged = judgeRefresh({ packageName: pkg, packageJsonChanged, lockChanged, cleared });
      if (judged.rollback) {
        restoreFiles(manifestSnap);
        if (target.source === 'npm' && npmRoot && hasNpm) {
          await runCommand('npm', ['ci'], npmRoot, { timeoutMs: 600_000 });
        }
      }
      if (judged.status !== 'updated') {
        packageResults.push({
          package: pkg,
          status: judged.status,
          message: judged.message,
          reopen: judged.reopen,
          versionBefore: upd.before,
          versionAfter: upd.after,
          advisoryIds: related.map((r) => r.advisoryId),
        });
        if (judged.reopen) {
          for (const id of related.map((r) => r.advisoryId)) {
            setOverride(program.id, id, { planStatus: 'open', note: judged.message });
          }
        }
        if (judged.stop) stopReason = `stopped at ${pkg}@${precise}: ${judged.message}`;
        continue;
      }
      const major = await judgeMajor({
        source: target.source,
        root: target.source === 'npm' ? npmRoot : cargoRoot,
        before: beforeCopies,
        manual: opts.trigger !== 'schedule' && opts.policy === 'manual',
        confirmed: [...(opts.confirmDedupe ?? []), ...(opts.confirmMajor ?? [])],
        target: pkg,
        targetVersion: precise,
        beforeLock: target.source === 'npm' && npmRoot ? snapText(stepSnap, npmRoot, 'package-lock.json') : null,
        packageJsonChanged: target.source === 'npm' && anyPackageJsonChanged(manifestSnap),
        directDependencies: directsInSnapshot(stepSnap),
      });
      if (major.rollback) {
        restoreFiles(stepSnap);
        if (target.source === 'npm' && npmRoot && hasNpm) {
          await runCommand('npm', ['ci'], npmRoot, { timeoutMs: 600_000 });
        }
        packageResults.push({
          package: pkg,
          status: 'failed',
          message: major.rollback,
          versionBefore: upd.before,
          versionAfter: before,
          advisoryIds: related.map((r) => r.advisoryId),
        });
        stopReason = `stopped at ${pkg}@${precise}: ${major.rollback}`;
        continue;
      }
      packageResults.push({
        package: pkg,
        status: 'updated',
        message: [
          extraNote,
          `Refreshed ${pkg} (${tool})`,
          major.note,
          target.source === 'npm' ? removalNote(npmRoot, beforeCopies.map((copy) => copy.package)) : '',
        ]
          .filter(Boolean)
          .join(' — '),
        versionBefore: upd.before,
        versionAfter: upd.after,
        advisoryIds: related.map((r) => r.advisoryId),
      });
    } else {
    const changed = upd.before !== upd.after;
    if (!changed) {
      packageResults.push({
        package: pkg,
        status: 'unchanged',
        message:
          `${tool} update reported success but lockfile version did not change (already max compatible or constrained)`,
        versionBefore: upd.before,
        versionAfter: upd.after,
        advisoryIds: related.map((r) => r.advisoryId),
      });
      continue;
    }

    if (opts.verifyBuild && target.source === 'cargo' && cargoRoot) {
      const check = await optionalCargoCheck(cargoRoot);
      if (!check.ok) {
        packageResults.push({
          package: pkg,
          status: 'failed',
          message: `Updated ${upd.before} → ${upd.after} but cargo check failed: ${check.detail}`,
          versionBefore: upd.before,
          versionAfter: upd.after,
          advisoryIds: related.map((r) => r.advisoryId),
        });
        continue;
      }
    }

    const major = await judgeMajor({
      source: target.source,
      root: target.source === 'npm' ? npmRoot : cargoRoot,
      before: beforeCopies,
      manual: opts.trigger !== 'schedule' && opts.policy === 'manual',
      confirmed: [...(opts.confirmDedupe ?? []), ...(opts.confirmMajor ?? [])],
      target: pkg,
      targetVersion: precise,
      beforeLock: target.source === 'npm' && npmRoot ? snapText(stepSnap, npmRoot, 'package-lock.json') : null,
      packageJsonChanged: target.source === 'npm' && anyPackageJsonChanged(manifestSnap),
      directDependencies: directsInSnapshot(stepSnap),
    });
    if (major.rollback) {
      restoreFiles(stepSnap);
      if (target.source === 'npm' && npmRoot && hasNpm) {
        await runCommand('npm', ['ci'], npmRoot, { timeoutMs: 600_000 });
      }
      packageResults.push({
        package: pkg,
        status: 'failed',
        message: major.rollback,
        versionBefore: upd.before,
        versionAfter: before,
        advisoryIds: related.map((r) => r.advisoryId),
      });
      stopReason = `stopped at ${pkg}@${precise}: ${major.rollback}`;
      continue;
    }
    packageResults.push({
      package: pkg,
      status: 'updated',
      message: [
        extraNote,
        `Updated ${upd.before ?? '?'} → ${upd.after ?? '?'} (${tool})`,
        major.note,
        target.source === 'npm' ? removalNote(npmRoot, beforeCopies.map((copy) => copy.package)) : '',
      ]
        .filter(Boolean)
        .join(' — '),
      versionBefore: upd.before,
      versionAfter: upd.after,
      advisoryIds: related.map((r) => r.advisoryId),
    });
    }

    if (!opts.dryRun && mode === 'all' && pi < queue.length - 1) {
      const again = await scanProgram(program, opts.trigger === 'schedule' ? 'schedule' : 'manual');
      const next = (again.applyOrder?.steps ?? []).filter((s) =>
        s.advisoryIds.some((id) => again.findings.some((f) => f.advisoryId === id && f.verdict === 'apply'))
      );
      const changed = planChangedAfterRescan(queue.slice(pi + 1), next);
      if (changed) {
        stopReason = `stopped at ${changed.step}: ${changed.reason}`;
        packageResults.push({
          package: changed.step,
          status: 'skipped',
          message: stopReason,
          versionBefore: null,
          versionAfter: null,
          advisoryIds: [],
        });
      } else {
        queue.splice(pi + 1, queue.length, ...next);
      }
    }
  }

  if (stopReason) {
    const failed = packageResults.find((row) => stopReason.includes(row.package));
    const index = queue.findIndex((step) => step.package === failed?.package);
    const stepNumber = index >= 0 ? index + 1 : 1;
    for (let i = index >= 0 ? index + 1 : 0; i < queue.length; i++) {
      const pending = queue[i];
      if (!pending || packageResults.some((row) => row.package === pending.package)) continue;
      packageResults.push({
        package: pending.package,
        status: 'skipped',
        message: `Not run: stopped at step ${stepNumber}`,
        versionBefore: null,
        versionAfter: null,
        advisoryIds: pending.advisoryIds,
      });
    }
  }

  const attempted = packageResults.filter((pr) => pr.status !== 'skipped');
  const anyUpdated = attempted.some((pr) => pr.status === 'updated');
  const anyFailed = attempted.some((pr) => pr.status === 'failed');
  if (!opts.dryRun && (anyUpdated || anyFailed)) {
    const changed = manifestsChanged(manifestSnap);
    if (anyFailed) {
      verifyError = attempted
        .filter((pr) => pr.status === 'failed')
        .map((pr) => pr.message)
        .join('; ');
    } else if (anyUpdated) {
      updateJob({
        percent: bandTo - 8,
        label: `Verifying ${program.name}`,
        detail: 'audit, then npm ci / build / test',
        programId: program.id,
        programName: program.name,
      });
      try {
        const audit = await scanProgram(program, opts.trigger === 'schedule' ? 'schedule' : 'manual');
        base.report = audit;
        if (!audit.ok) verifyError = audit.error || 'post-apply audit failed';
      } catch (e) {
        verifyError = e instanceof Error ? e.message : String(e);
      }
      if (!verifyError && changed.npm && npmRoot) {
        const gate = await runNpmGate(npmRoot, runCommand, (file) =>
          fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
        );
        base.gates = [...(base.gates ?? []), ...gate.lines];
        if (!gate.ok) verifyError = gate.error;
      }
      if (!verifyError && changed.cargo && cargoRoot) {
        const gate = await runCargoGate(cargoRoot, runCommand);
        base.gates = [...(base.gates ?? []), ...gate.lines];
        if (!gate.ok) verifyError = gate.error;
      }
      if (base.gates?.length) {
        updateJob({
          percent: bandTo - 6,
          label: `Verifying ${program.name}`,
          detail: base.gates.join(' · '),
          programId: program.id,
          programName: program.name,
        });
      }
    }
    if (verifyError && (changed.npm || changed.cargo || anyFailed)) {
      if (changed.npm || changed.cargo) restoreFiles(manifestSnap);
      if (changed.npm && npmRoot && hasNpm) {
        await runCommand('npm', ['ci'], npmRoot, { timeoutMs: 600_000 });
      }
      const note = verifyError.slice(0, 500);
      for (const pr of attempted) {
        pr.status = 'failed';
        pr.message = `rolled back: ${note}`.slice(0, 1500);
        for (const id of pr.advisoryIds) {
          setOverride(program.id, id, { planStatus: planAfterVerifyFailure(), note });
        }
      }
      base.report = await scanProgram(program, opts.trigger === 'schedule' ? 'schedule' : 'manual');
    }
  }

  base.packages = coreResult ? [coreResult, ...packageResults] : packageResults;
  if (stopReason) base.error = stopReason;

  if (opts.dryRun) {
    base.report = report;
    return base;
  }

  if (verifyError) {
    return base;
  }

  if (opts.rescan) {
    updateJob({
      percent: bandTo - 4,
      label: `Re-scanning ${program.name}`,
      detail: 'plan status after verify',
      programId: program.id,
      programName: program.name,
    });
    const after = base.report ?? (await scanProgram(program, opts.trigger === 'schedule' ? 'schedule' : 'manual'));
    for (const pr of packageResults) {
      if (pr.status === 'skipped' || pr.reopen) continue;
      for (const id of pr.advisoryIds) {
        const still = after.findings.find((f) => f.advisoryId === id);
        if (pr.status === 'updated' && !still) {
          setOverride(program.id, id, { planStatus: 'shipped', note: '' });
        } else if (pr.status === 'updated' || pr.status === 'unchanged') {
          const plan = planAfterAdvisoryRemains(still?.blockReason);
          setOverride(program.id, id, {
            planStatus: plan,
            note:
              plan === 'blocked'
                ? (still?.blockDetail ?? 'Blocked. Apply is not offered again.')
                : 'Verify finished but the advisory is still present. Apply is not offered again.',
          });
        } else if (pr.status === 'failed') {
          setOverride(program.id, id, {
            planStatus: planAfterVerifyFailure(),
            note: pr.message.slice(0, 500),
          });
        }
      }
    }
    base.report = await scanProgram(program, opts.trigger === 'schedule' ? 'schedule' : 'manual');
  } else {
    for (const pr of packageResults) {
      if (pr.status === 'skipped' || pr.reopen) continue;
      for (const id of pr.advisoryIds) {
        if (pr.status === 'updated') {
          setOverride(program.id, id, {
            planStatus: 'open_with_note',
            note: 'Updated, but no post-apply scan ran. Apply is not offered again until a scan shows the advisory is gone.',
          });
        } else {
          setOverride(program.id, id, { planStatus: planAfterVerifyFailure(), note: pr.message.slice(0, 500) });
        }
      }
    }
    base.report = report;
  }

  return base;
}

/** Used by scheduler after a fleet scan */
export async function applyScheduledPatches(policy: AutoPatchPolicy): Promise<PatchJobResult | null> {
  if (policy === 'off') return null;
  return applyPatches({
    policy,
    trigger: 'schedule',
    rescan: true,
    verifyBuild: false,
    dryRun: false,
  });
}

export type { ProgramScanReport };
