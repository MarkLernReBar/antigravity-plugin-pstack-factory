import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runGit, writeJsonAtomic } from '../scripts/common.mjs';
import {
  adjudicateTask,
  buildReviewPacket,
  initTask,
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
  lintSkillEdit,
  prepareAbSuite,
  scanForBlindingLeaks,
} from '../scripts/skill-ab.mjs';
import { runFactorySelfCheck } from '../scripts/factory-check.mjs';

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pstack-factory-test-'));
  runGit(dir, ['init', '-b', 'main']);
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

function produceAdmittedTask(repoDir, taskId, engine, fileName, content) {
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
    baseRef: 'main',
    seats,
    briefText: `Add ${fileName} with verified output.`,
  });

  // Builder A writes clean solution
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

test('task-pipeline enforces 4 distinct models and forbids self-review', () => {
  assert.throws(
    () =>
      validateSeatAssignment({
        builderA: 'model-a',
        builderB: 'model-b',
        reviewer1: 'model-a',
        reviewer2: 'model-d',
      }),
    /Self-review violation/
  );

  assert.throws(
    () =>
      validateSeatAssignment({
        builderA: 'model-a',
        builderB: 'model-a',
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
        reviewer1: 'model-c',
        reviewer2: 'model-c',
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

test('task-pipeline rejects tampered admission tickets and missing reviewer proof', () => {
  const repoDir = makeTempGitRepo();
  try {
    const { admission } = produceAdmittedTask(repoDir, 't-tamper', 'feature', 'a.txt', 'ok\n');
    assert.equal(verifyAdmissionTicket(admission, repoDir), true);

    const tampered = { ...admission, combinedScore: 999 };
    assert.throws(() => verifyAdmissionTicket(tampered, repoDir), /digest verification failed/);

    const noProof = {
      ...admission,
      verdicts: {
        ...admission.verdicts,
        reviewer2: { ...admission.verdicts.reviewer2, commandsRun: [] },
      },
    };
    assert.throws(() => verifyAdmissionTicket(noProof), /no proof commands/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('merge-queue rejects batch sizes > 3 and mismatched OS SHAs', () => {
  assert.throws(
    () =>
      validateOsVerdicts(
        {
          linux: { status: 'PASS', sha: 'aaa' },
          macos: { status: 'PASS', sha: 'bbb' },
          windows: { status: 'PASS', sha: 'aaa' },
        },
        'aaa'
      ),
    /SHA mismatch on macos/
  );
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

    // Reject maxBatch > 3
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

    const landedTaskIds = result.landed.flatMap((b) => b.commits.map((c) => c.taskId));
    assert.deepEqual(landedTaskIds, ['feat-1', 'coord-2']);

    // Verify actual git main contains good1.txt and good2.txt, and NOT bad.txt!
    assert.equal(fs.existsSync(path.join(repoDir, 'good1.txt')), true);
    assert.equal(fs.existsSync(path.join(repoDir, 'good2.txt')), true);
    assert.equal(fs.existsSync(path.join(repoDir, 'bad.txt')), false);

    // Verify batch was actually split (initial batch of 3 failed -> split -> isolated bad commit)
    assert.ok(testedBatches.length >= 4, `Expected bisection runs, got ${testedBatches.length}`);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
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

    // Fails ONLY when both part1.txt AND part2.txt exist together!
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
    assert.equal(fs.existsSync(path.join(repoDir, 'part1.txt')), true);
    assert.equal(fs.existsSync(path.join(repoDir, 'part2.txt')), false);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('skill-ab blocks blinding leaks, enforces skill boundary lint, and ships only strict wins', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pstack-factory-ab-'));
  try {
    const baselinePath = path.join(tmpDir, 'base.md');
    const candidatePath = path.join(tmpDir, 'cand.md');
    const baseText = '---\nname: sample\ndescription: Original judgment guide.\n---\n# Sample\nRule A.\n';
    const candText = '---\nname: sample\ndescription: Improved judgment guide.\n---\n# Sample\nRule A.\nRule B.\n';
    fs.writeFileSync(baselinePath, baseText, 'utf8');
    fs.writeFileSync(candidatePath, candText, 'utf8');

    const lint = lintSkillEdit({ baselineText: baseText, candidateText: candText });
    assert.equal(lint.ok, true);

    const leaks = scanForBlindingLeaks('Run this benchmark candidate now', 'prompt');
    assert.ok(leaks.length >= 2);

    // Reject leaky prompt during prepare
    assert.throws(
      () =>
        prepareAbSuite({
          workDir: path.join(tmpDir, 'bad-run'),
          skillName: 'sample',
          baselinePath,
          candidatePath,
          tasks: [
            { id: 'order-1', prompt: 'Add pagination to orders endpoint.' },
            { id: 'order-2', prompt: 'Compare this candidate benchmark.' },
            { id: 'order-3', prompt: 'Fix retry delay on webhook handler.' },
          ],
        }),
      /Blinding violation/
    );

    // Clean organic prompts succeed
    const runDir = path.join(tmpDir, 'clean-run');
    prepareAbSuite({
      workDir: runDir,
      skillName: 'sample',
      baselinePath,
      candidatePath,
      tasks: [
        { id: 'orders-pagination', prompt: 'Add cursor pagination to the orders list handler.' },
        { id: 'webhook-retries', prompt: 'Add exponential backoff to webhook delivery.' },
        { id: 'invoice-rounding', prompt: 'Fix minor-unit rounding in invoice totals.' },
      ],
      // Deterministic placement: task 0 -> X=candidate, task 1 -> X=baseline, task 2 -> X=candidate
      deterministicFlip: (idx) => idx !== 1,
    });

    // Candidate wins 2-1 with 0 guardrail regressions -> SHIP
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
    assert.equal(shipReport.tally.candidateWins, 2);
    assert.equal(shipReport.tally.baselineWins, 1);

    // Same win count, but candidate regresses a guardrail -> DROP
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
    assert.equal(regressedReport.tally.candidateGuardrailRegressions, 1);

    // Tie (1-1-1) -> DROP
    const tieReport = adjudicateAb({
      workDir: runDir,
      verdicts: {
        judgeModel: 'cross-family-judge',
        verdicts: [
          { taskId: 'orders-pagination', winner: 'X', guardrails: { X: 'PASS', Y: 'PASS' } },
          { taskId: 'webhook-retries', winner: 'X', guardrails: { X: 'PASS', Y: 'PASS' } },
          { taskId: 'invoice-rounding', winner: 'TIE', guardrails: { X: 'PASS', Y: 'PASS' } },
        ],
      },
    });
    assert.equal(tieReport.decision, 'DROP');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('merge-queue blocks fast-forward when tracked working tree has uncommitted edits', async () => {
  const repoDir = makeTempGitRepo();
  try {
    initQueue({ repoDir });
    const t1 = produceAdmittedTask(repoDir, 'dirty-check', 'feature', 'clean.txt', 'ok\n');
    enqueueCommit({ repoDir, admissionPath: t1.admissionPath });
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'uncommitted edit\n', 'utf8');

    await assert.rejects(
      () =>
        processNextBatch({
          repoDir,
          maxBatch: 3,
          runner: async ({ sha }) => ({
            linux: { status: 'PASS', sha, exitCode: 0 },
            macos: { status: 'PASS', sha, exitCode: 0 },
            windows: { status: 'PASS', sha, exitCode: 0 },
          }),
        }),
      /working tree has uncommitted changes/
    );
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('merge-queue splits a cherry-pick-conflicting batch of 3, evicts only the conflict, and lands the other 2', async () => {
  const repoDir = makeTempGitRepo();
  try {
    initQueue({ repoDir });
    const t1 = produceAdmittedTask(repoDir, 'clean-1', 'feature', 'clean1.txt', 'v1\n');
    const t2 = produceAdmittedTask(repoDir, 'conflict-readme', 'feature', 'README.md', '# Conflicting edit\n');
    const t3 = produceAdmittedTask(repoDir, 'clean-2', 'coordinator', 'clean2.txt', 'v2\n');

    // Advance main on README.md so t2 conflicts on cherry-pick while t1 and t3 remain clean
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
    assert.equal(fs.existsSync(path.join(repoDir, 'clean1.txt')), true);
    assert.equal(fs.existsSync(path.join(repoDir, 'clean2.txt')), true);
    assert.equal(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8'), '# Main moved ahead\n');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('CLI subprocesses run task-pipeline, merge-queue --runner-cmd, and skill-ab end to end', () => {
  const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
  const repoDir = makeTempGitRepo();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pstack-factory-cli-'));
  try {
    const briefFile = path.join(tmpDir, 'brief.md');
    fs.writeFileSync(briefFile, 'Add cli-proof.txt with value ok.\n', 'utf8');

    const initOut = JSON.parse(
      execFileSync(
        'node',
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
        { encoding: 'utf8' }
      )
    );

    fs.writeFileSync(path.join(initOut.wall.alphaWorktree, 'cli-proof.txt'), 'ok\n', 'utf8');
    runGit(initOut.wall.alphaWorktree, ['add', 'cli-proof.txt']);
    runGit(initOut.wall.alphaWorktree, ['commit', '-m', 'cli builder A']);

    execFileSync(
      'node',
      [path.join(scriptsDir, 'task-pipeline.mjs'), 'packet', '--repo', repoDir, '--task-id', 'cli-e2e'],
      { encoding: 'utf8' }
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
        },
        preferred: 'submission-1',
      });
    }

    const adjOut = JSON.parse(
      execFileSync(
        'node',
        [path.join(scriptsDir, 'task-pipeline.mjs'), 'adjudicate', '--repo', repoDir, '--task-id', 'cli-e2e'],
        { encoding: 'utf8' }
      )
    );
    assert.equal(adjOut.status, 'ADMITTED');

    const verifyOut = JSON.parse(
      execFileSync(
        'node',
        [path.join(scriptsDir, 'task-pipeline.mjs'), 'verify-ticket', '--repo', repoDir, '--admission', adjOut.admissionPath],
        { encoding: 'utf8' }
      )
    );
    assert.equal(verifyOut.valid, true);

    execFileSync(
      'node',
      [path.join(scriptsDir, 'merge-queue.mjs'), 'enqueue', '--repo', repoDir, '--admission', adjOut.admissionPath],
      { encoding: 'utf8' }
    );

    const runnerScript = path.join(tmpDir, 'os-runner.mjs');
    fs.writeFileSync(
      runnerScript,
      [
        'const shaIdx = process.argv.indexOf("--sha");',
        'const sha = shaIdx >= 0 ? process.argv[shaIdx + 1] : process.env.MQ_INTEGRATION_SHA;',
        'console.log(JSON.stringify({',
        '  linux: { status: "PASS", sha },',
        '  macos: { status: "PASS", sha },',
        '  windows: { status: "PASS", sha },',
        '}));',
      ].join('\n'),
      'utf8'
    );

    const runnerCmd = `"${process.execPath}" "${runnerScript}"`;
    const procOut = JSON.parse(
      execFileSync(
        process.execPath,
        [path.join(scriptsDir, 'merge-queue.mjs'), 'process', '--repo', repoDir, '--max-batch', '3', '--runner-cmd', runnerCmd],
        { encoding: 'utf8' }
      )
    );
    assert.equal(procOut.landed.length, 1);
    assert.equal(fs.readFileSync(path.join(repoDir, 'cli-proof.txt'), 'utf8').trim(), 'ok');

    const statusOut = JSON.parse(
      execFileSync('node', [path.join(scriptsDir, 'merge-queue.mjs'), 'status', '--repo', repoDir], { encoding: 'utf8' })
    );
    assert.equal(statusOut.pendingCount, 0);
    assert.equal(statusOut.landedBatches, 1);

    // skill-ab CLI lint-edit check
    const baseSkill = path.join(tmpDir, 'base.md');
    const candSkill = path.join(tmpDir, 'cand.md');
    fs.writeFileSync(baseSkill, '---\nname: dp\ndescription: v1\n---\nRule 1\n', 'utf8');
    fs.writeFileSync(candSkill, '---\nname: dp\ndescription: v2\n---\nRule 1\nRule 2\n', 'utf8');
    const lintOut = JSON.parse(
      execFileSync(
        'node',
        [path.join(scriptsDir, 'skill-ab.mjs'), 'lint-edit', '--baseline', baseSkill, '--candidate', candSkill],
        { encoding: 'utf8' }
      )
    );
    assert.equal(lintOut.ok, true);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('factory-check confirms plugin manifest, links, and detects missing pstack skills', () => {
  const check = runFactorySelfCheck();
  assert.equal(check.pluginOk, true, `Plugin self-check failed: ${check.errors.join('; ')}`);
  assert.equal(check.ok, true, `Full self-check failed: ${check.errors.join('; ')}`);
  assert.equal(check.checkedFactorySkills, 4);
  assert.ok(check.checkedPstackSkills >= 22);

  // Negative proof: missing pstack skills directory must fail when requirePstack=true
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
