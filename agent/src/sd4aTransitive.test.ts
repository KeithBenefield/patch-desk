import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyMoves, decideMoves } from './dedupeMajor.ts';
import { PREVIEW_FAILED, PREVIEW_TOUCHED_APP, previewNpmStep, withPreviewFlags, npmInstallArgs } from './previewStep.ts';
import { selectLastApply } from './stepResult.ts';
import { lastApplyBanner, stepResultLine } from '../../ui/src/lib/stepResult.ts';

const LABEL = 'major for a dependency of vite (@oxc-project/types 0.139.0 → 0.156.0, required by vite 8.3.8)';

function lock(packages: Record<string, unknown>): string {
  return JSON.stringify({ name: 'fixture', packages });
}

const before = lock({
  '': { devDependencies: { vite: '^8.1.5' } },
  'node_modules/vite': { name: 'vite', version: '8.1.5', dependencies: { rolldown: '~1.1.5' } },
  'node_modules/rolldown': { name: 'rolldown', version: '1.1.5', dependencies: { '@oxc-project/types': '=0.139.0' } },
  'node_modules/@oxc-project/types': { name: '@oxc-project/types', version: '0.139.0' },
});

const after = lock({
  '': { devDependencies: { vite: '^8.1.5' } },
  'node_modules/vite': { name: 'vite', version: '8.3.8', dependencies: { rolldown: '~1.1.5' } },
  'node_modules/rolldown': { name: 'rolldown', version: '1.2.0', dependencies: { '@oxc-project/types': '=0.156.0' } },
  'node_modules/@oxc-project/types': { name: '@oxc-project/types', version: '0.156.0' },
});

function classify(extra: Partial<Parameters<typeof classifyMoves>[0]> = {}) {
  return classifyMoves({
    beforeLock: before,
    afterLock: after,
    target: 'vite',
    targetVersion: '8.3.8',
    packageJsonChanged: false,
    directDependencies: ['vite'],
    ...extra,
  });
}

describe('dependency move', () => {
  it('labels the oxc types move and keeps it only when the confirm listed it', () => {
    const moves = classify();
    assert.equal(moves.length, 1);
    assert.equal(moves[0]?.kind, 'dependency');
    assert.equal(moves[0]?.label, LABEL);
    assert.equal(moves[0]?.requirer, 'rolldown');
    const kept = decideMoves(moves, true, [LABEL]);
    assert.equal(kept.rollback, null);
    assert.deepEqual(kept.notes, [LABEL]);
    const missed = decideMoves(moves, true, []);
    assert.match(missed.rollback ?? '', /^major for a dependency; confirm by hand /);
    assert.match(missed.rollback ?? '', /@oxc-project\/types 0\.139\.0 → 0\.156\.0/);
  });

  it('never keeps the move for autopatch or a scheduled run', () => {
    const moves = classify();
    for (const manual of [false]) {
      const decision = decideMoves(moves, manual, [LABEL]);
      assert.match(decision.rollback ?? '', /major for a dependency; confirm by hand/);
    }
  });

  it('blocks a requirer outside the target subtree', () => {
    const outside = lock({
      '': { devDependencies: { vite: '^8.1.5', other: '1.0.0' } },
      'node_modules/vite': { name: 'vite', version: '8.3.8', dependencies: { rolldown: '~1.1.5' } },
      'node_modules/rolldown': { name: 'rolldown', version: '1.2.0', dependencies: { '@oxc-project/types': '=0.156.0' } },
      'node_modules/@oxc-project/types': { name: '@oxc-project/types', version: '0.156.0' },
      'node_modules/other': { name: 'other', version: '1.0.0', dependencies: { '@oxc-project/types': '=0.156.0' } },
    });
    const moves = classify({ afterLock: outside, directDependencies: ['vite', 'other'] });
    assert.ok(moves.some((move) => move.kind === 'block'));
    assert.match(decideMoves(moves, true, [LABEL]).rollback ?? '', /blocked \(major\)/);
  });

  it('blocks a moved package that is a direct dependency', () => {
    const moves = classify({ directDependencies: ['vite', '@oxc-project/types'] });
    assert.equal(moves[0]?.kind, 'block');
  });

  it('blocks when package.json bytes changed', () => {
    const moves = classify({ packageJsonChanged: true });
    assert.equal(moves[0]?.kind, 'block');
  });

  it('blocks when a dependent in the chain moved major and does not qualify', () => {
    const jumped = lock({
      '': { devDependencies: { vite: '^8.1.5' } },
      'node_modules/vite': { name: 'vite', version: '8.3.8', dependencies: { rolldown: '~1.1.5' } },
      'node_modules/rolldown': { name: 'rolldown', version: '2.0.0', dependencies: { '@oxc-project/types': '=0.156.0' } },
      'node_modules/@oxc-project/types': { name: '@oxc-project/types', version: '0.156.0' },
    });
    const moves = classify({ afterLock: jumped });
    assert.ok(moves.some((move) => move.package === 'rolldown' && move.kind === 'block'));
    assert.ok(moves.some((move) => move.package === '@oxc-project/types' && move.kind === 'block'));
    assert.match(decideMoves(moves, true, []).rollback ?? '', /blocked \(major\)/);
  });
});

describe('preview', () => {
  function fixtureRoot(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd4a-app-'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'app', workspaces: ['apps/*'] }));
    fs.writeFileSync(path.join(root, 'package-lock.json'), before);
    fs.mkdirSync(path.join(root, 'apps', 'web'), { recursive: true });
    fs.writeFileSync(path.join(root, 'apps', 'web', 'package.json'), JSON.stringify({ name: 'web' }));
    return root;
  }

  it('copies workspace package.json, passes the preview flags, and deletes the folder', async () => {
    const root = fixtureRoot();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd4a-temp-'));
    let cwd = '';
    const result = await previewNpmStep({
      npmRoot: root,
      programId: 'fixture',
      target: 'vite',
      version: '8.3.8',
      refresh: false,
      children: [],
      tempRoot,
      run: async (_command, args, dir) => {
        cwd = dir;
        assert.equal(fs.existsSync(path.join(dir, 'apps', 'web', 'package.json')), true);
        assert.ok(args.includes('--package-lock-only'));
        assert.ok(args.includes('--ignore-scripts'));
        assert.deepEqual(withPreviewFlags(npmInstallArgs('vite', '8.3.8')).filter((arg) => arg.startsWith('--')), [
          '--no-fund',
          '--no-audit',
          '--package-lock-only',
          '--ignore-scripts',
        ]);
        assert.equal(withPreviewFlags(npmInstallArgs('vite', '8.3.8')).includes('--no-save'), false);
        fs.writeFileSync(path.join(dir, 'package-lock.json'), after);
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(result.ok, true);
    if (result.ok) assert.ok(result.labels.includes(LABEL));
    assert.equal(fs.existsSync(cwd), false);
  });

  it('deletes the folder and says it could not preview when npm fails or times out', async () => {
    for (const code of [1, null]) {
      const root = fixtureRoot();
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd4a-temp-'));
      let cwd = '';
      const result = await previewNpmStep({
        npmRoot: root,
        programId: 'fixture',
        target: 'vite',
        version: '8.3.8',
        refresh: false,
        children: [],
        tempRoot,
        run: async (_command, _args, dir) => {
          cwd = dir;
          return { code, stdout: '', stderr: 'timed out' };
        },
      });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.line, PREVIEW_FAILED);
      assert.equal(fs.existsSync(cwd), false);
    }
  });

  it('fails loudly when the app package.json changes during the preview', async () => {
    const root = fixtureRoot();
    const result = await previewNpmStep({
      npmRoot: root,
      programId: 'fixture',
      target: 'vite',
      version: '8.3.8',
      refresh: false,
      children: [],
      run: async () => {
        fs.writeFileSync(path.join(root, 'package.json'), '{"name":"changed"}');
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.line, PREVIEW_TOUCHED_APP);
  });
});

describe('real App Beta lock shape', () => {
  const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

  it('classifies the oxc types move inside vite as a dependency', () => {
    const moves = classifyMoves({
      beforeLock: fs.readFileSync(path.join(fixtureDir, 'vite-before.json'), 'utf8'),
      afterLock: fs.readFileSync(path.join(fixtureDir, 'vite-after.json'), 'utf8'),
      target: 'vite',
      targetVersion: '8.3.8',
      packageJsonChanged: false,
      directDependencies: ['vite'],
    });
    assert.equal(moves.length, 1);
    assert.equal(moves[0]?.kind, 'dependency');
    assert.equal(moves[0]?.label, LABEL);
    assert.equal(moves[0]?.requirer, 'rolldown');
  });
});

describe('blocked preview', () => {
  it('returns a blocked move instead of dropping it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd4a-block-'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'app', devDependencies: { vite: '^8.1.5' } }));
    fs.writeFileSync(path.join(root, 'package-lock.json'), before);
    const outside = JSON.parse(after) as { packages: Record<string, { dependencies?: Record<string, string> }> };
    outside.packages['node_modules/other'] = {
      dependencies: { '@oxc-project/types': '=0.156.0' },
    };
    const result = await previewNpmStep({
      npmRoot: root,
      programId: 'fixture',
      target: 'vite',
      version: '8.3.8',
      refresh: false,
      children: [],
      run: async (_command, _args, dir) => {
        fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(outside));
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.labels.includes(LABEL), false);
      assert.equal(result.blocked.length, 1);
      assert.match(result.blocked[0] ?? '', /^blocked \(major\): @oxc-project\/types 0\.139\.0 → 0\.156\.0/);
    }
  });
});

describe('card results', () => {
  const job = {
    finishedAt: '2026-11-19T19:21:15.859Z',
    programs: [
      {
        programId: 'app-beta',
        packages: [
          {
            package: 'vite',
            status: 'failed',
            message:
              'rolled back: blocked (major): @oxc-project/types 0.139.0 → 0.156.0 changes the major version.',
            versionBefore: '8.1.5',
            versionAfter: '8.1.5',
          },
        ],
      },
    ],
  };

  it('shows a rollback after reload and clears it after the next scan', () => {
    const visible = selectLastApply([job], 'app-beta', '2026-11-19T19:00:00.000Z');
    assert.ok(visible);
    const row = visible?.programs[0]?.packages[0];
    assert.ok(row);
    assert.equal(
      stepResultLine(row!),
      'Rolled back: blocked (major): @oxc-project/types 0.139.0 → 0.156.0 changes the major version.'
    );
    assert.equal(selectLastApply([job], 'app-beta', '2026-11-19T19:30:00.000Z'), null);
    assert.equal(lastApplyBanner('1:21 PM', 0, 1), 'Last Apply 1:21 PM: 0 applied, 1 rolled back');
  });
});
