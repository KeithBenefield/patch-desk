/**
 * One verdict per finding. Pure: no network, no child processes, no package names.
 * The scanner passes registry versions and the dependency chain in.
 */

import {
  compareVersions,
  installedMeetsAdvisory,
  isMajorChange,
  parsePreciseTarget,
  peerConflict,
  UNREADABLE_RANGE,
  versionSatisfiesRange,
  type PeerDependent,
} from './semverGuard.ts';
import { rangeIsReadable, unreadAdvisoryRange, upperBound } from './semverRange.ts';
import { classifyUrgency } from './urgency.ts';
import type { AdvisorySeverity, ApplyTarget, Finding, Urgency, Verdict } from './types.ts';

export type VersionList =
  | { ok: true; versions: string[] }
  | { ok: false };

export type ParentFact = {
  name: string;
  installed: string | null;
  /** Range this parent currently requires of the vulnerable package. */
  requirement: string | null;
  /** Range required by the parent's newest same-major release. Null if unknown. */
  newestSameMajorRequirement: string | null;
  /** Newest same-major version of this parent. */
  newestSameMajor: string | null;
  /** True when the parent's registry lookup failed. */
  lookupFailed?: boolean;
  /** Same-major releases, newest first. When set, none of them letting the child out is what Waiting means. */
  sameMajorReleases?: { version: string; requirement: string | null }[];
};

export type ChildEscape = {
  installed: string;
  vulnerableRange: string | null;
  patchedVersions: string | null;
  patchedVersionsAreAdvisory?: boolean;
  published: string[];
};

export type VerdictFacts = {
  planStatus: string;
  note?: string | null;
  installed: string | null;
  patchedVersions: string | null;
  vulnerableRange: string | null;
  patchedVersionsAreAdvisory?: boolean;
  /** True when the package is declared by the program root. */
  direct: boolean;
  /** Nearest pinning parent first. */
  parents: ParentFact[];
  /** True when the dependency chain could not be read. */
  chainFailed?: boolean;
  registry: VersionList;
  peers?: PeerDependent[];
};

export type VerdictRow = {
  verdict: Verdict;
  verdictReason: string;
  applyTarget: ApplyTarget | null;
  waitingOn: string | null;
  fixedVersion: string | null;
};

export const REGISTRY_MISS = "couldn't check the registry; rescan";

export function isPrerelease(version: string): boolean {
  const cleaned = version.trim().replace(/^v/i, '');
  const plus = cleaned.indexOf('+');
  const main = plus >= 0 ? cleaned.slice(0, plus) : cleaned;
  return main.includes('-');
}

export function newestRelease(versions: string[]): string | null {
  const usable = versions.filter((v) => parsePreciseTarget(v) != null || /^\d+\.\d+\.\d+/.test(v.trim()));
  const stable = usable.filter((v) => !isPrerelease(v));
  const pool = stable.length ? stable : usable;
  let best: string | null = null;
  for (const v of pool) {
    if (!best || compareVersions(v, best) > 0) best = v;
  }
  return best;
}

/** Same major line as installed, including the 0.x same-minor rule. */
export function sameMajorLine(installed: string, version: string): boolean {
  return !isMajorChange(installed, version);
}

export function newestSameMajor(
  installed: string,
  versions: string[],
  floor: string | null,
  vulnerableRange: string | null
): string | null {
  let best: string | null = null;
  for (const v of versions) {
    if (isPrerelease(v)) continue;
    if (!sameMajorLine(installed, v)) continue;
    if (floor && compareVersions(v, floor) < 0) continue;
    if (vulnerableRange && versionSatisfiesRange(v, vulnerableRange)) continue;
    if (!best || compareVersions(v, best) > 0) best = v;
  }
  return best;
}

function realRange(range: string | null | undefined): string {
  const trimmed = range?.trim() ?? '';
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === 'none' || lower === 'n/a' || lower === 'update available') return '';
  return trimmed;
}

function versionIsSafe(version: string, vuln: string, patched: string | null): boolean {
  if (isPrerelease(version)) return false;
  if (vuln === '*') return false;
  if (vuln) return rangeIsReadable(vuln) && !versionSatisfiesRange(version, vuln);
  if (patched) return rangeIsReadable(patched) && versionSatisfiesRange(version, patched);
  return false;
}

/**
 * Lowest published non-prerelease fix for this installed copy.
 * Same major (0.x: same minor) wins. A higher major is used only when no same-major fix exists.
 * A parent's fixAvailable.version never reaches this function.
 */
export function lowestFixedVersion(input: {
  patchedVersions: string | null;
  vulnerableRange: string | null;
  patchedVersionsAreAdvisory?: boolean;
  published?: string[];
  installed?: string | null;
}): string | null {
  const vuln = realRange(input.vulnerableRange);
  const advisory = input.patchedVersionsAreAdvisory !== false;
  const patched = advisory ? realRange(input.patchedVersions) : '';
  if (vuln === '*') return null;
  if (vuln && !rangeIsReadable(vuln)) return null;
  if (!vuln && patched && !rangeIsReadable(patched)) return null;

  const installed = input.installed?.trim() || null;
  if (installed && vuln && rangeIsReadable(vuln)) {
    const covering = vuln.split('||').map((s) => s.trim()).filter((part) => versionSatisfiesRange(installed, part));
    if (covering.some((part) => upperBound(part).kind === 'unbounded')) return null;
  }

  const published = (input.published ?? []).filter((v) => !isPrerelease(v));
  if (installed && published.length) {
    const above = published.filter(
      (v) => compareVersions(v, installed) > 0 && versionIsSafe(v, vuln, patched || null)
    );
    const same = above.filter((v) => !isMajorChange(installed, v));
    const pool = same.length ? same : above.filter((v) => isMajorChange(installed, v));
    pool.sort((a, b) => compareVersions(a, b));
    return pool[0] ?? null;
  }

  if (!vuln && patched) {
    const floor = parsePreciseTarget(patched);
    if (floor && versionIsSafe(floor, '', patched)) return floor;
  }
  if (vuln && rangeIsReadable(vuln)) {
    const parts = vuln.split('||').map((s) => s.trim()).filter(Boolean);
    const relevant = installed ? parts.filter((part) => versionSatisfiesRange(installed, part)) : parts;
    const use = relevant.length ? relevant : parts;
    const exclusive = use
      .map((part) => upperBound(part))
      .filter((upper) => upper.kind === 'exclusive')
      .map((upper) => (upper.kind === 'exclusive' ? upper.version : ''))
      .filter((version) => version && versionIsSafe(version, vuln, patched || null))
      .sort((a, b) => compareVersions(a, b));
    if (exclusive.length) return exclusive[0] ?? null;
  }
  return null;
}

function exactPin(requirement: string): string | null {
  const trimmed = requirement.trim();
  if (!trimmed || trimmed.includes('||') || /[\s,]/.test(trimmed)) return null;
  const match = trimmed.match(/^=?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?)$/);
  return match?.[1] ?? null;
}

/** Version this requirement would install that is outside the advisory and on the installed major. */
export function broughtChildVersion(requirement: string | null, ctx: ChildEscape): string | null {
  if (!requirement || !ctx.installed) return null;
  const outside = (version: string): boolean => {
    if (isMajorChange(ctx.installed, version)) return false;
    const vuln = realRange(ctx.vulnerableRange);
    if (vuln === '*') return false;
    if (vuln) return rangeIsReadable(vuln) && !versionSatisfiesRange(version, vuln);
    if (ctx.patchedVersionsAreAdvisory !== false) {
      const patched = realRange(ctx.patchedVersions);
      if (patched) return rangeIsReadable(patched) && versionSatisfiesRange(version, patched);
    }
    return false;
  };
  const pin = exactPin(requirement);
  if (pin) return outside(pin) ? pin : null;
  let best: string | null = null;
  for (const version of ctx.published) {
    if (isPrerelease(version)) continue;
    if (!versionSatisfiesRange(version, requirement)) continue;
    if (!outside(version)) continue;
    if (!best || compareVersions(version, best) > 0) best = version;
  }
  return best;
}

type ParentBring = { parentVersion: string; childVersion: string; lockRefresh: boolean };

function parentBring(parent: ParentFact, ctx: ChildEscape): ParentBring | null {
  if (parent.installed && parent.requirement) {
    const child = broughtChildVersion(parent.requirement, ctx);
    if (child) return { parentVersion: parent.installed, childVersion: child, lockRefresh: true };
  }
  const releases = parent.sameMajorReleases?.length
    ? parent.sameMajorReleases
    : parent.newestSameMajor
      ? [{ version: parent.newestSameMajor, requirement: parent.newestSameMajorRequirement }]
      : [];
  for (const rel of releases) {
    if (parent.installed && rel.version === parent.installed) continue;
    const child = broughtChildVersion(rel.requirement, ctx);
    if (child) return { parentVersion: rel.version, childVersion: child, lockRefresh: false };
  }
  return null;
}

function childEscapeOf(facts: VerdictFacts, published: string[]): ChildEscape {
  return {
    installed: facts.installed ?? '',
    vulnerableRange: facts.vulnerableRange,
    patchedVersions: facts.patchedVersions,
    patchedVersionsAreAdvisory: facts.patchedVersionsAreAdvisory,
    published,
  };
}

function pinningParent(parents: ParentFact[], ctx: ChildEscape): ParentFact | null {
  const pinning = parents.find((p) => p.name && !parentBring(p, ctx));
  return pinning ?? parents[0] ?? null;
}

function miss(): VerdictRow {
  return {
    verdict: 'no_fix_yet',
    verdictReason: REGISTRY_MISS,
    applyTarget: null,
    waitingOn: null,
    fixedVersion: null,
  };
}

function noFix(packageName: string, latest: string): VerdictRow {
  return {
    verdict: 'no_fix_yet',
    verdictReason: `No fix yet: ${packageName} ${latest} is the newest release and is still affected`,
    applyTarget: null,
    waitingOn: null,
    fixedVersion: null,
  };
}

function waiting(parent: string, packageName: string, fixed: string): VerdictRow {
  return {
    verdict: 'waiting_upstream',
    verdictReason: `Waiting on ${parent}: needs ${packageName} ${fixed}, which ${parent} doesn't allow yet`,
    applyTarget: null,
    waitingOn: parent,
    fixedVersion: fixed,
  };
}

function needsMajor(packageName: string, installed: string, fixed: string, peerName?: string): VerdictRow {
  const base = `Needs a major upgrade: ${packageName} ${installed} to ${fixed}. Plan it as its own slice`;
  return {
    verdict: 'needs_major',
    verdictReason: peerName ? `${base}. Blocked (peer): ${peerName}` : base,
    applyTarget: null,
    waitingOn: null,
    fixedVersion: fixed,
  };
}

export function computeVerdict(packageName: string, facts: VerdictFacts): VerdictRow {
  if (facts.planStatus === 'accepted_risk') {
    const note = facts.note?.trim();
    return {
      verdict: 'accepted_risk',
      verdictReason: note ? `Accepted risk. ${note}` : 'Accepted risk',
      applyTarget: null,
      waitingOn: null,
      fixedVersion: null,
    };
  }

  const unread =
    unreadAdvisoryRange(facts.vulnerableRange) ??
    (facts.patchedVersionsAreAdvisory === false ? null : unreadAdvisoryRange(facts.patchedVersions));
  if (unread) {
    return {
      verdict: 'no_fix_yet',
      verdictReason: `${UNREADABLE_RANGE} ${unread}; check by hand`,
      applyTarget: null,
      waitingOn: null,
      fixedVersion: null,
    };
  }

  const met = installedMeetsAdvisory({
    installed: facts.installed,
    patchedVersions: facts.patchedVersions,
    vulnerableRange: facts.vulnerableRange,
    patchedVersionsAreAdvisory: facts.patchedVersionsAreAdvisory,
  });
  if (met && facts.installed) {
    return {
      verdict: 'resolved',
      verdictReason: `Resolved: ${facts.installed} already meets the advisory`,
      applyTarget: null,
      waitingOn: null,
      fixedVersion: null,
    };
  }

  if (!facts.registry.ok) return miss();
  const published = facts.registry.versions;
  const latest = newestRelease(published);
  if (!latest) return miss();

  const fixed = lowestFixedVersion({
    patchedVersions: facts.patchedVersions,
    vulnerableRange: facts.vulnerableRange,
    patchedVersionsAreAdvisory: facts.patchedVersionsAreAdvisory,
    published,
    installed: facts.installed,
  });
  const latestVulnerable = Boolean(
    facts.vulnerableRange && versionSatisfiesRange(latest, facts.vulnerableRange)
  );
  if (!fixed || latestVulnerable) {
    return noFix(packageName, latest);
  }
  if (!facts.installed) return miss();

  const major = isMajorChange(facts.installed, fixed);
  if (!major) {
    const targetVersion = newestSameMajor(facts.installed, published, fixed, facts.vulnerableRange);
    if (!targetVersion) {
      if (facts.direct) return needsMajor(packageName, facts.installed, fixed);
      const parent = pinningParent(facts.parents, childEscapeOf(facts, published));
      if (!parent) return facts.chainFailed ? miss() : noFix(packageName, latest);
      return waiting(parent.name, packageName, fixed);
    }
    if (facts.direct) {
      const peer = peerBlock(packageName, targetVersion, facts.peers ?? []);
      if (peer) return needsMajor(packageName, facts.installed, fixed, peer);
      return {
        verdict: 'apply',
        verdictReason: `Apply: update ${packageName} to ${targetVersion}`,
        applyTarget: { package: packageName, version: targetVersion },
        waitingOn: null,
        fixedVersion: fixed,
      };
    }
    return transitiveSameMajor(packageName, facts, fixed, targetVersion);
  }

  if (facts.direct) return needsMajor(packageName, facts.installed, fixed);
  if (facts.chainFailed) return miss();
  const parent = pinningParent(facts.parents, childEscapeOf(facts, published));
  if (!parent) return miss();
  return waiting(parent.name, packageName, fixed);
}

function peerBlock(packageName: string, proposed: string, peers: PeerDependent[]): string | null {
  const hit = peerConflict(packageName, proposed, peers);
  if (!hit.conflict) return null;
  const dep = peers.find((p) => p.peers[packageName] && !versionSatisfiesRange(proposed, p.peers[packageName] ?? ''));
  return dep?.name ?? 'peer';
}

function transitiveSameMajor(
  packageName: string,
  facts: VerdictFacts,
  fixed: string,
  _ownSameMajor: string
): VerdictRow {
  if (facts.chainFailed || !facts.parents.length) return miss();
  const ctx = childEscapeOf(facts, facts.registry.ok ? facts.registry.versions : []);
  const brought = facts.parents.map((parent) => ({ parent, bring: parentBring(parent, ctx) }));
  const lock = brought.find((row) => row.bring?.lockRefresh);
  if (lock?.bring) {
    return {
      verdict: 'apply',
      verdictReason: `Apply: update ${lock.parent.name} to ${lock.bring.parentVersion} (brings ${packageName} ${lock.bring.childVersion})`,
      applyTarget: { package: lock.parent.name, version: lock.bring.parentVersion },
      waitingOn: null,
      fixedVersion: fixed,
    };
  }
  if (facts.parents.some((p) => p.lookupFailed)) return miss();
  const bump = brought.find((row) => row.bring && !row.bring.lockRefresh);
  if (bump?.bring) {
    return {
      verdict: 'apply',
      verdictReason: `Apply: update ${bump.parent.name} to ${bump.bring.parentVersion} (brings ${packageName} ${bump.bring.childVersion})`,
      applyTarget: { package: bump.parent.name, version: bump.bring.parentVersion },
      waitingOn: null,
      fixedVersion: fixed,
    };
  }
  const parent = pinningParent(facts.parents, ctx);
  if (!parent) return miss();
  return waiting(parent.name, packageName, fixed);
}

/**
 * When a parent package is itself an apply target at a newer version,
 * a lockfile refresh through that parent uses the parent's step.
 */
function rowTargets(row: VerdictRow & { applyTargets?: { package: string; version: string }[] | null }): { package: string; version: string }[] {
  if (row.applyTargets?.length) return row.applyTargets;
  return row.applyTarget ? [row.applyTarget] : [];
}

export function foldIntoParentApplies<T extends VerdictRow & { packageName: string; applyTargets?: { package: string; version: string }[] | null }>(
  rows: T[]
): T[] {
  const direct = new Map<string, string>();
  for (const row of rows) {
    if (row.verdict !== 'apply') continue;
    for (const target of rowTargets(row)) {
      if (target.package !== row.packageName) continue;
      const prev = direct.get(row.packageName);
      if (!prev || compareVersions(target.version, prev) > 0) direct.set(row.packageName, target.version);
    }
  }
  return rows.map((row) => {
    if (row.verdict !== 'apply') return row;
    const targets = rowTargets(row);
    if (!targets.length) return row;
    let foldedPrimary = false;
    const nextTargets = targets.map((target) => {
      if (target.package === row.packageName) return target;
      const newer = direct.get(target.package);
      if (!newer || compareVersions(newer, target.version) <= 0) return target;
      if (row.applyTarget && target.package === row.applyTarget.package && target.version === row.applyTarget.version) {
        foldedPrimary = true;
      }
      return { package: target.package, version: newer };
    });
    const unique: { package: string; version: string }[] = [];
    for (const target of nextTargets) {
      if (!unique.some((item) => item.package === target.package && item.version === target.version)) unique.push(target);
    }
    const primary = unique[0] ?? row.applyTarget;
    if (!primary || !foldedPrimary) {
      return { ...row, applyTarget: primary ?? null, applyTargets: unique.length ? unique : null };
    }
    const broughtMatch = row.verdictReason.match(/\(brings \S+ ([^)]+)\)$/);
    const childVersion = broughtMatch?.[1] ?? row.fixedVersion ?? primary.version;
    return {
      ...row,
      applyTarget: primary,
      applyTargets: unique,
      verdictReason: `Apply: update ${primary.package} to ${primary.version} (brings ${row.packageName} ${childVersion})`,
    };
  });
}

const SEVERITY_RANK: Record<string, number> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1,
  unknown: 0,
};

export function urgencyAfterVerdict(
  verdict: Verdict,
  current: {
    urgency: Urgency;
    urgencySource: 'rule' | 'override';
    severity: AdvisorySeverity;
    packageName: string;
    patchedVersions: string | null;
  }
): { urgency: Urgency; urgencySource: 'rule' | 'override' } {
  if (current.urgencySource === 'override') {
    return { urgency: current.urgency, urgencySource: 'override' };
  }
  if (verdict === 'no_fix_yet' || verdict === 'waiting_upstream') {
    return { urgency: 'track', urgencySource: 'rule' };
  }
  if (verdict === 'apply' || verdict === 'needs_major') {
    return classifyUrgency({
      severity: current.severity,
      packageName: current.packageName,
      patchedVersions: current.patchedVersions ?? '>=0.0.0',
      actionable: true,
    });
  }
  return { urgency: current.urgency, urgencySource: current.urgencySource };
}

export function verdictSummary(findings: { verdict?: Verdict | null }[]): string {
  const n = { apply: 0, waiting_upstream: 0, needs_major: 0, no_fix_yet: 0, accepted_risk: 0 };
  for (const f of findings) {
    if (f.verdict && f.verdict in n) n[f.verdict as keyof typeof n] += 1;
  }
  const parts: string[] = [];
  if (n.apply) parts.push(`Apply ${n.apply}`);
  if (n.waiting_upstream) parts.push(`Waiting ${n.waiting_upstream}`);
  if (n.needs_major) parts.push(`Major ${n.needs_major}`);
  if (n.no_fix_yet) parts.push(`No fix ${n.no_fix_yet}`);
  if (n.accepted_risk) parts.push(`Accepted ${n.accepted_risk}`);
  return parts.join(' · ');
}

export function fixChip(finding: Pick<Finding, 'fixedVersion' | 'patchedVersions'>): string {
  if (finding.fixedVersion) return finding.fixedVersion;
  const raw = finding.patchedVersions?.trim() ?? '';
  if (!raw || raw.toLowerCase() === 'update available' || raw.toLowerCase() === 'none' || raw.toLowerCase() === 'n/a') {
    return 'none yet';
  }
  return parsePreciseTarget(raw) ?? 'none yet';
}

export function severityRank(severity: string): number {
  return SEVERITY_RANK[severity] ?? 0;
}
