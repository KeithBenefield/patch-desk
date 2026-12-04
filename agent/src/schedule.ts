import { loadSchedule, saveSchedule } from './store.js';
import { scanPrograms } from './scan.js';
import { applyScheduledPatches } from './patch.js';
import type { AutoPatchPolicy, ScheduleConfig, ScheduleInterval } from './types.js';

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let onAfterScan: (() => void) | null = null;

export function setScheduleListener(cb: (() => void) | null): void {
  onAfterScan = cb;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function computeNextRunAt(from: Date, schedule: ScheduleConfig): string {
  const hour = clamp(schedule.hourLocal ?? 9, 0, 23);
  const minute = clamp(schedule.minuteLocal ?? 0, 0, 59);
  const candidate = new Date(from);
  candidate.setSeconds(0, 0);
  candidate.setHours(hour, minute, 0, 0);

  const interval: ScheduleInterval = schedule.interval ?? 'weekly';

  const advancePast = (d: Date) => {
    if (d.getTime() > from.getTime()) return d;
    const next = new Date(d);
    if (interval === 'daily') {
      next.setDate(next.getDate() + 1);
    } else if (interval === 'weekly') {
      next.setDate(next.getDate() + 7);
    } else {
      next.setMonth(next.getMonth() + 1);
    }
    return next;
  };

  if (interval === 'daily') {
    return advancePast(candidate).toISOString();
  }

  if (interval === 'weekly') {
    const targetDow = clamp(schedule.weekday ?? 1, 0, 6);
    const c = new Date(candidate);
    const delta = (targetDow - c.getDay() + 7) % 7;
    c.setDate(c.getDate() + delta);
    return advancePast(c).toISOString();
  }

  // monthly
  const dom = clamp(schedule.dayOfMonth ?? 1, 1, 28);
  const c = new Date(candidate);
  c.setDate(dom);
  return advancePast(c).toISOString();
}

export function refreshNextRun(schedule?: ScheduleConfig): ScheduleConfig {
  const s = schedule ?? loadSchedule();
  if (!s.enabled) {
    s.nextRunAt = null;
    saveSchedule(s);
    return s;
  }
  s.nextRunAt = computeNextRunAt(new Date(), s);
  saveSchedule(s);
  return s;
}

async function maybeRunScheduled(): Promise<void> {
  if (running) return;
  const s = loadSchedule();
  if (!s.enabled || !s.nextRunAt) return;

  const next = new Date(s.nextRunAt).getTime();
  if (Number.isNaN(next) || Date.now() < next) return;

  running = true;
  try {
    console.log('[schedule] starting fleet scan…');
    await scanPrograms(undefined, 'schedule');
    s.lastRunAt = new Date().toISOString();

    const policy: AutoPatchPolicy = s.autoPatchPolicy ?? 'off';
    if (policy !== 'off') {
      console.log(`[schedule] auto-patch policy=${policy}`);
      const patchJob = await applyScheduledPatches(policy);
      if (patchJob) {
        s.lastPatchAt = patchJob.finishedAt;
        console.log(
          `[schedule] auto-patch done: updated=${patchJob.summary.packagesUpdated} failed=${patchJob.summary.packagesFailed}`
        );
      }
    }

    s.nextRunAt = computeNextRunAt(new Date(), s);
    saveSchedule(s);
    console.log('[schedule] done. next=', s.nextRunAt);
    onAfterScan?.();
  } catch (e) {
    console.error('[schedule] scan/patch failed', e);
    // still push next run to avoid tight error loops
    s.nextRunAt = computeNextRunAt(new Date(), s);
    saveSchedule(s);
  } finally {
    running = false;
  }
}

export function startScheduler(): void {
  refreshNextRun();
  if (timer) clearInterval(timer);
  // Check every 30s
  timer = setInterval(() => {
    void maybeRunScheduled();
  }, 30_000);
  console.log('[schedule] watcher started (in-process; agent must stay running)');
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

export function updateSchedule(patch: Partial<ScheduleConfig>): ScheduleConfig {
  const current = loadSchedule();
  const next: ScheduleConfig = {
    ...current,
    ...patch,
    version: 1,
  };
  if (
    patch.autoPatchPolicy === 'off' ||
    patch.autoPatchPolicy === 'emergency' ||
    patch.autoPatchPolicy === 'emergency_and_normal'
  ) {
    next.autoPatchPolicy = patch.autoPatchPolicy;
  }
  // recompute next when schedule shape changes
  if (next.enabled) {
    next.nextRunAt = computeNextRunAt(new Date(), next);
  } else {
    next.nextRunAt = null;
  }
  saveSchedule(next);
  return next;
}
