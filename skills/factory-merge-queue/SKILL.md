---
name: factory-merge-queue
description: Lands verified task commits into main exclusively through a bisecting cross-OS merge queue (no PRs, batches of 3 or fewer, exact same commit tested on Linux, macOS, and Windows, splitting failing batches in half to evict bad commits and land the rest). Calls pstack shipping, merge-safety, swarm, fix-merge-conflicts, and show-me-your-work. Use for /factory-merge-queue or landing any verified task into main.
---

# Factory merge queue

`main` changes only through the merge queue. No ad-hoc PRs and no direct pushes. Every batch holds at most 3 commits, builds one exact integration commit on `main`, and tests that exact commit on Linux, macOS, and Windows. If any OS fails, split the batch in half until the bad commit appears, kick it out, and land the rest.

## Required `pstack` skills

Read these from `~/.gemini/config/plugins/pstack/skills/`:

- `poteto-mode/playbooks/shipping.md` and `poteto-mode/references/merge-safety.md` (SHA pinning, `git patch-id`, reading back actual `main` state)
- `swarm/SKILL.md` (parallel OS verification runners)
- `fix-merge-conflicts/SKILL.md` (when re-queuing a clean commit that conflicted with an earlier landed batch)
- `show-me-your-work/SKILL.md` (append-only TSV decision trail)

## Mechanical invariants (enforced by `scripts/merge-queue.mjs`)

1. **Admission ticket required.** Every enqueued commit must present a valid `admission.json` minted by `scripts/task-pipeline.mjs` (proving 2 blind builders, 2 independent passing reviewers, 4 distinct models, no self-review, and matching commit SHA + `git patch-id`).
2. **Maximum batch size is 3.** `merge-queue.mjs` rejects any `--max-batch` above 3.
3. **Exact same commit on all 3 OSes.** The queue constructs an integration commit by cherry-picking the batch onto current `main` in an isolated temporary worktree. Linux, macOS, and Windows runners all receive that exact integration SHA. A verdict with a mismatched SHA is rejected as invalid.
4. **Binary-split bisection on failure.**
   - Batch `[C1, C2, C3]` passes on Linux, macOS, and Windows -> fast-forward `main` to the integration SHA, emit `landing-receipt.json`, log `LANDED`.
   - Batch `[C1, C2, C3]` fails on any OS -> split in half into `left` (`[C1]`) and `right` (`[C2, C3]`) (or `Math.floor(n / 2)` for any `n > 1`):
     - Test `left` on top of current `main`. If `left` passes on all 3 OSes, land `left` onto `main` immediately; if `left` has size > 1 and fails, recurse; if `left` has size 1 and fails, kick `left[0]` out (`REJECTED`) with full OS diagnostics.
     - Re-base/cherry-pick `right` onto the updated `main` and repeat the exact same rule.
     - Re-testing `right` on the updated `main` also catches cross-commit interaction failures cleanly so `main` stays green at every step.
5. **No direct pushes to `main`.** Install `../../templates/pre-push-no-direct-main.sh` at `.git/hooks/pre-push`. Pushing `main` requires `PSTACK_FACTORY_QUEUE_TICKET` pointing to a `landing-receipt.json` whose `landingSha` and all 3 OS verdicts match the pushed commit.

## Workflow

### 1. Initialize target branch & optional repo config

By default the queue targets the repository default branch (`main`). When working on a long-lived feature or recovery branch, target it explicitly while the queue is empty:

```bash
node ~/.gemini/config/plugins/pstack-factory/scripts/merge-queue.mjs init \
  --repo . \
  --target-branch "<branch-name>"
```

Repositories with generated contract manifests (e.g. `docs/change.json`), local toolchains (`.venv`, `node_modules`), or explicit platform scopes can configure `.pstack-factory/config.json`:

```json
{
  "workspaceLinks": [".venv", "workspace/node_modules"],
  "postCherryPickCmd": [".venv/bin/python", "scripts/update_contract.py"],
  "requiredPlatforms": ["linux", "macos", "windows"]
}
```

### 2. Enqueue a verified task

```bash
node ~/.gemini/config/plugins/pstack-factory/scripts/merge-queue.mjs enqueue \
  --repo . \
  --admission ".pstack-factory/tasks/<task-slug>/admission.json"
```

### 3. Run the queue (cross-OS verification + bisection)

Choose the OS runner mode matching your environment:

- **GitHub Actions cross-OS matrix (recommended for real Linux + macOS + Windows):**
  Ensure `.github/workflows/merge-queue-matrix.yml` (copied from `../../templates/merge-queue-matrix.yml`) is committed, then pass `--runner-bin node --runner-arg ~/.gemini/config/plugins/pstack-factory/scripts/gh-matrix-runner.mjs --runner-arg --repo --runner-arg .` to `merge-queue.mjs process`. The bridge pushes a temporary `mq/batch-<id>` ref, dispatches `workflow_dispatch` with deterministic `run-name` matching, waits for all 3 matrix jobs (`linux`, `macos`, `windows`), downloads and strictly validates `.mq-verdict/<platform>.json` artifacts (`platform`, `batchId`, `sha`, `exitCode === 0`), deletes the temporary ref, and prints JSON verdicts.
- **Custom runner executable (shell-free preferred):**
  Pass `--runner-bin <executable>` with repeatable `--runner-arg <arg>` (or trusted local `--runner-cmd "<cmd>"`). `merge-queue.mjs` appends `--sha <integration-sha> --worktree <path> --batch-id <id>` and reads a JSON object on stdout:
  ```json
  {
    "linux": { "status": "PASS", "sha": "<sha>", "exitCode": 0, "log": "..." },
    "macos": { "status": "PASS", "sha": "<sha>", "exitCode": 0, "log": "..." },
    "windows": { "status": "PASS", "sha": "<sha>", "exitCode": 0, "log": "..." }
  }
  ```

Run one drain pass:

```bash
node ~/.gemini/config/plugins/pstack-factory/scripts/merge-queue.mjs process \
  --repo . \
  --max-batch 3 \
  --runner-cmd "<path/to/os-runner>"
```

### 3. Inspect queue state and handle evicted commits

```bash
node ~/.gemini/config/plugins/pstack-factory/scripts/merge-queue.mjs status --repo .
```

- **Landed commits:** Confirm `git rev-parse main` matches the latest `landing-receipt.json` `landingSha`, then push with `PSTACK_FACTORY_QUEUE_TICKET=<receipt> git push origin main` (only when the user authorized pushing to remote).
- **Evicted (bad) commits:** Inspect the rejection record in `.pstack-factory/queue/state.json` (failing OS, exit code, log excerpt). Route the diagnostic back to the originating engine (`Coordinator`, `Feature Engine`, or `Performance Engine`) for a fresh fix through `factory-task`.
- **Cherry-pick conflict:** If an otherwise clean commit conflicts with a commit that just landed ahead of it, resolve via `pstack`'s `fix-merge-conflicts` (`~/.gemini/config/plugins/pstack/skills/fix-merge-conflicts/SKILL.md`), re-verify with the independent reviewers (no self-review), and re-enqueue.

## Verification

Never report a commit landed from queue logs alone. Run `git rev-parse main` and inspect `.pstack-factory/queue/receipts/<batch-id>.json` to verify all three OS verdicts carry the exact `main` SHA.
