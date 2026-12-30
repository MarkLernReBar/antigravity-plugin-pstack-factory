---
name: factory-skill-ab
description: Enforces judgment-only skills versus code-enforced mechanical rules, and gates every skill edit behind a blinded A/B test (ship only if strictly better, otherwise drop). Calls pstack eval playbook, authoring-a-skill, correct, reflect, design-principles, project-goals, empirical-research, unslop, and technical-writing. Use for /factory-skill-ab or before shipping any edit to a skill.
---

# Factory skill A/B (self-improving skills)

Skills hold judgment only (`design-principles`, `project-goals`, `empirical-research`, and task heuristics). Mechanical rules live in code, types, lints, hooks, and tests. Every edit to a skill must beat the current skill in a blinded A/B test. If it is strictly better with zero guardrail regressions, ship it. If it is worse, tied, or regresses a guardrail, drop it.

## Required `pstack` skills

Read these from `~/.gemini/config/plugins/pstack/skills/`:

- `correct/SKILL.md` and `principle-encode-lessons-in-structure/SKILL.md` (Gate 0: divert mechanical rules out of skills into code and tests)
- `reflect/SKILL.md` (mine real transcripts for candidate skill edits)
- `design-principles/SKILL.md`, `project-goals/SKILL.md`, `empirical-research/SKILL.md` (the three elemental judgment skills and reference-case sources)
- `poteto-mode/playbooks/authoring-a-skill.md`, `unslop/SKILL.md`, `technical-writing/SKILL.md` (clean edit authoring)
- `poteto-mode/playbooks/eval.md` (strict blinding, organic prompts, transcript verification, single-pass blinded judge)
- `show-me-your-work/SKILL.md` (append-only TSV record of shipped and dropped skill edits)

## Gate 0: Judgment versus mechanical rule check

Before editing any `SKILL.md`, ask whether code, types, a lint rule, a git hook, or a test can enforce the behavior.

- **If mechanical:** Stop. Do not edit the skill. Invoke `pstack`'s `correct` skill and encode the rule in code and tests instead, then land that code through `factory-task` and `factory-merge-queue`.
- **If judgment:** Proceed to Gate 1.

Validate the proposed skill edit with `scripts/skill-ab.mjs lint-edit`:

```bash
node ~/.gemini/config/plugins/pstack-factory/scripts/skill-ab.mjs lint-edit \
  --baseline "<path/to/current/SKILL.md>" \
  --candidate "<path/to/edited/SKILL.md>"
```

The linter checks YAML frontmatter (`name`, `description`), Antigravity's 24 KB body budget, and flags mechanical-rule smells (formatting nitpicks, hardcoded CLI flags better enforced by a linter or wrapper script).

## Step 1: Prepare a blinded A/B suite

Collect at least 3 realistic tasks (for example, reference cases from `docs/design-principles.md`, past goals from `docs/project-goals.md`, or real past issues). Write each prompt the way a human user would naturally type it.

Enforce the blinding rules from `pstack`'s `poteto-mode/playbooks/eval.md`:
- Zero leakage words in any executor-visible prompt, filename, or directory: `eval`, `test`, `judge`, `experiment`, `rubric`, `score`, `compare`, `benchmark`, `candidate`, `arena`, `variant`, `baseline`, `control`, `treatment`.
- No chain-eliciting cues ("list which skills or principles you used").
- Neither executor arm knows another arm exists.

Prepare sanitized sandboxes and randomized AB/BA orderings with `skill-ab.mjs prepare`:

```bash
node ~/.gemini/config/plugins/pstack-factory/scripts/skill-ab.mjs prepare \
  --work-dir ".pstack-factory/skill-ab/<run-id>" \
  --skill-name "<skill-name>" \
  --baseline "<path/to/current/SKILL.md>" \
  --candidate "<path/to/edited/SKILL.md>" \
  --tasks-file "<path/to/tasks.json>"
```

`prepare` fails fast if any prompt or fixture leaks a forbidden word (including inflected forms). It creates opaque arm directories (`runs/ws-<hex>`), writes `private/sealed-key.json` outside the judge directory, and writes `judge/judge-packet.json`.

## Step 2: Execute Arm A and Arm B blind

Before spawning subagents, follow the user's Subagent Runtime Policy (ask native Antigravity default vs OpenRouter unless already chosen for this session).

For each task in the prepared plan:
1. Run one fresh subagent on Arm A's sanitized workspace using the same model family and effort as Arm B.
2. Run one fresh subagent on Arm B's sanitized workspace using that exact same model and effort.
3. Run any objective checks (unit tests, build, metrics from `docs/project-goals.md`) on both outputs and record guardrail status (`PASS` or `REGRESSED`).
4. Verify chain-following from actual Antigravity transcripts under `~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl` (confirming which files each arm actually read, per `eval.md` step 6 and `agy-tools.md`), never from self-report.
5. Copy only the finished `output/` directories into the isolated judge folder before spawning the judge:

```bash
node ~/.gemini/config/plugins/pstack-factory/scripts/skill-ab.mjs collect-outputs \
  --work-dir ".pstack-factory/skill-ab/<run-id>"
```

## Step 3: Blind single-pass judging

Spawn one independent judge on a different model family from the executors (per `eval.md` step 5 and `arena` Phase C).

Give the judge ONLY:
- The judging rubric (3 to 6 concrete gradeable criteria)
- For each task, the randomized pair (`Output X` and `Output Y` from `judge/judge-packet.json` under `judge/outputs/`, isolated from `.agents/skills/` and `private/sealed-key.json`) and objective check results
- Never give the judge `private/sealed-key.json`, model names, or which output used the edited skill

The judge writes `.pstack-factory/skill-ab/<run-id>/judge-verdicts.json`:

```json
{
  "judgeModel": "<different-family-model>",
  "verdicts": [
    {
      "taskId": "task-1",
      "winner": "X",
      "guardrails": { "X": "PASS", "Y": "PASS" },
      "rationale": "Output X preserves module boundary and handles empty payload."
    }
  ]
}
```

## Step 4: Unblind and decide (Ship or Drop)

Run `skill-ab.mjs adjudicate`:

```bash
node ~/.gemini/config/plugins/pstack-factory/scripts/skill-ab.mjs adjudicate \
  --work-dir ".pstack-factory/skill-ab/<run-id>" \
  --verdicts ".pstack-factory/skill-ab/<run-id>/judge-verdicts.json"
```

Decision rule enforced in code:
- **`SHIP`:** Candidate B has strictly more wins than Baseline A (`candidateWins > baselineWins`), meets the minimum win margin (default: net wins >= 1 and candidate win rate > baseline win rate), and has **zero guardrail regressions**.
- **`DROP`:** Candidate B loses, ties, has any guardrail regression, or has incomplete/unverified tasks. Automatically mark the edit dropped and leave the baseline skill untouched.

Log every `SHIP` and `DROP` outcome to `.pstack-factory/decisions.tsv` (`show-me-your-work`). When `SHIP` wins, land the skill edit cleanly (never inside unrelated feature work, per `poteto-help`).
