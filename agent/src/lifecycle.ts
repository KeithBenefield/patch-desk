import { execSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, resolveRepoPath } from './paths.js';
import {
  ensureDataDirs,
  loadLatestReport,
  loadPrograms,
  setOverride,
} from './store.js';
import { scanProgram } from './scan.js';
import { mergeChangelog } from './changelogEdit.js';
import { buildSmokeChildEnv } from './smokeEnv.js';
import { applyPostBuildCopies, postBuildCopyPreview } from './postBuildCopy.js';
import {
  checkNightlyBackupFile,
  filterReleaseStagePaths,
  isReleaseStagePath,
  nightlyBackupPath,
} from './releaseSafety.js';
import { restoreFiles, snapshotFiles, type ByteFile } from './rollback.js';
import type {
  CommandCwdKey,
  ProgramCommand,
  ProgramConfig,
  ProgramLifecycleState,
  ProgramRunState,
  ReleaseRequest,
  ReleaseResult,
  VersionBump,
  VersionFileRef,
} from './types.js';

type LiveRun = {
  child: ChildProcess | null;
  /** cargo build process while preparing smoke binary */
  buildChild: ChildProcess | null;
  state: ProgramRunState;
  logStream: fs.WriteStream | null;
  logFd?: number;
  /** True once we have seen the real app .exe (user can close it later) */
  appSeen: boolean;
  /** True once we saw a non-zero main window handle */
  windowSeen: boolean;
  /** Consecutive polls where process exists but has no window */
  headlessPolls: number;
  /** Consecutive polls where process is missing (avoid flapping on restart) */
  missingPolls: number;
  /** 'binary' = direct .exe smoke test; 'dev' = tauri dev / cargo run; 'building' = cargo build in progress */
  mode: 'binary' | 'dev' | 'building';
  watchTimer: ReturnType<typeof setInterval> | null;
};

const liveRuns = new Map<string, LiveRun>();
/** Prevent re-entrant stop from the watcher */
const stopping = new Set<string>();
const LIFECYCLE_DIR = () => path.join(DATA_DIR, 'lifecycle');
const RUNS_DIR = () => path.join(DATA_DIR, 'runs');

function lifecyclePath(programId: string): string {
  return path.join(LIFECYCLE_DIR(), `${programId}.json`);
}

function defaultRunState(programId: string): ProgramRunState {
  return {
    programId,
    running: false,
    pid: null,
    startedAt: null,
    command: null,
    lastExitCode: null,
    lastExitAt: null,
    logPath: null,
  };
}

function emptyLifecycle(programId: string): ProgramLifecycleState {
  const live = liveRuns.get(programId);
  return {
    programId,
    version: readCurrentVersion(getProgram(programId)),
    run: live?.state ?? defaultRunState(programId),
    verifiedAt: null,
    lastBuildAt: null,
    lastBuildOk: null,
    lastBuildVersion: null,
    lastReleaseAt: null,
    lastReleaseVersion: null,
    lastCommitSha: null,
    lastReleaseSecurityPatch: null,
    lastReleaseNote: null,
  };
}

function isProcessNameRunning(names: string[]): boolean {
  if (!names.length || process.platform !== 'win32') return false;
  try {
    for (const name of names) {
      const image = name.toLowerCase().endsWith('.exe') ? name : `${name}.exe`;
      const out = execSync(`tasklist /FI "IMAGENAME eq ${image}" /NH`, {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 2500,
      });
      if (out.toLowerCase().includes(image.toLowerCase())) return true;
    }
  } catch {
    /* ignore — tasklist /FI can hang tens of seconds on this machine */
  }
  return false;
}

function clearWatch(live: LiveRun | undefined): void {
  if (live?.watchTimer) {
    clearInterval(live.watchTimer);
    live.watchTimer = null;
  }
}

/** Kill anything LISTENING on these ports (orphaned Vite after app close). */
function killPortListeners(ports: number[]): void {
  if (process.platform !== 'win32' || !ports.length) return;
  try {
    const out = execSync('netstat -ano', { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    const pids = new Set<number>();
    for (const port of ports) {
      for (const line of out.split(/\r?\n/)) {
        if (!/LISTENING/i.test(line)) continue;
        if (!line.includes(`:${port}`)) continue;
        const m = line.trim().match(/(\d+)\s*$/);
        if (m) {
          const pid = Number(m[1]);
          if (pid > 4) pids.add(pid);
        }
      }
    }
    for (const pid of pids) {
      try {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
          shell: true,
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * Watch a live launch: when the real app .exe appears then disappears (user closed the window),
 * tear down the leftover npm/tauri/vite tree so it doesn't hang forever.
 */
function startRunWatcher(programId: string): void {
  const live = liveRuns.get(programId);
  if (!live) return;
  clearWatch(live);
  live.watchTimer = setInterval(() => {
    try {
      reconcileLiveRun(programId);
    } catch {
      /* ignore */
    }
  }, 2500);
}

function processHasMainWindow(names: string[]): boolean {
  if (!names.length || process.platform !== 'win32') return false;
  try {
    for (const name of names) {
      const n = name.replace(/\.exe$/i, '').replace(/'/g, "''");
      const out = execSync(
        `powershell -NoProfile -Command "(Get-Process -Name '${n}' -EA SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }).Count"`,
        { encoding: 'utf8', windowsHide: true, timeout: 2500 }
      );
      if (Number(out.trim()) > 0) return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

function reconcileLiveRun(programId: string): void {
  if (stopping.has(programId)) return;
  const program = getProgram(programId);
  const live = liveRuns.get(programId);
  if (!program || !live) return;

  const names = program.processNames ?? [];
  const appUp = names.length > 0 && isProcessNameRunning(names);
  const hasWindow = appUp && processHasMainWindow(names);
  const childGone =
    live.mode !== 'building' &&
    live.child != null &&
    (live.child.exitCode !== null || live.child.signalCode !== null || live.child.killed);

  // Still compiling smoke binary — don't treat as dead
  if (live.mode === 'building') {
    live.state.running = true;
    live.state.command = live.state.command ?? 'cargo build --release (smoke prepare)';
    return;
  }

  if (appUp) {
    live.missingPolls = 0;
    if (!live.appSeen) {
      live.appSeen = true;
      try {
        if (live.state.logPath) {
          fs.appendFileSync(live.state.logPath, '\n[watch] app process detected\n', 'utf8');
        }
      } catch {
        /* ignore */
      }
    }
    if (hasWindow) {
      live.windowSeen = true;
      live.headlessPolls = 0;
    } else if (live.windowSeen) {
      // Only treat as hung if we *previously* saw a real window, then lost it for a while.
      // Do NOT kill binary mode just because PowerShell couldn't read HWND yet — that was
      // closing the app ~seconds after launch.
      live.headlessPolls += 1;
      if (live.headlessPolls >= 8) {
        try {
          if (live.state.logPath) {
            fs.appendFileSync(
              live.state.logPath,
              '\n[watch] app lost its window — stopping leftover processes\n',
              'utf8'
            );
          }
        } catch {
          /* ignore */
        }
        stopProgram(programId);
        return;
      }
    }
    live.state.running = true;
    return;
  }

  // App .exe not running
  live.headlessPolls = 0;
  if (live.appSeen) {
    live.missingPolls += 1;
    // Require 2 consecutive misses so a brief tauri restart doesn't kill the tree
    if (live.missingPolls < 2) return;
    try {
      if (live.state.logPath) {
        fs.appendFileSync(
          live.state.logPath,
          '\n[watch] app closed — stopping remaining dev processes\n',
          'utf8'
        );
      }
    } catch {
      /* ignore */
    }
    stopProgram(programId);
    return;
  }

  // Never saw app yet (still compiling) — if root spawn already died, clean up
  if (childGone) {
    try {
      if (live.state.logPath) {
        fs.appendFileSync(
          live.state.logPath,
          '\n[watch] launcher process exited before app window — cleaning up\n',
          'utf8'
        );
      }
    } catch {
      /* ignore */
    }
    stopProgram(programId);
  }
}

/** Find an existing built .exe (may be stale vs Cargo.lock). */
function findBuiltBinary(program: ProgramConfig): string | null {
  const cargoRoot = resolveProgramRoot(program, 'cargo');
  if (!cargoRoot) return null;
  const names = program.processNames?.length ? program.processNames : [program.id];
  for (const n of names) {
    const base = n.replace(/\.exe$/i, '');
    for (const profile of ['release', 'debug'] as const) {
      const candidate = path.join(cargoRoot, 'target', profile, `${base}.exe`);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function cargoLockPath(program: ProgramConfig): string | null {
  const cargoRoot = resolveProgramRoot(program, 'cargo');
  if (!cargoRoot) return null;
  const lock = path.join(cargoRoot, 'Cargo.lock');
  return fs.existsSync(lock) ? lock : null;
}

/** True if Cargo.lock (or Cargo.toml) is newer than the binary — patches not baked in yet. */
function binaryIsStaleVsLockfile(program: ProgramConfig, binary: string): boolean {
  try {
    const binMtime = fs.statSync(binary).mtimeMs;
    const lock = cargoLockPath(program);
    if (lock && fs.statSync(lock).mtimeMs > binMtime) return true;
    const cargoRoot = resolveProgramRoot(program, 'cargo');
    if (cargoRoot) {
      const toml = path.join(cargoRoot, 'Cargo.toml');
      if (fs.existsSync(toml) && fs.statSync(toml).mtimeMs > binMtime) return true;
    }
  } catch {
    return true;
  }
  return false;
}

/**
 * Build a *production* Tauri/Rust binary that embeds the frontend.
 *
 * Critical: bare `cargo build --release` is not enough for Tauri apps if dist is
 * stale or the binary was produced in a way that still points at devUrl
 * (http://localhost:5173) — that shows Chromium "can't find the page" with no Vite.
 *
 * Pipeline for tauri-rust:
 *   1) npm run build  (fresh dist/)
 *   2) cargo build --release  (embed dist)
 * For plain rust-bin: cargo build --release only.
 */
function rebuildForSmokeAsync(
  program: ProgramConfig,
  logPath: string,
  onChild: (child: ChildProcess) => void
): Promise<{ ok: boolean; binary: string | null; detail: string }> {
  const cargoRoot = resolveProgramRoot(program, 'cargo');
  if (!cargoRoot) {
    return Promise.resolve({ ok: false, binary: null, detail: 'no cargo root' });
  }

  const names = program.processNames?.length ? program.processNames : [program.id];
  const base = names[0]!.replace(/\.exe$/i, '');
  const releaseBin = path.join(cargoRoot, 'target', 'release', `${base}.exe`);
  const npmRoot = resolveProgramRoot(program, 'npm');

  const runStep = (
    cmdline: string,
    stepCwd: string
  ): Promise<{ code: number | null; err?: string }> =>
    new Promise((resolve) => {
      fs.appendFileSync(logPath, `\n[rebuild] $ ${cmdline}\ncwd: ${stepCwd}\n`, 'utf8');
      const outFd = fs.openSync(logPath, 'a');
      const child = spawn(cmdline, {
        cwd: stepCwd,
        env: { ...process.env },
        shell: true,
        windowsHide: true,
        stdio: ['ignore', outFd, outFd],
      });
      onChild(child);
      child.on('error', (err) => {
        try {
          fs.closeSync(outFd);
        } catch {
          /* ignore */
        }
        resolve({ code: 1, err: err.message });
      });
      child.on('close', (code) => {
        try {
          fs.closeSync(outFd);
        } catch {
          /* ignore */
        }
        resolve({ code });
      });
    });

  return (async () => {
    // Step 1 — frontend for Tauri so release binary does not load localhost:5173 empty
    if (program.kind === 'tauri-rust' && npmRoot) {
      const fe = await runStep('npm run build', npmRoot);
      if (fe.code !== 0) {
        return {
          ok: false,
          binary: findBuiltBinary(program),
          detail: `npm run build failed (exit ${fe.code}). Without dist/, the app shows "can't find the page".`,
        };
      }
    }

    // Step 2 — Rust release with default features (includes custom-protocol for Tauri
    // so WebView loads embedded dist/, not http://localhost:517x).
    const re = await runStep('cargo build --release', cargoRoot);
    if (re.code !== 0) {
      return {
        ok: false,
        binary: findBuiltBinary(program),
        detail: `cargo build --release failed (exit ${re.code})${re.err ? `: ${re.err}` : ''}`,
      };
    }

    if (fs.existsSync(releaseBin)) {
      // Sanity: production binary must not be the only story — log note about devUrl
      fs.appendFileSync(
        logPath,
        `[rebuild] ok → ${releaseBin}\n` +
          `[rebuild] note: if UI still says can't find the page, dist/ was empty or not embedded; use full tauri build.\n`,
        'utf8'
      );
      return { ok: true, binary: releaseBin, detail: `rebuilt ${releaseBin}` };
    }

    const fallback = findBuiltBinary(program);
    return {
      ok: Boolean(fallback),
      binary: fallback,
      detail: fallback ? `using ${fallback}` : 'build finished but no exe found',
    };
  })();
}

export function loadLifecycle(programId: string): ProgramLifecycleState {
  ensureDataDirs();
  fs.mkdirSync(LIFECYCLE_DIR(), { recursive: true });
  const p = lifecyclePath(programId);
  const live = liveRuns.get(programId);
  const program = getProgram(programId);
  if (!fs.existsSync(p)) {
    return emptyLifecycle(programId);
  }
  try {
    const saved = JSON.parse(fs.readFileSync(p, 'utf8')) as ProgramLifecycleState;

    if (live) {
      // Active session in this agent process — watcher owns transitions
      saved.run = { ...live.state };
    } else if (saved.run?.running) {
      // Sticky flag from a previous agent process. Do not call tasklist here:
      // `tasklist /FI` can take 25s+ per image and execSync freezes the whole
      // agent, so the dashboard never loads.
      saved.run = {
        ...saved.run,
        running: false,
        pid: null,
        lastExitAt: saved.run.lastExitAt ?? new Date().toISOString(),
      };
    }

    saved.version = readCurrentVersion(program) ?? saved.version;
    return saved;
  } catch {
    return emptyLifecycle(programId);
  }
}

function saveLifecycle(state: ProgramLifecycleState): void {
  ensureDataDirs();
  fs.mkdirSync(LIFECYCLE_DIR(), { recursive: true });
  fs.writeFileSync(lifecyclePath(state.programId), `${JSON.stringify(state, null, 2)}\n`);
}

function getProgram(programId: string): ProgramConfig | undefined {
  return loadPrograms().find((p) => p.id === programId);
}

export function resolveProgramRoot(
  program: ProgramConfig,
  key: CommandCwdKey
): string | null {
  const rel =
    key === 'cargo'
      ? program.roots.cargo
      : key === 'npm'
        ? program.roots.npm
        : program.roots.repo ?? program.roots.npm ?? program.roots.cargo;
  if (!rel) return null;
  return resolveRepoPath(rel);
}

function resolveCommandCwd(program: ProgramConfig, cmd: ProgramCommand): string {
  const root = resolveProgramRoot(program, cmd.cwd);
  if (!root || !fs.existsSync(root)) {
    throw new Error(`Command cwd root missing (${cmd.cwd}) for ${program.id}`);
  }
  return root;
}

function runShell(
  command: string,
  args: string[],
  cwd: string,
  opts?: { timeoutMs?: number }
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      shell: true,
      windowsHide: true,
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      resolve({ code, stdout, stderr });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (opts?.timeoutMs) {
      timer = setTimeout(() => {
        child.kill();
        stderr += `\n[timeout after ${opts.timeoutMs}ms]`;
        finish(1);
      }, opts.timeoutMs);
    }
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      finish(1);
      stderr += `\n${err.message}`;
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      finish(code);
    });
  });
}

export function readCurrentVersion(program: ProgramConfig | undefined): string | null {
  if (!program?.versionFiles?.length) {
    // fall back to Cargo.toml package version
    if (program?.roots.cargo) {
      const cargoToml = path.join(resolveRepoPath(program.roots.cargo), 'Cargo.toml');
      return readVersionFromFile(cargoToml);
    }
    return null;
  }
  for (const vf of program.versionFiles) {
    const root = resolveProgramRoot(program, vf.root);
    if (!root) continue;
    const full = path.join(root, vf.path);
    const v = readVersionFromFile(full);
    if (v) return v;
  }
  return null;
}

function readVersionFromFile(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  const text = fs.readFileSync(filePath, 'utf8');
  // package.json, tauri.conf.json, etc. — top-level "version"
  if (filePath.endsWith('.json')) {
    try {
      const j = JSON.parse(text) as { version?: string };
      return j.version ?? null;
    } catch {
      return null;
    }
  }
  // Cargo.toml — first package version near top
  const m = text.match(/^\s*version\s*=\s*"([^"]+)"/m);
  return m?.[1] ?? null;
}

export function bumpSemver(version: string, bump: VersionBump): string {
  if (bump === 'none') return version;
  const cleaned = version.replace(/^v/, '');
  const parts = cleaned.split('.').map((p) => parseInt(p.replace(/[^0-9].*$/, ''), 10));
  let major = parts[0] || 0;
  let minor = parts[1] || 0;
  let patch = parts[2] || 0;
  if (bump === 'major') {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (bump === 'minor') {
    minor += 1;
    patch = 0;
  } else {
    patch += 1;
  }
  return `${major}.${minor}.${patch}`;
}

function writeVersionToFile(filePath: string, newVersion: string): void {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Version file missing: ${filePath}`);
  }
  let text = fs.readFileSync(filePath, 'utf8');
  // package.json + tauri.conf.json (installer product version / NSIS name)
  if (filePath.endsWith('.json')) {
    const j = JSON.parse(text) as Record<string, unknown>;
    if (typeof j.version !== 'string') {
      throw new Error(`No top-level string "version" in ${filePath}`);
    }
    j.version = newVersion;
    fs.writeFileSync(filePath, `${JSON.stringify(j, null, 2)}\n`, 'utf8');
    return;
  }
  // Cargo.toml — only the package version line (first match)
  let replaced = false;
  text = text.replace(/^(\s*version\s*=\s*")([^"]+)(")/m, (_m, a, _old, c) => {
    replaced = true;
    return `${a}${newVersion}${c}`;
  });
  if (!replaced) throw new Error(`No version field in ${filePath}`);
  fs.writeFileSync(filePath, text, 'utf8');
}

function bumpProgramVersions(
  program: ProgramConfig,
  bump: VersionBump
): { before: string | null; after: string | null; files: string[] } {
  const before = readCurrentVersion(program);
  if (!before) throw new Error('Could not read current version');
  const after = bumpSemver(before, bump);
  if (bump === 'none') return { before, after: before, files: [] };

  const files: string[] = [];
  const refs: VersionFileRef[] = program.versionFiles?.length
    ? program.versionFiles
    : [{ root: 'cargo', path: 'Cargo.toml' }];

  for (const vf of refs) {
    const root = resolveProgramRoot(program, vf.root);
    if (!root) throw new Error(`Missing root ${vf.root}`);
    const full = path.join(root, vf.path);
    writeVersionToFile(full, after);
    files.push(full);
  }
  return { before, after, files };
}

function lastPatchPackages(programId: string): {
  package: string;
  status: string;
  versionBefore: string | null;
  versionAfter: string | null;
  advisoryIds: string[];
}[] {
  const patchLatest = path.join(DATA_DIR, 'patches', 'latest.json');
  if (!fs.existsSync(patchLatest)) return [];
  try {
    const job = JSON.parse(fs.readFileSync(patchLatest, 'utf8')) as {
      programs?: {
        programId: string;
        packages?: {
          package: string;
          status: string;
          versionBefore: string | null;
          versionAfter: string | null;
          advisoryIds: string[];
        }[];
      }[];
    };
    return job.programs?.find((p) => p.programId === programId)?.packages ?? [];
  } catch {
    return [];
  }
}

export function defaultSecurityReleaseNote(programId: string): string {
  const pkgs = lastPatchPackages(programId).filter(
    (p) => p.status === 'updated' || p.status === 'unchanged'
  );
  const bits: string[] = [];
  if (pkgs.length) {
    bits.push(
      pkgs
        .map((p) =>
          p.versionBefore && p.versionAfter && p.versionBefore !== p.versionAfter
            ? `${p.package} ${p.versionBefore} → ${p.versionAfter}`
            : p.package
        )
        .join('; ')
    );
  }
  const report = loadLatestReport(programId);
  const sqliteN = report?.findings.filter((f) => f.source === 'sqlite').length ?? 0;
  if (sqliteN) bits.push(`${sqliteN} bundled SQLite CVE(s)`);
  if (!bits.length) return 'Patch Desk dependency / advisory follow-up.';
  return `Security patches: ${bits.join('. ')}.`;
}

function buildChangelogEntry(
  program: ProgramConfig,
  versionAfter: string,
  note?: string,
  securityPatch = true
): string {
  const report = loadLatestReport(program.id);
  const lines: string[] = [];
  const date = new Date().toISOString().slice(0, 10);
  lines.push(
    securityPatch
      ? `## ${versionAfter} — ${date} (security patches)`
      : `## ${versionAfter} — ${date}`
  );
  lines.push('');
  if (securityPatch) {
    lines.push(
      'Built from Patch Desk to ship dependency / advisory fixes. The desk records this version as a security-patch release.'
    );
  } else {
    lines.push('Patch Desk release.');
  }
  lines.push('');

  if (report?.findings?.length) {
    const interesting = report.findings.filter(
      (f) =>
        f.planStatus === 'shipped' ||
        f.planStatus === 'in_progress' ||
        f.urgency === 'emergency' ||
        f.urgency === 'normal'
    );
    const minePkgs = lastPatchPackages(program.id);
    if (minePkgs.length) {
      lines.push('### Lockfile updates');
      for (const pkg of minePkgs) {
        if (pkg.status === 'updated' || pkg.status === 'unchanged') {
          lines.push(
            `- \`${pkg.package}\`: ${pkg.versionBefore ?? '?'} → ${pkg.versionAfter ?? '?'} (${pkg.status}) [${pkg.advisoryIds.join(', ')}]`
          );
        }
      }
      lines.push('');
    }

    if (interesting.length) {
      lines.push('### Advisories tracked');
      for (const f of interesting.slice(0, 40)) {
        lines.push(
          `- ${f.advisoryId} **${f.package}**@${f.installedVersion ?? '?'} (${f.urgency}, ${f.planStatus}) — ${f.title}`
        );
      }
      lines.push('');
    }
  }

  if (note?.trim()) {
    lines.push('### Notes');
    lines.push(note.trim());
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  return lines.join('\n');
}

function portInUse(port: number): boolean {
  try {
    const out = execSync('netstat -ano', { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    const re = new RegExp(`:${port}\\s+.*LISTENING`, 'i');
    return re.test(out);
  } catch {
    return false;
  }
}

function killByProcessNames(names: string[]): void {
  for (const name of names) {
    const image = name.toLowerCase().endsWith('.exe') ? name : `${name}.exe`;
    try {
      spawn('taskkill', ['/IM', image, '/T', '/F'], {
        shell: true,
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      /* ignore */
    }
  }
}

/**
 * Force a process's main window onto the primary monitor and foreground.
 * Handles: minimized, off-screen, behind Patch Desk, empty title with valid HWND.
 */
function forceShowScript(processNames: string[]): string {
  const namesList = processNames.map((n) => n.replace(/\.exe$/i, '').replace(/'/g, "''")).join("','");
  return `
$names = @('${namesList}')
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class SdForce {
  public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
'@
function Force-Show([System.Diagnostics.Process]$p) {
  $h = $p.MainWindowHandle
  if ($h -eq [IntPtr]::Zero) { return $false }
  # Restore if minimized
  if ([SdForce]::IsIconic($h)) { [void][SdForce]::ShowWindow($h, 9) }
  else { [void][SdForce]::ShowWindow($h, 5) }
  # Pull onto primary monitor if off-screen / weird coords
  $rect = New-Object SdForce+RECT
  [void][SdForce]::GetWindowRect($h, [ref]$rect)
  $w = [Math]::Max(800, $rect.Right - $rect.Left)
  $ht = [Math]::Max(600, $rect.Bottom - $rect.Top)
  $x = $rect.Left; $y = $rect.Top
  if ($x -lt -100 -or $y -lt -100 -or $x -gt 5000 -or $y -gt 3000 -or $w -lt 100 -or $ht -lt 100) {
    $x = 80; $y = 80; $w = 1280; $ht = 800
  }
  # Flash topmost to steal activation, then clear
  [void][SdForce]::AllowSetForegroundWindow(-1)
  [void][SdForce]::SetWindowPos($h, [SdForce]::HWND_TOPMOST, $x, $y, $w, $ht, 0x0040)
  [void][SdForce]::BringWindowToTop($h)
  [void][SdForce]::SetForegroundWindow($h)
  Start-Sleep -Milliseconds 80
  [void][SdForce]::SetWindowPos($h, [SdForce]::HWND_NOTOPMOST, $x, $y, $w, $ht, 0x0040)
  [void][SdForce]::SetForegroundWindow($h)
  Write-Output ("shown pid=" + $p.Id + " title=[" + $p.MainWindowTitle + "] hwnd=" + $h + " pos=" + $x + "," + $y + " size=" + $w + "x" + $ht)
  return $true
}
for ($i = 0; $i -lt 90; $i++) {
  foreach ($n in $names) {
    $procs = Get-Process -Name $n -ErrorAction SilentlyContinue
    foreach ($p in $procs) {
      if ($p.MainWindowHandle -ne [IntPtr]::Zero) {
        if (Force-Show $p) { exit 0 }
      }
    }
  }
  Start-Sleep -Seconds 2
}
Write-Output "timeout: process may be running without a visible window"
exit 1
`;
}

/** Poll until window exists, then force-show on primary monitor. */
async function focusWhenReady(processNames: string[], logPath: string): Promise<void> {
  if (process.platform !== 'win32' || !processNames.length) return;
  const ps = forceShowScript(processNames);
  try {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout?.on('data', (d) => {
      out += String(d);
    });
    child.stderr?.on('data', (d) => {
      out += String(d);
    });
    child.on('close', () => {
      try {
        fs.appendFileSync(logPath, `\n[focus] ${out.trim()}\n`, 'utf8');
      } catch {
        /* ignore */
      }
    });
  } catch (e) {
    try {
      fs.appendFileSync(logPath, `\n[focus error] ${e}\n`, 'utf8');
    } catch {
      /* ignore */
    }
  }
}

/** Immediate force-show for a running program (API / Show window button). */
export function showProgramWindow(programId: string): { ok: boolean; detail: string } {
  const program = getProgram(programId);
  if (!program?.processNames?.length) {
    return { ok: false, detail: 'No processNames configured' };
  }
  if (process.platform !== 'win32') {
    return { ok: false, detail: 'Windows only' };
  }
  if (!isProcessNameRunning(program.processNames)) {
    return { ok: false, detail: 'App process not running — click Run app first' };
  }
  try {
    ensureDataDirs();
    fs.mkdirSync(RUNS_DIR(), { recursive: true });
    const scriptPath = path.join(RUNS_DIR(), `_show-${programId}.ps1`);
    // One-shot script (no long poll loop)
    const once = forceShowScript(program.processNames).replace(
      'for ($i = 0; $i -lt 90; $i++)',
      'for ($i = 0; $i -lt 1; $i++)'
    );
    fs.writeFileSync(scriptPath, once, 'utf8');
    const out = execSync(
      `powershell -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"`,
      { encoding: 'utf8', windowsHide: true, timeout: 20000 }
    );
    const life = loadLifecycle(programId);
    if (life.run.logPath) {
      try {
        fs.appendFileSync(life.run.logPath, `\n[show] ${out.trim()}\n`, 'utf8');
      } catch {
        /* ignore */
      }
    }
    return { ok: !/timeout/i.test(out), detail: out.trim() || 'ok' };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Launch smoke test — returns immediately so the UI is not stuck on "Starting…".
 *
 * Prefer configured commands.run (e.g. `npm run tauri -- dev`) for Tauri apps:
 * that starts Vite + the app with the current Cargo.lock. No release .exe path —
 * that was loading localhost:5173 without Vite (ERR_CONNECTION_REFUSED).
 */
export async function startProgram(programId: string): Promise<ProgramRunState> {
  const program = getProgram(programId);
  if (!program) throw new Error(`Unknown program: ${programId}`);
  if (!program.enabled) throw new Error('Program disabled');

  const existing = liveRuns.get(programId);
  if (existing && existing.state.running) {
    return existing.state;
  }

  const cmd = program.commands?.run;
  if (!cmd) throw new Error('No run command configured for this program');

  const smoke = buildSmokeChildEnv({
    programName: program.name,
    smokeRun: program.smokeRun,
    parentEnv: process.env,
    missingFiles: (program.smokeRun?.requiredFiles ?? []).filter((f) => !fs.existsSync(resolveRepoPath(f))),
  });
  if (!smoke.ok) throw new Error(smoke.error);

  const cwd = resolveCommandCwd(program, cmd);
  ensureDataDirs();
  fs.mkdirSync(RUNS_DIR(), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = path.join(RUNS_DIR(), `${programId}-${stamp}.log`);

  const busyPorts = (program.devPorts ?? []).filter((p) => portInUse(p));
  const portWarning =
    busyPorts.length > 0
      ? `\n[warn] Port(s) already in use: ${busyPorts.join(', ')} — freeing them before start.\n`
      : '';

  const cmdlinePreview = `${cmd.command} ${cmd.args.join(' ')}`;
  fs.writeFileSync(
    logPath,
    `$ smoke-run ${program.name} (dev)\n$ ${cmdlinePreview}\ncwd: ${cwd}\nstarted: ${new Date().toISOString()}${portWarning}\n`,
    'utf8'
  );

  const state: ProgramRunState = {
    programId,
    running: true,
    pid: null,
    startedAt: new Date().toISOString(),
    command: cmdlinePreview,
    lastExitCode: null,
    lastExitAt: null,
    logPath,
  };

  liveRuns.set(programId, {
    child: null,
    buildChild: null,
    state,
    logStream: null,
    appSeen: false,
    windowSeen: false,
    headlessPolls: 0,
    missingPolls: 0,
    mode: 'dev',
    watchTimer: null,
  });
  startRunWatcher(programId);

  const life = loadLifecycle(programId);
  life.run = { ...state };
  life.version = readCurrentVersion(program);
  saveLifecycle(life);

  void continueDevStart(programId, program, cmd, cwd, logPath, state, smoke.env).catch((e) => {
    try {
      fs.appendFileSync(logPath, `\n[smoke fatal] ${e}\n`, 'utf8');
    } catch {
      /* ignore */
    }
    stopProgram(programId);
  });

  return state;
}

/** Start configured run command (tauri dev / cargo run) — the right path for smoke testing. */
async function continueDevStart(
  programId: string,
  program: ProgramConfig,
  cmd: ProgramCommand,
  cwd: string,
  logPath: string,
  state: ProgramRunState,
  childEnv: NodeJS.ProcessEnv
): Promise<void> {
  const { startJob, updateJob, finishJob } = await import('./jobs.js');

  startJob({
    kind: 'run',
    label: `Starting ${program.name}…`,
    detail: `${cmd.command} ${cmd.args.join(' ')}`,
    programId,
    programName: program.name,
    stepTotal: 2,
  });

  updateJob({ percent: 10, step: 1, label: 'Cleaning previous run…', detail: program.name });
  if (program.processNames?.length) killByProcessNames(program.processNames);
  if (program.devPorts?.length) killPortListeners(program.devPorts);

  if (stopping.has(programId) || !liveRuns.has(programId)) {
    finishJob(false, 'Smoke cancelled', '');
    return;
  }

  updateJob({
    percent: 40,
    step: 2,
    label: `Launching ${program.name} (dev)…`,
    detail:
      program.kind === 'tauri-rust'
        ? 'tauri dev — Vite + app (current Cargo.lock)'
        : `${cmd.command} ${cmd.args.join(' ')}`,
  });

  let file = cmd.command;
  const args = [...cmd.args];
  if (file === 'npm' || file === 'npm.cmd') {
    try {
      const whereOut = execSync('where npm.cmd', { encoding: 'utf8', windowsHide: true });
      const first = whereOut
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0);
      if (first) file = first;
    } catch {
      file = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    }
  } else if (file === 'cargo') {
    try {
      const whereOut = execSync('where cargo', { encoding: 'utf8', windowsHide: true });
      const first = whereOut
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0);
      if (first) file = first;
    } catch {
      /* keep */
    }
  }

  const quotedFile = file.includes(' ') ? `"${file}"` : file;
  const cmdline = [quotedFile, ...args.map((a) => (/\s/.test(a) ? `"${a}"` : a))].join(' ');
  state.command = cmdline;
  fs.appendFileSync(
    logPath,
    `[launch] ${cmdline}\ncwd: ${cwd}\nTAURI_DEV_DB_PATH=${childEnv.TAURI_DEV_DB_PATH ?? '(unset)'}\n\n`,
    'utf8'
  );

  const outFd = fs.openSync(logPath, 'a');
  const child = spawn(cmdline, {
    cwd,
    env: childEnv,
    detached: true,
    windowsHide: false,
    stdio: ['ignore', outFd, outFd],
    shell: true,
  });

  const live = liveRuns.get(programId);
  if (!live) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    finishJob(false, 'Smoke cancelled', '');
    return;
  }

  live.child = child;
  live.buildChild = null;
  live.mode = 'dev';
  state.pid = child.pid ?? null;
  saveLifecycle({ ...loadLifecycle(programId), run: { ...state } });

  child.on('error', (err) => {
    try {
      fs.appendFileSync(logPath, `\n[spawn error] ${err.message}\n`, 'utf8');
    } catch {
      /* ignore */
    }
    finishJob(false, `${program.name} failed to start`, err.message);
    stopProgram(programId);
  });

  child.on('close', (code) => {
    const cur = liveRuns.get(programId);
    // If we already saw the app, root npm may exit while tauri keeps running — or full stop
    try {
      fs.appendFileSync(logPath, `\n[exit ${code}]\n`, 'utf8');
    } catch {
      /* ignore */
    }
    if (!cur?.appSeen) {
      // Failed before app window — clean up ports
      stopProgram(programId);
    }
    // If appSeen, watcher handles teardown when user closes the app
  });

  child.unref();

  if ((program.processNames ?? []).length) {
    void focusWhenReady(program.processNames!, logPath);
    setTimeout(() => {
      try {
        showProgramWindow(programId);
      } catch {
        /* ignore */
      }
    }, 8000);
  }

  finishJob(
    true,
    `${program.name} starting (dev)`,
    program.kind === 'tauri-rust'
      ? 'Wait for Vite + first compile; then use Show window if needed'
      : 'dev launch'
  );
}

export function stopProgram(programId: string): ProgramRunState {
  if (stopping.has(programId)) {
    return loadLifecycle(programId).run;
  }
  stopping.add(programId);
  try {
    const program = getProgram(programId);
    const live = liveRuns.get(programId);
    const life = loadLifecycle(programId);
    const state = life.run ?? defaultRunState(programId);

    clearWatch(live);

    // 1) Kill real app binaries (from processNames)
    const names = program?.processNames ?? [];
    if (names.length) {
      killByProcessNames(names);
    }

    // 2) Kill cargo build (smoke prepare) and/or npm/tauri spawn tree
    for (const proc of [live?.buildChild, live?.child]) {
      if (proc?.pid) {
        try {
          if (process.platform === 'win32') {
            spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
              shell: true,
              windowsHide: true,
              stdio: 'ignore',
            });
          } else {
            proc.kill('SIGTERM');
          }
        } catch {
          /* ignore */
        }
      }
    }
    try {
      live?.logStream?.end();
    } catch {
      /* ignore */
    }

    // 3) Free Vite ports so the next Run isn't stuck behind a zombie
    if (program?.devPorts?.length) {
      killPortListeners(program.devPorts);
    }

    liveRuns.delete(programId);

    state.running = false;
    state.lastExitAt = new Date().toISOString();
    state.pid = null;
    if (state.logPath) {
      try {
        fs.appendFileSync(state.logPath, `\n[stop ${state.lastExitAt}]\n`, 'utf8');
      } catch {
        /* ignore */
      }
    }
    life.run = { ...state };
    saveLifecycle(life);
    return state;
  } finally {
    stopping.delete(programId);
  }
}

export function markVerified(programId: string): ProgramLifecycleState {
  const life = loadLifecycle(programId);
  life.verifiedAt = new Date().toISOString();
  life.version = readCurrentVersion(getProgram(programId));
  saveLifecycle(life);
  return life;
}

function versionFilePaths(program: ProgramConfig): string[] {
  const refs: VersionFileRef[] = program.versionFiles?.length
    ? program.versionFiles
    : [{ root: 'cargo', path: 'Cargo.toml' }];
  const out: string[] = [];
  for (const vf of refs) {
    const root = resolveProgramRoot(program, vf.root);
    if (root) out.push(path.join(root, vf.path));
  }
  return out;
}

function repoRootFor(program: ProgramConfig): string | null {
  return (
    resolveProgramRoot(program, 'repo') ??
    resolveProgramRoot(program, 'npm') ??
    resolveProgramRoot(program, 'cargo')
  );
}

export async function releaseProgram(
  programId: string,
  req: ReleaseRequest = {}
): Promise<ReleaseResult> {
  const { finishJob, startJob, updateJob } = await import('./jobs.js');
  const startedAt = new Date().toISOString();
  const program = getProgram(programId);
  if (!program) throw new Error(`Unknown program: ${programId}`);

  const bump: VersionBump = req.bump ?? 'patch';
  const doBuild = req.build !== false;
  const doCommit = req.commit !== false;
  const doPush = req.push === true;
  const markShipped = req.markFindingsShipped !== false;
  const securityPatch = req.securityPatch !== false;
  const releaseNote = (req.note?.trim() || (securityPatch ? defaultSecurityReleaseNote(programId) : '')) || undefined;

  startJob({
    kind: 'release',
    label: `Releasing ${program.name}…`,
    detail: `bump=${bump}`,
    programId: program.id,
    programName: program.name,
    stepTotal: 5,
  });

  const steps: ReleaseResult['steps'] = [];
  const result: ReleaseResult = {
    programId,
    programName: program.name,
    startedAt,
    finishedAt: '',
    ok: false,
    versionBefore: null,
    versionAfter: null,
    changelogPath: null,
    changelogPreview: null,
    commitSha: null,
    pushed: false,
    buildOk: null,
    buildLog: null,
    steps,
  };
  result.dryRun = req.dryRun === true;

  if (req.dryRun === true) {
    const before = readCurrentVersion(program);
    const after = before ? bumpSemver(before, bump) : null;
    result.versionBefore = before;
    result.versionAfter = after;
    if (program.releaseBackupCheck?.path) {
      const backup = checkNightlyBackupFile(nightlyBackupPath(program.releaseBackupCheck.path));
      steps.push({ name: 'nightly-backup', ok: backup.ok, detail: backup.detail });
    } else {
      steps.push({
        name: 'nightly-backup',
        ok: true,
        detail: 'No releaseBackupCheck configured for this program',
      });
    }
    steps.push({
      name: 'version-bump',
      ok: true,
      detail:
        bump === 'none'
          ? `would keep ${before ?? '?'} (not written)`
          : `would bump ${before ?? '?'} → ${after ?? '?'} (not written)`,
    });
    const repoRoot = repoRootFor(program);
    const versionLabel = after ?? before ?? '0.0.0';
    let changelogDetail = 'no repo root';
    if (repoRoot) {
      const changelogFile = path.join(repoRoot, 'CHANGELOG.md');
      const existing = fs.existsSync(changelogFile) ? fs.readFileSync(changelogFile, 'utf8') : '';
      const entry = buildChangelogEntry(program, versionLabel, releaseNote, securityPatch);
      result.changelogPreview = entry.slice(0, 1200);
      const merged = mergeChangelog(existing, entry, versionLabel, bump);
      changelogDetail = `would ${merged.action} (not written)`;
    }
    steps.push({ name: 'changelog', ok: true, detail: changelogDetail });
    const buildCmd = program.commands?.build;
    steps.push({
      name: 'build',
      ok: true,
      detail: buildCmd
        ? `would run ${buildCmd.command} ${buildCmd.args.join(' ')} (not started)`
        : 'no build command',
    });
    steps.push({
      name: 'tauri-dev',
      ok: true,
      detail: 'would not run tauri dev and would not open the live database',
    });
    steps.push({
      name: 'post-build-copies',
      ok: true,
      detail: postBuildCopyPreview(program),
    });
    const versionRels = versionFilePaths(program).map((file) =>
      repoRoot ? path.relative(repoRoot, file) : file
    );
    const fileList = [...versionRels, 'CHANGELOG.md', 'package-lock.json', 'Cargo.lock'].join(', ');
    steps.push({
      name: 'commit-files',
      ok: true,
      detail: `would stage only: ${fileList}. Commit ${doCommit ? 'yes' : 'no'}. Preview does not write or commit.`,
    });
    steps.push({
      name: 'push',
      ok: true,
      detail: doPush ? 'push is checked, but preview does not push' : 'push off',
    });
    result.ok = steps.every((step) => step.ok);
    result.error = result.ok ? undefined : steps.find((step) => !step.ok)?.detail;
    result.finishedAt = new Date().toISOString();
    finishJob(
      result.ok,
      result.ok ? `Preview ${program.name}` : `Preview would refuse ${program.name}`,
      result.error ?? changelogDetail
    );
    return result;
  }

  let releaseSnap: ByteFile[] | null = null;
  let mutated = false;

  try {
    // Stop running instance first so build isn't blocked
    if (liveRuns.has(programId)) {
      updateJob({ percent: 5, step: 1, label: 'Stopping running app…', detail: program.name });
      stopProgram(programId);
      steps.push({ name: 'stop-running', ok: true, detail: 'Stopped live run before release' });
    }

    if (program.releaseBackupCheck?.path) {
      const backup = checkNightlyBackupFile(nightlyBackupPath(program.releaseBackupCheck.path));
      steps.push({ name: 'nightly-backup', ok: backup.ok, detail: backup.detail });
      if (!backup.ok) throw new Error(backup.detail);
    } else {
      steps.push({
        name: 'nightly-backup',
        ok: true,
        detail: 'No releaseBackupCheck configured for this program',
      });
    }
    steps.push({
      name: 'tauri-dev',
      ok: true,
      detail: 'release does not run tauri dev and does not open the live database',
    });

    const repoRoot = repoRootFor(program);
    if (!repoRoot) throw new Error('No repo root for changelog/commit');
    const changelogFile = path.join(repoRoot, 'CHANGELOG.md');
    releaseSnap = snapshotFiles([...versionFilePaths(program), changelogFile]);

    updateJob({ percent: 15, step: 2, label: 'Bumping version…', detail: bump });
    if (bump !== 'none') mutated = true;
    const { before, after, files } = bumpProgramVersions(program, bump);
    result.versionBefore = before;
    result.versionAfter = after;
    steps.push({
      name: 'version-bump',
      ok: true,
      detail: bump === 'none' ? `kept ${before}` : `${before} → ${after} (${files.length} files)`,
    });

    updateJob({
      percent: 25,
      step: 3,
      label: 'Writing changelog…',
      detail: `${before} → ${after}`,
    });
    const entry = buildChangelogEntry(
      program,
      after ?? before ?? '0.0.0',
      releaseNote,
      securityPatch
    );
    result.changelogPreview = entry.slice(0, 1200);
    const existingLog = fs.existsSync(changelogFile) ? fs.readFileSync(changelogFile, 'utf8') : '# Changelog\n\n';
    const merged = mergeChangelog(existingLog, entry, after ?? before ?? '0.0.0', bump);
    if (merged.text !== existingLog) {
      mutated = true;
      const text = merged.text.endsWith('\n') ? merged.text : `${merged.text}\n`;
      fs.writeFileSync(changelogFile, text, 'utf8');
    }
    result.changelogPath = changelogFile;
    steps.push({ name: 'changelog', ok: true, detail: `${merged.action}: ${changelogFile}` });

    if (doBuild) {
      const buildCmd = program.commands?.build;
      if (!buildCmd) throw new Error('No build command configured');
      const cwd = resolveCommandCwd(program, buildCmd);
      const buildStarted = new Date().toISOString();
      updateJob({
        percent: 35,
        step: 4,
        label: `Building ${program.name}…`,
        detail: `${buildCmd.command} ${buildCmd.args.join(' ')} (this can take a while)`,
      });
      // Slow pulse while build runs (build itself doesn't report %)
      let pulsePct = 35;
      const pulse = setInterval(() => {
        pulsePct = Math.min(88, pulsePct + 1);
        updateJob({
          percent: pulsePct,
          label: `Building ${program.name}…`,
          detail: 'Still building — Tauri/Cargo release can take several minutes',
        });
      }, 4000);
      let br: { code: number | null; stdout: string; stderr: string };
      try {
        br = await runShell(buildCmd.command, buildCmd.args, cwd, {
          // Tauri builds can be long
          timeoutMs: 45 * 60 * 1000,
        });
      } finally {
        clearInterval(pulse);
      }
      const log = `${br.stdout}\n${br.stderr}`.trim().slice(-8000);
      result.buildLog = log;
      result.buildOk = br.code === 0;
      steps.push({
        name: 'build',
        ok: br.code === 0,
        detail: br.code === 0 ? 'build succeeded' : `exit ${br.code}`,
      });
      const life = loadLifecycle(programId);
      life.lastBuildAt = buildStarted;
      life.lastBuildOk = br.code === 0;
      life.lastBuildVersion = after;
      life.version = after;
      saveLifecycle(life);
      if (br.code !== 0) {
        throw new Error(`Build failed (exit ${br.code}). See build log. Version files and CHANGELOG.md will be restored.`);
      }
      updateJob({ percent: 90, label: 'Copying post-build files…', detail: program.name });
      const copied = applyPostBuildCopies(program, true);
      steps.push({ name: 'post-build-copies', ok: copied.ok, detail: copied.detail });
      if (!copied.ok) {
        throw new Error(
          `${copied.detail} Version files and CHANGELOG.md will be restored. Installer files from the build may still be on disk.`
        );
      }
    } else {
      steps.push({ name: 'build', ok: true, detail: 'skipped' });
      result.buildOk = null;
    }

    if (doCommit) {
      const already = await runShell('git', ['diff', '--cached', '--name-only'], repoRoot);
      if (already.stdout.trim()) {
        throw new Error('Other files are already staged. Release will not commit.');
      }
      const diff = await runShell('git', ['diff', '--name-only', 'HEAD'], repoRoot);
      const changed = diff.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const versionRels = versionFilePaths(program).map((file) => path.relative(repoRoot, file));
      const toStage = filterReleaseStagePaths(changed, versionRels);
      if (toStage.length) {
        const add = await runShell('git', ['add', '--', ...toStage], repoRoot);
        if (add.code !== 0) throw new Error((add.stderr || add.stdout).trim() || 'git add failed');
        const cached = (await runShell('git', ['diff', '--cached', '--name-only'], repoRoot)).stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        const bad = cached.filter((name) => !isReleaseStagePath(name, versionRels));
        if (bad.length) throw new Error(`Refusing to commit ${bad.join(', ')}`);
      }
      const msg =
        `Release ${after}: ${securityPatch ? 'security patches' : 'Patch Desk release'}\n\n` +
        (releaseNote ? `${releaseNote}\n\n` : '') +
        `Automated by Patch Desk.\n`;
      const msgFile = path.join(DATA_DIR, `commit-msg-${programId}.txt`);
      fs.writeFileSync(msgFile, msg, 'utf8');
      const commit = await runShell('git', ['commit', '-F', msgFile], repoRoot);
      try {
        fs.unlinkSync(msgFile);
      } catch {
        /* ignore */
      }
      const nothing =
        commit.code !== 0 &&
        /nothing to commit|no changes added/i.test(commit.stdout + commit.stderr);
      if (commit.code !== 0 && !nothing) {
        steps.push({
          name: 'commit',
          ok: false,
          detail: (commit.stderr || commit.stdout).slice(0, 500),
        });
        throw new Error('git commit failed');
      }
      const sha = await runShell('git', ['rev-parse', 'HEAD'], repoRoot);
      result.commitSha = (sha.stdout || '').trim() || null;
      steps.push({
        name: 'commit',
        ok: true,
        detail: nothing ? 'nothing to commit' : result.commitSha ?? 'committed',
      });

      if (doPush) {
        const push = await runShell('git', ['push'], repoRoot);
        result.pushed = push.code === 0;
        steps.push({
          name: 'push',
          ok: push.code === 0,
          detail: push.code === 0 ? 'pushed' : (push.stderr || push.stdout).slice(0, 400),
        });
        if (push.code !== 0) throw new Error('git push failed');
      } else {
        steps.push({ name: 'push', ok: true, detail: 'skipped (opt-in only)' });
      }
    } else {
      steps.push({ name: 'commit', ok: true, detail: 'skipped' });
    }

    if (markShipped) {
      const previous = loadLatestReport(programId);
      const afterScan = await scanProgram(program, 'manual');
      const still = new Set(afterScan.findings.map((f) => f.advisoryId));
      let shipped = 0;
      for (const finding of previous?.findings ?? []) {
        if (finding.planStatus === 'accepted_risk') continue;
        if (!still.has(finding.advisoryId)) {
          setOverride(programId, finding.advisoryId, { planStatus: 'shipped', note: '' });
          shipped += 1;
        }
      }
      steps.push({
        name: 'mark-shipped',
        ok: true,
        detail: `shipped ${shipped}; advisories still present were not marked shipped`,
      });
    }

    updateJob({ percent: 95, step: 5, label: 'Finalizing release…', detail: after ?? '' });
    const life = loadLifecycle(programId);
    life.lastReleaseAt = new Date().toISOString();
    life.lastReleaseVersion = after;
    life.lastReleaseSecurityPatch = securityPatch;
    life.lastReleaseNote = releaseNote ?? null;
    life.lastCommitSha = result.commitSha;
    life.version = after;
    life.verifiedAt = life.verifiedAt; // keep
    saveLifecycle(life);

    result.ok = true;
    finishJob(
      true,
      `Released ${program.name} ${after}`,
      result.commitSha ? `commit ${result.commitSha.slice(0, 7)}` : 'done'
    );
  } catch (e) {
    if (mutated && releaseSnap) {
      try {
        restoreFiles(releaseSnap);
        steps.push({ name: 'rollback', ok: true, detail: 'restored version files and CHANGELOG.md' });
      } catch (restoreErr) {
        const msg = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
        steps.push({ name: 'rollback', ok: false, detail: msg });
      }
    }
    result.ok = false;
    result.error = e instanceof Error ? e.message : String(e);
    if (!steps.some((s) => s.name === 'error')) {
      steps.push({ name: 'error', ok: false, detail: result.error });
    }
    finishJob(false, `Release failed: ${program.name}`, result.error, result.error);
  }

  result.finishedAt = new Date().toISOString();
  ensureDataDirs();
  const outDir = path.join(DATA_DIR, 'releases');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = result.finishedAt.replace(/[:.]/g, '-');
  fs.writeFileSync(
    path.join(outDir, `${programId}-${stamp}.json`),
    `${JSON.stringify(result, null, 2)}\n`
  );
  fs.writeFileSync(path.join(outDir, `${programId}-latest.json`), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}
