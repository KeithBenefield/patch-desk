import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { coreModeFor, detectCore, driftNote, parseCoreResult } from './myboundaryCore.ts';
import type { ProgramConfig } from './types.ts';

function programAt(dir: string | undefined): ProgramConfig {
  return {
    id: 'fixture',
    name: 'Fixture',
    kind: 'other',
    enabled: true,
    roots: dir ? { npm: dir } : {},
  };
}

describe('parseCoreResult', () => {
  it('reads the result line', () => {
    const parsed = parseCoreResult(
      'noise\nMYBOUNDARY_CORE_RESULT {"status":"behind","before":"0.1.0","after":"0.1.1","tag":"core-v0.1.1"}\n'
    );
    assert.equal(parsed.status, 'behind');
    assert.equal(parsed.before, '0.1.0');
    assert.equal(parsed.after, '0.1.1');
    assert.equal(parsed.tag, 'core-v0.1.1');
  });

  it('uses the last result line', () => {
    const parsed = parseCoreResult(
      'MYBOUNDARY_CORE_RESULT {"status":"error","before":"","after":"","tag":""}\nMYBOUNDARY_CORE_RESULT {"status":"unchanged","before":"0.1.1","after":"0.1.1","tag":"core-v0.1.1"}'
    );
    assert.equal(parsed.status, 'unchanged');
  });

  it('throws when the line is missing', () => {
    assert.throws(() => parseCoreResult('npm ok\n'), /missing MYBOUNDARY_CORE_RESULT/);
  });
});

describe('coreModeFor', () => {
  it('checks on a schedule and on any dry-run, and syncs manual and cli', () => {
    assert.equal(coreModeFor('schedule', false), 'check');
    assert.equal(coreModeFor('manual', true), 'check');
    assert.equal(coreModeFor('cli', true), 'check');
    assert.equal(coreModeFor('schedule', true), 'check');
    assert.equal(coreModeFor('manual', false), 'sync');
    assert.equal(coreModeFor('cli', false), 'sync');
  });
});

describe('driftNote', () => {
  it('treats CRLF and LF copies as the same script', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-drift-'));
    const app = path.join(root, 'app');
    const canonical = path.join(root, 'myboundary', 'tools', 'consumer', 'sync-myboundary-core.ps1');
    const local = path.join(app, 'scripts', 'sync-myboundary-core.ps1');
    try {
      fs.mkdirSync(path.dirname(canonical), { recursive: true });
      fs.mkdirSync(path.dirname(local), { recursive: true });
      const body = 'Write-Output "same"\n$ScriptVersion = 1\n';
      fs.writeFileSync(canonical, body.replace(/\n/g, '\r\n'));
      fs.writeFileSync(local, body);
      assert.equal(driftNote(app), '');
      fs.writeFileSync(local, body + 'extra\n');
      assert.equal(driftNote(app), 'sync script differs from canonical');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('detectCore', () => {
  it('classifies none, unmanaged, and managed from the files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-core-'));
    let devOnly: string | undefined;
    try {
      assert.equal(detectCore(programAt(undefined)), 'none');
      assert.equal(detectCore(programAt(root)), 'none');
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'app', dependencies: {} }));
      assert.equal(detectCore(programAt(root)), 'none');
      fs.writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify({ dependencies: { '@myboundary/core': 'file:vendor/myboundary-core-0.1.1.tgz' } })
      );
      assert.equal(detectCore(programAt(root)), 'unmanaged');
      fs.mkdirSync(path.join(root, 'scripts'));
      fs.writeFileSync(path.join(root, 'scripts', 'sync-myboundary-core.ps1'), '# canonical\n');
      assert.equal(detectCore(programAt(root)), 'managed');
      devOnly = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-core-dev-'));
      fs.writeFileSync(
        path.join(devOnly, 'package.json'),
        JSON.stringify({ devDependencies: { '@myboundary/core': 'file:vendor/myboundary-core-0.1.1.tgz' } })
      );
      fs.mkdirSync(path.join(devOnly, 'scripts'));
      fs.writeFileSync(path.join(devOnly, 'scripts', 'sync-myboundary-core.ps1'), '# canonical\n');
      assert.equal(detectCore(programAt(devOnly)), 'managed');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      if (devOnly) fs.rmSync(devOnly, { recursive: true, force: true });
    }
  });
});
