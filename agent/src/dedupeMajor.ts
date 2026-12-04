/**
 * A copy that moves to a higher major is blocked, unless that major was already
 * in the lockfile and every dependent already allows it. No package names are special.
 */

import { copiesFromCargoMetadata, copiesFromPackageLock, type InstalledCopy } from './depChain.ts';
import { isMajorChange } from './semverGuard.ts';
import { compareVersions, semverCore, versionSatisfiesRange } from './semverRange.ts';

export type DedupeCopy = {
  package: string;
  version: string;
  path: string;
  dependents: { requirement: string | null }[];
};

export function majorToken(version: string): string {
  const core = semverCore(version);
  if ((core[0] ?? 0) > 0) return `${core[0]}`;
  if ((core[1] ?? 0) > 0) return `0.${core[1]}`;
  return `0.0.${core[2] ?? 0}`;
}

export function dedupeLabel(packageName: string, version: string): string {
  return `major for this copy (dedupe into existing ${packageName} ${majorToken(version)}.x)`;
}

export const DEDUPE_CONFIRM = 'major for this copy; confirm by hand';

/** Manual Apply may keep a dedupe only when the confirm already listed it. Autopatch never does. */
export function dedupeDecision(
  move: DedupeMove,
  manual: boolean,
  confirmed: string[]
): { rollback: string | null; note: string } {
  if (move.kind === 'none') return { rollback: null, note: '' };
  if (move.kind === 'dedupe') {
    if (manual && confirmed.includes(move.label)) return { rollback: null, note: move.label };
    return { rollback: DEDUPE_CONFIRM, note: '' };
  }
  return {
    rollback: `blocked (major): ${move.package} ${move.from} → ${move.to} changes the major version.`,
    note: '',
  };
}

export type DedupeMove =
  | { kind: 'none' }
  | { kind: 'dedupe'; label: string; package: string; to: string }
  | { kind: 'block'; package: string; from: string; to: string };

export const DEPENDENCY_CONFIRM = 'major for a dependency; confirm by hand';

export type ClassifiedMove = {
  kind: 'dedupe' | 'dependency' | 'block';
  label: string;
  package: string;
  from: string;
  to: string;
  /** Lockfile path of the moved copy. */
  path: string;
  /** Package that declares the dependency. Not part of the label. */
  requirer: string | null;
};

export function dependencyLabel(target: string, pkg: string, from: string, to: string, targetVersion: string): string {
  return `major for a dependency of ${target} (${pkg} ${from} → ${to}, required by ${target} ${targetVersion})`;
}

/**
 * Compare one package's copies before and after a step.
 * A higher major that was already installed elsewhere, and that every dependent
 * already allows, is a dedupe. Anything else that raises the major is a block.
 */
export function classifyDedupe(before: DedupeCopy[], after: DedupeCopy[]): DedupeMove {
  const afterByPath = new Map(after.map((copy) => [copy.path, copy]));
  for (const prev of before) {
    const next = afterByPath.get(prev.path);
    if (!next) continue;
    if (compareVersions(next.version, prev.version) <= 0) continue;
    if (!isMajorChange(prev.version, next.version)) continue;
    const existed = before.some(
      (copy) =>
        copy.path !== prev.path &&
        copy.package === prev.package &&
        !isMajorChange(copy.version, next.version)
    );
    const allowed =
      prev.dependents.length === 0 ||
      prev.dependents.every(
        (dep) => Boolean(dep.requirement) && versionSatisfiesRange(next.version, dep.requirement ?? '')
      );
    if (existed && allowed) {
      return { kind: 'dedupe', label: dedupeLabel(prev.package, next.version), package: prev.package, to: next.version };
    }
    return {
      kind: 'block',
      package: prev.package,
      from: prev.version,
      to: next.version,
    };
  }
  return { kind: 'none' };
}

/** Labels to show before Apply, from copies that already have a higher major elsewhere. */
function toDedupeCopies(name: string, copies: InstalledCopy[]): DedupeCopy[] {
  return copies.map((copy) => ({
    package: name,
    version: copy.version,
    path: copy.path,
    dependents: copy.parents.map((parent) => ({ requirement: parent.requirement })),
  }));
}

export function dedupeCopiesFromNpmLock(raw: string): DedupeCopy[] {
  const out: DedupeCopy[] = [];
  for (const [name, copies] of copiesFromPackageLock(raw)) out.push(...toDedupeCopies(name, copies));
  return out;
}

export function dedupeCopiesFromCargoMetadata(raw: string): DedupeCopy[] {
  const out: DedupeCopy[] = [];
  for (const [name, copies] of copiesFromCargoMetadata(raw)) out.push(...toDedupeCopies(name, copies));
  return out;
}

export function potentialDedupeLabels(copies: DedupeCopy[]): string[] {
  const labels: string[] = [];
  for (const copy of copies) {
    const higher = copies
      .filter(
        (other) =>
          other.path !== copy.path &&
          other.package === copy.package &&
          compareVersions(other.version, copy.version) > 0 &&
          isMajorChange(copy.version, other.version)
      )
      .sort((a, b) => compareVersions(a.version, b.version));
    for (const candidate of higher) {
      const allowed =
        copy.dependents.length === 0 ||
        copy.dependents.every(
          (dep) => Boolean(dep.requirement) && versionSatisfiesRange(candidate.version, dep.requirement ?? '')
        );
      if (!allowed) continue;
      const label = dedupeLabel(copy.package, candidate.version);
      if (!labels.includes(label)) labels.push(label);
      break;
    }
  }
  return labels;
}

type LockPkg = {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

/**
 * npm's node_modules walk. From the requiring package's lockfile path, look for
 * `node_modules/<name>` in that package, then in each parent, then at the root.
 * The first path that exists in the lockfile is the copy that package gets.
 */
export function resolveNpmLockPath(paths: Set<string>, fromKey: string, name: string): string | null {
  const suffix = `node_modules/${name}`;
  let current = fromKey;
  const seen = new Set<string>();
  while (!seen.has(current)) {
    seen.add(current);
    const candidate = current ? `${current}/${suffix}` : suffix;
    if (paths.has(candidate)) return candidate;
    if (current === '') break;
    const marker = '/node_modules/';
    const at = current.lastIndexOf(marker);
    if (at >= 0) current = current.slice(0, at);
    else if (current.startsWith('node_modules/')) current = '';
    else {
      const slash = current.lastIndexOf('/');
      current = slash < 0 ? '' : current.slice(0, slash);
    }
  }
  return null;
}

function lockPackages(raw: string): Record<string, LockPkg> | null {
  try {
    const parsed = JSON.parse(raw) as { packages?: Record<string, LockPkg> };
    if (!parsed.packages || typeof parsed.packages !== 'object') return null;
    return parsed.packages;
  } catch {
    return null;
  }
}

function entryName(key: string, meta: LockPkg | undefined): string {
  if (meta?.name) return meta.name;
  const marker = 'node_modules/';
  const at = key.lastIndexOf(marker);
  if (at >= 0) return key.slice(at + marker.length);
  return key === '' ? '' : key;
}

function declaredDeps(meta: LockPkg | undefined): Record<string, string> {
  if (!meta) return {};
  return {
    ...(meta.dependencies ?? {}),
    ...(meta.optionalDependencies ?? {}),
    ...(meta.peerDependencies ?? {}),
  };
}

type RawMove = { path: string; package: string; from: string; to: string };

function majorMoves(before: Record<string, LockPkg>, after: Record<string, LockPkg>): RawMove[] {
  const out: RawMove[] = [];
  const pairedAfter = new Set<string>();
  for (const [key, meta] of Object.entries(before)) {
    if (!meta?.version || key === '') continue;
    const name = entryName(key, meta);
    const next = after[key];
    if (!next?.version || entryName(key, next) !== name) continue;
    pairedAfter.add(key);
    if (compareVersions(next.version, meta.version) > 0 && isMajorChange(meta.version, next.version)) {
      out.push({ path: key, package: name, from: meta.version, to: next.version });
    }
  }
  const beforeLeft = new Map<string, { path: string; version: string }[]>();
  const afterLeft = new Map<string, { path: string; version: string }[]>();
  for (const [key, meta] of Object.entries(before)) {
    if (!meta?.version || key === '' || after[key]?.version) continue;
    const name = entryName(key, meta);
    const list = beforeLeft.get(name) ?? [];
    list.push({ path: key, version: meta.version });
    beforeLeft.set(name, list);
  }
  for (const [key, meta] of Object.entries(after)) {
    if (!meta?.version || key === '' || pairedAfter.has(key)) continue;
    const name = entryName(key, meta);
    const list = afterLeft.get(name) ?? [];
    list.push({ path: key, version: meta.version });
    afterLeft.set(name, list);
  }
  for (const [name, prevs] of beforeLeft) {
    const nexts = afterLeft.get(name) ?? [];
    if (prevs.length !== 1 || nexts.length !== 1) continue;
    const prev = prevs[0]!;
    const next = nexts[0]!;
    if (compareVersions(next.version, prev.version) > 0 && isMajorChange(prev.version, next.version)) {
      out.push({ path: next.path, package: name, from: prev.version, to: next.version });
    }
  }
  return out;
}

function requirers(
  packages: Record<string, LockPkg>,
  copyPath: string,
  packageName: string
): { path: string; name: string; range: string }[] {
  const keys = new Set(Object.keys(packages));
  const out: { path: string; name: string; range: string }[] = [];
  for (const [key, meta] of Object.entries(packages)) {
    const range = declaredDeps(meta)[packageName];
    if (!range) continue;
    if (resolveNpmLockPath(keys, key, packageName) !== copyPath) continue;
    out.push({ path: key, name: entryName(key, meta) || '(root)', range });
  }
  return out;
}

function subtreeOf(packages: Record<string, LockPkg>, target: string): Set<string> {
  const keys = new Set(Object.keys(packages));
  const start = Object.entries(packages)
    .filter(([key, meta]) => key !== '' && entryName(key, meta) === target)
    .map(([key]) => key);
  const seen = new Set<string>();
  const queue = [...start];
  while (queue.length) {
    const key = queue.shift();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    for (const dep of Object.keys(declaredDeps(packages[key]))) {
      const resolved = resolveNpmLockPath(keys, key, dep);
      if (resolved && !seen.has(resolved)) queue.push(resolved);
    }
  }
  return seen;
}

function isDedupeMove(move: RawMove, before: Record<string, LockPkg>): boolean {
  const others = Object.entries(before).filter(
    ([key, meta]) => key !== move.path && meta?.version && entryName(key, meta) === move.package
  );
  const existed = others.some(([, meta]) => meta.version && !isMajorChange(meta.version, move.to));
  const reqs = requirers(before, move.path, move.package);
  const allowed = reqs.length === 0 || reqs.every((req) => versionSatisfiesRange(move.to, req.range));
  return existed && allowed;
}

/**
 * Every copy that moved to a higher major (0.x minor counts).
 * `dependency` is a same-major update of `target` pulling the copy along inside its own subtree.
 */
export function classifyMoves(input: {
  beforeLock: string;
  afterLock: string;
  target: string;
  targetVersion: string;
  packageJsonChanged: boolean;
  directDependencies: string[];
}): ClassifiedMove[] {
  const beforeRaw = lockPackages(input.beforeLock);
  const afterRaw = lockPackages(input.afterLock);
  if (!beforeRaw || !afterRaw) return [];
  const before: Record<string, LockPkg> = beforeRaw;
  const after: Record<string, LockPkg> = afterRaw;
  const moves = majorMoves(before, after);
  if (!moves.length) return [];
  const targetStayed = !moves.some((move) => move.package === input.target);
  const subtree = subtreeOf(after, input.target);
  const direct = new Set(input.directDependencies);
  const moveByPath = new Map(moves.map((move) => [move.path, move]));
  const deduped = new Set(moves.filter((move) => isDedupeMove(move, before)).map((move) => move.path));
  let ok = new Set(
    moves
      .filter((move) => move.package !== input.target && !deduped.has(move.path) && targetStayed && !input.packageJsonChanged)
      .map((move) => move.path)
  );
  let changed = true;
  while (changed) {
    changed = false;
    for (const pathKey of [...ok]) {
      const move = moveByPath.get(pathKey);
      if (!move || !dependencyOk(move)) {
        ok.delete(pathKey);
        changed = true;
      }
    }
  }
  function dependencyOk(move: RawMove): boolean {
    if (!targetStayed || input.packageJsonChanged) return false;
    if (move.package !== input.target && direct.has(move.package)) return false;
    if (!subtree.has(move.path)) return false;
    const reqs = requirers(after, move.path, move.package);
    if (!reqs.length) return false;
    for (const req of reqs) {
      if (!subtree.has(req.path)) return false;
      if (!versionSatisfiesRange(move.to, req.range)) return false;
      const reqMove = moveByPath.get(req.path);
      if (reqMove && !ok.has(req.path) && !deduped.has(req.path)) return false;
    }
    return true;
  }
  return moves.map((move) => {
    const reqs = requirers(after, move.path, move.package);
    const requirer = reqs[0]?.name ?? null;
    if (deduped.has(move.path)) {
      return {
        kind: 'dedupe' as const,
        label: dedupeLabel(move.package, move.to),
        package: move.package,
        from: move.from,
        to: move.to,
        path: move.path,
        requirer,
      };
    }
    if (ok.has(move.path)) {
      return {
        kind: 'dependency' as const,
        label: dependencyLabel(input.target, move.package, move.from, move.to, input.targetVersion),
        package: move.package,
        from: move.from,
        to: move.to,
        path: move.path,
        requirer,
      };
    }
    return {
      kind: 'block' as const,
      label: '',
      package: move.package,
      from: move.from,
      to: move.to,
      path: move.path,
      requirer,
    };
  });
}

/** One block rolls the step back. Dedupe and dependency moves need the manual confirm. */
export function decideMoves(
  moves: ClassifiedMove[],
  manual: boolean,
  confirmed: string[]
): { rollback: string | null; notes: string[] } {
  const block = moves.find((move) => move.kind === 'block');
  if (block) {
    return {
      rollback: `blocked (major): ${block.package} ${block.from} → ${block.to} changes the major version.`,
      notes: [],
    };
  }
  const notes: string[] = [];
  for (const move of moves) {
    if (move.kind !== 'dedupe' && move.kind !== 'dependency') continue;
    if (!(manual && confirmed.includes(move.label))) {
      const rollback = move.kind === 'dedupe' ? DEDUPE_CONFIRM : `${DEPENDENCY_CONFIRM} ${move.label}`;
      return { rollback, notes: [] };
    }
    notes.push(move.label);
  }
  return { rollback: null, notes };
}
