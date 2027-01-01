#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import {
  appendDecisionRow,
  computeRepoId,
  detectDefaultBranch,
  ensureFactoryDir,
  expandTilde,
  hmacSha256Hex,
  isCliEntry,
  loadFactoryConfig,
  parseCliArgs,
  readJson,
  requireFlag,
  runGit,
  withFileLock,
  withFileLockSync,
  writeJsonAtomic,
} from './common.mjs';
import { verifyAdmissionTicket } from './task-pipeline.mjs';

export const MAX_BATCH_SIZE = 3;
export const REQUIRED_PLATFORMS = ['linux', 'macos', 'windows'];

function queueDirFor(repoDir) {
  return path.join(path.resolve(expandTilde(repoDir)), '.pstack-factory', 'queue');
}

function stateFileFor(repoDir) {
  return path.join(queueDirFor(repoDir), 'state.json');
}

function stateLockFor(repoDir) {
  return path.join(queueDirFor(repoDir), 'state.lock');
}

function processLockFor(repoDir) {
  return path.join(queueDirFor(repoDir), 'process.lock');
}

export function buildReceiptDigest(receiptBody) {
  const { digest: _ignored, ...payload } = receiptBody;
  return hmacSha256Hex(payload);
}

function ensureQueueStateUnlocked(absRepo, mainBranch = null) {
  ensureFactoryDir(absRepo);
  const statePath = stateFileFor(absRepo);
  fs.mkdirSync(path.join(queueDirFor(absRepo), 'receipts'), { recursive: true });
  if (fs.existsSync(statePath)) {
    const existing = readJson(statePath);
    if (!Array.isArray(existing.inFlight)) existing.inFlight = [];
    if (!Array.isArray(existing.pending)) existing.pending = [];
    if (!Array.isArray(existing.landed)) existing.landed = [];
    if (!Array.isArray(existing.rejected)) existing.rejected = [];
    if (
      mainBranch &&
      mainBranch.trim() &&
      existing.mainBranch !== mainBranch.trim() &&
      existing.pending.length === 0 &&
      existing.inFlight.length === 0 &&
      existing.landed.length === 0
    ) {
      existing.mainBranch = mainBranch.trim();
      writeJsonAtomic(statePath, existing);
    }
    return existing;
  }
  const resolvedBranch = mainBranch || detectDefaultBranch(absRepo);
  const state = {
    version: 2,
    mainBranch: resolvedBranch,
    maxBatchSize: MAX_BATCH_SIZE,
    pending: [],
    inFlight: [],
    landed: [],
    rejected: [],
    batchesRun: 0,
  };
  writeJsonAtomic(statePath, state);
  return state;
}

export function initQueue({ repoDir, mainBranch = null, targetBranch = null }) {
  const absRepo = path.resolve(expandTilde(repoDir));
  const resolvedTarget = targetBranch || mainBranch || null;
  return withFileLockSync(stateLockFor(absRepo), () =>
    ensureQueueStateUnlocked(absRepo, resolvedTarget)
  );
}

export function enqueueCommit({ repoDir, admissionPath }) {
  const absRepo = path.resolve(expandTilde(repoDir));
  const absAdmission = path.resolve(expandTilde(admissionPath));
  const ticket = readJson(absAdmission);

  verifyAdmissionTicket(ticket, absRepo);

  const commitShas =
    Array.isArray(ticket.commitShas) && ticket.commitShas.length > 0
      ? ticket.commitShas
      : [ticket.commitSha];

  const item = withFileLockSync(stateLockFor(absRepo), () => {
    const state = ensureQueueStateUnlocked(absRepo);

    const activeItems = [...state.pending, ...state.inFlight];
    const activeDup = activeItems.find(
      (x) =>
        x.taskId === ticket.taskId ||
        x.commitSha === ticket.commitSha ||
        (ticket.rangePatchId && x.rangePatchId === ticket.rangePatchId)
    );
    if (activeDup) {
      throw new Error(`Commit ${ticket.commitSha} (task ${ticket.taskId}) is already queued or in flight.`);
    }

    const landedDup = state.landed.find((batch) =>
      (batch.commits || []).some(
        (c) =>
          c.taskId === ticket.taskId ||
          c.sourceSha === ticket.commitSha ||
          (ticket.rangePatchId && c.rangePatchId === ticket.rangePatchId)
      )
    );
    if (landedDup) {
      throw new Error(
        `Ticket replay blocked: task ${ticket.taskId} (${ticket.commitSha.slice(0, 10)}) already landed in ${landedDup.batchId}.`
      );
    }

    const rejectedDup = state.rejected.find(
      (r) =>
        r.commitSha === ticket.commitSha ||
        (ticket.rangePatchId && r.rangePatchId === ticket.rangePatchId)
    );
    if (rejectedDup) {
      throw new Error(
        `Ticket replay blocked: commit ${ticket.commitSha.slice(0, 10)} was already evicted in ${rejectedDup.batchId}. Produce a fresh fix through task-pipeline before re-enqueuing.`
      );
    }

    const queued = {
      taskId: ticket.taskId,
      engine: ticket.engine,
      commitSha: ticket.commitSha,
      commitShas,
      patchId: ticket.patchId,
      rangePatchId: ticket.rangePatchId,
      admissionPath: absAdmission,
      enqueuedAt: new Date().toISOString(),
    };

    state.pending.push(queued);
    writeJsonAtomic(stateFileFor(absRepo), state);
    return { queued, queueDepth: state.pending.length };
  });

  appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
    phase: 'mq-enqueue',
    decision: `Queued ${item.queued.taskId} (${item.queued.engine})`,
    why: 'Passed blind 2x2 4-model review with authenticated ticket',
    evidence: `sha=${item.queued.commitSha.slice(0, 10)} commits=${commitShas.length}`,
    result: `queue_depth=${item.queueDepth}`,
  });
  return item.queued;
}

export function validateOsVerdicts(osResults, expectedSha, requiredPlatforms = REQUIRED_PLATFORMS) {
  const platforms =
    Array.isArray(requiredPlatforms) && requiredPlatforms.length > 0
      ? requiredPlatforms
      : REQUIRED_PLATFORMS;
  const failedPlatforms = [];
  for (const platform of platforms) {
    const entry = osResults?.[platform];
    if (!entry) {
      throw new Error(`Missing OS verdict for required platform "${platform}".`);
    }
    if (entry.sha !== expectedSha) {
      throw new Error(
        `OS verdict SHA mismatch on ${platform}: expected ${expectedSha}, got ${entry.sha}.`
      );
    }

    const hasExitCode = entry.exitCode !== undefined && entry.exitCode !== null;
    const exitCodeNum = hasExitCode ? Number(entry.exitCode) : entry.status === 'PASS' ? 0 : 1;
    const exitCodeOk = Number.isInteger(exitCodeNum) && exitCodeNum === 0;

    if (entry.status !== 'PASS' || !exitCodeOk) {
      failedPlatforms.push({
        platform,
        status: 'FAIL',
        exitCode: Number.isInteger(exitCodeNum) && exitCodeNum !== 0 ? exitCodeNum : 1,
        log:
          entry.status === 'PASS' && !exitCodeOk
            ? `Contradictory verdict on ${platform}: status PASS with exitCode=${entry.exitCode}`
            : entry.log || '',
      });
    }
  }
  return {
    passed: failedPlatforms.length === 0,
    failedPlatforms,
  };
}

function buildIntegrationBatch(repoDir, mainBranch, items, batchId, postCherryPickCmd = null) {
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
      const shas =
        Array.isArray(item.commitShas) && item.commitShas.length > 0
          ? item.commitShas
          : [item.commitSha];
      try {
        for (const sha of shas) {
          runGit(worktreeDir, ['cherry-pick', sha]);
        }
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
    if (Array.isArray(postCherryPickCmd) && postCherryPickCmd.length > 0) {
      try {
        execFileSync(postCherryPickCmd[0], postCherryPickCmd.slice(1), {
          cwd: worktreeDir,
          encoding: 'utf8',
          env: {
            ...process.env,
            MQ_BATCH_ID: batchId,
            MQ_BASE_SHA: baseMainSha,
            MQ_WORKTREE: worktreeDir,
            MQ_TASK_IDS: applied.map((i) => i.taskId).join(','),
          },
          maxBuffer: 16 * 1024 * 1024,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const dirtyAfterHook = runGit(worktreeDir, ['status', '--porcelain']);
        if (dirtyAfterHook) {
          runGit(worktreeDir, ['add', '-A']);
          runGit(worktreeDir, ['commit', '-m', `chore(mq): post-cherry-pick hook for ${batchId}`]);
        }
      } catch (err) {
        return {
          ok: false,
          conflictItem: applied[applied.length - 1] || items[0],
          baseMainSha,
          worktreeDir,
          error: `postCherryPickCmd failed: ${err.stderr ? String(err.stderr) : err.message}`,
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
    fs.rmSync(worktreeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
}

function assertMainCleanIfCheckedOut(absRepo, mainBranch) {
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
  }
  return headBranch;
}

function fastForwardMain(repoDir, mainBranch, expectedOldSha, newSha) {
  const absRepo = path.resolve(repoDir);
  const currentMain = runGit(absRepo, ['rev-parse', mainBranch]);
  if (currentMain !== expectedOldSha) {
    throw new Error(
      `Concurrent main move detected: expected ${expectedOldSha}, actual ${currentMain}.`
    );
  }

  const headBranch = assertMainCleanIfCheckedOut(absRepo, mainBranch);
  if (headBranch === mainBranch) {
    runGit(absRepo, ['merge', '--ff-only', newSha]);
  } else {
    runGit(absRepo, ['update-ref', `refs/heads/${mainBranch}`, newSha, expectedOldSha]);
  }

  const verifiedMain = runGit(absRepo, ['rev-parse', mainBranch]);
  if (verifiedMain !== newSha) {
    throw new Error(
      `Post-landing verification failed: ${mainBranch} is ${verifiedMain}, expected ${newSha}.`
    );
  }
  return verifiedMain;
}

function makeArgvRunner(runnerBin, runnerArgs = []) {
  return ({ sha, worktree, batchId, items }) => {
    const args = [...runnerArgs, '--sha', sha, '--worktree', worktree, '--batch-id', batchId];
    const raw = execFileSync(runnerBin, args, {
      encoding: 'utf8',
      env: {
        ...process.env,
        MQ_BATCH_ID: batchId,
        MQ_INTEGRATION_SHA: sha,
        MQ_WORKTREE: worktree,
        MQ_TASK_IDS: items.map((i) => i.taskId).join(','),
      },
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return JSON.parse(raw.trim());
  };
}

function makeShellRunner(runnerCmd) {
  return ({ sha, worktree, batchId, items }) => {
    const q = (v) => `"${String(v).replace(/(["\\$`])/g, '\\$1')}"`;
    const cmdLine = `${runnerCmd} --sha ${q(sha)} --worktree ${q(worktree)} --batch-id ${q(batchId)}`;
    const raw = execSync(cmdLine, {
      encoding: 'utf8',
      env: {
        ...process.env,
        MQ_BATCH_ID: batchId,
        MQ_INTEGRATION_SHA: sha,
        MQ_WORKTREE: worktree,
        MQ_TASK_IDS: items.map((i) => i.taskId).join(','),
      },
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return JSON.parse(raw.trim());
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
    throw new Error('A cross-OS runner function, --runner-bin, or --runner-cmd is required.');
  }

  const absRepo = path.resolve(expandTilde(repoDir));
  const repoConfig = loadFactoryConfig(absRepo);
  const requiredPlatforms = repoConfig.requiredPlatforms || REQUIRED_PLATFORMS;
  const postCherryPickCmd = repoConfig.postCherryPickCmd || null;
  const mutateState = (fn) =>
    withFileLockSync(stateLockFor(absRepo), () => {
      const state = ensureQueueStateUnlocked(absRepo);
      const out = fn(state);
      writeJsonAtomic(stateFileFor(absRepo), state);
      return out;
    });

  return withFileLock(
    processLockFor(absRepo),
    async () => {
      const { mainBranch, initialBatch } = mutateState((state) => {
        if (state.inFlight.length > 0) {
          state.pending = [...state.inFlight, ...state.pending];
          state.inFlight = [];
        }
        if (state.pending.length === 0) {
          return { mainBranch: state.mainBranch, initialBatch: [] };
        }
        assertMainCleanIfCheckedOut(absRepo, state.mainBranch);
        const batch = state.pending.splice(0, maxBatch);
        state.inFlight = [...batch];
        return { mainBranch: state.mainBranch, initialBatch: batch };
      });

      if (initialBatch.length === 0) {
        return { processed: 0, landed: [], rejected: [], batches: [] };
      }

      const report = {
        processed: initialBatch.length,
        landed: [],
        rejected: [],
        batches: [],
      };

      const settleInFlight = (items) => {
        const settledShas = new Set(items.map((i) => i.commitSha));
        return (state) => {
          state.inFlight = state.inFlight.filter((x) => !settledShas.has(x.commitSha));
        };
      };

      async function runSegment(segment, labelPrefix) {
        if (segment.length === 0) return;

        const batchSeq = mutateState((state) => {
          state.batchesRun += 1;
          return state.batchesRun;
        });
        const batchId = `${labelPrefix}-b${batchSeq}`;
        const built = buildIntegrationBatch(absRepo, mainBranch, segment, batchId, postCherryPickCmd);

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
              mutateState((state) => {
                state.rejected.push(rejection);
                settleInFlight([bad])(state);
              });
              report.rejected.push(rejection);
              report.batches.push({ batchId, items: [bad.taskId], outcome: 'CONFLICT_REJECTED' });
              appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
                phase: 'mq-evict',
                decision: `Evicted ${bad.taskId} due to cherry-pick conflict`,
                why: `Commit conflicted with current ${mainBranch}`,
                evidence: `batch=${batchId} sha=${bad.commitSha.slice(0, 10)}`,
                result: 'REJECTED',
              });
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
            built.worktreeDir = null;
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

          const verdict = validateOsVerdicts(osResults, built.integrationSha, requiredPlatforms);

          if (verdict.passed) {
            const landedSha = fastForwardMain(
              absRepo,
              mainBranch,
              built.baseMainSha,
              built.integrationSha
            );
            const normalizedOsResults = {};
            for (const platform of requiredPlatforms) {
              normalizedOsResults[platform] = {
                ...osResults[platform],
                status: 'PASS',
                sha: landedSha,
                exitCode: 0,
              };
            }
            const receiptBody = {
              version: 2,
              repoId: computeRepoId(absRepo),
              batchId,
              mainBranch,
              requiredPlatforms,
              status: 'LANDED',
              baseMainSha: built.baseMainSha,
              landingSha: landedSha,
              commits: segment.map((item) => ({
                taskId: item.taskId,
                engine: item.engine,
                sourceSha: item.commitSha,
                commitShas: item.commitShas || [item.commitSha],
                patchId: item.patchId,
                rangePatchId: item.rangePatchId || null,
              })),
              osResults: normalizedOsResults,
              landedAt: new Date().toISOString(),
            };
            const receipt = {
              ...receiptBody,
              digest: buildReceiptDigest(receiptBody),
            };
            const receiptPath = path.join(queueDirFor(absRepo), 'receipts', `${batchId}.json`);
            writeJsonAtomic(receiptPath, receipt);
            mutateState((state) => {
              state.landed.push({ ...receipt, receiptPath });
              settleInFlight(segment)(state);
            });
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
              why: `Passed ${requiredPlatforms.join(', ')} on identical commit SHA`,
              evidence: `${mainBranch}=${landedSha.slice(0, 10)} receipt=${path.basename(receiptPath)}`,
              result: 'LANDED',
            });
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
            mutateState((state) => {
              state.rejected.push(rejection);
              settleInFlight([bad])(state);
            });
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
          cleanupWorktree(absRepo, built.worktreeDir);
          built.worktreeDir = null;

          await runSegment(left, `${batchId}L`);
          await runSegment(right, `${batchId}R`);
        } finally {
          cleanupWorktree(absRepo, built.worktreeDir);
        }
      }

      try {
        await runSegment(initialBatch, 'mq');
        return report;
      } catch (err) {
        const restored = mutateState((state) => {
          const count = state.inFlight.length;
          if (count > 0) {
            state.pending = [...state.inFlight, ...state.pending];
            state.inFlight = [];
          }
          return count;
        });
        appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
          phase: 'mq-error',
          decision: `Restored ${restored} in-flight commit(s) to pending after queue error`,
          why: err.message,
          evidence: `restored=${restored}`,
          result: 'REQUEUED',
        });
        throw err;
      }
    },
    { timeoutMs: 3000, staleMs: 600000 }
  );
}

async function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  if (!command || command === '--help' || flags.help) {
    console.log(
      'Usage: merge-queue.mjs <init|enqueue|process|status> --repo <path> [options]'
    );
    process.exit(0);
  }

  const repoDir = requireFlag(flags, 'repo');

  if (command === 'init') {
    const targetBranch = flags['target-branch']
      ? String(flags['target-branch'])
      : flags['main-branch']
        ? String(flags['main-branch'])
        : null;
    const state = initQueue({ repoDir, targetBranch });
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
    let runner;
    if (flags['runner-bin']) {
      const bin = requireFlag(flags, 'runner-bin');
      const args = Array.isArray(flags['runner-arg'])
        ? flags['runner-arg'].map(String)
        : flags['runner-arg']
          ? [String(flags['runner-arg'])]
          : [];
      runner = makeArgvRunner(bin, args);
    } else {
      const runnerCmd = requireFlag(flags, 'runner-cmd');
      runner = makeShellRunner(runnerCmd);
    }
    const result = await processNextBatch({
      repoDir,
      maxBatch,
      runner,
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
          inFlightCount: state.inFlight.length,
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

if (isCliEntry(import.meta.url, 'merge-queue.mjs')) {
  main().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  });
}
