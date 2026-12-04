import fs from 'node:fs';
import path from 'node:path';

export type BackupCheck = {
  ok: boolean;
  path: string;
  size: number | null;
  detail: string;
};

export function localYesterdayStamp(now = new Date()): string {
  const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const m = String(y.getMonth() + 1).padStart(2, '0');
  const d = String(y.getDate()).padStart(2, '0');
  return `${y.getFullYear()}${m}${d}`;
}

/**
 * Read-only path from a program's `releaseBackupCheck.path` template.
 * `%APPDATA%` / `%LOCALAPPDATA%` and `{yesterday}` (YYYYMMDD, local) are expanded.
 * Does not open the file.
 */
export function nightlyBackupPath(
  template: string,
  env: NodeJS.ProcessEnv = process.env,
  now = new Date()
): string {
  const expanded = template
    .replace(/%(APPDATA|LOCALAPPDATA)%/gi, (full, name: string) => env[name.toUpperCase()] || full)
    .replace(/\{yesterday\}/g, localYesterdayStamp(now));
  return path.normalize(expanded);
}

/** Existence and size only. Never reads the database bytes. */
export function checkNightlyBackupFile(filePath: string): BackupCheck {
  try {
    if (!fs.existsSync(filePath)) {
      return { ok: false, path: filePath, size: null, detail: `Nightly backup missing: ${filePath}` };
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) {
      return {
        ok: false,
        path: filePath,
        size: stat.isFile() ? stat.size : null,
        detail: `Nightly backup empty or not a file: ${filePath}`,
      };
    }
    return {
      ok: true,
      path: filePath,
      size: stat.size,
      detail: `Nightly backup ok (${stat.size} bytes): ${filePath}`,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, path: filePath, size: null, detail: `Nightly backup check failed: ${msg}` };
  }
}

export function readSchemaVersion(modRsText: string): number | null {
  const m = modRsText.match(/CURRENT_SCHEMA_VERSION\s*:\s*[A-Za-z0-9_]+\s*=\s*(\d+)/);
  if (!m?.[1]) return null;
  return Number(m[1]);
}

export function readSchemaVersionFromCargoRoot(cargoRoot: string): number | null {
  const mod = path.join(cargoRoot, 'src', 'database', 'mod.rs');
  if (!fs.existsSync(mod)) return null;
  return readSchemaVersion(fs.readFileSync(mod, 'utf8'));
}

export function parseAgentVersionJson(stdout: string): { version: string; schema_version: number } | null {
  const text = stdout.trim();
  if (!text) return null;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      data = JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== 'object') return null;
  const rec = data as Record<string, unknown>;
  const version = rec.version != null ? String(rec.version).replace(/^v/, '') : '';
  const schema = typeof rec.schema_version === 'number' ? rec.schema_version : Number(rec.schema_version);
  if (!version || !Number.isFinite(schema)) return null;
  return { version, schema_version: schema };
}

export function agentVersionMatches(
  parsed: { version: string; schema_version: number } | null,
  appVersion: string,
  schemaVersion: number | null
): { ok: boolean; detail: string } {
  if (!parsed) return { ok: false, detail: 'pt-agent --version did not return version JSON' };
  if (schemaVersion == null) return { ok: false, detail: 'CURRENT_SCHEMA_VERSION was not found in database/mod.rs' };
  const app = appVersion.replace(/^v/, '');
  if (parsed.version !== app) {
    return {
      ok: false,
      detail: `pt-agent version ${parsed.version} does not match app version ${app}`,
    };
  }
  if (parsed.schema_version !== schemaVersion) {
    return {
      ok: false,
      detail: `pt-agent schema_version ${parsed.schema_version} does not match CURRENT_SCHEMA_VERSION ${schemaVersion}`,
    };
  }
  return {
    ok: true,
    detail: `pt-agent ${parsed.version} schema_version ${parsed.schema_version}`,
  };
}

const LOCK_BASENAMES = new Set(['package-lock.json', 'Cargo.lock', 'npm-shrinkwrap.json']);

/** Version files, CHANGELOG.md, and lock files only. Never src/, data/, or unrelated paths. */
export function isReleaseStagePath(relativePath: string, versionRelative: string[]): boolean {
  const rel = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!rel || rel.startsWith('data/') || rel.includes('/data/')) return false;
  if (rel === 'CHANGELOG.md') return true;
  const base = rel.split('/').pop() ?? rel;
  if (LOCK_BASENAMES.has(base)) return true;
  const versions = new Set(versionRelative.map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '')));
  return versions.has(rel);
}

export function filterReleaseStagePaths(changedRelative: string[], versionRelative: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of changedRelative) {
    const rel = raw.replace(/\\/g, '/').trim();
    if (!rel || seen.has(rel)) continue;
    if (!isReleaseStagePath(rel, versionRelative)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return out;
}
