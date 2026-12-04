import cors from 'cors';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { buildDashboard } from './dashboard.js';
import { REPO_ROOT } from './paths.js';
import { gitShortHash } from './gitHash.js';
import {
  ensureDataDirs,
  loadLatestReport,
  loadPrograms,
  loadSchedule,
  resolveNpmRoot,
  saveReport,
  setOverride,
} from './store.js';
import { defaultPreviewRun, previewNpmStepCached } from './previewStep.js';
import { scanPrograms } from './scan.js';
import { applyPatches, PatchRejectedError } from './patch.js';
import {
  loadLifecycle,
  markVerified,
  releaseProgram,
  showProgramWindow,
  startProgram,
  stopProgram,
} from './lifecycle.js';
import { applyFindingMeta, statusFromFindings, summarizeFindings } from './urgency.js';
import {
  refreshNextRun,
  startScheduler,
  updateSchedule,
} from './schedule.js';
import { clearJob, getActiveJob } from './jobs.js';
import type {
  FindingOverride,
  PatchApplyRequest,
  ReleaseRequest,
  ScheduleConfig,
  Urgency,
  PlanStatus,
} from './types.js';

const PORT = Number(process.env.SECURITY_DESK_PORT ?? 8787);
const UI_DIST = path.join(REPO_ROOT, 'ui', 'dist');

ensureDataDirs();
refreshNextRun();
startScheduler();

const app = express();
app.use(cors({ origin: true }));
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'security-desk-agent',
    repoRoot: REPO_ROOT,
    gitHash: gitShortHash(REPO_ROOT),
    time: new Date().toISOString(),
  });
});

/** Live progress for scan / patch / release (poll while a long job runs). */
app.get('/api/jobs/active', (_req, res) => {
  res.json(getActiveJob());
});

app.post('/api/jobs/clear', (_req, res) => {
  res.json(clearJob());
});

app.get('/api/dashboard', async (_req, res) => {
  try {
    const dash = await buildDashboard();
    res.json(dash);
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

app.get('/api/schedule', (_req, res) => {
  res.json(loadSchedule());
});

app.put('/api/schedule', (req, res) => {
  try {
    const body = req.body as Partial<ScheduleConfig>;
    const allowed: Partial<ScheduleConfig> = {};
    if (typeof body.enabled === 'boolean') allowed.enabled = body.enabled;
    if (body.interval === 'daily' || body.interval === 'weekly' || body.interval === 'monthly') {
      allowed.interval = body.interval;
    }
    if (typeof body.hourLocal === 'number') allowed.hourLocal = body.hourLocal;
    if (typeof body.minuteLocal === 'number') allowed.minuteLocal = body.minuteLocal;
    if (typeof body.weekday === 'number') allowed.weekday = body.weekday;
    if (typeof body.dayOfMonth === 'number') allowed.dayOfMonth = body.dayOfMonth;
    if (
      body.autoPatchPolicy === 'off' ||
      body.autoPatchPolicy === 'emergency' ||
      body.autoPatchPolicy === 'emergency_and_normal'
    ) {
      allowed.autoPatchPolicy = body.autoPatchPolicy;
    }
    const next = updateSchedule(allowed);
    res.json(next);
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

app.post('/api/scan', async (req, res) => {
  try {
    const programIds = Array.isArray(req.body?.programIds)
      ? (req.body.programIds as string[])
      : undefined;
    console.log('[scan] manual', programIds?.join(',') || '(all enabled)');
    const reports = await scanPrograms(programIds, 'manual');
    const dash = await buildDashboard();
    res.json({ reports, dashboard: dash });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

/**
 * Apply cargo / npm updates for patchable findings, then re-scan.
 * Does not git commit/push — only rewrites Cargo.lock / package-lock.json.
 */
app.post('/api/patch', async (req, res) => {
  try {
    const body = (req.body ?? {}) as PatchApplyRequest;
    const policy = body.policy ?? 'manual';
    const validPolicy =
      policy === 'manual' ||
      policy === 'off' ||
      policy === 'emergency' ||
      policy === 'emergency_and_normal';
    if (!validPolicy) {
      res.status(400).json({ error: 'Invalid policy' });
      return;
    }

    console.log(
      '[patch] manual',
      'policy=',
      policy,
      'programs=',
      body.programIds?.join(',') || '(enabled)',
      'dryRun=',
      Boolean(body.dryRun)
    );

    const job = await applyPatches({
      ...body,
      policy,
      trigger: 'manual',
    });
    const dash = await buildDashboard();
    res.json({ job, dashboard: dash });
  } catch (e) {
    const status = e instanceof PatchRejectedError ? e.status : 500;
    res.status(status).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

app.post('/api/programs/:id/preview-step', async (req, res) => {
  try {
    const program = loadPrograms().find((item) => item.id === req.params.id);
    if (!program) {
      res.status(404).json({ error: 'Unknown program' });
      return;
    }
    const npmRoot = resolveNpmRoot(program);
    if (!npmRoot) {
      res.json({ ok: true, labels: [], cargo: true });
      return;
    }
    const body = (req.body ?? {}) as { package?: string; version?: string; refresh?: boolean; children?: string[] };
    const target = String(body.package ?? '').trim();
    const version = String(body.version ?? '').trim();
    if (!target || !version) {
      res.status(400).json({ error: 'package and version are required' });
      return;
    }
    const outcome = await previewNpmStepCached({
      npmRoot,
      programId: program.id,
      target,
      version,
      refresh: body.refresh === true,
      children: Array.isArray(body.children) ? body.children.map(String) : [],
      run: defaultPreviewRun,
    });
    res.json(outcome);
  } catch (e) {
    res.status(500).json({ ok: false, line: "Couldn't preview this step; it will follow the block and rollback rules.", error: e instanceof Error ? e.message : String(e) });
  }
});

app.put('/api/findings/:programId/:advisoryId', (req, res) => {
  try {
    const { programId, advisoryId } = req.params;
    const body = req.body as FindingOverride;
    const patch: FindingOverride = {};
    const urgencies: Urgency[] = ['emergency', 'normal', 'track'];
    const plans: PlanStatus[] = [
      'open',
      'planned',
      'in_progress',
      'applied',
      'shipped',
      'accepted_risk',
    ];
    if (body.urgency && urgencies.includes(body.urgency)) patch.urgency = body.urgency;
    if (body.planStatus && plans.includes(body.planStatus)) patch.planStatus = body.planStatus;
    if (!patch.urgency && !patch.planStatus) {
      res.status(400).json({ error: 'Provide urgency and/or planStatus' });
      return;
    }

    const override = setOverride(programId, advisoryId, patch);
    const report = loadLatestReport(programId);
    if (report) {
      report.findings = report.findings.map((f) => {
        if (f.advisoryId !== advisoryId) return f;
        return applyFindingMeta(
          {
            advisoryId: f.advisoryId,
            title: f.title,
            severity: f.severity,
            package: f.package,
            installedVersion: f.installedVersion,
            patchedVersions: f.patchedVersions,
            url: f.url,
            description: f.description,
          },
          { ...getMergedOverride(programId, advisoryId, override) }
        );
      });
      report.counts = summarizeFindings(report.findings);
      report.status = statusFromFindings(report.ok, report.findings, true);
      saveReport(report);
    }

    res.json({ ok: true, override, report });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

function getMergedOverride(
  programId: string,
  advisoryId: string,
  latest: FindingOverride
): FindingOverride {
  void programId;
  void advisoryId;
  return latest;
}

app.get('/api/programs', (_req, res) => {
  res.json({ programs: loadPrograms() });
});

app.get('/api/programs/:id/lifecycle', (req, res) => {
  try {
    res.json(loadLifecycle(req.params.id));
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

/** Launch the program for smoke-testing after patches. */
app.post('/api/programs/:id/run', async (req, res) => {
  try {
    const state = await startProgram(req.params.id);
    const dash = await buildDashboard();
    res.json({ run: state, dashboard: dash });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

app.post('/api/programs/:id/stop', async (req, res) => {
  try {
    const state = stopProgram(req.params.id);
    const dash = await buildDashboard();
    res.json({ run: state, dashboard: dash });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

/** Bring a running smoke-test window to the front (primary monitor). */
app.post('/api/programs/:id/show', async (req, res) => {
  try {
    const result = showProgramWindow(req.params.id);
    const dash = await buildDashboard();
    res.status(result.ok ? 200 : 404).json({ ...result, dashboard: dash });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

/** Operator confirms smoke test looked good. */
app.post('/api/programs/:id/verify', async (req, res) => {
  try {
    const lifecycle = markVerified(req.params.id);
    const dash = await buildDashboard();
    res.json({ lifecycle, dashboard: dash });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

/**
 * Bump version, write changelog from patches, build release, optional git commit.
 * push defaults false.
 */
app.post('/api/programs/:id/release', async (req, res) => {
  try {
    const body = (req.body ?? {}) as ReleaseRequest;
    console.log('[release]', req.params.id, body);
    const release = await releaseProgram(req.params.id, body);
    const dash = await buildDashboard();
    const status = release.dryRun || release.ok ? 200 : 500;
    res.status(status).json({ release, dashboard: dash });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

/** Serve built Svelte UI from the same origin as /api (WebView2 desktop shell). */
const uiDistReady = fs.existsSync(path.join(UI_DIST, 'index.html'));
if (uiDistReady) {
  app.use(
    express.static(UI_DIST, {
      etag: false,
      lastModified: false,
      setHeaders(res, filePath) {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-store');
        } else {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    })
  );
  // SPA fallback — API routes above take precedence
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api')) return next();
    res.sendFile(path.join(UI_DIST, 'index.html'), (err) => {
      if (err) next(err);
    });
  });
  console.log(`UI static: ${UI_DIST}`);
} else {
  console.log(`UI static: (missing) build with npm run build -w ui — dev UI on :5175`);
}

app.listen(PORT, () => {
  console.log(`Patch Desk agent on http://localhost:${PORT}`);
  console.log(`Repo root: ${REPO_ROOT}`);
  console.log(`Programs: ${loadPrograms().map((p) => p.id).join(', ') || '(none)'}`);
});
