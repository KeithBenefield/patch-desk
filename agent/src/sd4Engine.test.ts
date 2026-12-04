import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { dedupeDecision, classifyDedupe, dedupeLabel } from './dedupeMajor.ts';
import { runCargoGate, runNpmGate } from './gates.ts';
import { removalNotes } from './removedNote.ts';
import { isVerdictRefresh, judgeRefresh, refreshCommand } from './refreshStep.ts';
import { compareVersions, versionSatisfiesRange } from './semverRange.ts';
import { decideApply, parseNpmAuditJson } from './semverGuard.ts';
import type { Finding } from './types.ts';
import { attachVerdicts } from './verdictScan.ts';
import { computeVerdict, lowestFixedVersion, type VerdictFacts, type VersionList } from './verdict.ts';

function versions(list: string[]): VersionList {
  return { ok: true, versions: list };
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

function finding(partial: Partial<Finding> & Pick<Finding, 'advisoryId' | 'package'>): Finding {
  return {
    title: partial.package,
    severity: 'high',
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

const VITE_RANGE = '<=6.4.3 || >=8.0.0 <=8.1.5';
const VITE_PUBLISHED = ['6.4.3', '6.4.4', '8.1.5', '8.1.6', '8.3.8'];

function viteAudit(): string {
  const via = [];
  for (let n = 1; n <= 5; n++) {
    const id = `GHSA-vite-000${n}-000${n}`;
    const url = `https://github.com/advisories/${id}`;
    via.push({ source: n, name: 'vite', title: `vite ${n}`, severity: 'high', url, range: '<=6.4.3' });
    via.push({
      source: n + 100,
      name: 'vite',
      title: `vite ${n}`,
      severity: 'high',
      url,
      range: '>=8.0.0 <=8.1.5',
    });
  }
  return JSON.stringify({
    vulnerabilities: {
      vite: { name: 'vite', severity: 'high', range: VITE_RANGE, via },
    },
  });
}

describe('vite multi-range', () => {
  it('keeps one finding per GHSA and a fix on each copy major', async () => {
    const rows = parseNpmAuditJson(viteAudit());
    assert.equal(rows.length, 5);
    for (const row of rows) {
      assert.equal(row.package, 'vite');
      assert.match(row.vulnerableRange ?? '', /<=6\.4\.3/);
      assert.match(row.vulnerableRange ?? '', />=8\.0\.0 <=8\.1\.5/);
    }
    assert.equal(
      lowestFixedVersion({
        patchedVersions: null,
        vulnerableRange: VITE_RANGE,
        patchedVersionsAreAdvisory: false,
        installed: '6.4.3',
        published: VITE_PUBLISHED,
      }),
      '6.4.4'
    );
    const eight = lowestFixedVersion({
      patchedVersions: null,
      vulnerableRange: VITE_RANGE,
      patchedVersionsAreAdvisory: false,
      installed: '8.1.5',
      published: VITE_PUBLISHED,
    });
    assert.match(eight ?? '', /^8\./);
    assert.notEqual(eight, '6.4.4');

    const attached = await attachVerdicts(
      rows.map((row) =>
        finding({
          advisoryId: row.advisoryId,
          package: 'vite',
          vulnerableRange: row.vulnerableRange,
          patchedVersionsAreAdvisory: false,
          installedVersion: '6.4.3',
        })
      ),
      {
        npmCopies: new Map([
          [
            'vite',
            [
              { version: '6.4.3', path: 'node_modules/vite', direct: true, parents: [] },
              { version: '8.1.5', path: 'apps/desktop/node_modules/vite', direct: true, parents: [] },
            ],
          ],
        ]),
        directs: new Set(['vite']),
        registry: {
          async versionsOf() {
            return versions(VITE_PUBLISHED);
          },
          async requirement() {
            return null;
          },
        },
      }
    );
    assert.equal(attached.findings.length, 5);
    for (const row of attached.findings) {
      assert.notEqual(row.verdict, 'resolved');
      assert.match(row.versionNote ?? '', /6\.4\.3/);
      assert.match(row.versionNote ?? '', /8\.1\.5/);
      const targets = (row.applyTargets ?? []).map((t) => t.version);
      assert.ok(targets.some((v) => v.startsWith('6.4.')));
      assert.ok(targets.some((v) => v.startsWith('8.')));
    }
  });
});

describe('one advisory, two packages', () => {
  it('keeps both findings', () => {
    const raw = JSON.stringify({
      vulnerabilities: {
        left: {
          name: 'left',
          severity: 'medium',
          via: [
            {
              source: 1,
              name: 'left',
              title: 'shared',
              url: 'https://github.com/advisories/GHSA-same-same-same',
              range: '<1.2.0',
            },
          ],
        },
        right: {
          name: 'right',
          severity: 'medium',
          via: [
            {
              source: 2,
              name: 'right',
              title: 'shared',
              url: 'https://github.com/advisories/GHSA-same-same-same',
              range: '<2.1.0',
            },
          ],
        },
      },
    });
    const rows = parseNpmAuditJson(raw);
    assert.deepEqual(
      rows.map((row) => row.package).sort(),
      ['left', 'right']
    );
    assert.equal(new Set(rows.map((row) => row.advisoryId)).size, 1);
  });
});

describe('hyphen ranges', () => {
  const range = '5.0.0-beta.1 - 5.0.2';

  it('counts both ends inside and the neighbors outside', () => {
    assert.equal(versionSatisfiesRange('5.0.0-beta.1', range), true);
    assert.equal(versionSatisfiesRange('5.0.1', range), true);
    assert.equal(versionSatisfiesRange('5.0.2', range), true);
    assert.equal(versionSatisfiesRange('5.0.3', range), false);
    assert.equal(versionSatisfiesRange('4.9.9', range), false);
  });

  it('does not call an installed version inside the hyphen Resolved', () => {
    const row = computeVerdict(
      'vitest',
      facts({
        installed: '5.0.1',
        vulnerableRange: range,
        patchedVersions: null,
        patchedVersionsAreAdvisory: false,
        registry: versions(['5.0.1', '5.0.2', '5.0.3', '5.1.0']),
      })
    );
    assert.notEqual(row.verdict, 'resolved');
    assert.equal(row.verdict, 'apply');
    assert.match(row.verdictReason, /^Apply: update vitest to 5\.1\.0$/);
  });
});

describe('range parser', () => {
  it('reads or, and, caret, tilde, wildcards, and prerelease order', () => {
    assert.equal(versionSatisfiesRange('1.0.0', '>=2.0.0 || <1.5.0'), true);
    assert.equal(versionSatisfiesRange('1.2.3', '>=1.2.0 <2.0.0'), true);
    assert.equal(versionSatisfiesRange('2.0.0', '>=1.2.0 <2.0.0'), false);
    assert.equal(versionSatisfiesRange('1.2.3', '>=1.2.0, <2.0.0'), true);
    assert.equal(versionSatisfiesRange('0.2.3', '^0.2.3'), true);
    assert.equal(versionSatisfiesRange('0.2.9', '^0.2.3'), true);
    assert.equal(versionSatisfiesRange('0.3.0', '^0.2.3'), false);
    assert.equal(versionSatisfiesRange('1.2.0', '~1.2'), true);
    assert.equal(versionSatisfiesRange('1.2.9', '~1.2'), true);
    assert.equal(versionSatisfiesRange('1.3.0', '~1.2'), false);
    assert.equal(versionSatisfiesRange('8.1.0', '8.x'), true);
    assert.equal(versionSatisfiesRange('9.0.0', '8.x'), false);
    assert.equal(versionSatisfiesRange('5.0.0-beta.1', '*'), true);
    assert.ok(compareVersions('5.0.0-beta.1', '5.0.0-rc.2') < 0);
    assert.ok(compareVersions('5.0.0-rc.2', '5.0.0') < 0);
  });

  it('refuses an unreadable range instead of Resolved or Apply', () => {
    const row = computeVerdict(
      'sample',
      facts({
        installed: '1.2.3',
        vulnerableRange: 'not a range',
        registry: versions(['1.2.3', '1.2.4']),
      })
    );
    assert.equal(row.verdict, 'no_fix_yet');
    assert.equal(row.verdictReason, "Can't read the advisory range not a range; check by hand");
    assert.equal(row.applyTarget, null);
    const decision = decideApply({
      packageName: 'sample',
      installed: '1.2.3',
      patchedVersions: null,
      vulnerableRange: 'not a range',
      proposedVersion: '1.2.4',
    });
    assert.equal(decision.action, 'open-note');
  });
});

describe('parent escape', () => {
  const mockerRange = '>=5.0.0-beta.1 <5.0.3';
  const published = ['5.0.1', '5.0.2', '5.0.3', '5.1.0'];

  it('applies through vitest when a same-major release pins a safe child, and folds into that step', async () => {
    const registry = {
      async versionsOf(_eco: 'npm' | 'cargo', name: string) {
        if (name === 'vitest') return versions(['5.0.1', '5.0.2', '5.1.0']);
        if (name === '@vitest/mocker') return versions(published);
        return { ok: false as const };
      },
      async requirement(_eco: 'npm' | 'cargo', parent: string, version: string, child: string) {
        if (parent !== 'vitest' || child !== '@vitest/mocker') return null;
        return version === '5.1.0' ? '5.1.0' : '5.0.1';
      },
    };
    const attached = await attachVerdicts(
      [
        finding({
          advisoryId: 'NPM-vitest',
          package: 'vitest',
          installedVersion: '5.0.1',
          vulnerableRange: '5.0.0-beta.1 - 5.0.2',
          patchedVersionsAreAdvisory: false,
        }),
        finding({
          advisoryId: 'NPM-mocker',
          package: '@vitest/mocker',
          installedVersion: '5.0.1',
          vulnerableRange: mockerRange,
          patchedVersionsAreAdvisory: false,
        }),
      ],
      {
        npmCopies: new Map([
          ['vitest', [{ version: '5.0.1', path: 'node_modules/vitest', direct: true, parents: [] }]],
          [
            '@vitest/mocker',
            [
              {
                version: '5.0.1',
                path: 'node_modules/@vitest/mocker',
                direct: false,
                parents: [{ name: 'vitest', installed: '5.0.1', requirement: '5.0.1', distance: 1 }],
              },
            ],
          ],
        ]),
        directs: new Set(['vitest']),
        registry,
      }
    );
    const mocker = attached.findings.find((row) => row.package === '@vitest/mocker');
    assert.equal(mocker?.verdict, 'apply');
    assert.doesNotMatch(mocker?.verdictReason ?? '', /Waiting on vitest/);
    assert.match(mocker?.verdictReason ?? '', /Apply: update vitest to 5\.1\.0 \(brings @vitest\/mocker 5\.1\.0\)/);
    assert.equal(attached.applyOrder.steps.length, 1);
    assert.equal(attached.applyOrder.steps[0]?.package, 'vitest');
    assert.equal(attached.applyOrder.steps[0]?.version, '5.1.0');
  });

  it('waits when every same-major parent release pins an affected child', () => {
    const row = computeVerdict(
      '@vitest/mocker',
      facts({
        direct: false,
        installed: '5.0.1',
        vulnerableRange: mockerRange,
        patchedVersions: null,
        patchedVersionsAreAdvisory: false,
        registry: versions(published),
        parents: [
          {
            name: 'vitest',
            installed: '5.0.1',
            requirement: '5.0.1',
            newestSameMajor: '5.1.0',
            newestSameMajorRequirement: '5.0.1',
            sameMajorReleases: [
              { version: '5.1.0', requirement: '5.0.1' },
              { version: '5.0.2', requirement: '5.0.1' },
            ],
          },
        ],
      })
    );
    assert.equal(row.verdict, 'waiting_upstream');
    assert.equal(row.waitingOn, 'vitest');
    assert.match(row.verdictReason, /^Waiting on vitest/);
  });
});

describe('gate skips', () => {
  it('skips a missing test script and does not fail', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd4-gate-'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { build: 'node -e 0' } }));
    const calls: string[] = [];
    const gate = await runNpmGate(dir, async (command, args) => {
      calls.push([command, ...args].join(' '));
      return { code: 0, stdout: '', stderr: '' };
    }, (file) => fs.readFileSync(file, 'utf8'));
    assert.equal(gate.ok, true);
    assert.ok(gate.lines.includes('npm test: skipped (no test script)'));
    assert.equal(calls.includes('npm test'), false);
    assert.equal(gate.error, null);
  });

  it('skips a missing build script', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd4-gate-'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node -e 0' } }));
    const gate = await runNpmGate(dir, async () => ({ code: 0, stdout: '', stderr: '' }), (file) =>
      fs.readFileSync(file, 'utf8')
    );
    assert.equal(gate.ok, true);
    assert.ok(gate.lines.includes('npm run build: skipped (no build script)'));
    assert.ok(gate.lines.includes('npm test: ok'));
  });

  it('rolls back when an existing test script fails', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd4-gate-'));
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ scripts: { build: 'node -e 0', test: 'node -e 1' } })
    );
    const gate = await runNpmGate(dir, async (command, args) => {
      if (command === 'npm' && args[0] === 'test') return { code: 1, stdout: '', stderr: 'boom' };
      return { code: 0, stdout: '', stderr: '' };
    }, (file) => fs.readFileSync(file, 'utf8'));
    assert.equal(gate.ok, false);
    assert.match(gate.error ?? '', /npm test failed/);
  });

  it('skips cargo test when the root has no lib target', async () => {
    const calls: string[] = [];
    const metadata = JSON.stringify({
      resolve: { root: 'root' },
      packages: [{ id: 'root', name: 'fixture', version: '0.1.0', targets: [{ kind: ['bin'] }] }],
    });
    const gate = await runCargoGate('C:\\fixture', async (command, args) => {
      calls.push([command, ...args].join(' '));
      if (args[0] === 'metadata') return { code: 0, stdout: metadata, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    });
    assert.equal(gate.ok, true);
    assert.ok(gate.lines.includes('cargo test: skipped (no lib target)'));
    assert.equal(calls.some((line) => line.includes('test')), false);
  });
});

describe('refresh step', () => {
  it('sends a lockfile refresh to the refresh command, not the parent-fix note', () => {
    assert.equal(isVerdictRefresh({ verdictDriven: true, installed: '5.0.1', targetVersion: '5.0.1' }), true);
    const legacy = decideApply({
      packageName: '@vitest/mocker',
      installed: '5.0.1',
      patchedVersions: null,
      fixPackage: 'vite',
      blockReason: 'transitive',
    });
    assert.equal(legacy.action, 'open-note');
    const cmd = refreshCommand('npm', 'vitest', ['@vitest/mocker', 'vite']);
    assert.equal(cmd.command, 'npm');
    assert.ok(cmd.args.includes('vitest'));
    assert.ok(cmd.args.includes('@vitest/mocker'));
    assert.ok(cmd.args.includes('vite'));
    assert.equal(cmd.args.includes('--no-save'), false);
    const cargo = refreshCommand('cargo', 'parent-crate', ['child-crate']);
    assert.deepEqual(cargo.args, ['update', '-p', 'parent-crate', '-p', 'child-crate']);
  });

  it('stops Apply all when the lockfile does not change', () => {
    const judged = judgeRefresh({
      packageName: 'vitest',
      packageJsonChanged: false,
      lockChanged: false,
      cleared: false,
    });
    assert.equal(judged.message, 'no change: refresh didn\'t move vitest');
    assert.equal(judged.stop, true);
    assert.equal(judged.status, 'unchanged');
    assert.notEqual(judged.status, 'skipped');
  });

  it('rolls back when package.json changes', () => {
    const judged = judgeRefresh({
      packageName: 'vitest',
      packageJsonChanged: true,
      lockChanged: true,
      cleared: true,
    });
    assert.equal(judged.rollback, true);
    assert.equal(judged.status, 'failed');
    assert.equal(judged.message, 'refresh changed package.json; rolled back');
  });
});

describe('dedupe major', () => {
  const before = [
    {
      package: 'vite',
      version: '6.4.3',
      path: 'node_modules/vite',
      dependents: [{ requirement: '^6.0.0 || ^8.0.0' }],
    },
    { package: 'vite', version: '8.1.5', path: 'apps/desktop/node_modules/vite', dependents: [] },
  ];
  const after = [
    { package: 'vite', version: '8.3.8', path: 'node_modules/vite', dependents: [] },
    { package: 'vite', version: '8.1.5', path: 'apps/desktop/node_modules/vite', dependents: [] },
  ];

  it('allows the move only when a manual confirm listed it', () => {
    const move = classifyDedupe(before, after);
    assert.equal(move.kind, 'dedupe');
    if (move.kind !== 'dedupe') return;
    assert.equal(move.label, dedupeLabel('vite', '8.3.8'));
    const allowed = dedupeDecision(move, true, [move.label]);
    assert.equal(allowed.rollback, null);
    assert.match(allowed.note, /dedupe into existing vite 8\.x/);
    const autopatch = dedupeDecision(move, false, [move.label]);
    assert.equal(autopatch.rollback, 'major for this copy; confirm by hand');
    const unlisted = dedupeDecision(move, true, []);
    assert.equal(unlisted.rollback, 'major for this copy; confirm by hand');
  });

  it('blocks a new major that is not already installed', () => {
    const move = classifyDedupe(before, [
      { package: 'vite', version: '9.0.0', path: 'node_modules/vite', dependents: [] },
      { package: 'vite', version: '8.1.5', path: 'apps/desktop/node_modules/vite', dependents: [] },
    ]);
    assert.equal(move.kind, 'block');
    const decision = dedupeDecision(move, true, []);
    assert.match(decision.rollback ?? '', /blocked \(major\)/);
  });
});

describe('removed package note', () => {
  it('warns when a config file still names a package that left the lockfile', () => {
    const notes = removalNotes(['esbuild'], [{ file: 'vite.config.ts', text: "minify: 'esbuild'" }]);
    assert.deepEqual(notes, ['esbuild was removed; vite.config.ts still mentions it']);
  });
});
