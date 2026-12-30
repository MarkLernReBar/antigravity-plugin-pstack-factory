# pstack Factory Rules

`pstack-factory` orchestrates parallel autonomous engineering on top of the installed `pstack` plugin (`~/.gemini/config/plugins/pstack/`) and exposes the interactive **pstack Factory** MCP App UI (`pstack-factory_factory` tool `factory_open` in the side pane and left sidebar).

## Core invariants

1. **Three parallel workstreams.** Partition ongoing work into `Coordinator` (strategy, triage, audits), `Feature Engine` (builds and fixes), and `Performance Engine` (speed and cost optimization). All three feed one merge queue.
2. **Blind 2-builder by 2-reviewer task gate.** Every non-trivial task runs through `factory-task`:
   - `Builder A` and `Builder B` work in isolated worktrees with a strict wall between them. Neither sees the other builder's code, prompt trail, or existence.
   - `Reviewer 1` and `Reviewer 2` both review both blinded submissions.
   - All four seats use four distinct models. Nobody reviews their own work.
   - Verify model diversity, isolation, and dual-reviewer quorum with `~/.gemini/config/plugins/pstack-factory/scripts/task-pipeline.mjs`.
3. **Merge queue is the only way into `main`.** Do not open ad-hoc PRs or push directly to `main`.
   - Queue verified task outputs in batches of 3 or fewer commits using `~/.gemini/config/plugins/pstack-factory/scripts/merge-queue.mjs`.
   - Test the exact same integration commit SHA on Linux, macOS, and Windows.
   - If a batch fails on any OS, split the batch in half until the failing commit is isolated, kick out the bad commit with diagnostics, and land the remaining clean commits.
4. **Judgment in skills, mechanics in code and tests.**
   - Skills hold judgment only: `design-principles`, `project-goals`, and `empirical-research` from `pstack`.
   - Mechanical rules belong in code, types, lints, hooks, and tests. Route recurring mechanical mistakes to `pstack`'s `correct` skill instead of adding prose to a skill.
5. **Blind A/B test every skill edit.**
   - Every proposed change to a skill passes through `factory-skill-ab` (`scripts/skill-ab.mjs` plus `pstack`'s `poteto-mode/playbooks/eval.md`).
   - Ship the edit only when blinded A/B evaluation shows a strict win with zero guardrail regressions. Otherwise drop it.
6. **Reuse `pstack` directly and respect subagent policy.**
   - Invoke installed `pstack` skills by reading their `SKILL.md` under `~/.gemini/config/plugins/pstack/skills/` and follow `pstack/skills/poteto-mode/references/agy-tools.md`.
   - Do not duplicate `pstack` procedures in local prompts.
   - Before spawning subagents for a task, follow the user's Subagent Runtime Policy: ask whether to use native Antigravity subagents (default) or OpenRouter subagents unless the user already selected a runtime for the session.
