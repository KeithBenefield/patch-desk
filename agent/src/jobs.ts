import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './paths.js';
import { ensureDataDirs } from './store.js';

export type JobKind = 'scan' | 'patch' | 'release' | 'run' | 'idle';

export type JobStatus = 'running' | 'done' | 'error' | 'idle';

export type ActiveJob = {
  id: string;
  kind: JobKind;
  status: JobStatus;
  /** 0–100 */
  percent: number;
  /** Short label for the bar */
  label: string;
  /** Extra detail under the bar */
  detail: string;
  programId: string | null;
  programName: string | null;
  startedAt: string | null;
  updatedAt: string;
  finishedAt: string | null;
  error: string | null;
  /** Current step index / total (when known) */
  step: number;
  stepTotal: number;
};

const IDLE: ActiveJob = {
  id: 'idle',
  kind: 'idle',
  status: 'idle',
  percent: 0,
  label: 'Idle',
  detail: '',
  programId: null,
  programName: null,
  startedAt: null,
  updatedAt: new Date().toISOString(),
  finishedAt: null,
  error: null,
  step: 0,
  stepTotal: 0,
};

let current: ActiveJob = { ...IDLE };

function persist(): void {
  try {
    ensureDataDirs();
    const dir = path.join(DATA_DIR, 'jobs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'active.json'), `${JSON.stringify(current, null, 2)}\n`);
  } catch {
    /* non-fatal */
  }
}

export function getActiveJob(): ActiveJob {
  return { ...current };
}

export function startJob(input: {
  kind: Exclude<JobKind, 'idle'>;
  label: string;
  detail?: string;
  programId?: string | null;
  programName?: string | null;
  stepTotal?: number;
}): ActiveJob {
  const id = `${input.kind}-${Date.now().toString(36)}`;
  current = {
    id,
    kind: input.kind,
    status: 'running',
    percent: 1,
    label: input.label,
    detail: input.detail ?? '',
    programId: input.programId ?? null,
    programName: input.programName ?? null,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    step: 0,
    stepTotal: input.stepTotal ?? 0,
  };
  persist();
  return getActiveJob();
}

export function updateJob( partial: {
  percent?: number;
  label?: string;
  detail?: string;
  step?: number;
  stepTotal?: number;
  programId?: string | null;
  programName?: string | null;
}): ActiveJob {
  if (current.status !== 'running') return getActiveJob();
  if (partial.percent != null) {
    current.percent = Math.max(0, Math.min(99, Math.round(partial.percent)));
  }
  if (partial.label != null) current.label = partial.label;
  if (partial.detail != null) current.detail = partial.detail;
  if (partial.step != null) current.step = partial.step;
  if (partial.stepTotal != null) current.stepTotal = partial.stepTotal;
  if (partial.programId !== undefined) current.programId = partial.programId;
  if (partial.programName !== undefined) current.programName = partial.programName;
  current.updatedAt = new Date().toISOString();
  persist();
  return getActiveJob();
}

/** Map step i of n into a percent range [from, to] */
export function progressInRange(from: number, to: number, step: number, total: number): number {
  if (total <= 0) return from;
  const t = Math.min(1, Math.max(0, step / total));
  return from + (to - from) * t;
}

export function finishJob(ok: boolean, label?: string, detail?: string, error?: string): ActiveJob {
  current.status = ok ? 'done' : 'error';
  current.percent = 100;
  if (label) current.label = label;
  if (detail != null) current.detail = detail;
  current.error = error ?? (ok ? null : current.error);
  current.finishedAt = new Date().toISOString();
  current.updatedAt = current.finishedAt;
  persist();
  // Keep done/error visible briefly for UI, then callers can clear
  return getActiveJob();
}

export function clearJob(): ActiveJob {
  current = {
    ...IDLE,
    updatedAt: new Date().toISOString(),
  };
  persist();
  return getActiveJob();
}
