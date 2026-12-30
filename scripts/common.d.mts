export function isCliEntry(metaUrl: string, expectedBasename: string): boolean;
export function runGit(repoDir: string, args: string[], options?: Record<string, unknown>): string;
export function writeJsonAtomic(filePath: string, data: unknown): void;
export function readJson<T = unknown>(filePath: string): T;
export function ensureFactoryDir(repoDir: string): string;
export function appendDecisionRow(
  logFile: string,
  row: { phase: string; decision: string; why: string; evidence: string; result: string },
): void;
