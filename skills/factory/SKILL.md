---
name: factory
description: Orchestrates three parallel project workstreams (Coordinator, Feature Engine, Performance Engine) built on pstack. Routes tasks through the blind 2-builder by 2-reviewer 4-model pipeline, lands only through the cross-OS bisecting merge queue, and evolves judgment skills via blind A/B tests. Use for /factory, setting up an autonomous pstack factory, or running parallel planning, feature, and performance loops.
---

# pstack Factory

Run three parallel workstreams against one repository while enforcing quality in code and judgment in skills. Call the `pstack-factory_factory` MCP tool `factory_open` to open or refresh the interactive **pstack Factory** UI in the side pane or sidebar. Every pstack skill named below lives under `~/.gemini/config/plugins/pstack/skills/`. On Antigravity, read `~/.gemini/config/plugins/pstack/skills/poteto-mode/references/agy-tools.md` before dispatching subagents.

## Architecture map

| Component | Role | Required `pstack` skills | Enforced by |
| --- | --- | --- | --- |
| Coordinator | Strategy, triage, audits, principles, goals, research | `design-principles`, `project-goals`, `empirical-research`, `correct`, `reflect`, `show-me-your-work`, `ketchup` | `docs/design-principles.md`, `docs/project-goals.md`, append-only TSV trail |
| Feature Engine | Builds and fixes | `poteto-mode` (`feature.md`, `bug-fix.md`, `refactoring.md`), `design-principles`, `project-goals`, `architect`, `tdd`, `blast-radius`, `deslop`, `no-comments` | `factory-task` + `scripts/task-pipeline.mjs` |
| Performance Engine | Speed, memory, and cost wins | `project-goals`, `empirical-research`, `poteto-mode` (`perf-issue.md`, `hillclimb.md`), `benchmark-checklist`, `show-me-your-work` | Frozen benchmark harness + `factory-task` |
| Per-task pipeline | Blind Builder A and Builder B reviewed by Reviewer 1 and Reviewer 2 (4 models, no self-review) | `arena`, `interrogate`, `thermos`, `design-principles`, `project-goals` | `factory-task` + `scripts/task-pipeline.mjs` |
| Merge queue | Only way into `main`, no PRs, batches of 3 or fewer on Linux, macOS, Windows, bisect on failure | `poteto-mode` (`shipping.md`, `merge-safety.md`), `swarm`, `fix-merge-conflicts` | `factory-merge-queue` + `scripts/merge-queue.mjs` + `templates/` |
| Skill evolution | Skills hold judgment, code and tests hold rules, blind A/B test every skill edit | `correct`, `reflect`, `poteto-mode` (`eval.md`, `authoring-a-skill.md`), `unslop`, `technical-writing` | `factory-skill-ab` + `scripts/skill-ab.mjs` |

## Phase 0: Bootstrap a repository

Stay closely in the loop during bootstrap until principles, goals, and mechanical gates hold under replay.

1. Read and run `pstack`'s `design-principles` (`~/.gemini/config/plugins/pstack/skills/design-principles/SKILL.md`) to create `docs/design-principles.md` with 6 to 10 `DP-<n>` cards and 3 to 5 reference cases.
2. Read and run `pstack`'s `project-goals` (`~/.gemini/config/plugins/pstack/skills/project-goals/SKILL.md`) to create `docs/project-goals.md` with overall and per-subsystem metrics, baselines, targets, guardrails, and kill criteria.
3. Ask the human to confirm both files and commit them.
4. Install the merge-queue mechanics from this plugin:
   - Copy `../../templates/merge-queue-matrix.yml` to `.github/workflows/merge-queue-matrix.yml` and set `test_command` to the repository's real test command.
   - Copy `../../templates/pre-push-no-direct-main.sh` to `.git/hooks/pre-push` and run `chmod +x .git/hooks/pre-push` so direct pushes to `main` fail without a verified landing receipt.
   - Initialize local queue state:
     ```bash
     node ~/.gemini/config/plugins/pstack-factory/scripts/merge-queue.mjs init --repo .
     ```
5. Start the append-only decision trail per `pstack`'s `show-me-your-work` (`~/.gemini/config/plugins/pstack/skills/show-me-your-work/SKILL.md`) at `.pstack-factory/decisions.tsv`.
6. Check `~/.gemini/config/pstack-models.md`. If missing, run `pstack`'s `setup-pstack` (`~/.gemini/config/plugins/pstack/skills/setup-pstack/SKILL.md`).

## Phase 1: Run the three parallel engines

Before spawning subagents, check the user's Subagent Runtime Policy. Ask whether to use native Antigravity subagents (default) or OpenRouter subagents unless the user already chose a runtime for this session. Give each workstream its own isolated worktree or state directory per `pstack`'s `principle-separate-before-serializing-shared-state`.

### 1. Coordinator (strategy, triage, audits)

- Triage incoming asks against `docs/design-principles.md` (`design-principles`) and `docs/project-goals.md` (`project-goals`).
- For any new dependency, uncertain architecture, or unproven performance claim, run `pstack`'s `empirical-research` (`~/.gemini/config/plugins/pstack/skills/empirical-research/SKILL.md`) first. Queue only items that earn a `Proceed` brief.
- Audit merged batches and recurring defects:
  - If an agent repeated a mechanical mistake, run `pstack`'s `correct` (`~/.gemini/config/plugins/pstack/skills/correct/SKILL.md`) to encode the rule in architecture, types, lints, or tests. Never patch a mechanical rule with skill prose.
  - If a human overrode a judgment call, record the override in `docs/design-principles.md` (`design-principles`) or propose a skill edit via `pstack`'s `reflect` (`~/.gemini/config/plugins/pstack/skills/reflect/SKILL.md`) and route it to [`factory-skill-ab`](../factory-skill-ab/SKILL.md).
- Keep the operator updated using `pstack`'s `ketchup` (`~/.gemini/config/plugins/pstack/skills/ketchup/SKILL.md`).

### 2. Feature Engine (builds and fixes)

- Pull approved build or fix tasks from the Coordinator backlog.
- Check affected `DP-<n>` principles (`design-principles`) and `G-<n>` guardrails (`project-goals`).
- Route each task through [`factory-task`](../factory-task/SKILL.md) (blind Builder A and Builder B -> cross-reviewed by Reviewer 1 and Reviewer 2 using 4 distinct models).
- Inside each builder brief, point to the matching `pstack` workflow: `architect` across module boundaries, `tdd` when a cheap local regression test exists, `blast-radius` for shared callers, and `deslop` plus `no-comments` before submission.
- Submit the verified admission ticket and commit SHA to [`factory-merge-queue`](../factory-merge-queue/SKILL.md).

### 3. Performance Engine (makes it fast)

- Pull active optimization goals from `docs/project-goals.md` (`project-goals`).
- Ground hypotheses with `pstack`'s `empirical-research` (`~/.gemini/config/plugins/pstack/skills/empirical-research/SKILL.md`), `poteto-mode/playbooks/perf-issue.md`, or `poteto-mode/playbooks/hillclimb.md`.
- Vet every baseline and candidate number with `pstack`'s `benchmark-checklist` (`~/.gemini/config/plugins/pstack/skills/benchmark-checklist/SKILL.md`) (limiter, tuning, limits, errors, repeatability, relevance, and proof the work ran). Reject unmeasured or noisy speedups.
- Route winning optimizations through [`factory-task`](../factory-task/SKILL.md) so two independent reviewers verify correctness and guardrails, then submit to [`factory-merge-queue`](../factory-merge-queue/SKILL.md).

## Autonomy ramp and stop rules

- **Early loop (low principle coverage):** Pause after Coordinator decision briefs, human override edits, and the first three merge-queue batches so the operator shapes `docs/design-principles.md` and `docs/project-goals.md`.
- **Calibrated loop:** Once reference cases in `docs/design-principles.md` pass replay and mechanical gates run cleanly, run Coordinator, Feature Engine, and Performance Engine continuously into the merge queue.
- **Always pause** for irreversible writes outside the verified merge queue (production deploys, data deletion, force-pushing shared branches, lowering targets or weakening tests, or external messages).

## Verification

Run the plugin's self-check before a long factory session:

```bash
node ~/.gemini/config/plugins/pstack-factory/scripts/factory-check.mjs
```

Confirm all required `pstack` skills resolve, `docs/design-principles.md` and `docs/project-goals.md` exist in the target repo, and the queue state is clean.
