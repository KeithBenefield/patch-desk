import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyFindingMeta,
  normalizeSeverity,
  statusFromFindings,
  summarizeFindings,
} from './urgency.js';
import {
  cargoRootExists,
  getOverride,
  loadPrograms,
  npmRootExists,
  resolveCargoRoot,
  resolveNpmRoot,
  saveReport,
} from './store.js';
import { scanSqliteLayer } from './sqlite.js';
import {
  applyGuardDecision,
  attributeFix,
  decideApply,
  parseNpmAuditJson,
  UNREADABLE_RANGE,
  type PeerDependent,
} from './semverGuard.js';
import { readCargoPackageVersion, readNpmPackageVersion, readPeerDependents } from './installedVersion.js';
import { updateBlockedFixesForPrograms } from './blockedFixes.js';
import { gatePreviewLine, readScriptMap } from './gates.js';
import { clearPreviewCache } from './previewStep.js';
import { attachVerdicts, loadProgramChains, nodeVersionAt, registryFor } from './verdictScan.js';
import type {
  AdvisorySeverity,
  Finding,
  ProgramCardStatus,
  ProgramConfig,
  ProgramScanReport,
  ScanLayerResult,
} from './types.js';

export type ScanTrigger = 'manual' | 'schedule' | 'cli';

function cargoHome(): string {
  return process.env.CARGO_HOME || path.join(os.homedir(), '.cargo');
}

function advisoryDbPath(): string {
  return path.join(cargoHome(), 'advisory-db');
}

function cargoAuditBin(): string | null {
  const exe = process.platform === 'win32' ? 'cargo-audit.exe' : 'cargo-audit';
  const dirs = [path.join(cargoHome(), 'bin'), ...(process.env.PATH ?? '').split(path.delimiter)];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function advisoryDbReady(): boolean {
  const db = advisoryDbPath();
  return fs.existsSync(path.join(db, '.git')) || fs.existsSync(path.join(db, 'crates'));
}

/** git/cargo-audit leave this behind if a fetch was killed; a stale file can stall the next fetch. */
function clearStaleAdvisoryLock(): void {
  const lock = path.join(cargoHome(), 'advisory-db..lock');
  try {
    if (!fs.existsSync(lock)) return;
    const ageMs = Date.now() - fs.statSync(lock).mtimeMs;
    if (ageMs > 10 * 60 * 1000) fs.unlinkSync(lock);
  } catch {
    /* ignore */
  }
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      shell: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* ignore */
  }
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
      killProcessTree(child.pid);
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

/** Fast PATH/fs check — do not spawn cargo (dashboard must stay non-blocking). */
export async function isCargoAuditAvailable(): Promise<boolean> {
  return cargoAuditBin() != null;
}

async function refreshAdvisoryDb(): Promise<void> {
  clearStaleAdvisoryLock();
  const db = advisoryDbPath();
  if (!fs.existsSync(path.join(db, '.git'))) return;
  await runCommand('git', ['fetch', '--quiet', 'origin'], db, { timeoutMs: 60_000 });
}

/** cargo-audit JSON shapes vary slightly by version; parse defensively. */
function parseAuditJson(stdout: string, programId: string): Finding[] {
  const text = stdout.trim();
  if (!text) return [];

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // Sometimes warnings precede JSON — try last {...} block
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      data = JSON.parse(text.slice(start, end + 1));
    } else {
      throw new Error('cargo audit produced non-JSON output');
    }
  }

  const root = data as Record<string, unknown>;
  const vulnerabilities =
    (root.vulnerabilities as Record<string, unknown> | undefined) ?? root;
  const list =
    (vulnerabilities as { list?: unknown[] }).list ??
    (root.vulnerabilities as unknown[]) ??
    [];

  const findings: Finding[] = [];
  const items = Array.isArray(list) ? list : [];

  for (const item of items) {
    const v = item as Record<string, unknown>;
    const advisory = (v.advisory ?? v) as Record<string, unknown>;
    const packageInfo = (v.package ?? v.package_info ?? {}) as Record<string, unknown>;

    const advisoryId = String(
      advisory.id ?? v.advisory_id ?? v.id ?? 'UNKNOWN'
    );
    const packageName = String(
      packageInfo.name ?? v.package_name ?? advisory.package ?? 'unknown'
    );
    const installedVersion =
      packageInfo.version != null ? String(packageInfo.version) : null;

    // cargo-audit puts `versions` on the vuln item, not always under `advisory`
    const versions = (v.versions ?? advisory.versions ?? {}) as Record<string, unknown>;
    let patchedVersions: string | null = null;
    if (Array.isArray(versions.patched) && versions.patched.length) {
      patchedVersions = versions.patched.map(String).join(', ');
    } else if (typeof versions.patched === 'string') {
      patchedVersions = versions.patched;
    } else if (v.patched_versions != null) {
      patchedVersions = String(v.patched_versions);
    }

    const cvss = (advisory.cvss ?? v.cvss) as { score?: number } | string | null | undefined;
    let severityRaw: unknown = advisory.severity ?? v.severity;
    if (severityRaw == null && cvss != null && typeof cvss === 'object' && cvss.score != null) {
      severityRaw = cvssToSeverity(Number(cvss.score));
    }
    // Heuristic when CVSS is absent: memory-corruption / code-execution → high
    if (severityRaw == null) {
      const cats = (advisory.categories ?? v.categories ?? []) as unknown[];
      const catStr = cats.map(String).join(' ').toLowerCase();
      if (/memory-corruption|code-execution|privilege/.test(catStr)) severityRaw = 'high';
      else if (/denial-of-service|crypto-failure/.test(catStr)) severityRaw = 'medium';
    }
    const severity = normalizeSeverity(severityRaw);

    const title = String(advisory.title ?? v.title ?? advisoryId);
    const url =
      advisory.url != null
        ? String(advisory.url)
        : advisoryId.startsWith('RUSTSEC-')
          ? `https://rustsec.org/advisories/${advisoryId}.html`
          : null;

    const fixRaw = (v.fix_available ?? v.fixAvailable ?? advisory.fix_available ?? advisory.fixAvailable) as
      | { name?: unknown; version?: unknown }
      | undefined;
    const attributed =
      fixRaw && typeof fixRaw === 'object' ? attributeFix(packageName, fixRaw) : null;

    const base = {
      advisoryId,
      title,
      severity,
      package: packageName,
      installedVersion,
      patchedVersions: attributed?.blockReason ? null : patchedVersions,
      url,
      source: 'cargo' as const,
      description:
        advisory.description != null ? String(advisory.description).slice(0, 500) : undefined,
      blockReason: attributed?.blockReason ?? null,
      blockDetail: attributed?.blockDetail ?? null,
      fixPackage: attributed?.fixPackage ?? null,
      proposedVersion: attributed?.proposedVersion ?? null,
    };

    findings.push(applyFindingMeta(base, getOverride(programId, advisoryId)));
  }

  // warnings / unmaintained (optional)
  const warnings = (root.warnings as Record<string, unknown[]> | unknown[]) ?? [];
  const warnList = Array.isArray(warnings)
    ? warnings
    : Object.values(warnings as Record<string, unknown[]>).flat();

  for (const w of warnList) {
    if (!w || typeof w !== 'object') continue;
    const rec = w as Record<string, unknown>;
    const kind = String(rec.kind ?? rec.type ?? 'warning');
    const packageInfo = (rec.package ?? {}) as Record<string, unknown>;
    const packageName = String(packageInfo.name ?? rec.package ?? 'unknown');
    const advisory = (rec.advisory ?? {}) as Record<string, unknown>;
    const advisoryId = String(
      advisory.id ?? rec.id ?? `WARN-${kind}-${packageName}`
    );
    if (findings.some((f) => f.advisoryId === advisoryId)) continue;

    const base = {
      advisoryId,
      title: String(advisory.title ?? `${kind}: ${packageName}`),
      severity: kind.toLowerCase().includes('unmaintained') ? ('low' as const) : ('info' as const),
      package: packageName,
      installedVersion: packageInfo.version != null ? String(packageInfo.version) : null,
      patchedVersions: null,
      url: advisory.url != null ? String(advisory.url) : null,
      source: 'cargo' as const,
      description: kind,
    };
    findings.push(applyFindingMeta(base, getOverride(programId, advisoryId)));
  }

  return findings;
}

function cvssToSeverity(score: number): AdvisorySeverity {
  if (score >= 9) return 'critical';
  if (score >= 7) return 'high';
  if (score >= 4) return 'medium';
  if (score > 0) return 'low';
  return 'unknown';
}

function findingsFromNpmAudit(stdout: string, programId: string): Finding[] {
  return parseNpmAuditJson(stdout).map((row) =>
    applyFindingMeta(row, getOverride(programId, row.advisoryId))
  );
}

function withInstalledVersions(
  findings: Finding[],
  npmRoot: string | null,
  cargoRoot: string | null
): Finding[] {
  return findings.map((finding) => {
    if (finding.installedVersion) return finding;
    if (finding.source === 'npm' && npmRoot) {
      const version = readNpmPackageVersion(npmRoot, finding.package);
      return version ? { ...finding, installedVersion: version } : finding;
    }
    if (finding.source !== 'npm' && cargoRoot) {
      const version = readCargoPackageVersion(cargoRoot, finding.package);
      return version ? { ...finding, installedVersion: version } : finding;
    }
    return finding;
  });
}

/** Already-satisfied, then parent-fix, downgrade, major, and peer. Accepted risk stays accepted. */
export function guardFindings(findings: Finding[], peers: PeerDependent[] = []): Finding[] {
  return findings.map((finding) => {
    const decision = decideApply({
      packageName: finding.package,
      installed: finding.installedVersion,
      patchedVersions: finding.patchedVersions ?? null,
      proposedVersion: finding.proposedVersion,
      blockReason: finding.blockReason,
      blockDetail: finding.blockDetail,
      fixPackage: finding.fixPackage,
      vulnerableRange: finding.vulnerableRange,
      patchedVersionsAreAdvisory: finding.patchedVersionsAreAdvisory,
      peers: finding.source === 'npm' ? peers : [],
    });
    return applyGuardDecision(finding, decision);
  });
}

function emptyCounts(): ProgramScanReport['counts'] {
  return { total: 0, emergency: 0, normal: 0, track: 0, closed: 0, bySeverity: {} };
}

type LayerScan = {
  ok: boolean;
  error?: string;
  findings: Finding[];
};

function npmLockfilePresent(npmRoot: string): boolean {
  return ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock'].some((f) =>
    fs.existsSync(path.join(npmRoot, f))
  );
}

async function scanCargoLayer(program: ProgramConfig, cargoRoot: string): Promise<LayerScan> {
  const lockFile = path.join(cargoRoot, 'Cargo.lock');
  const auditArgs = ['audit', '--json', '--file', lockFile, '--stale'];
  if (advisoryDbReady()) auditArgs.push('--no-fetch');

  const result = await runCommand('cargo', auditArgs, cargoRoot, { timeoutMs: 180_000 });

  const toolMissing =
    /no such command|isn'?t installed|not found|unknown command/i.test(result.stderr) ||
    (/cargo-audit/i.test(result.stderr) && result.code !== 0 && !result.stdout.trim());

  if (toolMissing && !result.stdout.trim()) {
    return {
      ok: false,
      error: 'cargo-audit not available. Install with: cargo install cargo-audit --locked',
      findings: [],
    };
  }

  let stdout = result.stdout;
  let stderr = result.stderr;
  let code = result.code;

  if (!stdout.trim() && !fs.existsSync(lockFile)) {
    const gen = await runCommand('cargo', ['generate-lockfile'], cargoRoot, { timeoutMs: 180_000 });
    if (gen.code === 0) {
      const retryArgs = ['audit', '--json', '--stale'];
      if (advisoryDbReady()) retryArgs.push('--no-fetch');
      const retry = await runCommand('cargo', retryArgs, cargoRoot, { timeoutMs: 180_000 });
      stdout = retry.stdout;
      stderr = retry.stderr;
      code = retry.code;
    } else {
      return {
        ok: false,
        error: `No Cargo.lock and generate-lockfile failed: ${gen.stderr || gen.stdout}`,
        findings: [],
      };
    }
  } else if (!stdout.trim()) {
    const retryArgs = ['audit', '--json', '--stale'];
    if (advisoryDbReady()) retryArgs.push('--no-fetch');
    const retry = await runCommand('cargo', retryArgs, cargoRoot, { timeoutMs: 180_000 });
    stdout = retry.stdout;
    stderr = retry.stderr;
    code = retry.code;
  }

  try {
    const findings = parseAuditJson(stdout, program.id);
    if (findings.length === 0 && code !== 0 && /error/i.test(stderr)) {
      return {
        ok: false,
        error: stderr.trim() || `cargo audit exited ${code}`,
        findings: [],
      };
    }
    return { ok: true, findings };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      findings: [],
    };
  }
}

async function scanNpmLayer(program: ProgramConfig, npmRoot: string): Promise<LayerScan> {
  if (!fs.existsSync(path.join(npmRoot, 'package.json'))) {
    return { ok: false, error: `package.json not found at ${npmRoot}`, findings: [] };
  }
  if (!npmLockfilePresent(npmRoot)) {
    return {
      ok: false,
      error: `No lockfile in ${npmRoot} (need package-lock.json, pnpm-lock.yaml, or yarn.lock)`,
      findings: [],
    };
  }

  const result = await runCommand('npm', ['audit', '--json'], npmRoot, { timeoutMs: 120_000 });
  const output = result.stdout.trim() ? result.stdout : result.stderr;
  const missing =
    /not recognized|not found|enoent|npm is not/i.test(result.stderr) && !result.stdout.trim();
  if (missing) {
    return { ok: false, error: 'npm not available on PATH', findings: [] };
  }

  try {
    const findings = findingsFromNpmAudit(output, program.id);
    return { ok: true, findings };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      findings: [],
    };
  }
}

function isNpmOnPath(): boolean {
  const exe = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    try {
      if (fs.existsSync(path.join(dir, exe))) return true;
      if (process.platform === 'win32' && fs.existsSync(path.join(dir, 'npm.exe'))) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

export async function isNpmAuditAvailable(): Promise<boolean> {
  return isNpmOnPath();
}

function statusFromReport(ok: boolean, findings: Finding[], enabled: boolean): ProgramCardStatus {
  return statusFromFindings(ok, findings, enabled);
}

export async function scanProgram(
  program: ProgramConfig,
  trigger: ScanTrigger
): Promise<ProgramScanReport> {
  const scannedAt = new Date().toISOString();
  const cargoRoot = resolveCargoRoot(program);
  const npmRoot = resolveNpmRoot(program);

  const baseReport = {
    programId: program.id,
    programName: program.name,
    scannedAt,
    trigger,
    cargoRoot: cargoRoot ?? undefined,
    npmRoot: npmRoot ?? undefined,
  };

  if (!program.enabled) {
    const report: ProgramScanReport = {
      ...baseReport,
      ok: true,
      tool: 'cargo+npm',
      findings: [],
      counts: emptyCounts(),
      status: 'disabled',
    };
    saveReport(report);
    return report;
  }

  const hasCargo = Boolean(cargoRoot && fs.existsSync(path.join(cargoRoot, 'Cargo.toml')));
  const hasNpm = Boolean(npmRoot && fs.existsSync(path.join(npmRoot, 'package.json')));

  if (!hasCargo && !hasNpm) {
    const report: ProgramScanReport = {
      ...baseReport,
      ok: false,
      error: cargoRoot
        ? `Cargo.toml not found at ${cargoRoot}`
        : npmRoot
          ? `package.json not found at ${npmRoot}`
          : 'No cargo or npm root configured',
      tool: 'cargo+npm',
      findings: [],
      counts: emptyCounts(),
      status: 'scan_failed',
    };
    saveReport(report);
    return report;
  }

  const layers: ScanLayerResult[] = [];
  const findings: Finding[] = [];

  if (hasCargo && cargoRoot) {
    const cargo = await scanCargoLayer(program, cargoRoot);
    layers.push({
      id: 'cargo',
      tool: 'cargo-audit',
      ok: cargo.ok,
      error: cargo.error,
      findingCount: cargo.findings.length,
    });
    findings.push(...cargo.findings);

    const sqlite = scanSqliteLayer(program, cargoRoot);
    if (sqlite.findings.length || sqlite.error) {
      layers.push({
        id: 'sqlite',
        tool: 'sqlite-bundled',
        ok: sqlite.ok,
        error: sqlite.error,
        findingCount: sqlite.findings.length,
      });
      findings.push(...sqlite.findings);
    }
  }

  if (hasNpm && npmRoot) {
    const npm = await scanNpmLayer(program, npmRoot);
    layers.push({
      id: 'npm',
      tool: 'npm-audit',
      ok: npm.ok,
      error: npm.error,
      findingCount: npm.findings.length,
    });
    findings.push(...npm.findings);
  }

  const layerErrors = layers.filter((l) => !l.ok && l.error).map((l) => `${l.id}: ${l.error}`);
  const anyOk = layers.some((l) => l.ok);
  const allOk = layers.length > 0 && layers.every((l) => l.ok);
  const parsedAnything = findings.length > 0 || anyOk;
  const peers = npmRoot ? readPeerDependents(npmRoot) : [];
  const guarded = guardFindings(withInstalledVersions(findings, npmRoot, cargoRoot), peers);
  const run = (command: string, args: string[], cwd?: string) =>
    runCommand(command, args, cwd || npmRoot || cargoRoot || process.cwd());
  const chains = await loadProgramChains({ npmRoot, cargoRoot }, run);
  const attached = await attachVerdicts(guarded, {
    npm: chains.npm,
    cargo: chains.cargo,
    directs: chains.directs,
    npmCopies: chains.npmCopies,
    registry: registryFor(run),
    peers,
    nodeVersion: nodeVersionAt(npmRoot),
  });
  const ok = allOk || (parsedAnything && attached.findings.length > 0);
  const counts = summarizeFindings(attached.findings);
  const unreadRanges = [
    ...new Set(
      attached.findings
        .map((f) => f.verdictReason ?? '')
        .filter((reason) => reason.startsWith(UNREADABLE_RANGE))
        .map((reason) => reason.slice(UNREADABLE_RANGE.length).replace(/; check by hand$/, '').trim())
        .filter(Boolean)
    ),
  ];
  const report: ProgramScanReport = {
    ...baseReport,
    ok,
    error: layerErrors.length ? layerErrors.join('; ') : undefined,
    tool: layers.map((l) => l.tool).join('+') || 'cargo+npm',
    layers,
    findings: attached.findings,
    applyOrder: attached.applyOrder,
    unreadRanges: unreadRanges.length ? unreadRanges : undefined,
    gatePreview: gatePreviewLine({
      npm: Boolean(hasNpm && npmRoot),
      scripts: npmRoot && fs.existsSync(path.join(npmRoot, 'package.json'))
        ? readScriptMap(fs.readFileSync(path.join(npmRoot, 'package.json'), 'utf8'))
        : null,
      cargo: Boolean(hasCargo && cargoRoot),
      hasLib: chains.cargoHasLib,
    }),
    counts,
    status: parsedAnything
      ? statusFromReport(true, attached.findings, program.enabled)
      : 'scan_failed',
  };
  saveReport(report);
  clearPreviewCache(program.id);
  if (allOk) {
    updateBlockedFixesForPrograms([
      { programId: program.id, findings: attached.findings, applyOrder: attached.applyOrder },
    ]);
  }
  return report;
}

export async function scanPrograms(
  programIds: string[] | undefined,
  trigger: ScanTrigger
): Promise<ProgramScanReport[]> {
  const { finishJob, progressInRange, startJob, updateJob } = await import('./jobs.js');

  const all = loadPrograms();
  const selected = programIds?.length
    ? all.filter((p) => programIds.includes(p.id))
    : all.filter((p) => p.enabled);

  startJob({
    kind: 'scan',
    label: 'Scanning programs…',
    detail: selected.map((p) => p.name).join(', '),
    stepTotal: selected.length,
  });

  const reports: ProgramScanReport[] = [];
  try {
    updateJob({
      percent: 2,
      label: 'Updating RustSec advisory database…',
      detail: advisoryDbPath(),
    });
    await refreshAdvisoryDb();

    for (let i = 0; i < selected.length; i++) {
      const program = selected[i]!;
      updateJob({
        percent: progressInRange(5, 95, i, Math.max(1, selected.length)),
        step: i + 1,
        stepTotal: selected.length,
        label: `Scanning ${program.name}`,
        detail: `cargo audit + npm audit · ${i + 1} of ${selected.length}`,
        programId: program.id,
        programName: program.name,
      });
      // Sequential — cargo audit hits network advisory DB; avoid stampedes
      reports.push(await scanProgram(program, trigger));
    }
    finishJob(true, 'Scan complete', `${reports.length} program(s)`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    finishJob(false, 'Scan failed', msg, msg);
    throw e;
  }
  return reports;
}

export function cardStatusForProgram(program: ProgramConfig): ProgramCardStatus {
  if (!program.enabled) return 'disabled';
  if (!cargoRootExists(program) && !npmRootExists(program)) return 'scan_failed';
  return 'never_scanned';
}
