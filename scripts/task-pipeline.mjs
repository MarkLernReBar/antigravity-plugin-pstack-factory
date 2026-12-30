#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  appendDecisionRow,
  assertWithinDir,
  computePatchId,
  computeRangePatchId,
  computeRepoId,
  detectDefaultBranch,
  ensureFactoryDir,
  expandTilde,
  hmacSha256Hex,
  isCliEntry,
  listCommitsInRange,
  parseCliArgs,
  readJson,
  requireFlag,
  runGit,
  validateSlug,
  writeJsonAtomic,
} from './common.mjs';

const VALID_ENGINES = new Set(['coordinator', 'feature', 'performance']);

function safeRmSync(targetPath) {
  fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
}

function copyGitIdentity(sourceRepo, destRepo) {
  for (const key of ['user.name', 'user.email', 'core.autocrlf']) {
    try {
      const value = runGit(sourceRepo, ['config', '--get', key]);
      if (value) {
        runGit(destRepo, ['config', key, value]);
      }
    } catch {
      // Setting not defined locally; rely on global git config.
    }
  }
}

function createIsolatedBuilderClone(absRepo, destDir, baseSha) {
  safeRmSync(destDir);
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  runGit(absRepo, ['clone', '--local', '--no-tags', '--no-checkout', absRepo, destDir]);
  runGit(destDir, ['checkout', '-B', 'work', baseSha]);
  try {
    runGit(destDir, ['remote', 'remove', 'origin']);
  } catch {
    // Ignore if origin was not created.
  }
  const branches = runGit(destDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
    .split(/\r?\n/)
    .filter((b) => b && b !== 'work');
  for (const br of branches) {
    try {
      runGit(destDir, ['branch', '-D', br]);
    } catch {
      // Ignore branch deletion failure.
    }
  }
  copyGitIdentity(absRepo, destDir);
}

function createBlindedReviewCheckout(absRepo, privateRef, destDir) {
  safeRmSync(destDir);
  fs.mkdirSync(destDir, { recursive: true });
  runGit(destDir, ['init']);
  runGit(destDir, ['fetch', '--no-tags', absRepo, privateRef]);
  runGit(destDir, ['checkout', '--detach', 'FETCH_HEAD']);
  copyGitIdentity(absRepo, destDir);
}

function isNonEmptyStringArray(arr) {
  return (
    Array.isArray(arr) &&
    arr.length > 0 &&
    arr.every((item) => typeof item === 'string' && item.trim().length > 0)
  );
}

export function validateSeatAssignment(seats) {
  const required = ['builderA', 'builderB', 'reviewer1', 'reviewer2'];
  const normalized = {};
  const lowered = {};
  for (const key of required) {
    const val = typeof seats?.[key] === 'string' ? seats[key].trim() : '';
    if (!val) {
      throw new Error(`Missing model for seat "${key}".`);
    }
    normalized[key] = val;
    lowered[key] = val.toLowerCase();
  }

  const builderSet = new Set([lowered.builderA, lowered.builderB]);
  if (builderSet.has(lowered.reviewer1)) {
    throw new Error(`Self-review violation: reviewer1 (${normalized.reviewer1}) built a candidate.`);
  }
  if (builderSet.has(lowered.reviewer2)) {
    throw new Error(`Self-review violation: reviewer2 (${normalized.reviewer2}) built a candidate.`);
  }

  const distinct = new Set(Object.values(lowered));
  if (distinct.size !== 4) {
    throw new Error(
      `Model diversity violation: expected 4 distinct models across [builderA, builderB, reviewer1, reviewer2], got ${distinct.size} (${Object.values(normalized).join(', ')}).`
    );
  }
  return normalized;
}

export function buildAdmissionDigest(ticketBody) {
  const { digest: _ignored, ...payload } = ticketBody;
  return hmacSha256Hex(payload);
}

function taskDirFor(repoDir, taskId) {
  const safeId = validateSlug(taskId, 'task-id');
  const root = path.join(path.resolve(expandTilde(repoDir)), '.pstack-factory', 'tasks');
  return assertWithinDir(root, path.join(root, safeId), 'taskDir');
}

function privateTaskDirFor(repoDir, taskId) {
  const safeId = validateSlug(taskId, 'task-id');
  const root = path.join(path.resolve(expandTilde(repoDir)), '.pstack-factory', 'private', 'tasks');
  return assertWithinDir(root, path.join(root, safeId), 'privateTaskDir');
}

function readTaskManifest(absRepo, taskId) {
  const privatePath = path.join(privateTaskDirFor(absRepo, taskId), 'manifest.json');
  if (fs.existsSync(privatePath)) return readJson(privatePath);
  const legacyPath = path.join(taskDirFor(absRepo, taskId), 'manifest.json');
  if (fs.existsSync(legacyPath)) return readJson(legacyPath);
  throw new Error(`Missing sealed task manifest for "${taskId}".`);
}

function readTaskBlindMap(absRepo, taskId) {
  const privatePath = path.join(privateTaskDirFor(absRepo, taskId), 'blind-map.json');
  if (fs.existsSync(privatePath)) return readJson(privatePath);
  const legacyPath = path.join(taskDirFor(absRepo, taskId), 'blind-map.json');
  if (fs.existsSync(legacyPath)) return readJson(legacyPath);
  throw new Error(`Missing sealed blind-map for "${taskId}".`);
}

export function verifyAdmissionTicket(ticket, expectedRepoDir) {
  if (!expectedRepoDir || typeof expectedRepoDir !== 'string') {
    throw new Error('Admission ticket verification requires expectedRepoDir (--repo).');
  }
  const absRepo = path.resolve(expandTilde(expectedRepoDir));

  if (!ticket || ticket.version !== 2) {
    throw new Error('Invalid admission ticket: missing or unsupported version (expected v2 HMAC ticket).');
  }
  validateSlug(ticket.taskId, 'task-id');
  if (!VALID_ENGINES.has(ticket.engine)) {
    throw new Error(`Invalid admission ticket: unknown engine "${ticket.engine}".`);
  }
  validateSeatAssignment(ticket.seats);

  const expectedRepoId = computeRepoId(absRepo);
  if (!ticket.repoId || ticket.repoId !== expectedRepoId) {
    throw new Error('Admission ticket rejected: repository identity mismatch.');
  }

  if (!ticket.baseSha || !/^[0-9a-f]{7,40}$/i.test(ticket.baseSha)) {
    throw new Error(`Invalid admission ticket: bad baseSha "${ticket.baseSha}".`);
  }
  if (!ticket.commitSha || !/^[0-9a-f]{7,40}$/i.test(ticket.commitSha)) {
    throw new Error(`Invalid admission ticket: bad commitSha "${ticket.commitSha}".`);
  }
  if (
    !Array.isArray(ticket.commitShas) ||
    ticket.commitShas.length === 0 ||
    ticket.commitShas.some((sha) => !/^[0-9a-f]{7,40}$/i.test(sha)) ||
    ticket.commitShas[ticket.commitShas.length - 1] !== ticket.commitSha
  ) {
    throw new Error('Invalid admission ticket: commitShas must list every reviewed commit ending at commitSha.');
  }
  if (!ticket.patchId || typeof ticket.patchId !== 'string') {
    throw new Error('Invalid admission ticket: missing patchId.');
  }
  if (!ticket.rangePatchId || typeof ticket.rangePatchId !== 'string') {
    throw new Error('Invalid admission ticket: missing rangePatchId.');
  }

  for (const reviewerKey of ['reviewer1', 'reviewer2']) {
    const verdict = ticket.verdicts?.[reviewerKey];
    if (!verdict || verdict.status !== 'PASS') {
      throw new Error(`Admission ticket rejected: ${reviewerKey} did not PASS.`);
    }
    if (verdict.model !== ticket.seats[reviewerKey]) {
      throw new Error(
        `Admission ticket rejected: ${reviewerKey} model mismatch (${verdict.model} != ${ticket.seats[reviewerKey]}).`
      );
    }
    if (!isNonEmptyStringArray(verdict.commandsRun)) {
      throw new Error(`Admission ticket rejected: ${reviewerKey} recorded no valid proof commands.`);
    }
    if (!Array.isArray(verdict.blockingFindings) || verdict.blockingFindings.length > 0) {
      throw new Error(`Admission ticket rejected: ${reviewerKey} reported invalid or non-empty blockingFindings.`);
    }
  }

  const expectedDigest = buildAdmissionDigest(ticket);
  if (
    typeof ticket.digest !== 'string' ||
    ticket.digest.length !== expectedDigest.length ||
    !crypto.timingSafeEqual(Buffer.from(ticket.digest, 'utf8'), Buffer.from(expectedDigest, 'utf8'))
  ) {
    throw new Error('Admission ticket rejected: HMAC digest verification failed (forged or tampered payload).');
  }

  // Bind to persisted sealed coordinator artifacts in this repository
  const manifest = readTaskManifest(absRepo, ticket.taskId);
  const blindMap = readTaskBlindMap(absRepo, ticket.taskId);
  if (manifest.baseSha !== ticket.baseSha || manifest.engine !== ticket.engine) {
    throw new Error('Admission ticket rejected: manifest metadata mismatch.');
  }
  for (const seat of ['builderA', 'builderB', 'reviewer1', 'reviewer2']) {
    if (manifest.seats?.[seat] !== ticket.seats[seat]) {
      throw new Error(`Admission ticket rejected: sealed seat mismatch for ${seat}.`);
    }
  }
  const winningMeta = blindMap.submissions?.[ticket.winningSubmission];
  if (!winningMeta || winningMeta.commitSha !== ticket.commitSha || winningMeta.seat !== ticket.winnerSeat) {
    throw new Error('Admission ticket rejected: winning submission does not match sealed blind-map.');
  }

  const actualCommitShas = listCommitsInRange(absRepo, ticket.baseSha, ticket.commitSha);
  if (
    actualCommitShas.length !== ticket.commitShas.length ||
    actualCommitShas.some((sha, idx) => sha !== ticket.commitShas[idx])
  ) {
    throw new Error('Admission ticket rejected: git commit range mismatch.');
  }

  const actualPatchId = computePatchId(absRepo, ticket.commitSha);
  if (actualPatchId !== ticket.patchId) {
    throw new Error(
      `Admission ticket rejected: patch-id mismatch for ${ticket.commitSha} (ticket=${ticket.patchId}, git=${actualPatchId}).`
    );
  }

  const actualRangePatchId = computeRangePatchId(absRepo, ticket.baseSha, ticket.commitSha);
  if (actualRangePatchId !== ticket.rangePatchId) {
    throw new Error(
      `Admission ticket rejected: range patch-id mismatch for ${ticket.baseSha}..${ticket.commitSha}.`
    );
  }

  return true;
}

export function initTask({
  repoDir,
  taskId,
  engine,
  baseRef = null,
  seats,
  briefText,
}) {
  if (!VALID_ENGINES.has(engine)) {
    throw new Error(`Invalid engine "${engine}". Expected coordinator, feature, or performance.`);
  }
  const safeTaskId = validateSlug(taskId, 'task-id');
  const validatedSeats = validateSeatAssignment(seats);
  const absRepo = path.resolve(expandTilde(repoDir));
  ensureFactoryDir(absRepo);
  const resolvedBaseRef = baseRef || detectDefaultBranch(absRepo);
  const baseSha = runGit(absRepo, ['rev-parse', resolvedBaseRef]);
  const taskDir = taskDirFor(absRepo, safeTaskId);
  const privateDir = privateTaskDirFor(absRepo, safeTaskId);

  try {
    runGit(absRepo, ['worktree', 'prune']);
  } catch {
    // Best-effort prune of stale legacy worktree metadata.
  }

  safeRmSync(path.join(taskDir, 'builders'));
  safeRmSync(path.join(taskDir, 'review'));
  fs.mkdirSync(taskDir, { recursive: true });
  fs.mkdirSync(privateDir, { recursive: true });

  const buildersRoot = path.join(taskDir, 'builders');
  const worktreeAlpha = path.join(buildersRoot, `ws-${crypto.randomBytes(6).toString('hex')}`);
  const worktreeBeta = path.join(buildersRoot, `ws-${crypto.randomBytes(6).toString('hex')}`);

  createIsolatedBuilderClone(absRepo, worktreeAlpha, baseSha);
  createIsolatedBuilderClone(absRepo, worktreeBeta, baseSha);

  const blindBrief = [
    `# Task: ${safeTaskId}`,
    '',
    'Work strictly inside your assigned repository workspace and commit your finished change on branch `work`.',
    'Follow docs/design-principles.md and docs/project-goals.md when present, run all relevant tests, and include a short design rationale naming alternatives considered and rejected.',
    '',
    '## Specification',
    '',
    briefText.trim(),
    '',
  ].join('\n');

  const briefPath = path.join(taskDir, 'brief.md');
  fs.writeFileSync(briefPath, blindBrief, 'utf8');

  const manifest = {
    version: 2,
    taskId: safeTaskId,
    repoId: computeRepoId(absRepo),
    engine,
    baseRef: resolvedBaseRef,
    baseSha,
    seats: validatedSeats,
    wall: {
      isolatedClones: true,
      isolatedWorktrees: true,
      alphaWorktree: worktreeAlpha,
      alphaBranch: 'work',
      betaWorktree: worktreeBeta,
      betaBranch: 'work',
      promptAlpha: briefPath,
      promptBeta: briefPath,
    },
    createdAt: new Date().toISOString(),
  };

  writeJsonAtomic(path.join(privateDir, 'manifest.json'), manifest);
  appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
    phase: 'task-init',
    decision: `Initialized blind 2x2 task ${safeTaskId} (${engine})`,
    why: 'Enforce isolated builder clones and 4 distinct models before work starts',
    evidence: `base=${baseSha.slice(0, 10)} ref=${resolvedBaseRef}`,
    result: 'ready',
  });
  return manifest;
}

export function buildReviewPacket({
  repoDir,
  taskId,
  deterministicOrder = null,
  allowSingleBuilder = false,
}) {
  const safeTaskId = validateSlug(taskId, 'task-id');
  const absRepo = path.resolve(expandTilde(repoDir));
  const taskDir = taskDirFor(absRepo, safeTaskId);
  const privateDir = privateTaskDirFor(absRepo, safeTaskId);
  const manifest = readTaskManifest(absRepo, safeTaskId);

  const alphaSha = runGit(manifest.wall.alphaWorktree, ['rev-parse', 'HEAD']);
  const betaSha = runGit(manifest.wall.betaWorktree, ['rev-parse', 'HEAD']);

  const candidates = [];
  for (const [seat, wt, sha] of [
    ['builderA', manifest.wall.alphaWorktree, alphaSha],
    ['builderB', manifest.wall.betaWorktree, betaSha],
  ]) {
    if (sha === manifest.baseSha) {
      continue;
    }
    const privateRef = `refs/factory-private/${safeTaskId}/${seat}`;
    runGit(absRepo, ['fetch', '--no-tags', wt, `HEAD:${privateRef}`]);
    runGit(absRepo, ['merge-base', '--is-ancestor', manifest.baseSha, sha]);

    const commitShas = listCommitsInRange(absRepo, manifest.baseSha, sha);
    if (commitShas.length === 0) continue;

    const stat = runGit(absRepo, ['diff', '--stat', `${manifest.baseSha}..${sha}`]);
    const patch = runGit(absRepo, ['diff', `${manifest.baseSha}..${sha}`]);
    candidates.push({
      seat,
      privateRef,
      commitSha: sha,
      commitShas,
      patchId: computePatchId(absRepo, sha),
      rangePatchId: computeRangePatchId(absRepo, manifest.baseSha, sha),
      diffStat: stat,
      patch,
    });
  }

  if (candidates.length === 0) {
    throw new Error(`No builder committed changes past base ${manifest.baseSha}.`);
  }
  if (candidates.length < 2 && !allowSingleBuilder) {
    throw new Error(
      `Single-builder dropout on task "${safeTaskId}": both Builder A and Builder B must commit changes (pass --allow-single-builder to waive explicitly).`
    );
  }

  const shouldSwap =
    deterministicOrder !== null
      ? Boolean(deterministicOrder)
      : candidates.length === 2 && crypto.randomBytes(1)[0] % 2 === 1;
  const ordered = shouldSwap && candidates.length === 2 ? [candidates[1], candidates[0]] : candidates;

  const reviewDir = path.join(taskDir, 'review');
  safeRmSync(reviewDir);
  fs.mkdirSync(reviewDir, { recursive: true });

  const reviewBriefPath = path.join(reviewDir, 'brief.md');
  fs.copyFileSync(manifest.wall.promptAlpha, reviewBriefPath);

  const blindMap = {
    version: 2,
    taskId: safeTaskId,
    baseSha: manifest.baseSha,
    allowSingleBuilder: Boolean(allowSingleBuilder),
    submissions: {},
  };

  const reviewSubmissions = [];
  ordered.forEach((cand, idx) => {
    const label = `submission-${idx + 1}`;
    const blindDiffPath = path.join(reviewDir, `${label}.patch`);
    const reviewCheckoutDir = path.join(reviewDir, label);
    fs.writeFileSync(blindDiffPath, `${cand.patch}\n`, 'utf8');
    createBlindedReviewCheckout(absRepo, cand.privateRef, reviewCheckoutDir);

    blindMap.submissions[label] = {
      seat: cand.seat,
      builderModel: manifest.seats[cand.seat],
      commitSha: cand.commitSha,
      commitShas: cand.commitShas,
      patchId: cand.patchId,
      rangePatchId: cand.rangePatchId,
      reviewWorktree: reviewCheckoutDir,
    };
    reviewSubmissions.push({
      label,
      worktree: reviewCheckoutDir,
      commitSha: cand.commitSha,
      commitCount: cand.commitShas.length,
      diffStat: cand.diffStat,
      diffFile: blindDiffPath,
    });
  });

  const reviewPacket = {
    version: 2,
    taskId: safeTaskId,
    engine: manifest.engine,
    baseSha: manifest.baseSha,
    briefFile: reviewBriefPath,
    submissions: reviewSubmissions,
    instructions:
      'Evaluate every submission independently by running real checks in its detached review directory. Never guess outcomes. Report blockingFindings only when backed by commandsRun.',
  };

  writeJsonAtomic(path.join(privateDir, 'blind-map.json'), blindMap);
  writeJsonAtomic(path.join(reviewDir, 'review-packet.json'), reviewPacket);

  if (candidates.length === 1 && allowSingleBuilder) {
    appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
      phase: 'task-packet',
      decision: `Proceeded with single-builder waiver on ${safeTaskId}`,
      why: 'Explicit --allow-single-builder waiver recorded after builder dropout',
      evidence: `submissions=1`,
      result: 'waived',
    });
  }

  return { reviewPacket, blindMap };
}

export function adjudicateTask({
  repoDir,
  taskId,
  verdict1Path = null,
  verdict2Path = null,
}) {
  const safeTaskId = validateSlug(taskId, 'task-id');
  const absRepo = path.resolve(expandTilde(repoDir));
  const taskDir = taskDirFor(absRepo, safeTaskId);
  const manifest = readTaskManifest(absRepo, safeTaskId);
  const blindMap = readTaskBlindMap(absRepo, safeTaskId);

  validateSeatAssignment(manifest.seats);

  const v1 = readJson(verdict1Path || path.join(taskDir, 'verdict-reviewer-1.json'));
  const v2 = readJson(verdict2Path || path.join(taskDir, 'verdict-reviewer-2.json'));

  const reviewerPairs = [
    ['reviewer1', v1],
    ['reviewer2', v2],
  ];

  const submissionLabels = Object.keys(blindMap.submissions);
  for (const [seat, verdict] of reviewerPairs) {
    if (verdict.reviewerSeat && verdict.reviewerSeat !== seat) {
      throw new Error(`Verdict seat mismatch: expected ${seat}, got ${verdict.reviewerSeat}.`);
    }
    if (verdict.model !== manifest.seats[seat]) {
      throw new Error(
        `Reviewer model mismatch for ${seat}: expected ${manifest.seats[seat]}, got ${verdict.model}.`
      );
    }
    for (const label of submissionLabels) {
      if (!verdict.submissions?.[label]) {
        throw new Error(`${seat} did not evaluate required submission "${label}".`);
      }
    }
  }

  const passing = [];
  for (const label of submissionLabels) {
    const r1 = v1.submissions[label];
    const r2 = v2.submissions[label];
    const r1Pass =
      r1.status === 'PASS' &&
      isNonEmptyStringArray(r1.commandsRun) &&
      Array.isArray(r1.blockingFindings) &&
      r1.blockingFindings.length === 0;
    const r2Pass =
      r2.status === 'PASS' &&
      isNonEmptyStringArray(r2.commandsRun) &&
      Array.isArray(r2.blockingFindings) &&
      r2.blockingFindings.length === 0;

    if (r1Pass && r2Pass) {
      const combinedScore = (Number(r1.score) || 0) + (Number(r2.score) || 0);
      const preferredVotes =
        (v1.preferred === label ? 1 : 0) + (v2.preferred === label ? 1 : 0);
      passing.push({ label, combinedScore, preferredVotes, r1, r2 });
    }
  }

  if (passing.length === 0) {
    appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
      phase: 'task-adjudicate',
      decision: `Rejected task ${safeTaskId}: no submission passed both independent reviewers`,
      why: 'Both Reviewer 1 and Reviewer 2 must PASS with valid commandsRun and zero blockingFindings',
      evidence: `verdicts=${safeTaskId}`,
      result: 'REJECTED',
    });
    return { status: 'REJECTED', taskId: safeTaskId, reason: 'No submission passed both independent reviewers.' };
  }

  passing.sort((a, b) => {
    if (b.preferredVotes !== a.preferredVotes) return b.preferredVotes - a.preferredVotes;
    if (b.combinedScore !== a.combinedScore) return b.combinedScore - a.combinedScore;
    return a.label.localeCompare(b.label);
  });

  const winner = passing[0];
  const winnerMeta = blindMap.submissions[winner.label];

  const ticketBody = {
    version: 2,
    taskId: safeTaskId,
    repoId: computeRepoId(absRepo),
    engine: manifest.engine,
    baseSha: manifest.baseSha,
    commitSha: winnerMeta.commitSha,
    commitShas: winnerMeta.commitShas,
    patchId: winnerMeta.patchId,
    rangePatchId: winnerMeta.rangePatchId,
    allowSingleBuilder: Boolean(blindMap.allowSingleBuilder),
    seats: manifest.seats,
    winnerSeat: winnerMeta.seat,
    winningSubmission: winner.label,
    combinedScore: winner.combinedScore,
    verdicts: {
      reviewer1: {
        model: v1.model,
        status: winner.r1.status,
        score: Number(winner.r1.score) || 0,
        commandsRun: winner.r1.commandsRun,
        blockingFindings: winner.r1.blockingFindings,
      },
      reviewer2: {
        model: v2.model,
        status: winner.r2.status,
        score: Number(winner.r2.score) || 0,
        commandsRun: winner.r2.commandsRun,
        blockingFindings: winner.r2.blockingFindings,
      },
    },
    issuedAt: new Date().toISOString(),
  };

  const admission = {
    ...ticketBody,
    digest: buildAdmissionDigest(ticketBody),
  };

  verifyAdmissionTicket(admission, absRepo);
  const admissionPath = path.join(taskDir, 'admission.json');
  writeJsonAtomic(admissionPath, admission);

  appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
    phase: 'task-adjudicate',
    decision: `Approved ${safeTaskId} (${winnerMeta.seat} via ${winner.label}) for merge queue`,
    why: `Passed both independent reviewers (${manifest.seats.reviewer1}, ${manifest.seats.reviewer2})`,
    evidence: `sha=${winnerMeta.commitSha.slice(0, 10)} commits=${winnerMeta.commitShas.length} score=${winner.combinedScore}`,
    result: 'ADMITTED',
  });

  return { status: 'ADMITTED', admissionPath, admission };
}

function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  if (!command || command === '--help' || flags.help) {
    console.log(
      'Usage: task-pipeline.mjs <init|packet|adjudicate|verify-ticket> --repo <path> [options]'
    );
    process.exit(0);
  }

  if (command === 'init') {
    const repoDir = requireFlag(flags, 'repo');
    const taskId = requireFlag(flags, 'task-id');
    const engine = requireFlag(flags, 'engine');
    const baseRef = flags['base-ref'] ? String(flags['base-ref']) : null;
    const briefFile = requireFlag(flags, 'brief-file');
    const briefText = fs.readFileSync(briefFile, 'utf8');
    const manifest = initTask({
      repoDir,
      taskId,
      engine,
      baseRef,
      briefText,
      seats: {
        builderA: requireFlag(flags, 'builder-a'),
        builderB: requireFlag(flags, 'builder-b'),
        reviewer1: requireFlag(flags, 'reviewer-1'),
        reviewer2: requireFlag(flags, 'reviewer-2'),
      },
    });
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }

  if (command === 'packet') {
    const repoDir = requireFlag(flags, 'repo');
    const taskId = requireFlag(flags, 'task-id');
    const { reviewPacket } = buildReviewPacket({
      repoDir,
      taskId,
      allowSingleBuilder: Boolean(flags['allow-single-builder']),
    });
    console.log(JSON.stringify(reviewPacket, null, 2));
    return;
  }

  if (command === 'adjudicate') {
    const repoDir = requireFlag(flags, 'repo');
    const taskId = requireFlag(flags, 'task-id');
    const outcome = adjudicateTask({
      repoDir,
      taskId,
      verdict1Path: flags['verdict-1'] ? String(flags['verdict-1']) : null,
      verdict2Path: flags['verdict-2'] ? String(flags['verdict-2']) : null,
    });
    console.log(JSON.stringify(outcome, null, 2));
    if (outcome.status !== 'ADMITTED') {
      process.exit(1);
    }
    return;
  }

  if (command === 'verify-ticket') {
    const ticketPath = requireFlag(flags, 'admission');
    const repoDir = requireFlag(flags, 'repo');
    const ticket = readJson(ticketPath);
    verifyAdmissionTicket(ticket, repoDir);
    console.log(
      JSON.stringify({
        valid: true,
        taskId: ticket.taskId,
        commitSha: ticket.commitSha,
        commitCount: ticket.commitShas.length,
      })
    );
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

if (isCliEntry(import.meta.url, 'task-pipeline.mjs')) {
  try {
    main();
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}
