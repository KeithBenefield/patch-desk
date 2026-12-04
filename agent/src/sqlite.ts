import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyFindingMeta, statusFromFindings, summarizeFindings } from './urgency.js';
import { getOverride, saveReport } from './store.js';
import type { Finding, ProgramConfig, ProgramScanReport } from './types.js';

/**
 * cargo-audit only knows RUSTSEC crate advisories. Bundled SQLite CVEs from
 * sqlite.org often never get a libsqlite3-sys advisory (last one: RUSTSEC-2022-0090).
 * This layer maps libsqlite3-sys → amalgamated SQLITE_VERSION and compares
 * against sqlite.org fix versions.
 */

type SqliteCve = {
  id: string;
  title: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  /** First SQLite release that contains the fix */
  fixedIn: string;
  url: string;
  description: string;
};

/** rusqlite that ships libsqlite3-sys 0.38.2 / SQLite 3.53.2 (needs rustc 1.82+). */
export const RUSQLITE_FOR_CURRENT_SQLITE = '0.40.2';

/** High-signal CVEs after 3.46.0 (what rusqlite 0.32 / libsqlite3-sys 0.30.1 ships). */
const SQLITE_CVES: SqliteCve[] = [
  {
    id: 'CVE-2025-3277',
    title: 'SQLite concat_ws() integer overflow / heap write',
    severity: 'high',
    fixedIn: '3.49.1',
    url: 'https://nvd.nist.gov/vuln/detail/CVE-2025-3277',
    description:
      'concat_ws() could overflow the result buffer when the separator is very large. Fixed in SQLite 3.49.1.',
  },
  {
    id: 'CVE-2025-29087',
    title: 'SQLite concat_ws() integer overflow / heap write',
    severity: 'high',
    fixedIn: '3.49.1',
    url: 'https://nvd.nist.gov/vuln/detail/CVE-2025-29087',
    description: 'Same concat_ws() overflow as CVE-2025-3277. Fixed in SQLite 3.49.1.',
  },
  {
    id: 'CVE-2025-29088',
    title: 'SQLite sqlite3_db_config LOOKASIDE out-of-bounds',
    severity: 'medium',
    fixedIn: '3.49.1',
    url: 'https://nvd.nist.gov/vuln/detail/CVE-2025-29088',
    description:
      'Out-of-bounds arguments to sqlite3_db_config(..., SQLITE_DBCONFIG_LOOKASIDE, ...) can crash. Fixed in 3.49.1.',
  },
  {
    id: 'CVE-2025-52099',
    title: 'SQLite sqlite3_db_config LOOKASIDE out-of-bounds',
    severity: 'medium',
    fixedIn: '3.49.1',
    url: 'https://nvd.nist.gov/vuln/detail/CVE-2025-52099',
    description: 'Same LOOKASIDE issue as CVE-2025-29088. Fixed in SQLite 3.49.1.',
  },
  {
    id: 'CVE-2025-6965',
    title: 'SQLite FTS5 integer overflow',
    severity: 'high',
    fixedIn: '3.50.2',
    url: 'https://nvd.nist.gov/vuln/detail/CVE-2025-6965',
    description: 'FTS5 integer overflow allowing an out-of-bounds write. Fixed in SQLite 3.50.2.',
  },
  {
    id: 'CVE-2025-7709',
    title: 'SQLite FTS5 out-of-bounds via corrupt index',
    severity: 'high',
    fixedIn: '3.50.3',
    url: 'https://nvd.nist.gov/vuln/detail/CVE-2025-7709',
    description:
      'A corrupt FTS5 index can cause an out-of-bounds access. Fixed in SQLite 3.50.3.',
  },
  {
    id: 'CVE-2026-11822',
    title: 'SQLite FTS5 heap buffer write when DEFENSIVE is off',
    severity: 'high',
    fixedIn: '3.53.2',
    url: 'https://nvd.nist.gov/vuln/detail/CVE-2026-11822',
    description:
      'Attacker-controlled SQL with FTS5 and SQLITE_DBCONFIG_DEFENSIVE disabled can write off the end of a heap buffer. Fixed in 3.53.2.',
  },
  {
    id: 'CVE-2026-11824',
    title: 'SQLite FTS5 heap buffer write when DEFENSIVE is off',
    severity: 'high',
    fixedIn: '3.53.2',
    url: 'https://nvd.nist.gov/vuln/detail/CVE-2026-11824',
    description: 'Same FTS5 heap-write as CVE-2026-11822. Fixed in SQLite 3.53.2.',
  },
];

/** Known libsqlite3-sys crate → amalgamated SQLite (fallback if sqlite3.h is not cached). */
const SYS_TO_SQLITE: { crate: string; sqlite: string }[] = [
  { crate: '0.30.0', sqlite: '3.46.0' },
  { crate: '0.30.1', sqlite: '3.46.0' },
  { crate: '0.31.0', sqlite: '3.47.2' },
  { crate: '0.32.0', sqlite: '3.48.0' },
  { crate: '0.33.0', sqlite: '3.49.0' },
  { crate: '0.34.0', sqlite: '3.49.2' },
  { crate: '0.35.0', sqlite: '3.50.4' },
  { crate: '0.36.0', sqlite: '3.51.0' },
  { crate: '0.37.0', sqlite: '3.52.0' },
  { crate: '0.38.0', sqlite: '3.53.0' },
  { crate: '0.38.1', sqlite: '3.53.1' },
  { crate: '0.38.2', sqlite: '3.53.2' },
];

function cmpSemver(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

function cargoHome(): string {
  return process.env.CARGO_HOME || path.join(os.homedir(), '.cargo');
}

function parseLockPackages(lockText: string): { name: string; version: string }[] {
  const out: { name: string; version: string }[] = [];
  const blocks = lockText.split(/\[\[package\]\]/);
  for (const block of blocks) {
    const name = block.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
    const version = block.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
    if (name && version) out.push({ name, version });
  }
  return out;
}

function readBundledSqliteFromRegistry(sysVersion: string): string | null {
  const srcRoot = path.join(cargoHome(), 'registry', 'src');
  if (!fs.existsSync(srcRoot)) return null;
  const dirName = `libsqlite3-sys-${sysVersion}`;
  let header: string | null = null;
  const indexes = fs.readdirSync(srcRoot, { withFileTypes: true });
  for (const idx of indexes) {
    if (!idx.isDirectory()) continue;
    const candidate = path.join(srcRoot, idx.name, dirName, 'sqlite3', 'sqlite3.h');
    if (fs.existsSync(candidate)) {
      header = candidate;
      break;
    }
  }
  if (!header) return null;
  const text = fs.readFileSync(header, 'utf8');
  const m = text.match(/#define\s+SQLITE_VERSION\s+"([^"]+)"/);
  return m?.[1] ?? null;
}

function bundledSqliteForSys(sysVersion: string): string | null {
  const fromHeader = readBundledSqliteFromRegistry(sysVersion);
  if (fromHeader) return fromHeader;
  let best: string | null = null;
  for (const row of SYS_TO_SQLITE) {
    if (cmpSemver(sysVersion, row.crate) >= 0) best = row.sqlite;
  }
  return best;
}

function minSysCrateForSqlite(need: string): string {
  for (const row of SYS_TO_SQLITE) {
    if (cmpSemver(row.sqlite, need) >= 0) return row.crate;
  }
  return SYS_TO_SQLITE[SYS_TO_SQLITE.length - 1]!.crate;
}

export function scanSqliteLayer(
  program: ProgramConfig,
  cargoRoot: string
): { ok: boolean; error?: string; findings: Finding[] } {
  const lockPath = path.join(cargoRoot, 'Cargo.lock');
  if (!fs.existsSync(lockPath)) {
    return { ok: true, findings: [] };
  }

  let packages: { name: string; version: string }[];
  try {
    packages = parseLockPackages(fs.readFileSync(lockPath, 'utf8'));
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      findings: [],
    };
  }

  const sys = packages.find((p) => p.name === 'libsqlite3-sys');
  if (!sys) return { ok: true, findings: [] };

  const rusqlite = packages.find((p) => p.name === 'rusqlite');
  const sqliteVer = bundledSqliteForSys(sys.version);
  if (!sqliteVer) {
    return {
      ok: true,
      findings: [],
      error: `libsqlite3-sys ${sys.version} present but bundled SQLite version is unknown`,
    };
  }

  const findings: Finding[] = [];
  for (const cve of SQLITE_CVES) {
    if (cmpSemver(sqliteVer, cve.fixedIn) >= 0) continue;
    const minSys = minSysCrateForSqlite(cve.fixedIn);
    const pkg = rusqlite?.name ?? sys.name;
    const installed = rusqlite ? rusqlite.version : sys.version;
    // Crate floor cargo update can aim at. rusqlite 0.32 cannot take 0.37 without
    // a Cargo.toml bump — apply will report unchanged/failed, which is honest.
    const patched = rusqlite ? `>=${RUSQLITE_FOR_CURRENT_SQLITE}` : `>=${minSys}`;

    findings.push(
      applyFindingMeta(
        {
          advisoryId: cve.id,
          title: cve.title,
          severity: cve.severity,
          package: pkg,
          installedVersion: `${installed} (sqlite ${sqliteVer})`,
          patchedVersions: patched,
          url: cve.url,
          source: 'sqlite',
          description: `${cve.description} Bundled SQLite ${sqliteVer} via ${sys.name} ${sys.version}; need SQLite ${cve.fixedIn}+ (libsqlite3-sys ${minSys}+).`,
        },
        getOverride(program.id, cve.id)
      )
    );
  }

  return { ok: true, findings };
}

/** If a saved report was produced before the sqlite layer existed, fold CVEs in. */
export function mergeSqliteIntoReport(
  program: ProgramConfig,
  report: ProgramScanReport,
  cargoRoot: string
): ProgramScanReport {
  if (report.layers?.some((l) => l.id === 'sqlite')) return report;
  const sqlite = scanSqliteLayer(program, cargoRoot);
  if (!sqlite.findings.length) return report;
  const seen = new Set(report.findings.map((f) => f.advisoryId));
  const extra = sqlite.findings.filter((f) => !seen.has(f.advisoryId));
  if (!extra.length) return report;
  const findings = [...report.findings, ...extra];
  const layers = [
    ...(report.layers ?? []),
    {
      id: 'sqlite' as const,
      tool: 'sqlite-bundled',
      ok: sqlite.ok,
      error: sqlite.error,
      findingCount: extra.length,
    },
  ];
  const next: ProgramScanReport = {
    ...report,
    findings,
    layers,
    counts: summarizeFindings(findings),
    status: statusFromFindings(true, findings, program.enabled),
    tool: layers.map((l) => l.tool).join('+'),
  };
  saveReport(next);
  return next;
}
