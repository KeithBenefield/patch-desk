export type ScheduleInterval = 'daily' | 'weekly' | 'monthly';
export type AutoPatchPolicy = 'off' | 'emergency' | 'emergency_and_normal';

export type ScheduleConfig = {
  version: number;
  enabled: boolean;
  interval: ScheduleInterval;
  hourLocal: number;
  minuteLocal: number;
  weekday: number;
  dayOfMonth: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  autoPatchPolicy: AutoPatchPolicy;
  lastPatchAt: string | null;
};

export type Urgency = 'emergency' | 'normal' | 'track';
export type PlanStatus =
  | 'open'
  | 'planned'
  | 'in_progress'
  | 'applied'
  | 'shipped'
  | 'accepted_risk'
  | 'blocked'
  | 'open_with_note';

export type BlockReason = 'major' | 'peer' | 'transitive';
export type Verdict =
  | 'apply'
  | 'waiting_upstream'
  | 'needs_major'
  | 'no_fix_yet'
  | 'accepted_risk'
  | 'resolved';
export type ApplyTarget = { package: string; version: string };
export type ApplyOrderStep = {
  package: string;
  version: string;
  advisoryIds: string[];
  dedupeLabels?: string[];
};
export type ApplyOrder = { steps: ApplyOrderStep[]; unclear: string | null };
export type ProgramCardStatus =
  | 'clean'
  | 'patches_available'
  | 'emergency'
  | 'scan_failed'
  | 'never_scanned'
  | 'disabled';

export type Finding = {
  advisoryId: string;
  title: string;
  severity: string;
  package: string;
  installedVersion: string | null;
  patchedVersions: string | null;
  url: string | null;
  urgency: Urgency;
  urgencySource: 'rule' | 'override';
  planStatus: PlanStatus;
  description?: string;
  source?: 'cargo' | 'npm' | 'sqlite';
  blockReason?: BlockReason | null;
  blockDetail?: string | null;
  fixPackage?: string | null;
  proposedVersion?: string | null;
  vulnerableRange?: string | null;
  patchedVersionsAreAdvisory?: boolean;
  deskNote?: string | null;
  verdict?: Verdict;
  verdictReason?: string;
  applyTarget?: ApplyTarget | null;
  applyTargets?: ApplyTarget[] | null;
  waitingOn?: string | null;
  fixedVersion?: string | null;
  versionNote?: string | null;
};

export type ScanLayerResult = {
  id: 'cargo' | 'npm' | 'sqlite';
  tool: string;
  ok: boolean;
  error?: string;
  findingCount: number;
};

export type ProgramScanReport = {
  programId: string;
  programName: string;
  scannedAt: string;
  trigger: string;
  ok: boolean;
  error?: string;
  cargoRoot?: string;
  npmRoot?: string;
  tool: string;
  layers?: ScanLayerResult[];
  findings: Finding[];
  applyOrder?: ApplyOrder;
  unreadRanges?: string[];
  gatePreview?: string | null;
  counts: {
    total: number;
    emergency: number;
    normal: number;
    track: number;
    closed?: number;
    bySeverity: Record<string, number>;
  };
  status: ProgramCardStatus;
};

export type ProgramRunState = {
  programId: string;
  running: boolean;
  pid: number | null;
  startedAt: string | null;
  command: string | null;
  lastExitCode: number | null;
  lastExitAt: string | null;
  logPath: string | null;
};

export type ProgramLifecycleState = {
  programId: string;
  version: string | null;
  run: ProgramRunState;
  verifiedAt: string | null;
  lastBuildAt: string | null;
  lastBuildOk: boolean | null;
  lastBuildVersion: string | null;
  lastReleaseAt: string | null;
  lastReleaseVersion: string | null;
  lastCommitSha: string | null;
  lastReleaseSecurityPatch?: boolean | null;
  lastReleaseNote?: string | null;
};

export type DashboardProgram = {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  roots: { cargo?: string; npm?: string; repo?: string };
  notes?: string;
  cargoRootResolved: string | null;
  cargoRootExists: boolean;
  npmRootResolved?: string | null;
  npmRootExists?: boolean;
  report: ProgramScanReport | null;
  status: ProgramCardStatus;
  lifecycle: ProgramLifecycleState;
  suggestedSecurityNote?: string;
  lastApply?: {
    finishedAt: string;
    packages: {
      package: string;
      status: string;
      message: string;
      versionBefore: string | null;
      versionAfter: string | null;
    }[];
  } | null;
  commands?: {
    run?: { cwd: string; command: string; args: string[] };
    build?: { cwd: string; command: string; args: string[] };
  };
};

export type DashboardResponse = {
  generatedAt: string;
  programs: DashboardProgram[];
  schedule: ScheduleConfig;
  fleet: {
    emergency: number;
    normal: number;
    track: number;
    scanFailed: number;
    neverScanned: number;
    clean: number;
  };
  agent: {
    cargoAuditAvailable: boolean | null;
    npmAuditAvailable?: boolean | null;
    dataDir: string;
    gitHash?: string;
  };
};

export type PatchPackageResult = {
  package: string;
  status: 'updated' | 'unchanged' | 'failed' | 'skipped';
  message: string;
  versionBefore: string | null;
  versionAfter: string | null;
  advisoryIds: string[];
  reopen?: boolean;
};

export type PatchJobResult = {
  startedAt: string;
  finishedAt: string;
  trigger: string;
  policy: string;
  dryRun: boolean;
  programs: {
    programId: string;
    programName: string;
    packages: PatchPackageResult[];
    gates?: string[];
    error?: string;
  }[];
  summary: {
    programs: number;
    packagesAttempted: number;
    packagesUpdated: number;
    packagesUnchanged: number;
    packagesFailed: number;
    packagesSkipped: number;
  };
};

export type VersionBump = 'patch' | 'minor' | 'major' | 'none';

export type ReleaseResult = {
  programId: string;
  programName: string;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  versionBefore: string | null;
  versionAfter: string | null;
  changelogPath: string | null;
  changelogPreview: string | null;
  commitSha: string | null;
  pushed: boolean;
  buildOk: boolean | null;
  buildLog: string | null;
  steps: { name: string; ok: boolean; detail: string }[];
  error?: string;
  dryRun?: boolean;
};
