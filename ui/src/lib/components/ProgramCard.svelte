<script lang="ts">
  import type { DashboardProgram, Finding, PlanStatus, Urgency, Verdict, VersionBump } from '../types';
  import { lastApplyBanner, lineForStep } from '../stepResult';
  import {
    formatWhen,
    planStatusLabel,
    statusBadgeClass,
    statusLabel,
    urgencyBadgeClass,
  } from '../status';
  import {
    previewStep,
    releaseProgram,
    runPatch,
    showProgramRun,
    startProgramRun,
    stopProgramRun,
    updateFinding,
    verifyProgram,
  } from '../api';

  type Props = {
    program: DashboardProgram;
    scanning: boolean;
    patching: boolean;
    onScan: (id: string) => void;
    onChanged: () => void;
    onPatched: (summary: string) => void;
  };

  let { program, scanning, patching, onScan, onChanged, onPatched }: Props = $props();

  let expanded = $state(true);
  let busyId = $state<string | null>(null);
  let localPatching = $state(false);
  let localRunning = $state(false);
  let localReleasing = $state(false);
  let actionError = $state<string | null>(null);
  let actionNote = $state<string | null>(null);
  let releaseBump = $state<VersionBump>('patch');
  let releaseCommit = $state(true);
  let releasePush = $state(false);
  let releaseNote = $state('');
  let securityPatchRelease = $state(true);
  let confirmRelease = $state(false);
  let confirmApply = $state<null | 'first' | 'all'>(null);
  let previewLabels = $state<string[]>([]);
  let previewLines = $state<string[]>([]);
  let previewBlocked = $state(false);
  let previewing = $state(false);
  let cancelBtn = $state<HTMLButtonElement | null>(null);
  let applyCancelBtn = $state<HTMLButtonElement | null>(null);

  $effect(() => {
    if (confirmRelease) queueMicrotask(() => cancelBtn?.focus());
  });
  $effect(() => {
    if (confirmApply) queueMicrotask(() => applyCancelBtn?.focus());
  });

  const findings = $derived(program.report?.findings ?? []);
  const applySteps = $derived(program.report?.applyOrder?.steps ?? []);
  const applyUnclear = $derived(program.report?.applyOrder?.unclear ?? null);
  function byVerdict(verdict: Verdict): Finding[] {
    return findings.filter((f) => f.verdict === verdict);
  }
  const applyFindings = $derived(byVerdict('apply'));
  const waitingFindings = $derived(byVerdict('waiting_upstream'));
  const majorFindings = $derived(byVerdict('needs_major'));
  const noFixFindings = $derived(byVerdict('no_fix_yet'));
  const acceptedFindings = $derived(byVerdict('accepted_risk'));
  const resolvedFindings = $derived(byVerdict('resolved'));
  const verdictSummary = $derived.by(() => {
    const parts: string[] = [];
    if (applyFindings.length) parts.push(`Apply ${applyFindings.length}`);
    if (waitingFindings.length) parts.push(`Waiting ${waitingFindings.length}`);
    if (majorFindings.length) parts.push(`Major ${majorFindings.length}`);
    if (noFixFindings.length) parts.push(`No fix ${noFixFindings.length}`);
    if (acceptedFindings.length) parts.push(`Accepted ${acceptedFindings.length}`);
    return parts.join(' · ');
  });

  const isNpmFinding = (f: { source?: string }) => f.source === 'npm';
  const isSqliteFinding = (f: { source?: string }) => f.source === 'sqlite';
  const cargoOpen = $derived(applyFindings.filter((f) => !isNpmFinding(f) && !isSqliteFinding(f)));
  const npmOpen = $derived(applyFindings.filter((f) => isNpmFinding(f)));
  const sqliteOpen = $derived(applyFindings.filter((f) => isSqliteFinding(f)));
  const canPatch = $derived(applyFindings.length > 0);

  const life = $derived(program.lifecycle);
  const isRunning = $derived(life?.run?.running === true);
  const canRun = $derived(Boolean(program.commands?.run) && program.enabled);
  const canBuild = $derived(Boolean(program.commands?.build) && program.enabled);

  /** Preview next semver for this app only (matches agent bumpSemver). */
  function previewBump(version: string | null | undefined, bump: VersionBump): string {
    if (!version) return '?';
    if (bump === 'none') return version;
    const cleaned = version.replace(/^v/, '');
    const parts = cleaned.split('.').map((p) => parseInt(p.replace(/[^0-9].*$/, ''), 10) || 0);
    let major = parts[0] ?? 0;
    let minor = parts[1] ?? 0;
    let patch = parts[2] ?? 0;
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

  const currentVersion = $derived(life?.version ?? null);
  const nextPatch = $derived(previewBump(currentVersion, 'patch'));
  const nextMinor = $derived(previewBump(currentVersion, 'minor'));
  const nextMajor = $derived(previewBump(currentVersion, 'major'));

  const busy = $derived(scanning || patching || localPatching || localRunning || localReleasing);

  async function setUrgency(advisoryId: string, urgency: Urgency) {
    busyId = advisoryId;
    actionError = null;
    try {
      await updateFinding(program.id, advisoryId, { urgency });
      onChanged();
    } catch (e) {
      actionError = e instanceof Error ? e.message : String(e);
    } finally {
      busyId = null;
    }
  }

  async function setPlan(advisoryId: string, planStatus: PlanStatus) {
    busyId = advisoryId;
    actionError = null;
    try {
      await updateFinding(program.id, advisoryId, { planStatus });
      onChanged();
    } catch (e) {
      actionError = e instanceof Error ? e.message : String(e);
    } finally {
      busyId = null;
    }
  }

  function offerApply(f: { verdict?: string }): boolean {
    return f.verdict === 'apply';
  }

  function fixLabel(f: Finding): string {
    if (f.fixedVersion) return f.fixedVersion;
    const raw = f.patchedVersions?.trim() ?? '';
    if (!raw || !/\d/.test(raw)) return 'none yet';
    return raw;
  }

  function verdictLabel(verdict: Verdict | undefined): string {
    if (verdict === 'apply') return 'Apply';
    if (verdict === 'waiting_upstream') return 'Waiting on upstream';
    if (verdict === 'needs_major') return 'Needs major upgrade';
    if (verdict === 'no_fix_yet') return 'No fix yet';
    if (verdict === 'accepted_risk') return 'Accepted risk';
    if (verdict === 'resolved') return 'Resolved';
    return 'Unclassified';
  }

  function sameTarget(a: Finding, b: Finding): boolean {
    return Boolean(
      a.applyTarget &&
        b.applyTarget &&
        a.applyTarget.package === b.applyTarget.package &&
        a.applyTarget.version === b.applyTarget.version
    );
  }

  async function applyForProgram(
    policy: 'emergency' | 'manual',
    advisoryIds?: string[],
    applyOrderMode?: 'first' | 'all'
  ) {
    localPatching = true;
    actionError = null;
    actionNote = null;
    confirmApply = null;
    try {
      const result = await runPatch({
        programIds: [program.id],
        policy,
        advisoryIds,
        applyOrderMode,
        confirmDedupe: previewLabels,
        confirmMajor: previewLabels,
        rescan: true,
      });
      const s = result.job.summary;
      const gates = result.job.programs.flatMap((row) => row.gates ?? []);
      onPatched(
        [
          `${program.name}: updated ${s.packagesUpdated}, unchanged ${s.packagesUnchanged}, failed ${s.packagesFailed}`,
          ...gates,
        ].join('\n')
      );
      onChanged();
    } catch (e) {
      actionError = e instanceof Error ? e.message : String(e);
    } finally {
      localPatching = false;
    }
  }

  async function openApply(mode: 'first' | 'all') {
    confirmApply = mode;
    previewLabels = [];
    previewLines = [];
    previewBlocked = false;
    previewing = true;
    const steps = mode === 'first' ? applySteps.slice(0, 1) : applySteps;
    const labels: string[] = [];
    const lines: string[] = [];
    let blocked = false;
    try {
      for (const step of steps) {
        const related = findings.filter((row) => step.advisoryIds.includes(row.advisoryId));
        if (related.length && related.every((row) => row.source && row.source !== 'npm')) continue;
        const refresh = related.some(
          (row) => row.installedVersion === step.version && row.applyTarget?.package === step.package
        );
        const result = await previewStep(program.id, {
          package: step.package,
          version: step.version,
          refresh,
          children: related.map((row) => row.package),
        });
        if (!result.ok) lines.push(result.line);
        else if (!result.cargo) {
          labels.push(...result.labels);
          for (const reason of result.blocked ?? []) {
            lines.push(`This step will roll back: ${reason}`);
            blocked = true;
          }
        }
      }
    } catch {
      lines.push("Couldn't preview this step; it will follow the block and rollback rules.");
    } finally {
      previewLabels = [...new Set(labels)];
      previewLines = lines;
      previewBlocked = blocked;
      previewing = false;
    }
  }

  async function handleRun() {
    localRunning = true;
    actionError = null;
    actionNote = null;
    try {
      const r = await startProgramRun(program.id);
      const log = (r as { run?: { logPath?: string } }).run?.logPath;
      actionNote =
        `Started ${program.name} in dev mode (e.g. tauri dev — Vite + app, current Cargo.lock). ` +
        `First compile can take a few minutes. Use Show window if it is behind Patch Desk. Stop ends the whole dev process.` +
        (log ? ` Log: ${log}` : '');
      onChanged();
    } catch (e) {
      actionError = e instanceof Error ? e.message : String(e);
    } finally {
      // Request returns immediately; lifecycle.running drives Stop button after this
      localRunning = false;
      onChanged();
    }
  }

  async function handleStop() {
    localRunning = true;
    actionError = null;
    try {
      await stopProgramRun(program.id);
      actionNote = `Stopped ${program.name} (including any in-progress smoke rebuild).`;
      onChanged();
    } catch (e) {
      actionError = e instanceof Error ? e.message : String(e);
    } finally {
      localRunning = false;
      onChanged();
    }
  }

  async function handleShow() {
    actionError = null;
    try {
      const r = await showProgramRun(program.id);
      if (r.ok) {
        actionNote = `Brought ${program.name} to the front (primary monitor). If you still do not see it, check the taskbar / other desktops.`;
      } else {
        actionError = r.detail || 'Could not show window';
      }
      onChanged();
    } catch (e) {
      actionError = e instanceof Error ? e.message : String(e);
    }
  }

  async function handleVerify() {
    actionError = null;
    try {
      await verifyProgram(program.id);
      actionNote = `${program.name} marked verified after smoke test.`;
      onChanged();
    } catch (e) {
      actionError = e instanceof Error ? e.message : String(e);
    }
  }

  async function handlePreview() {
    localReleasing = true;
    actionError = null;
    actionNote = null;
    confirmRelease = false;
    try {
      const r = await releaseProgram(program.id, {
        bump: releaseBump,
        build: false,
        commit: releaseCommit,
        push: false,
        dryRun: true,
        note: releaseNote.trim() || program.suggestedSecurityNote || undefined,
        securityPatch: securityPatchRelease,
        markFindingsShipped: false,
      });
      const lines = r.release.steps.map((step) => `${step.ok ? 'ok' : 'NO'} ${step.name}: ${step.detail}`);
      actionNote = lines.join('\n');
      if (!r.release.ok) actionError = r.release.error ?? 'Preview would refuse this release';
      onChanged();
    } catch (e) {
      actionError = e instanceof Error ? e.message : String(e);
    } finally {
      localReleasing = false;
    }
  }

  function askRelease() {
    actionError = null;
    confirmRelease = true;
  }

  async function handleRelease() {
    confirmRelease = false;
    localReleasing = true;
    actionError = null;
    actionNote = null;
    try {
      const r = await releaseProgram(program.id, {
        bump: releaseBump,
        build: true,
        commit: releaseCommit,
        push: releasePush,
        note: releaseNote.trim() || program.suggestedSecurityNote || undefined,
        securityPatch: securityPatchRelease,
        markFindingsShipped: true,
      });
      if (r.release.ok) {
        actionNote = `Released ${program.name} ${r.release.versionBefore} → ${r.release.versionAfter}` +
          (r.release.commitSha ? ` · commit ${r.release.commitSha.slice(0, 7)}` : '') +
          (r.release.pushed ? ' · pushed' : ' · not pushed');
      } else {
        actionError = r.release.error ?? 'Release failed';
      }
      onChanged();
    } catch (e) {
      actionError = e instanceof Error ? e.message : String(e);
    } finally {
      localReleasing = false;
      onChanged();
    }
  }
</script>

<article class="glass-panel p-5 flex flex-col gap-4">
  <header class="flex flex-wrap items-start justify-between gap-3">
    <div class="min-w-0">
      <div class="flex flex-wrap items-center gap-2">
        <h2 class="text-lg font-semibold m-0">{program.name}</h2>
        <span class={statusBadgeClass(program.status)}>{statusLabel(program.status)}</span>
        <span class="badge badge-muted">{program.kind}</span>
        {#if life?.version}
          <span class="badge badge-info">v{life.version}</span>
        {/if}
        {#if isRunning}
          <span class="badge badge-success">Running</span>
        {/if}
      </div>
      {#if program.notes}
        <p class="text-sm m-0 mt-1" style="color: var(--color-text-muted)">{program.notes}</p>
      {/if}
      <p class="text-xs m-0 mt-2 font-mono break-all" style="color: var(--color-text-muted)">
        {program.cargoRootResolved ?? program.roots.cargo ?? 'no cargo root'}
        {#if !program.cargoRootExists}
          <span class="badge badge-danger ml-1">path missing</span>
        {/if}
      </p>
    </div>
    <div class="flex flex-wrap gap-2">
      <button class="ui-button" type="button" onclick={() => (expanded = !expanded)}>
        {expanded ? 'Collapse' : 'Expand'}
      </button>
      <button class="ui-button ui-button-primary" type="button" disabled={busy || !program.enabled} onclick={() => onScan(program.id)}>
        {scanning ? 'Scanning…' : 'Scan'}
      </button>
      {#if canPatch}
        <button
          class="ui-button"
          type="button"
          disabled={busy || !program.enabled}
          onclick={() => (confirmApply = 'all')}
          title="Apply each apply-verdict step in order, then re-scan"
        >
          {localPatching ? 'Patching…' : 'Apply all in order'}
        </button>
      {/if}
    </div>
  </header>

  <div class="flex flex-wrap gap-3 text-sm">
    <div>
      <span style="color: var(--color-text-muted)">Last scan</span>
      <div class="font-medium">{formatWhen(program.report?.scannedAt)}</div>
    </div>
    <div>
      <span style="color: var(--color-text-muted)">Open / audit</span>
      <div class="font-medium">
        {applyFindings.length + waitingFindings.length + majorFindings.length + noFixFindings.length}
        <span class="text-xs font-normal" style="color: var(--color-text-muted)">
          / {program.report?.counts.total ?? findings.length}
        </span>
      </div>
    </div>
    {#if program.npmRootExists || npmOpen.length || sqliteOpen.length || program.report?.layers?.some((l) => l.id === 'npm' || l.id === 'sqlite')}
      <div>
        <span style="color: var(--color-text-muted)">Rust / npm / sqlite</span>
        <div class="font-medium">
          {cargoOpen.length}
          <span class="text-xs font-normal" style="color: var(--color-text-muted)">
            / {npmOpen.length} / {sqliteOpen.length}
          </span>
        </div>
      </div>
    {/if}
    <div>
      <span class={urgencyBadgeClass('emergency')}>Emergency</span>
      <span class="ml-1 font-semibold">{program.report?.counts.emergency ?? 0}</span>
    </div>
    <div>
      <span class={urgencyBadgeClass('normal')}>Normal</span>
      <span class="ml-1 font-semibold">{program.report?.counts.normal ?? 0}</span>
    </div>
    <div>
      <span class={urgencyBadgeClass('track')}>Track</span>
      <span class="ml-1 font-semibold">{program.report?.counts.track ?? 0}</span>
    </div>
    {#if acceptedFindings.length || resolvedFindings.length || (program.report?.counts.closed ?? 0) > 0}
      <div>
        <span class="badge badge-success">Closed</span>
        <span class="ml-1 font-semibold"
          >{program.report?.counts.closed ?? acceptedFindings.length + resolvedFindings.length}</span
        >
      </div>
    {/if}
    {#if verdictSummary}
      <div class="verdict-summary basis-full text-sm" style="color: var(--color-text-secondary)">
        {verdictSummary}
      </div>
    {/if}
    {#if program.report?.gatePreview}
      <div class="gate-preview basis-full text-xs break-words" style="color: var(--color-text-muted)">
        {program.report.gatePreview}
      </div>
    {/if}
    <div>
      <span style="color: var(--color-text-muted)">Verified</span>
      <div class="font-medium">{formatWhen(life?.verifiedAt)}</div>
    </div>
    <div>
      <span style="color: var(--color-text-muted)">Last release</span>
      <div class="font-medium">
        {life?.lastReleaseVersion ? `v${life.lastReleaseVersion}` : '—'}
        {#if life?.lastReleaseSecurityPatch}
          <span class="badge badge-warning ml-1">security patches</span>
        {/if}
        <span class="text-xs" style="color: var(--color-text-muted)">{formatWhen(life?.lastReleaseAt)}</span>
        {#if life?.lastReleaseNote}
          <div class="text-xs font-normal mt-0.5" style="color: var(--color-text-muted)">{life.lastReleaseNote}</div>
        {/if}
      </div>
    </div>
  </div>

  <!-- Lifecycle: run → verify → release/build -->
  <div
    class="rounded-xl px-3 py-3 border flex flex-col gap-3"
    style="border-color: var(--color-border); background: var(--color-bg-elevated)"
  >
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <div class="text-sm font-semibold">Verify &amp; release</div>
        <p class="text-xs m-0 mt-0.5" style="color: var(--color-text-muted)">
          After patches: run the app to smoke-test, mark verified, then bump version / changelog / build.
          Git push is opt-in only.
        </p>
      </div>
      <div class="flex flex-wrap gap-2">
        {#if canRun}
          {#if isRunning}
            <button class="ui-button ui-button-primary" type="button" disabled={localRunning} onclick={handleShow}>
              Show window
            </button>
            <button class="ui-button ui-button-danger" type="button" disabled={localRunning} onclick={handleStop}>
              {localRunning ? 'Stopping…' : 'Stop app'}
            </button>
          {:else}
            <button
              class="ui-button ui-button-primary"
              type="button"
              disabled={busy || !program.enabled}
              onclick={handleRun}
              title={program.commands?.run
                ? `${program.commands.run.command} ${program.commands.run.args.join(' ')}`
                : 'Run'}
            >
              {localRunning ? 'Starting…' : 'Run app'}
            </button>
          {/if}
        {/if}
        <button
          class="ui-button"
          type="button"
          disabled={busy || !program.enabled}
          onclick={handleVerify}
          title="Record that smoke testing passed"
        >
          Mark verified
        </button>
      </div>
    </div>

    {#if isRunning}
      <p class="text-xs m-0" style="color: var(--color-success-foreground)">
        Running PID {life?.run?.pid ?? '—'} · started {formatWhen(life?.run?.startedAt)}
        {#if life?.run?.logPath}
          · log: <code class="font-mono">{life.run.logPath}</code>
        {/if}
      </p>
    {/if}

    {#if canBuild}
      <div class="flex flex-wrap items-end gap-3">
        <label class="flex flex-col gap-1 text-xs">
          <span style="color: var(--color-text-muted)">Version bump</span>
          <select
            class="rounded-md px-2 py-1.5 border text-sm"
            style="border-color: var(--color-border); background: var(--color-bg-base); color: var(--color-text-primary)"
            bind:value={releaseBump}
            disabled={busy}
          >
            <option value="patch">
              patch ({currentVersion ?? '?'} → {nextPatch})
            </option>
            <option value="minor">
              minor ({currentVersion ?? '?'} → {nextMinor})
            </option>
            <option value="major">
              major ({currentVersion ?? '?'} → {nextMajor})
            </option>
            <option value="none">none (rebuild only, keep {currentVersion ?? '?'})</option>
          </select>
        </label>
        <label class="flex items-center gap-2 text-xs self-center">
          <input type="checkbox" bind:checked={releaseCommit} disabled={busy} />
          Git commit
        </label>
        <label class="flex items-center gap-2 text-xs self-center">
          <input type="checkbox" bind:checked={releasePush} disabled={busy || !releaseCommit} />
          Git push
        </label>
        <label class="flex items-center gap-2 text-xs self-center" title="Tag this version as a security-patch build in changelog, commit, and the desk card">
          <input type="checkbox" bind:checked={securityPatchRelease} disabled={busy} />
          Security patch release
        </label>
        <label class="flex flex-col gap-1 text-xs flex-1 min-w-[12rem]">
          <span style="color: var(--color-text-muted)">Release note (optional)</span>
          <input
            class="rounded-md px-2 py-1.5 border text-sm w-full"
            style="border-color: var(--color-border); background: var(--color-bg-base); color: var(--color-text-primary)"
            placeholder={program.suggestedSecurityNote || 'e.g. rusqlite + npm advisories'}
            bind:value={releaseNote}
            disabled={busy}
            onkeydown={(e) => {
              if (e.key === 'Enter') e.preventDefault();
            }}
          />
        </label>
        <button
          class="ui-button"
          type="button"
          disabled={busy || !program.enabled}
          onclick={handlePreview}
          title="Show the release plan and write nothing"
        >
          Preview release
        </button>
        <button
          class="ui-button ui-button-primary"
          type="button"
          disabled={busy || !program.enabled}
          onclick={askRelease}
          title="Bump version, write CHANGELOG, build, optional commit. Push stays off unless you check it."
        >
          {localReleasing ? 'Releasing…' : 'Build & release'}
        </button>
      </div>
      {#if confirmRelease}
        <div
          class="rounded-lg px-3 py-3 border flex flex-col gap-2"
          style="border-color: var(--color-border); background: var(--color-bg-base)"
          role="dialog"
          aria-label="Confirm release"
          tabindex="-1"
          onkeydown={(e) => {
            if (e.key === 'Enter') e.preventDefault();
            if (e.key === 'Escape') confirmRelease = false;
          }}
        >
          <p class="text-sm m-0">
            Release {program.name}? Bump {releaseBump}, build yes, commit {releaseCommit ? 'yes' : 'no'},
            push {releasePush ? 'yes' : 'no'}. This can take several minutes. Enter does not confirm.
          </p>
          <div class="flex flex-wrap gap-2">
            <button
              class="ui-button"
              type="button"
              bind:this={cancelBtn}
              onclick={() => (confirmRelease = false)}
            >
              Cancel
            </button>
            <button
              class="ui-button ui-button-primary"
              type="button"
              onclick={handleRelease}
              onkeydown={(e) => {
                if (e.key === 'Enter') e.preventDefault();
              }}
            >
              Release
            </button>
          </div>
        </div>
      {/if}
      {#if confirmApply}
        <div
          class="rounded-lg px-3 py-3 border flex flex-col gap-2"
          style="border-color: var(--color-border); background: var(--color-bg-base)"
          role="dialog"
          aria-label="Confirm apply"
          tabindex="-1"
          onkeydown={(e) => {
            if (e.key === 'Enter') e.preventDefault();
            if (e.key === 'Escape') confirmApply = null;
          }}
        >
          <p class="text-sm m-0">
            {confirmApply === 'first' ? 'Apply step 1 only?' : 'Apply every step in order?'}
            Each step rescans this app. Enter does not confirm.
          </p>
          <ol class="m-0 pl-5 text-sm">
            {#each confirmApply === 'first' ? applySteps.slice(0, 1) : applySteps as step, i (step.package + '@' + step.version)}
              <li class="verdict-reason break-words">{i + 1}. {step.package} to {step.version}</li>
            {/each}
            {#if previewing}
              <p class="text-sm m-0 verdict-reason">Previewing this step…</p>
            {/if}
            {#each previewLines as line (line)}
              <p class="text-sm m-0 verdict-reason">{line}</p>
            {/each}
            {#each previewLabels as label (label)}
              <p class="text-sm m-0 verdict-reason">{label}</p>
            {/each}
          </ol>
          <div class="flex flex-wrap gap-2">
            <button class="ui-button" type="button" bind:this={applyCancelBtn} onclick={() => (confirmApply = null)}>
              Cancel
            </button>
            <button
              class="ui-button ui-button-primary"
              type="button"
              disabled={previewing || previewBlocked}
              onclick={() => applyForProgram('manual', undefined, confirmApply === 'first' ? 'first' : 'all')}
            >
              {confirmApply === 'first' ? 'Apply step 1' : 'Apply all in order'}
            </button>
          </div>
        </div>
      {/if}
      {#if life?.lastBuildAt}
        <p class="text-xs m-0" style="color: var(--color-text-muted)">
          Last build: {formatWhen(life.lastBuildAt)}
          · {life.lastBuildOk === true ? 'ok' : life.lastBuildOk === false ? 'failed' : '—'}
          {#if life.lastBuildVersion}
            · v{life.lastBuildVersion}
          {/if}
          {#if life.lastCommitSha}
            · {life.lastCommitSha.slice(0, 7)}
          {/if}
        </p>
      {/if}
    {/if}
  </div>

  {#if program.report?.error}
    <p
      class="text-sm m-0 rounded-lg px-3 py-2"
      style="background: var(--color-danger-subtle); color: var(--color-danger-foreground)"
    >
      {program.report.error}
    </p>
  {/if}

  {#if actionNote}
    <p class="text-sm m-0 whitespace-pre-wrap break-words" style="color: var(--color-success-foreground)">{actionNote}</p>
  {/if}

  {#if actionError}
    <p class="text-sm m-0" style="color: var(--color-danger-foreground)">{actionError}</p>
  {/if}

  {#if expanded}
    {#if findings.length === 0}
      <p class="text-sm m-0" style="color: var(--color-text-muted)">
        {program.report
          ? program.report.ok
            ? 'No advisories in the last cargo + npm scan.'
            : 'No findings parsed from the last scan.'
          : 'Run a scan to populate Rust (cargo audit) and npm advisories for this program.'}
      </p>
    {:else}
      <div class="flex flex-col gap-4">
        {#if applySteps.length || applyUnclear}
          <section class="apply-order rounded-xl px-3 py-3 border" style="border-color: var(--color-border)">
            <h3 class="text-sm font-semibold m-0 mb-2">Apply in this order</h3>
            {#if program.lastApply}
              <p class="text-sm m-0 mb-2 verdict-reason">
                {lastApplyBanner(
                  formatWhen(program.lastApply.finishedAt),
                  program.lastApply.packages.filter((row) => row.status === 'updated').length,
                  program.lastApply.packages.filter((row) => row.status === 'failed').length
                )}
              </p>
            {/if}
            {#if applySteps.length}
              <ol class="m-0 pl-5 text-sm flex flex-col gap-1">
                {#each applySteps as step, i (step.package + step.version)}
                  <li class="verdict-reason">
                    {i + 1}. {step.package} to {step.version}
                    <span style="color: var(--color-text-muted)">
                      — clears {step.advisoryIds.join(', ')}
                    </span>
                    {#if lineForStep(program.lastApply?.packages, step)}
                      <div class="step-result">{lineForStep(program.lastApply?.packages, step)}</div>
                    {/if}
                  </li>
                {/each}
              </ol>
            {/if}
            {#if applyUnclear}
              <p class="text-sm m-0 mt-2 verdict-reason" style="color: var(--color-danger-foreground)">{applyUnclear}</p>
            {/if}
            {#if applySteps.length}
              <div class="flex flex-wrap gap-2 mt-3">
                <button class="ui-button ui-button-primary" type="button" disabled={busy} onclick={() => openApply('first')}>
                  Apply step 1
                </button>
                <button class="ui-button" type="button" disabled={busy} onclick={() => openApply('all')}>
                  Apply all in order
                </button>
              </div>
            {/if}
          </section>
        {/if}
        {#each [
          { key: 'apply', label: 'Apply', list: applyFindings },
          { key: 'waiting_upstream', label: 'Waiting on upstream', list: waitingFindings },
          { key: 'needs_major', label: 'Needs major upgrade', list: majorFindings },
          { key: 'no_fix_yet', label: 'No fix yet', list: noFixFindings },
        ] as group (group.key)}
          {#if group.list.length}
            <section>
              <h3 class="text-sm font-semibold m-0 mb-2 flex items-center gap-2">
                <span class="badge badge-info">{group.label}</span>
                <span style="color: var(--color-text-muted)">({group.list.length})</span>
              </h3>
              <ul class="list-none m-0 p-0 flex flex-col gap-2">
                {#each group.list as f (f.advisoryId)}
                  {@const canApply = offerApply(f)}
                  <li
                    class="finding-row rounded-xl px-3 py-3 border"
                    style="border-color: var(--color-border); background: var(--color-bg-elevated)"
                  >
                    <div class="finding-main min-w-0">
                      <div class="finding-title text-sm font-medium">
                        {#if f.url}
                          <a
                            class="finding-id"
                            href={f.url}
                            target="_blank"
                            rel="noreferrer"
                            style="color: var(--color-accent)"
                          >
                            {f.advisoryId}
                          </a>
                        {:else}
                          <span class="finding-id">{f.advisoryId}</span>
                        {/if}
                        <span class="finding-desc font-normal" style="color: var(--color-text-muted)">
                          — {f.title}
                        </span>
                      </div>
                      <div
                        class="finding-meta text-xs mt-1 font-mono"
                        style="color: var(--color-text-secondary)"
                        title="{f.package}@{f.installedVersion ?? '?'} · {f.severity} · fix: {fixLabel(f)} · {f.verdictReason ?? ''}"
                      >
                        <span class="badge badge-info">{verdictLabel(f.verdict)}</span>
                        <span class="finding-meta-sep">·</span>
                        <span class="finding-meta-chip">{f.source === 'npm' ? 'npm' : f.source === 'sqlite' ? 'sqlite' : 'rust'}</span>
                        <span class="finding-meta-sep">·</span>
                        <span class="finding-meta-chip">{f.package}@{f.installedVersion ?? '?'}</span>
                        <span class="finding-meta-sep">·</span>
                        <span class="finding-meta-chip">{f.severity}</span>
                        <span class="finding-meta-sep">·</span>
                        <span class="finding-meta-chip">fix: {fixLabel(f)}</span>
                        <span class="finding-meta-sep">·</span>
                        <span class="finding-meta-chip">plan: {planStatusLabel(f.planStatus)}</span>
                        {#if f.verdictReason}
                          <span class="finding-meta-chip finding-note verdict-reason">{f.verdictReason}</span>
                        {/if}
                        {#if f.versionNote}
                          <span class="finding-meta-chip finding-note">{f.versionNote}</span>
                        {/if}
                        {#if f.deskNote}
                          <span class="finding-meta-chip finding-note">{f.deskNote}</span>
                        {/if}
                        {#if f.urgencySource === 'override'}
                          <span class="finding-meta-sep">·</span>
                          <span class="finding-meta-chip">override</span>
                        {/if}
                      </div>
                    </div>

                    <div class="finding-actions">
                      {#if canApply}
                        <button
                          class="ui-button finding-btn text-xs py-1 px-2"
                          type="button"
                          disabled={busy}
                          onclick={() =>
                            applyForProgram(
                              'manual',
                              findings.filter((row) => sameTarget(row, f)).map((row) => row.advisoryId)
                            )}
                        >
                          Apply fix
                        </button>
                      {:else if f.verdict === 'needs_major' || f.verdict === 'waiting_upstream'}
                        <button
                          class="ui-button finding-btn text-xs py-1 px-2"
                          type="button"
                          disabled={busy}
                          title={f.verdictReason ?? 'Accept this risk without applying the fix'}
                          onclick={() => setPlan(f.advisoryId, 'accepted_risk')}
                        >
                          Accepted risk
                        </button>
                      {:else}
                        <!-- Reserve width so every row's controls line up -->
                        <span class="finding-btn-spacer" aria-hidden="true"></span>
                      {/if}
                      <select
                        class="finding-select text-xs rounded-md px-2 py-1 border"
                        style="border-color: var(--color-border); background: var(--color-bg-base); color: var(--color-text-primary)"
                        disabled={busyId === f.advisoryId || busy}
                        value={f.urgency}
                        onchange={(e) =>
                          setUrgency(f.advisoryId, (e.currentTarget as HTMLSelectElement).value as Urgency)}
                      >
                        <option value="emergency">Emergency</option>
                        <option value="normal">Normal</option>
                        <option value="track">Track</option>
                      </select>
                      <select
                        class="finding-select finding-select-plan text-xs rounded-md px-2 py-1 border"
                        style="border-color: var(--color-border); background: var(--color-bg-base); color: var(--color-text-primary)"
                        disabled={busyId === f.advisoryId || busy}
                        value={f.planStatus}
                        onchange={(e) =>
                          setPlan(f.advisoryId, (e.currentTarget as HTMLSelectElement).value as PlanStatus)}
                      >
                        <option value="open">Open</option>
                        <option value="planned">Planned</option>
                        <option value="in_progress">In progress</option>
                        <option value="applied">Patch applied</option>
                        <option value="blocked">Blocked</option>
                        <option value="open_with_note">Open with note</option>
                        <option value="shipped">Shipped</option>
                        <option value="accepted_risk">Accepted risk</option>
                      </select>
                    </div>
                  </li>
                {/each}
              </ul>
            </section>
          {/if}
        {/each}

        {#if acceptedFindings.length || resolvedFindings.length}
          <section>
            <h3 class="text-sm font-semibold m-0 mb-2 flex items-center gap-2">
              <span class="badge badge-success">closed</span>
              Accepted risk / Resolved
              <span style="color: var(--color-text-muted)">({acceptedFindings.length + resolvedFindings.length})</span>
            </h3>
            <p class="text-xs m-0 mb-2" style="color: var(--color-text-muted)">
              Still reported by cargo-audit (crate still in the lockfile), but marked done in the desk.
              They leave the open patch queue until a parent dependency bump drops the vulnerable version.
            </p>
            <ul class="list-none m-0 p-0 flex flex-col gap-2">
              {#each [...acceptedFindings, ...resolvedFindings] as f (f.advisoryId)}
                <li
                  class="finding-row rounded-xl px-3 py-3 border opacity-80"
                  style="border-color: var(--color-border); background: var(--color-bg-elevated)"
                >
                  <div class="finding-main min-w-0">
                    <div class="finding-title text-sm font-medium">
                      {#if f.url}
                        <a
                          class="finding-id"
                          href={f.url}
                          target="_blank"
                          rel="noreferrer"
                          style="color: var(--color-accent)"
                        >
                          {f.advisoryId}
                        </a>
                      {:else}
                        <span class="finding-id">{f.advisoryId}</span>
                      {/if}
                      <span class="finding-desc font-normal" style="color: var(--color-text-muted)">
                        — {f.title}
                      </span>
                    </div>
                    <div
                      class="finding-meta text-xs mt-1 font-mono"
                      style="color: var(--color-text-secondary)"
                    >
                      <span class="badge badge-muted">{verdictLabel(f.verdict)}</span>
                      <span class="finding-meta-sep">·</span>
                      <span class="finding-meta-chip">{f.package}@{f.installedVersion ?? '?'}</span>
                      <span class="finding-meta-sep">·</span>
                      <span class="finding-meta-chip">plan: {planStatusLabel(f.planStatus)}</span>
                      {#if f.verdictReason}
                        <span class="finding-meta-chip finding-note verdict-reason">{f.verdictReason}</span>
                      {/if}
                      {#if f.versionNote}
                        <span class="finding-meta-chip finding-note">{f.versionNote}</span>
                      {/if}
                      <span class="finding-meta-sep">·</span>
                      <span class="finding-meta-chip">was {f.urgency}</span>
                    </div>
                  </div>
                  <div class="finding-actions">
                    <span class="finding-btn-spacer" aria-hidden="true"></span>
                    <select
                      class="finding-select text-xs rounded-md px-2 py-1 border"
                      style="border-color: var(--color-border); background: var(--color-bg-base); color: var(--color-text-primary)"
                      disabled={busyId === f.advisoryId || busy}
                      value={f.urgency}
                      onchange={(e) =>
                        setUrgency(f.advisoryId, (e.currentTarget as HTMLSelectElement).value as Urgency)}
                    >
                      <option value="emergency">Emergency</option>
                      <option value="normal">Normal</option>
                      <option value="track">Track</option>
                    </select>
                    <select
                      class="finding-select finding-select-plan text-xs rounded-md px-2 py-1 border"
                      style="border-color: var(--color-border); background: var(--color-bg-base); color: var(--color-text-primary)"
                      disabled={busyId === f.advisoryId || busy}
                      value={f.planStatus}
                      onchange={(e) =>
                        setPlan(f.advisoryId, (e.currentTarget as HTMLSelectElement).value as PlanStatus)}
                    >
                      <option value="open">Open</option>
                      <option value="planned">Planned</option>
                      <option value="in_progress">In progress</option>
                      <option value="applied">Patch applied</option>
                      <option value="blocked">Blocked</option>
                      <option value="open_with_note">Open with note</option>
                      <option value="shipped">Shipped</option>
                      <option value="accepted_risk">Accepted risk</option>
                    </select>
                  </div>
                </li>
              {/each}
            </ul>
          </section>
        {/if}
      </div>
    {/if}
  {/if}
</article>
