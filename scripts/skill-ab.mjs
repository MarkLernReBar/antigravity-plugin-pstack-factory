#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  appendDecisionRow,
  parseCliArgs,
  readJson,
  requireFlag,
  writeJsonAtomic,
} from './common.mjs';

export const MAX_SKILL_BYTES = 24000;

export const FORBIDDEN_BLINDING_WORDS = [
  'eval',
  'test',
  'judge',
  'experiment',
  'rubric',
  'score',
  'compare',
  'benchmark',
  'candidate',
  'arena',
  'variant',
  'baseline',
  'control',
  'treatment',
];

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

function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) return null;
  const block = match[1];
  const nameMatch = block.match(/^name:\s*(.+)$/m);
  const descMatch = block.match(/^description:\s*(.+)$/m);
  return {
    name: nameMatch ? nameMatch[1].trim().replace(/^["']|["']$/g, '') : '',
    description: descMatch ? descMatch[1].trim().replace(/^["']|["']$/g, '') : '',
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
  for (const word of FORBIDDEN_BLINDING_WORDS) {
    const regex = new RegExp(`\\b${word}s?\\b`, 'i');
    if (regex.test(text)) {
      leaks.push({ word, context: contextLabel });
    }
  }
  return leaks;
}

export function prepareAbSuite({
  workDir,
  skillName,
  baselinePath,
  candidatePath,
  tasks,
  deterministicFlip = null,
}) {
  const baselineText = fs.readFileSync(baselinePath, 'utf8');
  const candidateText = fs.readFileSync(candidatePath, 'utf8');

  const lint = lintSkillEdit({ baselineText, candidateText });
  if (!lint.ok) {
    throw new Error(`Skill edit failed lint: ${lint.errors.join(' | ')}`);
  }

  if (!Array.isArray(tasks) || tasks.length < 3) {
    throw new Error('Blind A/B suite requires at least 3 realistic tasks.');
  }

  const allLeaks = [];
  for (const task of tasks) {
    if (!task.id || !task.prompt) {
      throw new Error('Every task must have "id" and "prompt".');
    }
    allLeaks.push(...scanForBlindingLeaks(task.id, `taskId:${task.id}`));
    allLeaks.push(...scanForBlindingLeaks(task.prompt, `prompt:${task.id}`));
    if (Array.isArray(task.fixtureNames)) {
      for (const name of task.fixtureNames) {
        allLeaks.push(...scanForBlindingLeaks(name, `fixture:${task.id}/${name}`));
      }
    }
  }

  if (allLeaks.length > 0) {
    const summary = allLeaks.map((l) => `${l.context} leaked "${l.word}"`).join('; ');
    throw new Error(`Blinding violation detected: ${summary}`);
  }

  const absWorkDir = path.resolve(workDir);
  fs.mkdirSync(absWorkDir, { recursive: true });

  const sealedKey = {
    version: 1,
    skillName,
    baselinePath: path.resolve(baselinePath),
    candidatePath: path.resolve(candidatePath),
    tasks: {},
    createdAt: new Date().toISOString(),
  };

  const executionPlan = {
    version: 1,
    skillName,
    tasks: [],
  };

  const judgePacket = {
    version: 1,
    instructions:
      'Compare Output X and Output Y for each task on one scale using the rubric. Never assume which slot holds the edit.',
    tasks: [],
  };

  tasks.forEach((task, idx) => {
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
      const skillDir = path.join(dir, '.agents', 'skills', skillName);
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        arm === 'candidate' ? candidateText : baselineText,
        'utf8'
      );
      fs.writeFileSync(path.join(dir, 'request.md'), `${task.prompt.trim()}\n`, 'utf8');
    }

    sealedKey.tasks[task.id] = {
      X: slotXArm,
      Y: slotYArm,
      workspaceX: dirX,
      workspaceY: dirY,
    };

    executionPlan.tasks.push({
      taskId: task.id,
      prompt: task.prompt,
      workspaces: [
        { slot: 'X', dir: dirX },
        { slot: 'Y', dir: dirY },
      ],
    });

    judgePacket.tasks.push({
      taskId: task.id,
      prompt: task.prompt,
      outputX: path.join(dirX, 'output'),
      outputY: path.join(dirY, 'output'),
    });
  });

  writeJsonAtomic(path.join(absWorkDir, 'sealed-key.json'), sealedKey);
  writeJsonAtomic(path.join(absWorkDir, 'execution-plan.json'), executionPlan);
  writeJsonAtomic(path.join(absWorkDir, 'judge-packet.json'), judgePacket);

  return {
    lint,
    sealedKeyPath: path.join(absWorkDir, 'sealed-key.json'),
    executionPlanPath: path.join(absWorkDir, 'execution-plan.json'),
    judgePacketPath: path.join(absWorkDir, 'judge-packet.json'),
    sealedKey,
    executionPlan,
    judgePacket,
  };
}

export function adjudicateAb({ workDir, verdicts, decisionLogPath = null }) {
  const absWorkDir = path.resolve(workDir);
  const sealedKey = readJson(path.join(absWorkDir, 'sealed-key.json'));
  const expectedTaskIds = Object.keys(sealedKey.tasks);

  if (!verdicts || !Array.isArray(verdicts.verdicts)) {
    throw new Error('Verdicts JSON must contain a "verdicts" array.');
  }

  const byTask = new Map();
  for (const row of verdicts.verdicts) {
    if (!row.taskId || !['X', 'Y', 'TIE'].includes(row.winner)) {
      throw new Error(`Invalid verdict row for task "${row.taskId}": winner must be X, Y, or TIE.`);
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
    const candidateGuardrail = row.guardrails?.[candidateSlot] || 'PASS';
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
    version: 1,
    skillName: sealedKey.skillName,
    judgeModel: verdicts.judgeModel || 'unspecified',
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
    console.log('Usage: skill-ab.mjs <lint-edit|prepare|adjudicate> [options]');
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

if (
  process.argv[1] &&
  path.basename(process.argv[1]) === 'skill-ab.mjs' &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    main();
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}
