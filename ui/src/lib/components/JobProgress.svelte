<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { clearJob, fetchActiveJob, type ActiveJob } from '../api';

  type Props = {
    /** Force polling even if last job was idle (parent is busy) */
    forcePoll?: boolean;
  };

  let { forcePoll = false }: Props = $props();

  let job = $state<ActiveJob | null>(null);
  let timer: ReturnType<typeof setInterval> | null = null;

  const visible = $derived(
    job != null &&
      (job.status === 'running' ||
        job.status === 'done' ||
        job.status === 'error' ||
        forcePoll)
  );

  async function tick() {
    try {
      job = await fetchActiveJob();
    } catch {
      /* agent may be restarting */
    }
  }

  function startPoll() {
    if (timer) return;
    void tick();
    timer = setInterval(() => void tick(), 400);
  }

  function stopPoll() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  onMount(() => {
    startPoll();
  });

  onDestroy(() => {
    stopPoll();
  });

  $effect(() => {
    if (forcePoll || job?.status === 'running') startPoll();
  });

  async function dismiss() {
    try {
      job = await clearJob();
    } catch {
      job = null;
    }
  }

  const barColor = $derived(
    job?.status === 'error'
      ? 'var(--color-danger)'
      : job?.status === 'done'
        ? 'var(--color-success)'
        : 'var(--color-accent)'
  );
</script>

{#if visible && job && job.kind !== 'idle'}
  <div
    class="glass-panel p-4 flex flex-col gap-2"
    role="status"
    aria-live="polite"
    aria-busy={job.status === 'running'}
  >
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="min-w-0">
        <div class="text-sm font-semibold">
          {job.label}
          {#if job.status === 'running'}
            <span class="badge badge-info ml-1">In progress</span>
          {:else if job.status === 'done'}
            <span class="badge badge-success ml-1">Done</span>
          {:else if job.status === 'error'}
            <span class="badge badge-danger ml-1">Failed</span>
          {/if}
        </div>
        {#if job.detail}
          <div class="text-xs mt-0.5" style="color: var(--color-text-muted)">{job.detail}</div>
        {/if}
        {#if job.programName}
          <div class="text-xs mt-0.5" style="color: var(--color-text-secondary)">
            {job.programName}
            {#if job.stepTotal > 0}
              · step {job.step}/{job.stepTotal}
            {/if}
          </div>
        {/if}
      </div>
      <div class="flex items-center gap-2">
        <span class="text-sm font-mono font-semibold tabular-nums">{job.percent}%</span>
        {#if job.status === 'done' || job.status === 'error'}
          <button class="ui-button text-xs py-1 px-2" type="button" onclick={dismiss}>Dismiss</button>
        {/if}
      </div>
    </div>

    <div
      class="job-progress-track"
      style="background: color-mix(in srgb, var(--color-text-muted) 18%, transparent)"
    >
      <div
        class="job-progress-fill"
        class:job-progress-indeterminate={job.status === 'running' && job.percent < 8}
        style="width: {Math.max(job.percent, job.status === 'running' ? 4 : 0)}%; background: {barColor}"
      ></div>
    </div>

    {#if job.error && job.status === 'error'}
      <p class="text-xs m-0" style="color: var(--color-danger-foreground)">{job.error}</p>
    {/if}
  </div>
{/if}
