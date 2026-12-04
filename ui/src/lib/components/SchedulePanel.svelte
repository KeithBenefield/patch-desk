<script lang="ts">
  import type { AutoPatchPolicy, ScheduleConfig, ScheduleInterval } from '../types';
  import { formatWhen } from '../status';
  import { updateSchedule } from '../api';

  type Props = {
    schedule: ScheduleConfig;
    onChanged: (s: ScheduleConfig) => void;
  };

  let { schedule, onChanged }: Props = $props();

  let enabled = $state(false);
  let interval = $state<ScheduleInterval>('weekly');
  let hourLocal = $state(9);
  let minuteLocal = $state(0);
  let weekday = $state(1);
  let dayOfMonth = $state(1);
  let autoPatchPolicy = $state<AutoPatchPolicy>('off');
  let saving = $state(false);
  let error = $state<string | null>(null);

  $effect(() => {
    enabled = schedule.enabled;
    interval = schedule.interval;
    hourLocal = schedule.hourLocal;
    minuteLocal = schedule.minuteLocal;
    weekday = schedule.weekday;
    dayOfMonth = schedule.dayOfMonth;
    autoPatchPolicy = schedule.autoPatchPolicy ?? 'off';
  });

  async function save() {
    saving = true;
    error = null;
    try {
      const next = await updateSchedule({
        enabled,
        interval,
        hourLocal: Number(hourLocal),
        minuteLocal: Number(minuteLocal),
        weekday: Number(weekday),
        dayOfMonth: Number(dayOfMonth),
        autoPatchPolicy,
      });
      onChanged(next);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      saving = false;
    }
  }
</script>

<section class="glass-panel p-5">
  <h2 class="text-base font-semibold m-0 mb-1">Scan &amp; patch schedule</h2>
  <p class="text-sm m-0 mb-4" style="color: var(--color-text-muted)">
    Runs while the Node agent is up. After each scheduled scan, optionally apply
    <code class="font-mono">cargo update -p …</code> / <code class="font-mono">npm update</code> for findings with
    known fixes. Never git commits or pushes —
    you review lockfile diffs and ship builds yourself.
  </p>

  <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
    <label class="flex items-center gap-2 text-sm">
      <input type="checkbox" bind:checked={enabled} />
      Enable automatic scans
    </label>

    <label class="flex flex-col gap-1 text-sm">
      <span style="color: var(--color-text-muted)">Interval</span>
      <select
        class="rounded-md px-2 py-1.5 border"
        style="border-color: var(--color-border); background: var(--color-bg-elevated); color: var(--color-text-primary)"
        bind:value={interval}
      >
        <option value="daily">Daily</option>
        <option value="weekly">Weekly</option>
        <option value="monthly">Monthly</option>
      </select>
    </label>

    <label class="flex flex-col gap-1 text-sm">
      <span style="color: var(--color-text-muted)">Time (local)</span>
      <div class="flex gap-2">
        <input
          type="number"
          min="0"
          max="23"
          class="w-16 rounded-md px-2 py-1.5 border"
          style="border-color: var(--color-border); background: var(--color-bg-elevated); color: var(--color-text-primary)"
          bind:value={hourLocal}
        />
        <span class="self-center">:</span>
        <input
          type="number"
          min="0"
          max="59"
          class="w-16 rounded-md px-2 py-1.5 border"
          style="border-color: var(--color-border); background: var(--color-bg-elevated); color: var(--color-text-primary)"
          bind:value={minuteLocal}
        />
      </div>
    </label>

    {#if interval === 'weekly'}
      <label class="flex flex-col gap-1 text-sm">
        <span style="color: var(--color-text-muted)">Weekday</span>
        <select
          class="rounded-md px-2 py-1.5 border"
          style="border-color: var(--color-border); background: var(--color-bg-elevated); color: var(--color-text-primary)"
          bind:value={weekday}
        >
          <option value={0}>Sunday</option>
          <option value={1}>Monday</option>
          <option value={2}>Tuesday</option>
          <option value={3}>Wednesday</option>
          <option value={4}>Thursday</option>
          <option value={5}>Friday</option>
          <option value={6}>Saturday</option>
        </select>
      </label>
    {/if}

    {#if interval === 'monthly'}
      <label class="flex flex-col gap-1 text-sm">
        <span style="color: var(--color-text-muted)">Day of month (1–28)</span>
        <input
          type="number"
          min="1"
          max="28"
          class="rounded-md px-2 py-1.5 border"
          style="border-color: var(--color-border); background: var(--color-bg-elevated); color: var(--color-text-primary)"
          bind:value={dayOfMonth}
        />
      </label>
    {/if}

    <label class="flex flex-col gap-1 text-sm sm:col-span-2">
      <span style="color: var(--color-text-muted)">After scheduled scan, auto-patch</span>
      <select
        class="rounded-md px-2 py-1.5 border"
        style="border-color: var(--color-border); background: var(--color-bg-elevated); color: var(--color-text-primary)"
        bind:value={autoPatchPolicy}
      >
        <option value="off">Off — scan only (safest)</option>
        <option value="emergency">Emergency only (recommended for auto)</option>
        <option value="emergency_and_normal">Emergency + normal window</option>
      </select>
      <span class="text-xs" style="color: var(--color-text-muted)">
        Track items (unmaintained gtk, no fix) are never auto-patched. Auto never runs git commit/push.
      </span>
    </label>
  </div>

  <div class="flex flex-wrap items-center gap-3 mt-4 text-sm">
    <button class="ui-button ui-button-primary" type="button" disabled={saving} onclick={save}>
      {saving ? 'Saving…' : 'Save schedule'}
    </button>
    <span style="color: var(--color-text-muted)">Last scan: {formatWhen(schedule.lastRunAt)}</span>
    <span style="color: var(--color-text-muted)">Next scan: {formatWhen(schedule.nextRunAt)}</span>
    <span style="color: var(--color-text-muted)">Last auto-patch: {formatWhen(schedule.lastPatchAt)}</span>
  </div>

  {#if error}
    <p class="text-sm mt-2 m-0" style="color: var(--color-danger-foreground)">{error}</p>
  {/if}
</section>
