export const MAX_BATCH_SIZE: number;
export function initQueue(opts: { repoDir: string; mainBranch?: string }): unknown;
export function enqueueCommit(opts: { repoDir: string; admissionPath: string }): unknown;
export function processNextBatch(opts: {
  repoDir: string;
  maxBatch?: number;
  runner: (ctx: {
    batchId: string;
    sha: string;
    worktree: string;
    items: Array<{ taskId: string; engine: string; commitSha: string }>;
  }) => Promise<Record<string, { status: string; sha: string; exitCode?: number; log?: string }>>;
}): Promise<{
  processed: number;
  landed: unknown[];
  rejected: unknown[];
  batches: unknown[];
}>;
