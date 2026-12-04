<script lang="ts">
  import { onMount } from 'svelte';
  import ProgramCard from './lib/components/ProgramCard.svelte';
  import SchedulePanel from './lib/components/SchedulePanel.svelte';
  import JobProgress from './lib/components/JobProgress.svelte';
  import { fetchDashboard, runPatch, runScan } from './lib/api';
  import type { DashboardResponse, ScheduleConfig } from './lib/types';
  import { get } from 'svelte/store';
  import { applyAppearance, currentTheme, designPreset, initTheme } from './lib/theme';
  import { statusBadgeClass, statusLabel } from './lib/status';

  let dash = $state<DashboardResponse | null>(null);
  let loadError = $state<string | null>(null);
  let patchNote = $state<string | null>(null);
  let scanningAll = $state(false);
  let scanningId = $state<string | null>(null);
  let patchingAll = $state(false);
  let theme = $state<'light' | 'dark' | 'system'>('system');
  let design = $state<'classic' | 'liquid-glass'>('liquid-glass');

  const jobForcePoll = $derived(scanningAll || patchingAll || scanningId != null);

  async function refresh() {
    loadError = null;
    try {
      dash = await fetchDashboard();
    } catch (e) {
      loadError = e instanceof Error ? e.message : String(e);
    }
  }

  async function scanAll() {
    scanningAll = true;
    loadError = null;
    try {
      const result = await runScan();
      dash = result.dashboard;
    } catch (e) {
      loadError = e instanceof Error ? e.message : String(e);
    } finally {
      scanningAll = false;
    }
  }

  async function scanOne(id: string) {
    scanningId = id;
    loadError = null;
    try {
      const result = await runScan([id]);
      dash = result.dashboard;
    } catch (e) {
      loadError = e instanceof Error ? e.message : String(e);
    } finally {
      scanningId = null;
    }
  }

  async function patchFleet(policy: 'emergency' | 'manual') {
    patchingAll = true;
    loadError = null;
    patchNote = null;
    try {
      const result = await runPatch({ policy, rescan: true });
      dash = result.dashboard;
      const s = result.job.summary;
      const gates = result.job.programs.flatMap((row) =>
        (row.gates ?? []).map((line) => `${row.programName}: ${line}`)
      );
      patchNote = [
        `Patch job: updated ${s.packagesUpdated}, unchanged ${s.packagesUnchanged}, failed ${s.packagesFailed}, skipped ${s.packagesSkipped}. Review Cargo.lock / package-lock.json / vendor diffs; Desk does not git commit.`,
        ...gates,
      ].join('\n');
    } catch (e) {
      loadError = e instanceof Error ? e.message : String(e);
    } finally {
      patchingAll = false;
    }
  }

  function onScheduleChanged(s: ScheduleConfig) {
    if (dash) dash = { ...dash, schedule: s };
  }

  function onPatched(summary: string) {
    patchNote = summary + ' — review Cargo.lock / package-lock.json / vendor diffs; Desk does not git commit.';
    void refresh();
  }

  function setTheme(next: 'light' | 'dark' | 'system') {
    theme = next;
    applyAppearance({ theme: next });
  }

  function setDesign(next: 'classic' | 'liquid-glass') {
    design = next;
    applyAppearance({ design: next });
  }

  onMount(() => {
    initTheme();
    theme = get(currentTheme);
    design = get(designPreset);
    void refresh();
    const t = setInterval(() => void refresh(), 60_000);
    return () => clearInterval(t);
  });
</script>

<div class="app-ambient" aria-hidden="true"></div>
<div class="app-shell">
  <div class="max-w-6xl mx-auto px-4 py-8 flex flex-col gap-6">
    <header class="flex flex-wrap items-start justify-between gap-4">
      <div>
        <p class="text-xs font-bold tracking-widest m-0 mb-1" style="color: var(--color-accent)">SD</p>
        <h1 class="text-2xl sm:text-3xl font-bold m-0">Patch Desk</h1>
        <p class="text-sm m-0 mt-1" style="color: var(--color-text-muted)">
          Fleet Cargo + npm + bundled SQLite advisories · emergency vs normal patch planning · not Rust (on purpose)
        </p>
      </div>
      <div class="flex flex-wrap gap-2 items-center">
        <select
          class="ui-button"
          value={theme}
          onchange={(e) => setTheme((e.currentTarget as HTMLSelectElement).value as typeof theme)}
        >
          <option value="system">Theme: System</option>
          <option value="light">Theme: Light</option>
          <option value="dark">Theme: Dark</option>
        </select>
        <select
          class="ui-button"
          value={design}
          onchange={(e) => setDesign((e.currentTarget as HTMLSelectElement).value as typeof design)}
        >
          <option value="liquid-glass">Liquid Glass</option>
          <option value="classic">Classic</option>
        </select>
        <button class="ui-button" type="button" onclick={() => refresh()}>Refresh</button>
        <button class="ui-button ui-button-primary" type="button" disabled={scanningAll || patchingAll} onclick={scanAll}>
          {scanningAll ? 'Scanning fleet…' : 'Scan all'}
        </button>
        <button
          class="ui-button ui-button-danger"
          type="button"
          disabled={scanningAll || patchingAll}
          onclick={() => patchFleet('emergency')}
          title="cargo update / npm update for emergency findings with fixes across all programs"
        >
          {patchingAll ? 'Patching…' : 'Patch all emergencies'}
        </button>
        <button
          class="ui-button"
          type="button"
          disabled={scanningAll || patchingAll}
          onclick={() => patchFleet('manual')}
          title="cargo update / npm update for emergency + normal findings with fixes"
        >
          Apply all patches
        </button>
      </div>
    </header>

    <JobProgress forcePoll={jobForcePoll} />

    {#if patchNote}
      <div class="glass-panel p-4 text-sm whitespace-pre-wrap break-words" style="color: var(--color-success-foreground)">
        {patchNote}
      </div>
    {/if}

    {#if loadError}
      <div class="glass-panel p-4 text-sm" style="color: var(--color-danger-foreground)">
        <strong>Agent error:</strong>
        {loadError}
        <div class="mt-1" style="color: var(--color-text-muted)">
          Is the agent running on port 8787? Try <code class="font-mono">npm run dev</code> from the repo root.
        </div>
      </div>
    {/if}

    {#if dash}
      <section class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div class="glass-panel p-4">
          <div class="text-xs" style="color: var(--color-text-muted)">Programs</div>
          <div class="text-2xl font-bold">{dash.programs.length}</div>
        </div>
        <div class="glass-panel p-4">
          <div class="text-xs" style="color: var(--color-text-muted)">Emergency cards</div>
          <div class="text-2xl font-bold" style="color: var(--color-danger-foreground)">{dash.fleet.emergency}</div>
        </div>
        <div class="glass-panel p-4">
          <div class="text-xs" style="color: var(--color-text-muted)">Patches / clean</div>
          <div class="text-2xl font-bold">
            {dash.fleet.normal}
            <span class="text-base font-medium" style="color: var(--color-text-muted)"> / {dash.fleet.clean}</span>
          </div>
        </div>
        <div class="glass-panel p-4">
          <div class="text-xs" style="color: var(--color-text-muted)">Scanners</div>
          <div class="text-sm font-semibold mt-1 flex flex-wrap gap-2">
            {#if dash.agent.cargoAuditAvailable === true}
              <span class={statusBadgeClass('clean')}>cargo-audit</span>
            {:else if dash.agent.cargoAuditAvailable === false}
              <span class={statusBadgeClass('scan_failed')}>cargo-audit missing</span>
            {:else}
              <span class={statusBadgeClass('never_scanned')}>cargo-audit</span>
            {/if}
            {#if dash.agent.npmAuditAvailable === false}
              <span class={statusBadgeClass('scan_failed')}>npm missing</span>
            {:else}
              <span class={statusBadgeClass('clean')}>npm audit</span>
            {/if}
          </div>
          <div class="text-xs mt-2" style="color: var(--color-text-muted)">
            Updated {new Date(dash.generatedAt).toLocaleTimeString()}
          </div>
        </div>
      </section>

      {#if dash.agent.cargoAuditAvailable === false}
        <div class="glass-panel p-4 text-sm">
          Install the scanner once:
          <code class="font-mono block mt-1 px-2 py-1 rounded" style="background: var(--color-bg-elevated)"
            >cargo install cargo-audit --locked</code
          >
        </div>
      {/if}

      <SchedulePanel schedule={dash.schedule} onChanged={onScheduleChanged} />

      <section class="flex flex-col gap-4">
        <div class="flex items-center justify-between gap-2">
          <h2 class="text-lg font-semibold m-0">Program cards</h2>
          <span class="text-xs" style="color: var(--color-text-muted)">
            Add apps in <code class="font-mono">config/programs.json</code>
          </span>
        </div>

        {#if dash.programs.length === 0}
          <div class="glass-panel p-6 text-sm" style="color: var(--color-text-muted)">
            No programs configured. Edit <code class="font-mono">config/programs.json</code> and restart the agent.
          </div>
        {:else}
          {#each dash.programs as program (program.id)}
            <ProgramCard
              {program}
              scanning={scanningAll || scanningId === program.id}
              patching={patchingAll}
              onScan={scanOne}
              onChanged={refresh}
              onPatched={onPatched}
            />
          {/each}
        {/if}
      </section>

      <footer class="text-xs pb-8" style="color: var(--color-text-muted)">
        Data dir: <code class="font-mono">{dash.agent.dataDir}</code>
        · Agent <code class="font-mono">{dash.agent.gitHash ?? 'unknown'}</code>
        · UI <code class="font-mono">{__SD_UI_GIT__}</code>
        {#if (dash.agent.gitHash ?? 'unknown') !== __SD_UI_GIT__}
          <span class="badge badge-warning ml-1">UI build does not match the agent</span>
        {/if}
        · Status legend:
        {#each ['clean', 'patches_available', 'emergency', 'scan_failed', 'never_scanned'] as s}
          <span class="{statusBadgeClass(s as never)} ml-1">{statusLabel(s as never)}</span>
        {/each}
      </footer>
    {:else if !loadError}
      <div class="glass-panel p-6 text-sm" style="color: var(--color-text-muted)">Loading dashboard…</div>
    {/if}
  </div>
</div>
