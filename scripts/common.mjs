import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function isCliEntry(metaUrl, expectedBasename) {
  if (!process.argv[1]) return false;
  if (path.basename(process.argv[1]) !== expectedBasename) return false;
  try {
    const a = fs.realpathSync(path.resolve(process.argv[1]));
    const b = fs.realpathSync(fileURLToPath(metaUrl));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    const a = path.resolve(process.argv[1]);
    const b = path.resolve(fileURLToPath(metaUrl));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  }
}

export function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0] || null, positionals: positionals.slice(1), flags };
}

export function requireFlag(flags, name) {
  const val = flags[name];
  if (val === undefined || val === true || String(val).trim() === '') {
    throw new Error(`Missing required flag: --${name}`);
  }
  return String(val);
}

export function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function sha256Hex(value) {
  const text = typeof value === 'string' ? value : canonicalJson(value);
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function runGit(repoDir, args, options = {}) {
  const out = execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    ...options,
  });
  return out.trim();
}

export function computePatchId(repoDir, commitSha) {
  const patchText = execFileSync('git', ['show', '--format=email', '--binary', commitSha], {
    cwd: repoDir,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const out = execFileSync('git', ['patch-id', '--stable'], {
    cwd: repoDir,
    input: patchText,
    encoding: 'utf8',
  }).trim();
  const [patchId] = out.split(/\s+/);
  return patchId || sha256Hex(patchText);
}

function sanitizeTsvCell(raw) {
  const cleaned = String(raw ?? '')
    .replace(/[\t\r\n]+/g, ' ')
    .trim();
  if (/^[=+\-@"]/.test(cleaned)) {
    return `'${cleaned}`;
  }
  return cleaned;
}

export function ensureFactoryDir(repoDir) {
  const dir = path.join(path.resolve(repoDir), '.pstack-factory');
  fs.mkdirSync(dir, { recursive: true });
  const ignorePath = path.join(dir, '.gitignore');
  if (!fs.existsSync(ignorePath)) {
    fs.writeFileSync(ignorePath, '*\n', 'utf8');
  }
  return dir;
}

export function appendDecisionRow(logFile, { phase, decision, why, evidence, result }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  if (!fs.existsSync(logFile)) {
    fs.writeFileSync(logFile, 'ts\tphase\tdecision\twhy\tevidence\tresult\n', 'utf8');
  }
  const row = [
    new Date().toISOString(),
    sanitizeTsvCell(phase),
    sanitizeTsvCell(decision),
    sanitizeTsvCell(why),
    sanitizeTsvCell(evidence),
    sanitizeTsvCell(result),
  ].join('\t');
  fs.appendFileSync(logFile, `${row}\n`, 'utf8');
}
