export function lintSkillEdit(opts: { baselineText: string; candidateText: string }): {
  ok: boolean;
  byteSize: number;
  errors: string[];
  warnings: string[];
};
export function scanForBlindingLeaks(
  text: string,
  contextLabel?: string,
): Array<{ word: string; context: string }>;
export function prepareAbSuite(opts: {
  workDir: string;
  skillName: string;
  baselinePath: string;
  candidatePath: string;
  tasks: Array<{ id: string; prompt: string; fixtureNames?: string[] }>;
  deterministicFlip?: ((idx: number, task: unknown) => boolean) | null;
}): {
  sealedKeyPath: string;
  executionPlanPath: string;
  judgePacketPath: string;
};
export function adjudicateAb(opts: {
  workDir: string;
  verdicts: {
    judgeModel: string;
    verdicts: Array<{
      taskId: string;
      winner: "X" | "Y" | "TIE";
      guardrails?: { X?: string; Y?: string };
      rationale?: string;
    }>;
  };
  decisionLogPath?: string | null;
}): { decision: "SHIP" | "DROP"; reason: string; tally: unknown };
