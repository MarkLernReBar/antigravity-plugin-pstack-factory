#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  appendDecisionRow,
  ensureFactoryDir,
  parseCliArgs,
  readJson,
  requireFlag,
  runGit,
  writeJsonAtomic,
} from './common.mjs';
import { verifyAdmissionTicket } from './task-pipeline.mjs';

export const MAX_BATCH_SIZE = 3;
export const REQUIRED_PLATFORMS = ['linux', 'macos', 'windows'];

function queueDirFor(repoDir) {
  return path.join(path.resolve(repoDir), '.pstack-factory', 'queue');
}

function stateFileFor(repoDir) {
  return path.join(queueDirFor(repoDir), 'state.json');
}

export function initQueue({ repoDir, mainBranch = 'main' }) {
  const absRepo = path.resolve(repoDir);
  ensureFactoryDir(absRepo);
  const statePath = stateFileFor(absRepo);
  fs.mkdirSync(path.join(queueDirFor(absRepo), 'receipts'), { recursive: true });
  if (fs.existsSync(statePath)) {
    return readJson(statePath);
  }
  const state = {
    version: 1,
    mainBranch,
    maxBatchSize: MAX_BATCH_SIZE,
    pending: [],
    landed: [],
    rejected: [],
    batchesRun: 0,
  };
  writeJsonAtomic(statePath, state);
  return state;
}

export function enqueueCommit({ repoDir, admissionPath }) {
  const absRepo = path.resolve(repoDir);
  const state = initQueue({ repoDir: absRepo });
  const ticket = readJson(admissionPath);

  verifyAdmissionTicket(ticket, absRepo);

  const duplicate = state.pending.find(
    (item) => item.taskId === ticket.taskId || item.commitSha === ticket.commitSha
  );
  if (duplicate) {
    throw new Error(`Commit ${ticket.commitSha} (task ${ticket.taskId}) is already queued.`);
  }

  const item = {
    taskId: ticket.taskId,
    engine: ticket.engine,
    commitSha: ticket.commitSha,
    patchId: ticket.patchId,
    admissionPath: path.resolve(admissionPath),
    enqueuedAt: new Date().toISOString(),
  };

  state.pending.push(item);
  writeJsonAtomic(stateFileFor(absRepo), state);
  appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
    phase: 'mq-enqueue',
    decision: `Queued ${item.taskId} (${item.engine})`,
    why: 'Passed blind 2x2 4-model review',
    evidence: `sha=${item.commitSha.slice(0, 10)}`,
    result: `queue_depth=${state.pending.length}`,
  });
  return item;
}

export function validateOsVerdicts(osResults, expectedSha) {
  const failedPlatforms = [];
  for (const platform of REQUIRED_PLATFORMS) {
    const entry = osResults?.[platform];
    if (!entry) {
      throw new Error(`Missing OS verdict for required platform "${platform}".`);
    }
    if (entry.sha !== expectedSha) {
      throw new Error(
        `OS verdict SHA mismatch on ${platform}: expected ${expectedSha}, got ${entry.sha}.`
      );
    }
    if (entry.status !== 'PASS') {
      failedPlatforms.push({
        platform,
        status: entry.status,
        exitCode: entry.exitCode ?? 1,
        log: entry.log || '',
      });
    }
  }
  return {
    passed: failedPlatforms.length === 0,
    failedPlatforms,
  };
}

function buildIntegrationBatch(repoDir, mainBranch, items, batchId) {
  const absRepo = path.resolve(repoDir);
  const baseMainSha = runGit(absRepo, ['rev-parse', mainBranch]);
  const worktreeDir = path.join(
    queueDirFor(absRepo),
    'worktrees',
    `${batchId}-${crypto.randomBytes(3).toString('hex')}`
  );
  fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });
  runGit(absRepo, ['worktree', 'add', '--detach', worktreeDir, baseMainSha]);

  const applied = [];
  try {
    for (const item of items) {
      try {
        runGit(worktreeDir, ['cherry-pick', item.commitSha]);
        applied.push(item);
      } catch (err) {
        try {
          runGit(worktreeDir, ['cherry-pick', '--abort']);
        } catch {
          // Ignore if no cherry-pick in progress.
        }
        return {
          ok: false,
          conflictItem: item,
          baseMainSha,
          worktreeDir,
          error: err.stderr ? String(err.stderr) : err.message,
        };
      }
    }
    const integrationSha = runGit(worktreeDir, ['rev-parse', 'HEAD']);
    return { ok: true, baseMainSha, integrationSha, worktreeDir, applied };
  } catch (err) {
    cleanupWorktree(absRepo, worktreeDir);
    throw err;
  }
}

function cleanupWorktree(repoDir, worktreeDir) {
  if (!worktreeDir) return;
  try {
    runGit(repoDir, ['worktree', 'remove', '--force', worktreeDir]);
  } catch {
    fs.rmSync(worktreeDir, { recursive: true, force: true });
  }
}

function fastForwardMain(repoDir, mainBranch, expectedOldSha, newSha) {
  const absRepo = path.resolve(repoDir);
  const currentMain = runGit(absRepo, ['rev-parse', mainBranch]);
  if (currentMain !== expectedOldSha) {
    throw new Error(
      `Concurrent main move detected: expected ${expectedOldSha}, actual ${currentMain}.`
    );
  }

  let headBranch = '';
  try {
    headBranch = runGit(absRepo, ['symbolic-ref', '--short', 'HEAD']);
  } catch {
    headBranch = '';
  }

  if (headBranch === mainBranch) {
    const dirty = runGit(absRepo, ['status', '--porcelain', '--', '.', ':!.pstack-factory']);
    if (dirty) {
      throw new Error(
        `Cannot fast-forward checked-out ${mainBranch}: working tree has uncommitted changes.`
      );
    }
    runGit(absRepo, ['merge', '--ff-only', newSha]);
  } else {
    runGit(absRepo, ['update-ref', `refs/heads/${mainBranch}`, newSha, expectedOldSha]);
  }

  const verifiedMain = runGit(absRepo, ['rev-parse', mainBranch]);
  if (verifiedMain !== newSha) {
    throw new Error(`Post-landing verification failed: main is ${verifiedMain}, expected ${newSha}.`);
  }
  return verifiedMain;
}

function makeShellRunner(runnerCmd) {
  return ({ sha, worktree, batchId, items }) => {
    const raw = execFileSync(
      'sh',
      [
        '-c',
        `${runnerCmd} --sha "$1" --worktree "$2" --batch-id "$3"`,
        '--',
        sha,
        worktree,
        batchId,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          MQ_BATCH_ID: batchId,
          MQ_INTEGRATION_SHA: sha,
          MQ_WORKTREE: worktree,
          MQ_TASK_IDS: items.map((i) => i.taskId).join(','),
        },
        maxBuffer: 16 * 1024 * 1024,
      }
    );
    return JSON.parse(raw);
  };
}

export async function processNextBatch({
  repoDir,
  maxBatch = MAX_BATCH_SIZE,
  runner,
}) {
  if (!Number.isInteger(maxBatch) || maxBatch < 1 || maxBatch > MAX_BATCH_SIZE) {
    throw new Error(`Invalid maxBatch=${maxBatch}: must be an integer between 1 and ${MAX_BATCH_SIZE}.`);
  }
  if (typeof runner !== 'function') {
    throw new Error('A cross-OS runner function or --runner-cmd is required.');
  }

  const absRepo = path.resolve(repoDir);
  const state = initQueue({ repoDir: absRepo });
  if (state.pending.length === 0) {
    return { processed: 0, landed: [], rejected: [], batches: [] };
  }

  const initialBatch = state.pending.splice(0, maxBatch);
  writeJsonAtomic(stateFileFor(absRepo), state);

  const report = {
    processed: initialBatch.length,
    landed: [],
    rejected: [],
    batches: [],
  };

  async function runSegment(segment, labelPrefix) {
    if (segment.length === 0) return;

    state.batchesRun += 1;
    const batchId = `${labelPrefix}-b${state.batchesRun}`;
    const built = buildIntegrationBatch(absRepo, state.mainBranch, segment, batchId);

    try {
      if (!built.ok) {
        if (segment.length === 1) {
          const bad = segment[0];
          const rejection = {
            ...bad,
            batchId,
            reason: 'cherry-pick-conflict',
            failedPlatforms: [],
            error: built.error,
            rejectedAt: new Date().toISOString(),
          };
          state.rejected.push(rejection);
          report.rejected.push(rejection);
          report.batches.push({ batchId, items: [bad.taskId], outcome: 'CONFLICT_REJECTED' });
          appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
            phase: 'mq-evict',
            decision: `Evicted ${bad.taskId} due to cherry-pick conflict`,
            why: 'Commit conflicted with current main',
            evidence: `batch=${batchId} sha=${bad.commitSha.slice(0, 10)}`,
            result: 'REJECTED',
          });
          writeJsonAtomic(stateFileFor(absRepo), state);
          return;
        }

        const mid = Math.floor(segment.length / 2);
        const left = segment.slice(0, mid);
        const right = segment.slice(mid);
        report.batches.push({
          batchId,
          items: segment.map((i) => i.taskId),
          outcome: 'CONFLICT_SPLIT',
          left: left.map((i) => i.taskId),
          right: right.map((i) => i.taskId),
        });
        appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
          phase: 'mq-bisect',
          decision: `Split conflicting batch ${batchId} (${segment.length} -> ${left.length} + ${right.length})`,
          why: 'Isolate conflicting commit and land clean commits',
          evidence: `batch=${batchId}`,
          result: 'SPLIT',
        });
        cleanupWorktree(absRepo, built.worktreeDir);
        await runSegment(left, `${batchId}L`);
        await runSegment(right, `${batchId}R`);
        return;
      }

      const osResults = await runner({
        batchId,
        sha: built.integrationSha,
        worktree: built.worktreeDir,
        items: segment,
      });

      const verdict = validateOsVerdicts(osResults, built.integrationSha);

      if (verdict.passed) {
        const landedSha = fastForwardMain(
          absRepo,
          state.mainBranch,
          built.baseMainSha,
          built.integrationSha
        );
        const receipt = {
          version: 1,
          batchId,
          status: 'LANDED',
          baseMainSha: built.baseMainSha,
          landingSha: landedSha,
          commits: segment.map((item) => ({
            taskId: item.taskId,
            engine: item.engine,
            sourceSha: item.commitSha,
            patchId: item.patchId,
          })),
          osResults,
          landedAt: new Date().toISOString(),
        };
        const receiptPath = path.join(queueDirFor(absRepo), 'receipts', `${batchId}.json`);
        writeJsonAtomic(receiptPath, receipt);
        state.landed.push({ ...receipt, receiptPath });
        report.landed.push({ ...receipt, receiptPath });
        report.batches.push({
          batchId,
          items: segment.map((i) => i.taskId),
          integrationSha: landedSha,
          outcome: 'LANDED',
        });
        appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
          phase: 'mq-land',
          decision: `Landed batch ${batchId} (${segment.map((i) => i.taskId).join(', ')})`,
          why: 'Passed Linux, macOS, and Windows on identical commit SHA',
          evidence: `main=${landedSha.slice(0, 10)} receipt=${path.basename(receiptPath)}`,
          result: 'LANDED',
        });
        writeJsonAtomic(stateFileFor(absRepo), state);
        return;
      }

      if (segment.length === 1) {
        const bad = segment[0];
        const rejection = {
          ...bad,
          batchId,
          integrationSha: built.integrationSha,
          reason: 'os-verification-failed',
          failedPlatforms: verdict.failedPlatforms,
          osResults,
          rejectedAt: new Date().toISOString(),
        };
        state.rejected.push(rejection);
        report.rejected.push(rejection);
        report.batches.push({
          batchId,
          items: [bad.taskId],
          integrationSha: built.integrationSha,
          outcome: 'EVICTED',
          failedPlatforms: verdict.failedPlatforms.map((f) => f.platform),
        });
        appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
          phase: 'mq-evict',
          decision: `Evicted bad commit ${bad.taskId} (${bad.engine})`,
          why: `Failed on ${verdict.failedPlatforms.map((f) => f.platform).join(', ')}`,
          evidence: `sha=${bad.commitSha.slice(0, 10)} batch=${batchId}`,
          result: 'REJECTED',
        });
        writeJsonAtomic(stateFileFor(absRepo), state);
        return;
      }

      const mid = Math.floor(segment.length / 2);
      const left = segment.slice(0, mid);
      const right = segment.slice(mid);
      report.batches.push({
        batchId,
        items: segment.map((i) => i.taskId),
        integrationSha: built.integrationSha,
        outcome: 'BISECT_SPLIT',
        failedPlatforms: verdict.failedPlatforms.map((f) => f.platform),
        left: left.map((i) => i.taskId),
        right: right.map((i) => i.taskId),
      });
      appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
        phase: 'mq-bisect',
        decision: `Split failing batch ${batchId} (${segment.length} -> ${left.length} + ${right.length})`,
        why: `Failed on ${verdict.failedPlatforms.map((f) => f.platform).join(', ')}`,
        evidence: `batch=${batchId} sha=${built.integrationSha.slice(0, 10)}`,
        result: 'SPLIT',
      });
      writeJsonAtomic(stateFileFor(absRepo), state);
      cleanupWorktree(absRepo, built.worktreeDir);
      built.worktreeDir = null;

      await runSegment(left, `${batchId}L`);
      await runSegment(right, `${batchId}R`);
    } finally {
      cleanupWorktree(absRepo, built.worktreeDir);
    }
  }

  await runSegment(initialBatch, 'mq');
  return report;
}

async function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  if (!command || command === '--help' || flags.help) {
    console.log('Usage: merge-queue.mjs <init|enqueue|process|status> --repo <path> [options]');
    process.exit(0);
  }

  const repoDir = requireFlag(flags, 'repo');

  if (command === 'init') {
    const mainBranch = flags['main-branch'] ? String(flags['main-branch']) : 'main';
    const state = initQueue({ repoDir, mainBranch });
    console.log(JSON.stringify(state, null, 2));
    return;
  }

  if (command === 'enqueue') {
    const admissionPath = requireFlag(flags, 'admission');
    const item = enqueueCommit({ repoDir, admissionPath });
    console.log(JSON.stringify(item, null, 2));
    return;
  }

  if (command === 'process') {
    const maxBatch = flags['max-batch'] ? Number(flags['max-batch']) : MAX_BATCH_SIZE;
    const runnerCmd = requireFlag(flags, 'runner-cmd');
    const result = await processNextBatch({
      repoDir,
      maxBatch,
      runner: makeShellRunner(runnerCmd),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'status') {
    const state = initQueue({ repoDir });
    console.log(
      JSON.stringify(
        {
          mainBranch: state.mainBranch,
          maxBatchSize: state.maxBatchSize,
          pendingCount: state.pending.length,
          landedBatches: state.landed.length,
          rejectedCount: state.rejected.length,
          pending: state.pending,
          recentRejected: state.rejected.slice(-5),
        },
        null,
        2
      )
    );
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

if (
  process.argv[1] &&
  path.basename(process.argv[1]) === 'merge-queue.mjs' &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  });
}
