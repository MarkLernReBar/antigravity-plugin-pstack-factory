#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCliEntry } from './common.mjs';

const ALLOWED_MANIFEST_KEYS = new Set([
  'name',
  'displayName',
  'version',
  'description',
  'logo',
  'suggestedPrompts',
  'author',
  'homepage',
  'repository',
  'disabled',
]);

const REQUIRED_PSTACK_SKILLS = [
  'design-principles',
  'project-goals',
  'empirical-research',
  'poteto-mode',
  'arena',
  'interrogate',
  'thermos',
  'swarm',
  'architect',
  'tdd',
  'benchmark-checklist',
  'blast-radius',
  'deslop',
  'no-comments',
  'fix-merge-conflicts',
  'correct',
  'reflect',
  'show-me-your-work',
  'ketchup',
  'setup-pstack',
  'unslop',
  'technical-writing',
];

const REQUIRED_FACTORY_SKILLS = [
  'factory',
  'factory-task',
  'factory-merge-queue',
  'factory-skill-ab',
];

export function runFactorySelfCheck({
  factoryPluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  pstackPluginDir = process.env.PSTACK_PLUGIN_DIR || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'pstack'),
  requirePstack = process.env.PSTACK_FACTORY_SKIP_PSTACK_CHECK !== '1',
} = {}) {
  const errors = [];

  const manifestPath = path.join(factoryPluginDir, 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    errors.push(`Missing plugin.json at ${manifestPath}`);
  } else {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    for (const key of Object.keys(manifest)) {
      if (!ALLOWED_MANIFEST_KEYS.has(key)) {
        errors.push(`Unknown top-level field in plugin.json: "${key}"`);
      }
    }
    if (!manifest.name || !manifest.description) {
      errors.push('plugin.json must define "name" and "description".');
    }
    if (manifest.logo) {
      const logoPath = path.join(factoryPluginDir, manifest.logo);
      if (!fs.existsSync(logoPath)) {
        errors.push(`Declared logo does not exist: ${logoPath}`);
      }
    }
  }

  for (const skill of REQUIRED_FACTORY_SKILLS) {
    const skillPath = path.join(factoryPluginDir, 'skills', skill, 'SKILL.md');
    if (!fs.existsSync(skillPath)) {
      errors.push(`Missing factory skill: ${skillPath}`);
      continue;
    }
    const text = fs.readFileSync(skillPath, 'utf8');
    if (Buffer.byteLength(text, 'utf8') > 24000) {
      errors.push(`Factory skill exceeds 24 KB progressive disclosure limit: ${skillPath}`);
    }
    if (!/^---\r?\n[\s\S]*?\bname:\s*\S+[\s\S]*?\bdescription:\s*\S+[\s\S]*?\r?\n---/.test(text)) {
      errors.push(`Factory skill missing valid frontmatter: ${skillPath}`);
    }
    const linkMatches = text.matchAll(/\]\(([^)]+)\)/g);
    for (const match of linkMatches) {
      const target = match[1];
      if (/^https?:\/\//.test(target) || target.startsWith('#')) continue;
      const cleanTarget = target.split('#')[0];
      const resolved = path.resolve(path.dirname(skillPath), cleanTarget);
      if (!fs.existsSync(resolved)) {
        errors.push(`Broken relative link in ${skill}/SKILL.md: ${target} -> ${resolved}`);
      }
    }
  }

  const pstackErrors = [];
  for (const skill of REQUIRED_PSTACK_SKILLS) {
    const skillPath = path.join(pstackPluginDir, 'skills', skill, 'SKILL.md');
    if (!fs.existsSync(skillPath)) {
      pstackErrors.push(`Missing required pstack dependency skill: ${skillPath}`);
    }
  }
  if (requirePstack) {
    errors.push(...pstackErrors);
  }

  const requiredFiles = [
    'rules/AGENTS.md',
    'scripts/common.mjs',
    'scripts/task-pipeline.mjs',
    'scripts/merge-queue.mjs',
    'scripts/gh-matrix-runner.mjs',
    'scripts/skill-ab.mjs',
    'templates/merge-queue-matrix.yml',
    'templates/pre-push-no-direct-main.sh',
  ];
  for (const rel of requiredFiles) {
    const full = path.join(factoryPluginDir, rel);
    if (!fs.existsSync(full)) {
      errors.push(`Missing required plugin asset: ${full}`);
    }
  }

  return {
    ok: errors.length === 0,
    pluginOk: errors.length === (requirePstack ? pstackErrors.length : 0),
    pstackOk: pstackErrors.length === 0,
    factoryPluginDir,
    pstackPluginDir,
    checkedFactorySkills: REQUIRED_FACTORY_SKILLS.length,
    checkedPstackSkills: REQUIRED_PSTACK_SKILLS.length,
    errors,
    pstackErrors,
  };
}

if (isCliEntry(import.meta.url, 'factory-check.mjs')) {
  const skipPstack = process.argv.includes('--plugin-only');
  const result = runFactorySelfCheck({ requirePstack: !skipPstack && process.env.PSTACK_FACTORY_SKIP_PSTACK_CHECK !== '1' });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    process.exit(1);
  }
}
