#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  appendDecisionRow,
  computePatchId,
  ensureFactoryDir,
  parseCliArgs,
  readJson,
  requireFlag,
  runGit,
  sha256Hex,
  writeJsonAtomic,
} from './common.mjs';

const VALID_ENGINES = new Set(['coordinator', 'feature', 'performance']);

export function validateSeatAssignment(seats) {
  const required = ['builderA', 'builderB', 'reviewer1', 'reviewer2'];
  const normalized = {};
  for (const key of required) {
    const val = typeof seats?.[key] === 'string' ? seats[key].trim() : '';
    if (!val) {
      throw new Error(`Missing model for seat "${key}".`);
    }
    normalized[key] = val;
  }

  const builderSet = new Set([normalized.builderA, normalized.builderB]);
  if (builderSet.has(normalized.reviewer1)) {
    throw new Error(`Self-review violation: reviewer1 (${normalized.reviewer1}) built a candidate.`);
  }
  if (builderSet.has(normalized.reviewer2)) {
    throw new Error(`Self-review violation: reviewer2 (${normalized.reviewer2}) built a candidate.`);
  }

  const distinct = new Set(Object.values(normalized));
  if (distinct.size !== 4) {
    throw new Error(
      `Model diversity violation: expected 4 distinct models across [builderA, builderB, reviewer1, reviewer2], got ${distinct.size} (${Object.values(normalized).join(', ')}).`
    );
  }
  return normalized;
}

export function buildAdmissionDigest(ticketBody) {
  const { digest: _ignored, ...payload } = ticketBody;
  return sha256Hex(payload);
}

export function verifyAdmissionTicket(ticket, expectedRepoDir = null) {
  if (!ticket || ticket.version !== 1) {
    throw new Error('Invalid admission ticket: missing or unsupported version.');
  }
  if (!VALID_ENGINES.has(ticket.engine)) {
    throw new Error(`Invalid admission ticket: unknown engine "${ticket.engine}".`);
  }
  validateSeatAssignment(ticket.seats);

  if (!ticket.commitSha || !/^[0-9a-f]{7,40}$/i.test(ticket.commitSha)) {
    throw new Error(`Invalid admission ticket: bad commitSha "${ticket.commitSha}".`);
  }
  if (!ticket.patchId || typeof ticket.patchId !== 'string') {
    throw new Error('Invalid admission ticket: missing patchId.');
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
    if (!Array.isArray(verdict.commandsRun) || verdict.commandsRun.length === 0) {
      throw new Error(`Admission ticket rejected: ${reviewerKey} recorded no proof commands.`);
    }
    if (Array.isArray(verdict.blockingFindings) && verdict.blockingFindings.length > 0) {
      throw new Error(`Admission ticket rejected: ${reviewerKey} reported blocking findings.`);
    }
  }

  const expectedDigest = buildAdmissionDigest(ticket);
  if (ticket.digest !== expectedDigest) {
    throw new Error('Admission ticket rejected: digest verification failed (tampered payload).');
  }

  if (expectedRepoDir) {
    const actualPatchId = computePatchId(expectedRepoDir, ticket.commitSha);
    if (actualPatchId !== ticket.patchId) {
      throw new Error(
        `Admission ticket rejected: patch-id mismatch for ${ticket.commitSha} (ticket=${ticket.patchId}, git=${actualPatchId}).`
      );
    }
  }

  return true;
}

function taskDirFor(repoDir, taskId) {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(taskId)) {
    throw new Error(`Invalid task-id "${taskId}". Use letters, numbers, dots, underscores, or hyphens.`);
  }
  return path.join(repoDir, '.pstack-factory', 'tasks', taskId);
}

export function initTask({
  repoDir,
  taskId,
  engine,
  baseRef = 'main',
  seats,
  briefText,
}) {
  if (!VALID_ENGINES.has(engine)) {
    throw new Error(`Invalid engine "${engine}". Expected coordinator, feature, or performance.`);
  }
  const validatedSeats = validateSeatAssignment(seats);
  const absRepo = path.resolve(repoDir);
  ensureFactoryDir(absRepo);
  const baseSha = runGit(absRepo, ['rev-parse', baseRef]);
  const taskDir = taskDirFor(absRepo, taskId);
  fs.mkdirSync(taskDir, { recursive: true });

  const worktreeAlpha = path.join(taskDir, 'worktree-alpha');
  const worktreeBeta = path.join(taskDir, 'worktree-beta');
  const branchAlpha = `factory/${taskId}/alpha`;
  const branchBeta = `factory/${taskId}/beta`;

  for (const [wt, br] of [
    [worktreeAlpha, branchAlpha],
    [worktreeBeta, branchBeta],
  ]) {
    if (fs.existsSync(wt)) {
      runGit(absRepo, ['worktree', 'remove', '--force', wt]);
    }
    try {
      runGit(absRepo, ['branch', '-D', br]);
    } catch {
      // Branch did not exist yet.
    }
    runGit(absRepo, ['worktree', 'add', '-b', br, wt, baseSha]);
  }

  const blindBrief = [
    `# Task: ${taskId}`,
    '',
    'Work strictly inside your assigned worktree and commit your finished change on the checked-out branch.',
    'Follow docs/design-principles.md and docs/project-goals.md when present, run all relevant tests, and include a short design rationale naming alternatives considered and rejected.',
    '',
    '## Specification',
    '',
    briefText.trim(),
    '',
  ].join('\n');

  const promptAlpha = path.join(taskDir, 'prompt-alpha.md');
  const promptBeta = path.join(taskDir, 'prompt-beta.md');
  fs.writeFileSync(promptAlpha, blindBrief, 'utf8');
  fs.writeFileSync(promptBeta, blindBrief, 'utf8');

  const manifest = {
    version: 1,
    taskId,
    engine,
    baseRef,
    baseSha,
    seats: validatedSeats,
    wall: {
      isolatedWorktrees: true,
      alphaWorktree: worktreeAlpha,
      alphaBranch: branchAlpha,
      betaWorktree: worktreeBeta,
      betaBranch: branchBeta,
      promptAlpha,
      promptBeta,
    },
    createdAt: new Date().toISOString(),
  };

  writeJsonAtomic(path.join(taskDir, 'manifest.json'), manifest);
  appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
    phase: 'task-init',
    decision: `Initialized blind 2x2 task ${taskId} (${engine})`,
    why: 'Enforce builder wall and 4 distinct models before work starts',
    evidence: `base=${baseSha.slice(0, 10)}`,
    result: 'ready',
  });
  return manifest;
}

export function buildReviewPacket({ repoDir, taskId, deterministicOrder = null }) {
  const absRepo = path.resolve(repoDir);
  const taskDir = taskDirFor(absRepo, taskId);
  const manifest = readJson(path.join(taskDir, 'manifest.json'));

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
    const stat = runGit(absRepo, ['diff', '--stat', `${manifest.baseSha}..${sha}`]);
    const diffPath = path.join(taskDir, `diff-${seat}.patch`);
    const patch = runGit(absRepo, ['diff', `${manifest.baseSha}..${sha}`]);
    fs.writeFileSync(diffPath, `${patch}\n`, 'utf8');
    candidates.push({
      seat,
      worktree: wt,
      commitSha: sha,
      patchId: computePatchId(absRepo, sha),
      diffStat: stat,
      diffFile: diffPath,
    });
  }

  if (candidates.length === 0) {
    throw new Error(`No builder committed changes past base ${manifest.baseSha}.`);
  }

  const shouldSwap =
    deterministicOrder !== null
      ? Boolean(deterministicOrder)
      : candidates.length === 2 && crypto.randomBytes(1)[0] % 2 === 1;
  const ordered = shouldSwap ? [candidates[1], candidates[0]] : candidates;

  const blindMap = {
    version: 1,
    taskId,
    baseSha: manifest.baseSha,
    submissions: {},
  };

  const reviewSubmissions = [];
  ordered.forEach((cand, idx) => {
    const label = `submission-${idx + 1}`;
    const blindDiffPath = path.join(taskDir, `${label}.patch`);
    fs.copyFileSync(cand.diffFile, blindDiffPath);
    blindMap.submissions[label] = {
      seat: cand.seat,
      builderModel: manifest.seats[cand.seat],
      commitSha: cand.commitSha,
      patchId: cand.patchId,
      worktree: cand.worktree,
    };
    reviewSubmissions.push({
      label,
      worktree: cand.worktree,
      commitSha: cand.commitSha,
      diffStat: cand.diffStat,
      diffFile: blindDiffPath,
    });
  });

  const reviewPacket = {
    version: 1,
    taskId,
    engine: manifest.engine,
    baseSha: manifest.baseSha,
    briefFile: manifest.wall.promptAlpha,
    submissions: reviewSubmissions,
    instructions:
      'Evaluate every submission independently by running real checks in its worktree. Never guess outcomes. Report blockingFindings only when backed by commandsRun.',
  };

  writeJsonAtomic(path.join(taskDir, 'blind-map.json'), blindMap);
  writeJsonAtomic(path.join(taskDir, 'review-packet.json'), reviewPacket);
  return { reviewPacket, blindMap };
}

export function adjudicateTask({
  repoDir,
  taskId,
  verdict1Path = null,
  verdict2Path = null,
}) {
  const absRepo = path.resolve(repoDir);
  const taskDir = taskDirFor(absRepo, taskId);
  const manifest = readJson(path.join(taskDir, 'manifest.json'));
  const blindMap = readJson(path.join(taskDir, 'blind-map.json'));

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
      Array.isArray(r1.commandsRun) &&
      r1.commandsRun.length > 0 &&
      (!r1.blockingFindings || r1.blockingFindings.length === 0);
    const r2Pass =
      r2.status === 'PASS' &&
      Array.isArray(r2.commandsRun) &&
      r2.commandsRun.length > 0 &&
      (!r2.blockingFindings || r2.blockingFindings.length === 0);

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
      decision: `Rejected task ${taskId}: no submission passed both independent reviewers`,
      why: 'Both Reviewer 1 and Reviewer 2 must PASS with zero blocking findings',
      evidence: `verdicts=${taskId}`,
      result: 'REJECTED',
    });
    return { status: 'REJECTED', taskId, reason: 'No submission passed both independent reviewers.' };
  }

  passing.sort((a, b) => {
    if (b.preferredVotes !== a.preferredVotes) return b.preferredVotes - a.preferredVotes;
    if (b.combinedScore !== a.combinedScore) return b.combinedScore - a.combinedScore;
    return a.label.localeCompare(b.label);
  });

  const winner = passing[0];
  const winnerMeta = blindMap.submissions[winner.label];

  const ticketBody = {
    version: 1,
    taskId,
    engine: manifest.engine,
    baseSha: manifest.baseSha,
    commitSha: winnerMeta.commitSha,
    patchId: winnerMeta.patchId,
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
        blockingFindings: winner.r1.blockingFindings || [],
      },
      reviewer2: {
        model: v2.model,
        status: winner.r2.status,
        score: Number(winner.r2.score) || 0,
        commandsRun: winner.r2.commandsRun,
        blockingFindings: winner.r2.blockingFindings || [],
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
    decision: `Approved ${taskId} (${winnerMeta.seat} via ${winner.label}) for merge queue`,
    why: `Passed both independent reviewers (${manifest.seats.reviewer1}, ${manifest.seats.reviewer2})`,
    evidence: `sha=${winnerMeta.commitSha.slice(0, 10)} score=${winner.combinedScore}`,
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
    const baseRef = flags['base-ref'] ? String(flags['base-ref']) : 'main';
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
    const { reviewPacket } = buildReviewPacket({ repoDir, taskId });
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
    const repoDir = flags.repo ? String(flags.repo) : null;
    const ticket = readJson(ticketPath);
    verifyAdmissionTicket(ticket, repoDir);
    console.log(JSON.stringify({ valid: true, taskId: ticket.taskId, commitSha: ticket.commitSha }));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

if (
  process.argv[1] &&
  path.basename(process.argv[1]) === 'task-pipeline.mjs' &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    main();
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}
