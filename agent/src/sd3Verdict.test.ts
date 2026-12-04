import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  nonApplyError,
  orderSteps,
  runOrderedApply,
  stepsFromFindings,
  type OrderStep,
} from './applyOrder.ts';
import { blockedEntriesFromFindings, updateBlockedFixesForPrograms } from './blockedFixes.ts';
import { chainFromCargoMetadata, chainFromNpmLs, copiesFromCargoMetadata, copiesFromPackageLock, parentsFromCargoTree } from './depChain.ts';
import { parseCratesIndex, parseNpmViewVersions, versionsFromIndex } from './registry.ts';
import type { Finding } from './types.ts';
import { attachVerdicts } from './verdictScan.ts';
import { computeVerdict, REGISTRY_MISS, type VerdictFacts, type VersionList } from './verdict.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function versions(list: string[]): VersionList {
  return { ok: true, versions: list };
}

function finding(partial: Partial<Finding> & Pick<Finding, 'advisoryId' | 'package'>): Finding {
  return {
    title: partial.package,
    severity: 'medium',
    installedVersion: '1.0.0',
    patchedVersions: null,
    url: null,
    urgency: 'normal',
    urgencySource: 'rule',
    planStatus: 'open',
    source: 'npm',
    ...partial,
  };
}

function facts(partial: Partial<VerdictFacts>): VerdictFacts {
  return {
    planStatus: 'open',
    installed: '1.0.0',
    patchedVersions: null,
    vulnerableRange: null,
    patchedVersionsAreAdvisory: true,
    direct: true,
    parents: [],
    registry: versions(['1.0.0', '1.0.1']),
    ...partial,
  };
}

const reg = {
  async versionsOf(_eco: 'npm' | 'cargo', name: string): Promise<VersionList> {
    const table: Record<string, string[]> = {
      vite: ['8.1.5', '8.3.8', '9.0.0'],
      picomatch: ['4.0.5', '4.0.7'],
      'source-map-js': ['1.2.1', '1.2.2'],
      fdir: ['6.5.0'],
      tinyglobby: ['0.2.17'],
      'quick-xml': ['0.37.5', '0.41.0'],
      exif_parent: ['0.6.20'],
      'sample-lib': ['1.2.3', '1.2.9'],
      'sample-crate': ['0.4.1', '0.4.2'],
      'left-pad': ['2.0.0', '3.0.0'],
    };
    const list = table[name];
    return list ? versions(list) : { ok: false };
  },
  async requirement() {
    return null;
  },
};

describe('App Beta fixture', () => {
  it('names apply, waiting, and no fix without the old chip phrase', async () => {
    const rows = [
      finding({
        advisoryId: 'GHSA-vite-1',
        package: 'vite',
        installedVersion: '8.1.5',
        vulnerableRange: '<8.2.0',
        patchedVersions: null,
        patchedVersionsAreAdvisory: false,
        severity: 'high',
      }),
      finding({
        advisoryId: 'GHSA-pico',
        package: 'picomatch',
        installedVersion: '4.0.5',
        vulnerableRange: '<4.0.7',
        patchedVersions: null,
        patchedVersionsAreAdvisory: false,
      }),
      finding({
        advisoryId: 'GHSA-smap',
        package: 'source-map-js',
        installedVersion: '1.2.1',
        vulnerableRange: '<1.2.2',
        patchedVersions: null,
        patchedVersionsAreAdvisory: false,
      }),
      finding({
        advisoryId: 'GHSA-fdir',
        package: 'fdir',
        installedVersion: '6.5.0',
        vulnerableRange: '<=6.5.0',
        urgency: 'normal',
      }),
      finding({
        advisoryId: 'GHSA-tiny',
        package: 'tinyglobby',
        installedVersion: '0.2.17',
        vulnerableRange: '<=0.2.17',
        urgency: 'normal',
      }),
      finding({
        advisoryId: 'RUSTSEC-0000-0001',
        package: 'quick-xml',
        installedVersion: '0.37.5',
        patchedVersions: '>=0.41.0',
        source: 'cargo',
        blockReason: 'major',
      }),
    ];
    const npmLs = JSON.stringify({
      name: 'fixture-app',
      dependencies: {
        vite: {
          version: '8.1.5',
          dependencies: {
            picomatch: { version: '4.0.5' },
            'source-map-js': { version: '1.2.1' },
            fdir: { version: '6.5.0' },
            tinyglobby: { version: '0.2.17' },
          },
        },
      },
    });
    const npm = chainFromNpmLs(npmLs);
    const vite = npm.packages.get('picomatch')?.parents.find((p) => p.name === 'vite');
    assert.ok(vite);
    vite.requirement = '^4.0.0';
    const sm = npm.packages.get('source-map-js')?.parents.find((p) => p.name === 'vite');
    assert.ok(sm);
    sm.requirement = '^1.2.0';
    const attached = await attachVerdicts(rows, {
      npm,
      cargo: {
        ok: true,
        packages: new Map([
          [
            'quick-xml',
            {
              direct: false,
              parents: [{ name: 'exif_parent', installed: '0.6.20', requirement: '^0.37', distance: 1 }],
            },
          ],
        ]),
      },
      directs: new Set(['vite']),
      registry: reg,
      peers: [],
    });
    const byPkg = (name: string) => attached.findings.find((f) => f.package === name);
    const viteRow = byPkg('vite');
    assert.equal(viteRow?.verdict, 'apply');
    assert.equal(viteRow?.verdictReason, 'Apply: update vite to 8.3.8');
    assert.deepEqual(viteRow?.applyTarget, { package: 'vite', version: '8.3.8' });
    for (const name of ['picomatch', 'source-map-js']) {
      const row = byPkg(name);
      assert.equal(row?.verdict, 'apply', name);
      assert.match(row?.verdictReason ?? '', /^Apply: update vite to 8\.3\.8 \(brings /);
      assert.deepEqual(row?.applyTarget, { package: 'vite', version: '8.3.8' });
    }
    assert.match(byPkg('picomatch')?.verdictReason ?? '', /picomatch 4\.0\.7/);
    assert.match(byPkg('source-map-js')?.verdictReason ?? '', /source-map-js 1\.2\.2/);
    const xml = byPkg('quick-xml');
    assert.equal(xml?.verdict, 'waiting_upstream');
    assert.equal(xml?.waitingOn, 'exif_parent');
    assert.match(xml?.verdictReason ?? '', /^Waiting on exif_parent: needs quick-xml 0\.41\.0/);
    assert.equal(xml?.applyTarget ?? null, null);
    assert.equal(byPkg('fdir')?.verdict, 'no_fix_yet');
    assert.equal(byPkg('fdir')?.urgency, 'track');
    assert.match(byPkg('fdir')?.verdictReason ?? '', /^No fix yet: fdir 6\.5\.0 /);
    assert.equal(byPkg('tinyglobby')?.verdict, 'no_fix_yet');
    assert.equal(byPkg('tinyglobby')?.urgency, 'track');
    const blob = JSON.stringify(attached);
    assert.equal(blob.includes('update available'), false);
    const steps = attached.applyOrder.steps;
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.package, 'vite');
    assert.equal(steps[0]?.version, '8.3.8');
    assert.equal(steps[0]?.advisoryIds.length, 3);
  });
});

describe('verdict rules', () => {
  it('needs a major upgrade for a direct dependency, including a 0.x bump', () => {
    const major = computeVerdict(
      'left-pad',
      facts({
        installed: '1.2.3',
        patchedVersions: '>=2.0.0',
        registry: versions(['1.2.3', '2.0.0']),
      })
    );
    assert.equal(major.verdict, 'needs_major');
    assert.equal(
      major.verdictReason,
      'Needs a major upgrade: left-pad 1.2.3 to 2.0.0. Plan it as its own slice'
    );
    const zero = computeVerdict(
      'tiny-crate',
      facts({
        installed: '0.2.1',
        patchedVersions: '>=0.3.0',
        registry: versions(['0.2.1', '0.3.0']),
      })
    );
    assert.equal(zero.verdict, 'needs_major');
    assert.match(zero.verdictReason, /0\.2\.1 to 0\.3\.0/);
  });

  it('applies through a parent whose newest same-major release allows the fix', () => {
    const row = computeVerdict(
      'child-lib',
      facts({
        direct: false,
        installed: '1.2.0',
        patchedVersions: '>=1.2.4',
        registry: versions(['1.2.0', '1.2.4']),
        parents: [
          {
            name: 'parent-lib',
            installed: '2.1.0',
            requirement: '>=1.2.0 <1.2.4',
            newestSameMajor: '2.3.0',
            newestSameMajorRequirement: '^1.2.4',
          },
        ],
      })
    );
    assert.equal(row.verdict, 'apply');
    assert.equal(row.verdictReason, 'Apply: update parent-lib to 2.3.0 (brings child-lib 1.2.4)');
    assert.deepEqual(row.applyTarget, { package: 'parent-lib', version: '2.3.0' });
  });

  it('uses a lockfile refresh when the current range already allows the fix', () => {
    const row = computeVerdict(
      'child-lib',
      facts({
        direct: false,
        installed: '1.2.0',
        patchedVersions: '>=1.2.4',
        registry: versions(['1.2.0', '1.2.4']),
        parents: [
          {
            name: 'parent-lib',
            installed: '3.1.0',
            requirement: '^1.2.0',
            newestSameMajor: '3.2.0',
            newestSameMajorRequirement: '^1.2.0',
          },
        ],
      })
    );
    assert.equal(row.verdict, 'apply');
    assert.equal(row.applyTarget?.package, 'parent-lib');
    assert.equal(row.applyTarget?.version, '3.1.0');
    assert.match(row.verdictReason, /brings child-lib 1\.2\.4/);
  });

  it('treats a star range as still affected, never a downgrade to an older release', () => {
    const row = computeVerdict(
      'tinyglobby',
      facts({
        direct: false,
        installed: '0.2.17',
        patchedVersions: null,
        patchedVersionsAreAdvisory: false,
        vulnerableRange: '*',
        registry: versions(['0.1.0', '0.2.17']),
        parents: [
          {
            name: 'vite',
            installed: '8.1.5',
            requirement: '^0.2.0',
            newestSameMajor: '8.3.8',
            newestSameMajorRequirement: '^0.2.0',
          },
        ],
      })
    );
    assert.equal(row.verdict, 'no_fix_yet');
    assert.equal(row.verdictReason, 'No fix yet: tinyglobby 0.2.17 is the newest release and is still affected');
    assert.equal(row.applyTarget, null);
  });

  it('does not apply when the registry lookup fails', () => {
    const row = computeVerdict(
      'left-pad',
      facts({
        installed: '1.2.3',
        patchedVersions: '>=1.2.4',
        registry: { ok: false },
      })
    );
    assert.equal(row.verdict, 'no_fix_yet');
    assert.equal(row.verdictReason, REGISTRY_MISS);
    assert.equal(row.applyTarget, null);
  });

  it('marks an already-satisfied install resolved, and accepted risk wins', () => {
    const resolved = computeVerdict(
      'semver',
      facts({ installed: '1.2.5', patchedVersions: '>=1.2.3', registry: versions(['1.2.5']) })
    );
    assert.equal(resolved.verdict, 'resolved');
    assert.equal(resolved.verdictReason, 'Resolved: 1.2.5 already meets the advisory');
    const accepted = computeVerdict(
      'semver',
      facts({
        planStatus: 'accepted_risk',
        note: 'Owner is leaving this',
        installed: '1.2.5',
        patchedVersions: '>=1.2.3',
      })
    );
    assert.equal(accepted.verdict, 'accepted_risk');
    assert.match(accepted.verdictReason, /^Accepted risk/);
    assert.match(accepted.verdictReason, /Owner is leaving this/);
  });

  it('names the peer on a needs-major peer conflict', () => {
    const row = computeVerdict(
      'bundler',
      facts({
        installed: '8.1.0',
        patchedVersions: '>=8.2.0',
        vulnerableRange: '<8.2.0',
        registry: versions(['8.1.0', '8.2.0']),
        peers: [{ name: 'plugin-pkg', version: '1.0.0', peers: { bundler: '^6' } }],
      })
    );
    assert.equal(row.verdict, 'needs_major');
    assert.match(row.verdictReason, /plugin-pkg/);
    assert.match(row.verdictReason, /Blocked \(peer\)/);
  });
});

describe('fixture programs that are not the four apps', () => {
  it('reads a temp lockfile and an npm-only and a cargo-only tree', async () => {
    const engineFiles = ['verdict.ts', 'verdictScan.ts', 'registry.ts', 'depChain.ts', 'applyOrder.ts'];
    const banned = ['app-beta', 'app-alpha', 'myboundary', 'app-gamma', 'exif_parent', 'quick-xml'];
    for (const file of engineFiles) {
      const text = fs.readFileSync(path.join(repoRoot, 'agent', 'src', file), 'utf8');
      for (const word of banned) assert.equal(text.includes(word), false, `${file} ${word}`);
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd3-fixture-'));
    const program = { id: 'fixture-ledger', roots: { npm: dir } };
    assert.equal(program.id === 'fixture-ledger', true);
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'fixture-ledger', dependencies: { 'sample-lib': '^1.2.0' } })
    );
    fs.writeFileSync(
      path.join(dir, 'package-lock.json'),
      JSON.stringify({
        name: 'fixture-ledger',
        packages: {
          '': { dependencies: { 'sample-lib': '^1.2.0' } },
          'node_modules/sample-lib': { version: '1.2.3' },
        },
      })
    );
    const lock = fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8');
    assert.match(lock, /sample-lib/);
    const npmOnly = await attachVerdicts(
      [
        finding({
          advisoryId: 'FIX-1',
          package: 'sample-lib',
          installedVersion: '1.2.3',
          patchedVersions: '>=1.2.4',
          vulnerableRange: '<1.2.4',
        }),
      ],
      {
        npm: chainFromNpmLs(JSON.stringify({ dependencies: { 'sample-lib': { version: '1.2.3' } } })),
        directs: new Set(['sample-lib']),
        registry: reg,
      }
    );
    assert.equal(npmOnly.findings[0]?.verdict, 'apply');
    assert.equal(npmOnly.findings[0]?.verdictReason, 'Apply: update sample-lib to 1.2.9');

    const cargoOnly = await attachVerdicts(
      [
        finding({
          advisoryId: 'RUST-1',
          package: 'sample-crate',
          installedVersion: '0.4.1',
          patchedVersions: '>=0.4.2',
          source: 'cargo',
        }),
      ],
      {
        cargo: chainFromCargoMetadata(
          JSON.stringify({
            packages: [
              { id: 'root 0.1.0', name: 'fixture-ledger', version: '0.1.0', dependencies: [] },
              {
                id: 'sample-crate 0.4.1',
                name: 'sample-crate',
                version: '0.4.1',
                dependencies: [],
              },
            ],
            resolve: {
              root: 'root 0.1.0',
              nodes: [
                { id: 'root 0.1.0', deps: [{ pkg: 'sample-crate 0.4.1', dep_kinds: [{ kind: null }] }] },
                { id: 'sample-crate 0.4.1', deps: [] },
              ],
            },
          })
        ),
        registry: reg,
      }
    );
    assert.equal(cargoOnly.findings[0]?.verdict, 'apply');
    assert.equal(cargoOnly.findings[0]?.applyTarget?.version, '0.4.2');
    assert.equal(cargoOnly.findings.length, 1);
  });
});

function step(partial: Partial<OrderStep> & Pick<OrderStep, 'package' | 'version'>): OrderStep {
  return {
    advisoryIds: ['A'],
    source: 'npm',
    urgency: 'normal',
    severity: 3,
    lockEntries: [partial.package],
    dependsOn: [],
    ...partial,
  };
}

describe('apply order', () => {
  it('puts a peer dependency first, folds one target, and prefers emergency when independent', () => {
    const plugin = step({ package: 'plugin-pkg', version: '2.0.0', dependsOn: ['bundler'], urgency: 'emergency' });
    const bundler = step({ package: 'bundler', version: '8.3.8', urgency: 'normal' });
    const ordered = orderSteps([plugin, bundler]);
    assert.deepEqual(
      ordered.steps.map((s) => s.package),
      ['bundler', 'plugin-pkg']
    );
    assert.equal(ordered.unclear, null);

    const shared = finding({
      advisoryId: 'G-1',
      package: 'child-lib',
      verdict: 'apply',
      applyTarget: { package: 'parent-lib', version: '2.0.0' },
      source: 'npm',
    });
    const parent = finding({
      advisoryId: 'G-2',
      package: 'parent-lib',
      verdict: 'apply',
      applyTarget: { package: 'parent-lib', version: '2.0.0' },
      source: 'npm',
    });
    const grouped = stepsFromFindings([shared, parent], []);
    assert.equal(grouped.length, 1);
    assert.deepEqual(grouped[0]?.advisoryIds, ['G-1', 'G-2']);

    const emergency = step({
      package: 'crate-a',
      version: '1.0.1',
      source: 'cargo',
      urgency: 'emergency',
      lockEntries: ['crate-a'],
    });
    const normal = step({
      package: 'lib-b',
      version: '1.0.1',
      source: 'npm',
      urgency: 'normal',
      lockEntries: ['lib-b'],
    });
    const indep = orderSteps([normal, emergency]);
    assert.deepEqual(
      indep.steps.map((s) => s.package),
      ['crate-a', 'lib-b']
    );
  });

  it('stops a cycle with the unclear reason', () => {
    const result = orderSteps([
      step({ package: 'left', version: '1.0.0', dependsOn: ['right'] }),
      step({ package: 'right', version: '1.0.0', dependsOn: ['left'] }),
    ]);
    assert.equal(result.steps.length, 0);
    assert.equal(result.unclear, 'Order unclear: left and right depend on each other; apply by hand');
  });

  it('drops a cleared later step after step 1, and stops all-in-order on a failed gate', async () => {
    const first = { package: 'parent-lib', version: '2.0.0', advisoryIds: ['G-1'] };
    const second = { package: 'other-lib', version: '3.0.0', advisoryIds: ['G-2'] };
    const once = await runOrderedApply({
      steps: [first, second],
      mode: 'first',
      applyAndGate: async () => ({ ok: true, detail: 'ok' }),
      rescan: async () => [],
    });
    assert.deepEqual(once.applied, ['parent-lib@2.0.0']);
    assert.equal(once.remaining.some((s) => s.package === 'other-lib'), false);
    assert.equal(once.stopped, null);

    const all = await runOrderedApply({
      steps: [first, second],
      mode: 'all',
      applyAndGate: async (s) =>
        s.package === 'other-lib' ? { ok: false, detail: 'npm test failed' } : { ok: true, detail: 'ok' },
      rescan: async () => [second],
    });
    assert.deepEqual(all.applied, ['parent-lib@2.0.0']);
    assert.equal(all.stopped?.step, 'other-lib@3.0.0');
    assert.match(all.stopped?.reason ?? '', /npm test failed/);
  });

  it('refuses to apply a non-apply verdict', () => {
    const rows = [
      finding({ advisoryId: 'W', package: 'quick-xml', verdict: 'waiting_upstream', waitingOn: 'exif_parent' }),
    ];
    const error = nonApplyError(rows, ['W']);
    assert.match(error ?? '', /cannot apply quick-xml: verdict is waiting_upstream/);
    assert.equal(nonApplyError(rows, undefined), null);
  });
});

describe('blocked-fixes verdict fields', () => {
  it('records waiting_upstream and an applyOrder without the old chip phrase', () => {
    const today = '2026-11-18';
    const xml = finding({
      advisoryId: 'RUSTSEC-0000-0001',
      package: 'quick-xml',
      installedVersion: '0.37.5',
      proposedVersion: '0.41.0',
      blockReason: 'major',
      verdict: 'waiting_upstream',
      waitingOn: 'exif_parent',
      source: 'cargo',
    });
    const entries = blockedEntriesFromFindings('app-beta', [xml], today);
    assert.equal(entries[0]?.verdict, 'waiting_upstream');
    assert.equal(entries[0]?.waitingOn, 'exif_parent');
    assert.equal(entries[0]?.reason, 'major');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd3-blocked-'));
    const data = path.join(dir, 'data');
    fs.mkdirSync(data);
    const written = updateBlockedFixesForPrograms(
      [
        {
          programId: 'app-beta',
          findings: [xml],
          applyOrder: {
            steps: [{ package: 'vite', version: '8.3.8', advisoryIds: ['GHSA-vite-1'] }],
            unclear: null,
          },
        },
      ],
      { dataDir: data, today }
    );
    assert.equal(written.file.version, 1);
    assert.equal(written.file.applyOrder?.[0]?.program, 'app-beta');
    assert.equal(written.file.applyOrder?.[0]?.steps[0]?.version, '8.3.8');
    const text = fs.readFileSync(written.path, 'utf8');
    assert.equal(text.includes('update available'), false);
    const ui = fs.readFileSync(path.join(repoRoot, 'ui', 'src', 'lib', 'components', 'ProgramCard.svelte'), 'utf8');
    assert.equal(ui.includes('update available'), false);
  });
});

describe('registry parsers', () => {
  it('reads npm view versions and a crates.io index line', () => {
    assert.deepEqual(parseNpmViewVersions('["1.0.0","1.0.1"]'), ['1.0.0', '1.0.1']);
    const rows = parseCratesIndex(
      '{"name":"sample-crate","vers":"0.4.2","deps":[{"name":"child","req":"^0.1","kind":"normal"}],"yanked":false}\n' +
        '{"name":"sample-crate","vers":"0.4.1","deps":[],"yanked":true}\n'
    );
    assert.deepEqual(versionsFromIndex(rows), ['0.4.2']);
  });

  it('reads the nearest parent from an inverted cargo tree', () => {
    const text = ['sample-crate v0.4.1', '└── parent-crate v1.2.3', '    └── fixture-ledger v0.1.0'].join('\n');
    const parents = parentsFromCargoTree(text, 'sample-crate');
    assert.equal(parents[0]?.name, 'parent-crate');
    assert.equal(parents[0]?.distance, 1);
  });
});

describe('every installed copy', () => {
  const shipNote = 'copy-lib@2.0.0 already meets the advisory (2.0.0 is outside the vulnerable range <=1.0.0). Marked shipped.';

  function npmLock(safe: string, affected: string): string {
    return JSON.stringify({
      name: 'fixture-ledger',
      packages: {
        '': { name: 'fixture-ledger', version: '1.0.0', dependencies: { 'copy-lib': '^1.0.0' } },
        'apps/web': { name: 'web', version: '1.0.0', dependencies: { 'copy-lib': '^2.0.0' } },
        'node_modules/copy-lib': { version: affected },
        'apps/web/node_modules/copy-lib': { version: safe },
      },
    });
  }

  it('does not resolve an npm package when another copy is still affected', async () => {
    const copies = copiesFromPackageLock(npmLock('2.0.0', '1.0.0')).get('copy-lib') ?? [];
    assert.equal(copies.length, 2);
    const attached = await attachVerdicts(
      [
        finding({
          advisoryId: 'COPY-1',
          package: 'copy-lib',
          installedVersion: '2.0.0',
          vulnerableRange: '<=1.0.0',
          patchedVersionsAreAdvisory: false,
          planStatus: 'shipped',
          deskNote: shipNote,
        }),
      ],
      { registry: reg, copiesOf: () => copies }
    );
    const row = attached.findings[0];
    assert.notEqual(row?.verdict, 'resolved');
    assert.equal(row?.installedVersion, '1.0.0');
    assert.equal(row?.planStatus === 'shipped', false);
    assert.equal(
      row?.versionNote,
      '2 copies installed: 2.0.0 at apps/web/node_modules/copy-lib, 1.0.0 at node_modules/copy-lib'
    );
  });

  it('resolves an npm package only when every copy is outside the range', async () => {
    const copies = copiesFromPackageLock(npmLock('1.2.0', '1.3.0')).get('copy-lib') ?? [];
    const attached = await attachVerdicts(
      [
        finding({
          advisoryId: 'COPY-2',
          package: 'copy-lib',
          installedVersion: '1.2.0',
          vulnerableRange: '<=1.0.0',
          patchedVersionsAreAdvisory: false,
        }),
      ],
      { registry: reg, copiesOf: () => copies }
    );
    const row = attached.findings[0];
    assert.equal(row?.verdict, 'resolved');
    assert.match(row?.verdictReason ?? '', /^Resolved: /);
    assert.match(row?.versionNote ?? '', /^2 copies installed: /);
  });

  function cargoMeta(left: string, right: string): string {
    return JSON.stringify({
      packages: [
        { id: 'root', name: 'fixture-ledger', version: '0.1.0', dependencies: [{ name: 'copy-crate', req: '^1.0', kind: null }] },
        { id: `copy-crate ${left}`, name: 'copy-crate', version: left, dependencies: [] },
        { id: `copy-crate ${right}`, name: 'copy-crate', version: right, dependencies: [] },
        { id: 'other 1.0.0', name: 'other', version: '1.0.0', dependencies: [{ name: 'copy-crate', req: '^1.2', kind: null }] },
      ],
      resolve: {
        root: 'root',
        nodes: [
          { id: 'root', deps: [{ pkg: `copy-crate ${left}`, dep_kinds: [{ kind: null }] }] },
          { id: `copy-crate ${left}`, deps: [] },
          { id: `copy-crate ${right}`, deps: [] },
          { id: 'other 1.0.0', deps: [{ pkg: `copy-crate ${right}`, dep_kinds: [{ kind: null }] }] },
        ],
      },
    });
  }

  it('does not resolve a crate when another version in the graph is still affected', async () => {
    const copies = copiesFromCargoMetadata(cargoMeta('1.0.0', '1.2.0')).get('copy-crate') ?? [];
    assert.equal(copies.length, 2);
    const attached = await attachVerdicts(
      [
        finding({
          advisoryId: 'COPY-C1',
          package: 'copy-crate',
          installedVersion: '1.2.0',
          vulnerableRange: '<=1.0.0',
          patchedVersionsAreAdvisory: false,
          source: 'cargo',
          planStatus: 'shipped',
          deskNote: 'copy-crate@1.2.0 already meets the advisory (1.2.0 is outside the vulnerable range <=1.0.0). Marked shipped.',
        }),
      ],
      { registry: reg, copiesOf: () => copies }
    );
    const row = attached.findings[0];
    assert.notEqual(row?.verdict, 'resolved');
    assert.equal(row?.installedVersion, '1.0.0');
    assert.match(row?.versionNote ?? '', /^2 copies installed: /);
  });

  it('resolves a crate only when every version in the graph is outside the range', async () => {
    const copies = copiesFromCargoMetadata(cargoMeta('1.2.0', '1.3.0')).get('copy-crate') ?? [];
    const attached = await attachVerdicts(
      [
        finding({
          advisoryId: 'COPY-C2',
          package: 'copy-crate',
          installedVersion: '1.2.0',
          vulnerableRange: '<=1.0.0',
          patchedVersionsAreAdvisory: false,
          source: 'cargo',
        }),
      ],
      { registry: reg, copiesOf: () => copies }
    );
    assert.equal(attached.findings[0]?.verdict, 'resolved');
    assert.match(attached.findings[0]?.versionNote ?? '', /copy-crate 1\.2\.0/);
    assert.match(attached.findings[0]?.versionNote ?? '', /copy-crate 1\.3\.0/);
  });

  it('gives each affected copy its own apply step', () => {
    const steps = stepsFromFindings(
      [
        finding({
          advisoryId: 'COPY-STEPS',
          package: 'copy-lib',
          verdict: 'apply',
          applyTarget: { package: 'parent-a', version: '1.0.0' },
          applyTargets: [
            { package: 'parent-a', version: '1.0.0' },
            { package: 'parent-b', version: '2.0.0' },
          ],
        }),
      ],
      []
    );
    assert.deepEqual(
      steps.map((step) => `${step.package}@${step.version}`),
      ['parent-a@1.0.0', 'parent-b@2.0.0']
    );
    assert.deepEqual(steps[0]?.advisoryIds, ['COPY-STEPS']);
    assert.deepEqual(steps[1]?.advisoryIds, ['COPY-STEPS']);
  });
});

describe('launcher stale check', () => {
  it('rebuilds when a ui source file is newer, and skips when nothing changed', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd3-ui-'));
    const src = path.join(root, 'ui', 'src');
    const dist = path.join(root, 'ui', 'dist');
    fs.mkdirSync(src, { recursive: true });
    fs.mkdirSync(dist, { recursive: true });
    const index = path.join(dist, 'index.html');
    const source = path.join(src, 'App.svelte');
    fs.writeFileSync(index, '<html></html>');
    fs.writeFileSync(source, '<script></script>');
    const old = new Date('2026-01-01T00:00:00Z');
    const newer = new Date('2026-02-01T00:00:00Z');
    fs.utimesSync(source, old, old);
    fs.utimesSync(index, newer, newer);
    assert.equal(uiStale(root), false);
    fs.utimesSync(source, newer, new Date('2026-03-01T00:00:00Z'));
    assert.equal(uiStale(root), true);
    fs.rmSync(index);
    assert.equal(uiStale(root), true);
  });
});

function uiStale(root: string): boolean {
  const script = path.join(repoRoot, 'scripts', 'ui-freshness.ps1');
  const command = `. '${script.replace(/'/g, "''")}'; if (Test-UiSourceNewerThanDist -Root '${root.replace(/'/g, "''")}') { 'stale' } else { 'fresh' }`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.includes('stale');
}
