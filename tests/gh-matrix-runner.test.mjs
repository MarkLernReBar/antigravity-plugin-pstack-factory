import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseVerdictArtifacts, runGithubMatrix, sanitizeBatchId } from '../scripts/gh-matrix-runner.mjs';
import { validateOsVerdicts } from '../scripts/merge-queue.mjs';

const PLATFORMS = ['linux', 'macos', 'windows'];

function writeVerdict(artifactsDir, platform, content) {
  const dir = path.join(artifactsDir, platform);
  fs.mkdirSync(dir, { recursive: true });
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  fs.writeFileSync(path.join(dir, `${platform}.json`), text, 'utf8');
}

test('parseVerdictArtifacts returns PASS verdicts when all 3 platforms match sha, platform, batchId, and exitCode=0', () => {
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-verdict-pass-'));
  const expectedSha = 'a1b2c3d4e5f6';
  try {
    for (const platform of PLATFORMS) {
      writeVerdict(artifactsDir, platform, {
        batchId: 'mq-b1',
        platform,
        sha: expectedSha,
        status: 'PASS',
        exitCode: 0,
      });
    }

    const result = parseVerdictArtifacts({
      artifactsDir,
      safeBatch: 'mq-b1',
      expectedSha,
    });

    for (const platform of PLATFORMS) {
      assert.equal(result[platform].status, 'PASS');
      assert.equal(result[platform].sha, expectedSha);
      assert.equal(result[platform].exitCode, 0);
    }

    const validated = validateOsVerdicts(result, expectedSha);
    assert.equal(validated.passed, true);
    assert.deepEqual(validated.failedPlatforms, []);
  } finally {
    fs.rmSync(artifactsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('parseVerdictArtifacts rejects empty safeBatch, wrong platform, wrong batchId, and PASS with non-zero exitCode', () => {
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-verdict-strict-'));
  const expectedSha = 'deadbeef0001';
  try {
    assert.throws(() => sanitizeBatchId(''), /Invalid batchId/);
    assert.throws(
      () => parseVerdictArtifacts({ artifactsDir, safeBatch: '', expectedSha }),
      /Invalid batchId/
    );

    writeVerdict(artifactsDir, 'linux', {
      batchId: 'mq-b2',
      platform: 'wrong-os',
      sha: expectedSha,
      status: 'PASS',
      exitCode: 0,
    });
    writeVerdict(artifactsDir, 'macos', {
      batchId: 'OTHER-BATCH',
      platform: 'macos',
      sha: expectedSha,
      status: 'PASS',
      exitCode: 0,
    });
    writeVerdict(artifactsDir, 'windows', {
      batchId: 'mq-b2',
      platform: 'windows',
      sha: expectedSha,
      status: 'PASS',
      exitCode: 1,
    });

    const result = parseVerdictArtifacts({
      artifactsDir,
      safeBatch: 'mq-b2',
      expectedSha,
    });

    assert.equal(result.linux.status, 'FAIL');
    assert.match(result.linux.log, /Platform mismatch/);
    assert.equal(result.macos.status, 'FAIL');
    assert.match(result.macos.log, /Batch ID mismatch/);
    assert.equal(result.windows.status, 'FAIL');
    assert.equal(result.windows.exitCode, 1);
    assert.match(result.windows.log, /Contradictory verdict/);
  } finally {
    fs.rmSync(artifactsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('parseVerdictArtifacts returns FAIL without throwing when a platform artifact is missing or malformed', () => {
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-verdict-missing-'));
  const expectedSha = '111122223333';
  try {
    writeVerdict(artifactsDir, 'linux', { batchId: 'mq-b3', platform: 'linux', sha: expectedSha, status: 'PASS', exitCode: 0 });
    writeVerdict(artifactsDir, 'macos', '{not-valid-json');

    const result = parseVerdictArtifacts({
      artifactsDir,
      safeBatch: 'mq-b3',
      expectedSha,
    });

    assert.equal(result.linux.status, 'PASS');
    assert.equal(result.macos.status, 'FAIL');
    assert.match(result.macos.log, /Invalid JSON/);
    assert.equal(result.windows.status, 'FAIL');
    assert.match(result.windows.log, /Missing artifact/);

    const validated = validateOsVerdicts(result, expectedSha);
    assert.equal(validated.passed, false);
    assert.equal(validated.failedPlatforms.length, 2);
  } finally {
    fs.rmSync(artifactsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('parseVerdictArtifacts catches mismatched or missing SHA and triggers validateOsVerdicts mismatch error', () => {
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-verdict-mismatch-'));
  const expectedSha = '777788889999';
  try {
    writeVerdict(artifactsDir, 'linux', { batchId: 'mq-b5', platform: 'linux', sha: expectedSha, status: 'PASS', exitCode: 0 });
    writeVerdict(artifactsDir, 'macos', { batchId: 'mq-b5', platform: 'macos', sha: 'stale-other-sha', status: 'PASS', exitCode: 0 });
    writeVerdict(artifactsDir, 'windows', { batchId: 'mq-b5', platform: 'windows', status: 'PASS', exitCode: 0 });

    const result = parseVerdictArtifacts({
      artifactsDir,
      safeBatch: 'mq-b5',
      expectedSha,
    });

    assert.equal(result.linux.status, 'PASS');
    assert.equal(result.macos.status, 'FAIL');
    assert.equal(result.windows.status, 'FAIL');
    assert.throws(() => validateOsVerdicts(result, expectedSha), /OS verdict SHA mismatch/);
  } finally {
    fs.rmSync(artifactsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

async function withFakeGh(scriptBody, fn) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-fake-gh-'));
  const ghPath = path.join(binDir, 'gh');
  const prevPath = process.env.PATH || '';
  try {
    fs.writeFileSync(ghPath, `#!/usr/bin/env node\n${scriptBody}\n`, 'utf8');
    fs.chmodSync(ghPath, 0o755);
    process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;
    return await fn(binDir);
  } finally {
    process.env.PATH = prevPath;
    fs.rmSync(binDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
}

test('runGithubMatrix excludes pre-existing runs, correlates exact displayTitle, and cleans up failed downloads', { skip: process.platform === 'win32' }, async () => {
  const expectedSha = 'abcdef123456';
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    const stateFile = path.join(__dirname, 'dispatched.flag');
    if (args[0] === 'workflow' && args[1] === 'run') {
      fs.writeFileSync(stateFile, JSON.stringify(args), 'utf8');
      process.exit(0);
    }
    if (args[0] === 'run' && args[1] === 'list') {
      const prior = [{ databaseId: 1001, displayTitle: 'mq:mq-older:0000000', createdAt: new Date(Date.now() - 1000).toISOString(), status: 'completed', conclusion: 'success' }];
      if (fs.existsSync(stateFile)) {
        prior.unshift({ databaseId: 9002, displayTitle: 'mq:mq-dl-fail:${expectedSha}', createdAt: new Date().toISOString(), status: 'completed', conclusion: 'failure' });
      }
      console.log(JSON.stringify(prior));
      process.exit(0);
    }
    if (args[0] === 'run' && args[1] === 'view') {
      console.log(JSON.stringify({ status: 'completed', conclusion: 'failure', url: 'https://example.invalid/9002' }));
      process.exit(0);
    }
    if (args[0] === 'run' && args[1] === 'download') {
      const name = args[args.indexOf('-n') + 1];
      const dest = args[args.indexOf('-D') + 1];
      const platform = name.split('-').pop();
      fs.writeFileSync(path.join(dest, platform + '.json'), JSON.stringify({ batchId: 'mq-dl-fail', platform, sha: '${expectedSha}', status: 'PASS', exitCode: 0 }));
      if (platform === 'windows') {
        console.error('simulated download failure');
        process.exit(1);
      }
      process.exit(0);
    }
    process.exit(1);
  `;

  await withFakeGh(script, async (repoDir) => {
    const { runId, result } = await runGithubMatrix({
      repoDir,
      sha: expectedSha,
      batchId: 'mq-dl-fail',
      baseRef: 'master',
      pushTempRef: false,
      timeoutSeconds: 10,
    });
    assert.equal(runId, '9002');
    assert.equal(result.linux.status, 'PASS');
    assert.equal(result.macos.status, 'PASS');
    assert.equal(result.windows.status, 'FAIL');
    assert.match(result.windows.log, /Missing artifact/);
    assert.match(result.windows.log, /simulated download failure/);
    const dispatched = JSON.parse(fs.readFileSync(path.join(repoDir, 'dispatched.flag'), 'utf8'));
    assert.equal(dispatched[dispatched.indexOf('--ref') + 1], 'master');
  });
});

test('runGithubMatrix throws timeout error with runId, workflow, and timeoutSeconds when poll never completes', { skip: process.platform === 'win32' }, async () => {
  const expectedSha = '123456abcdef';
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    const stateFile = path.join(__dirname, 'dispatched.flag');
    if (args[0] === 'workflow' && args[1] === 'run') {
      fs.writeFileSync(stateFile, '1', 'utf8');
      process.exit(0);
    }
    if (args[0] === 'run' && args[1] === 'list') {
      const list = fs.existsSync(stateFile)
        ? [{ databaseId: 7777, displayTitle: 'mq:mq-timeout:${expectedSha}', createdAt: new Date().toISOString(), status: 'in_progress', conclusion: '' }]
        : [];
      console.log(JSON.stringify(list));
      process.exit(0);
    }
    process.exit(1);
  `;

  await withFakeGh(script, async (repoDir) => {
    await assert.rejects(
      () => runGithubMatrix({
        repoDir,
        sha: expectedSha,
        batchId: 'mq-timeout',
        workflow: 'custom-matrix.yml',
        baseRef: 'main',
        pushTempRef: false,
        timeoutSeconds: 0,
      }),
      /7777.*custom-matrix\.yml.*0s/
    );
  });
});
