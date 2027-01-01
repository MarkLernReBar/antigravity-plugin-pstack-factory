---
name: factory-task
description: Runs one task through the blind 2-builder by 2-reviewer 4-model pipeline (Builder A and Builder B separated by a wall, both reviewed by Reviewer 1 and Reviewer 2, nobody reviews their own work) and mints a merge-queue admission ticket. Calls pstack arena, interrogate, thermos, design-principles, project-goals, deslop, and no-comments. Use for /factory-task or every non-trivial build, fix, or optimization entering the merge queue.
---

# Factory task (blind 2x2 cross-model pipeline)

Every non-trivial task runs through two blind builders and two independent reviewers across four distinct models. Nobody reviews their own work. Only a submission approved by both independent reviewers receives a merge-queue admission ticket.

## Required `pstack` skills

Read these from `~/.gemini/config/plugins/pstack/skills/` as each phase needs them:

- `design-principles/SKILL.md` and `project-goals/SKILL.md` (grounding and review rubric)
- `arena/SKILL.md` (framing, rubric, worktree isolation, base selection and grafting)
- `interrogate/SKILL.md` (execution-proven adversarial review: only findings proven by a real run survive)
- `thermos/SKILL.md` (bug/security and code-quality checklists)
- `deslop/SKILL.md` and `no-comments/SKILL.md` (code hygiene before review)
- `poteto-mode/references/agy-tools.md` (Antigravity tool and model mapping)

## Step 1: Select four distinct models

Before spawning subagents, check the user's Subagent Runtime Policy. Ask whether to use native Antigravity subagents (default) or OpenRouter subagents unless already selected for this session.

Assign four distinct models to the four seats:

- `builderA`
- `builderB`
- `reviewer1`
- `reviewer2`

Rules enforced in code by `scripts/task-pipeline.mjs`:

- All four model identifiers must be distinct (`new Set(models).size === 4`).
- No reviewer may share a model or agent ID with either builder.
- Weak fast-tier models (`flash_lite`, `flash-lite`, `nano`) are blocked from `reviewer1` and `reviewer2` by default (pass `--allow-weak-reviewer` only when explicitly waived). On native Antigravity without OpenRouter, place `flash_lite` on `builderB` (fast challenger) and keep stronger models (`inherit`, `flash`, `pro`) on `builderA`, `reviewer1`, and `reviewer2`.
- When the user opts into OpenRouter, pair two distinct native models with two distinct OpenRouter models (or four distinct OpenRouter models across families) for full cross-family diversity.

## Step 2: Frame and erect the wall

1. Read `docs/design-principles.md` (`design-principles`) and `docs/project-goals.md` (`project-goals`). Extract the applicable `DP-<n>` rules, target `G-<n>` metrics, guardrails, and exact test commands.
2. Write the task specification (goal, acceptance checks, applicable `DP-<n>` IDs, affected `G-<n>` guardrails) to a file. Do not include the rubric or mention another builder.
3. Run `task-pipeline.mjs init` to validate the 4-model assignment and create two isolated git worktrees from the exact same base SHA:

```bash
node ~/.gemini/config/plugins/pstack-factory/scripts/task-pipeline.mjs init \
  --repo . \
  --task-id "<task-slug>" \
  --engine "<coordinator|feature|performance>" \
  --base-ref main \
  --builder-a "<model-1>" \
  --builder-b "<model-2>" \
  --reviewer-1 "<model-3>" \
  --reviewer-2 "<model-4>" \
  --brief-file "<path/to/brief.md>"
```

The script creates:
- `.pstack-factory/private/tasks/<task-slug>/manifest.json` (sealed coordinator seat map outside reviewer directories)
- Two isolated local git clones under opaque randomized paths `.pstack-factory/tasks/<task-slug>/builders/ws-<hex>` checked out on identical branch `work` with `origin` removed
- One neutral blind specification file `.pstack-factory/tasks/<task-slug>/brief.md` (neither builder sees the other builder, worktree, or pipeline)

## Step 3: Run Builder A and Builder B behind the wall

Dispatch `Builder A` (`worktree-alpha`, `prompt-alpha.md`, `builderA` model) and `Builder B` (`worktree-beta`, `prompt-beta.md`, `builderB` model) in parallel in the same turn.

Each builder must:
1. Work strictly inside its assigned worktree.
2. Apply `docs/design-principles.md` (`design-principles`) and measure affected `docs/project-goals.md` goals (`project-goals`).
3. Run `deslop` and `no-comments` hygiene and commit its finished work on its worktree branch.
4. Return its commit SHA, test outputs, and a short design rationale (alternatives considered and rejected, per `arena` Phase B).

Wait until both builders complete (both builders must submit changes by default; pass `--allow-single-builder` to `packet` only when recording an explicit single-builder dropout waiver).

## Step 4: Build blinded review packets

Run `task-pipeline.mjs packet` to fetch both builder commits, strip builder identities, randomize presentation order (`submission-1`, `submission-2`), and emit detached isolated review checkouts + diff bundles under `review/`:

```bash
node ~/.gemini/config/plugins/pstack-factory/scripts/task-pipeline.mjs packet \
  --repo . \
  --task-id "<task-slug>"
```

This writes `.pstack-factory/tasks/<task-slug>/review/review-packet.json` (blinded) alongside detached `review/submission-1` and `review/submission-2`, while keeping author mapping sealed in `.pstack-factory/private/tasks/<task-slug>/blind-map.json`. Never show `private/tasks/<task-slug>/` to either reviewer.

## Step 5: Run Reviewer 1 and Reviewer 2 on both submissions

Dispatch `Reviewer 1` (`reviewer1` model) and `Reviewer 2` (`reviewer2` model) in parallel in the same turn. Give BOTH reviewers the same `review-packet.json`, the task brief, and the `DP-<n>` / `G-<n>` rubric.

Each reviewer must independently evaluate BOTH `submission-1` and `submission-2`:
1. **Execution-proven adversarial check (`interrogate`):** Run tests, repro commands, or probes against each submission's worktree. Only findings backed by a command and real output count as blocking defects.
2. **Bug, security, and quality audit (`thermos`):** Check correctness, security boundaries, maintainability, and adherence to confirmed `DP-<n>` rules (`design-principles`) and `G-<n>` guardrails (`project-goals`).
3. **Structured verdict JSON:** Write `.pstack-factory/tasks/<task-slug>/verdict-reviewer-1.json` and `verdict-reviewer-2.json`:

```json
{
  "reviewerSeat": "reviewer1",
  "model": "<model-3>",
  "submissions": {
    "submission-1": {
      "status": "PASS",
      "score": 9,
      "commandsRun": ["npm test"],
      "blockingFindings": [],
      "notes": "Clean boundary, all tests pass."
    },
    "submission-2": {
      "status": "FAIL",
      "score": 5,
      "commandsRun": ["npm test"],
      "blockingFindings": ["Edge case fails on empty input (exit 1)."],
      "notes": "Simpler parser helper worth noting."
    }
  },
  "preferred": "submission-1"
}
```

## Step 6: Adjudicate and mint the merge-queue ticket

Run `task-pipeline.mjs adjudicate`:

```bash
node ~/.gemini/config/plugins/pstack-factory/scripts/task-pipeline.mjs adjudicate \
  --repo . \
  --task-id "<task-slug>"
```

Outcomes enforced by the script (or via MCP tools `factory_packet`, `factory_adjudicate`, `factory_revise_task`, `factory_prune_task`, `factory_log_decision`):
- **Strict verdict schema (`0-10` score scale):** `adjudicate` throws `SCHEMA_ERROR` (exit code `2`, zero rows logged) if a verdict omits required keys (`status`, `score`, `commandsRun`, `blockingFindings`), uses a score outside `0-10`, or returns `FAIL` with empty `blockingFindings`. Ask the reviewer to rewrite its verdict JSON cleanly before re-adjudicating.
- **Unanimous winner:** Both independent reviewers mark the winning submission `PASS` with zero blocking findings and ran at least one verification command -> persists durable records under `.pstack-factory/private/tasks/<task-slug>/`, mints `admission.json` bound to that exact commit SHA and `git patch-id`, and automatically prunes disposable `builders/` and `review/submission-*` checkouts (pass `--keep-workspaces` to keep them).
- **Both PASS (tie or graft opportunity):** Picks the higher combined score (out of 20). Any grafted commit changes the SHA and MUST pass a fresh verdict pass from both `Reviewer 1` and `Reviewer 2` before minting `admission.json`.
- **Localized 1-defect rejection (sanctioned surgical revision):** Do not throw away a 60-minute build on a 2-line bug. Use `task-pipeline.mjs revise --repo . --from <rejected-task-id> --submission <label> --task-id <new-id> --mode dual|single ...` (or MCP `factory_revise_task`) to seed isolated builder clone(s) from the prior candidate commit. Both independent reviewers (neither matching the original author nor the revision builder) must then re-verify the full cumulative diff (`originBaseSha..revisedSha`) before minting `admission.json`.
- **Neither passes with major flaws:** Returns `REJECTED` (exit `1`), logs top blocking findings directly into `decisions.tsv`, and prunes disposable workspaces. Narrow the task before retrying.

## Step 7: Hand off to merge queue

Pass `.pstack-factory/tasks/<task-slug>/admission.json` (or durable `.pstack-factory/private/tasks/<task-slug>/admission.json`) directly into [`factory-merge-queue`](../factory-merge-queue/SKILL.md). Never merge the builder branch directly into `main`.
