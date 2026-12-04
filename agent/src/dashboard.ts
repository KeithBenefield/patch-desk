import fs from 'node:fs';
import path from 'node:path';
import {
  cargoRootExists,
  loadLatestReport,
  loadPrograms,
  loadSchedule,
  npmRootExists,
  resolveCargoRoot,
  resolveNpmRoot,
} from './store.js';
import { DATA_DIR, REPO_ROOT } from './paths.js';
import { programRows, selectLastApply, type ApplyJob } from './stepResult.js';
import { gitShortHash } from './gitHash.js';
import { cardStatusForProgram, isCargoAuditAvailable, isNpmAuditAvailable } from './scan.js';
import { mergeSqliteIntoReport } from './sqlite.js';
import { defaultSecurityReleaseNote, loadLifecycle } from './lifecycle.js';
import type { DashboardProgram, DashboardResponse, ProgramCardStatus } from './types.js';

function effectiveStatus(program: DashboardProgram): ProgramCardStatus {
  if (!program.enabled) return 'disabled';
  if (program.report) return program.report.status;
  if (!program.cargoRootExists && !program.npmRootExists) return 'scan_failed';
  return 'never_scanned';
}

function readPatchJobs(): ApplyJob[] {
  const dir = path.join(DATA_DIR, 'patches');
  if (!fs.existsSync(dir)) return [];
  const jobs: ApplyJob[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (name === 'latest.json' || !name.endsWith('.json')) continue;
    try {
      jobs.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as ApplyJob);
    } catch {
      /* skip a bad file */
    }
  }
  return jobs;
}

export async function buildDashboard(): Promise<DashboardResponse> {
  const programs = loadPrograms();
  const schedule = loadSchedule();
  const patchJobs = readPatchJobs();

  const dashPrograms: DashboardProgram[] = programs.map((p) => {
    const cargoRootResolved = resolveCargoRoot(p);
    const npmRootResolved = resolveNpmRoot(p);
    let report = loadLatestReport(p.id);
    if (report && cargoRootResolved) {
      report = mergeSqliteIntoReport(p, report, cargoRootResolved);
    }
    const lifecycle = loadLifecycle(p.id);
    const lastJob = selectLastApply(patchJobs, p.id, report?.scannedAt ?? null);
    const lastRows = lastJob ? programRows(lastJob, p.id) : [];
    const base: DashboardProgram = {
      ...p,
      cargoRootResolved,
      cargoRootExists: cargoRootExists(p),
      npmRootResolved,
      npmRootExists: npmRootExists(p),
      report,
      status: report?.status ?? cardStatusForProgram(p),
      lifecycle,
      suggestedSecurityNote: defaultSecurityReleaseNote(p.id),
      lastApply: lastJob
        ? {
            finishedAt: lastJob.finishedAt,
            packages: lastRows.map((row) => ({
              package: row.package,
              status: row.status,
              message: row.message,
              versionBefore: row.versionBefore,
              versionAfter: row.versionAfter,
            })),
          }
        : null,
    };
    base.status = effectiveStatus(base);
    return base;
  });

  const fleet = {
    emergency: 0,
    normal: 0,
    track: 0,
    scanFailed: 0,
    neverScanned: 0,
    clean: 0,
  };

  for (const p of dashPrograms) {
    if (p.status === 'emergency') fleet.emergency += 1;
    else if (p.status === 'patches_available') fleet.normal += 1;
    else if (p.status === 'scan_failed') fleet.scanFailed += 1;
    else if (p.status === 'never_scanned') fleet.neverScanned += 1;
    else if (p.status === 'clean') fleet.clean += 1;

    if (p.report) {
      fleet.track += p.report.counts.track;
    }
  }

  let cargoAuditAvailable: boolean | null = null;
  let npmAuditAvailable: boolean | null = null;
  try {
    cargoAuditAvailable = await isCargoAuditAvailable();
  } catch {
    cargoAuditAvailable = false;
  }
  try {
    npmAuditAvailable = await isNpmAuditAvailable();
  } catch {
    npmAuditAvailable = false;
  }

  return {
    generatedAt: new Date().toISOString(),
    programs: dashPrograms,
    schedule,
    fleet,
    agent: {
      cargoAuditAvailable,
      npmAuditAvailable,
      dataDir: DATA_DIR,
      gitHash: gitShortHash(REPO_ROOT),
    },
  };
}
