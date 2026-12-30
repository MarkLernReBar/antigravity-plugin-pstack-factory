#!/usr/bin/env node
/**
 * GitHub Actions 3-OS merge-queue runner bridge for merge-queue.mjs --runner-cmd.
 *
 * Pushes the exact integration SHA to a temporary mq/batch-<id> ref (unless already on origin),
 * triggers merge-queue-matrix.yml on Linux, macOS, and Windows, waits for completion,
 * downloads all 3 .mq-verdict/<platform>.json artifacts, deletes the temporary ref,
 * and prints the { linux, macos, windows } JSON verdict object to stdout.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isCliEntry, parseCliArgs, requireFlag, runGit } from './common.mjs';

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

export function parseVerdictArtifacts({ artifactsDir, safeBatch, expectedSha, runId = '' }) {
  const result = {};
  const batchLabel = safeBatch || 'unknown';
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

    const status = parsed.status ?? 'FAIL';
    const exitCode = Number(parsed.exitCode ?? (status === 'PASS' ? 0 : 1));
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
  baseRef = 'main',
  testCommand = '',
  pushTempRef = true,
  timeoutSeconds = 600,
}) {
  const absRepo = path.resolve(repoDir);
  const safeBatch = String(batchId).replace(/[^a-zA-Z0-9._-]/g, '-');
  const tempBranch = `mq/batch-${safeBatch}`;
  let pushedTemp = false;

  try {
    if (pushTempRef) {
      runGit(absRepo, ['push', remote, `${sha}:refs/heads/${tempBranch}`, '--force']);
      pushedTemp = true;
    }

    const dispatchTime = Date.now() - 5000;
    const dispatchArgs = [
      'workflow',
      'run',
      workflow,
      '--ref',
      baseRef,
      '-f',
      `commit_sha=${sha}`,
      '-f',
      `batch_id=${safeBatch}`,
    ];
    if (testCommand) {
      dispatchArgs.push('-f', `test_command=${testCommand}`);
    }
    runGh(absRepo, dispatchArgs);

    // Locate the newly dispatched run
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
          '10',
          '--json',
          'databaseId,createdAt,status,conclusion',
        ])
      );
      const match = runs.find((r) => new Date(r.createdAt).getTime() >= dispatchTime);
      if (match) {
        runId = String(match.databaseId);
      }
    }

    if (!runId) {
      throw new Error(`Timed out locating dispatched workflow run for ${workflow} (batch=${safeBatch}).`);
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
      'Usage: gh-matrix-runner.mjs --sha <commit> --batch-id <id> [--repo <dir>] [--worktree <dir>] [--workflow merge-queue-matrix.yml] [--no-push]'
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
    testCommand: flags['test-command'] ? String(flags['test-command']) : '',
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
