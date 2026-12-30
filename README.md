# pstack Factory (Antigravity Plugin & MCP App)

An autonomous multi-engine software factory plugin for Google Antigravity, built on top of `pstack` and inspired by [@poteto's parallel engineering architecture](https://x.com/poteto/status/2137630422595231887).

## Architecture

1. **Three parallel workstreams** (`Coordinator`, `Feature Engine`, `Performance Engine`) run independently and converge into one merge queue.
2. **Blind 2-builder by 2-reviewer task gate:** Every non-trivial task runs `Builder A` and `Builder B` in isolated local git clones behind a wall (opaque paths and branch `work`, zero cross-visibility), then sends detached blinded checkouts to `Reviewer 1` and `Reviewer 2` across **4 distinct models**. Nobody reviews their own work.
3. **Merge queue is the only way into `main` (no PRs):** Batches of 3 or fewer verified commits build one integration commit tested on **Linux, macOS, and Windows** at the exact same SHA. Failing batches split in half recursively until the bad commit is evicted and healthy commits land.
4. **Skills hold judgment, code and tests enforce rules:** Skills stay limited to `design-principles`, `project-goals`, and `empirical-research`, while mechanical rules live in code, hooks, and tests (`correct`). Every skill edit passes a **blind A/B test** before shipping; ties, losses, or guardrail regressions are dropped.

## Interactive Antigravity UI

`pstack-factory` ships a prebuilt MCP App (`dist/mcp-server.mjs` and `dist/app.html`) with both a side-pane tab (`aux_pane`) and a full-page sidebar view (`global`):

- **Pipeline:** Interactive schematic mirroring the factory topology with live counts, OS statuses, path highlighting, and a live inspector bar.
- **Tasks 2x2:** Live seat map (`Builder A | WALL | Builder B` to `Reviewer 1 / Reviewer 2`), case-insensitive 4-model diversity validator, direct isolated clone initialization, expandable diff/verdict inspection, and one-click queue admission.
- **Merge Queue:** Visual 3-slot batch tray plus overflow list beyond Slot 03, safe installation of the HMAC-verified `pre-push` direct-main blocker and 3-OS GitHub matrix workflow, landed OS receipts, and bisection eviction diagnostics.
- **Skills & A/B:** Live parsed `DP-<n>` principles and `G-<n>` project goals, blind A/B `SHIP`/`DROP` verdicts, and an interactive blinding-leak scanner.
- **Trail:** Searchable append-only `.pstack-factory/decisions.tsv` logbook.
- **Live Demo Sandbox:** One click populates a temporary git repository running the 2x2 gate, a 3-commit cross-OS batch with Windows bisection eviction, and `SHIP`/`DROP` skill A/B runs.

## Install

Requires **Node.js 22+**, **Git**, and the installed [`pstack`](https://github.com/rselbach/pstack-antigravity) plugin with the three [`pstack-shrink`](https://github.com/reksmeysrey/pstack-shrink) judgment skills (`design-principles`, `project-goals`, `empirical-research`).

```bash
# 1. Install pstack-factory (prebuilt dist/ included, no npm install needed)
git clone https://github.com/MarkLernReBar/antigravity-plugin-pstack-factory.git \
  ~/.gemini/config/plugins/pstack-factory

# 2. Add the three elemental judgment skills to pstack if not present
git clone https://github.com/reksmeysrey/pstack-shrink.git /tmp/pstack-shrink
cp -R /tmp/pstack-shrink/skills/* ~/.gemini/config/plugins/pstack/skills/
rm -rf /tmp/pstack-shrink

# 3. Verify all dependencies on disk
node ~/.gemini/config/plugins/pstack-factory/scripts/factory-check.mjs
```

Open **pstack Factory** from the Antigravity side pane **+** menu, the left sidebar, or by calling `factory_open`.

## Contents

- **Skills (`skills/`):** `/factory`, `/factory-task`, `/factory-merge-queue`, `/factory-skill-ab`.
- **Rules (`rules/AGENTS.md`):** Always-on factory invariants while enabled.
- **Enforcement scripts (`scripts/`):**
  - `task-pipeline.mjs` — Enforces case-insensitive 4 distinct models, zero self-review, isolated local clones, blinded detached review checkouts, multi-commit range hashing, and HMAC-authenticated admission tickets bound to repo identity.
  - `merge-queue.mjs` — Enforces authenticated admission verification, replay protection, cross-process lockfiles, crash-durable `inFlight` recovery, max batch size 3, exact-SHA `exitCode === 0` cross-OS verdicts, recursive binary-split bisection, HMAC-signed receipts, and append-only TSV logging.
  - `gh-matrix-runner.mjs` — Pushes a temporary `mq/batch-<id>` ref, dispatches `.github/workflows/merge-queue-matrix.yml` using deterministic `run-name` correlation, validates `platform`, `batchId`, `sha`, and `exitCode === 0` across Linux/macOS/Windows verdicts, deletes the temporary ref, and prints verdict JSON for `merge-queue.mjs`.
  - `skill-ab.mjs` — Lints YAML frontmatter (including block scalars) and the 24 KB limit, blocks inflected blinding leakage words, isolates judge outputs from `.agents/skills/` and `private/sealed-key.json`, and enforces fail-closed guardrail adjudication (`SHIP` vs `DROP`).
  - `factory-check.mjs` — Verifies manifest schema, relative links, and all 22 required `pstack` skills.
- **MCP Server (`src/mcp-server.ts` -> `dist/mcp-server.mjs`):**
  - Model tools (5): `factory_open`, `factory_status`, `factory_init_task`, `factory_enqueue`, `factory_skill_ab_check`.
  - App-only UI RPCs (12): `app_get_state`, `app_add_repo`, `app_remove_repo`, `app_init_task`, `app_get_task_detail`, `app_init_queue`, `app_install_templates`, `app_bootstrap_docs`, `app_enqueue_task`, `app_validate_seats`, `app_check_blinding`, `app_create_demo`.
- **Templates (`templates/`):** `merge-queue-matrix.yml` (injection-free Linux/macOS/Windows exact-SHA verification with committed test command) and `pre-push-no-direct-main.sh` (blocks direct pushes to the default branch without an in-repo HMAC-signed 3-OS receipt).
- **CI Workflow (`.github/workflows/merge-queue-matrix.yml`):** Verifies `main` pushes and `workflow_dispatch` merge-queue batches across Linux, macOS, and Windows at the exact commit SHA.

## Verify locally

```bash
npm install
npm run typecheck
npm run build
npm test
node scripts/factory-check.mjs
```

## Credits

- Architecture and `pstack` workflow concepts by Lauren Tan ([@poteto](https://x.com/poteto)).
- Antigravity port of `pstack` by [Roberto Selbach](https://github.com/rselbach/pstack-antigravity).
- `design-principles`, `project-goals`, and `empirical-research` skills by [reksmeysrey/pstack-shrink](https://github.com/reksmeysrey/pstack-shrink).

## License

MIT. See [LICENSE](./LICENSE).
