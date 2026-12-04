import fs from 'node:fs';
import path from 'node:path';
import type { BlockReason } from './semverGuard.js';

export type ByteFile = {
  path: string;
  existed: boolean;
  bytes: Buffer | null;
};

const MANIFEST_NAMES = ['package.json', 'package-lock.json', 'Cargo.toml', 'Cargo.lock'] as const;

/** package.json files for workspace members, one directory deep for a trailing slash-star. */
export function workspacePackageJsons(root: string): string[] {
  const rootPkg = path.join(root, 'package.json');
  if (!fs.existsSync(rootPkg)) return [];
  let workspaces: unknown;
  try {
    workspaces = (JSON.parse(fs.readFileSync(rootPkg, 'utf8')) as { workspaces?: unknown }).workspaces;
  } catch {
    return [];
  }
  const patterns = Array.isArray(workspaces)
    ? workspaces
    : workspaces && typeof workspaces === 'object' && Array.isArray((workspaces as { packages?: unknown }).packages)
      ? (workspaces as { packages: unknown[] }).packages
      : [];
  const out: string[] = [];
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern.includes('..')) continue;
    if (!pattern.includes('*')) {
      out.push(path.join(root, pattern, 'package.json'));
      continue;
    }
    if (!pattern.endsWith('/*')) continue;
    const base = path.join(root, pattern.slice(0, -2));
    if (!fs.existsSync(base)) continue;
    for (const name of fs.readdirSync(base)) {
      if (name === 'node_modules') continue;
      const dir = path.join(base, name);
      try {
        if (fs.statSync(dir).isDirectory()) out.push(path.join(dir, 'package.json'));
      } catch {
        /* skip */
      }
    }
  }
  return out;
}

function pushSnapshot(files: ByteFile[], seen: Set<string>, full: string): void {
  const key = path.normalize(full).toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  if (fs.existsSync(full) && fs.statSync(full).isFile()) {
    files.push({ path: full, existed: true, bytes: fs.readFileSync(full) });
  } else {
    files.push({ path: full, existed: false, bytes: null });
  }
}

export function snapshotManifests(roots: Array<string | null | undefined>): ByteFile[] {
  const files: ByteFile[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (!root) continue;
    for (const name of MANIFEST_NAMES) pushSnapshot(files, seen, path.join(root, name));
    for (const extra of workspacePackageJsons(root)) pushSnapshot(files, seen, extra);
  }
  return files;
}

export function snapshotFiles(paths: string[]): ByteFile[] {
  return paths.map((full) => {
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      return { path: full, existed: true, bytes: fs.readFileSync(full) };
    }
    return { path: full, existed: false, bytes: null };
  });
}

export function restoreFiles(files: ByteFile[]): void {
  for (const file of files) {
    if (file.existed && file.bytes) {
      fs.mkdirSync(path.dirname(file.path), { recursive: true });
      fs.writeFileSync(file.path, file.bytes);
    } else if (!file.existed && fs.existsSync(file.path)) {
      fs.unlinkSync(file.path);
    }
  }
}

export function fileBytesEqual(before: Buffer | null, after: Buffer | null): boolean {
  if (before == null && after == null) return true;
  if (before == null || after == null) return false;
  return before.equals(after);
}

export function manifestsChanged(snapshot: ByteFile[]): { npm: boolean; cargo: boolean } {
  let npm = false;
  let cargo = false;
  for (const file of snapshot) {
    const now = fs.existsSync(file.path) && fs.statSync(file.path).isFile()
      ? fs.readFileSync(file.path)
      : null;
    if (fileBytesEqual(file.bytes, now)) continue;
    const name = path.basename(file.path);
    if (name === 'package.json' || name === 'package-lock.json') npm = true;
    if (name === 'Cargo.toml' || name === 'Cargo.lock') cargo = true;
  }
  return { npm, cargo };
}

/** Verify / install failure: back to Open. Never leave "applied". */
export function planAfterVerifyFailure(): 'open' {
  return 'open';
}

/** Advisory still present after a verify that succeeded. Apply is not offered again. */
export function planAfterAdvisoryRemains(blockReason: BlockReason | null | undefined): 'blocked' | 'open_with_note' {
  if (blockReason === 'major' || blockReason === 'peer' || blockReason === 'transitive') return 'blocked';
  return 'open_with_note';
}
