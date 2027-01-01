import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

export function sleepSync(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, Math.max(1, ms));
}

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

export function validateSlug(value, label = 'id') {
  const s = String(value ?? '').trim();
  if (!s || s === '.' || s === '..' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(s)) {
    throw new Error(
      `Invalid ${label} "${value}". Use 1-64 letters, numbers, dots, underscores, or hyphens.`
    );
  }
  return s;
}

export function assertWithinDir(parentDir, candidatePath, label = 'path') {
  const absParent = path.resolve(parentDir);
  const absCandidate = path.resolve(candidatePath);
  const rel = path.relative(absParent, absCandidate);
  if (
    !rel ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    throw new Error(`Path traversal blocked for ${label}: "${candidatePath}" escapes "${absParent}".`);
  }
  return absCandidate;
}

export function expandTilde(inputPath) {
  const raw = String(inputPath ?? '').trim();
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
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
        if (key === 'runner-arg') {
          if (!Array.isArray(flags[key])) flags[key] = [];
          flags[key].push(next);
        } else {
          flags[key] = next;
        }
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
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
        break;
      }
      sleepSync(25 * (attempt + 1));
    }
  }
  try {
    fs.unlinkSync(tmpPath);
  } catch {
    // Ignore cleanup error.
  }
  throw lastErr;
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

export function resolveSigningKeyPath() {
  const envPath = process.env.PSTACK_FACTORY_SIGNING_KEY_FILE?.trim();
  if (envPath) return path.resolve(expandTilde(envPath));
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'pstack-factory', 'signing.key');
}

export function getOrCreateSigningKey() {
  const keyPath = resolveSigningKeyPath();
  if (fs.existsSync(keyPath)) {
    const key = fs.readFileSync(keyPath, 'utf8').trim();
    if (/^[0-9a-f]{32,}$/i.test(key)) return key;
    throw new Error(`Invalid signing key format at ${keyPath}.`);
  }
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    const fd = fs.openSync(keyPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${generated}\n`, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(keyPath, 0o600);
      } catch {
        // Ignore on filesystems that disallow chmod.
      }
    }
    return generated;
  } catch (err) {
    if (err.code === 'EEXIST') {
      return fs.readFileSync(keyPath, 'utf8').trim();
    }
    throw err;
  }
}

export function hmacSha256Hex(value, keyHex = getOrCreateSigningKey()) {
  const text = typeof value === 'string' ? value : canonicalJson(value);
  return crypto.createHmac('sha256', Buffer.from(keyHex, 'hex')).update(text).digest('hex');
}

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const VALID_PLATFORMS = new Set(['linux', 'macos', 'windows']);

export function runGit(repoDir, args, options = {}) {
  const out = execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...options,
  });
  return out.trim();
}

export function resolveGitHookPath(repoDir, hookName = 'pre-push') {
  const absRepo = path.resolve(expandTilde(repoDir));
  const safeHook = validateSlug(hookName, 'hook-name');
  try {
    const raw = runGit(absRepo, ['rev-parse', '--git-path', `hooks/${safeHook}`]);
    if (raw) {
      return path.isAbsolute(raw) ? raw : path.resolve(absRepo, raw);
    }
  } catch {
    // Fallback for non-git or mock paths.
  }
  return path.join(absRepo, '.git', 'hooks', safeHook);
}

export function writeGitDiffToFile(repoDir, range, destFile) {
  const absRepo = path.resolve(expandTilde(repoDir));
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  execFileSync('git', ['diff', `--output=${destFile}`, range], {
    cwd: absRepo,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return destFile;
}

export function loadFactoryConfig(repoDir) {
  const absRepo = path.resolve(expandTilde(repoDir));
  const cfgPath = path.join(absRepo, '.pstack-factory', 'config.json');
  const defaults = {
    workspaceLinks: [],
    postCherryPickCmd: null,
    requiredPlatforms: ['linux', 'macos', 'windows'],
    allowWeakReviewer: false,
  };
  if (!fs.existsSync(cfgPath)) return defaults;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid JSON in ${cfgPath}: ${err.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid ${cfgPath}: expected JSON object.`);
  }
  const workspaceLinks = Array.isArray(raw.workspaceLinks)
    ? raw.workspaceLinks.map((x) => String(x).trim()).filter(Boolean)
    : [];
  let postCherryPickCmd = null;
  if (raw.postCherryPickCmd !== undefined && raw.postCherryPickCmd !== null) {
    if (
      !Array.isArray(raw.postCherryPickCmd) ||
      raw.postCherryPickCmd.length === 0 ||
      !raw.postCherryPickCmd.every((x) => typeof x === 'string' && x.trim().length > 0)
    ) {
      throw new Error(`Invalid postCherryPickCmd in ${cfgPath}: expected non-empty argv string array.`);
    }
    postCherryPickCmd = raw.postCherryPickCmd.map((x) => x.trim());
  }
  let requiredPlatforms = ['linux', 'macos', 'windows'];
  if (raw.requiredPlatforms !== undefined && raw.requiredPlatforms !== null) {
    if (!Array.isArray(raw.requiredPlatforms) || raw.requiredPlatforms.length === 0) {
      throw new Error(`Invalid requiredPlatforms in ${cfgPath}: expected non-empty array.`);
    }
    const dedup = Array.from(new Set(raw.requiredPlatforms.map((p) => String(p).trim().toLowerCase())));
    for (const p of dedup) {
      if (!VALID_PLATFORMS.has(p)) {
        throw new Error(`Invalid platform "${p}" in ${cfgPath}. Expected linux, macos, or windows.`);
      }
    }
    requiredPlatforms = dedup;
  }
  return {
    workspaceLinks,
    postCherryPickCmd,
    requiredPlatforms,
    allowWeakReviewer: Boolean(raw.allowWeakReviewer),
  };
}

export function detectDefaultBranch(repoDir) {
  const absRepo = path.resolve(expandTilde(repoDir));
  const refExists = (branch) => {
    try {
      runGit(absRepo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
      return true;
    } catch {
      return false;
    }
  };

  try {
    const originHead = runGit(absRepo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    const branch = originHead.replace(/^origin\//, '');
    if (branch && refExists(branch)) return branch;
  } catch {
    // No origin/HEAD configured.
  }
  if (refExists('main')) return 'main';
  if (refExists('master')) return 'master';
  try {
    const current = runGit(absRepo, ['symbolic-ref', '--short', 'HEAD']);
    if (current) return current;
  } catch {
    // Detached HEAD.
  }
  return 'main';
}

export function computeRepoId(repoDir) {
  const absRepo = path.resolve(expandTilde(repoDir));
  let realRepo = absRepo;
  try {
    realRepo = fs.realpathSync(absRepo);
  } catch {
    realRepo = absRepo;
  }
  const normalizedPath = process.platform === 'win32' ? realRepo.toLowerCase() : realRepo;
  let roots = [];
  try {
    const defaultBranch = detectDefaultBranch(realRepo);
    const ref = (() => {
      try {
        runGit(realRepo, ['rev-parse', '--verify', '--quiet', defaultBranch]);
        return defaultBranch;
      } catch {
        return 'HEAD';
      }
    })();
    roots = runGit(realRepo, ['rev-list', '--max-parents=0', ref])
      .split(/\r?\n/)
      .filter(Boolean)
      .sort();
  } catch {
    roots = [];
  }
  return sha256Hex({ realRepo: normalizedPath, roots });
}

export function listCommitsInRange(repoDir, baseSha, headSha) {
  const raw = runGit(repoDir, ['rev-list', '--reverse', `${baseSha}..${headSha}`]);
  return raw ? raw.split(/\r?\n/).filter(Boolean) : [];
}

export function computePatchId(repoDir, commitSha) {
  const patchText = execFileSync('git', ['show', '--format=email', '--binary', commitSha], {
    cwd: repoDir,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
  });
  const out = execFileSync('git', ['patch-id', '--stable'], {
    cwd: repoDir,
    input: patchText,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
  }).trim();
  const [patchId] = out.split(/\s+/);
  return patchId || sha256Hex(patchText);
}

export function computeRangePatchId(repoDir, baseSha, headSha) {
  const diffText = execFileSync('git', ['diff', '--binary', `${baseSha}..${headSha}`], {
    cwd: repoDir,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
  });
  const out = execFileSync('git', ['patch-id', '--stable'], {
    cwd: repoDir,
    input: diffText,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
  }).trim();
  const [patchId] = out.split(/\s+/);
  return patchId || sha256Hex(diffText);
}

function isPidDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err.code === 'ESRCH';
  }
}

function tryBreakStaleLock(lockPath, staleMs) {
  try {
    const stat = fs.statSync(lockPath);
    const raw = fs.readFileSync(lockPath, 'utf8');
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const ageMs = Date.now() - (parsed?.createdAt || stat.mtimeMs);
    const ownerDead = parsed?.pid && parsed.pid !== process.pid && isPidDead(parsed.pid);
    if (ownerDead || ageMs > staleMs) {
      fs.unlinkSync(lockPath);
      return true;
    }
  } catch {
    // Lock already vanished or cannot be inspected.
  }
  return false;
}

function acquireLockSync(lockPath, { timeoutMs = 15000, staleMs = 60000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const payload = JSON.stringify({ pid: process.pid, createdAt: Date.now() });
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (tryBreakStaleLock(lockPath, staleMs)) continue;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock ${lockPath} after ${timeoutMs}ms.`);
      }
      sleepSync(20 + Math.floor(Math.random() * 25));
    }
  }
}

async function acquireLockAsync(lockPath, { timeoutMs = 15000, staleMs = 60000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const payload = JSON.stringify({ pid: process.pid, createdAt: Date.now() });
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (tryBreakStaleLock(lockPath, staleMs)) continue;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock ${lockPath} after ${timeoutMs}ms.`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25 + Math.floor(Math.random() * 25)));
    }
  }
}

function releaseLock(lockPath) {
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Ignore if already removed.
  }
}

export function withFileLockSync(lockPath, fn, opts = {}) {
  acquireLockSync(lockPath, opts);
  try {
    return fn();
  } finally {
    releaseLock(lockPath);
  }
}

export async function withFileLock(lockPath, fn, opts = {}) {
  await acquireLockAsync(lockPath, opts);
  try {
    return await fn();
  } finally {
    releaseLock(lockPath);
  }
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
  const dir = path.join(path.resolve(expandTilde(repoDir)), '.pstack-factory');
  fs.mkdirSync(dir, { recursive: true });
  const ignorePath = path.join(dir, '.gitignore');
  if (!fs.existsSync(ignorePath)) {
    fs.writeFileSync(ignorePath, '*\n', 'utf8');
  }
  return dir;
}

export function appendDecisionRow(logFile, { phase, decision, why, evidence, result }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const lockPath = `${logFile}.lock`;
  withFileLockSync(lockPath, () => {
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
  });
}
