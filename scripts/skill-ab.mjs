#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  appendDecisionRow,
  assertWithinDir,
  expandTilde,
  isCliEntry,
  parseCliArgs,
  readJson,
  requireFlag,
  validateSlug,
  writeJsonAtomic,
} from './common.mjs';

export const MAX_SKILL_BYTES = 24000;

export const FORBIDDEN_BLINDING_PATTERNS = [
  { word: 'eval', regex: /\beval(?:s|uate|uates|uated|uating|uation|uations)?\b/i },
  { word: 'test', regex: /\btest(?:s|ed|ing|er|ers)?\b/i },
  { word: 'judge', regex: /\bjudg(?:e|es|ed|ing|ment|ments|ement|ements)\b/i },
  { word: 'experiment', regex: /\bexperiment(?:s|ed|ing|al|ation)?\b/i },
  { word: 'rubric', regex: /\brubrics?\b/i },
  { word: 'score', regex: /\bscor(?:e|es|ed|ing)\b/i },
  { word: 'compare', regex: /\bcompar(?:e|es|ed|ing|ison|isons|ative)\b/i },
  { word: 'benchmark', regex: /\bbenchmark(?:s|ed|ing)?\b/i },
  { word: 'candidate', regex: /\bcandidates?\b/i },
  { word: 'arena', regex: /\barenas?\b/i },
  { word: 'variant', regex: /\bvariants?\b/i },
  { word: 'baseline', regex: /\bbaselines?\b/i },
  { word: 'control', regex: /\bcontrol(?:s|led|ling)?\b/i },
  { word: 'treatment', regex: /\btreatments?\b/i },
];

export const FORBIDDEN_BLINDING_WORDS = FORBIDDEN_BLINDING_PATTERNS.map((p) => p.word);

const MECHANICAL_SMELL_PATTERNS = [
  {
    id: 'formatting-rule',
    regex: /\b(indent with \d+ spaces|always use semicolons|max line length \d+|sort imports alphabetically)\b/i,
    advice: 'Formatting rules belong in a formatter or linter config, not skill prose.',
  },
  {
    id: 'exact-lint-flag',
    regex: /\b(never use `var`|ban console\.log|forbid any type)\b/i,
    advice: 'Static syntax bans belong in ESLint/TypeScript rules (run pstack /correct).',
  },
];

function extractYamlField(lines, fieldName) {
  const rx = new RegExp(`^${fieldName}:[ \\t]*(.*)$`);
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(rx);
    if (!match) continue;
    const inline = match[1].trim();
    if (/^[>|][+-]?$/.test(inline)) {
      const bodyLines = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^[ \t]+\S/.test(lines[j])) {
          bodyLines.push(lines[j].trim());
        } else if (/^\s*$/.test(lines[j])) {
          continue;
        } else {
          break;
        }
      }
      return bodyLines.join(' ').trim();
    }
    return inline.replace(/^["']|["']$/g, '').trim();
  }
  return '';
}

function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return null;
  const lines = match[1].split(/\r?\n/);
  return {
    name: extractYamlField(lines, 'name'),
    description: extractYamlField(lines, 'description'),
  };
}

export function lintSkillEdit({ baselineText, candidateText }) {
  const errors = [];
  const warnings = [];
  const byteSize = Buffer.byteLength(candidateText, 'utf8');

  const fm = parseFrontmatter(candidateText);
  if (!fm || !fm.name || !fm.description) {
    errors.push('Candidate SKILL.md must include YAML frontmatter with both "name" and "description".');
  }
  if (byteSize > MAX_SKILL_BYTES) {
    errors.push(
      `Candidate SKILL.md is ${byteSize} bytes, exceeding Antigravity progressive disclosure limit (${MAX_SKILL_BYTES} bytes).`
    );
  }
  if (baselineText === candidateText) {
    errors.push('Candidate SKILL.md is identical to baseline; no edit to A/B test.');
  }

  for (const smell of MECHANICAL_SMELL_PATTERNS) {
    if (smell.regex.test(candidateText)) {
      warnings.push(`[${smell.id}] ${smell.advice}`);
    }
  }

  return {
    ok: errors.length === 0,
    byteSize,
    errors,
    warnings,
  };
}

export function scanForBlindingLeaks(text, contextLabel = 'input') {
  const leaks = [];
  for (const { word, regex } of FORBIDDEN_BLINDING_PATTERNS) {
    if (regex.test(text)) {
      leaks.push({ word, context: contextLabel });
    }
  }
  return leaks;
}

function readSealedKey(absWorkDir) {
  const privatePath = path.join(absWorkDir, 'private', 'sealed-key.json');
  if (fs.existsSync(privatePath)) return readJson(privatePath);
  const legacyPath = path.join(absWorkDir, 'sealed-key.json');
  if (fs.existsSync(legacyPath)) return readJson(legacyPath);
  throw new Error(`Missing sealed-key.json under ${absWorkDir}.`);
}

export function prepareAbSuite({
  workDir,
  skillName,
  baselinePath,
  candidatePath,
  tasks,
  deterministicFlip = null,
}) {
  const safeSkillName = validateSlug(skillName, 'skill-name');
  const baselineText = fs.readFileSync(path.resolve(expandTilde(baselinePath)), 'utf8');
  const candidateText = fs.readFileSync(path.resolve(expandTilde(candidatePath)), 'utf8');

  const lint = lintSkillEdit({ baselineText, candidateText });
  if (!lint.ok) {
    throw new Error(`Skill edit failed lint: ${lint.errors.join(' | ')}`);
  }

  if (!Array.isArray(tasks) || tasks.length < 3) {
    throw new Error('Blind A/B suite requires at least 3 realistic tasks.');
  }

  const seenTaskIds = new Set();
  const allLeaks = [];
  for (const task of tasks) {
    if (!task.id || !task.prompt) {
      throw new Error('Every task must have "id" and "prompt".');
    }
    const safeTaskId = validateSlug(task.id, 'task.id');
    if (seenTaskIds.has(safeTaskId)) {
      throw new Error(`Duplicate task id "${safeTaskId}" in A/B suite.`);
    }
    seenTaskIds.add(safeTaskId);
    allLeaks.push(...scanForBlindingLeaks(safeTaskId, `taskId:${safeTaskId}`));
    allLeaks.push(...scanForBlindingLeaks(task.prompt, `prompt:${safeTaskId}`));
    if (Array.isArray(task.fixtureNames)) {
      for (const name of task.fixtureNames) {
        allLeaks.push(...scanForBlindingLeaks(name, `fixture:${safeTaskId}/${name}`));
      }
    }
  }

  if (allLeaks.length > 0) {
    const summary = allLeaks.map((l) => `${l.context} leaked "${l.word}"`).join('; ');
    throw new Error(`Blinding violation detected: ${summary}`);
  }

  const absWorkDir = path.resolve(expandTilde(workDir));
  const privateDir = path.join(absWorkDir, 'private');
  const judgeDir = path.join(absWorkDir, 'judge');
  fs.mkdirSync(privateDir, { recursive: true });
  fs.mkdirSync(path.join(judgeDir, 'outputs'), { recursive: true });

  const sealedKey = {
    version: 2,
    skillName: safeSkillName,
    baselinePath: path.resolve(expandTilde(baselinePath)),
    candidatePath: path.resolve(expandTilde(candidatePath)),
    tasks: {},
    createdAt: new Date().toISOString(),
  };

  const executionPlan = {
    version: 2,
    skillName: safeSkillName,
    tasks: [],
  };

  const judgePacket = {
    version: 2,
    instructions:
      'Compare Output X and Output Y for each task on one scale using the rubric. Never assume which slot holds the edit.',
    tasks: [],
  };

  tasks.forEach((task, idx) => {
    const safeTaskId = validateSlug(task.id, 'task.id');
    const flip =
      typeof deterministicFlip === 'function'
        ? Boolean(deterministicFlip(idx, task))
        : crypto.randomBytes(1)[0] % 2 === 1;

    const slotXArm = flip ? 'candidate' : 'baseline';
    const slotYArm = flip ? 'baseline' : 'candidate';

    const dirX = path.join(absWorkDir, 'runs', `ws-${crypto.randomBytes(4).toString('hex')}`);
    const dirY = path.join(absWorkDir, 'runs', `ws-${crypto.randomBytes(4).toString('hex')}`);

    for (const [dir, arm] of [
      [dirX, slotXArm],
      [dirY, slotYArm],
    ]) {
      const skillDir = assertWithinDir(
        dir,
        path.join(dir, '.agents', 'skills', safeSkillName),
        'skillDir'
      );
      fs.mkdirSync(skillDir, { recursive: true });
      fs.mkdirSync(path.join(dir, 'output'), { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        arm === 'candidate' ? candidateText : baselineText,
        'utf8'
      );
      fs.writeFileSync(path.join(dir, 'request.md'), `${task.prompt.trim()}\n`, 'utf8');
    }

    const judgeOutX = path.join(judgeDir, 'outputs', safeTaskId, 'X');
    const judgeOutY = path.join(judgeDir, 'outputs', safeTaskId, 'Y');
    fs.mkdirSync(judgeOutX, { recursive: true });
    fs.mkdirSync(judgeOutY, { recursive: true });

    sealedKey.tasks[safeTaskId] = {
      X: slotXArm,
      Y: slotYArm,
      workspaceX: dirX,
      workspaceY: dirY,
      judgeOutputX: judgeOutX,
      judgeOutputY: judgeOutY,
    };

    executionPlan.tasks.push({
      taskId: safeTaskId,
      prompt: task.prompt,
      workspaces: [
        { slot: 'X', dir: dirX },
        { slot: 'Y', dir: dirY },
      ],
    });

    judgePacket.tasks.push({
      taskId: safeTaskId,
      prompt: task.prompt,
      outputX: judgeOutX,
      outputY: judgeOutY,
    });
  });

  const sealedKeyPath = path.join(privateDir, 'sealed-key.json');
  const executionPlanPath = path.join(absWorkDir, 'execution-plan.json');
  const judgePacketPath = path.join(judgeDir, 'judge-packet.json');

  writeJsonAtomic(sealedKeyPath, sealedKey);
  writeJsonAtomic(executionPlanPath, executionPlan);
  writeJsonAtomic(judgePacketPath, judgePacket);

  return {
    lint,
    sealedKeyPath,
    executionPlanPath,
    judgePacketPath,
    sealedKey,
    executionPlan,
    judgePacket,
  };
}

export function collectJudgeOutputs({ workDir }) {
  const absWorkDir = path.resolve(expandTilde(workDir));
  const sealedKey = readSealedKey(absWorkDir);
  const copied = [];

  for (const [taskId, entry] of Object.entries(sealedKey.tasks)) {
    for (const [slot, wsDir, destDir] of [
      ['X', entry.workspaceX, entry.judgeOutputX],
      ['Y', entry.workspaceY, entry.judgeOutputY],
    ]) {
      const srcOutput = path.join(wsDir, 'output');
      fs.rmSync(destDir, { recursive: true, force: true });
      fs.mkdirSync(destDir, { recursive: true });
      if (fs.existsSync(srcOutput)) {
        fs.cpSync(srcOutput, destDir, { recursive: true });
      }
      copied.push({ taskId, slot, destDir });
    }
  }
  return { workDir: absWorkDir, copied };
}

const VALID_GUARDRAIL_STATES = new Set(['PASS', 'REGRESSED']);

export function adjudicateAb({ workDir, verdicts, decisionLogPath = null }) {
  const absWorkDir = path.resolve(expandTilde(workDir));
  const sealedKey = readSealedKey(absWorkDir);
  const expectedTaskIds = Object.keys(sealedKey.tasks);
  const expectedSet = new Set(expectedTaskIds);

  if (!verdicts || !Array.isArray(verdicts.verdicts)) {
    throw new Error('Verdicts JSON must contain a "verdicts" array.');
  }

  const judgeModel = typeof verdicts.judgeModel === 'string' ? verdicts.judgeModel.trim() : '';
  if (!judgeModel) {
    throw new Error('Verdicts JSON must include a non-empty "judgeModel".');
  }

  const byTask = new Map();
  for (const row of verdicts.verdicts) {
    if (!row || !row.taskId || !['X', 'Y', 'TIE'].includes(row.winner)) {
      throw new Error(`Invalid verdict row for task "${row?.taskId}": winner must be X, Y, or TIE.`);
    }
    if (!expectedSet.has(row.taskId)) {
      throw new Error(`Unknown taskId "${row.taskId}" in A/B verdicts.`);
    }
    if (byTask.has(row.taskId)) {
      throw new Error(`Duplicate verdict row for task "${row.taskId}".`);
    }
    const gX = row.guardrails?.X;
    const gY = row.guardrails?.Y;
    if (!VALID_GUARDRAIL_STATES.has(gX) || !VALID_GUARDRAIL_STATES.has(gY)) {
      throw new Error(
        `Missing or invalid guardrails for task "${row.taskId}": both guardrails.X and guardrails.Y must be PASS or REGRESSED.`
      );
    }
    byTask.set(row.taskId, row);
  }

  const missingTasks = expectedTaskIds.filter((id) => !byTask.has(id));
  if (missingTasks.length > 0) {
    throw new Error(`Incomplete A/B verdicts: missing tasks ${missingTasks.join(', ')}.`);
  }

  let candidateWins = 0;
  let baselineWins = 0;
  let ties = 0;
  const candidateGuardrailRegressions = [];
  const breakdown = [];

  for (const taskId of expectedTaskIds) {
    const mapping = sealedKey.tasks[taskId];
    const row = byTask.get(taskId);
    const winnerArm = row.winner === 'TIE' ? 'tie' : mapping[row.winner];

    if (winnerArm === 'candidate') candidateWins += 1;
    else if (winnerArm === 'baseline') baselineWins += 1;
    else ties += 1;

    const candidateSlot = mapping.X === 'candidate' ? 'X' : 'Y';
    const candidateGuardrail = row.guardrails[candidateSlot];
    if (candidateGuardrail !== 'PASS') {
      candidateGuardrailRegressions.push({ taskId, status: candidateGuardrail });
    }

    breakdown.push({
      taskId,
      judgeWinnerSlot: row.winner,
      unblindedWinner: winnerArm,
      candidateGuardrail,
      rationale: row.rationale || '',
    });
  }

  const strictWin = candidateWins > baselineWins && candidateGuardrailRegressions.length === 0;
  const decision = strictWin ? 'SHIP' : 'DROP';
  const reason =
    candidateGuardrailRegressions.length > 0
      ? `Candidate regressed guardrails on ${candidateGuardrailRegressions.map((r) => r.taskId).join(', ')}.`
      : candidateWins > baselineWins
        ? `Candidate strictly beat baseline (${candidateWins} wins vs ${baselineWins} losses, ${ties} ties) with zero guardrail regressions.`
        : `Candidate did not beat baseline (${candidateWins} wins vs ${baselineWins} losses, ${ties} ties).`;

  const report = {
    version: 2,
    skillName: sealedKey.skillName,
    judgeModel,
    decision,
    reason,
    tally: {
      totalTasks: expectedTaskIds.length,
      candidateWins,
      baselineWins,
      ties,
      candidateGuardrailRegressions: candidateGuardrailRegressions.length,
    },
    breakdown,
    decidedAt: new Date().toISOString(),
  };

  writeJsonAtomic(path.join(absWorkDir, 'ab-report.json'), report);

  if (decisionLogPath) {
    appendDecisionRow(decisionLogPath, {
      phase: 'skill-ab',
      decision: `${decision} edit to skill ${sealedKey.skillName}`,
      why: reason,
      evidence: `wins=${candidateWins} losses=${baselineWins} ties=${ties}`,
      result: decision,
    });
  }

  return report;
}

function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  if (!command || command === '--help' || flags.help) {
    console.log('Usage: skill-ab.mjs <lint-edit|prepare|collect-outputs|adjudicate> [options]');
    process.exit(0);
  }

  if (command === 'lint-edit') {
    const baselineText = fs.readFileSync(requireFlag(flags, 'baseline'), 'utf8');
    const candidateText = fs.readFileSync(requireFlag(flags, 'candidate'), 'utf8');
    const result = lintSkillEdit({ baselineText, candidateText });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exit(1);
    return;
  }

  if (command === 'prepare') {
    const workDir = requireFlag(flags, 'work-dir');
    const skillName = requireFlag(flags, 'skill-name');
    const baselinePath = requireFlag(flags, 'baseline');
    const candidatePath = requireFlag(flags, 'candidate');
    const tasks = readJson(requireFlag(flags, 'tasks-file'));
    const prepared = prepareAbSuite({
      workDir,
      skillName,
      baselinePath,
      candidatePath,
      tasks,
    });
    console.log(
      JSON.stringify(
        {
          lint: prepared.lint,
          executionPlanPath: prepared.executionPlanPath,
          judgePacketPath: prepared.judgePacketPath,
          sealedKeyPath: prepared.sealedKeyPath,
        },
        null,
        2
      )
    );
    return;
  }

  if (command === 'collect-outputs') {
    const workDir = requireFlag(flags, 'work-dir');
    const collected = collectJudgeOutputs({ workDir });
    console.log(JSON.stringify(collected, null, 2));
    return;
  }

  if (command === 'adjudicate') {
    const workDir = requireFlag(flags, 'work-dir');
    const verdicts = readJson(requireFlag(flags, 'verdicts'));
    const decisionLogPath = flags['decision-log'] ? String(flags['decision-log']) : null;
    const report = adjudicateAb({ workDir, verdicts, decisionLogPath });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

if (isCliEntry(import.meta.url, 'skill-ab.mjs')) {
  try {
    main();
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}
