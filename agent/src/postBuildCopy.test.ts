import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { applyPostBuildCopies, postBuildCopyPreview } from './postBuildCopy.ts';
import type { ProgramConfig } from './types.ts';

function fixture(root: string, copies: ProgramConfig['postBuildCopies']): ProgramConfig {
  return {
    id: 'fixture',
    name: 'Fixture',
    kind: 'other',
    enabled: true,
    roots: { cargo: root },
    postBuildCopies: copies,
  };
}

function stopHolder(holder: ChildProcess): void {
  if (holder.exitCode !== null || !holder.pid) return;
  try {
    execFileSync('taskkill', ['/pid', String(holder.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } catch {
    /* already gone */
  }
}

describe('post-build copies', () => {
  it('copies a configured file after a successful build and skips a failed one', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-copy-'));
    const source = path.join(root, 'target', 'release', 'tool.exe');
    const dest = path.join(root, 'out', 'tool.exe');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, 'new-bytes');
    const program = fixture(root, [{ from: 'cargo:target/release/tool.exe', to: dest }]);

    const failed = applyPostBuildCopies(program, false);
    assert.match(failed.detail, /build failed; post-build copies skipped/);
    assert.match(failed.detail, /cargo:target\/release\/tool.exe/);
    assert.equal(failed.detail.includes('build:beta'), false);
    assert.equal(fs.existsSync(dest), false);

    const copied = applyPostBuildCopies(program, true);
    assert.equal(copied.ok, true);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'new-bytes');
    assert.equal(fs.existsSync(`${dest}.sd-copying`), false);

    const preview = postBuildCopyPreview(program);
    assert.match(preview, /would copy cargo:target\/release\/tool.exe -> /);
    assert.equal(preview.includes('build:beta'), false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('copies nothing when the program has no postBuildCopies field', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-none-'));
    const dest = path.join(root, 'out', 'tool.exe');
    const program = fixture(root, undefined);
    const result = applyPostBuildCopies(program, true);
    assert.equal(result.detail, 'no post-build copies');
    assert.equal(postBuildCopyPreview(program), 'no post-build copies');
    assert.equal(fs.existsSync(dest), false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('skips with a message when the destination is in use', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-busy-'));
    const source = path.join(root, 'target', 'release', 'tool.exe');
    const dest = path.join(root, 'out', 'tool.exe');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(source, 'new-bytes');
    fs.writeFileSync(dest, 'old-bytes');
    const program = fixture(root, [{ from: 'cargo:target/release/tool.exe', to: dest }]);
    const quoted = dest.replace(/'/g, "''");
    const holder = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$f = [System.IO.File]::Open('${quoted}', 'Open', 'Read', 'None'); Write-Output 'held'; Start-Sleep -Seconds 30; $f.Close()`,
      ],
      { windowsHide: true },
    );
    const held = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('file lock did not start')), 8000);
      holder.stdout?.on('data', (chunk) => {
        if (String(chunk).includes('held')) {
          clearTimeout(timer);
          resolve();
        }
      });
      holder.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`file lock exited ${code}`));
      });
    });
    try {
      await held;
      const result = applyPostBuildCopies(program, true);
      assert.equal(result.ok, true, result.detail);
      assert.match(result.detail, /destination is in use/);
      assert.equal(result.detail.includes('build:beta'), false);
      stopHolder(holder);
      assert.equal(fs.readFileSync(dest, 'utf8'), 'old-bytes');
    } finally {
      stopHolder(holder);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
