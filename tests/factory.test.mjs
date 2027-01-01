import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  computePatchId,
  resolveGitHookPath,
  runGit,
  sha256Hex,
  writeJsonAtomic,
} from '../scripts/common.mjs';
import {
  adjudicateTask,
  buildReviewPacket,
  initTask,
  pruneTaskWorkspaces,
  reviseTask,
  validateSeatAssignment,
  verifyAdmissionTicket,
} from '../scripts/task-pipeline.mjs';
import {
  enqueueCommit,
  initQueue,
  processNextBatch,
  validateOsVerdicts,
} from '../scripts/merge-queue.mjs';
import {
  adjudicateAb,
  collectJudgeOutputs,
  lintSkillEdit,
  prepareAbSuite,
  scanForBlindingLeaks,
} from '../scripts/skill-ab.mjs';
import { runFactorySelfCheck } from '../scripts/factory-check.mjs';

// Isolate signing key for test runs so user data dir is untouched
const TEST_KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pstack-factory-key-'));
process.env.PSTACK_FACTORY_SIGNING_KEY_FILE = path.join(TEST_KEY_DIR, 'signing.key');

test.after(() => {
  fs.rmSync(TEST_KEY_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
});

function makeTempGitRepo(branch = 'main') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pstack-factory-test-'));
  runGit(dir, ['init', '-b', branch]);
  runGit(dir, ['config', 'user.email', 'factory-test@example.com']);
  runGit(dir, ['config', 'user.name', 'Factory Test']);
  runGit(dir, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Sample Repo\n', 'utf8');
  runGit(dir, ['add', 'README.md']);
  runGit(dir, ['commit', '-m', 'Initial commit']);
  return dir;
}

function cleanupTemp(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
}

function produceAdmittedTask(repoDir, taskId, engine, fileName, content, { baseRef = null } = {}) {
  const seats = {
    builderA: 'model-alpha',
    builderB: 'model-beta',
    reviewer1: 'model-gamma',
    reviewer2: 'model-delta',
  };
  const manifest = initTask({
    repoDir,
    taskId,
    engine,
    baseRef,
    seats,
    briefText: `Add ${fileName} with verified output.`,
  });

  // Builder A writes clean solution in isolated clone
  fs.writeFileSync(path.join(manifest.wall.alphaWorktree, fileName), content, 'utf8');
  runGit(manifest.wall.alphaWorktree, ['add', fileName]);
  runGit(manifest.wall.alphaWorktree, ['commit', '-m', `${taskId}: builder A`]);

  // Builder B writes an alternative behind the wall
  fs.writeFileSync(path.join(manifest.wall.betaWorktree, fileName), `${content}\n// alt\n`, 'utf8');
  runGit(manifest.wall.betaWorktree, ['add', fileName]);
  runGit(manifest.wall.betaWorktree, ['commit', '-m', `${taskId}: builder B`]);

  const { blindMap } = buildReviewPacket({ repoDir, taskId, deterministicOrder: false });
  assert.equal(blindMap.submissions['submission-1'].seat, 'builderA');

  const taskDir = path.join(repoDir, '.pstack-factory', 'tasks', taskId);
  writeJsonAtomic(path.join(taskDir, 'verdict-reviewer-1.json'), {
    reviewerSeat: 'reviewer1',
    model: seats.reviewer1,
    submissions: {
      'submission-1': { status: 'PASS', score: 9, commandsRun: ['node --check'], blockingFindings: [] },
      'submission-2': { status: 'PASS', score: 7, commandsRun: ['node --check'], blockingFindings: [] },
    },
    preferred: 'submission-1',
  });
  writeJsonAtomic(path.join(taskDir, 'verdict-reviewer-2.json'), {
    reviewerSeat: 'reviewer2',
    model: seats.reviewer2,
    submissions: {
      'submission-1': { status: 'PASS', score: 9, commandsRun: ['node --check'], blockingFindings: [] },
      'submission-2': { status: 'FAIL', score: 4, commandsRun: ['node --check'], blockingFindings: ['Extra comment'] },
    },
    preferred: 'submission-1',
  });

  const outcome = adjudicateTask({ repoDir, taskId });
  assert.equal(outcome.status, 'ADMITTED');
  return outcome;
}

test('task-pipeline enforces case-insensitive 4 distinct models and forbids self-review', () => {
  assert.throws(
    () =>
      validateSeatAssignment({
        builderA: 'model-a',
        builderB: 'model-b',
        reviewer1: 'MODEL-A',
        reviewer2: 'model-d',
      }),
    /Self-review violation/
  );

  assert.throws(
    () =>
      validateSeatAssignment({
        builderA: 'gpt-5',
        builderB: 'GPT-5',
        reviewer1: 'model-c',
        reviewer2: 'model-d',
      }),
    /Model diversity violation/
  );

  assert.throws(
    () =>
      validateSeatAssignment({
        builderA: 'model-a',
        builderB: 'model-b',
        reviewer1: 'Gpt-5',
        reviewer2: 'gPt-5',
      }),
    /Model diversity violation/
  );

  const ok = validateSeatAssignment({
    builderA: 'model-a',
    builderB: 'model-b',
    reviewer1: 'model-c',
    reviewer2: 'model-d',
  });
  assert.equal(Object.keys(ok).length, 4);
});

test('task-pipeline isolates builder clones, blinds review packets, and blocks single-builder dropout unless waived', () => {
  const repoDir = makeTempGitRepo();
  try {
    const seats = { builderA: 'm1', builderB: 'm2', reviewer1: 'm3', reviewer2: 'm4' };
    const manifest = initTask({ repoDir, taskId: 'wall-check', engine: 'feature', seats, briefText: 'Verify wall.' });

    assert.doesNotMatch(path.basename(manifest.wall.alphaWorktree), /alpha/i);
    assert.doesNotMatch(path.basename(manifest.wall.betaWorktree), /beta/i);
    assert.equal(runGit(manifest.wall.alphaWorktree, ['rev-parse', '--abbrev-ref', 'HEAD']), 'work');
    assert.equal(runGit(manifest.wall.betaWorktree, ['rev-parse', '--abbrev-ref', 'HEAD']), 'work');

    fs.writeFileSync(path.join(manifest.wall.alphaWorktree, 'a.txt'), 'alpha\n', 'utf8');
    runGit(manifest.wall.alphaWorktree, ['add', 'a.txt']);
    runGit(manifest.wall.alphaWorktree, ['commit', '-m', 'a']);

    // Single builder rejected by default
    assert.throws(
      () => buildReviewPacket({ repoDir, taskId: 'wall-check', deterministicOrder: true }),
      /Single-builder dropout/
    );

    fs.writeFileSync(path.join(manifest.wall.betaWorktree, 'b.txt'), 'beta-secret\n', 'utf8');
    runGit(manifest.wall.betaWorktree, ['add', 'b.txt']);
    runGit(manifest.wall.betaWorktree, ['commit', '-m', 'b']);
    const betaSha = runGit(manifest.wall.betaWorktree, ['rev-parse', 'HEAD']);

    // Builder A cannot see Builder B's clone, branch, or commits via git
    const alphaWtList = runGit(manifest.wall.alphaWorktree, ['worktree', 'list']);
    assert.equal(alphaWtList.includes(path.basename(manifest.wall.betaWorktree)), false);
    assert.throws(() => runGit(manifest.wall.alphaWorktree, ['show', `${betaSha}:b.txt`]));

    const { reviewPacket } = buildReviewPacket({ repoDir, taskId: 'wall-check', deterministicOrder: true });
    const reviewDir = path.join(repoDir, '.pstack-factory', 'tasks', 'wall-check', 'review');
    const siblings = fs.readdirSync(reviewDir);
    assert.equal(siblings.includes('blind-map.json'), false);
    assert.equal(siblings.includes('manifest.json'), false);
    assert.equal(siblings.some((f) => /alpha|beta|builderA|builderB/i.test(f)), false);
    assert.doesNotMatch(path.basename(reviewPacket.briefFile), /alpha|beta/i);
    assert.equal(path.basename(reviewPacket.submissions[0].worktree), 'submission-1');
  } finally {
    cleanupTemp(repoDir);
  }
});

test('task-pipeline rejects forged tickets, tampered tickets, cross-repo reuse, and invalid verdict schemas', () => {
  const repoDir = makeTempGitRepo();
  const otherRepo = makeTempGitRepo();
  try {
    const { admission } = produceAdmittedTask(repoDir, 't-tamper', 'feature', 'a.txt', 'ok\n');
    assert.equal(verifyAdmissionTicket(admission, repoDir), true);

    // Requires expectedRepoDir
    assert.throws(() => verifyAdmissionTicket(admission, null), /requires expectedRepoDir/);

    // Tampered payload fails HMAC
    const tampered = { ...admission, combinedScore: 999 };
    assert.throws(() => verifyAdmissionTicket(tampered, repoDir), /HMAC digest verification failed/);

    // Self-signed plain SHA-256 forged ticket fails HMAC
    const forgedBody = { ...admission };
    delete forgedBody.digest;
    const forged = { ...forgedBody, digest: sha256Hex(forgedBody) };
    assert.throws(() => verifyAdmissionTicket(forged, repoDir), /HMAC digest verification failed/);

    // Empty commandsRun or non-array blockingFindings rejected
    const emptyCmd = {
      ...admission,
      verdicts: { ...admission.verdicts, reviewer2: { ...admission.verdicts.reviewer2, commandsRun: [''] } },
    };
    assert.throws(() => verifyAdmissionTicket(emptyCmd, repoDir), /no valid proof commands/);

    const stringBlocking = {
      ...admission,
      verdicts: { ...admission.verdicts, reviewer1: { ...admission.verdicts.reviewer1, blockingFindings: 'CRITICAL' } },
    };
    assert.throws(() => verifyAdmissionTicket(stringBlocking, repoDir), /invalid or non-empty blockingFindings/);

    // Cross-repo reuse blocked even if commit is fetched
    runGit(otherRepo, ['fetch', repoDir, admission.commitSha]);
    assert.throws(() => verifyAdmissionTicket(admission, otherRepo), /repository identity mismatch/);
  } finally {
    cleanupTemp(repoDir);
    cleanupTemp(otherRepo);
  }
});

test('multi-commit builder branch lands all reviewed commits onto main', async () => {
  const repoDir = makeTempGitRepo();
  try {
    const seats = { builderA: 'm1', builderB: 'm2', reviewer1: 'm3', reviewer2: 'm4' };
    const m = initTask({ repoDir, taskId: 't-multi', engine: 'feature', seats, briefText: 'Two commits.' });

    fs.writeFileSync(path.join(m.wall.alphaWorktree, 'part1.txt'), 'p1\n', 'utf8');
    runGit(m.wall.alphaWorktree, ['add', 'part1.txt']);
    runGit(m.wall.alphaWorktree, ['commit', '-m', 'part 1']);
    fs.writeFileSync(path.join(m.wall.alphaWorktree, 'part2.txt'), 'p2\n', 'utf8');
    runGit(m.wall.alphaWorktree, ['add', 'part2.txt']);
    runGit(m.wall.alphaWorktree, ['commit', '-m', 'part 2']);

    fs.writeFileSync(path.join(m.wall.betaWorktree, 'alt.txt'), 'alt\n', 'utf8');
    runGit(m.wall.betaWorktree, ['add', 'alt.txt']);
    runGit(m.wall.betaWorktree, ['commit', '-m', 'beta alt']);

    buildReviewPacket({ repoDir, taskId: 't-multi', deterministicOrder: false });
    const taskDir = path.join(repoDir, '.pstack-factory', 'tasks', 't-multi');
    for (const [idx, seat, model] of [[1, 'reviewer1', 'm3'], [2, 'reviewer2', 'm4']]) {
      writeJsonAtomic(path.join(taskDir, `verdict-reviewer-${idx}.json`), {
        reviewerSeat: seat,
        model,
        submissions: {
          'submission-1': { status: 'PASS', score: 9, commandsRun: ['true'], blockingFindings: [] },
          'submission-2': { status: 'PASS', score: 7, commandsRun: ['true'], blockingFindings: [] },
        },
        preferred: 'submission-1',
      });
    }

    const adj = adjudicateTask({ repoDir, taskId: 't-multi' });
    assert.equal(adj.admission.commitShas.length, 2);
    enqueueCommit({ repoDir, admissionPath: adj.admissionPath });

    await processNextBatch({
      repoDir,
      runner: async ({ sha }) => ({
        linux: { status: 'PASS', sha, exitCode: 0 },
        macos: { status: 'PASS', sha, exitCode: 0 },
        windows: { status: 'PASS', sha, exitCode: 0 },
      }),
    });

    assert.equal(fs.existsSync(path.join(repoDir, 'part1.txt')), true);
    assert.equal(fs.existsSync(path.join(repoDir, 'part2.txt')), true);
  } finally {
    cleanupTemp(repoDir);
  }
});

test('merge-queue rejects mismatched OS SHAs and PASS with non-zero exitCode', () => {
  assert.throws(
    () =>
      validateOsVerdicts(
        {
          linux: { status: 'PASS', sha: 'aaa', exitCode: 0 },
          macos: { status: 'PASS', sha: 'bbb', exitCode: 0 },
          windows: { status: 'PASS', sha: 'aaa', exitCode: 0 },
        },
        'aaa'
      ),
    /SHA mismatch on macos/
  );

  const contradictory = validateOsVerdicts(
    {
      linux: { status: 'PASS', sha: 'aaa', exitCode: 1 },
      macos: { status: 'PASS', sha: 'aaa', exitCode: 0 },
      windows: { status: 'PASS', sha: 'aaa', exitCode: 0 },
    },
    'aaa'
  );
  assert.equal(contradictory.passed, false);
  assert.equal(contradictory.failedPlatforms[0].platform, 'linux');
});

test('merge-queue preserves pending commits on runner error, mid-bisect error, and dirty main, and blocks replay', async () => {
  const repoDir = makeTempGitRepo();
  try {
    initQueue({ repoDir });
    const t1 = produceAdmittedTask(repoDir, 'dur-1', 'feature', 'd1.txt', '1\n');
    const t2 = produceAdmittedTask(repoDir, 'dur-2', 'feature', 'd2.txt', '2\n');
    enqueueCommit({ repoDir, admissionPath: t1.admissionPath });
    enqueueCommit({ repoDir, admissionPath: t2.admissionPath });

    // 1. Runner throw restores both commits to pending
    await assert.rejects(
      () => processNextBatch({ repoDir, runner: async () => { throw new Error('gh network timeout'); } }),
      /gh network timeout/
    );
    let state = initQueue({ repoDir });
    assert.equal(state.pending.length, 2);
    assert.equal(state.inFlight.length, 0);

    // 2. Dirty working tree fails before dropping commits
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'dirty\n', 'utf8');
    await assert.rejects(
      () =>
        processNextBatch({
          repoDir,
          runner: async ({ sha }) => ({
            linux: { status: 'PASS', sha, exitCode: 0 },
            macos: { status: 'PASS', sha, exitCode: 0 },
            windows: { status: 'PASS', sha, exitCode: 0 },
          }),
        }),
      /working tree has uncommitted changes/
    );
    state = initQueue({ repoDir });
    assert.equal(state.pending.length, 2);
    runGit(repoDir, ['checkout', '--', 'README.md']);

    // 3. Mid-bisect error: batch fails -> left (dur-1) lands -> right (dur-2) throws -> dur-2 restored to pending!
    let calls = 0;
    await assert.rejects(
      () =>
        processNextBatch({
          repoDir,
          runner: async ({ sha, items }) => {
            calls += 1;
            if (calls === 1) {
              return {
                linux: { status: 'PASS', sha, exitCode: 0 },
                macos: { status: 'PASS', sha, exitCode: 0 },
                windows: { status: 'FAIL', sha, exitCode: 1 },
              };
            }
            if (items[0].taskId === 'dur-1') {
              return {
                linux: { status: 'PASS', sha, exitCode: 0 },
                macos: { status: 'PASS', sha, exitCode: 0 },
                windows: { status: 'PASS', sha, exitCode: 0 },
              };
            }
            throw new Error('gh api 502 on right half');
          },
        }),
      /gh api 502/
    );
    state = initQueue({ repoDir });
    assert.equal(state.landed.length, 1);
    assert.deepEqual(state.pending.map((p) => p.taskId), ['dur-2']);
    assert.equal(state.inFlight.length, 0);

    // 4. Ticket replay blocked for already-landed dur-1
    assert.throws(
      () => enqueueCommit({ repoDir, admissionPath: t1.admissionPath }),
      /Ticket replay blocked/
    );
  } finally {
    cleanupTemp(repoDir);
  }
});

test('merge-queue serializes concurrent enqueue processes without losing commits', async () => {
  const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
  const repoDir = makeTempGitRepo();
  try {
    initQueue({ repoDir });
    const admissions = [];
    for (let i = 0; i < 6; i += 1) {
      const adm = produceAdmittedTask(repoDir, `conc-${i}`, 'feature', `c${i}.txt`, `${i}\n`);
      admissions.push(adm.admissionPath);
    }
    const codes = await Promise.all(
      admissions.map(
        (admissionPath) =>
          new Promise((resolve) => {
            const child = spawn(
              process.execPath,
              [path.join(scriptsDir, 'merge-queue.mjs'), 'enqueue', '--repo', repoDir, '--admission', admissionPath],
              { env: process.env, stdio: 'ignore' }
            );
            child.on('close', resolve);
          })
      )
    );
    assert.ok(codes.every((c) => c === 0), `Expected all exit 0, got ${codes.join(',')}`);
    const state = initQueue({ repoDir });
    assert.equal(state.pending.length, 6);
  } finally {
    cleanupTemp(repoDir);
  }
});

test('pipeline and merge queue work natively on master-default repositories', async () => {
  const repoDir = makeTempGitRepo('master');
  try {
    const t1 = produceAdmittedTask(repoDir, 'master-feat', 'feature', 'master.txt', 'ok\n');
    enqueueCommit({ repoDir, admissionPath: t1.admissionPath });
    const state = initQueue({ repoDir });
    assert.equal(state.mainBranch, 'master');

    const res = await processNextBatch({
      repoDir,
      runner: async ({ sha }) => ({
        linux: { status: 'PASS', sha, exitCode: 0 },
        macos: { status: 'PASS', sha, exitCode: 0 },
        windows: { status: 'PASS', sha, exitCode: 0 },
      }),
    });
    assert.equal(res.landed.length, 1);
    assert.equal(fs.existsSync(path.join(repoDir, 'master.txt')), true);
  } finally {
    cleanupTemp(repoDir);
  }
});

test('pre-push hook blocks direct push and forged receipts, and allows signed in-repo receipts', { skip: process.platform === 'win32' }, async () => {
  const templatesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates');
  const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pstack-factory-bare-'));
  const repoDir = makeTempGitRepo();
  try {
    runGit(bareDir, ['init', '--bare']);
    runGit(repoDir, ['remote', 'add', 'origin', bareDir]);
    const hookDest = path.join(repoDir, '.git', 'hooks', 'pre-push');
    fs.copyFileSync(path.join(templatesDir, 'pre-push-no-direct-main.sh'), hookDest);
    fs.chmodSync(hookDest, 0o755);

    const t1 = produceAdmittedTask(repoDir, 'hook-ok', 'feature', 'hook.txt', 'ok\n');
    enqueueCommit({ repoDir, admissionPath: t1.admissionPath });
    const landed = await processNextBatch({
      repoDir,
      runner: async ({ sha }) => ({
        linux: { status: 'PASS', sha, exitCode: 0 },
        macos: { status: 'PASS', sha, exitCode: 0 },
        windows: { status: 'PASS', sha, exitCode: 0 },
      }),
    });
    const receiptPath = landed.landed[0].receiptPath;
    const mainSha = runGit(repoDir, ['rev-parse', 'main']);

    // Direct push blocked
    const noTicket = spawnSync('git', ['push', 'origin', 'main'], { cwd: repoDir, env: process.env });
    assert.notEqual(noTicket.status, 0);

    // Forged outside receipt blocked
    const fakeReceipt = path.join(bareDir, 'fake.json');
    writeJsonAtomic(fakeReceipt, {
      version: 2,
      status: 'LANDED',
      landingSha: mainSha,
      osResults: {
        linux: { status: 'PASS', sha: mainSha, exitCode: 0 },
        macos: { status: 'PASS', sha: mainSha, exitCode: 0 },
        windows: { status: 'PASS', sha: mainSha, exitCode: 0 },
      },
      digest: '0'.repeat(64),
    });
    const fakePush = spawnSync('git', ['push', 'origin', 'main'], {
      cwd: repoDir,
      env: { ...process.env, PSTACK_FACTORY_QUEUE_TICKET: fakeReceipt },
    });
    assert.notEqual(fakePush.status, 0);

    // Real signed in-repo receipt succeeds
    const validPush = spawnSync('git', ['push', 'origin', 'main'], {
      cwd: repoDir,
      env: { ...process.env, PSTACK_FACTORY_QUEUE_TICKET: receiptPath },
    });
    assert.equal(validPush.status, 0, validPush.stderr?.toString());
  } finally {
    cleanupTemp(repoDir);
    cleanupTemp(bareDir);
  }
});

test('merge-queue bisects a failing batch of 3, kicks out the bad commit, and lands the other 2', async () => {
  const repoDir = makeTempGitRepo();
  try {
    initQueue({ repoDir });
    const t1 = produceAdmittedTask(repoDir, 'feat-1', 'feature', 'good1.txt', 'healthy-1\n');
    const t2 = produceAdmittedTask(repoDir, 'perf-bad', 'performance', 'bad.txt', 'FAIL_ON_WINDOWS\n');
    const t3 = produceAdmittedTask(repoDir, 'coord-2', 'coordinator', 'good2.txt', 'healthy-2\n');

    enqueueCommit({ repoDir, admissionPath: t1.admissionPath });
    enqueueCommit({ repoDir, admissionPath: t2.admissionPath });
    enqueueCommit({ repoDir, admissionPath: t3.admissionPath });

    await assert.rejects(
      () => processNextBatch({ repoDir, maxBatch: 4, runner: async () => ({}) }),
      /between 1 and 3/
    );

    const testedBatches = [];
    const crossOsRunner = async ({ batchId, sha, worktree, items }) => {
      testedBatches.push({ batchId, sha, items: items.map((i) => i.taskId) });
      const badFile = path.join(worktree, 'bad.txt');
      const windowsFails = fs.existsSync(badFile) && fs.readFileSync(badFile, 'utf8').includes('FAIL_ON_WINDOWS');
      return {
        linux: { status: 'PASS', sha, exitCode: 0 },
        macos: { status: 'PASS', sha, exitCode: 0 },
        windows: {
          status: windowsFails ? 'FAIL' : 'PASS',
          sha,
          exitCode: windowsFails ? 1 : 0,
          log: windowsFails ? 'Windows path separator assertion failed' : 'ok',
        },
      };
    };

    const result = await processNextBatch({ repoDir, maxBatch: 3, runner: crossOsRunner });

    assert.equal(result.processed, 3);
    assert.equal(result.rejected.length, 1);
    assert.equal(result.rejected[0].taskId, 'perf-bad');
    assert.equal(result.rejected[0].failedPlatforms[0].platform, 'windows');

    // Evicted identical commit cannot be replayed
    assert.throws(
      () => enqueueCommit({ repoDir, admissionPath: t2.admissionPath }),
      /Ticket replay blocked/
    );

    const landedTaskIds = result.landed.flatMap((b) => b.commits.map((c) => c.taskId));
    assert.deepEqual(landedTaskIds, ['feat-1', 'coord-2']);
    assert.equal(fs.existsSync(path.join(repoDir, 'good1.txt')), true);
    assert.equal(fs.existsSync(path.join(repoDir, 'good2.txt')), true);
    assert.equal(fs.existsSync(path.join(repoDir, 'bad.txt')), false);
    assert.ok(testedBatches.length >= 4);
  } finally {
    cleanupTemp(repoDir);
  }
});

test('merge-queue catches cross-commit interaction failure when landing sequentially after split', async () => {
  const repoDir = makeTempGitRepo();
  try {
    initQueue({ repoDir });
    const t1 = produceAdmittedTask(repoDir, 'c1', 'feature', 'part1.txt', 'alpha\n');
    const t2 = produceAdmittedTask(repoDir, 'c2', 'feature', 'part2.txt', 'beta\n');

    enqueueCommit({ repoDir, admissionPath: t1.admissionPath });
    enqueueCommit({ repoDir, admissionPath: t2.admissionPath });

    const interactionRunner = async ({ sha, worktree }) => {
      const bothPresent =
        fs.existsSync(path.join(worktree, 'part1.txt')) &&
        fs.existsSync(path.join(worktree, 'part2.txt'));
      return {
        linux: { status: bothPresent ? 'FAIL' : 'PASS', sha, exitCode: bothPresent ? 1 : 0 },
        macos: { status: 'PASS', sha, exitCode: 0 },
        windows: { status: 'PASS', sha, exitCode: 0 },
      };
    };

    const result = await processNextBatch({ repoDir, maxBatch: 3, runner: interactionRunner });
    const landedIds = result.landed.flatMap((b) => b.commits.map((c) => c.taskId));
    assert.deepEqual(landedIds, ['c1']);
    assert.equal(result.rejected.length, 1);
    assert.equal(result.rejected[0].taskId, 'c2');
  } finally {
    cleanupTemp(repoDir);
  }
});

test('skill-ab isolates judge outputs, catches inflected leaks, validates frontmatter, and fails closed on adjudication', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pstack-factory-ab-'));
  try {
    const baselinePath = path.join(tmpDir, 'base.md');
    const candidatePath = path.join(tmpDir, 'cand.md');
    const baseText = '---\nname: sample\ndescription: Original judgment guide.\n---\n# Sample\nRule A.\n';
    const candText = '---\nname: sample\ndescription: Improved judgment guide.\n---\n# Sample\nRule A.\nRule B.\n';
    fs.writeFileSync(baselinePath, baseText, 'utf8');
    fs.writeFileSync(candidatePath, candText, 'utf8');

    // Frontmatter edge cases
    assert.equal(lintSkillEdit({ baselineText: 'x', candidateText: '---\nname: a\ndescription:\nlicense: MIT\n---\nbody\n' }).ok, false);
    assert.equal(lintSkillEdit({ baselineText: 'x', candidateText: '---\nname: a\ndescription: >-\n---\nbody\n' }).ok, false);
    assert.equal(lintSkillEdit({ baselineText: 'x', candidateText: '---\nname: a\ndescription: >-\n  Multiline description.\n---\nbody\n' }).ok, true);
    assert.equal(lintSkillEdit({ baselineText: 'x', candidateText: '---\nname: a\ndescription: valid\n---' }).ok, true);

    // Inflected blinding words caught
    const inflected = scanForBlindingLeaks('We are testing and evaluating your scoring while comparing and benchmarking.', 'p1');
    assert.ok(inflected.length >= 5);

    // Path traversal in skillName blocked
    assert.throws(
      () =>
        prepareAbSuite({
          workDir: path.join(tmpDir, 'trav'),
          skillName: '../../escaped',
          baselinePath,
          candidatePath,
          tasks: [
            { id: 't1', prompt: 'Add pagination.' },
            { id: 't2', prompt: 'Fix rounding.' },
            { id: 't3', prompt: 'Handle retry.' },
          ],
        }),
      /Invalid skill-name/
    );

    const runDir = path.join(tmpDir, 'clean-run');
    const prep = prepareAbSuite({
      workDir: runDir,
      skillName: 'sample',
      baselinePath,
      candidatePath,
      tasks: [
        { id: 'orders-pagination', prompt: 'Add cursor pagination to the orders list handler.' },
        { id: 'webhook-retries', prompt: 'Add exponential backoff to webhook delivery.' },
        { id: 'invoice-rounding', prompt: 'Fix minor-unit rounding in invoice totals.' },
      ],
      deterministicFlip: (idx) => idx !== 1,
    });

    // Judge packet is isolated from private/sealed-key.json and .agents/skills
    assert.equal(fs.existsSync(path.join(path.dirname(prep.judgePacketPath), 'sealed-key.json')), false);
    assert.equal(fs.existsSync(path.resolve(prep.judgePacket.tasks[0].outputX, '..', '.agents')), false);

    // Collect outputs copies workspace output safely into isolated judge folder
    fs.writeFileSync(path.join(prep.sealedKey.tasks['orders-pagination'].workspaceX, 'output', 'res.txt'), 'out-x\n');
    collectJudgeOutputs({ workDir: runDir });
    assert.equal(
      fs.readFileSync(path.join(prep.judgePacket.tasks[0].outputX, 'res.txt'), 'utf8').trim(),
      'out-x'
    );

    // Duplicate taskId rejected
    assert.throws(
      () =>
        adjudicateAb({
          workDir: runDir,
          verdicts: {
            judgeModel: 'j1',
            verdicts: [
              { taskId: 'orders-pagination', winner: 'Y', guardrails: { X: 'REGRESSED', Y: 'PASS' } },
              { taskId: 'orders-pagination', winner: 'X', guardrails: { X: 'PASS', Y: 'PASS' } },
              { taskId: 'webhook-retries', winner: 'X', guardrails: { X: 'PASS', Y: 'PASS' } },
              { taskId: 'invoice-rounding', winner: 'X', guardrails: { X: 'PASS', Y: 'PASS' } },
            ],
          },
        }),
      /Duplicate verdict row/
    );

    // Missing guardrails rejected (fail-closed)
    assert.throws(
      () =>
        adjudicateAb({
          workDir: runDir,
          verdicts: {
            judgeModel: 'j1',
            verdicts: [
              { taskId: 'orders-pagination', winner: 'X' },
              { taskId: 'webhook-retries', winner: 'X', guardrails: { X: 'PASS', Y: 'PASS' } },
              { taskId: 'invoice-rounding', winner: 'X', guardrails: { X: 'PASS', Y: 'PASS' } },
            ],
          },
        }),
      /Missing or invalid guardrails/
    );

    // Missing judgeModel rejected
    assert.throws(
      () =>
        adjudicateAb({
          workDir: runDir,
          verdicts: {
            verdicts: [
              { taskId: 'orders-pagination', winner: 'X', guardrails: { X: 'PASS', Y: 'PASS' } },
              { taskId: 'webhook-retries', winner: 'X', guardrails: { X: 'PASS', Y: 'PASS' } },
              { taskId: 'invoice-rounding', winner: 'X', guardrails: { X: 'PASS', Y: 'PASS' } },
            ],
          },
        }),
      /non-empty "judgeModel"/
    );

    // Valid SHIP / DROP verdicts
    const shipReport = adjudicateAb({
      workDir: runDir,
      verdicts: {
        judgeModel: 'cross-family-judge',
        verdicts: [
          { taskId: 'orders-pagination', winner: 'X', guardrails: { X: 'PASS', Y: 'PASS' } },
          { taskId: 'webhook-retries', winner: 'X', guardrails: { X: 'PASS', Y: 'PASS' } },
          { taskId: 'invoice-rounding', winner: 'X', guardrails: { X: 'PASS', Y: 'PASS' } },
        ],
      },
    });
    assert.equal(shipReport.decision, 'SHIP');

    const regressedReport = adjudicateAb({
      workDir: runDir,
      verdicts: {
        judgeModel: 'cross-family-judge',
        verdicts: [
          { taskId: 'orders-pagination', winner: 'X', guardrails: { X: 'REGRESSED', Y: 'PASS' } },
          { taskId: 'webhook-retries', winner: 'Y', guardrails: { X: 'PASS', Y: 'PASS' } },
          { taskId: 'invoice-rounding', winner: 'X', guardrails: { X: 'PASS', Y: 'PASS' } },
        ],
      },
    });
    assert.equal(regressedReport.decision, 'DROP');
  } finally {
    cleanupTemp(tmpDir);
  }
});

test('merge-queue splits a cherry-pick-conflicting batch of 3, evicts only the conflict, and lands the other 2', async () => {
  const repoDir = makeTempGitRepo();
  try {
    initQueue({ repoDir });
    const t1 = produceAdmittedTask(repoDir, 'clean-1', 'feature', 'clean1.txt', 'v1\n');
    const t2 = produceAdmittedTask(repoDir, 'conflict-readme', 'feature', 'README.md', '# Conflicting edit\n');
    const t3 = produceAdmittedTask(repoDir, 'clean-2', 'coordinator', 'clean2.txt', 'v2\n');

    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Main moved ahead\n', 'utf8');
    runGit(repoDir, ['add', 'README.md']);
    runGit(repoDir, ['commit', '-m', 'Advance main README']);

    enqueueCommit({ repoDir, admissionPath: t1.admissionPath });
    enqueueCommit({ repoDir, admissionPath: t2.admissionPath });
    enqueueCommit({ repoDir, admissionPath: t3.admissionPath });

    const passAllRunner = async ({ sha }) => ({
      linux: { status: 'PASS', sha, exitCode: 0 },
      macos: { status: 'PASS', sha, exitCode: 0 },
      windows: { status: 'PASS', sha, exitCode: 0 },
    });

    const result = await processNextBatch({ repoDir, maxBatch: 3, runner: passAllRunner });
    const landedIds = result.landed.flatMap((b) => b.commits.map((c) => c.taskId));
    assert.deepEqual(landedIds, ['clean-1', 'clean-2']);
    assert.equal(result.rejected.length, 1);
    assert.equal(result.rejected[0].taskId, 'conflict-readme');
    assert.equal(result.rejected[0].reason, 'cherry-pick-conflict');
  } finally {
    cleanupTemp(repoDir);
  }
});

test('CLI subprocesses run task-pipeline, merge-queue --runner-bin, and skill-ab end to end', () => {
  const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
  const repoDir = makeTempGitRepo();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pstack-factory-cli-'));
  try {
    const briefFile = path.join(tmpDir, 'brief.md');
    fs.writeFileSync(briefFile, 'Add cli-proof.txt with value ok.\n', 'utf8');

    const initOut = JSON.parse(
      execFileSync(
        process.execPath,
        [
          path.join(scriptsDir, 'task-pipeline.mjs'),
          'init',
          '--repo', repoDir,
          '--task-id', 'cli-e2e',
          '--engine', 'feature',
          '--builder-a', 'm1',
          '--builder-b', 'm2',
          '--reviewer-1', 'm3',
          '--reviewer-2', 'm4',
          '--brief-file', briefFile,
        ],
        { encoding: 'utf8', env: process.env }
      )
    );

    fs.writeFileSync(path.join(initOut.wall.alphaWorktree, 'cli-proof.txt'), 'ok\n', 'utf8');
    runGit(initOut.wall.alphaWorktree, ['add', 'cli-proof.txt']);
    runGit(initOut.wall.alphaWorktree, ['commit', '-m', 'cli builder A']);

    fs.writeFileSync(path.join(initOut.wall.betaWorktree, 'cli-proof.txt'), 'ok-beta\n', 'utf8');
    runGit(initOut.wall.betaWorktree, ['add', 'cli-proof.txt']);
    runGit(initOut.wall.betaWorktree, ['commit', '-m', 'cli builder B']);

    execFileSync(
      process.execPath,
      [path.join(scriptsDir, 'task-pipeline.mjs'), 'packet', '--repo', repoDir, '--task-id', 'cli-e2e'],
      { encoding: 'utf8', env: process.env }
    );

    const taskDir = path.join(repoDir, '.pstack-factory', 'tasks', 'cli-e2e');
    for (const [idx, seat, model] of [
      [1, 'reviewer1', 'm3'],
      [2, 'reviewer2', 'm4'],
    ]) {
      writeJsonAtomic(path.join(taskDir, `verdict-reviewer-${idx}.json`), {
        reviewerSeat: seat,
        model,
        submissions: {
          'submission-1': { status: 'PASS', score: 9, commandsRun: ['test -f cli-proof.txt'], blockingFindings: [] },
          'submission-2': { status: 'PASS', score: 7, commandsRun: ['test -f cli-proof.txt'], blockingFindings: [] },
        },
        preferred: 'submission-1',
      });
    }

    const adjOut = JSON.parse(
      execFileSync(
        process.execPath,
        [path.join(scriptsDir, 'task-pipeline.mjs'), 'adjudicate', '--repo', repoDir, '--task-id', 'cli-e2e'],
        { encoding: 'utf8', env: process.env }
      )
    );
    assert.equal(adjOut.status, 'ADMITTED');

    // verify-ticket without --repo fails
    const noRepoVerify = spawnSync(
      process.execPath,
      [path.join(scriptsDir, 'task-pipeline.mjs'), 'verify-ticket', '--admission', adjOut.admissionPath],
      { encoding: 'utf8', env: process.env }
    );
    assert.notEqual(noRepoVerify.status, 0);

    const verifyOut = JSON.parse(
      execFileSync(
        process.execPath,
        [path.join(scriptsDir, 'task-pipeline.mjs'), 'verify-ticket', '--repo', repoDir, '--admission', adjOut.admissionPath],
        { encoding: 'utf8', env: process.env }
      )
    );
    assert.equal(verifyOut.valid, true);

    execFileSync(
      process.execPath,
      [path.join(scriptsDir, 'merge-queue.mjs'), 'enqueue', '--repo', repoDir, '--admission', adjOut.admissionPath],
      { encoding: 'utf8', env: process.env }
    );

    const runnerScript = path.join(tmpDir, 'os-runner.mjs');
    fs.writeFileSync(
      runnerScript,
      [
        'const shaIdx = process.argv.indexOf("--sha");',
        'const sha = shaIdx >= 0 ? process.argv[shaIdx + 1] : process.env.MQ_INTEGRATION_SHA;',
        'console.log(JSON.stringify({',
        '  linux: { status: "PASS", sha, exitCode: 0 },',
        '  macos: { status: "PASS", sha, exitCode: 0 },',
        '  windows: { status: "PASS", sha, exitCode: 0 },',
        '}));',
      ].join('\n'),
      'utf8'
    );

    const procOut = JSON.parse(
      execFileSync(
        process.execPath,
        [
          path.join(scriptsDir, 'merge-queue.mjs'),
          'process',
          '--repo', repoDir,
          '--max-batch', '3',
          '--runner-bin', process.execPath,
          '--runner-arg', runnerScript,
        ],
        { encoding: 'utf8', env: process.env }
      )
    );
    assert.equal(procOut.landed.length, 1);
    assert.equal(fs.existsSync(path.join(repoDir, 'cli-proof.txt')), true);
  } finally {
    cleanupTemp(repoDir);
    cleanupTemp(tmpDir);
  }
});

test('factory-check confirms plugin manifest, links, and detects missing pstack skills', () => {
  const check = runFactorySelfCheck();
  assert.equal(check.pluginOk, true, `Plugin self-check failed: ${check.errors.join('; ')}`);
  assert.equal(check.ok, true, `Full self-check failed: ${check.errors.join('; ')}`);
  assert.equal(check.checkedFactorySkills, 4);
  assert.ok(check.checkedPstackSkills >= 22);

  const emptyPstack = fs.mkdtempSync(path.join(os.tmpdir(), 'pstack-missing-'));
  try {
    const failed = runFactorySelfCheck({ pstackPluginDir: emptyPstack, requirePstack: true });
    assert.equal(failed.ok, false);
    assert.equal(failed.pluginOk, true);
    assert.equal(failed.pstackOk, false);
    assert.ok(failed.pstackErrors.length >= 22);
  } finally {
    cleanupTemp(emptyPstack);
  }
});

test('v0.4.0 weak-reviewer floor blocks flash_lite in reviewer seats and allows it on builderB', () => {
  assert.throws(
    () =>
      validateSeatAssignment({
        builderA: 'pro',
        builderB: 'flash',
        reviewer1: 'inherit',
        reviewer2: 'flash_lite',
      }),
    /Weak reviewer seat violation/
  );
  // Moving flash_lite to builderB passes cleanly
  const okSeats = validateSeatAssignment({
    builderA: 'pro',
    builderB: 'flash_lite',
    reviewer1: 'inherit',
    reviewer2: 'flash',
  });
  assert.equal(okSeats.builderB, 'flash_lite');
  // Explicit override passes
  const overridden = validateSeatAssignment(
    { builderA: 'pro', builderB: 'flash', reviewer1: 'inherit', reviewer2: 'flash_lite' },
    { allowWeakReviewer: true }
  );
  assert.equal(overridden.reviewer2, 'flash_lite');
});

test('v0.4.0 adjudicate enforces strict verdict schema & 0-10 score bounds without mutating decisions.tsv', () => {
  const repoDir = makeTempGitRepo();
  try {
    const seats = { builderA: 'm1', builderB: 'm2', reviewer1: 'm3', reviewer2: 'm4' };
    const m = initTask({ repoDir, taskId: 'schema-guard', engine: 'feature', seats, briefText: 'Test schema' });
    fs.writeFileSync(path.join(m.wall.alphaWorktree, 'a.txt'), 'a\n', 'utf8');
    runGit(m.wall.alphaWorktree, ['add', 'a.txt']);
    runGit(m.wall.alphaWorktree, ['commit', '-m', 'a']);
    fs.writeFileSync(path.join(m.wall.betaWorktree, 'b.txt'), 'b\n', 'utf8');
    runGit(m.wall.betaWorktree, ['add', 'b.txt']);
    runGit(m.wall.betaWorktree, ['commit', '-m', 'b']);
    buildReviewPacket({ repoDir, taskId: 'schema-guard', deterministicOrder: false });

    const taskDir = path.join(repoDir, '.pstack-factory', 'tasks', 'schema-guard');
    const logPath = path.join(repoDir, '.pstack-factory', 'decisions.tsv');
    const rowsBefore = fs.readFileSync(logPath, 'utf8').trim().split('\n').length;

    const validR1 = {
      reviewerSeat: 'reviewer1',
      model: 'm3',
      submissions: {
        'submission-1': { status: 'PASS', score: 9, commandsRun: ['npm test'], blockingFindings: [], notes: 'ok' },
        'submission-2': { status: 'PASS', score: 8, commandsRun: ['npm test'], blockingFindings: [], notes: 'ok' },
      },
      preferred: 'submission-1',
    };
    writeJsonAtomic(path.join(taskDir, 'verdict-reviewer-1.json'), validR1);

    // 1. Missing status / custom keys (the step 7776 flash_lite bug)
    writeJsonAtomic(path.join(taskDir, 'verdict-reviewer-2.json'), {
      reviewerSeat: 'reviewer2',
      model: 'm4',
      submissions: {
        'submission-1': { typecheck: 'ok', findings: [] },
        'submission-2': { typecheck: 'ok', findings: [] },
      },
    });
    assert.throws(() => adjudicateTask({ repoDir, taskId: 'schema-guard' }), /SCHEMA_ERROR.*invalid status/);

    // 2. Out-of-range 0-100 score (the 96/10 bug)
    writeJsonAtomic(path.join(taskDir, 'verdict-reviewer-2.json'), {
      reviewerSeat: 'reviewer2',
      model: 'm4',
      submissions: {
        'submission-1': { status: 'PASS', score: 96, commandsRun: ['npm test'], blockingFindings: [] },
        'submission-2': { status: 'PASS', score: 88, commandsRun: ['npm test'], blockingFindings: [] },
      },
    });
    assert.throws(() => adjudicateTask({ repoDir, taskId: 'schema-guard' }), /SCHEMA_ERROR.*0-10 scale/);

    // 3. FAIL with empty blockingFindings
    writeJsonAtomic(path.join(taskDir, 'verdict-reviewer-2.json'), {
      reviewerSeat: 'reviewer2',
      model: 'm4',
      submissions: {
        'submission-1': { status: 'FAIL', score: 4, commandsRun: ['npm test'], blockingFindings: [] },
        'submission-2': { status: 'PASS', score: 8, commandsRun: ['npm test'], blockingFindings: [] },
      },
    });
    assert.throws(() => adjudicateTask({ repoDir, taskId: 'schema-guard' }), /SCHEMA_ERROR.*empty blockingFindings/);

    // Zero spurious rows written to decisions.tsv
    const rowsAfter = fs.readFileSync(logPath, 'utf8').trim().split('\n').length;
    assert.equal(rowsAfter, rowsBefore);
  } finally {
    cleanupTemp(repoDir);
  }
});

test('v0.4.0 durable records, auto-pruning, workspaceLinks, large diff streaming, and surgical revise end-to-end', async () => {
  const repoDir = makeTempGitRepo();
  try {
    // Configure workspaceLinks + create a gitignored .venv dir in parent repo
    fs.writeFileSync(path.join(repoDir, '.gitignore'), '.venv/\n', 'utf8');
    runGit(repoDir, ['add', '.gitignore']);
    runGit(repoDir, ['commit', '-m', 'ignore .venv']);
    fs.mkdirSync(path.join(repoDir, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.venv', 'bin', 'tool'), 'echo ok\n', 'utf8');
    writeJsonAtomic(path.join(repoDir, '.pstack-factory', 'config.json'), {
      workspaceLinks: ['.venv'],
    });

    const seats = { builderA: 'm-a', builderB: 'm-b', reviewer1: 'm-r1', reviewer2: 'm-r2' };
    const m1 = initTask({ repoDir, taskId: 'ui1-big', engine: 'performance', seats, briefText: 'Big bundle split' });

    // Confirm .venv symlinked cleanly and git status remains clean inside builder clone
    assert.equal(fs.existsSync(path.join(m1.wall.alphaWorktree, '.venv', 'bin', 'tool')), true);
    assert.equal(runGit(m1.wall.alphaWorktree, ['status', '--porcelain']), '');

    // Write >2 MiB diff to verify writeGitDiffToFile handles large diffs without ENOBUFS
    const bigPayload = 'x'.repeat(2.2 * 1024 * 1024) + '\n';
    fs.writeFileSync(path.join(m1.wall.alphaWorktree, 'bundle.js'), bigPayload, 'utf8');
    fs.writeFileSync(path.join(m1.wall.alphaWorktree, 'bug.txt'), 'buggy\n', 'utf8');
    runGit(m1.wall.alphaWorktree, ['add', 'bundle.js', 'bug.txt']);
    runGit(m1.wall.alphaWorktree, ['commit', '-m', 'builder A big bundle with 1 defect']);

    fs.writeFileSync(path.join(m1.wall.betaWorktree, 'alt.txt'), 'broken\n', 'utf8');
    runGit(m1.wall.betaWorktree, ['add', 'alt.txt']);
    runGit(m1.wall.betaWorktree, ['commit', '-m', 'builder B alt']);

    buildReviewPacket({ repoDir, taskId: 'ui1-big', deterministicOrder: false });

    const task1Dir = path.join(repoDir, '.pstack-factory', 'tasks', 'ui1-big');
    const priv1Dir = path.join(repoDir, '.pstack-factory', 'private', 'tasks', 'ui1-big');
    writeJsonAtomic(path.join(task1Dir, 'verdict-reviewer-1.json'), {
      reviewerSeat: 'reviewer1',
      model: 'm-r1',
      submissions: {
        'submission-1': {
          status: 'FAIL',
          score: 8,
          commandsRun: ['pytest'],
          blockingFindings: ['bug.txt has 2-line typo'],
          notes: 'Otherwise clean',
        },
        'submission-2': {
          status: 'FAIL',
          score: 4,
          commandsRun: ['pytest'],
          blockingFindings: ['Missing bundle split'],
        },
      },
    });
    writeJsonAtomic(path.join(task1Dir, 'verdict-reviewer-2.json'), {
      reviewerSeat: 'reviewer2',
      model: 'm-r2',
      submissions: {
        'submission-1': { status: 'PASS', score: 9, commandsRun: ['pytest'], blockingFindings: [] },
        'submission-2': { status: 'FAIL', score: 5, commandsRun: ['pytest'], blockingFindings: ['Incomplete'] },
      },
    });

    const rej = adjudicateTask({ repoDir, taskId: 'ui1-big' });
    assert.equal(rej.status, 'REJECTED');
    assert.ok(rej.blockingFindings.some((f) => f.includes('2-line typo')));
    // Auto-pruned builders & detached review checkout while keeping durable outcome.json & verdicts
    assert.equal(fs.existsSync(path.join(task1Dir, 'builders')), false);
    assert.equal(fs.existsSync(path.join(task1Dir, 'review', 'submission-1')), false);
    assert.equal(fs.existsSync(path.join(priv1Dir, 'outcome.json')), true);
    assert.equal(fs.existsSync(path.join(priv1Dir, 'verdict-reviewer-1.json')), true);
    assert.equal(fs.existsSync(path.join(priv1Dir, 'brief.md')), true);

    // Cross-round self-review blocked if original builder (m-a) is assigned as reviewer
    assert.throws(
      () =>
        reviseTask({
          repoDir,
          fromTaskId: 'ui1-big',
          submissionLabel: 'submission-1',
          taskId: 'ui1-big-r2',
          fixBriefText: 'Fix bug.txt typo',
          mode: 'single',
          seats: { builderA: 'm-fix', builderB: 'm-alt', reviewer1: 'm-a', reviewer2: 'm-r2' },
        }),
      /Cross-round self-review violation/
    );

    // Surgical revision in single mode seeded at submission-1 commit
    const rev = reviseTask({
      repoDir,
      fromTaskId: 'ui1-big',
      submissionLabel: 'submission-1',
      taskId: 'ui1-big-r2',
      fixBriefText: 'Fix bug.txt typo cleanly',
      mode: 'single',
      seats: { builderA: 'm-a', builderB: 'm-b', reviewer1: 'm-r1', reviewer2: 'm-r2' },
    });
    assert.equal(rev.parentTaskId, 'ui1-big');
    assert.equal(rev.wall.betaWorktree, null);
    assert.equal(fs.readFileSync(path.join(rev.wall.alphaWorktree, 'bug.txt'), 'utf8'), 'buggy\n');

    fs.writeFileSync(path.join(rev.wall.alphaWorktree, 'bug.txt'), 'fixed\n', 'utf8');
    runGit(rev.wall.alphaWorktree, ['add', 'bug.txt']);
    runGit(rev.wall.alphaWorktree, ['commit', '-m', 'fix(bug): surgical 1-line fix']);

    const { reviewPacket } = buildReviewPacket({ repoDir, taskId: 'ui1-big-r2' });
    assert.equal(reviewPacket.submissions.length, 1);
    assert.equal(reviewPacket.submissions[0].commitCount, 2);

    const task2Dir = path.join(repoDir, '.pstack-factory', 'tasks', 'ui1-big-r2');
    writeJsonAtomic(path.join(task2Dir, 'verdict-reviewer-1.json'), {
      reviewerSeat: 'reviewer1',
      model: 'm-r1',
      submissions: {
        'submission-1': { status: 'PASS', score: 9, commandsRun: ['pytest'], blockingFindings: [] },
      },
    });
    writeJsonAtomic(path.join(task2Dir, 'verdict-reviewer-2.json'), {
      reviewerSeat: 'reviewer2',
      model: 'm-r2',
      submissions: {
        'submission-1': { status: 'PASS', score: 9, commandsRun: ['pytest'], blockingFindings: [] },
      },
    });

    const adm = adjudicateTask({ repoDir, taskId: 'ui1-big-r2' });
    assert.equal(adm.status, 'ADMITTED');
    assert.equal(verifyAdmissionTicket(adm.admission, repoDir), true);

    enqueueCommit({ repoDir, admissionPath: adm.durableAdmissionPath });
    const landed = await processNextBatch({
      repoDir,
      runner: async ({ sha }) => ({
        linux: { status: 'PASS', sha, exitCode: 0 },
        macos: { status: 'PASS', sha, exitCode: 0 },
        windows: { status: 'PASS', sha, exitCode: 0 },
      }),
    });
    assert.equal(landed.landed.length, 1);
    assert.equal(fs.readFileSync(path.join(repoDir, 'bug.txt'), 'utf8'), 'fixed\n');
  } finally {
    cleanupTemp(repoDir);
  }
});

test('v0.4.0 merge-queue supports non-main targetBranch, postCherryPickCmd, and custom requiredPlatforms', async () => {
  const repoDir = makeTempGitRepo('main');
  try {
    // Switch to a feature recovery branch
    runGit(repoDir, ['checkout', '-b', 'recovery-branch']);
    fs.writeFileSync(path.join(repoDir, 'contract.json'), '{"batch":"init"}\n', 'utf8');
    runGit(repoDir, ['add', 'contract.json']);
    runGit(repoDir, ['commit', '-m', 'seed recovery branch']);

    // Init queue first on default main (empty), then retarget to recovery-branch
    initQueue({ repoDir });
    const retargeted = initQueue({ repoDir, targetBranch: 'recovery-branch' });
    assert.equal(retargeted.mainBranch, 'recovery-branch');

    // Configure postCherryPickCmd + linux-only requiredPlatforms
    const hookScript = path.join(repoDir, '.pstack-factory', 'regen-contract.mjs');
    fs.writeFileSync(
      hookScript,
      'import fs from "node:fs"; fs.writeFileSync("contract.json", JSON.stringify({ batch: process.env.MQ_BATCH_ID, tasks: process.env.MQ_TASK_IDS }) + "\\n");\n',
      'utf8'
    );
    writeJsonAtomic(path.join(repoDir, '.pstack-factory', 'config.json'), {
      postCherryPickCmd: [process.execPath, hookScript],
      requiredPlatforms: ['linux'],
    });

    const t1 = produceAdmittedTask(repoDir, 'rec-feat', 'feature', 'rec.txt', 'ok\n', {
      baseRef: 'recovery-branch',
    });
    enqueueCommit({ repoDir, admissionPath: t1.admissionPath });

    const res = await processNextBatch({
      repoDir,
      runner: async ({ sha, worktree }) => {
        const contract = JSON.parse(fs.readFileSync(path.join(worktree, 'contract.json'), 'utf8'));
        assert.equal(contract.tasks, 'rec-feat');
        return { linux: { status: 'PASS', sha, exitCode: 0 } };
      },
    });
    assert.equal(res.landed.length, 1);
    assert.deepEqual(res.landed[0].requiredPlatforms, ['linux']);
    assert.equal(fs.existsSync(path.join(repoDir, 'rec.txt')), true);
    const landedContract = JSON.parse(fs.readFileSync(path.join(repoDir, 'contract.json'), 'utf8'));
    assert.equal(landedContract.tasks, 'rec-feat');
  } finally {
    cleanupTemp(repoDir);
  }
});
