/**
 * Dependency chain from a program root.
 * npm: `npm ls --all --json` plus the lockfile's declared ranges.
 * cargo: `cargo metadata --locked` (the graph `cargo tree` prints).
 * Nothing here names an app or a package.
 */

import fs from 'node:fs';
import path from 'node:path';

export type ChainParent = {
  name: string;
  installed: string | null;
  requirement: string | null;
  /** Distance from the vulnerable package. 1 is the nearest parent. */
  distance: number;
};

export type InstalledCopy = {
  version: string;
  /** Lockfile path or cargo package id. */
  path: string;
  direct: boolean;
  parents: ChainParent[];
};

export type PackageChain = {
  direct: boolean;
  parents: ChainParent[];
  /** Every installed version of this package. Empty on older graphs. */
  copies?: InstalledCopy[];
};

export type ChainGraph = {
  ok: boolean;
  packages: Map<string, PackageChain>;
};

function emptyChain(): PackageChain {
  return { direct: false, parents: [] };
}

function ensure(map: Map<string, PackageChain>, name: string): PackageChain {
  let row = map.get(name);
  if (!row) {
    row = emptyChain();
    map.set(name, row);
  }
  return row;
}

type StackFrame = { name: string; version: string | null };

/** Recorded `npm ls --all --json`. The root's children are direct. */
export function chainFromNpmLs(stdout: string): ChainGraph {
  const text = stdout.trim();
  const packages = new Map<string, PackageChain>();
  if (!text) return { ok: false, packages };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return { ok: false, packages };
    try {
      data = JSON.parse(text.slice(start, end + 1));
    } catch {
      return { ok: false, packages };
    }
  }
  const walk = (node: unknown, stack: StackFrame[], root: boolean) => {
    if (!node || typeof node !== 'object') return;
    const deps = (node as { dependencies?: unknown }).dependencies;
    if (!deps || typeof deps !== 'object') return;
    for (const [name, child] of Object.entries(deps as Record<string, unknown>)) {
      const version =
        child && typeof child === 'object' && (child as { version?: unknown }).version != null
          ? String((child as { version?: unknown }).version)
          : null;
      const row = ensure(packages, name);
      if (root) row.direct = true;
      else if (stack.length) {
        const parent = stack[stack.length - 1]!;
        if (!row.parents.some((p) => p.name === parent.name && p.distance === 1)) {
          row.parents.push({
            name: parent.name,
            installed: parent.version,
            requirement: null,
            distance: 1,
          });
        }
        for (let i = stack.length - 2; i >= 0; i--) {
          const older = stack[i]!;
          const distance = stack.length - i;
          if (!row.parents.some((p) => p.name === older.name && p.distance === distance)) {
            row.parents.push({
              name: older.name,
              installed: older.version,
              requirement: null,
              distance,
            });
          }
        }
      }
      walk(child, [...stack, { name, version }], false);
    }
  };
  walk(data, [], true);
  for (const row of packages.values()) {
    row.parents.sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name));
  }
  return { ok: true, packages };
}

type LockFile = {
  name?: string;
  packages?: Record<string, { name?: string; version?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>;
};

/** Parent name → child name → required range, from a package-lock.json. */
export function rangesFromPackageLock(raw: string): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  let lock: LockFile;
  try {
    lock = JSON.parse(raw) as LockFile;
  } catch {
    return out;
  }
  const rootName = lock.name || '(root)';
  for (const [key, meta] of Object.entries(lock.packages ?? {})) {
    if (!meta) continue;
    const parent = key === '' ? rootName : meta.name || key.split('node_modules/').pop() || key;
    const bag = { ...(meta.dependencies ?? {}), ...(meta.devDependencies ?? {}) };
    if (!Object.keys(bag).length) continue;
    let childMap = out.get(parent);
    if (!childMap) {
      childMap = new Map();
      out.set(parent, childMap);
    }
    for (const [child, req] of Object.entries(bag)) {
      if (typeof req === 'string') childMap.set(child, req);
    }
  }
  return out;
}

export function directNamesFromPackageJson(raw: string): Set<string> {
  const names = new Set<string>();
  try {
    const pkg = JSON.parse(raw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    for (const bag of [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies]) {
      if (!bag) continue;
      for (const name of Object.keys(bag)) names.add(name);
    }
  } catch {
    /* ignore */
  }
  return names;
}

export function applyLockRanges(graph: ChainGraph, ranges: Map<string, Map<string, string>>): void {
  for (const [name, row] of graph.packages) {
    for (const parent of row.parents) {
      const req = ranges.get(parent.name)?.get(name);
      if (req) parent.requirement = req;
    }
  }
}

/**
 * `cargo metadata --locked --format-version 1`.
 * Edges are normal and build, matching `cargo tree --edges normal,build`.
 */
export function chainFromCargoMetadata(stdout: string): ChainGraph {
  const packages = new Map<string, PackageChain>();
  const text = stdout.trim();
  if (!text) return { ok: false, packages };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, packages };
  }
  const root = data as {
    packages?: {
      id?: string;
      name?: string;
      version?: string;
      dependencies?: { name?: string; req?: string; kind?: string | null }[];
    }[];
    resolve?: {
      root?: string;
      nodes?: { id?: string; deps?: { pkg?: string; dep_kinds?: { kind?: string | null }[] }[] }[];
    };
  };
  const byId = new Map<string, { name: string; version: string; deps: { name: string; req: string; kind: string }[] }>();
  for (const pkg of root.packages ?? []) {
    if (!pkg?.id || !pkg.name) continue;
    byId.set(pkg.id, {
      name: pkg.name,
      version: String(pkg.version ?? ''),
      deps: (pkg.dependencies ?? [])
        .filter((d) => d?.name)
        .map((d) => ({
          name: String(d.name),
          req: String(d.req ?? ''),
          kind: d.kind == null ? 'normal' : String(d.kind),
        })),
    });
  }
  const rootId = root.resolve?.root ?? '';
  const rootPkg = byId.get(rootId);
  const parentsOf = new Map<string, { name: string; version: string; req: string }[]>();
  for (const node of root.resolve?.nodes ?? []) {
    if (!node?.id) continue;
    const parent = byId.get(node.id);
    if (!parent) continue;
    for (const dep of node.deps ?? []) {
      if (!dep?.pkg) continue;
      const kinds = (dep.dep_kinds ?? []).map((k) => (k.kind == null ? 'normal' : String(k.kind)));
      const keep = kinds.length === 0 || kinds.some((k) => k === 'normal' || k === 'build');
      if (!keep) continue;
      const child = byId.get(dep.pkg);
      if (!child) continue;
      const req = parent.deps.find((d) => d.name === child.name && (d.kind === 'normal' || d.kind === 'build'))?.req
        ?? parent.deps.find((d) => d.name === child.name)?.req
        ?? '';
      const list = parentsOf.get(child.name) ?? [];
      if (!list.some((p) => p.name === parent.name)) {
        list.push({ name: parent.name, version: parent.version, req });
      }
      parentsOf.set(child.name, list);
    }
  }
  const rootName = rootPkg?.name ?? '';
  for (const [name, immediate] of parentsOf) {
    const row = ensure(packages, name);
    const nearest = immediate.filter((p) => p.name !== rootName);
    if (immediate.some((p) => p.name === rootName)) row.direct = true;
    for (const p of nearest) {
      row.parents.push({
        name: p.name,
        installed: p.version || null,
        requirement: p.req || null,
        distance: 1,
      });
    }
  }
  for (const row of packages.values()) {
    row.parents.sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name));
  }
  const byName = copiesFromCargoMetadata(stdout);
  for (const [name, copies] of byName) {
    const row = ensure(packages, name);
    row.copies = copies;
    if (copies.some((copy) => copy.direct)) row.direct = true;
  }
  return { ok: packages.size > 0 || Boolean(rootPkg), packages };
}

/**
 * Inverted `cargo tree -i <crate>` text. The first indented crate is the nearest parent.
 * Requirements are not in the text; the caller fills them from metadata or the lock.
 */
export function parentsFromCargoTree(stdout: string, crateName: string): ChainParent[] {
  const lines = stdout.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim());
  const parents: ChainParent[] = [];
  for (const line of lines) {
    const match = line.match(/([A-Za-z0-9_-]+) v([0-9][^\s]*)/);
    if (!match?.[1]) continue;
    if (match[1] === crateName) continue;
    const indent = line.search(/[A-Za-z0-9_]/);
    const distance = Math.max(1, Math.round((indent < 0 ? 0 : indent) / 4));
    if (!parents.some((p) => p.name === match[1])) {
      parents.push({
        name: match[1],
        installed: match[2] ?? null,
        requirement: null,
        distance,
      });
    }
  }
  parents.sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name));
  return parents;
}

export function readPackageJsonDirect(npmRoot: string): Set<string> {
  const file = path.join(npmRoot, 'package.json');
  if (!fs.existsSync(file)) return new Set();
  return directNamesFromPackageJson(fs.readFileSync(file, 'utf8'));
}

export function readLockRanges(npmRoot: string): Map<string, Map<string, string>> {
  const file = path.join(npmRoot, 'package-lock.json');
  if (!fs.existsSync(file)) return new Map();
  return rangesFromPackageLock(fs.readFileSync(file, 'utf8'));
}

export function nodeModulesVersion(npmRoot: string, packageName: string): string | null {
  const parts = packageName.startsWith('@') ? packageName.split('/') : [packageName];
  const pj = path.join(npmRoot, 'node_modules', ...parts, 'package.json');
  if (!fs.existsSync(pj)) return null;
  try {
    const j = JSON.parse(fs.readFileSync(pj, 'utf8')) as { version?: string };
    return j.version ? String(j.version) : null;
  } catch {
    return null;
  }
}

/** "{n} copies installed: {version} at {path}, {version} at {path}". Null when there is only one. */
export function copiesInstalledNote(copies: { version: string; path: string }[]): string | null {
  if (copies.length < 2) return null;
  const ordered = [...copies].sort((a, b) => a.path.localeCompare(b.path) || a.version.localeCompare(b.version));
  const parts = ordered.map((copy) => `${copy.version} at ${copy.path}`);
  return `${ordered.length} copies installed: ${parts.join(', ')}`;
}

export function versionNote(lockVersion: string | null, nodeVersion: string | null): string | null {
  if (!lockVersion || !nodeVersion || lockVersion === nodeVersion) return null;
  return `node_modules has ${nodeVersion}; lockfile has ${lockVersion}`;
}

/** Packages this package depends on (the opposite of parents). Used to order steps. */
export function dependencyEdges(graph: ChainGraph): { from: string; to: string }[] {
  const edges: { from: string; to: string }[] = [];
  for (const [name, row] of graph.packages) {
    for (const parent of row.parents) {
      if (parent.distance !== 1) continue;
      edges.push({ from: parent.name, to: name });
    }
  }
  return edges;
}

export function peerEdges(peers: { name: string; peers: Record<string, string> }[]): { from: string; to: string }[] {
  const edges: { from: string; to: string }[] = [];
  for (const dep of peers) {
    for (const name of Object.keys(dep.peers)) {
      edges.push({ from: dep.name, to: name });
    }
  }
  return edges;
}

type LockPackage = {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

function namedPackage(key: string, meta: LockPackage | undefined, rootName: string | undefined): string {
  if (meta?.name) return meta.name;
  if (key === '') return rootName || '(root)';
  const marker = 'node_modules/';
  const at = key.lastIndexOf(marker);
  if (at >= 0) return key.slice(at + marker.length);
  return key;
}

function lockDepRanges(meta: LockPackage | undefined): Record<string, string> {
  if (!meta) return {};
  return {
    ...(meta.dependencies ?? {}),
    ...(meta.devDependencies ?? {}),
    ...(meta.optionalDependencies ?? {}),
    ...(meta.peerDependencies ?? {}),
  };
}

/** Package that contains `key`, or '' for a root hoisted package. */
function parentPackageKey(key: string): string {
  const marker = '/node_modules/';
  const at = key.lastIndexOf(marker);
  if (at >= 0) return key.slice(0, at);
  if (key.startsWith('node_modules/')) return '';
  const slash = key.lastIndexOf('/');
  return slash < 0 ? '' : key.slice(0, slash);
}

function resolveLockPath(have: Set<string>, fromKey: string, name: string): string | null {
  const suffix = `node_modules/${name}`;
  let current = fromKey;
  const seen = new Set<string>();
  while (!seen.has(current)) {
    seen.add(current);
    const candidate = current ? `${current}/${suffix}` : suffix;
    if (have.has(candidate)) return candidate;
    if (current === '') break;
    current = parentPackageKey(current);
  }
  return null;
}

function lockKeyIsPackage(key: string, name: string): boolean {
  const suffix = `node_modules/${name}`;
  return key === suffix || key.endsWith(`/${suffix}`);
}

/** Every package-lock `packages` entry for each name. */
export function copiesFromPackageLock(raw: string): Map<string, InstalledCopy[]> {
  const out = new Map<string, InstalledCopy[]>();
  let lock: { name?: string; packages?: Record<string, LockPackage> };
  try {
    lock = JSON.parse(raw) as { name?: string; packages?: Record<string, LockPackage> };
  } catch {
    return out;
  }
  const packages = lock.packages ?? {};
  const keys = new Set(Object.keys(packages));
  const byName = new Map<string, { path: string; version: string }[]>();
  for (const [key, meta] of Object.entries(packages)) {
    if (!meta?.version) continue;
    const marker = 'node_modules/';
    const at = key.lastIndexOf(marker);
    if (at < 0) continue;
    const name = key.slice(at + marker.length);
    if (!name || !lockKeyIsPackage(key, name)) continue;
    const list = byName.get(name) ?? [];
    list.push({ path: key, version: String(meta.version) });
    byName.set(name, list);
  }
  const rootRanges = lockDepRanges(packages['']);
  for (const [name, found] of byName) {
    const copies: InstalledCopy[] = found.map((copy) => {
      const parents: ChainParent[] = [];
      for (const [key, meta] of Object.entries(packages)) {
        const ranges = lockDepRanges(meta);
        const req = ranges[name];
        if (!req) continue;
        if (resolveLockPath(keys, key, name) !== copy.path) continue;
        const parentName = namedPackage(key, meta, lock.name);
        if (parents.some((p) => p.name === parentName && p.requirement === req)) continue;
        parents.push({
          name: parentName,
          installed: meta?.version ? String(meta.version) : null,
          requirement: req,
          distance: 1,
        });
      }
      parents.sort((a, b) => a.name.localeCompare(b.name));
      const direct = Boolean(rootRanges[name] && resolveLockPath(keys, '', name) === copy.path);
      return { version: copy.version, path: copy.path, direct, parents };
    });
    copies.sort((a, b) => a.path.localeCompare(b.path));
    out.set(name, copies);
  }
  return out;
}

type CargoMeta = {
  packages?: {
    id?: string;
    name?: string;
    version?: string;
    dependencies?: { name?: string; req?: string; kind?: string | null }[];
  }[];
  resolve?: {
    root?: string;
    nodes?: { id?: string; deps?: { pkg?: string; dep_kinds?: { kind?: string | null }[] }[] }[];
  };
};

/** Every resolved version of each crate in `cargo metadata --locked`. */
export function copiesFromCargoMetadata(stdout: string): Map<string, InstalledCopy[]> {
  const out = new Map<string, InstalledCopy[]>();
  const text = stdout.trim();
  if (!text) return out;
  let data: CargoMeta;
  try {
    data = JSON.parse(text) as CargoMeta;
  } catch {
    return out;
  }
  const byId = new Map<string, { name: string; version: string; deps: { name: string; req: string; kind: string }[] }>();
  for (const pkg of data.packages ?? []) {
    if (!pkg?.id || !pkg.name) continue;
    byId.set(pkg.id, {
      name: pkg.name,
      version: String(pkg.version ?? ''),
      deps: (pkg.dependencies ?? [])
        .filter((d) => d?.name)
        .map((d) => ({
          name: String(d.name),
          req: String(d.req ?? ''),
          kind: d.kind == null ? 'normal' : String(d.kind),
        })),
    });
  }
  const rootId = data.resolve?.root ?? '';
  const resolvedIds = new Set(
    (data.resolve?.nodes ?? []).map((node) => node?.id).filter((id): id is string => Boolean(id))
  );
  const parentsOf = new Map<string, ChainParent[]>();
  for (const node of data.resolve?.nodes ?? []) {
    if (!node?.id) continue;
    const parent = byId.get(node.id);
    if (!parent) continue;
    for (const dep of node.deps ?? []) {
      if (!dep?.pkg) continue;
      const kinds = (dep.dep_kinds ?? []).map((k) => (k.kind == null ? 'normal' : String(k.kind)));
      const keep = kinds.length === 0 || kinds.some((k) => k === 'normal' || k === 'build');
      if (!keep) continue;
      const child = byId.get(dep.pkg);
      if (!child) continue;
      const req =
        parent.deps.find((d) => d.name === child.name && (d.kind === 'normal' || d.kind === 'build'))?.req ??
        parent.deps.find((d) => d.name === child.name)?.req ??
        '';
      const list = parentsOf.get(dep.pkg) ?? [];
      if (!list.some((p) => p.name === parent.name && p.requirement === req)) {
        list.push({
          name: parent.name,
          installed: parent.version || null,
          requirement: req || null,
          distance: node.id === rootId ? 0 : 1,
        });
      }
      parentsOf.set(dep.pkg, list);
    }
  }
  for (const [id, pkg] of byId) {
    if (!pkg.version || !resolvedIds.has(id)) continue;
    const rawParents = parentsOf.get(id) ?? [];
    const direct = rawParents.some((p) => p.distance === 0);
    const parents = rawParents
      .filter((p) => p.distance !== 0)
      .map((p) => ({ ...p, distance: 1 }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const copy: InstalledCopy = { version: pkg.version, path: id, direct, parents };
    const list = out.get(pkg.name) ?? [];
    list.push(copy);
    out.set(pkg.name, list);
  }
  for (const list of out.values()) list.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}
