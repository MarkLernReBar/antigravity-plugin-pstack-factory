#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import {
  appendDecisionRow,
  assertWithinDir,
  ensureFactoryDir,
  expandTilde,
  validateSlug,
} from "../scripts/common.mjs";
import { enqueueCommit, initQueue } from "../scripts/merge-queue.mjs";
import { lintSkillEdit, scanForBlindingLeaks } from "../scripts/skill-ab.mjs";
import {
  adjudicateTask,
  buildReviewPacket,
  initTask,
  pruneAllSettledWorkspaces,
  pruneTaskWorkspaces,
  reviseTask,
  validateSeatAssignment,
} from "../scripts/task-pipeline.mjs";
import { FactoryStore } from "./core/factory-store.js";
import type { FactoryOpenPayload, FactoryTab } from "./core/types.js";

const APP_URI = "ui://pstack-factory/app.html";

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const WRITE_LOCAL = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const APP_ONLY_META = {
  ui: { visibility: ["app"] as ("model" | "app")[] },
};

function parseDataDir(argv: string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if ((arg === "--data-dir" || arg === "--data_dir") && argv[i + 1]) {
      return resolve(expandTilde(argv[i + 1]!));
    }
    if (arg.startsWith("--data-dir=")) return resolve(expandTilde(arg.slice("--data-dir=".length)));
    if (arg.startsWith("--data_dir=")) return resolve(expandTilde(arg.slice("--data_dir=".length)));
  }
  return join(homedir(), ".gemini", "antigravity", "plugin_data", "pstack-factory");
}

function readAppHtml(): string {
  const envHtml = process.env.PSTACK_FACTORY_APP_HTML?.trim();
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    ...(envHtml ? [envHtml] : []),
    join(here, "app.html"),
    join(here, "..", "dist", "app.html"),
  ]) {
    try {
      if (existsSync(candidate)) return readFileSync(candidate, "utf8");
    } catch {
      // Try next candidate.
    }
  }
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><title>pstack Factory</title></head>',
    "<body><main><p>pstack Factory UI bundle is not built yet. Run <code>npm run build</code>.</p></main></body></html>",
  ].join("");
}

function buildPayload(
  store: FactoryStore,
  opts: { repo?: string; tab?: FactoryTab } = {},
): FactoryOpenPayload {
  const targetRepo = opts.repo ? resolve(expandTilde(opts.repo)) : store.getActiveRepoPath();
  if (opts.repo && existsSync(targetRepo!)) {
    store.setActiveRepo(targetRepo!);
  }
  const activePath = store.getActiveRepoPath();
  const activeRepo = activePath && existsSync(activePath) ? store.inspectRepo(activePath) : null;
  return {
    view: "factory",
    initialTab: opts.tab ?? "pipeline",
    pluginRoot: store.pluginRoot,
    demoSandboxExists: store.hasExistingDemoSandbox(),
    pstackHealth: store.getPstackHealth(),
    repos: store.listRepos(),
    activeRepo,
  };
}

function summarizePayload(payload: FactoryOpenPayload): string {
  if (!payload.activeRepo) {
    return `Opened pstack Factory UI. pstack dependencies: ${payload.pstackHealth.checkedPstackSkills} skills (${payload.pstackHealth.ok ? "OK" : "MISSING"}). No repository attached yet; attach a repo path or launch the demo sandbox in the UI.`;
  }
  const r = payload.activeRepo;
  return [
    `Opened pstack Factory for ${r.name} (${r.branch}@${r.headSha || r.mainSha}).`,
    `Tasks: ${r.tasks.length} (${r.counts.activeTasks} active, ${r.counts.approvedTasks} approved, ${r.counts.rejectedTasks} needs revision; Coordinator ${r.counts.coordinatorTasks}, Feature ${r.counts.featureTasks}, Performance ${r.counts.performanceTasks}).`,
    `Merge queue: ${r.counts.pendingQueue} pending, ${r.counts.landedCommits} landed, ${r.counts.evictedCommits} evicted.`,
    `Judgment docs: ${r.principles.length} DP cards, ${r.goals.length} goals. Skill A/B runs: ${r.counts.shippedSkills} shipped, ${r.counts.droppedSkills} dropped.`,
  ].join(" ");
}

export async function createServer(
  dataDir: string,
  opts?: { brainDir?: string },
): Promise<{
  server: McpServer;
  store: FactoryStore;
}> {
  const store = new FactoryStore({ dataDir, brainDir: opts?.brainDir });
  const server = new McpServer({
    name: "pstack-factory",
    version: "0.5.0",
  });

  registerAppResource(
    server,
    "pstack Factory UI",
    APP_URI,
    {
      description:
        "Interactive control plane for the 3-engine pstack Factory, blind 2x2 task gate, cross-OS bisecting merge queue, and blind skill A/B testing.",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => ({
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: readAppHtml(),
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    }),
  );

  // 1. Model tool + side pane / sidebar entrypoints: open interactive Factory UI
  registerAppTool(
    server,
    "factory_open",
    {
      title: "Open pstack Factory",
      description:
        "Open the interactive pstack Factory dashboard showing the 3 parallel engines (Coordinator, Feature, Performance), blind 2x2 4-model task gate, cross-OS bisecting merge queue, and blind A/B skill evolution loop.",
      inputSchema: {
        repo: z.string().optional().describe("Path to a git repository to inspect (supports ~/...)"),
        tab: z
          .enum(["pipeline", "tasks", "queue", "skills", "trail"])
          .optional()
          .describe("Initial view tab to focus"),
      },
      annotations: READ_ONLY,
      _meta: {
        ui: { resourceUri: APP_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "pstack Factory", hideFloatingComposer: true },
            { type: "global", title: "pstack Factory" },
          ],
        },
      },
    },
    async (args) => {
      const payload = buildPayload(store, args);
      return {
        content: [{ type: "text" as const, text: summarizePayload(payload) }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );

  // 2. Model tool: compact status
  server.registerTool(
    "factory_status",
    {
      title: "pstack Factory Status",
      description:
        "Inspect live pstack Factory state for a repository: tasks, 4-model seat validity, merge queue batches, evicted commits, principles/goals counts, and skill A/B verdicts.",
      inputSchema: {
        repo: z.string().optional().describe("Path to repository (defaults to active)"),
      },
      annotations: READ_ONLY,
    },
    async (args) => {
      const payload = buildPayload(store, { repo: args.repo });
      return {
        content: [{ type: "text" as const, text: summarizePayload(payload) }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );

  // 3. Model tool: initialize a blind 2x2 4-model task
  server.registerTool(
    "factory_init_task",
    {
      title: "Initialize Blind 2x2 Task",
      description:
        "Create isolated builder clones behind a wall for Builder A and Builder B and validate four distinct models with zero self-review.",
      inputSchema: {
        repo: z.string().describe("Path to git repository"),
        taskId: z.string().describe("Task slug (letters, numbers, dots, underscores, hyphens)"),
        engine: z.enum(["coordinator", "feature", "performance"]),
        baseRef: z.string().optional().describe("Base git ref (defaults to repository default branch)"),
        builderA: z.string().describe("Model ID for Builder A"),
        builderB: z.string().describe("Model ID for Builder B"),
        reviewer1: z.string().describe("Model ID for Reviewer 1"),
        reviewer2: z.string().describe("Model ID for Reviewer 2"),
        briefText: z.string().describe("Task specification given identically to both blind builders"),
        allowWeakReviewer: z.boolean().optional().describe("Allow fast-tier reviewer override"),
        envLinks: z.array(z.string()).optional().describe("Relative repo paths to symlink into clones (e.g. .venv)"),
      },
      annotations: WRITE_LOCAL,
    },
    async (args) => {
      const absRepo = resolve(expandTilde(args.repo));
      const manifest = initTask({
        repoDir: absRepo,
        taskId: args.taskId,
        engine: args.engine,
        baseRef: args.baseRef ?? null,
        briefText: args.briefText,
        allowWeakReviewer: args.allowWeakReviewer ?? null,
        envLinks: args.envLinks ?? [],
        seats: {
          builderA: args.builderA,
          builderB: args.builderB,
          reviewer1: args.reviewer1,
          reviewer2: args.reviewer2,
        },
      });
      store.addRepo(absRepo);
      return {
        content: [
          {
            type: "text" as const,
            text: `Initialized blind 2x2 task "${manifest.taskId}" (${manifest.engine}) at base ${manifest.baseSha.slice(0, 10)} (${manifest.baseRef}). Isolated builder dirs: ${manifest.wall.alphaWorktree} and ${manifest.wall.betaWorktree}.`,
          },
        ],
        structuredContent: manifest as unknown as Record<string, unknown>,
      };
    },
  );

  // 3b. Model tool: surgical revision on a rejected candidate
  server.registerTool(
    "factory_revise_task",
    {
      title: "Revise Rejected Task Candidate",
      description:
        "Create a sanctioned surgical revision anchored on a prior task's rejected candidate commit, preserving full cumulative diff verification and non-self-review across both independent reviewers.",
      inputSchema: {
        repo: z.string().describe("Path to git repository"),
        fromTaskId: z.string().describe("Prior rejected task slug"),
        submissionLabel: z.string().describe("Candidate label from prior review packet (e.g. submission-1)"),
        taskId: z.string().describe("New revision task slug (e.g. my-task-r2)"),
        fixBriefText: z.string().describe("Targeted specification of defects to repair"),
        builderA: z.string().describe("Model ID for Revision Builder A"),
        builderB: z.string().describe("Model ID for Revision Builder B"),
        reviewer1: z.string().describe("Model ID for Reviewer 1 (must differ from builders and original author)"),
        reviewer2: z.string().describe("Model ID for Reviewer 2 (must differ from builders and original author)"),
        mode: z.enum(["dual", "single"]).optional().describe("dual (2 blind fix builders, default) or single (1 surgical fixer)"),
        allowWeakReviewer: z.boolean().optional(),
        envLinks: z.array(z.string()).optional(),
      },
      annotations: WRITE_LOCAL,
    },
    async (args) => {
      const absRepo = resolve(expandTilde(args.repo));
      const manifest = reviseTask({
        repoDir: absRepo,
        fromTaskId: args.fromTaskId,
        submissionLabel: args.submissionLabel,
        taskId: args.taskId,
        fixBriefText: args.fixBriefText,
        mode: args.mode ?? "dual",
        allowWeakReviewer: args.allowWeakReviewer ?? null,
        envLinks: args.envLinks ?? [],
        seats: {
          builderA: args.builderA,
          builderB: args.builderB,
          reviewer1: args.reviewer1,
          reviewer2: args.reviewer2,
        },
      });
      store.addRepo(absRepo);
      return {
        content: [
          {
            type: "text" as const,
            text: `Initialized revision "${manifest.taskId}" from "${args.fromTaskId}" (${args.submissionLabel}). Workspaces: ${manifest.wall.alphaWorktree}${manifest.wall.betaWorktree ? ` and ${manifest.wall.betaWorktree}` : " (single mode)"}.`,
          },
        ],
        structuredContent: manifest as unknown as Record<string, unknown>,
      };
    },
  );

  // 3c. Model tool: build blinded review packet
  server.registerTool(
    "factory_packet",
    {
      title: "Build Blinded Review Packet",
      description:
        "Fetch builder commits, strip identities, randomize submission order, generate streaming diff patches, and create detached review checkouts.",
      inputSchema: {
        repo: z.string().describe("Path to git repository"),
        taskId: z.string().describe("Task slug"),
        allowSingleBuilder: z.boolean().optional().describe("Waive single-builder dropout explicitly"),
      },
      annotations: WRITE_LOCAL,
    },
    async (args) => {
      const absRepo = resolve(expandTilde(args.repo));
      const { reviewPacket } = buildReviewPacket({
        repoDir: absRepo,
        taskId: args.taskId,
        allowSingleBuilder: Boolean(args.allowSingleBuilder),
      });
      store.addRepo(absRepo);
      return {
        content: [
          {
            type: "text" as const,
            text: `Built blinded review packet for "${args.taskId}" with ${reviewPacket.submissions.length} submission(s).${reviewPacket.warnings?.length ? ` Warnings: ${reviewPacket.warnings.join(" ")}` : ""}`,
          },
        ],
        structuredContent: reviewPacket as unknown as Record<string, unknown>,
      };
    },
  );

  // 3d. Model tool: adjudicate dual reviewer verdicts
  server.registerTool(
    "factory_adjudicate",
    {
      title: "Adjudicate Blind Task Reviews",
      description:
        "Strictly validate both reviewer verdicts (0-10 score scale, required schema), persist durable records, mint an HMAC admission ticket on dual PASS, and prune disposable workspaces.",
      inputSchema: {
        repo: z.string().describe("Path to git repository"),
        taskId: z.string().describe("Task slug"),
        verdict1Path: z.string().optional(),
        verdict2Path: z.string().optional(),
        keepWorkspaces: z.boolean().optional().describe("Keep disposable builder/review clones after adjudication"),
      },
      annotations: WRITE_LOCAL,
    },
    async (args) => {
      const absRepo = resolve(expandTilde(args.repo));
      const outcome = adjudicateTask({
        repoDir: absRepo,
        taskId: args.taskId,
        verdict1Path: args.verdict1Path ?? null,
        verdict2Path: args.verdict2Path ?? null,
        keepWorkspaces: Boolean(args.keepWorkspaces),
      });
      store.addRepo(absRepo);
      const summary =
        outcome.status === "ADMITTED"
          ? `ADMITTED "${args.taskId}". Ticket: ${outcome.admissionPath}.`
          : `REJECTED "${args.taskId}": ${(outcome.blockingFindings ?? []).slice(0, 3).join(" | ") || outcome.reason}`;
      return {
        content: [{ type: "text" as const, text: summary }],
        structuredContent: outcome as unknown as Record<string, unknown>,
      };
    },
  );

  // 3e. Model tool: prune settled workspaces
  server.registerTool(
    "factory_prune_task",
    {
      title: "Prune Task Workspaces",
      description:
        "Delete disposable builder clones and detached review checkouts while keeping durable manifests, verdicts, briefs, and admission tickets intact.",
      inputSchema: {
        repo: z.string().describe("Path to git repository"),
        taskId: z.string().optional().describe("Specific task slug (omit to prune all settled tasks)"),
      },
      annotations: WRITE_LOCAL,
    },
    async (args) => {
      const absRepo = resolve(expandTilde(args.repo));
      const result = args.taskId
        ? pruneTaskWorkspaces({ repoDir: absRepo, taskId: args.taskId })
        : pruneAllSettledWorkspaces({ repoDir: absRepo });
      return {
        content: [{ type: "text" as const, text: `Pruned workspaces in ${absRepo}.` }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // 3f. Model tool: schema-safe decision log append
  server.registerTool(
    "factory_log_decision",
    {
      title: "Log Factory Decision",
      description:
        "Append one schema-valid 6-column row to .pstack-factory/decisions.tsv with atomic file locking and formula-injection escaping.",
      inputSchema: {
        repo: z.string().describe("Path to git repository"),
        phase: z.string().min(1).describe("Event phase (e.g. coordinator-research, release-ci, task-note)"),
        decision: z.string().min(1).describe("Concise summary of the decision"),
        why: z.string().describe("Rationale or defect summary"),
        evidence: z.string().describe("SHA, command, run ID, or artifact reference"),
        result: z.string().min(1).describe("Short outcome token (e.g. OK, PASS, ADMITTED, REJECTED, READY)"),
      },
      annotations: WRITE_LOCAL,
    },
    async (args) => {
      const absRepo = resolve(expandTilde(args.repo));
      ensureFactoryDir(absRepo);
      const logPath = join(absRepo, ".pstack-factory", "decisions.tsv");
      appendDecisionRow(logPath, {
        phase: args.phase,
        decision: args.decision,
        why: args.why,
        evidence: args.evidence,
        result: args.result,
      });
      return {
        content: [{ type: "text" as const, text: `Logged ${args.phase} (${args.result}) to decisions.tsv.` }],
        structuredContent: { ok: true, logPath },
      };
    },
  );

  // 4. Model tool: enqueue an admitted task
  server.registerTool(
    "factory_enqueue",
    {
      title: "Enqueue Admitted Task",
      description:
        "Verify an authenticated dual-reviewer admission ticket and append its commit range to the cross-OS merge queue.",
      inputSchema: {
        repo: z.string().describe("Path to git repository"),
        admissionPath: z.string().describe("Path to admission.json produced by task-pipeline.mjs"),
      },
      annotations: WRITE_LOCAL,
    },
    async (args) => {
      const absRepo = resolve(expandTilde(args.repo));
      const item = enqueueCommit({ repoDir: absRepo, admissionPath: args.admissionPath });
      store.addRepo(absRepo);
      return {
        content: [
          {
            type: "text" as const,
            text: `Queued verified task from ${args.admissionPath} into merge queue for ${absRepo}.`,
          },
        ],
        structuredContent: { item } as Record<string, unknown>,
      };
    },
  );

  // 5. Model tool: lint skill edit and check blinding leaks
  server.registerTool(
    "factory_skill_ab_check",
    {
      title: "Check Skill Edit and Blinding",
      description:
        "Lint a proposed SKILL.md edit for size and mechanical smells, and scan A/B prompts for forbidden blinding leakage words.",
      inputSchema: {
        baselineText: z.string().optional(),
        candidateText: z.string().optional(),
        prompts: z.array(z.string()).optional().describe("Organic task prompts to scan for leaks"),
      },
      annotations: READ_ONLY,
    },
    async (args) => {
      const lint =
        args.baselineText !== undefined && args.candidateText !== undefined
          ? lintSkillEdit({ baselineText: args.baselineText, candidateText: args.candidateText })
          : null;
      const leaks = (args.prompts ?? []).flatMap((p, i) =>
        scanForBlindingLeaks(p, `prompt-${i + 1}`),
      );
      const ok = (lint ? lint.ok : true) && leaks.length === 0;
      return {
        content: [
          {
            type: "text" as const,
            text: ok
              ? "Skill boundary and blinding checks passed with 0 errors."
              : `Check failed: ${lint?.errors.join("; ") || ""} ${leaks.map((l) => `${l.context} leaked "${l.word}"`).join("; ")}`.trim(),
          },
        ],
        structuredContent: { ok, lint, leaks },
      };
    },
  );

  // --- App-only tools (hidden from model, callable by UI via app.callServerTool) ---

  registerAppTool(
    server,
    "app_get_state",
    {
      title: "App: Get State",
      description: "Fetch fresh pstack Factory state for the UI.",
      inputSchema: {
        repo: z.string().optional(),
        tab: z.enum(["pipeline", "tasks", "queue", "skills", "trail"]).optional(),
      },
      annotations: READ_ONLY,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const payload = buildPayload(store, args);
      return {
        content: [{ type: "text" as const, text: "ok" }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "app_add_repo",
    {
      title: "App: Add Repository",
      description: "Register and select a local git repository in pstack Factory.",
      inputSchema: { repo: z.string() },
      annotations: WRITE_LOCAL,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const entry = store.addRepo(args.repo);
      const payload = buildPayload(store, { repo: entry.path });
      return {
        content: [{ type: "text" as const, text: `Added ${entry.path}` }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "app_remove_repo",
    {
      title: "App: Remove Repository",
      description: "Unregister a repository from pstack Factory.",
      inputSchema: { repo: z.string() },
      annotations: WRITE_LOCAL,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      store.removeRepo(args.repo);
      const payload = buildPayload(store);
      return {
        content: [{ type: "text" as const, text: `Removed ${args.repo}` }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "app_init_task",
    {
      title: "App: Initialize Blind 2x2 Task",
      description: "Scaffold isolated builder clones and manifest directly from the Tasks 2x2 UI.",
      inputSchema: {
        repo: z.string(),
        taskId: z.string(),
        engine: z.enum(["coordinator", "feature", "performance"]),
        builderA: z.string(),
        builderB: z.string(),
        reviewer1: z.string(),
        reviewer2: z.string(),
        briefText: z.string(),
      },
      annotations: WRITE_LOCAL,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const absRepo = resolve(expandTilde(args.repo));
      const manifest = initTask({
        repoDir: absRepo,
        taskId: args.taskId,
        engine: args.engine,
        baseRef: null,
        briefText: args.briefText || `Deliver ${args.taskId} per docs/design-principles.md and docs/project-goals.md.`,
        seats: {
          builderA: args.builderA,
          builderB: args.builderB,
          reviewer1: args.reviewer1,
          reviewer2: args.reviewer2,
        },
      });
      const payload = buildPayload(store, { repo: absRepo, tab: "tasks" });
      return {
        content: [{ type: "text" as const, text: `Initialized ${manifest.taskId}` }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "app_get_task_detail",
    {
      title: "App: Inspect Task Details",
      description: "Read task specification, plain goal, live matched AI threads, diff preview, and reviewer verdicts/findings for the UI.",
      inputSchema: { repo: z.string(), taskId: z.string() },
      annotations: READ_ONLY,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const detail = store.getTaskDetail(args.repo, args.taskId);
      return {
        content: [{ type: "text" as const, text: `Loaded detail for ${detail.taskId}` }],
        structuredContent: detail as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "app_get_live_threads",
    {
      title: "App: Stream Live Threads",
      description: "Fast lightweight read of real-time Antigravity coordinator and task subagent threads.",
      inputSchema: { repo: z.string() },
      annotations: READ_ONLY,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const liveThreads = store.getLiveThreads(args.repo);
      return {
        content: [{ type: "text" as const, text: `Active threads: ${liveThreads.activeCount}` }],
        structuredContent: { liveThreads } as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "app_init_queue",
    {
      title: "App: Init Queue",
      description: "Initialize merge queue state in the active repository.",
      inputSchema: { repo: z.string() },
      annotations: WRITE_LOCAL,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const absRepo = resolve(expandTilde(args.repo));
      if (!existsSync(join(absRepo, ".git"))) {
        throw new Error(`Not a git repository: ${absRepo}`);
      }
      initQueue({ repoDir: absRepo });
      const payload = buildPayload(store, { repo: absRepo, tab: "queue" });
      return {
        content: [{ type: "text" as const, text: "Initialized queue" }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "app_install_templates",
    {
      title: "App: Install Queue Templates",
      description: "Install pre-push hook and/or GitHub 3-OS merge queue matrix workflow.",
      inputSchema: {
        repo: z.string(),
        prePushHook: z.boolean().optional(),
        matrixWorkflow: z.boolean().optional(),
        force: z.boolean().optional(),
      },
      annotations: WRITE_LOCAL,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const result = store.installTemplates(args.repo, {
        prePushHook: args.prePushHook,
        matrixWorkflow: args.matrixWorkflow,
        force: args.force,
      });
      const payload = buildPayload(store, { repo: args.repo, tab: "queue" });
      return {
        content: [{ type: "text" as const, text: `Installed ${result.installed.join(", ")}` }],
        structuredContent: { ...payload, installed: result.installed } as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "app_bootstrap_docs",
    {
      title: "App: Bootstrap Judgment Docs",
      description: "Create missing docs/design-principles.md or docs/project-goals.md templates.",
      inputSchema: {
        repo: z.string(),
        principles: z.boolean().optional(),
        goals: z.boolean().optional(),
      },
      annotations: WRITE_LOCAL,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const result = store.bootstrapJudgmentDocs(args.repo, {
        principles: args.principles,
        goals: args.goals,
      });
      const payload = buildPayload(store, { repo: args.repo, tab: "skills" });
      return {
        content: [{ type: "text" as const, text: `Created ${result.created.join(", ") || "none"}` }],
        structuredContent: { ...payload, created: result.created } as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "app_enqueue_task",
    {
      title: "App: Enqueue Admitted Task",
      description: "Enqueue an admitted task from the UI into the merge queue.",
      inputSchema: { repo: z.string(), taskId: z.string() },
      annotations: WRITE_LOCAL,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const absRepo = resolve(expandTilde(args.repo));
      const safeTaskId = validateSlug(args.taskId, "task-id");
      const privRoot = join(absRepo, ".pstack-factory", "private", "tasks");
      const tasksRoot = join(absRepo, ".pstack-factory", "tasks");
      const privAdmission = assertWithinDir(
        privRoot,
        join(privRoot, safeTaskId, "admission.json"),
        "admissionPath",
      );
      const pubAdmission = assertWithinDir(
        tasksRoot,
        join(tasksRoot, safeTaskId, "admission.json"),
        "admissionPath",
      );
      const admissionPath = existsSync(privAdmission) ? privAdmission : pubAdmission;
      enqueueCommit({ repoDir: absRepo, admissionPath });
      const payload = buildPayload(store, { repo: absRepo, tab: "queue" });
      return {
        content: [{ type: "text" as const, text: `Enqueued ${safeTaskId}` }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "app_validate_seats",
    {
      title: "App: Validate 4-Model Seats",
      description: "Check whether four assigned models are distinct and forbid self-review.",
      inputSchema: {
        builderA: z.string(),
        builderB: z.string(),
        reviewer1: z.string(),
        reviewer2: z.string(),
      },
      annotations: READ_ONLY,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const seats = validateSeatAssignment(args);
        return {
          content: [{ type: "text" as const, text: "Valid 4-model assignment" }],
          structuredContent: { ok: true, seats, error: null },
        };
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: (err as Error).message }],
          structuredContent: { ok: false, seats: args, error: (err as Error).message },
        };
      }
    },
  );

  registerAppTool(
    server,
    "app_check_blinding",
    {
      title: "App: Check Blinding Leaks",
      description: "Scan candidate prompt text for forbidden blinding leakage words.",
      inputSchema: { text: z.string() },
      annotations: READ_ONLY,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const leaks = scanForBlindingLeaks(args.text, "prompt");
      return {
        content: [{ type: "text" as const, text: leaks.length ? "Leak found" : "Clean" }],
        structuredContent: { ok: leaks.length === 0, leaks },
      };
    },
  );

  registerAppTool(
    server,
    "app_create_demo",
    {
      title: "App: Create Live Demo Sandbox",
      description:
        "Generate a real local git repository running the 2x2 blind task gate, cross-OS merge-queue bisection, and blind skill A/B verdicts.",
      inputSchema: {},
      annotations: WRITE_LOCAL,
      _meta: APP_ONLY_META,
    },
    async () => {
      await store.createDemoSandbox();
      const payload = buildPayload(store, { tab: "pipeline" });
      return {
        content: [{ type: "text" as const, text: "Created live demo sandbox." }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );

  return { server, store };
}

async function main() {
  const dataDir = parseDataDir(process.argv.slice(2));
  const { server } = await createServer(dataDir);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function isMainEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isMainEntry()) {
  main().catch((err) => {
    console.error("[pstack-factory] fatal:", err);
    process.exit(1);
  });
}
