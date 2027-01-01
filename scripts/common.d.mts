export function isCliEntry(metaUrl: string, expectedBasename: string): boolean;
export function validateSlug(value: unknown, label?: string): string;
export function assertWithinDir(parentDir: string, candidatePath: string, label?: string): string;
export function expandTilde(inputPath: string): string;
export function detectDefaultBranch(repoDir: string): string;
export function computeRepoId(repoDir: string): string;
export function resolveSigningKeyPath(): string;
export function getOrCreateSigningKey(): string;
export function hmacSha256Hex(value: unknown, keyHex?: string): string;
export function listCommitsInRange(repoDir: string, baseSha: string, headSha: string): string[];
export function computeRangePatchId(repoDir: string, baseSha: string, headSha: string): string;
export function withFileLockSync<T>(lockPath: string, fn: () => T, opts?: { timeoutMs?: number; staleMs?: number }): T;
export function withFileLock<T>(lockPath: string, fn: () => Promise<T> | T, opts?: { timeoutMs?: number; staleMs?: number }): Promise<T>;
export interface FactoryRepoConfig {
  workspaceLinks: string[];
  postCherryPickCmd: string[] | null;
  requiredPlatforms: Array<"linux" | "macos" | "windows">;
  allowWeakReviewer: boolean;
}
export function runGit(repoDir: string, args: string[], options?: Record<string, unknown>): string;
export function resolveGitHookPath(repoDir: string, hookName?: string): string;
export function writeGitDiffToFile(repoDir: string, range: string, destFile: string): string;
export function loadFactoryConfig(repoDir: string): FactoryRepoConfig;
export function writeJsonAtomic(filePath: string, data: unknown): void;
export function readJson<T = unknown>(filePath: string): T;
export function ensureFactoryDir(repoDir: string): string;
export function appendDecisionRow(
  logFile: string,
  row: { phase: string; decision: string; why: string; evidence: string; result: string },
): void;
