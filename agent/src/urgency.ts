import type {
  AdvisorySeverity,
  Finding,
  FindingOverride,
  PlanStatus,
  ProgramCardStatus,
  Urgency,
} from './types.js';

/** Crates where high/critical + fix ⇒ emergency by default */
const HIGH_RISK_PACKAGE =
  /^(aes|aes-gcm|argon2|ring|rustls|openssl|native-tls|hyper|reqwest|ureq|tauri|tauri-utils|tauri-runtime|wry|tao|rusqlite|libsqlite3-sys|sqlx|tokio|quinn|h2|rustcrypto|orion|blake3|sha2|hmac|password-hash|keyring|jsonwebtoken|oauth|cookie|csrf|bytes|http|http-body|mio|idna|electron|express|axios|node-fetch|ws|passport|bcrypt|tar|protobufjs|lodash|minimist|next|webpack|esbuild|vite|svelte|rollup|semver|devalue)/i;

/** Plan statuses that mean "not open work" in the desk queue */
export function isTerminalPlan(plan: PlanStatus | string | undefined): boolean {
  return plan === 'shipped' || plan === 'accepted_risk';
}

/** Still in the open patch / track queue */
export function isOpenFinding(f: Pick<Finding, 'planStatus'>): boolean {
  return !isTerminalPlan(f.planStatus);
}

export function normalizeSeverity(raw: unknown): AdvisorySeverity {
  const s = String(raw ?? 'unknown').toLowerCase();
  if (s === 'moderate') return 'medium';
  if (s === 'critical' || s === 'high' || s === 'medium' || s === 'low' || s === 'info') {
    return s;
  }
  // cargo-audit sometimes uses "warn" etc.
  if (s === 'warn' || s === 'warning') return 'medium';
  if (s === 'error') return 'high';
  return 'unknown';
}

export function hasPatchedVersion(patched: string | null | undefined): boolean {
  if (!patched) return false;
  const t = patched.trim().toLowerCase();
  if (!t || t === 'none' || t === 'n/a') return false;
  return true;
}

export function classifyUrgency(input: {
  severity: AdvisorySeverity;
  packageName: string;
  patchedVersions: string | null;
  override?: FindingOverride;
  /** Blocked fixes stay in the emergency/normal queue even without a precise target. */
  actionable?: boolean;
}): { urgency: Urgency; urgencySource: 'rule' | 'override' } {
  if (input.override?.urgency) {
    return { urgency: input.override.urgency, urgencySource: 'override' };
  }

  const fixable = hasPatchedVersion(input.patchedVersions) || input.actionable === true;
  const severe = input.severity === 'critical' || input.severity === 'high';
  const bare = input.packageName.replace(/^@/, '').split('/')[0] ?? input.packageName;
  const highRisk = HIGH_RISK_PACKAGE.test(input.packageName) || HIGH_RISK_PACKAGE.test(bare);

  if (!fixable) {
    return { urgency: 'track', urgencySource: 'rule' };
  }
  if (severe && highRisk) {
    return { urgency: 'emergency', urgencySource: 'rule' };
  }
  if (input.severity === 'critical') {
    return { urgency: 'emergency', urgencySource: 'rule' };
  }
  return { urgency: 'normal', urgencySource: 'rule' };
}

export function applyFindingMeta(
  base: Omit<Finding, 'urgency' | 'urgencySource' | 'planStatus'>,
  override?: FindingOverride
): Finding {
  const { urgency, urgencySource } = classifyUrgency({
    severity: base.severity,
    packageName: base.package,
    patchedVersions: base.patchedVersions,
    override,
    actionable: Boolean(base.blockReason),
  });
  const overridden = override?.planStatus;
  const planStatus =
    overridden === 'accepted_risk' || overridden === 'shipped' ? overridden : (overridden ?? 'open');
  return {
    ...base,
    urgency,
    urgencySource,
    planStatus,
    deskNote: override?.note ?? base.deskNote ?? null,
  };
}

/**
 * Counts for the card header.
 * emergency / normal / track = open work only (excludes shipped + accepted_risk).
 * closed = terminal plan statuses that cargo-audit still reports.
 * total = every advisory still present in the audit (open + closed).
 */
export function summarizeFindings(findings: Finding[]): {
  total: number;
  emergency: number;
  normal: number;
  track: number;
  closed: number;
  bySeverity: Record<string, number>;
} {
  const bySeverity: Record<string, number> = {};
  let emergency = 0;
  let normal = 0;
  let track = 0;
  let closed = 0;
  for (const f of findings) {
    bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
    if (isTerminalPlan(f.planStatus)) {
      closed += 1;
      continue;
    }
    if (f.urgency === 'emergency') emergency += 1;
    else if (f.urgency === 'normal') normal += 1;
    else track += 1;
  }
  return {
    total: findings.length,
    emergency,
    normal,
    track,
    closed,
    bySeverity,
  };
}

/**
 * Card status from findings. Shipped / accepted_risk do not keep the card in
 * emergency or patches_available — cargo-audit may still list them until the
 * lockfile actually drops the crate.
 */
export function statusFromFindings(
  ok: boolean,
  findings: Finding[],
  enabled: boolean
): ProgramCardStatus {
  if (!enabled) return 'disabled';
  if (!ok) return 'scan_failed';
  const open = findings.filter(isOpenFinding);
  if (open.some((f) => f.urgency === 'emergency')) return 'emergency';
  if (open.some((f) => f.urgency === 'normal')) return 'patches_available';
  // Only track (informational) and/or closed plans left — no open patch work
  if (open.some((f) => f.urgency === 'track')) return 'patches_available';
  return 'clean';
}
