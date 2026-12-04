import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BlockReason } from './semverGuard.js';
import type { ApplyOrder, Finding, Verdict } from './types.js';

function defaultDataDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'data');
}

export type BlockedFixEntry = {
  program: string;
  package: string;
  installed: string | null;
  proposed: string | null;
  advisoryIds: string[];
  reason: BlockReason;
  first_seen: string;
  last_seen: string;
  /** Desk verdict. Additive; older readers can ignore it. */
  verdict?: Verdict | null;
  /** Parent package when the verdict is waiting_upstream. */
  waitingOn?: string | null;
};

export type BlockedApplyOrder = {
  program: string;
  steps: { package: string; version: string; advisoryIds: string[] }[];
  unclear?: string | null;
};

export type BlockedFixesFile = {
  version: 1;
  entries: BlockedFixEntry[];
  /** One ordered apply list per program that was scanned. Additive. */
  applyOrder?: BlockedApplyOrder[];
};

export const BLOCKED_FIXES_FILE_NAME = 'blocked-fixes.json';

export function localDateStamp(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function blockedFixesPath(dataDir = defaultDataDir()): string {
  return path.join(dataDir, BLOCKED_FIXES_FILE_NAME);
}

/** Only data/blocked-fixes.json may be written by this module. */
export function assertBlockedFixesPath(filePath: string): void {
  const norm = filePath.replace(/\\/g, '/');
  if (!norm.endsWith(`/data/${BLOCKED_FIXES_FILE_NAME}`)) {
    throw new Error(`refusing to write ${filePath}; only data/${BLOCKED_FIXES_FILE_NAME} is tracked`);
  }
}

export function emptyBlockedFixes(): BlockedFixesFile {
  return { version: 1, entries: [] };
}

export function entryKey(entry: Pick<BlockedFixEntry, 'program' | 'package' | 'reason'>): string {
  return `${entry.program}\0${entry.package}\0${entry.reason}`;
}

/**
 * Entries no longer blocked for a program that was just scanned are dropped.
 * Entries for programs that were not part of this scan are kept.
 * first_seen is preserved for the same program/package/reason; last_seen is today.
 */
export function mergeBlockedFixEntries(
  previous: BlockedFixEntry[],
  scannedProgramIds: string[],
  current: BlockedFixEntry[],
  today: string
): BlockedFixEntry[] {
  const scanned = new Set(scannedProgramIds);
  const kept = previous.filter((entry) => !scanned.has(entry.program));
  const prevByKey = new Map(previous.map((entry) => [entryKey(entry), entry]));
  const merged = current.map((entry) => {
    const old = prevByKey.get(entryKey(entry));
    return {
      program: entry.program,
      package: entry.package,
      installed: entry.installed,
      proposed: entry.proposed,
      advisoryIds: [...new Set(entry.advisoryIds)].sort(),
      reason: entry.reason,
      first_seen: old?.first_seen ?? entry.first_seen ?? today,
      last_seen: today,
      verdict: entry.verdict ?? old?.verdict ?? null,
      waitingOn: entry.waitingOn ?? old?.waitingOn ?? null,
    };
  });
  return [...kept, ...merged].sort((a, b) => entryKey(a).localeCompare(entryKey(b)));
}

export function blockedEntriesFromFindings(
  programId: string,
  findings: Finding[],
  today: string
): BlockedFixEntry[] {
  const map = new Map<string, BlockedFixEntry>();
  for (const finding of findings) {
    if (
      finding.blockReason !== 'major' &&
      finding.blockReason !== 'peer' &&
      finding.blockReason !== 'transitive'
    ) {
      continue;
    }
    const draft: BlockedFixEntry = {
      program: programId,
      package: finding.package,
      installed: finding.installedVersion ?? null,
      proposed: finding.proposedVersion ?? null,
      advisoryIds: [finding.advisoryId],
      reason: finding.blockReason,
      first_seen: today,
      last_seen: today,
      verdict: finding.verdict ?? null,
      waitingOn: finding.waitingOn ?? null,
    };
    const key = entryKey(draft);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, draft);
      continue;
    }
    if (!existing.advisoryIds.includes(finding.advisoryId)) existing.advisoryIds.push(finding.advisoryId);
    if (!existing.installed && draft.installed) existing.installed = draft.installed;
    if (!existing.proposed && draft.proposed) existing.proposed = draft.proposed;
    if (!existing.verdict && draft.verdict) existing.verdict = draft.verdict;
    if (!existing.waitingOn && draft.waitingOn) existing.waitingOn = draft.waitingOn;
  }
  return [...map.values()];
}

export function readBlockedFixes(filePath: string): BlockedFixesFile {
  if (!fs.existsSync(filePath)) return emptyBlockedFixes();
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<BlockedFixesFile>;
    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
    const applyOrder = Array.isArray(parsed.applyOrder) ? parsed.applyOrder : [];
    return { version: 1, entries, applyOrder };
  } catch {
    return emptyBlockedFixes();
  }
}

export function serializeBlockedFixes(file: BlockedFixesFile): string {
  return `${JSON.stringify({ version: 1, entries: file.entries, applyOrder: file.applyOrder ?? [] }, null, 2)}\n`;
}

export function mergeApplyOrders(
  previous: BlockedApplyOrder[],
  scannedProgramIds: string[],
  current: BlockedApplyOrder[]
): BlockedApplyOrder[] {
  const scanned = new Set(scannedProgramIds);
  const kept = previous.filter((row) => !scanned.has(row.program));
  return [...kept, ...current].sort((a, b) => a.program.localeCompare(b.program));
}

export function writeBlockedFixesFile(filePath: string, file: BlockedFixesFile): { changed: boolean } {
  assertBlockedFixesPath(filePath);
  const next = serializeBlockedFixes(file);
  const prev = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, next);
  return { changed: prev !== next };
}

export function updateBlockedFixesForPrograms(
  scanned: { programId: string; findings: Finding[]; applyOrder?: ApplyOrder }[],
  opts?: { dataDir?: string; today?: string }
): { path: string; changed: boolean; file: BlockedFixesFile } {
  const dataDir = opts?.dataDir ?? defaultDataDir();
  const filePath = blockedFixesPath(dataDir);
  const today = opts?.today ?? localDateStamp();
  const previous = readBlockedFixes(filePath);
  const current = scanned.flatMap((row) => blockedEntriesFromFindings(row.programId, row.findings, today));
  const entries = mergeBlockedFixEntries(
    previous.entries,
    scanned.map((row) => row.programId),
    current,
    today
  );
  const applyOrder = mergeApplyOrders(
    previous.applyOrder ?? [],
    scanned.map((row) => row.programId),
    scanned.map((row) => ({
      program: row.programId,
      steps: (row.applyOrder?.steps ?? []).map((step) => ({
        package: step.package,
        version: step.version,
        advisoryIds: [...step.advisoryIds],
      })),
      unclear: row.applyOrder?.unclear ?? null,
    }))
  );
  const file: BlockedFixesFile = { version: 1, entries, applyOrder };
  const written = writeBlockedFixesFile(filePath, file);
  return { path: filePath, changed: written.changed, file };
}

export function blockedFixesCommitMessage(day: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`bad blocked-fixes date: ${day}`);
  return `blocked-fixes: ${day}`;
}

/** Release/daily commit must not include anything except this one path. */
export function assertOnlyBlockedFixesStaged(staged: string[]): void {
  const names = staged.map((name) => name.replace(/\\/g, '/').trim()).filter(Boolean);
  const bad = names.filter((name) => name !== 'data/blocked-fixes.json');
  if (bad.length || names.length !== 1) {
    throw new Error(
      `refusing to commit blocked-fixes; staged: ${names.join(', ') || '(nothing)'}`
    );
  }
}
