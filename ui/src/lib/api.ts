import type {
  AutoPatchPolicy,
  DashboardResponse,
  PatchJobResult,
  PlanStatus,
  ReleaseResult,
  ScheduleConfig,
  Urgency,
  VersionBump,
} from './types';

function timeoutFor(path: string, init?: RequestInit): number {
  if (init?.signal) return 0;
  if (
    path.startsWith('/api/scan') ||
    path.startsWith('/api/patch') ||
    path.includes('/preview-step') ||
    path.includes('/release') ||
    path.includes('/run')
  ) {
    return 10 * 60_000;
  }
  return 20_000;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const ms = timeoutFor(path, init);
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
    signal: init?.signal ?? (ms ? AbortSignal.timeout(ms) : undefined),
  });
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as { error?: string; release?: ReleaseResult };
      if (body.error) msg = body.error;
      else if (body.release?.error) msg = body.release.error;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export function fetchDashboard(): Promise<DashboardResponse> {
  return request<DashboardResponse>('/api/dashboard');
}

export type ActiveJob = {
  id: string;
  kind: 'scan' | 'patch' | 'release' | 'run' | 'idle';
  status: 'running' | 'done' | 'error' | 'idle';
  percent: number;
  label: string;
  detail: string;
  programId: string | null;
  programName: string | null;
  startedAt: string | null;
  updatedAt: string;
  finishedAt: string | null;
  error: string | null;
  step: number;
  stepTotal: number;
};

export function fetchActiveJob(): Promise<ActiveJob> {
  return request<ActiveJob>('/api/jobs/active');
}

export function clearJob(): Promise<ActiveJob> {
  return request<ActiveJob>('/api/jobs/clear', { method: 'POST' });
}

export function runScan(programIds?: string[]): Promise<{
  reports: unknown[];
  dashboard: DashboardResponse;
}> {
  return request('/api/scan', {
    method: 'POST',
    body: JSON.stringify(programIds ? { programIds } : {}),
  });
}

export type PatchRequest = {
  programIds?: string[];
  advisoryIds?: string[];
  packages?: string[];
  policy?: AutoPatchPolicy | 'manual';
  dryRun?: boolean;
  rescan?: boolean;
  verifyBuild?: boolean;
  applyOrderMode?: 'first' | 'all';
  confirmDedupe?: string[];
  confirmMajor?: string[];
};

export function previewStep(
  programId: string,
  body: { package: string; version: string; refresh?: boolean; children?: string[] }
): Promise<
  { ok: true; labels: string[]; blocked?: string[]; cargo?: boolean } | { ok: false; line: string; error: string }
> {
  return request(`/api/programs/${encodeURIComponent(programId)}/preview-step`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function runPatch(body: PatchRequest = {}): Promise<{
  job: PatchJobResult;
  dashboard: DashboardResponse;
}> {
  return request('/api/patch', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function updateSchedule(patch: Partial<ScheduleConfig>): Promise<ScheduleConfig> {
  return request('/api/schedule', {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
}

export function updateFinding(
  programId: string,
  advisoryId: string,
  patch: { urgency?: Urgency; planStatus?: PlanStatus }
): Promise<unknown> {
  return request(
    `/api/findings/${encodeURIComponent(programId)}/${encodeURIComponent(advisoryId)}`,
    {
      method: 'PUT',
      body: JSON.stringify(patch),
    }
  );
}

export function startProgramRun(programId: string): Promise<{
  run: unknown;
  dashboard: DashboardResponse;
}> {
  return request(`/api/programs/${encodeURIComponent(programId)}/run`, { method: 'POST' });
}

export function stopProgramRun(programId: string): Promise<{
  run: unknown;
  dashboard: DashboardResponse;
}> {
  return request(`/api/programs/${encodeURIComponent(programId)}/stop`, { method: 'POST' });
}

export function showProgramRun(programId: string): Promise<{
  ok: boolean;
  detail: string;
  dashboard?: DashboardResponse;
}> {
  return request(`/api/programs/${encodeURIComponent(programId)}/show`, { method: 'POST' });
}

export function verifyProgram(programId: string): Promise<{
  lifecycle: unknown;
  dashboard: DashboardResponse;
}> {
  return request(`/api/programs/${encodeURIComponent(programId)}/verify`, { method: 'POST' });
}

export function releaseProgram(
  programId: string,
  body: {
    bump?: VersionBump;
    build?: boolean;
    commit?: boolean;
    push?: boolean;
    note?: string;
    securityPatch?: boolean;
    markFindingsShipped?: boolean;
    dryRun?: boolean;
  } = {}
): Promise<{ release: ReleaseResult; dashboard: DashboardResponse }> {
  return request(`/api/programs/${encodeURIComponent(programId)}/release`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}
