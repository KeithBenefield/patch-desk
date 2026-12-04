import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mergeChangelog } from './changelogEdit.ts';
import {
  assertBlockedFixesPath,
  assertOnlyBlockedFixesStaged,
  blockedFixesCommitMessage,
  mergeBlockedFixEntries,
  writeBlockedFixesFile,
  type BlockedFixEntry,
} from './blockedFixes.ts';
import { parseNpmAuditJson } from './semverGuard.ts';
import { buildSmokeChildEnv } from './smokeEnv.ts';
import {
  decideApply,
  isMajorChange,
  parsePreciseTarget,
  peerConflict,
} from './semverGuard.ts';
import {
  planAfterAdvisoryRemains,
  planAfterVerifyFailure,
  restoreFiles,
  snapshotManifests,
} from './rollback.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const parentViteFix = {
  vulnerabilities: {
    vite: {
      name: 'vite',
      severity: 'high',
      via: [
        {
          source: 1,
          name: 'vite',
          title: 'vite vulnerability',
          severity: 'high',
          url: 'https://github.com/advisories/GHSA-vite-test',
        },
      ],
      fixAvailable: { name: 'vite', version: '6.2.7', isSemVerMajor: true },
    },
    fdir: {
      name: 'fdir',
      severity: 'high',
      via: ['picomatch'],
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
          url: 'https://github.com/advisories/GHSA-test-0000-0001',
        },
      ],
      fixAvailable: { name: 'vite', version: '6.2.7', isSemVerMajor: true },
    },
    tinyglobby: {
      name: 'tinyglobby',
      severity: 'high',
      via: ['fdir'],
      fixAvailable: { name: 'vite', version: '6.2.7', isSemVerMajor: true },
    },
  },
};

describe('parseNpmAuditJson', () => {
  it('does not put a Vite floor on fdir, picomatch, or tinyglobby', () => {
    const findings = parseNpmAuditJson(JSON.stringify(parentViteFix));
    for (const name of ['fdir', 'picomatch', 'tinyglobby']) {
      const finding = findings.find((row) => row.package === name);
      assert.ok(finding, name);
      assert.equal(finding.blockReason, 'transitive');
      assert.equal(finding.fixPackage, 'vite');
      assert.equal(finding.patchedVersions, null);
      assert.equal(parsePreciseTarget(finding.patchedVersions), null);
      assert.equal(finding.proposedVersion, null);
      assert.doesNotMatch(finding.blockDetail ?? '', /6\.2\.7/);
    }
    const vite = findings.find((row) => row.package === 'vite');
    assert.ok(vite);
    assert.equal(vite.blockReason, null);
    assert.equal(vite.patchedVersions, '>=6.2.7');
    assert.equal(parsePreciseTarget(vite.patchedVersions), '6.2.7');
  });
});

describe('parsePreciseTarget', () => {
  it('reads a floor and refuses a bad target', () => {
    assert.equal(parsePreciseTarget('>=1.11.1, <2'), '1.11.1');
    assert.equal(parsePreciseTarget('>=0.41.0'), '0.41.0');
    assert.equal(parsePreciseTarget('^1.2.3'), '1.2.3');
    assert.equal(parsePreciseTarget('1.2.3'), '1.2.3');
    assert.equal(parsePreciseTarget('none'), null);
    assert.equal(parsePreciseTarget('n/a'), null);
    assert.equal(parsePreciseTarget('update available'), null);
    assert.equal(parsePreciseTarget('>=latest'), null);
    assert.equal(parsePreciseTarget('*'), null);
    assert.equal(parsePreciseTarget(''), null);
    assert.equal(parsePreciseTarget(null), null);
  });
});

describe('major and peer guards', () => {
  it('blocks a major change, including vite 8 downgraded to 6', () => {
    assert.equal(isMajorChange('8.3.5', '6.2.7'), true);
    assert.equal(isMajorChange('1.2.3', '1.2.9'), false);
    assert.equal(isMajorChange('0.32.1', '0.33.0'), true);
    const decision = decideApply({
      packageName: 'vite',
      installed: '8.3.5',
      patchedVersions: '>=6.2.7',
      patchedVersionsAreAdvisory: false,
      vulnerableRange: '>=6.0.0 <6.2.7 || >=8.0.0 <=8.3.5',
      proposedVersion: '6.2.7',
      peers: [
        {
          name: '@sveltejs/vite-plugin-svelte',
          version: '7.0.0',
          peers: { vite: '^8.0.0' },
        },
      ],
    });
    assert.equal(decision.action, 'open-note');
    if (decision.action === 'open-note') {
      assert.equal(decision.noteKind, 'downgrade');
      assert.equal(decision.proposed, null);
      assert.match(decision.detail, /8\.3\.5 -> 6\.2\.7/);
    }
    const upgrade = decideApply({
      packageName: 'left-pad',
      installed: '1.2.3',
      patchedVersions: '>=2.0.0',
      proposedVersion: '2.0.0',
    });
    assert.equal(upgrade.action, 'block');
    if (upgrade.action === 'block') assert.equal(upgrade.reason, 'major');
    const sameMajor = decideApply({
      packageName: 'left-pad',
      installed: '1.2.3',
      patchedVersions: '>=1.2.4',
      proposedVersion: '1.2.4',
    });
    assert.equal(sameMajor.action, 'apply');
  });

  it('blocks a vite target that breaks vite-plugin-svelte 7 peer ^8', () => {
    const peer = peerConflict('vite', '6.2.7', [
      {
        name: '@sveltejs/vite-plugin-svelte',
        version: '7.0.0',
        peers: { vite: '^8.0.0' },
      },
    ]);
    assert.equal(peer.conflict, true);
    const decision = decideApply({
      packageName: 'vite',
      installed: '6.1.0',
      patchedVersions: '>=6.2.7',
      proposedVersion: '6.2.7',
      peers: [
        {
          name: '@sveltejs/vite-plugin-svelte',
          version: '7.0.0',
          peers: { vite: '^8.0.0' },
        },
      ],
    });
    assert.equal(decision.action, 'block');
    if (decision.action === 'block') assert.equal(decision.reason, 'peer');
  });
});

describe('already satisfied', () => {
  it('skips apply and marks shipped when the installed version is in range', () => {
    const decision = decideApply({
      packageName: 'semver',
      installed: '1.2.5',
      patchedVersions: '>=1.2.3',
      proposedVersion: '1.2.3',
    });
    assert.equal(decision.action, 'skip-satisfied');
    assert.notEqual(decision.action, 'apply');
  });
});

describe('rollback', () => {
  it('restores snapshotted manifests and does not leave applied', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd1-rollback-'));
    const npm = path.join(dir, 'npm');
    const cargo = path.join(dir, 'cargo');
    fs.mkdirSync(npm);
    fs.mkdirSync(cargo);
    const originals: Record<string, string> = {
      [path.join(npm, 'package.json')]: '{"name":"fixture","version":"1.0.0"}\n',
      [path.join(npm, 'package-lock.json')]: '{"lockfileVersion":3}\n',
      [path.join(cargo, 'Cargo.toml')]: '[package]\nname = "fixture"\nversion = "1.0.0"\n',
      [path.join(cargo, 'Cargo.lock')]: '# cargo lock\n',
    };
    for (const [file, text] of Object.entries(originals)) fs.writeFileSync(file, text);
    const snap = snapshotManifests([npm, cargo]);
    for (const file of Object.keys(originals)) fs.writeFileSync(file, 'mutated\n');
    fs.writeFileSync(path.join(npm, 'package-lock.json'), 'created-by-install\n');
    const verifyFailed = true;
    if (verifyFailed) restoreFiles(snap);
    for (const [file, text] of Object.entries(originals)) {
      assert.equal(fs.readFileSync(file, 'utf8'), text);
    }
    assert.equal(planAfterVerifyFailure(), 'open');
    assert.notEqual(planAfterVerifyFailure(), 'applied');
    assert.equal(planAfterAdvisoryRemains(null), 'open_with_note');
    assert.equal(planAfterAdvisoryRemains('peer'), 'blocked');
    assert.notEqual(planAfterAdvisoryRemains('major'), 'applied');
  });
});

describe('changelog uniqueness', () => {
  it('does not write a second heading, and bump none adds none', () => {
    const existing = '# Changelog\n\n## 0.1.9 — 2026-11-17 (security patches)\n\nAlready here.\n';
    const entry = '## 0.1.9 — 2026-11-18 (security patches)\n\nExtra note from the desk.\n';
    const once = mergeChangelog(existing, entry, '0.1.9', 'patch');
    assert.equal((once.text.match(/^## /gm) ?? []).length, 1);
    assert.match(once.text, /Extra note from the desk/);
    const twice = mergeChangelog(once.text, entry, '0.1.9', 'none');
    assert.equal((twice.text.match(/^## /gm) ?? []).length, 1);
    assert.equal(twice.action, 'unchanged');

    const bare = '# Changelog\n\n';
    const none = mergeChangelog(bare, '## 1.2.3 — 2026-11-17\n\nnotes\n', '1.2.3', 'none');
    assert.equal(none.action, 'unchanged');
    assert.equal((none.text.match(/^## /gm) ?? []).length, 0);

    const added = mergeChangelog(existing, '## 0.1.10 — 2026-11-18\n\nnext\n', '0.1.10', 'patch');
    assert.equal((added.text.match(/^## 0\.1\.10\b/gm) ?? []).length, 1);
    assert.equal((added.text.match(/^## 0\.1\.9\b/gm) ?? []).length, 1);
  });
});

describe('blocked-fixes writer', () => {
  it('keeps first_seen, updates last_seen, and only writes blocked-fixes.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd1-blocked-'));
    const data = path.join(dir, 'data');
    fs.mkdirSync(data);
    const file = path.join(data, 'blocked-fixes.json');
    const entry: BlockedFixEntry = {
      program: 'app-alpha',
      package: 'vite',
      installed: '8.3.5',
      proposed: '6.2.7',
      advisoryIds: ['GHSA-vite-test'],
      reason: 'major',
      first_seen: '2026-11-17',
      last_seen: '2026-11-17',
    };
    const first = mergeBlockedFixEntries([], ['app-alpha'], [entry], '2026-11-17');
    writeBlockedFixesFile(file, { version: 1, entries: first });
    const again = mergeBlockedFixEntries(
      first,
      ['app-alpha'],
      [{ ...entry, first_seen: '1999-01-01', last_seen: '1999-01-01' }],
      '2026-11-18'
    );
    assert.equal(again[0]?.first_seen, '2026-11-17');
    assert.equal(again[0]?.last_seen, '2026-11-18');
    assert.equal(again[0]?.reason, 'major');
    assert.deepEqual(again[0]?.advisoryIds, ['GHSA-vite-test']);
    const dropped = mergeBlockedFixEntries(again, ['app-alpha'], [], '2026-11-19');
    assert.equal(dropped.length, 0);
    const kept = mergeBlockedFixEntries(again, ['other-program'], [], '2026-11-19');
    assert.equal(kept.length, 1);

    assert.throws(() => writeBlockedFixesFile(path.join(data, 'overrides.json'), { version: 1, entries: [] }));
    assert.throws(() => assertBlockedFixesPath(path.join(data, 'latest.json')));
    assert.equal(blockedFixesCommitMessage('2026-11-17'), 'blocked-fixes: 2026-11-17');
    assert.throws(() => assertOnlyBlockedFixesStaged(['data/blocked-fixes.json', 'data/overrides.json']));
    assert.doesNotThrow(() => assertOnlyBlockedFixesStaged(['data/blocked-fixes.json']));

    const gitignore = fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8');
    assert.match(gitignore, /^data\/$/m);
    assert.doesNotMatch(gitignore, /^!data\//m);
    assert.match(gitignore, /^config\/programs\.json$/m);

  });
});

describe('smoke env', () => {
  it('sets configured variables on the child only and refuses when a required file is missing', () => {
    const smokeRun = {
      env: { APP_DB_PATH: '/tmp/sample-test.db', APP_KEYRING_SERVICE: 'sample-app-test' },
      requiredFiles: ['/tmp/sample-test.db'],
    };
    const parent: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      APP_DB_PATH: '/home/user/live.db',
      APP_KEYRING_SERVICE: 'sample-app',
    };
    const ok = buildSmokeChildEnv({ programName: 'Sample App', smokeRun, parentEnv: parent, missingFiles: [] });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.env.APP_DB_PATH, '/tmp/sample-test.db');
      assert.equal(ok.env.APP_KEYRING_SERVICE, 'sample-app-test');
      assert.notEqual(ok.env, parent);
    }
    assert.equal(parent.APP_DB_PATH, '/home/user/live.db');
    assert.equal(parent.APP_KEYRING_SERVICE, 'sample-app');

    const missing = buildSmokeChildEnv({
      programName: 'Sample App',
      smokeRun,
      parentEnv: parent,
      missingFiles: ['/tmp/sample-test.db'],
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.match(missing.error, /required file\(s\) missing/);

    const other = buildSmokeChildEnv({ programName: 'Other', parentEnv: parent, missingFiles: [] });
    assert.equal(other.ok, true);
    if (other.ok) assert.equal(other.env.APP_DB_PATH, '/home/user/live.db');
  });
});
