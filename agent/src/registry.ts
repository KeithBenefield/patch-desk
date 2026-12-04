/**
 * Newest published versions, cached for one scan.
 * npm uses `npm view`. Cargo uses the crates.io sparse index.
 * Callers inject the command runner and fetch so tests never touch the network.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VersionList } from './verdict.ts';

export type CommandRunner = (
  command: string,
  args: string[],
  cwd?: string
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export type TextFetch = (url: string) => Promise<{ ok: boolean; status: number; text: string }>;

export function parseNpmViewVersions(stdout: string): string[] | null {
  const text = stdout.trim();
  if (!text) return null;
  try {
    const data = JSON.parse(text) as unknown;
    if (typeof data === 'string') return [data];
    if (Array.isArray(data) && data.every((v) => typeof v === 'string')) return data as string[];
    return null;
  } catch {
    return null;
  }
}

export function parseNpmViewDeps(stdout: string): Record<string, string> | null {
  const text = stdout.trim();
  if (!text) return {};
  try {
    const data = JSON.parse(text) as unknown;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (typeof value === 'string') out[key] = value;
    }
    return out;
  } catch {
    return null;
  }
}

/** crates.io sparse-index path for a crate name. */
export function cratesIndexPrefix(name: string): string {
  const n = name.toLowerCase();
  if (n.length === 1) return path.posix.join('1', n);
  if (n.length === 2) return path.posix.join('2', n);
  if (n.length === 3) return path.posix.join('3', n.slice(0, 1), n);
  return path.posix.join(n.slice(0, 2), n.slice(2, 4), n);
}

export type IndexCrate = {
  vers: string;
  yanked: boolean;
  deps: { name: string; req: string; kind?: string }[];
};

export function parseCratesIndex(text: string): IndexCrate[] {
  const rows: IndexCrate[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('{') === false) continue;
    try {
      const rec = JSON.parse(trimmed) as {
        vers?: unknown;
        yanked?: unknown;
        deps?: { name?: unknown; req?: unknown; kind?: unknown }[];
      };
      if (typeof rec.vers !== 'string') continue;
      const deps = Array.isArray(rec.deps)
        ? rec.deps
            .filter((d) => typeof d?.name === 'string' && typeof d?.req === 'string')
            .map((d) => ({
              name: String(d.name),
              req: String(d.req),
              kind: d.kind != null ? String(d.kind) : undefined,
            }))
        : [];
      rows.push({ vers: rec.vers, yanked: rec.yanked === true, deps });
    } catch {
      /* skip a bad line */
    }
  }
  return rows;
}

export function versionsFromIndex(rows: IndexCrate[]): string[] {
  return rows.filter((r) => !r.yanked).map((r) => r.vers);
}

export function reqFromIndex(rows: IndexCrate[], version: string, child: string): string | null {
  const row = rows.find((r) => r.vers === version);
  if (!row) return null;
  const dep = row.deps.find((d) => d.name === child && d.kind !== 'dev');
  return dep?.req ?? null;
}

export function localCratesIndexRoot(home = os.homedir()): string | null {
  const base = path.join(home, '.cargo', 'registry', 'index');
  if (!fs.existsSync(base)) return null;
  let names: string[] = [];
  try {
    names = fs.readdirSync(base);
  } catch {
    return null;
  }
  const hit = names.find((n) => n.startsWith('index.crates.io-'));
  return hit ? path.join(base, hit) : null;
}

async function readCargoIndex(
  name: string,
  fetchText: TextFetch,
  indexRoot: string | null
): Promise<string | null> {
  const prefix = cratesIndexPrefix(name);
  if (indexRoot) {
    const file = path.join(indexRoot, ...prefix.split('/'));
    try {
      if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
    } catch {
      /* fall through to the network index */
    }
  }
  const url = `https://index.crates.io/${prefix}`;
  try {
    const res = await fetchText(url);
    if (!res.ok) return null;
    return res.text;
  } catch {
    return null;
  }
}

export const defaultFetch: TextFetch = async (url) => {
  const res = await fetch(url, { headers: { 'user-agent': 'security-desk (registry read)' } });
  return { ok: res.ok, status: res.status, text: await res.text() };
};

/** One cache for a scan. Keys are ecosystem + package, never an app id. */
export class ScanRegistry {
  private versions = new Map<string, VersionList>();
  private index = new Map<string, IndexCrate[] | null>();
  private reqs = new Map<string, string | null>();
  private run: CommandRunner;
  private fetchText: TextFetch;
  private indexRoot: string | null;

  constructor(run: CommandRunner, fetchText: TextFetch = defaultFetch, indexRoot: string | null = localCratesIndexRoot()) {
    this.run = run;
    this.fetchText = fetchText;
    this.indexRoot = indexRoot;
  }

  async versionsOf(ecosystem: 'npm' | 'cargo', name: string): Promise<VersionList> {
    const key = `${ecosystem}\0${name}`;
    const cached = this.versions.get(key);
    if (cached) return cached;
    const loaded = ecosystem === 'npm' ? await this.npmVersions(name) : await this.cargoVersions(name);
    this.versions.set(key, loaded);
    return loaded;
  }

  /**
   * Dependency requirement parent@version places on child.
   * Returns null when the parent does not depend on the child.
   * Returns 'fail' when the lookup itself failed.
   */
  async requirement(
    ecosystem: 'npm' | 'cargo',
    parent: string,
    version: string,
    child: string
  ): Promise<string | null | 'fail'> {
    const key = `${ecosystem}\0${parent}\0${version}\0${child}`;
    if (this.reqs.has(key)) return this.reqs.get(key) ?? null;
    const value =
      ecosystem === 'npm'
        ? await this.npmRequirement(parent, version, child)
        : await this.cargoRequirement(parent, version, child);
    if (value !== 'fail') this.reqs.set(key, value);
    return value;
  }

  private async npmVersions(name: string): Promise<VersionList> {
    const result = await this.run('npm', ['view', name, 'versions', '--json']);
    if (result.code !== 0) return { ok: false };
    const versions = parseNpmViewVersions(result.stdout);
    if (!versions) return { ok: false };
    return { ok: true, versions };
  }

  private async cargoVersions(name: string): Promise<VersionList> {
    const rows = await this.cargoRows(name);
    if (!rows) return { ok: false };
    return { ok: true, versions: versionsFromIndex(rows) };
  }

  private async cargoRows(name: string): Promise<IndexCrate[] | null> {
    if (this.index.has(name)) return this.index.get(name) ?? null;
    const text = await readCargoIndex(name, this.fetchText, this.indexRoot);
    const rows = text != null ? parseCratesIndex(text) : null;
    this.index.set(name, rows);
    return rows;
  }

  private async cargoRequirement(
    parent: string,
    version: string,
    child: string
  ): Promise<string | null | 'fail'> {
    const rows = await this.cargoRows(parent);
    if (!rows) return 'fail';
    return reqFromIndex(rows, version, child);
  }

  private async npmRequirement(
    parent: string,
    version: string,
    child: string
  ): Promise<string | null | 'fail'> {
    const spec = `${parent}@${version}`;
    const result = await this.run('npm', [
      'view',
      spec,
      'dependencies',
      'optionalDependencies',
      'devDependencies',
      '--json',
    ]);
    if (result.code !== 0) return 'fail';
    const text = result.stdout.trim();
    if (!text) return null;
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return 'fail';
    }
    const bags: Record<string, string>[] = [];
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const rec = data as Record<string, unknown>;
      for (const key of ['dependencies', 'optionalDependencies', 'devDependencies']) {
        const bag = rec[key];
        if (bag && typeof bag === 'object') {
          const parsed = parseNpmViewDeps(JSON.stringify(bag));
          if (parsed) bags.push(parsed);
        }
      }
      if (!bags.length) {
        const flat = parseNpmViewDeps(text);
        if (flat && flat[child]) return flat[child];
      }
    }
    for (const bag of bags) {
      if (bag[child]) return bag[child];
    }
    return null;
  }
}
