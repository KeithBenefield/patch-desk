import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { blockedEntriesFromFindings } from './blockedFixes.ts';
import { classifyDailyScan } from './dailyScanResult.ts';
import {
  applyGuardDecision,
  applyIsRefused,
  compareVersions,
  decideApply,
  isDowngrade,
  isMajorChange,
  parseNpmAuditJson,
} from './semverGuard.ts';
import { applyFindingMeta } from './urgency.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const installedOn20261117: Record<string, string> = {
  '@sveltejs/vite-plugin-svelte': '7.1.2',
  fdir: '6.5.0',
  tinyglobby: '0.2.17',
  picomatch: '4.0.7',
  vite: '8.3.5',
};

const nov17Audit = {
  vulnerabilities: {
    '@sveltejs/vite-plugin-svelte': {
      name: '@sveltejs/vite-plugin-svelte',
      severity: 'moderate',
      via: [
        {
          source: 11,
          name: '@sveltejs/vite-plugin-svelte',
          title: 'vite-plugin-svelte advisory',
          severity: 'moderate',
          range: '<5.1.1',
          url: 'https://github.com/advisories/GHSA-plugin-test',
        },
      ],
      range: '<5.1.1',
      fixAvailable: { name: '@sveltejs/vite-plugin-svelte', version: '5.1.1', isSemVerMajor: true },
    },
    fdir: {
      name: 'fdir',
      severity: 'high',
      via: ['picomatch'],
      range: '<=6.5.0',
      fixAvailable: { name: 'vite', version: '6.2.7', isSemVerMajor: true },
    },
    tinyglobby: {
      name: 'tinyglobby',
      severity: 'high',
      via: ['fdir'],
      range: '<=0.2.17',
      fixAvailable: { name: 'vite', version: '6.2.7', isSemVerMajor: true },
    },
    picomatch: {
      name: 'picomatch',
      severity: 'high',
      via: [
        {
          source: 2,
          name: 'picomatch',
          title: 'picomatch ReDoS',
          severity: 'high',
          range: '<=4.0.7',
          url: 'https://github.com/advisories/GHSA-test-0000-0001',
        },
      ],
      range: '<=4.0.7',
      fixAvailable: { name: 'vite', version: '6.2.7', isSemVerMajor: true },
    },
    vite: {
      name: 'vite',
      severity: 'high',
      via: [
        {
          source: 3,
          name: 'vite',
          title: 'vite advisory',
          severity: 'high',
          range: '>=6.0.0 <6.2.7 || >=8.0.0 <=8.3.5',
          url: 'https://github.com/advisories/GHSA-vite-test',
        },
      ],
      range: '>=6.0.0 <6.2.7 || >=8.0.0 <=8.3.5',
      fixAvailable: { name: 'vite', version: '6.2.7', isSemVerMajor: true },
    },
  },
};

function guardNpm(stdout: string, versions: Record<string, string>) {
  return parseNpmAuditJson(stdout).map((row) => {
    const finding = applyFindingMeta({
      ...row,
      installedVersion: versions[row.package] ?? null,
    });
    return applyGuardDecision(
      finding,
      decideApply({
        packageName: finding.package,
        installed: finding.installedVersion,
        patchedVersions: finding.patchedVersions,
        proposedVersion: finding.proposedVersion,
        blockReason: finding.blockReason,
        blockDetail: finding.blockDetail,
        fixPackage: finding.fixPackage,
        vulnerableRange: finding.vulnerableRange,
        patchedVersionsAreAdvisory: finding.patchedVersionsAreAdvisory,
      })
    );
  });
}

function guardOne<T extends Parameters<typeof applyFindingMeta>[0]>(base: T, override?: Parameters<typeof applyFindingMeta>[1]) {
  const finding = applyFindingMeta(base, override);
  return applyGuardDecision(
    finding,
    decideApply({
      packageName: finding.package,
      installed: finding.installedVersion,
      patchedVersions: finding.patchedVersions,
      proposedVersion: finding.proposedVersion,
      blockReason: finding.blockReason,
      blockDetail: finding.blockDetail,
      fixPackage: finding.fixPackage,
      vulnerableRange: finding.vulnerableRange,
      patchedVersionsAreAdvisory: finding.patchedVersionsAreAdvisory,
    })
  );
}

describe('already satisfied before the major guard', () => {
  it('ships vite-plugin-svelte 7.1.2 when the advisory is fixed below it, even if fixAvailable says 5.1.1', () => {
    const byAdvisory = decideApply({
      packageName: '@sveltejs/vite-plugin-svelte',
      installed: '7.1.2',
      patchedVersions: '>=5.1.1',
      proposedVersion: '5.1.1',
    });
    assert.equal(byAdvisory.action, 'skip-satisfied');
    assert.equal(isMajorChange('7.1.2', '5.1.1'), true);

    const guarded = guardNpm(JSON.stringify(nov17Audit), installedOn20261117);
    const plugin = guarded.find((row) => row.package === '@sveltejs/vite-plugin-svelte');
    assert.ok(plugin);
    assert.equal(plugin.planStatus, 'shipped');
    assert.equal(plugin.blockReason ?? null, null);
    assert.equal(plugin.proposedVersion ?? null, null);
    assert.equal(plugin.patchedVersions ?? null, null);
    assert.doesNotMatch(plugin.deskNote ?? '', /major/i);
  });

  it('does not treat fixAvailable.version as proof the advisory is already met', () => {
    const decision = decideApply({
      packageName: '@sveltejs/vite-plugin-svelte',
      installed: '7.1.2',
      patchedVersions: '>=5.1.1',
      patchedVersionsAreAdvisory: false,
      proposedVersion: '5.1.1',
    });
    assert.equal(decision.action, 'open-note');
    if (decision.action === 'open-note') assert.equal(decision.noteKind, 'downgrade');
  });
});

describe('parent fix version stays off the transitive package', () => {
  it('lists fdir 6.5.0 and tinyglobby 0.2.17 as Open and never stores 6.2.7', () => {
    const guarded = guardNpm(JSON.stringify(nov17Audit), installedOn20261117);
    for (const name of ['fdir', 'tinyglobby', 'picomatch']) {
      const row = guarded.find((item) => item.package === name);
      assert.ok(row, name);
      assert.equal(row.planStatus, 'open_with_note');
      assert.equal(row.blockReason ?? null, null);
      assert.equal(row.proposedVersion ?? null, null);
      assert.equal(row.patchedVersions ?? null, null);
      assert.equal(row.fixPackage, 'vite');
      assert.match(row.deskNote ?? '', new RegExp(`no fix version for ${name} itself; fix comes through vite`));
      assert.doesNotMatch(JSON.stringify(row), /6\.2\.7/);
    }
    for (const name of ['fdir', 'tinyglobby']) {
      const row = guarded.find((item) => item.package === name);
      assert.ok(row);
      assert.equal(applyIsRefused(row), true);
    }
  });
});

describe('downgrade guard', () => {
  it('leaves vite 8.3.5 offered 6.2.7 as Open and does not select it for Apply', () => {
    const guarded = guardNpm(JSON.stringify(nov17Audit), installedOn20261117);
    const vite = guarded.find((row) => row.package === 'vite');
    assert.ok(vite);
    assert.equal(vite.planStatus, 'open_with_note');
    assert.equal(vite.blockReason ?? null, null);
    assert.equal(vite.proposedVersion ?? null, null);
    assert.match(
      vite.deskNote ?? '',
      /only fix offered is a downgrade \(8\.3\.5 -> 6\.2\.7\); wait for a fix on the current major/
    );
    assert.equal(vite.proposedVersion ?? null, null);
    const forcedOpen = { ...vite, planStatus: 'open' as const, proposedVersion: '6.2.7', patchedVersions: '>=6.2.7' };
    assert.equal(applyIsRefused(forcedOpen), true);
  });

  it('keeps Accepted risk when that was already chosen', () => {
    const guarded = guardOne(
      {
        advisoryId: 'GHSA-vite-test',
        title: 'vite advisory',
        severity: 'high',
        package: 'vite',
        installedVersion: '8.3.5',
        patchedVersions: '>=6.2.7',
        patchedVersionsAreAdvisory: false,
        vulnerableRange: '>=8.0.0 <=8.3.5',
        url: null,
        source: 'npm',
        proposedVersion: '6.2.7',
      },
      { planStatus: 'accepted_risk' }
    );
    assert.equal(guarded.planStatus, 'accepted_risk');
    assert.match(guarded.deskNote ?? '', /downgrade/);
    assert.equal(guarded.blockReason ?? null, null);
  });
});

describe('real upgrades stay blocked and same-major patches stay allowed', () => {
  it('blocks 1.2.3 to 2.0.0 and allows 1.2.3 to 1.2.4', () => {
    const major = decideApply({
      packageName: 'left-pad',
      installed: '1.2.3',
      patchedVersions: '>=2.0.0',
      proposedVersion: '2.0.0',
    });
    assert.equal(major.action, 'block');
    if (major.action === 'block') assert.equal(major.reason, 'major');

    const patch = decideApply({
      packageName: 'left-pad',
      installed: '1.2.3',
      patchedVersions: '>=1.2.4',
      proposedVersion: '1.2.4',
    });
    assert.equal(patch.action, 'apply');
    assert.equal(patch.proposed, '1.2.4');

    const finding = guardOne({
      advisoryId: 'GHSA-left-pad',
      title: 'left-pad',
      severity: 'high',
      package: 'left-pad',
      installedVersion: '1.2.3',
      patchedVersions: '>=1.2.4',
      url: null,
      source: 'npm',
      proposedVersion: '1.2.4',
    });
    assert.equal(finding.planStatus, 'open');
    assert.equal(applyIsRefused(finding), false);
    assert.equal(finding.proposedVersion, '1.2.4');
  });

  it('still blocks a 0.x bump such as 0.32.1 to 0.33.0', () => {
    const decision = decideApply({
      packageName: 'quick-xml',
      installed: '0.32.1',
      patchedVersions: '>=0.33.0',
      proposedVersion: '0.33.0',
    });
    assert.equal(decision.action, 'block');
    if (decision.action === 'block') assert.equal(decision.reason, 'major');
  });
});

describe('0.x and prerelease compares', () => {
  it('orders 0.2.17 above 0.2.9 and a prerelease below its release', () => {
    assert.ok(compareVersions('0.2.17', '0.2.9') > 0);
    assert.ok(compareVersions('0.2.9', '0.2.17') < 0);
    assert.equal(isDowngrade('0.2.17', '0.2.9'), true);
    assert.equal(isMajorChange('0.2.17', '0.2.9'), false);
    assert.equal(isMajorChange('0.2.17', '0.3.0'), true);
    assert.ok(compareVersions('8.3.7-beta.1', '8.3.7') < 0);
    assert.ok(compareVersions('8.3.7', '8.3.7-beta.1') > 0);
    assert.ok(compareVersions('8.3.7-beta.1', '8.3.7-beta.2') < 0);
    assert.ok(compareVersions('8.3.7-beta.2', '8.3.7-beta.11') < 0);
    assert.equal(compareVersions('8.3.7+build.1', '8.3.7'), 0);

    const already = decideApply({
      packageName: 'tinyglobby',
      installed: '0.2.17',
      patchedVersions: '>=0.2.9',
      proposedVersion: '0.2.9',
    });
    assert.equal(already.action, 'skip-satisfied');

    const betaHeld = decideApply({
      packageName: 'vite',
      installed: '8.3.7-beta.1',
      patchedVersions: '>=8.3.7',
      proposedVersion: '8.3.7',
    });
    assert.equal(betaHeld.action, 'apply');
    assert.equal(betaHeld.proposed, '8.3.7');

    const betaDown = decideApply({
      packageName: 'vite',
      installed: '8.3.7',
      patchedVersions: '>=8.3.7-beta.1',
      patchedVersionsAreAdvisory: false,
      vulnerableRange: '>=8.3.7 <=8.3.7',
      proposedVersion: '8.3.7-beta.1',
    });
    assert.equal(betaDown.action, 'open-note');
    if (betaDown.action === 'open-note') assert.equal(betaDown.noteKind, 'downgrade');
  });
});

describe('2026-11-17 blocked-fixes re-derive', () => {
  it('drops the false major and transitive rows and keeps the real 0.x upgrades', () => {
    const npm = guardNpm(JSON.stringify(nov17Audit), installedOn20261117);
    const cargo = ['0.37.5', '0.39.4'].flatMap((installed) =>
      ['RUSTSEC-0000-0001', 'RUSTSEC-0000-0002'].map((advisoryId) =>
        guardOne({
          advisoryId,
          title: 'quick-xml',
          severity: 'high',
          package: 'quick-xml',
          installedVersion: installed,
          patchedVersions: '>=0.41.0',
          url: null,
          source: 'cargo',
          proposedVersion: '0.41.0',
        })
      )
    );
    cargo.push(
      guardOne({
        advisoryId: 'RUSTSEC-0000-0003',
        title: 'rkyv',
        severity: 'high',
        package: 'rkyv',
        installedVersion: '0.7.46',
        patchedVersions: '>=0.8.17',
        url: null,
        source: 'cargo',
        proposedVersion: '0.8.17',
      })
    );
    const betaRows = cargo.filter((row) => row.installedVersion === '0.37.5');
    const alphaCargo = cargo.filter((row) => row.installedVersion !== '0.37.5');
    const entries = [
      ...blockedEntriesFromFindings('app-beta', betaRows, '2026-11-17'),
      ...blockedEntriesFromFindings('app-alpha', [...npm, ...alphaCargo], '2026-11-17'),
    ];
    const names = entries.map((entry) => `${entry.program}:${entry.package}:${entry.reason}:${entry.proposed}`);
    assert.deepEqual(names.sort(), [
      'app-alpha:quick-xml:major:0.41.0',
      'app-alpha:rkyv:major:0.8.17',
      'app-beta:quick-xml:major:0.41.0',
    ]);
    const text = JSON.stringify(entries);
    assert.equal(text.includes('6.2.7'), false);
    assert.equal(text.includes('5.1.1'), false);
    assert.equal(text.includes('@sveltejs/vite-plugin-svelte'), false);
    assert.equal(text.includes('fdir'), false);
    assert.equal(text.includes('tinyglobby'), false);
    assert.equal(text.includes('"package":"vite"'), false);
    for (const entry of entries) assert.equal(entry.reason, 'major');
  });
});

describe('daily scan exit code', () => {
  it('maps success, nothing to push, scan failure, and push failure', () => {
    assert.deepEqual(classifyDailyScan({ scanFailed: false, committed: true, pushed: true }), {
      code: 0,
      reason: 'ok',
    });
    assert.deepEqual(classifyDailyScan({ scanFailed: false, committed: false, pushed: false }), {
      code: 0,
      reason: 'nothing to push',
    });
    assert.deepEqual(classifyDailyScan({ scanFailed: true, committed: false, pushed: false }), {
      code: 1,
      reason: 'scan failed',
    });
    assert.deepEqual(classifyDailyScan({ scanFailed: true, committed: true, pushed: false }), {
      code: 1,
      reason: 'scan failed',
    });
    assert.deepEqual(classifyDailyScan({ scanFailed: false, committed: true, pushed: false }), {
      code: 1,
      reason: 'push failed',
    });
  });

  it('logs ok and keeps exit 0 when the child writes stderr', () => {
    const log = runDailyScript(
      '@echo off\r\necho [daily-scan] exit-reason: ok\r\necho stderr-noise 1>&2\r\nexit /b 0\r\n'
    );
    assert.equal(log.code, 0);
    assert.match(log.text, /exit_code: 0/);
    assert.match(log.text, /exit_reason: ok/);
    assert.match(log.text, /stderr:\r?\nstderr-noise/);
    assert.match(log.text, /start: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z/);
    assert.match(log.text, /finish: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z/);
  });

  it('logs a non-zero scan failure and a non-zero push failure', () => {
    const scan = runDailyScript(
      '@echo off\r\necho [daily-scan] exit-reason: scan failed\r\necho scan-blew-up 1>&2\r\nexit /b 1\r\n'
    );
    assert.equal(scan.code, 1);
    assert.match(scan.text, /exit_code: 1/);
    assert.match(scan.text, /exit_reason: scan failed/);
    assert.match(scan.text, /scan-blew-up/);

    const push = runDailyScript(
      '@echo off\r\necho [daily-scan] exit-reason: push failed\r\necho push-blew-up 1>&2\r\nexit /b 1\r\n'
    );
    assert.equal(push.code, 1);
    assert.match(push.text, /exit_reason: push failed/);
    assert.match(push.text, /push-blew-up/);
  });
});

function runDailyScript(cmdBody: string): { code: number; text: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd2-daily-'));
  const npmDir = path.join(dir, 'npm fake');
  fs.mkdirSync(npmDir);
  const npmExe = path.join(npmDir, 'npm.cmd');
  fs.writeFileSync(npmExe, cmdBody);
  const powershell = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  const script = path.join(repoRoot, 'scripts', 'run-daily-scan.ps1');
  const result = spawnSync(
    powershell,
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      script,
      '-WorkDir',
      dir,
      '-NpmExe',
      npmExe,
    ],
    { encoding: 'utf8' }
  );
  const logPath = path.join(dir, 'data', 'daily-scan.log');
  const text = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
  return { code: result.status ?? -1, text };
}
