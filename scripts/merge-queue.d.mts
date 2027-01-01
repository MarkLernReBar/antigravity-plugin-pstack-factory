export const MAX_BATCH_SIZE: number;
export function buildReceiptDigest(receiptBody: Record<string, unknown>): string;
export function initQueue(opts: {
  repoDir: string;
  mainBranch?: string | null;
  targetBranch?: string | null;
}): unknown;
export function enqueueCommit(opts: { repoDir: string; admissionPath: string }): unknown;
export function validateOsVerdicts(
  osResults: Record<string, { status: string; sha: string; exitCode?: number; log?: string }>,
  expectedSha: string,
  requiredPlatforms?: string[],
): { passed: boolean; failedPlatforms: Array<{ platform: string; status: string; exitCode: number; log: string }> };
export function processNextBatch(opts: {
  repoDir: string;
  maxBatch?: number;
  runner: (ctx: {
    batchId: string;
    sha: string;
    worktree: string;
    items: Array<{ taskId: string; engine: string; commitSha: string; commitShas?: string[] }>;
  }) => Promise<Record<string, { status: string; sha: string; exitCode?: number; log?: string }>>;
}): Promise<{
  processed: number;
  landed: unknown[];
  rejected: unknown[];
  batches: unknown[];
}>;
