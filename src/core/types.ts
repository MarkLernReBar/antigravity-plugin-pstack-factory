export type FactoryTab = "pipeline" | "tasks" | "queue" | "skills" | "trail";

export type EngineKind = "coordinator" | "feature" | "performance";

export interface PstackHealth {
  ok: boolean;
  checkedFactorySkills: number;
  checkedPstackSkills: number;
  threeNewSkillsPresent: {
    designPrinciples: boolean;
    projectGoals: boolean;
    empiricalResearch: boolean;
  };
  errors: string[];
}

export interface RepoEntry {
  path: string;
  name: string;
  isDemo: boolean;
  addedAt: string;
}

export interface PrincipleCard {
  id: string;
  title: string;
  status: string;
  scope: string;
  rule: string;
  reject: string;
  enforcement: string;
}

export interface GoalRow {
  id: string;
  subsystem: string;
  type: string;
  goal: string;
  metric: string;
  baseline: string;
  target: string;
  status: string;
}

export interface SeatMap {
  builderA: string;
  builderB: string;
  reviewer1: string;
  reviewer2: string;
}

export interface ReviewerSummary {
  model: string;
  status: string;
  score: number;
  commandsCount: number;
  blockingCount: number;
}

export interface TaskSnapshot {
  taskId: string;
  title: string;
  summary: string;
  engine: EngineKind;
  baseSha: string;
  seats: SeatMap;
  seatsValid: boolean;
  createdAt: string;
  stage: "building" | "reviewing" | "admitted" | "queued" | "landed" | "evicted" | "rejected";
  hasPacket: boolean;
  hasAdmission: boolean;
  winnerSeat: string | null;
  winningSubmission: string | null;
  commitSha: string | null;
  combinedScore: number | null;
  reviewers: {
    reviewer1: ReviewerSummary | null;
    reviewer2: ReviewerSummary | null;
  };
  admissionPath: string | null;
}

export interface TaskSubmissionDetail {
  label: string;
  commitSha: string;
  commitCount: number;
  diffStat: string;
  diffPreview: string;
  diffTruncated: boolean;
}

export interface ReviewerVerdictDetail {
  seat: "reviewer1" | "reviewer2";
  model: string;
  preferred: string | null;
  submissions: Record<
    string,
    {
      status: string;
      score: number;
      commandsRun: string[];
      blockingFindings: string[];
      notes: string;
    }
  >;
}

export interface TaskDetailPayload {
  taskId: string;
  brief: string;
  submissions: TaskSubmissionDetail[];
  verdicts: {
    reviewer1: ReviewerVerdictDetail | null;
    reviewer2: ReviewerVerdictDetail | null;
  };
}

export interface OsVerdict {
  status: string;
  sha: string;
  exitCode?: number;
  log?: string;
}

export interface PendingQueueItem {
  taskId: string;
  engine: EngineKind;
  commitSha: string;
  commitShas?: string[];
  patchId: string;
  enqueuedAt: string;
}

export interface LandedBatch {
  batchId: string;
  landingSha: string;
  baseMainSha: string;
  commits: Array<{ taskId: string; engine: EngineKind; sourceSha: string; patchId: string }>;
  osResults: {
    linux: OsVerdict;
    macos: OsVerdict;
    windows: OsVerdict;
  };
  landedAt: string;
}

export interface RejectedQueueItem {
  taskId: string;
  engine: EngineKind;
  commitSha: string;
  batchId: string;
  reason: string;
  failedPlatforms: Array<{ platform: string; status: string; exitCode: number; log: string }>;
  rejectedAt: string;
}

export interface QueueSnapshot {
  initialized: boolean;
  mainBranch: string;
  maxBatchSize: number;
  batchesRun: number;
  pending: PendingQueueItem[];
  landed: LandedBatch[];
  rejected: RejectedQueueItem[];
}

export interface SkillAbTaskResult {
  taskId: string;
  judgeWinnerSlot: string;
  unblindedWinner: "candidate" | "baseline" | "tie" | string;
  candidateGuardrail: string;
  rationale: string;
}

export interface SkillAbSnapshot {
  runId: string;
  skillName: string;
  judgeModel: string;
  decision: "SHIP" | "DROP" | "PENDING";
  reason: string;
  tally: {
    totalTasks: number;
    candidateWins: number;
    baselineWins: number;
    ties: number;
    candidateGuardrailRegressions: number;
  };
  breakdown: SkillAbTaskResult[];
  decidedAt: string | null;
}

export interface DecisionRow {
  ts: string;
  phase: string;
  decision: string;
  why: string;
  evidence: string;
  result: string;
}

export interface ActiveRepoSnapshot {
  path: string;
  name: string;
  isGitRepo: boolean;
  isDemo: boolean;
  branch: string;
  mainSha: string;
  mainVerifiedByReceipt: boolean;
  hasPrePushHook: boolean;
  hasCustomPrePushHook: boolean;
  hasMatrixWorkflow: boolean;
  principlesFile: string | null;
  goalsFile: string | null;
  principles: PrincipleCard[];
  referenceCaseCount: number;
  goals: GoalRow[];
  tasks: TaskSnapshot[];
  queue: QueueSnapshot;
  skillAbRuns: SkillAbSnapshot[];
  decisions: DecisionRow[];
  counts: {
    coordinatorTasks: number;
    featureTasks: number;
    performanceTasks: number;
    pendingQueue: number;
    landedCommits: number;
    evictedCommits: number;
    shippedSkills: number;
    droppedSkills: number;
  };
}

export interface FactoryOpenPayload {
  view: "factory";
  initialTab: FactoryTab;
  pluginRoot: string;
  demoSandboxExists: boolean;
  pstackHealth: PstackHealth;
  repos: RepoEntry[];
  activeRepo: ActiveRepoSnapshot | null;
}
