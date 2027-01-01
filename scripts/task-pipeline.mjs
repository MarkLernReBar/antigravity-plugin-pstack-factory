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
  loadFactoryConfig,
  parseCliArgs,
  readJson,
  requireFlag,
  runGit,
  validateSlug,
  writeGitDiffToFile,
  writeJsonAtomic,
} from './common.mjs';

const VALID_ENGINES = new Set(['coordinator', 'feature', 'performance']);
const WEAK_REVIEWER_RX = /(^|[/:._-])(flash[-_]?lite|nano)($|[/:._-])/i;
const MAX_PREVIEW_CHARS = 12000;

function schemaError(message) {
  const err = new Error(`SCHEMA_ERROR: ${message}`);
  err.exitCode = 2;
  return err;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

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

function linkWorkspacePaths(absRepo, destDir, links = []) {
  if (!Array.isArray(links) || links.length === 0) return [];
  const linked = [];
  const excludeEntries = [];
  for (const rawRel of links) {
    const rel = String(rawRel ?? '').trim().replace(/^[/\\]+/, '');
    if (!rel) continue;
    let src;
    let dest;
    try {
      src = assertWithinDir(absRepo, path.join(absRepo, rel), 'workspaceLink');
      dest = assertWithinDir(destDir, path.join(destDir, rel), 'workspaceLinkDest');
    } catch {
      continue;
    }
    if (!fs.existsSync(src)) continue;
    if (fs.existsSync(dest)) continue;
    try {
      const stat = fs.lstatSync(src);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const type = stat.isDirectory() ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file';
      fs.symlinkSync(src, dest, type);
      linked.push(rel);
      excludeEntries.push(rel.replace(/\\/g, '/'));
    } catch {
      // Best-effort symlink; do not break clone creation if OS disallows symlinks.
    }
  }
  if (excludeEntries.length > 0) {
    try {
      const excludePath = path.join(destDir, '.git', 'info', 'exclude');
      fs.mkdirSync(path.dirname(excludePath), { recursive: true });
      const current = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
      const existingSet = new Set(current.split(/\r?\n/).map((l) => l.trim()));
      const additions = excludeEntries.filter((e) => !existingSet.has(e));
      if (additions.length > 0) {
        const prefix = current.length > 0 && !current.endsWith('\n') ? '\n' : '';
        fs.appendFileSync(excludePath, `${prefix}${additions.join('\n')}\n`, 'utf8');
      }
    } catch {
      // Ignore exclude write error.
    }
  }
  return linked;
}

function createIsolatedBuilderClone(absRepo, destDir, baseSha, workspaceLinks = []) {
  safeRmSync(destDir);
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  runGit(absRepo, ['clone', '--local', '--no-tags', '--no-checkout', absRepo, destDir]);
  copyGitIdentity(absRepo, destDir);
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
  linkWorkspacePaths(absRepo, destDir, workspaceLinks);
}

function createBlindedReviewCheckout(absRepo, privateRef, destDir, workspaceLinks = []) {
  safeRmSync(destDir);
  fs.mkdirSync(destDir, { recursive: true });
  runGit(destDir, ['init']);
  copyGitIdentity(absRepo, destDir);
  runGit(destDir, ['fetch', '--no-tags', absRepo, privateRef]);
  runGit(destDir, ['checkout', '--detach', 'FETCH_HEAD']);
  linkWorkspacePaths(absRepo, destDir, workspaceLinks);
}

function isNonEmptyStringArray(arr) {
  return (
    Array.isArray(arr) &&
    arr.length > 0 &&
    arr.every((item) => typeof item === 'string' && item.trim().length > 0)
  );
}

export function validateSeatAssignment(seats, opts = {}) {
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

  if (!opts.allowWeakReviewer) {
    for (const revSeat of ['reviewer1', 'reviewer2']) {
      if (WEAK_REVIEWER_RX.test(normalized[revSeat])) {
        throw new Error(
          `Weak reviewer seat violation: "${normalized[revSeat]}" is blocked from ${revSeat}. Assign stronger models to reviewers (place fast-tier models on builderB, or pass --allow-weak-reviewer).`
        );
      }
    }
  }

  return normalized;
}

export function validateVerdictPayload(seat, verdict, expectedModel, requiredLabels) {
  if (!isPlainObject(verdict)) {
    throw schemaError(`${seat} verdict must be a JSON object.`);
  }
  if (verdict.reviewerSeat && verdict.reviewerSeat !== seat) {
    throw schemaError(`Verdict seat mismatch: expected "${seat}", got "${verdict.reviewerSeat}".`);
  }
  if (verdict.model !== expectedModel) {
    throw schemaError(
      `Reviewer model mismatch for ${seat}: expected "${expectedModel}", got "${verdict.model}".`
    );
  }
  if (!isPlainObject(verdict.submissions)) {
    throw schemaError(
      `${seat} "submissions" must be a JSON object keyed by submission label (${requiredLabels.join(', ')}), not an array or null.`
    );
  }
  for (const label of requiredLabels) {
    const sub = verdict.submissions[label];
    if (!isPlainObject(sub)) {
      throw schemaError(`${seat} did not evaluate required submission "${label}" as a JSON object.`);
    }
    if (sub.status !== 'PASS' && sub.status !== 'FAIL') {
      throw schemaError(
        `${seat} submission "${label}" has invalid status "${sub.status}". Expected "PASS" or "FAIL".`
      );
    }
    if (typeof sub.score !== 'number' || !Number.isFinite(sub.score)) {
      throw schemaError(`${seat} submission "${label}" must provide a numeric "score" on the 0-10 scale.`);
    }
    if (sub.score < 0 || sub.score > 10) {
      throw schemaError(
        `${seat} submission "${label}" score ${sub.score} is out of range. Use the 0-10 scale (not 0-100).`
      );
    }
    if (!isNonEmptyStringArray(sub.commandsRun)) {
      throw schemaError(
        `${seat} submission "${label}" must include a non-empty "commandsRun" string array.`
      );
    }
    if (
      !Array.isArray(sub.blockingFindings) ||
      !sub.blockingFindings.every((f) => typeof f === 'string' && f.trim().length > 0)
    ) {
      throw schemaError(
        `${seat} submission "${label}" must provide "blockingFindings" as an array of non-empty strings.`
      );
    }
    if (sub.status === 'PASS' && sub.blockingFindings.length > 0) {
      throw schemaError(
        `${seat} submission "${label}" cannot be "PASS" with non-empty blockingFindings.`
      );
    }
    if (sub.status === 'FAIL' && sub.blockingFindings.length === 0) {
      throw schemaError(
        `${seat} submission "${label}" is "FAIL" but reported empty blockingFindings; include at least one concrete blocking defect.`
      );
    }
  }
  return true;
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
  validateSeatAssignment(ticket.seats, { allowWeakReviewer: true });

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
  allowWeakReviewer = null,
  envLinks = [],
}) {
  if (!VALID_ENGINES.has(engine)) {
    throw new Error(`Invalid engine "${engine}". Expected coordinator, feature, or performance.`);
  }
  const safeTaskId = validateSlug(taskId, 'task-id');
  const absRepo = path.resolve(expandTilde(repoDir));
  const repoConfig = loadFactoryConfig(absRepo);
  const effectiveAllowWeak =
    allowWeakReviewer !== null ? Boolean(allowWeakReviewer) : Boolean(repoConfig.allowWeakReviewer);
  const validatedSeats = validateSeatAssignment(seats, { allowWeakReviewer: effectiveAllowWeak });
  ensureFactoryDir(absRepo);
  const resolvedBaseRef = baseRef || detectDefaultBranch(absRepo);
  const baseSha = runGit(absRepo, ['rev-parse', resolvedBaseRef]);
  let parentHeadAtInit = baseSha;
  try {
    parentHeadAtInit = runGit(absRepo, ['rev-parse', 'HEAD']);
  } catch {
    parentHeadAtInit = baseSha;
  }
  const taskDir = taskDirFor(absRepo, safeTaskId);
  const privateDir = privateTaskDirFor(absRepo, safeTaskId);
  const links = Array.from(new Set([...(repoConfig.workspaceLinks || []), ...(envLinks || [])]));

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

  createIsolatedBuilderClone(absRepo, worktreeAlpha, baseSha, links);
  createIsolatedBuilderClone(absRepo, worktreeBeta, baseSha, links);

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
  fs.writeFileSync(path.join(privateDir, 'brief.md'), blindBrief, 'utf8');

  const manifest = {
    version: 2,
    taskId: safeTaskId,
    repoId: computeRepoId(absRepo),
    engine,
    baseRef: resolvedBaseRef,
    baseSha,
    originBaseSha: baseSha,
    parentHeadAtInit,
    parentTaskId: null,
    revisionBaseSha: null,
    revisionOf: null,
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

export function reviseTask({
  repoDir,
  fromTaskId,
  submissionLabel,
  taskId,
  fixBriefText,
  seats,
  mode = 'dual',
  allowWeakReviewer = null,
  envLinks = [],
}) {
  if (mode !== 'dual' && mode !== 'single') {
    throw new Error(`Invalid revision mode "${mode}". Expected "dual" or "single".`);
  }
  const safeFromId = validateSlug(fromTaskId, 'from-task-id');
  const safeTaskId = validateSlug(taskId, 'task-id');
  if (safeTaskId === safeFromId) {
    throw new Error(`Revision taskId "${safeTaskId}" must differ from parent task "${safeFromId}".`);
  }
  const absRepo = path.resolve(expandTilde(repoDir));
  const repoConfig = loadFactoryConfig(absRepo);
  const effectiveAllowWeak =
    allowWeakReviewer !== null ? Boolean(allowWeakReviewer) : Boolean(repoConfig.allowWeakReviewer);

  const fromManifest = readTaskManifest(absRepo, safeFromId);
  const fromBlindMap = readTaskBlindMap(absRepo, safeFromId);
  const fromCandidate = fromBlindMap.submissions?.[submissionLabel];
  if (!fromCandidate || !fromCandidate.commitSha) {
    throw new Error(
      `Submission "${submissionLabel}" not found in sealed blind-map for task "${safeFromId}".`
    );
  }

  const validatedSeats = validateSeatAssignment(seats, { allowWeakReviewer: effectiveAllowWeak });
  const origModelLower = String(fromCandidate.builderModel || '').toLowerCase();
  if (origModelLower) {
    for (const revSeat of ['reviewer1', 'reviewer2']) {
      if (validatedSeats[revSeat].toLowerCase() === origModelLower) {
        throw new Error(
          `Cross-round self-review violation: ${revSeat} (${validatedSeats[revSeat]}) authored the base candidate in "${safeFromId}".`
        );
      }
    }
  }

  const candidateSha = fromCandidate.commitSha;
  runGit(absRepo, ['rev-parse', '--verify', `${candidateSha}^{commit}`]);
  const originBaseSha = fromManifest.originBaseSha || fromManifest.baseSha;
  runGit(absRepo, ['merge-base', '--is-ancestor', originBaseSha, candidateSha]);

  let parentHeadAtInit = originBaseSha;
  try {
    parentHeadAtInit = runGit(absRepo, ['rev-parse', 'HEAD']);
  } catch {
    parentHeadAtInit = originBaseSha;
  }

  const taskDir = taskDirFor(absRepo, safeTaskId);
  const privateDir = privateTaskDirFor(absRepo, safeTaskId);
  const links = Array.from(new Set([...(repoConfig.workspaceLinks || []), ...(envLinks || [])]));

  safeRmSync(path.join(taskDir, 'builders'));
  safeRmSync(path.join(taskDir, 'review'));
  fs.mkdirSync(taskDir, { recursive: true });
  fs.mkdirSync(privateDir, { recursive: true });

  const buildersRoot = path.join(taskDir, 'builders');
  const worktreeAlpha = path.join(buildersRoot, `ws-${crypto.randomBytes(6).toString('hex')}`);
  createIsolatedBuilderClone(absRepo, worktreeAlpha, candidateSha, links);

  let worktreeBeta = null;
  if (mode === 'dual') {
    worktreeBeta = path.join(buildersRoot, `ws-${crypto.randomBytes(6).toString('hex')}`);
    createIsolatedBuilderClone(absRepo, worktreeBeta, candidateSha, links);
  }

  const blindBrief = [
    `# Task: ${safeTaskId} (Surgical Revision of ${safeFromId})`,
    '',
    'Work strictly inside your assigned repository workspace (already seeded with the prior candidate commit) and commit your surgical fix on branch `work`.',
    'Address every required defect without regressing existing functionality, run all relevant tests, and include a short design rationale.',
    '',
    '## Specification',
    '',
    fixBriefText.trim(),
    '',
  ].join('\n');

  const briefPath = path.join(taskDir, 'brief.md');
  fs.writeFileSync(briefPath, blindBrief, 'utf8');
  fs.writeFileSync(path.join(privateDir, 'brief.md'), blindBrief, 'utf8');

  const manifest = {
    version: 2,
    taskId: safeTaskId,
    repoId: computeRepoId(absRepo),
    engine: fromManifest.engine,
    baseRef: fromManifest.baseRef,
    baseSha: originBaseSha,
    originBaseSha,
    revisionBaseSha: candidateSha,
    parentTaskId: safeFromId,
    parentHeadAtInit,
    revisionOf: {
      taskId: safeFromId,
      submissionLabel,
      candidateSha,
      mode,
      originalBuilderModel: fromCandidate.builderModel || null,
    },
    seats: validatedSeats,
    wall: {
      isolatedClones: true,
      isolatedWorktrees: true,
      alphaWorktree: worktreeAlpha,
      alphaBranch: 'work',
      betaWorktree: worktreeBeta,
      betaBranch: worktreeBeta ? 'work' : null,
      promptAlpha: briefPath,
      promptBeta: worktreeBeta ? briefPath : null,
    },
    createdAt: new Date().toISOString(),
  };

  writeJsonAtomic(path.join(privateDir, 'manifest.json'), manifest);
  appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
    phase: 'task-revise',
    decision: `Initialized surgical revision ${safeTaskId} from ${safeFromId} (${mode})`,
    why: `Seeded workspace at candidate ${candidateSha.slice(0, 10)} to fix localized defects without restarting from base`,
    evidence: `parent=${safeFromId} origin=${originBaseSha.slice(0, 10)} cand=${candidateSha.slice(0, 10)}`,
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
  const repoConfig = loadFactoryConfig(absRepo);
  const taskDir = taskDirFor(absRepo, safeTaskId);
  const privateDir = privateTaskDirFor(absRepo, safeTaskId);
  const manifest = readTaskManifest(absRepo, safeTaskId);
  const minAncestorSha = manifest.revisionBaseSha || manifest.baseSha;
  const effectiveAllowSingle =
    Boolean(allowSingleBuilder) || manifest.revisionOf?.mode === 'single';

  // Detect accidental parent-repo contamination during build
  const warnings = [];
  try {
    const curHead = runGit(absRepo, ['rev-parse', 'HEAD']);
    if (manifest.parentHeadAtInit && curHead !== manifest.parentHeadAtInit) {
      warnings.push(
        `Parent repo HEAD moved during task (${manifest.parentHeadAtInit.slice(0, 10)} -> ${curHead.slice(0, 10)}); confirm no builder committed outside its isolated clone.`
      );
    }
    const dirtyParent = runGit(absRepo, ['status', '--porcelain', '--', '.', ':!.pstack-factory']);
    if (dirtyParent) {
      warnings.push(
        'Parent repo has uncommitted changes outside .pstack-factory; confirm builders stayed inside isolated clones.'
      );
    }
  } catch {
    // Best-effort contamination check.
  }

  const builderSpecs = [['builderA', manifest.wall.alphaWorktree]];
  if (manifest.wall.betaWorktree) {
    builderSpecs.push(['builderB', manifest.wall.betaWorktree]);
  }

  const candidates = [];
  for (const [seat, wt] of builderSpecs) {
    if (!wt || !fs.existsSync(wt)) continue;
    const sha = runGit(wt, ['rev-parse', 'HEAD']);
    if (sha === minAncestorSha) {
      continue;
    }
    const privateRef = `refs/factory-private/${safeTaskId}/${seat}`;
    runGit(absRepo, ['fetch', '--no-tags', wt, `HEAD:${privateRef}`]);
    runGit(absRepo, ['merge-base', '--is-ancestor', minAncestorSha, sha]);
    runGit(absRepo, ['merge-base', '--is-ancestor', manifest.baseSha, sha]);

    const commitShas = listCommitsInRange(absRepo, manifest.baseSha, sha);
    if (commitShas.length === 0) continue;

    const stat = runGit(absRepo, ['diff', '--stat', `${manifest.baseSha}..${sha}`]);
    candidates.push({
      seat,
      privateRef,
      commitSha: sha,
      commitShas,
      patchId: computePatchId(absRepo, sha),
      rangePatchId: computeRangePatchId(absRepo, manifest.baseSha, sha),
      diffStat: stat,
    });
  }

  if (candidates.length === 0) {
    throw new Error(`No builder committed changes past base ${minAncestorSha}.`);
  }
  if (candidates.length < 2 && !effectiveAllowSingle) {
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
  const sourceBrief = fs.existsSync(manifest.wall.promptAlpha)
    ? manifest.wall.promptAlpha
    : path.join(privateDir, 'brief.md');
  fs.copyFileSync(sourceBrief, reviewBriefPath);

  const blindMap = {
    version: 2,
    taskId: safeTaskId,
    baseSha: manifest.baseSha,
    revisionBaseSha: manifest.revisionBaseSha || null,
    allowSingleBuilder: Boolean(effectiveAllowSingle),
    submissions: {},
  };

  const reviewSubmissions = [];
  const durableSubmissions = [];
  ordered.forEach((cand, idx) => {
    const label = `submission-${idx + 1}`;
    const blindDiffPath = path.join(reviewDir, `${label}.patch`);
    const reviewCheckoutDir = path.join(reviewDir, label);
    writeGitDiffToFile(absRepo, `${manifest.baseSha}..${cand.commitSha}`, blindDiffPath);
    let revisionDeltaFile = null;
    if (manifest.revisionBaseSha) {
      revisionDeltaFile = path.join(reviewDir, `${label}.revision-delta.patch`);
      writeGitDiffToFile(absRepo, `${manifest.revisionBaseSha}..${cand.commitSha}`, revisionDeltaFile);
    }
    createBlindedReviewCheckout(absRepo, cand.privateRef, reviewCheckoutDir, repoConfig.workspaceLinks);

    let diffPreview = '';
    let diffTruncated = false;
    try {
      const fd = fs.openSync(blindDiffPath, 'r');
      try {
        const buf = Buffer.alloc(MAX_PREVIEW_CHARS + 1);
        const bytesRead = fs.readSync(fd, buf, 0, MAX_PREVIEW_CHARS + 1, 0);
        if (bytesRead > MAX_PREVIEW_CHARS) {
          diffPreview = `${buf.subarray(0, MAX_PREVIEW_CHARS).toString('utf8')}\n... [truncated]`;
          diffTruncated = true;
        } else {
          diffPreview = buf.subarray(0, bytesRead).toString('utf8');
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      diffPreview = '';
    }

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
      ...(revisionDeltaFile ? { revisionDeltaFile } : {}),
    });
    durableSubmissions.push({
      label,
      commitSha: cand.commitSha,
      commitCount: cand.commitShas.length,
      diffStat: cand.diffStat,
      diffPreview,
      diffTruncated,
    });
  });

  const reviewPacket = {
    version: 2,
    taskId: safeTaskId,
    engine: manifest.engine,
    baseSha: manifest.baseSha,
    ...(manifest.revisionBaseSha ? { revisionBaseSha: manifest.revisionBaseSha } : {}),
    briefFile: reviewBriefPath,
    submissions: reviewSubmissions,
    ...(warnings.length > 0 ? { warnings } : {}),
    instructions:
      'Evaluate every submission independently by running real checks in its detached review directory. Never guess outcomes. Score strictly on the 0-10 scale. Report blockingFindings only when backed by commandsRun.',
  };

  writeJsonAtomic(path.join(privateDir, 'blind-map.json'), blindMap);
  writeJsonAtomic(path.join(privateDir, 'review-packet-meta.json'), {
    version: 2,
    taskId: safeTaskId,
    baseSha: manifest.baseSha,
    submissions: durableSubmissions,
    createdAt: new Date().toISOString(),
  });
  writeJsonAtomic(path.join(reviewDir, 'review-packet.json'), reviewPacket);

  if (candidates.length === 1 && allowSingleBuilder && manifest.revisionOf?.mode !== 'single') {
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

export function pruneTaskWorkspaces({ repoDir, taskId }) {
  const safeTaskId = validateSlug(taskId, 'task-id');
  const absRepo = path.resolve(expandTilde(repoDir));
  const taskDir = taskDirFor(absRepo, safeTaskId);
  const privateDir = privateTaskDirFor(absRepo, safeTaskId);
  const removed = [];

  const buildersDir = path.join(taskDir, 'builders');
  if (fs.existsSync(buildersDir)) {
    safeRmSync(buildersDir);
    removed.push(buildersDir);
  }
  const reviewDir = path.join(taskDir, 'review');
  if (fs.existsSync(reviewDir)) {
    for (const entry of fs.readdirSync(reviewDir)) {
      if (!/^submission-\d+$/.test(entry)) continue;
      const subDir = path.join(reviewDir, entry);
      if (fs.existsSync(subDir) && fs.lstatSync(subDir).isDirectory()) {
        safeRmSync(subDir);
        removed.push(subDir);
      }
    }
  }

  const outcomePath = path.join(privateDir, 'outcome.json');
  if (fs.existsSync(outcomePath)) {
    try {
      const outcome = readJson(outcomePath);
      outcome.prunedAt = new Date().toISOString();
      writeJsonAtomic(outcomePath, outcome);
    } catch {
      // Ignore outcome update failure.
    }
  }
  return { taskId: safeTaskId, removedCount: removed.length, removed };
}

export function pruneAllSettledWorkspaces({ repoDir }) {
  const absRepo = path.resolve(expandTilde(repoDir));
  const tasksRoot = path.join(absRepo, '.pstack-factory', 'tasks');
  const privateRoot = path.join(absRepo, '.pstack-factory', 'private', 'tasks');
  if (!fs.existsSync(tasksRoot)) return { prunedTasks: [] };
  const prunedTasks = [];
  for (const name of fs.readdirSync(tasksRoot)) {
    const taskDir = path.join(tasksRoot, name);
    const privDir = path.join(privateRoot, name);
    const settled =
      fs.existsSync(path.join(privDir, 'outcome.json')) ||
      fs.existsSync(path.join(taskDir, 'admission.json')) ||
      (fs.existsSync(path.join(taskDir, 'verdict-reviewer-1.json')) &&
        fs.existsSync(path.join(taskDir, 'verdict-reviewer-2.json')));
    if (!settled) continue;
    const res = pruneTaskWorkspaces({ repoDir: absRepo, taskId: name });
    if (res.removedCount > 0) prunedTasks.push(res);
  }
  return { prunedTasks };
}

function summarizeReviewerOutcome(verdict, submissionLabels) {
  const failing = [];
  const findings = [];
  let bestScore = -1;
  let totalCommands = 0;
  let anyPass = false;
  for (const label of submissionLabels) {
    const sub = verdict.submissions[label];
    if (!sub) continue;
    totalCommands += sub.commandsRun.length;
    if (sub.status === 'PASS') {
      anyPass = true;
      if (sub.score > bestScore) bestScore = sub.score;
    } else {
      failing.push(label);
      for (const f of sub.blockingFindings) findings.push(`${label}: ${f}`);
      if (bestScore < 0 || sub.score > bestScore) bestScore = sub.score;
    }
  }
  return {
    model: verdict.model,
    status: anyPass ? 'PASS' : 'FAIL',
    score: bestScore >= 0 ? bestScore : 0,
    commandsCount: totalCommands,
    blockingCount: findings.length,
    blockingFindings: findings,
  };
}

export function adjudicateTask({
  repoDir,
  taskId,
  verdict1Path = null,
  verdict2Path = null,
  keepWorkspaces = false,
}) {
  const safeTaskId = validateSlug(taskId, 'task-id');
  const absRepo = path.resolve(expandTilde(repoDir));
  const taskDir = taskDirFor(absRepo, safeTaskId);
  const privateDir = privateTaskDirFor(absRepo, safeTaskId);
  const manifest = readTaskManifest(absRepo, safeTaskId);
  const blindMap = readTaskBlindMap(absRepo, safeTaskId);

  validateSeatAssignment(manifest.seats, { allowWeakReviewer: true });

  const resolvedV1Path = verdict1Path || path.join(taskDir, 'verdict-reviewer-1.json');
  const resolvedV2Path = verdict2Path || path.join(taskDir, 'verdict-reviewer-2.json');
  const v1 = readJson(resolvedV1Path);
  const v2 = readJson(resolvedV2Path);

  const submissionLabels = Object.keys(blindMap.submissions);
  // Strict schema validation BEFORE mutating any files or decisions.tsv
  validateVerdictPayload('reviewer1', v1, manifest.seats.reviewer1, submissionLabels);
  validateVerdictPayload('reviewer2', v2, manifest.seats.reviewer2, submissionLabels);

  // Persist durable copies of validated verdicts in private/tasks/<id>/
  writeJsonAtomic(path.join(privateDir, 'verdict-reviewer-1.json'), v1);
  writeJsonAtomic(path.join(privateDir, 'verdict-reviewer-2.json'), v2);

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
      const combinedScore = Number(r1.score) + Number(r2.score);
      const preferredVotes =
        (v1.preferred === label ? 1 : 0) + (v2.preferred === label ? 1 : 0);
      passing.push({ label, combinedScore, preferredVotes, r1, r2 });
    }
  }

  if (passing.length === 0) {
    const r1Sum = summarizeReviewerOutcome(v1, submissionLabels);
    const r2Sum = summarizeReviewerOutcome(v2, submissionLabels);
    const allFindings = [...r1Sum.blockingFindings, ...r2Sum.blockingFindings];
    const conciseWhy =
      allFindings.length > 0
        ? allFindings.join(' | ').slice(0, 240)
        : 'Both Reviewer 1 and Reviewer 2 must PASS with valid commandsRun and zero blockingFindings';

    const outcome = {
      version: 2,
      taskId: safeTaskId,
      status: 'REJECTED',
      decidedAt: new Date().toISOString(),
      winnerSeat: null,
      winningSubmission: null,
      commitSha: null,
      combinedScore: null,
      reviewers: { reviewer1: r1Sum, reviewer2: r2Sum },
      blockingFindings: allFindings,
      prunedAt: null,
    };
    writeJsonAtomic(path.join(privateDir, 'outcome.json'), outcome);

    appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
      phase: 'task-adjudicate',
      decision: `Rejected task ${safeTaskId}: no submission passed both independent reviewers`,
      why: conciseWhy,
      evidence: `verdicts=${safeTaskId} issues=${allFindings.length}`,
      result: 'REJECTED',
    });

    const pruned = keepWorkspaces ? null : pruneTaskWorkspaces({ repoDir: absRepo, taskId: safeTaskId });
    return {
      status: 'REJECTED',
      taskId: safeTaskId,
      reason: 'No submission passed both independent reviewers.',
      blockingFindings: allFindings,
      pruned,
    };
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
  const durableAdmissionPath = path.join(privateDir, 'admission.json');
  writeJsonAtomic(admissionPath, admission);
  writeJsonAtomic(durableAdmissionPath, admission);
  writeJsonAtomic(path.join(privateDir, 'outcome.json'), {
    version: 2,
    taskId: safeTaskId,
    status: 'ADMITTED',
    decidedAt: admission.issuedAt,
    winnerSeat: winnerMeta.seat,
    winningSubmission: winner.label,
    commitSha: winnerMeta.commitSha,
    combinedScore: winner.combinedScore,
    reviewers: {
      reviewer1: {
        model: v1.model,
        status: winner.r1.status,
        score: Number(winner.r1.score) || 0,
        commandsCount: winner.r1.commandsRun.length,
        blockingCount: 0,
        blockingFindings: [],
      },
      reviewer2: {
        model: v2.model,
        status: winner.r2.status,
        score: Number(winner.r2.score) || 0,
        commandsCount: winner.r2.commandsRun.length,
        blockingCount: 0,
        blockingFindings: [],
      },
    },
    blockingFindings: [],
    prunedAt: null,
  });

  appendDecisionRow(path.join(absRepo, '.pstack-factory', 'decisions.tsv'), {
    phase: 'task-adjudicate',
    decision: `Approved ${safeTaskId} (${winnerMeta.seat} via ${winner.label}) for merge queue`,
    why: `Passed both independent reviewers (${manifest.seats.reviewer1}, ${manifest.seats.reviewer2})`,
    evidence: `sha=${winnerMeta.commitSha.slice(0, 10)} commits=${winnerMeta.commitShas.length} score=${winner.combinedScore}/20`,
    result: 'ADMITTED',
  });

  const pruned = keepWorkspaces ? null : pruneTaskWorkspaces({ repoDir: absRepo, taskId: safeTaskId });
  return { status: 'ADMITTED', admissionPath, durableAdmissionPath, admission, pruned };
}

function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  if (!command || command === '--help' || flags.help) {
    console.log(
      'Usage: task-pipeline.mjs <init|revise|packet|adjudicate|prune|verify-ticket> --repo <path> [options]'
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
      allowWeakReviewer: flags['allow-weak-reviewer'] ? true : null,
      envLinks: flags['env-link'] ? String(flags['env-link']).split(',').filter(Boolean) : [],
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

  if (command === 'revise') {
    const repoDir = requireFlag(flags, 'repo');
    const fromTaskId = requireFlag(flags, 'from');
    const submissionLabel = requireFlag(flags, 'submission');
    const taskId = requireFlag(flags, 'task-id');
    const briefFile = requireFlag(flags, 'brief-file');
    const fixBriefText = fs.readFileSync(briefFile, 'utf8');
    const mode = flags.mode ? String(flags.mode) : 'dual';
    const manifest = reviseTask({
      repoDir,
      fromTaskId,
      submissionLabel,
      taskId,
      fixBriefText,
      mode,
      allowWeakReviewer: flags['allow-weak-reviewer'] ? true : null,
      envLinks: flags['env-link'] ? String(flags['env-link']).split(',').filter(Boolean) : [],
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
      keepWorkspaces: Boolean(flags['keep-workspaces']),
    });
    console.log(JSON.stringify(outcome, null, 2));
    if (outcome.status !== 'ADMITTED') {
      process.exit(1);
    }
    return;
  }

  if (command === 'prune') {
    const repoDir = requireFlag(flags, 'repo');
    if (flags['all-settled']) {
      console.log(JSON.stringify(pruneAllSettledWorkspaces({ repoDir }), null, 2));
      return;
    }
    const taskId = requireFlag(flags, 'task-id');
    console.log(JSON.stringify(pruneTaskWorkspaces({ repoDir, taskId }), null, 2));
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
    process.exit(Number.isInteger(err.exitCode) ? err.exitCode : 1);
  }
}
