import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseVerdictArtifacts, runGithubMatrix } from '../scripts/gh-matrix-runner.mjs';
import { validateOsVerdicts } from '../scripts/merge-queue.mjs';

const PLATFORMS = ['linux', 'macos', 'windows'];

function writeVerdict(artifactsDir, platform, content) {
  const dir = path.join(artifactsDir, platform);
  fs.mkdirSync(dir, { recursive: true });
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  fs.writeFileSync(path.join(dir, `${platform}.json`), text, 'utf8');
}

test('parseVerdictArtifacts returns PASS verdicts when all 3 platforms match expectedSha', () => {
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
      assert.equal(typeof result[platform].log, 'string');
      assert.ok(result[platform].log.length > 0);
    }

    const validated = validateOsVerdicts(result, expectedSha);
    assert.equal(validated.passed, true);
    assert.deepEqual(validated.failedPlatforms, []);
  } finally {
    fs.rmSync(artifactsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('parseVerdictArtifacts defaults exitCode from status when exitCode is omitted', () => {
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-verdict-exit-'));
  const expectedSha = 'deadbeef0001';
  try {
    writeVerdict(artifactsDir, 'linux', { sha: expectedSha, status: 'PASS' });
    writeVerdict(artifactsDir, 'macos', { sha: expectedSha, status: 'FAIL' });
    writeVerdict(artifactsDir, 'windows', { sha: expectedSha, status: 'FAIL', exitCode: '2' });

    const result = parseVerdictArtifacts({
      artifactsDir,
      safeBatch: 'mq-b2',
      expectedSha,
    });

    assert.equal(result.linux.exitCode, 0);
    assert.equal(result.macos.exitCode, 1);
    assert.equal(result.windows.exitCode, 2);
  } finally {
    fs.rmSync(artifactsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('parseVerdictArtifacts returns FAIL without throwing when a platform artifact is missing', () => {
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-verdict-missing-'));
  const expectedSha = '111122223333';
  try {
    writeVerdict(artifactsDir, 'linux', { sha: expectedSha, status: 'PASS', exitCode: 0 });
    writeVerdict(artifactsDir, 'macos', { sha: expectedSha, status: 'PASS', exitCode: 0 });

    const result = parseVerdictArtifacts({
      artifactsDir,
      safeBatch: 'mq-b3',
      expectedSha,
    });

    assert.equal(result.linux.status, 'PASS');
    assert.equal(result.macos.status, 'PASS');
    assert.equal(result.windows.status, 'FAIL');
    assert.equal(result.windows.sha, expectedSha);
    assert.equal(result.windows.exitCode, 1);
    assert.match(result.windows.log, /Missing artifact/);

    const validated = validateOsVerdicts(result, expectedSha);
    assert.equal(validated.passed, false);
    assert.equal(validated.failedPlatforms.length, 1);
    assert.equal(validated.failedPlatforms[0].platform, 'windows');
  } finally {
    fs.rmSync(artifactsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('parseVerdictArtifacts returns FAIL without throwing when a platform artifact has malformed JSON', () => {
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-verdict-malformed-'));
  const expectedSha = '444455556666';
  try {
    writeVerdict(artifactsDir, 'linux', { sha: expectedSha, status: 'PASS', exitCode: 0 });
    writeVerdict(artifactsDir, 'macos', '{not-valid-json');
    writeVerdict(artifactsDir, 'windows', 'null');

    const result = parseVerdictArtifacts({
      artifactsDir,
      safeBatch: 'mq-b4',
      expectedSha,
    });

    assert.equal(result.linux.status, 'PASS');
    assert.equal(result.macos.status, 'FAIL');
    assert.equal(result.macos.sha, expectedSha);
    assert.equal(result.macos.exitCode, 1);
    assert.match(result.macos.log, /Invalid JSON/);

    assert.equal(result.windows.status, 'FAIL');
    assert.equal(result.windows.sha, expectedSha);
    assert.equal(result.windows.exitCode, 1);
    assert.match(result.windows.log, /Invalid JSON/);
  } finally {
    fs.rmSync(artifactsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('parseVerdictArtifacts catches mismatched or missing SHA and triggers validateOsVerdicts mismatch error', () => {
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-verdict-mismatch-'));
  const expectedSha = '777788889999';
  try {
    writeVerdict(artifactsDir, 'linux', { sha: expectedSha, status: 'PASS', exitCode: 0 });
    writeVerdict(artifactsDir, 'macos', { sha: 'stale-other-sha', status: 'PASS', exitCode: 0 });
    writeVerdict(artifactsDir, 'windows', { status: 'PASS', exitCode: 0 });

    const result = parseVerdictArtifacts({
      artifactsDir,
      safeBatch: 'mq-b5',
      expectedSha,
    });

    assert.equal(result.linux.status, 'PASS');
    assert.equal(result.macos.status, 'FAIL');
    assert.equal(result.macos.sha, 'stale-other-sha');
    assert.equal(result.macos.exitCode, 1);
    assert.match(result.macos.log, /^SHA mismatch/);

    assert.equal(result.windows.status, 'FAIL');
    assert.equal(result.windows.sha, 'missing');
    assert.equal(result.windows.exitCode, 1);
    assert.match(result.windows.log, /^SHA mismatch/);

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

test('runGithubMatrix removes destDir when gh run download fails so stale PASS cannot leak', { skip: process.platform === 'win32' }, async () => {
  const expectedSha = 'abcdef123456';
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    if (args[0] === 'workflow' && args[1] === 'run') process.exit(0);
    if (args[0] === 'run' && args[1] === 'list') {
      console.log(JSON.stringify([{ databaseId: 9001, createdAt: new Date().toISOString(), status: 'completed', conclusion: 'failure' }]));
      process.exit(0);
    }
    if (args[0] === 'run' && args[1] === 'view') {
      console.log(JSON.stringify({ status: 'completed', conclusion: 'failure', url: 'https://example.invalid/9001' }));
      process.exit(0);
    }
    if (args[0] === 'run' && args[1] === 'download') {
      const name = args[args.indexOf('-n') + 1];
      const dest = args[args.indexOf('-D') + 1];
      const platform = name.split('-').pop();
      fs.writeFileSync(path.join(dest, platform + '.json'), JSON.stringify({ sha: '${expectedSha}', status: 'PASS', exitCode: 0 }));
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
      pushTempRef: false,
      timeoutSeconds: 10,
    });
    assert.equal(runId, '9001');
    assert.equal(result.linux.status, 'PASS');
    assert.equal(result.macos.status, 'PASS');
    assert.equal(result.windows.status, 'FAIL');
    assert.match(result.windows.log, /Missing artifact/);
    assert.match(result.windows.log, /simulated download failure/);
  });
});

test('runGithubMatrix throws timeout error with runId, workflow, and timeoutSeconds when poll never completes', { skip: process.platform === 'win32' }, async () => {
  const script = `
    const args = process.argv.slice(2);
    if (args[0] === 'workflow' && args[1] === 'run') process.exit(0);
    if (args[0] === 'run' && args[1] === 'list') {
      console.log(JSON.stringify([{ databaseId: 7777, createdAt: new Date().toISOString(), status: 'in_progress', conclusion: '' }]));
      process.exit(0);
    }
    process.exit(1);
  `;

  await withFakeGh(script, async (repoDir) => {
    await assert.rejects(
      () => runGithubMatrix({
        repoDir,
        sha: '123456abcdef',
        batchId: 'mq-timeout',
        workflow: 'custom-matrix.yml',
        pushTempRef: false,
        timeoutSeconds: 0,
      }),
      /7777.*custom-matrix\.yml.*0s/
    );
  });
});
