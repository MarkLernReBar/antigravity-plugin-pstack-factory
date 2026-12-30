export interface SeatsInput {
  builderA: string;
  builderB: string;
  reviewer1: string;
  reviewer2: string;
}
export function validateSeatAssignment(seats: SeatsInput): SeatsInput;
export function buildAdmissionDigest(ticketBody: Record<string, unknown>): string;
export function verifyAdmissionTicket(ticket: unknown, expectedRepoDir: string): boolean;
export function initTask(opts: {
  repoDir: string;
  taskId: string;
  engine: "coordinator" | "feature" | "performance";
  baseRef?: string | null;
  seats: SeatsInput;
  briefText: string;
}): {
  taskId: string;
  engine: "coordinator" | "feature" | "performance";
  baseRef: string;
  baseSha: string;
  seats: SeatsInput;
  wall: {
    isolatedClones: boolean;
    isolatedWorktrees: boolean;
    alphaWorktree: string;
    betaWorktree: string;
    alphaBranch: string;
    betaBranch: string;
    promptAlpha: string;
    promptBeta: string;
  };
};
export function buildReviewPacket(opts: {
  repoDir: string;
  taskId: string;
  deterministicOrder?: boolean | null;
  allowSingleBuilder?: boolean;
}): {
  reviewPacket: unknown;
  blindMap: {
    submissions: Record<
      string,
      { seat: string; commitSha: string; commitShas: string[]; reviewWorktree: string }
    >;
  };
};
export function adjudicateTask(opts: {
  repoDir: string;
  taskId: string;
  verdict1Path?: string | null;
  verdict2Path?: string | null;
}): { status: string; admissionPath?: string; admission?: unknown; reason?: string };
