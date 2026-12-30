#!/usr/bin/env node
/**
 * GitHub Actions 3-OS merge-queue runner bridge for merge-queue.mjs.
 *
 * Pushes the exact integration SHA to a temporary mq/batch-<id> ref (unless --no-push),
 * dispatches merge-queue-matrix.yml on Linux, macOS, and Windows, locates the exact run
 * by excluding prior run IDs and matching run-name "mq:<batch>:<sha>", downloads all 3
 * .mq-verdict/<platform>.json artifacts, validates platform/batchId/sha/exitCode, deletes
 * the temporary ref, and prints the { linux, macos, windows } JSON verdict object to stdout.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectDefaultBranch,
  expandTilde,
  isCliEntry,
  parseCliArgs,
  requireFlag,
  runGit,
} from './common.mjs';

const PLATFORMS = ['linux', 'macos', 'windows'];

function runGh(repoDir, args) {
  return execFileSync('gh', args, {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sanitizeBatchId(batchId) {
  const safe = String(batchId ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '-');
  if (!safe || /^-+$/.test(safe)) {
    throw new Error(`Invalid batchId "${batchId}": must contain at least one alphanumeric character.`);
  }
  return safe;
}

export function parseVerdictArtifacts({ artifactsDir, safeBatch, expectedSha, runId = '' }) {
  const batchLabel = sanitizeBatchId(safeBatch);
  const result = {};
  const runSuffix = runId ? ` on run ${runId}` : '';

  for (const platform of PLATFORMS) {
    const artifactName = `mq-verdict-${batchLabel}-${platform}`;
    const verdictPath = path.join(artifactsDir, platform, `${platform}.json`);

    if (!fs.existsSync(verdictPath)) {
      result[platform] = {
        status: 'FAIL',
        sha: expectedSha,
        exitCode: 1,
        log: `Missing artifact ${artifactName}${runSuffix}: ${verdictPath} not found`,
      };
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(verdictPath, 'utf8'));
    } catch (err) {
      result[platform] = {
        status: 'FAIL',
        sha: expectedSha,
        exitCode: 1,
        log: `Invalid JSON in artifact ${artifactName}${runSuffix}: ${err.message}`,
      };
      continue;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      result[platform] = {
        status: 'FAIL',
        sha: expectedSha,
        exitCode: 1,
        log: `Invalid JSON verdict object in artifact ${artifactName}${runSuffix}`,
      };
      continue;
    }

    if (parsed.sha !== expectedSha) {
      result[platform] = {
        status: 'FAIL',
        sha: parsed.sha || 'missing',
        exitCode: 1,
        log: `SHA mismatch on ${platform}${runSuffix}: expected ${expectedSha}, got ${parsed.sha || 'missing'}`,
      };
      continue;
    }

    if (parsed.platform !== platform) {
      result[platform] = {
        status: 'FAIL',
        sha: expectedSha,
        exitCode: 1,
        log: `Platform mismatch in artifact ${artifactName}${runSuffix}: expected ${platform}, got ${parsed.platform || 'missing'}`,
      };
      continue;
    }

    if (parsed.batchId !== batchLabel) {
      result[platform] = {
        status: 'FAIL',
        sha: expectedSha,
        exitCode: 1,
        log: `Batch ID mismatch in artifact ${artifactName}${runSuffix}: expected ${batchLabel}, got ${parsed.batchId || 'missing'}`,
      };
      continue;
    }

    const rawStatus = parsed.status ?? 'FAIL';
    const hasExitCode = parsed.exitCode !== undefined && parsed.exitCode !== null;
    const parsedExitCode = hasExitCode ? Number(parsed.exitCode) : rawStatus === 'PASS' ? 0 : 1;
    const exitCodeValid = Number.isInteger(parsedExitCode);

    if (rawStatus === 'PASS' && (!exitCodeValid || parsedExitCode !== 0)) {
      result[platform] = {
        status: 'FAIL',
        sha: parsed.sha,
        exitCode: exitCodeValid && parsedExitCode !== 0 ? parsedExitCode : 1,
        log: `Contradictory verdict in ${artifactName}${runSuffix}: status PASS with exitCode=${parsed.exitCode}`,
      };
      continue;
    }

    const status = rawStatus === 'PASS' ? 'PASS' : 'FAIL';
    const exitCode = exitCodeValid ? parsedExitCode : 1;
    result[platform] = {
      status,
      sha: parsed.sha,
      exitCode,
      log: runId
        ? `GitHub Actions run ${runId} (${platform}, exit ${exitCode})`
        : `Verdict artifact ${artifactName} (${platform}, exit ${exitCode})`,
    };
  }

  return result;
}

export async function runGithubMatrix({
  repoDir,
  sha,
  batchId,
  workflow = 'merge-queue-matrix.yml',
  remote = 'origin',
  baseRef = null,
  pushTempRef = true,
  timeoutSeconds = 600,
}) {
  const absRepo = path.resolve(expandTilde(repoDir));
  const safeBatch = sanitizeBatchId(batchId);
  if (!/^[0-9a-f]{7,40}$/i.test(String(sha))) {
    throw new Error(`Invalid commit SHA "${sha}".`);
  }
  const resolvedBaseRef = baseRef || detectDefaultBranch(absRepo);
  const tempBranch = `mq/batch-${safeBatch}`;
  const expectedTitle = `mq:${safeBatch}:${sha}`;
  let pushedTemp = false;

  try {
    if (pushTempRef) {
      runGit(absRepo, ['push', remote, `${sha}:refs/heads/${tempBranch}`, '--force']);
      pushedTemp = true;
    }

    // Snapshot pre-existing workflow_dispatch run IDs so we never collide with older runs
    const priorRunsRaw = runGh(absRepo, [
      'run',
      'list',
      '--workflow',
      workflow,
      '--event',
      'workflow_dispatch',
      '--limit',
      '20',
      '--json',
      'databaseId',
    ]);
    const priorRunIds = new Set(
      (JSON.parse(priorRunsRaw || '[]') || []).map((r) => String(r.databaseId))
    );

    const dispatchTime = Date.now() - 2000;
    runGh(absRepo, [
      'workflow',
      'run',
      workflow,
      '--ref',
      resolvedBaseRef,
      '-f',
      `commit_sha=${sha}`,
      '-f',
      `batch_id=${safeBatch}`,
    ]);

    // Locate the exact newly dispatched run
    let runId = null;
    const findDeadline = Date.now() + 90_000;
    while (!runId && Date.now() < findDeadline) {
      await sleep(3000);
      const runs = JSON.parse(
        runGh(absRepo, [
          'run',
          'list',
          '--workflow',
          workflow,
          '--event',
          'workflow_dispatch',
          '--limit',
          '20',
          '--json',
          'databaseId,displayTitle,createdAt,status,conclusion',
        ]) || '[]'
      );
      const newRuns = runs.filter((r) => !priorRunIds.has(String(r.databaseId)));
      const exactMatch = newRuns.find((r) => r.displayTitle === expectedTitle);
      const fallbackMatch = newRuns.find(
        (r) =>
          !String(r.displayTitle || '').startsWith('mq:') &&
          new Date(r.createdAt).getTime() >= dispatchTime
      );
      const match = exactMatch || fallbackMatch;
      if (match) {
        runId = String(match.databaseId);
      }
    }

    if (!runId) {
      throw new Error(
        `Timed out locating dispatched workflow run for ${workflow} (batch=${safeBatch}, sha=${sha.slice(0, 10)}).`
      );
    }

    // Poll until completed
    let completed = false;
    const pollDeadline = Date.now() + timeoutSeconds * 1000;
    while (Date.now() < pollDeadline) {
      const view = JSON.parse(
        runGh(absRepo, ['run', 'view', runId, '--json', 'status,conclusion,url'])
      );
      if (view.status === 'completed') {
        completed = true;
        break;
      }
      await sleep(5000);
    }

    if (!completed) {
      throw new Error(
        `Timed out waiting for workflow run ${runId} (${workflow}) after ${timeoutSeconds}s.`
      );
    }

    const tmpArtifacts = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-gh-verdicts-'));
    try {
      const downloadErrors = {};
      for (const platform of PLATFORMS) {
        const artifactName = `mq-verdict-${safeBatch}-${platform}`;
        const destDir = path.join(tmpArtifacts, platform);
        fs.mkdirSync(destDir, { recursive: true });
        try {
          runGh(absRepo, ['run', 'download', runId, '-n', artifactName, '-D', destDir]);
        } catch (err) {
          fs.rmSync(destDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
          downloadErrors[platform] = err.message;
        }
      }
      const result = parseVerdictArtifacts({
        artifactsDir: tmpArtifacts,
        safeBatch,
        expectedSha: sha,
        runId,
      });
      for (const [platform, errMsg] of Object.entries(downloadErrors)) {
        if (result[platform]?.status === 'FAIL') {
          result[platform].log = `${result[platform].log}: ${errMsg}`;
        }
      }
      return { runId, result };
    } finally {
      fs.rmSync(tmpArtifacts, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    }
  } finally {
    if (pushedTemp) {
      try {
        runGit(absRepo, ['push', remote, '--delete', tempBranch]);
      } catch {
        // Best-effort temp branch cleanup.
      }
    }
  }
}

async function main() {
  const { flags } = parseCliArgs(process.argv.slice(2));
  if (flags.help) {
    console.log(
      'Usage: gh-matrix-runner.mjs --sha <commit> --batch-id <id> [--repo <dir>] [--worktree <dir>] [--base-ref <branch>] [--remote origin] [--workflow merge-queue-matrix.yml] [--timeout 600] [--no-push]'
    );
    process.exit(0);
  }
  const sha = requireFlag(flags, 'sha');
  const batchId = requireFlag(flags, 'batch-id');
  const repoDir = flags.repo
    ? String(flags.repo)
    : flags.worktree
      ? String(flags.worktree)
      : process.cwd();

  const { result } = await runGithubMatrix({
    repoDir,
    sha,
    batchId,
    workflow: flags.workflow ? String(flags.workflow) : 'merge-queue-matrix.yml',
    remote: flags.remote ? String(flags.remote) : 'origin',
    baseRef: flags['base-ref'] ? String(flags['base-ref']) : null,
    timeoutSeconds: flags.timeout ? Number(flags.timeout) : 600,
    pushTempRef: !flags['no-push'],
  });
  console.log(JSON.stringify(result));
}

if (isCliEntry(import.meta.url, 'gh-matrix-runner.mjs')) {
  main().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  });
}
