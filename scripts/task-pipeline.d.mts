export interface SeatsInput {
  builderA: string;
  builderB: string;
  reviewer1: string;
  reviewer2: string;
}

export interface TaskManifestResult {
  taskId: string;
  engine: "coordinator" | "feature" | "performance";
  baseRef: string;
  baseSha: string;
  originBaseSha?: string;
  revisionBaseSha?: string | null;
  parentTaskId?: string | null;
  seats: SeatsInput;
  wall: {
    isolatedClones: boolean;
    isolatedWorktrees: boolean;
    alphaWorktree: string;
    betaWorktree: string | null;
    alphaBranch: string;
    betaBranch: string | null;
    promptAlpha: string;
    promptBeta: string | null;
  };
}

export function validateSeatAssignment(
  seats: SeatsInput,
  opts?: { allowWeakReviewer?: boolean },
): SeatsInput;
export function validateVerdictPayload(
  seat: string,
  verdict: unknown,
  expectedModel: string,
  requiredLabels: string[],
): boolean;
export function buildAdmissionDigest(ticketBody: Record<string, unknown>): string;
export function verifyAdmissionTicket(ticket: unknown, expectedRepoDir: string): boolean;
export function initTask(opts: {
  repoDir: string;
  taskId: string;
  engine: "coordinator" | "feature" | "performance";
  baseRef?: string | null;
  seats: SeatsInput;
  briefText: string;
  allowWeakReviewer?: boolean | null;
  envLinks?: string[];
}): TaskManifestResult & {
  wall: TaskManifestResult["wall"] & { betaWorktree: string; betaBranch: string; promptBeta: string };
};
export function reviseTask(opts: {
  repoDir: string;
  fromTaskId: string;
  submissionLabel: string;
  taskId: string;
  fixBriefText: string;
  seats: SeatsInput;
  mode?: "dual" | "single";
  allowWeakReviewer?: boolean | null;
  envLinks?: string[];
}): TaskManifestResult;
export function buildReviewPacket(opts: {
  repoDir: string;
  taskId: string;
  deterministicOrder?: boolean | null;
  allowSingleBuilder?: boolean;
}): {
  reviewPacket: {
    taskId: string;
    submissions: Array<{ label: string; commitSha: string; worktree: string; diffFile: string }>;
    warnings?: string[];
  };
  blindMap: {
    submissions: Record<
      string,
      { seat: string; commitSha: string; commitShas: string[]; reviewWorktree: string }
    >;
  };
};
export function pruneTaskWorkspaces(opts: {
  repoDir: string;
  taskId: string;
}): { taskId: string; removedCount: number; removed: string[] };
export function pruneAllSettledWorkspaces(opts: {
  repoDir: string;
}): { prunedTasks: Array<{ taskId: string; removedCount: number; removed: string[] }> };
export function adjudicateTask(opts: {
  repoDir: string;
  taskId: string;
  verdict1Path?: string | null;
  verdict2Path?: string | null;
  keepWorkspaces?: boolean;
}): {
  status: string;
  admissionPath?: string;
  durableAdmissionPath?: string;
  admission?: unknown;
  reason?: string;
  blockingFindings?: string[];
  pruned?: { taskId: string; removedCount: number; removed: string[] } | null;
};
