import fs from 'node:fs';
import path from 'node:path';
import type { PeerDependent } from './semverGuard.js';

export function readNpmPackageVersion(npmRoot: string, packageName: string): string | null {
  const lockPath = path.join(npmRoot, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    try {
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
        packages?: Record<string, { version?: string }>;
        dependencies?: Record<string, { version?: string }>;
      };
      const suffix = `node_modules/${packageName}`;
      for (const [key, meta] of Object.entries(lock.packages ?? {})) {
        if (key === suffix || key.endsWith(`/${suffix}`)) {
          if (meta?.version) return String(meta.version);
        }
      }
      const v1 = lock.dependencies?.[packageName]?.version;
      if (v1) return String(v1);
    } catch {
      /* fall through to package.json */
    }
  }
  const own = path.join(npmRoot, 'package.json');
  if (!fs.existsSync(own)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(own, 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const spec = pkg.dependencies?.[packageName] ?? pkg.devDependencies?.[packageName];
    if (!spec) return null;
    const exact = spec.match(/(\d+\.\d+\.\d+(?:[0-9A-Za-z._-]*)?)/);
    return exact?.[1] ?? null;
  } catch {
    return null;
  }
}

export function readCargoPackageVersion(cargoRoot: string, packageName: string): string | null {
  const lockPath = path.join(cargoRoot, 'Cargo.lock');
  if (!fs.existsSync(lockPath)) return null;
  const text = fs.readFileSync(lockPath, 'utf8');
  const re = new RegExp(
    `\\[\\[package\\]\\]\\s*\\nname = "${packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*\\nversion = "([^"]+)"`,
    'm'
  );
  const m = text.match(re);
  return m?.[1] ?? null;
}

/** peerDependencies of installed packages (top-level node_modules, including scopes). */
export function readPeerDependents(npmRoot: string): PeerDependent[] {
  const nm = path.join(npmRoot, 'node_modules');
  if (!fs.existsSync(nm)) return [];
  const dirs: string[] = [];
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(nm, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === '.bin') continue;
    if (entry.name.startsWith('@')) {
      let subs: string[] = [];
      try {
        subs = fs.readdirSync(path.join(nm, entry.name));
      } catch {
        continue;
      }
      for (const sub of subs) dirs.push(path.join(nm, entry.name, sub));
    } else {
      dirs.push(path.join(nm, entry.name));
    }
  }
  const out: PeerDependent[] = [];
  for (const dir of dirs) {
    const pj = path.join(dir, 'package.json');
    if (!fs.existsSync(pj)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(pj, 'utf8')) as {
        name?: string;
        version?: string;
        peerDependencies?: Record<string, string>;
      };
      const peers = j.peerDependencies;
      if (!peers || typeof peers !== 'object') continue;
      const mapped: Record<string, string> = {};
      for (const [k, v] of Object.entries(peers)) {
        if (typeof v === 'string') mapped[k] = v;
      }
      if (!Object.keys(mapped).length) continue;
      out.push({
        name: j.name ?? path.basename(dir),
        version: String(j.version ?? ''),
        peers: mapped,
      });
    } catch {
      /* skip unreadable package */
    }
  }
  return out;
}
