import fs from 'node:fs';
import path from 'node:path';
import {
  LATEST_DIR,
  OVERRIDES_PATH,
  PROGRAMS_PATH,
  PROGRAMS_EXAMPLE_PATH,
  REPORTS_DIR,
  SCHEDULE_PATH,
  DATA_DIR,
  resolveRepoPath,
} from './paths.js';
import type {
  FindingOverride,
  OverridesFile,
  ProgramConfig,
  ProgramScanReport,
  ProgramsFile,
  ScheduleConfig,
} from './types.js';

const DEFAULT_SCHEDULE: ScheduleConfig = {
  version: 1,
  enabled: false,
  interval: 'weekly',
  hourLocal: 9,
  minuteLocal: 0,
  weekday: 1,
  dayOfMonth: 1,
  lastRunAt: null,
  nextRunAt: null,
  autoPatchPolicy: 'off',
  lastPatchAt: null,
};

const DEFAULT_OVERRIDES: OverridesFile = { version: 1, byProgram: {} };

export function ensureDataDirs(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  fs.mkdirSync(LATEST_DIR, { recursive: true });
}

function readJsonFile<T>(filePath: string, fallback: T): T {
  if (!fs.existsSync(filePath)) return structuredClone(fallback);
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw) as T;
}

function writeJsonFile(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

let warnedNoPrograms = false;

/**
 * Reads config/programs.json (gitignored, your own repos). When it does not exist yet,
 * falls back to config/programs.example.json so the desk still starts, and logs how to fix it.
 */
export function loadPrograms(): ProgramConfig[] {
  if (!fs.existsSync(PROGRAMS_PATH)) {
    if (!warnedNoPrograms) {
      warnedNoPrograms = true;
      console.warn(
        '[config] config/programs.json not found. Showing the samples from config/programs.example.json. ' +
          'Copy it to config/programs.json and point it at your own repos.'
      );
    }
    const example = readJsonFile<ProgramsFile>(PROGRAMS_EXAMPLE_PATH, { version: 1, programs: [] });
    return example.programs ?? [];
  }
  const file = readJsonFile<ProgramsFile>(PROGRAMS_PATH, { version: 1, programs: [] });
  return file.programs ?? [];
}

export function loadSchedule(): ScheduleConfig {
  const s = readJsonFile<ScheduleConfig>(SCHEDULE_PATH, DEFAULT_SCHEDULE);
  return { ...DEFAULT_SCHEDULE, ...s };
}

export function saveSchedule(schedule: ScheduleConfig): void {
  writeJsonFile(SCHEDULE_PATH, schedule);
}

export function loadOverrides(): OverridesFile {
  ensureDataDirs();
  return readJsonFile<OverridesFile>(OVERRIDES_PATH, DEFAULT_OVERRIDES);
}

export function saveOverrides(file: OverridesFile): void {
  ensureDataDirs();
  writeJsonFile(OVERRIDES_PATH, file);
}

export function getOverride(programId: string, advisoryId: string): FindingOverride | undefined {
  return loadOverrides().byProgram[programId]?.[advisoryId];
}

export function setOverride(
  programId: string,
  advisoryId: string,
  patch: FindingOverride
): FindingOverride {
  const file = loadOverrides();
  if (!file.byProgram[programId]) file.byProgram[programId] = {};
  const prev = file.byProgram[programId][advisoryId] ?? {};
  const next = { ...prev, ...patch };
  file.byProgram[programId][advisoryId] = next;
  saveOverrides(file);
  return next;
}

export function resolveCargoRoot(program: ProgramConfig): string | null {
  const rel = program.roots.cargo;
  if (!rel) return null;
  return resolveRepoPath(rel);
}

export function resolveNpmRoot(program: ProgramConfig): string | null {
  const rel = program.roots.npm;
  if (!rel) return null;
  return resolveRepoPath(rel);
}

export function saveReport(report: ProgramScanReport): void {
  ensureDataDirs();
  const stamp = report.scannedAt.replace(/[:.]/g, '-');
  const archive = path.join(REPORTS_DIR, report.programId, `${stamp}.json`);
  writeJsonFile(archive, report);
  writeJsonFile(path.join(LATEST_DIR, `${report.programId}.json`), report);
}

export function loadLatestReport(programId: string): ProgramScanReport | null {
  const p = path.join(LATEST_DIR, `${programId}.json`);
  if (!fs.existsSync(p)) return null;
  try {
    return readJsonFile<ProgramScanReport>(p, null as unknown as ProgramScanReport);
  } catch {
    return null;
  }
}

export function cargoRootExists(program: ProgramConfig): boolean {
  const root = resolveCargoRoot(program);
  if (!root) return false;
  return fs.existsSync(path.join(root, 'Cargo.toml'));
}

export function npmRootExists(program: ProgramConfig): boolean {
  const root = resolveNpmRoot(program);
  if (!root) return false;
  return fs.existsSync(path.join(root, 'package.json'));
}
