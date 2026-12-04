/**
 * Fill verdict fields from a program's scan data, registry, and dependency chain.
 * Package names and app ids come from the scan, never from this file.
 */

import fs from 'node:fs';
import path from 'node:path';
import { compareVersions, type PeerDependent } from './semverGuard.ts';
import type { ApplyOrder, Finding } from './types.ts';
import { orderSteps, stepsFromFindings, toApplyOrder } from './applyOrder.ts';
import {
  chainFromCargoMetadata,
  chainFromNpmLs,
  applyLockRanges,
  copiesFromPackageLock,
  copiesInstalledNote,
  dependencyEdges,
  peerEdges,
  readLockRanges,
  readPackageJsonDirect,
  versionNote,
  nodeModulesVersion,
  type ChainGraph,
  type ChainParent,
  type InstalledCopy,
} from './depChain.ts';
import { potentialDedupeLabels } from './dedupeMajor.ts';
import { rootHasLibTarget } from './gates.ts';
import { ScanRegistry, type CommandRunner } from './registry.ts';
import { installedMeetsAdvisory } from './semverGuard.ts';
import {
  broughtChildVersion,
  computeVerdict,
  foldIntoParentApplies,
  isPrerelease,
  sameMajorLine,
  urgencyAfterVerdict,
  type ChildEscape,
  type ParentFact,
  type VerdictFacts,
  type VerdictRow,
} from './verdict.ts';
import type { ApplyTarget, BlockReason } from './types.ts';

export type VersionSource = {
  versionsOf(ecosystem: 'npm' | 'cargo', name: string): Promise<{ ok: true; versions: string[] } | { ok: false }>;
  requirement(
    ecosystem: 'npm' | 'cargo',
    parent: string,
    version: string,
    child: string
  ): Promise<string | null | 'fail'>;
};

function ecosystemOf(finding: Finding): 'npm' | 'cargo' {
  return finding.source === 'npm' ? 'npm' : 'cargo';
}

async function parentFacts(
  ecosystem: 'npm' | 'cargo',
  child: string,
  parents: ChainParent[],
  registry: VersionSource,
  escape: ChildEscape
): Promise<ParentFact[]> {
  const out: ParentFact[] = [];
  for (const parent of parents) {
    const versions = await registry.versionsOf(ecosystem, parent.name);
    let newest: string | null = null;
    let newestReq: string | null = null;
    let lookupFailed = false;
    let sameMajorReleases: { version: string; requirement: string | null }[] | undefined;
    const installedLetsOut = Boolean(parent.installed && broughtChildVersion(parent.requirement, escape));
    if (!versions.ok) {
      lookupFailed = true;
    } else if (parent.installed) {
      const same = versions.versions
        .filter((version) => !isPrerelease(version) && sameMajorLine(parent.installed!, version))
        .sort((a, b) => compareVersions(b, a));
      newest = same[0] ?? null;
      if (installedLetsOut) {
        if (newest) {
          const req = await registry.requirement(ecosystem, parent.name, newest, child);
          if (req === 'fail') lookupFailed = true;
          else newestReq = req;
        }
      } else {
        const releases: { version: string; requirement: string | null }[] = [];
        for (const version of same) {
          const req = await registry.requirement(ecosystem, parent.name, version, child);
          if (req === 'fail') {
            lookupFailed = true;
            break;
          }
          releases.push({ version, requirement: req });
          if (version === newest) newestReq = req;
        }
        if (releases.length) sameMajorReleases = releases;
      }
    }
    out.push({
      name: parent.name,
      installed: parent.installed,
      requirement: parent.requirement,
      newestSameMajor: newest,
      newestSameMajorRequirement: newestReq,
      lookupFailed,
      sameMajorReleases,
    });
  }
  return out;
}

const VERDICT_RANK: Record<string, number> = {
  apply: 0,
  needs_major: 1,
  waiting_upstream: 2,
  no_fix_yet: 3,
  resolved: 4,
  accepted_risk: 5,
};

function uniqueTargets(rows: VerdictRow[]): ApplyTarget[] {
  const out: ApplyTarget[] = [];
  for (const row of rows) {
    if (row.verdict !== 'apply' || !row.applyTarget) continue;
    if (!out.some((item) => item.package === row.applyTarget?.package && item.version === row.applyTarget.version)) {
      out.push(row.applyTarget);
    }
  }
  return out;
}

function blockForVerdict(verdict: VerdictRow): BlockReason | null {
  if (verdict.verdict === 'needs_major') {
    return verdict.verdictReason.includes('Blocked (peer)') ? 'peer' : 'major';
  }
  if (verdict.verdict === 'waiting_upstream') return 'transitive';
  return null;
}

export async function attachVerdicts(
  findings: Finding[],
  opts: {
    npm?: ChainGraph;
    cargo?: ChainGraph;
    directs?: Set<string>;
    registry: VersionSource;
    peers?: PeerDependent[];
    nodeVersion?: (name: string) => string | null;
    /** Every lockfile copy, keyed by package name. Tests pass this directly. */
    npmCopies?: Map<string, InstalledCopy[]>;
    copiesOf?: (ecosystem: 'npm' | 'cargo', name: string) => InstalledCopy[] | undefined;
  }
): Promise<{ findings: Finding[]; applyOrder: ApplyOrder }> {
  const npm = opts.npm ?? { ok: false, packages: new Map() };
  const cargo = opts.cargo ?? { ok: false, packages: new Map() };
  const directs = opts.directs ?? new Set<string>();
  const peers = opts.peers ?? [];
  const drafted: (Finding & { packageName: string } & VerdictRow)[] = [];

  for (const finding of findings) {
    const eco = ecosystemOf(finding);
    const graph = eco === 'npm' ? npm : cargo;
    const row = graph.packages.get(finding.package);
    const listed: InstalledCopy[] =
      opts.copiesOf?.(eco, finding.package) ??
      (eco === 'npm' ? opts.npmCopies?.get(finding.package) : row?.copies) ??
      [];
    const advisory = {
      patchedVersions: finding.patchedVersions,
      vulnerableRange: finding.vulnerableRange ?? null,
      patchedVersionsAreAdvisory: finding.patchedVersionsAreAdvisory,
    };
    const affected = listed.filter(
      (copy) => !installedMeetsAdvisory({ installed: copy.version, ...advisory })
    );
    const allSafe = listed.length > 0 && affected.length === 0;
    const registry = await opts.registry.versionsOf(eco, finding.package);
    let installed = finding.installedVersion;
    let verdict: VerdictRow;
    let applyTargets: ApplyTarget[] | null = null;
    if (allSafe) {
      installed = listed[0]?.version ?? installed;
      verdict = computeVerdict(finding.package, {
        planStatus: finding.planStatus,
        note: finding.deskNote,
        installed,
        ...advisory,
        direct: true,
        parents: [],
        registry,
        peers: eco === 'npm' ? peers : [],
      });
    } else if (affected.length > 0) {
      const perCopy: { copy: InstalledCopy; verdict: VerdictRow }[] = [];
      for (const copy of affected) {
        const parents = await parentFacts(eco, finding.package, copy.parents, opts.registry, {
          installed: copy.version,
          ...advisory,
          published: registry.ok ? registry.versions : [],
        });
        const one = computeVerdict(finding.package, {
          planStatus: finding.planStatus,
          note: finding.deskNote,
          installed: copy.version,
          ...advisory,
          direct: copy.direct,
          parents,
          chainFailed: false,
          registry,
          peers: eco === 'npm' ? peers : [],
        });
        perCopy.push({ copy, verdict: one });
      }
      perCopy.sort(
        (a, b) =>
          (VERDICT_RANK[a.verdict.verdict] ?? 9) - (VERDICT_RANK[b.verdict.verdict] ?? 9) ||
          a.copy.path.localeCompare(b.copy.path)
      );
      const primary = perCopy[0]!;
      verdict = primary.verdict;
      installed = primary.copy.version;
      const targets = uniqueTargets(perCopy.map((item) => item.verdict));
      applyTargets = targets.length ? targets : null;
      if (applyTargets?.length && verdict.verdict === 'apply') {
        verdict = { ...verdict, applyTarget: applyTargets[0] ?? verdict.applyTarget };
      }
    } else {
      const direct = directs.has(finding.package) || row?.direct === true;
      const chainFailed = !graph.ok || (!direct && !row);
      const facts: VerdictFacts = {
        planStatus: finding.planStatus,
        note: finding.deskNote,
        installed: finding.installedVersion,
        ...advisory,
        direct,
        parents: row
          ? await parentFacts(eco, finding.package, row.parents, opts.registry, {
              installed: finding.installedVersion ?? '',
              ...advisory,
              published: registry.ok ? registry.versions : [],
            })
          : [],
        chainFailed,
        registry,
        peers: eco === 'npm' ? peers : [],
      };
      verdict = computeVerdict(finding.package, facts);
    }
    const falseShip =
      finding.planStatus === 'shipped' &&
      verdict.verdict !== 'resolved' &&
      Boolean(finding.deskNote?.includes('already meets the advisory') || finding.blockDetail?.includes('already meets the advisory'));
    const clearBlock =
      verdict.verdict === 'apply' ||
      verdict.verdict === 'resolved' ||
      verdict.verdict === 'no_fix_yet' ||
      verdict.verdict === 'accepted_risk';
    const block = clearBlock ? null : blockForVerdict(verdict) ?? finding.blockReason ?? null;
    let planStatus = falseShip ? 'open' : finding.planStatus;
    if (block && (planStatus === 'open' || planStatus === 'shipped')) planStatus = 'blocked';
    const deskNote = falseShip ? null : finding.deskNote;
    const urgency = urgencyAfterVerdict(verdict.verdict, {
      urgency: finding.urgency,
      urgencySource: finding.urgencySource,
      severity: finding.severity,
      packageName: finding.package,
      patchedVersions: finding.patchedVersions,
    });
    const node = eco === 'npm' && opts.nodeVersion ? opts.nodeVersion(finding.package) : null;
    const notes = [versionNote(installed, node), copiesInstalledNote(listed)].filter((note): note is string => Boolean(note));
    drafted.push({
      ...finding,
      ...verdict,
      ...urgency,
      installedVersion: installed,
      planStatus,
      deskNote,
      blockReason: block,
      blockDetail: falseShip ? null : finding.blockDetail,
      proposedVersion: verdict.fixedVersion ?? finding.proposedVersion ?? null,
      applyTargets,
      packageName: finding.package,
      versionNote: notes.length ? notes.join(' ') : null,
    });
  }

  const folded = foldIntoParentApplies(drafted);
  const next = folded.map((row) => {
    const { packageName: _name, ...finding } = row;
    return finding;
  });

  const edges = [
    ...dependencyEdges(npm),
    ...dependencyEdges(cargo),
    ...peerEdges(peers),
  ];
  const ordered = orderSteps(stepsFromFindings(next, edges));
  const applyOrder = toApplyOrder(ordered);
  for (const step of applyOrder.steps) {
    const names = new Set<string>([step.package]);
    for (const finding of next) {
      if (step.advisoryIds.includes(finding.advisoryId)) names.add(finding.package);
    }
    const labels: string[] = [];
    for (const name of names) {
      const listed = [
        ...(opts.npmCopies?.get(name) ?? opts.copiesOf?.('npm', name) ?? []),
        ...(opts.copiesOf?.('cargo', name) ?? (ecoCopies(cargo, name))),
      ];
      for (const label of potentialDedupeLabels(
        listed.map((copy) => ({
          package: name,
          version: copy.version,
          path: copy.path,
          dependents: copy.parents.map((parent) => ({ requirement: parent.requirement })),
        }))
      )) {
        if (!labels.includes(label)) labels.push(label);
      }
    }
    if (labels.length) step.dedupeLabels = labels;
  }
  return { findings: next, applyOrder };
}

function ecoCopies(graph: ChainGraph, name: string): InstalledCopy[] {
  return graph.packages.get(name)?.copies ?? [];
}

export async function loadProgramChains(
  opts: { npmRoot: string | null; cargoRoot: string | null },
  run: CommandRunner
): Promise<{
  npm: ChainGraph;
  cargo: ChainGraph;
  directs: Set<string>;
  npmCopies: Map<string, InstalledCopy[]>;
  cargoHasLib: boolean | null;
}> {
  let npm: ChainGraph = { ok: false, packages: new Map() };
  let npmCopies = new Map<string, InstalledCopy[]>();
  const directs = opts.npmRoot ? readPackageJsonDirect(opts.npmRoot) : new Set<string>();
  if (opts.npmRoot) {
    const lockPath = path.join(opts.npmRoot, 'package-lock.json');
    if (fs.existsSync(lockPath)) npmCopies = copiesFromPackageLock(fs.readFileSync(lockPath, 'utf8'));
  }
  if (opts.npmRoot) {
    const ls = await run('npm', ['ls', '--all', '--json'], opts.npmRoot);
    const parsed = chainFromNpmLs(ls.stdout);
    if (parsed.ok) {
      applyLockRanges(parsed, readLockRanges(opts.npmRoot));
      for (const name of directs) {
        const row = parsed.packages.get(name);
        if (row) row.direct = true;
      }
      npm = parsed;
    }
  }
  let cargo: ChainGraph = { ok: false, packages: new Map() };
  let cargoHasLib: boolean | null = null;
  if (opts.cargoRoot) {
    const meta = await run('cargo', ['metadata', '--locked', '--format-version', '1'], opts.cargoRoot);
    cargoHasLib = rootHasLibTarget(meta.stdout);
    const parsed = chainFromCargoMetadata(meta.stdout);
    if (parsed.ok) cargo = parsed;
  }
  return { npm, cargo, directs, npmCopies, cargoHasLib };
}

export function nodeVersionAt(npmRoot: string | null): (name: string) => string | null {
  return (name) => (npmRoot ? nodeModulesVersion(npmRoot, name) : null);
}

export function registryFor(run: CommandRunner): ScanRegistry {
  return new ScanRegistry(run);
}
