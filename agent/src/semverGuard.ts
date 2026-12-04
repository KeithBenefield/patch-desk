/**
 * Pure version and Apply-guard helpers. No network, no child processes.
 * Major = a change of the leftmost non-zero semver component (up or down).
 * Range checks live in semverRange.ts.
 */

import {
  compareVersions,
  rangeIsReadable,
  semverCore,
  unreadAdvisoryRange,
  versionSatisfiesRange,
} from './semverRange.ts';

export { compareVersions, rangeIsReadable, semverCore, unreadAdvisoryRange, versionSatisfiesRange };

export const UNREADABLE_RANGE = "Can't read the advisory range";

export type BlockReason = 'major' | 'peer' | 'transitive';

export type PeerDependent = {
  name: string;
  version: string;
  peers: Record<string, string>;
};

export type ApplyDecision =
  | { action: 'apply'; proposed: string | null; detail: string }
  | { action: 'skip-satisfied'; proposed: string | null; detail: string }
  | { action: 'block'; reason: BlockReason; proposed: string | null; detail: string }
  | { action: 'open-note'; noteKind: 'downgrade' | 'parent-fix' | 'unreadable'; proposed: null; detail: string };

export type FixAttribution = {
  fixPackage: string;
  patchedVersions: string | null;
  proposedVersion: string | null;
  blockReason: 'transitive' | null;
  blockDetail: string | null;
};

/** First usable x.y.z floor. A target that is not a precise version is not applied. */
export function parsePreciseTarget(patchedVersions: string | null | undefined): string | null {
  if (!patchedVersions) return null;
  const trimmed = patchedVersions.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'none' || lower === 'n/a' || lower === 'update available') return null;
  const ge = trimmed.match(/>=\s*([0-9]+\.[0-9]+\.[0-9]+(?:[0-9A-Za-z._-]*)?)/);
  if (ge?.[1] && isPreciseTriple(ge[1])) return ge[1];
  const caret = trimmed.match(/\^\s*([0-9]+\.[0-9]+\.[0-9]+(?:[0-9A-Za-z._-]*)?)/);
  if (caret?.[1] && isPreciseTriple(caret[1])) return caret[1];
  const plain = trimmed.match(/\b([0-9]+\.[0-9]+\.[0-9]+(?:[0-9A-Za-z._-]*)?)\b/);
  if (plain?.[1] && isPreciseTriple(plain[1])) return plain[1];
  return null;
}

function isPreciseTriple(token: string): boolean {
  return /^[0-9]+\.[0-9]+\.[0-9]+(?:[0-9A-Za-z._-]*)?$/.test(token);
}

/**
 * True when the leftmost non-zero component differs.
 * 8.3.5 → 6.2.7 is a major change (downgrade). 0.32.1 → 0.33.0 is too.
 * 1.2.3 → 1.2.4 is not.
 */
export function isMajorChange(installed: string, proposed: string): boolean {
  const a = semverCore(installed);
  const b = semverCore(proposed);
  const n = Math.max(a.length, b.length, 1);
  for (let i = 0; i < n; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av === 0 && bv === 0) continue;
    return av !== bv;
  }
  return false;
}

/** True when the offered version is lower than the installed version, including a prerelease of the same release. */
export function isDowngrade(installed: string, proposed: string): boolean {
  return compareVersions(proposed, installed) < 0;
}

/** Drop a patched-range string whose precise floor is below the installed version. */
export function hideDowngradeRange(installed: string | null, patchedVersions: string | null): string | null {
  const precise = parsePreciseTarget(patchedVersions);
  if (installed && precise && isDowngrade(installed, precise)) return null;
  return patchedVersions;
}

type GuardedFinding = {
  planStatus: string;
  installedVersion: string | null;
  patchedVersions: string | null;
  proposedVersion?: string | null;
  blockReason?: string | null;
  blockDetail?: string | null;
  deskNote?: string | null;
  package: string;
  fixPackage?: string | null;
};

/** Plan row after decideApply. No I/O, so tests can run it without the scanner. */
export function applyGuardDecision<T extends GuardedFinding>(finding: T, decision: ApplyDecision): T {
  if (decision.action === 'block') {
    return {
      ...finding,
      blockReason: decision.reason,
      blockDetail: decision.detail,
      proposedVersion: decision.proposed ?? finding.proposedVersion ?? null,
      planStatus: finding.planStatus === 'accepted_risk' ? 'accepted_risk' : 'blocked',
    };
  }
  if (decision.action === 'open-note') {
    return {
      ...finding,
      planStatus: finding.planStatus === 'accepted_risk' ? 'accepted_risk' : 'open_with_note',
      blockReason: null,
      blockDetail: null,
      proposedVersion: null,
      patchedVersions:
        decision.noteKind === 'parent-fix'
          ? null
          : hideDowngradeRange(finding.installedVersion, finding.patchedVersions ?? null),
      deskNote: decision.detail,
    };
  }
  if (finding.planStatus === 'accepted_risk') return finding;
  if (decision.action === 'skip-satisfied') {
    return {
      ...finding,
      planStatus: 'shipped',
      blockReason: null,
      blockDetail: decision.detail,
      proposedVersion: null,
      patchedVersions: hideDowngradeRange(finding.installedVersion, finding.patchedVersions ?? null),
      deskNote: decision.detail,
    };
  }
  if (finding.planStatus === 'shipped') {
    return { ...finding, proposedVersion: decision.proposed ?? finding.proposedVersion ?? null };
  }
  if (finding.planStatus === 'applied') {
    return {
      ...finding,
      planStatus: 'open_with_note',
      proposedVersion: decision.proposed ?? finding.proposedVersion ?? null,
      deskNote: finding.deskNote || 'Advisory remains after a patch attempt. Apply is not offered again.',
    };
  }
  return { ...finding, proposedVersion: decision.proposed ?? finding.proposedVersion ?? null };
}

/** Autopatch and Apply must not take a parent version or any downgrade. */
export function applyIsRefused(finding: {
  package: string;
  installedVersion: string | null;
  patchedVersions: string | null;
  proposedVersion?: string | null;
  fixPackage?: string | null;
}): boolean {
  if (finding.fixPackage && finding.fixPackage !== finding.package) return true;
  const offered = finding.proposedVersion ?? parsePreciseTarget(finding.patchedVersions);
  return Boolean(finding.installedVersion && offered && isDowngrade(finding.installedVersion, offered));
}

export function peerConflict(
  packageName: string,
  proposed: string,
  dependents: PeerDependent[]
): { conflict: boolean; detail: string } {
  for (const dep of dependents) {
    const range = dep.peers[packageName];
    if (!range) continue;
    if (!versionSatisfiesRange(proposed, range)) {
      return {
        conflict: true,
        detail: `${dep.name}@${dep.version} peerDependencies ${packageName} "${range}" rejects ${proposed}`,
      };
    }
  }
  return { conflict: false, detail: '' };
}

/**
 * A parent's fixAvailable.version is not stored or applied as the transitive package's fix.
 * fixPackage still names the parent (retarget). The parent's own advisory is guarded on its own row.
 * When this package has no fix version of its own, the planner lists it as Open with a note.
 */
export function attributeFix(
  vulnerablePackage: string,
  fixAvailable: true | false | null | undefined | { name?: unknown; version?: unknown }
): FixAttribution {
  if (fixAvailable === true) {
    return {
      fixPackage: vulnerablePackage,
      patchedVersions: null,
      proposedVersion: null,
      blockReason: null,
      blockDetail: null,
    };
  }
  if (!fixAvailable || typeof fixAvailable !== 'object') {
    return {
      fixPackage: vulnerablePackage,
      patchedVersions: null,
      proposedVersion: null,
      blockReason: null,
      blockDetail: null,
    };
  }
  const name = fixAvailable.name != null && String(fixAvailable.name).trim()
    ? String(fixAvailable.name).trim()
    : vulnerablePackage;
  const version =
    fixAvailable.version != null && String(fixAvailable.version).trim()
      ? String(fixAvailable.version).trim()
      : null;
  if (name !== vulnerablePackage) {
    return {
      fixPackage: name,
      patchedVersions: null,
      proposedVersion: null,
      blockReason: 'transitive',
      blockDetail: `Retargeted to ${name}. No precise floor is applied to ${vulnerablePackage}.`,
    };
  }
  return {
    fixPackage: name,
    patchedVersions: version ? `>=${version}` : null,
    proposedVersion: version,
    blockReason: null,
    blockDetail: null,
  };
}

function rangeIsAdvisory(range: string | null | undefined): range is string {
  if (!range) return false;
  const trimmed = range.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === 'none' || lower === 'n/a' || lower === 'update available' || trimmed === '*') {
    return false;
  }
  return rangeIsReadable(trimmed);
}

/**
 * Advisory data only. patchedVersions counts when it came from the advisory
 * (patched_versions / RustSec patched), not from fixAvailable.version.
 * A version outside the vulnerable range is already met.
 */
export function installedMeetsAdvisory(input: {
  installed: string | null;
  patchedVersions?: string | null;
  vulnerableRange?: string | null;
  patchedVersionsAreAdvisory?: boolean;
}): string | null {
  if (!input.installed) return null;
  const vuln = input.vulnerableRange?.trim() ?? '';
  if (rangeIsAdvisory(vuln) && !versionSatisfiesRange(input.installed, vuln)) {
    return `${input.installed} is outside the vulnerable range ${vuln}`;
  }
  if (input.patchedVersionsAreAdvisory === false) return null;
  const patched = input.patchedVersions?.trim() ?? '';
  if (rangeIsAdvisory(patched) && versionSatisfiesRange(input.installed, patched)) {
    return `${input.installed} already satisfies ${patched}`;
  }
  return null;
}

export function decideApply(input: {
  packageName: string;
  installed: string | null;
  patchedVersions: string | null;
  proposedVersion?: string | null;
  blockReason?: BlockReason | null;
  blockDetail?: string | null;
  fixPackage?: string | null;
  peers?: PeerDependent[];
  /** npm audit `range` or a GHSA vulnerable_version_range. Not fixAvailable.version. */
  vulnerableRange?: string | null;
  /** False when patchedVersions was copied from fixAvailable.version. */
  patchedVersionsAreAdvisory?: boolean;
}): ApplyDecision {
  const unread =
    unreadAdvisoryRange(input.vulnerableRange) ??
    (input.patchedVersionsAreAdvisory === false ? null : unreadAdvisoryRange(input.patchedVersions));
  if (unread) {
    return {
      action: 'open-note',
      noteKind: 'unreadable',
      proposed: null,
      detail: `${UNREADABLE_RANGE} ${unread}; check by hand`,
    };
  }
  let proposed =
    input.proposedVersion ??
    (input.patchedVersionsAreAdvisory === false ? null : parsePreciseTarget(input.patchedVersions));
  const met = installedMeetsAdvisory(input);
  if (met) {
    return {
      action: 'skip-satisfied',
      proposed: null,
      detail: `${input.packageName}@${input.installed} already meets the advisory (${met}). Marked shipped.`,
    };
  }
  const parentName =
    input.fixPackage != null && input.fixPackage !== '' && input.fixPackage !== input.packageName
      ? input.fixPackage
      : input.blockReason === 'transitive'
        ? input.fixPackage || 'a parent package'
        : null;
  if (parentName) {
    const own = input.patchedVersionsAreAdvisory === false ? null : parsePreciseTarget(input.patchedVersions);
    if (!own) {
      return {
        action: 'open-note',
        noteKind: 'parent-fix',
        proposed: null,
        detail: `no fix version for ${input.packageName} itself; fix comes through ${parentName}`,
      };
    }
    proposed = own;
  }
  if (input.installed && proposed && isDowngrade(input.installed, proposed)) {
    return {
      action: 'open-note',
      noteKind: 'downgrade',
      proposed: null,
      detail: `only fix offered is a downgrade (${input.installed} -> ${proposed}); wait for a fix on the current major`,
    };
  }
  if (input.installed && proposed && isMajorChange(input.installed, proposed)) {
    return {
      action: 'block',
      reason: 'major',
      proposed,
      detail: `${input.packageName} ${input.installed} → ${proposed} changes the major version.`,
    };
  }
  if (proposed && input.peers?.length) {
    const peer = peerConflict(input.packageName, proposed, input.peers);
    if (peer.conflict) {
      return { action: 'block', reason: 'peer', proposed, detail: peer.detail };
    }
  }
  return {
    action: 'apply',
    proposed,
    detail: proposed ? `precise ${proposed}` : 'no precise floor',
  };
}

/** npm ls --json peerDependencies, merged by package name. Missing peers are ignored. */
export function peersFromNpmLs(stdout: string): PeerDependent[] {
  const text = stdout.trim();
  if (!text) return [];
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return [];
    try {
      data = JSON.parse(text.slice(start, end + 1));
    } catch {
      return [];
    }
  }
  const out: PeerDependent[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    const rec = node as Record<string, unknown>;
    const peers = rec.peerDependencies;
    if (peers && typeof peers === 'object') {
      const mapped: Record<string, string> = {};
      for (const [k, v] of Object.entries(peers as Record<string, unknown>)) {
        if (typeof v === 'string') mapped[k] = v;
      }
      if (Object.keys(mapped).length) {
        out.push({
          name: String(rec.name ?? 'unknown'),
          version: String(rec.version ?? ''),
          peers: mapped,
        });
      }
    }
    const deps = rec.dependencies;
    if (deps && typeof deps === 'object') {
      for (const [name, child] of Object.entries(deps as Record<string, unknown>)) {
        if (child && typeof child === 'object' && (child as { name?: unknown }).name == null) {
          (child as { name?: string }).name = name;
        }
        walk(child);
      }
    }
  };
  walk(data);
  return out;
}

export function mergePeerDependents(a: PeerDependent[], b: PeerDependent[]): PeerDependent[] {
  const map = new Map<string, PeerDependent>();
  for (const dep of [...a, ...b]) {
    const key = `${dep.name}@${dep.version}`;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { name: dep.name, version: dep.version, peers: { ...dep.peers } });
    } else {
      prev.peers = { ...prev.peers, ...dep.peers };
    }
  }
  return [...map.values()];
}

export type NpmAuditRecord = {
  advisoryId: string;
  title: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info' | 'unknown';
  package: string;
  installedVersion: null;
  patchedVersions: string | null;
  url: string | null;
  source: 'npm';
  blockReason: 'transitive' | null;
  blockDetail: string | null;
  fixPackage: string | null;
  proposedVersion: string | null;
  /** npm audit vulnerable range, or an explicit patched_versions field. Not fixAvailable.version. */
  vulnerableRange: string | null;
  /** True only when patchedVersions came from the advisory, not fixAvailable.version. */
  patchedVersionsAreAdvisory: boolean;
};

function explicitAdvisoryPatched(obj: Record<string, unknown> | null | undefined): string | null {
  if (!obj) return null;
  for (const key of ['patched_versions', 'patchedVersions']) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (Array.isArray(value) && value.length) {
      const parts = value.map((part) => String(part).trim()).filter(Boolean);
      if (parts.length) return parts.join(' || ');
    }
  }
  return null;
}

function auditSeverity(raw: unknown): NpmAuditRecord['severity'] {
  const s = String(raw ?? 'unknown').toLowerCase();
  if (s === 'moderate') return 'medium';
  if (s === 'critical' || s === 'high' || s === 'medium' || s === 'low' || s === 'info') return s;
  if (s === 'warn' || s === 'warning') return 'medium';
  if (s === 'error') return 'high';
  return 'unknown';
}

function extractAuditJson(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('empty scanner output');
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
    }
    throw new Error('scanner produced non-JSON output');
  }
}

/**
 * npm audit --json (report version 2).
 * fixAvailable.name is the package npm would change. A parent floor (Vite) is not
 * copied onto transitives (fdir, picomatch, tinyglobby); those are retargeted and not offered that version.
 */
export function parseNpmAuditJson(stdout: string): NpmAuditRecord[] {
  const root = extractAuditJson(stdout);
  if (root.error && typeof root.error === 'object') {
    const err = root.error as { summary?: unknown; detail?: unknown };
    throw new Error(String(err.summary ?? err.detail ?? 'npm audit error'));
  }

  const vulns = (root.vulnerabilities ?? {}) as Record<string, Record<string, unknown>>;
  const byKey = new Map<string, NpmAuditRecord>();

  for (const [pkg, rec] of Object.entries(vulns)) {
    if (!rec || typeof rec !== 'object') continue;
    const via = Array.isArray(rec.via) ? rec.via : [];
    const fix = rec.fixAvailable;
    const fixValue =
      fix === true || fix === false || fix == null || typeof fix === 'object'
        ? (fix as true | false | null | { name?: unknown; version?: unknown })
        : null;
    const attributed = attributeFix(pkg, fixValue);
    const advisoryObjs = via.filter((v) => v && typeof v === 'object') as Record<string, unknown>[];
    const items = advisoryObjs.length
      ? advisoryObjs
      : [{ name: rec.name ?? pkg, title: `${pkg} vulnerability`, severity: rec.severity, url: null }];

    for (const a of items) {
      const url = a.url != null ? String(a.url) : null;
      const ghsa = url?.match(/GHSA-[\w-]+/i)?.[0];
      const advisoryId = ghsa ?? (a.source != null ? `NPM-${a.source}` : `NPM-${pkg}`);
      const packageName = String(a.name ?? a.dependency ?? rec.name ?? pkg);
      const viaRange = typeof a.range === 'string' ? a.range.trim() : '';
      const recRange = typeof rec.range === 'string' ? rec.range.trim() : '';
      const vulnerableRange = viaRange || recRange || null;
      const key = `${packageName}\0${advisoryId}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.vulnerableRange = mergeAdvisoryRanges(existing.vulnerableRange, vulnerableRange);
        continue;
      }
      const itemAttr = packageName === pkg ? attributed : attributeFix(packageName, fixValue);
      const explicitPatched = explicitAdvisoryPatched(a) ?? explicitAdvisoryPatched(rec);
      const patchedVersions = explicitPatched ?? itemAttr.patchedVersions;
      byKey.set(key, {
        advisoryId,
        title: String(a.title ?? rec.name ?? pkg),
        severity: auditSeverity(a.severity ?? rec.severity),
        package: packageName,
        installedVersion: null,
        patchedVersions,
        url,
        source: 'npm',
        blockReason: itemAttr.blockReason,
        blockDetail: itemAttr.blockDetail,
        fixPackage: itemAttr.fixPackage,
        proposedVersion: itemAttr.proposedVersion,
        vulnerableRange,
        patchedVersionsAreAdvisory: explicitPatched != null,
      });
    }
  }

  return [...byKey.values()];
}

/** Keep each distinct `||` part once, in the order it was first seen. */
function mergeAdvisoryRanges(current: string | null, extra: string | null): string | null {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const src of [current, extra]) {
    if (!src) continue;
    for (const part of src.split('||').map((s) => s.trim()).filter(Boolean)) {
      if (seen.has(part)) continue;
      seen.add(part);
      parts.push(part);
    }
  }
  return parts.length ? parts.join(' || ') : null;
}
