export type ProgramKind = 'tauri-rust' | 'rust-bin' | 'other';

export type CommandCwdKey = 'cargo' | 'npm' | 'repo';

export type ProgramCommand = {
  /** Which root to run in */
  cwd: CommandCwdKey;
  command: string;
  args: string[];
};

export type VersionFileRef = {
  root: CommandCwdKey;
  /** Relative to that root */
  path: string;
};

/** One file to copy after a successful build. `from` is `root:relative/path`. */
export type PostBuildCopy = {
  from: string;
  /** `%APPDATA%` and `%LOCALAPPDATA%` are expanded. */
  to: string;
};

export type ProgramConfig = {
  id: string;
  name: string;
  kind: ProgramKind;
  enabled: boolean;
  roots: {
    cargo?: string;
    npm?: string;
    /** Git repo root for commits (defaults to npm or cargo) */
    repo?: string;
  };
  commands?: {
    run?: ProgramCommand;
    build?: ProgramCommand;
  };
  /** Copied after a successful build. Omitted means copy nothing. */
  postBuildCopies?: PostBuildCopy[];
  versionFiles?: VersionFileRef[];
  /** Process image names used to stop a launched app (without .exe) */
  processNames?: string[];
  /** Dev server ports to check / free hints (e.g. Vite) */
  devPorts?: number[];
  /**
   * Optional smoke-run safety: environment set on the child only (for example a
   * throwaway test database), variables to clear, and files that must exist first.
   */
  /**
   * Optional pre-release guard: a backup file that must exist and be non-empty
   * before Build & release runs. `%APPDATA%`, `%LOCALAPPDATA%`, `{yesterday}` expand.
   */
  releaseBackupCheck?: { path: string };
  smokeRun?: {
    env?: Record<string, string>;
    clearEnv?: string[];
    requiredFiles?: string[];
  };
  notes?: string;
};

export type ProgramsFile = {
  version: number;
  programs: ProgramConfig[];
};

export type ScheduleInterval = 'daily' | 'weekly' | 'monthly';

/** After a scheduled scan, optionally run cargo update for patchable findings. */
export type AutoPatchPolicy = 'off' | 'emergency' | 'emergency_and_normal';

export type ScheduleConfig = {
  version: number;
  enabled: boolean;
  interval: ScheduleInterval;
  /** Local hour 0–23 */
  hourLocal: number;
  minuteLocal: number;
  /** 0 = Sunday … 6 = Saturday (weekly) */
  weekday: number;
  /** 1–28 (monthly, keep simple) */
  dayOfMonth: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  /**
   * Auto-apply Cargo lockfile updates after scheduled scans.
   * Never commits/pushes. Default: off (scan-only).
   */
  autoPatchPolicy: AutoPatchPolicy;
  /** Last auto-patch job summary (ISO time) */
  lastPatchAt: string | null;
};

export type Urgency = 'emergency' | 'normal' | 'track';
/**
 * open — not started
 * planned — queued for a window
 * in_progress — desk is running cargo update now
 * applied — legacy; new code does not leave a remaining advisory here (Apply would be offered again)
 * shipped — installed version already satisfies the fix, or a post-build scan shows the advisory is gone
 * accepted_risk — owner will not fix; never re-opened as Apply
 * blocked — desk guard refused the fix (major, peer, or transitive). Not applied.
 * open_with_note — verify finished but the advisory remains; Apply is not offered again
 */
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

/** One desk verdict per finding. Computed in the agent from scan data. */
export type Verdict =
  | 'apply'
  | 'waiting_upstream'
  | 'needs_major'
  | 'no_fix_yet'
  | 'accepted_risk'
  | 'resolved';

/** Package the desk would update for an apply verdict. Null for every other verdict. */
export type ApplyTarget = {
  package: string;
  version: string;
};

export type AdvisorySeverity =
  | 'critical'
  | 'high'
  | 'medium'
  | 'low'
  | 'info'
  | 'unknown';

export type FindingSource = 'cargo' | 'npm' | 'sqlite';

export type Finding = {
  advisoryId: string;
  title: string;
  severity: AdvisorySeverity;
  package: string;
  installedVersion: string | null;
  patchedVersions: string | null;
  url: string | null;
  urgency: Urgency;
  urgencySource: 'rule' | 'override';
  planStatus: PlanStatus;
  description?: string;
  /** cargo-audit, npm audit, or bundled SQLite CVEs. Omitted on older reports — treat as cargo. */
  source?: FindingSource;
  /** Desk guard that refused Apply. */
  blockReason?: BlockReason | null;
  blockDetail?: string | null;
  /** Package the fix actually belongs to when it is not `package` (parent retarget). */
  fixPackage?: string | null;
  /** Precise version the guard compared. Not a license to install it when blocked. */
  proposedVersion?: string | null;
  /** npm `range` or a GHSA vulnerable_version_range. Not fixAvailable.version. */
  vulnerableRange?: string | null;
  /** False when patchedVersions was copied from fixAvailable.version. */
  patchedVersionsAreAdvisory?: boolean;
  /** Failure or "advisory remains" note from the desk. */
  deskNote?: string | null;
  /** Agent verdict. planStatus stays the owner's tracking field. */
  verdict?: Verdict;
  /** One-line reason shown on the row. */
  verdictReason?: string;
  /** Set only when verdict is apply. The first step when several copies need different ones. */
  applyTarget?: ApplyTarget | null;
  /** Every apply step for this finding. Several affected copies can need different steps. */
  applyTargets?: ApplyTarget[] | null;
  /** Parent package when verdict is waiting_upstream. */
  waitingOn?: string | null;
  /** Lowest fixed version of this package from the advisory, when one exists. */
  fixedVersion?: string | null;
  /** Lockfile is the installed version. Set when node_modules disagrees. */
  versionNote?: string | null;
};

export type ScanLayerResult = {
  id: FindingSource;
  tool: string;
  ok: boolean;
  error?: string;
  findingCount: number;
};

export type ProgramScanReport = {
  programId: string;
  programName: string;
  scannedAt: string;
  trigger: 'manual' | 'schedule' | 'cli';
  ok: boolean;
  error?: string;
  cargoRoot?: string;
  npmRoot?: string;
  tool: string;
  /** Per-ecosystem scan results (cargo-audit, npm audit). */
  layers?: ScanLayerResult[];
  findings: Finding[];
  /** Numbered apply steps for this scan. Empty when nothing is apply. */
  applyOrder?: ApplyOrder;
  /** Advisory ranges the parser could not read. Apply is not offered for them. */
  unreadRanges?: string[];
  /** What Apply would run after a lockfile change. */
  gatePreview?: string | null;
  counts: {
    total: number;
    /** Open emergency findings (excludes shipped / accepted_risk) */
    emergency: number;
    /** Open normal findings (excludes shipped / accepted_risk) */
    normal: number;
    /** Open track findings (excludes shipped / accepted_risk) */
    track: number;
    /** Still reported by cargo-audit but plan is shipped or accepted_risk */
    closed?: number;
    bySeverity: Record<string, number>;
  };
  status: ProgramCardStatus;
};

export type ApplyOrderStep = {
  package: string;
  version: string;
  /** Advisories this one step clears. */
  advisoryIds: string[];
  /** Shown on a manual confirm. Autopatch never accepts these. */
  dedupeLabels?: string[];
};

export type ApplyOrder = {
  steps: ApplyOrderStep[];
  /** Set when a cycle stops the list. Steps before the cycle are kept. */
  unclear: string | null;
};

export type ProgramCardStatus =
  | 'clean'
  | 'patches_available'
  | 'emergency'
  | 'scan_failed'
  | 'never_scanned'
  | 'disabled';

export type FindingOverride = {
  urgency?: Urgency;
  planStatus?: PlanStatus;
  note?: string;
};

export type OverridesFile = {
  version: number;
  /** programId → advisoryId → override */
  byProgram: Record<string, Record<string, FindingOverride>>;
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
  /** True when this version was cut to ship Patch Desk patches */
  lastReleaseSecurityPatch?: boolean | null;
  lastReleaseNote?: string | null;
};

export type DashboardProgram = ProgramConfig & {
  cargoRootResolved: string | null;
  cargoRootExists: boolean;
  npmRootResolved: string | null;
  npmRootExists: boolean;
  report: ProgramScanReport | null;
  status: ProgramCardStatus;
  lifecycle: ProgramLifecycleState;
  suggestedSecurityNote?: string;
  /** Present until a scan of this program is newer than the job. */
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
    npmAuditAvailable: boolean | null;
    dataDir: string;
    /** git rev-parse --short HEAD of the running agent. */
    gitHash?: string;
  };
};

export type VersionBump = 'patch' | 'minor' | 'major' | 'none';

export type ReleaseRequest = {
  /** Default patch */
  bump?: VersionBump;
  /** Run build command after version bump (default true) */
  build?: boolean;
  /** git add + commit in repo root (default true) */
  commit?: boolean;
  /** git push (default false — never without explicit opt-in) */
  push?: boolean;
  /** Extra note included in changelog / commit body */
  note?: string;
  /** Mark this release as a security-patch build (default true). */
  securityPatch?: boolean;
  /** Mark findings shipped only when a post-build scan shows the advisory is gone */
  markFindingsShipped?: boolean;
  /** Print the plan and write nothing (no bump, changelog, build, commit, or post-build copy). */
  dryRun?: boolean;
};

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

export type PatchPackageStatus = 'updated' | 'unchanged' | 'failed' | 'skipped';

export type PatchPackageResult = {
  package: string;
  status: PatchPackageStatus;
  message: string;
  versionBefore: string | null;
  versionAfter: string | null;
  advisoryIds: string[];
  /** Leave the advisory open so Apply can be offered again. */
  reopen?: boolean;
};

export type PatchApplyRequest = {
  programIds?: string[];
  /** Limit to these advisory ids (optional) */
  advisoryIds?: string[];
  /** Limit to these crate names (optional) */
  packages?: string[];
  /**
   * Which urgencies to patch.
   * - manual: emergency + normal with a fix (default for UI)
   * - emergency / emergency_and_normal: schedule policies
   * - off: no-op
   */
  policy?: AutoPatchPolicy | 'manual';
  dryRun?: boolean;
  /** Re-run cargo audit after updates (default true) */
  rescan?: boolean;
  /** cargo check after each update (default false — slower) */
  verifyBuild?: boolean;
  trigger?: 'manual' | 'schedule' | 'cli';
  /**
   * first — apply only step 1, then rescan.
   * all — apply each step, rescan and re-check the gates after each.
   * Omitted on older callers: the ordered list still runs to the end.
   */
  applyOrderMode?: 'first' | 'all';
  /** Dedupe and dependency lines the manual confirm already showed. */
  confirmDedupe?: string[];
  /** Same list as confirmDedupe. Older clients send confirmDedupe. */
  confirmMajor?: string[];
};

export type PatchJobResult = {
  startedAt: string;
  finishedAt: string;
  trigger: 'manual' | 'schedule' | 'cli';
  policy: AutoPatchPolicy | 'manual';
  dryRun: boolean;
  programs: {
    programId: string;
    programName: string;
    cargoRoot?: string;
    packages: PatchPackageResult[];
    report: ProgramScanReport | null;
    /** Every verify-gate line, including skips. */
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
