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
import { enqueueCommit, initQueue } from "../scripts/merge-queue.mjs";
import { lintSkillEdit, scanForBlindingLeaks } from "../scripts/skill-ab.mjs";
import { initTask, validateSeatAssignment } from "../scripts/task-pipeline.mjs";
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
      return resolve(argv[i + 1]!);
    }
    if (arg.startsWith("--data-dir=")) return resolve(arg.slice("--data-dir=".length));
    if (arg.startsWith("--data_dir=")) return resolve(arg.slice("--data_dir=".length));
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
  const targetRepo = opts.repo ? resolve(opts.repo) : store.getActiveRepoPath();
  if (opts.repo && existsSync(targetRepo!)) {
    store.setActiveRepo(targetRepo!);
  }
  const activePath = store.getActiveRepoPath();
  const activeRepo = activePath && existsSync(activePath) ? store.inspectRepo(activePath) : null;
  return {
    view: "factory",
    initialTab: opts.tab ?? "pipeline",
    pluginRoot: store.pluginRoot,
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
    `Opened pstack Factory for ${r.name} (${r.branch}@${r.mainSha}).`,
    `Tasks: ${r.tasks.length} (Coordinator ${r.counts.coordinatorTasks}, Feature ${r.counts.featureTasks}, Performance ${r.counts.performanceTasks}).`,
    `Merge queue: ${r.counts.pendingQueue} pending, ${r.counts.landedCommits} landed, ${r.counts.evictedCommits} evicted.`,
    `Judgment docs: ${r.principles.length} DP cards, ${r.goals.length} goals. Skill A/B runs: ${r.counts.shippedSkills} shipped, ${r.counts.droppedSkills} dropped.`,
  ].join(" ");
}

export async function createServer(dataDir: string): Promise<{
  server: McpServer;
  store: FactoryStore;
}> {
  const store = new FactoryStore({ dataDir });
  const server = new McpServer({
    name: "pstack-factory",
    version: "0.2.0",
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
        repo: z.string().optional().describe("Absolute path to a git repository to inspect"),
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
        repo: z.string().optional().describe("Absolute path to repository (defaults to active)"),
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
        "Create isolated worktrees behind a wall for Builder A and Builder B and validate four distinct models with zero self-review.",
      inputSchema: {
        repo: z.string().describe("Absolute path to git repository"),
        taskId: z.string().describe("Task slug (letters, numbers, hyphens)"),
        engine: z.enum(["coordinator", "feature", "performance"]),
        baseRef: z.string().optional().describe("Base git ref (default main)"),
        builderA: z.string().describe("Model ID for Builder A"),
        builderB: z.string().describe("Model ID for Builder B"),
        reviewer1: z.string().describe("Model ID for Reviewer 1"),
        reviewer2: z.string().describe("Model ID for Reviewer 2"),
        briefText: z.string().describe("Task specification given identically to both blind builders"),
      },
      annotations: WRITE_LOCAL,
    },
    async (args) => {
      const manifest = initTask({
        repoDir: args.repo,
        taskId: args.taskId,
        engine: args.engine,
        baseRef: args.baseRef ?? "main",
        briefText: args.briefText,
        seats: {
          builderA: args.builderA,
          builderB: args.builderB,
          reviewer1: args.reviewer1,
          reviewer2: args.reviewer2,
        },
      });
      store.addRepo(args.repo);
      return {
        content: [
          {
            type: "text" as const,
            text: `Initialized blind 2x2 task "${manifest.taskId}" (${manifest.engine}) at base ${manifest.baseSha.slice(0, 10)}. Worktrees: ${manifest.wall.alphaWorktree} and ${manifest.wall.betaWorktree}.`,
          },
        ],
        structuredContent: manifest as unknown as Record<string, unknown>,
      };
    },
  );

  // 4. Model tool: enqueue an admitted task
  server.registerTool(
    "factory_enqueue",
    {
      title: "Enqueue Admitted Task",
      description:
        "Verify a dual-reviewer admission ticket and append its commit to the cross-OS merge queue.",
      inputSchema: {
        repo: z.string().describe("Absolute path to git repository"),
        admissionPath: z.string().describe("Path to admission.json produced by task-pipeline.mjs"),
      },
      annotations: WRITE_LOCAL,
    },
    async (args) => {
      const item = enqueueCommit({ repoDir: args.repo, admissionPath: args.admissionPath });
      store.addRepo(args.repo);
      return {
        content: [
          {
            type: "text" as const,
            text: `Queued verified task from ${args.admissionPath} into merge queue for ${args.repo}.`,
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
      description: "Register and select a local repository in pstack Factory.",
      inputSchema: { repo: z.string() },
      annotations: WRITE_LOCAL,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      store.addRepo(args.repo);
      const payload = buildPayload(store, { repo: args.repo });
      return {
        content: [{ type: "text" as const, text: `Added ${args.repo}` }],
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
    "app_init_queue",
    {
      title: "App: Init Queue",
      description: "Initialize merge queue state in the active repository.",
      inputSchema: { repo: z.string() },
      annotations: WRITE_LOCAL,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      initQueue({ repoDir: args.repo });
      const payload = buildPayload(store, { repo: args.repo, tab: "queue" });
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
      },
      annotations: WRITE_LOCAL,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const result = store.installTemplates(args.repo, {
        prePushHook: args.prePushHook,
        matrixWorkflow: args.matrixWorkflow,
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
    "app_enqueue_task",
    {
      title: "App: Enqueue Admitted Task",
      description: "Enqueue an admitted task from the UI into the merge queue.",
      inputSchema: { repo: z.string(), taskId: z.string() },
      annotations: WRITE_LOCAL,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const admissionPath = join(
        resolve(args.repo),
        ".pstack-factory",
        "tasks",
        args.taskId,
        "admission.json",
      );
      enqueueCommit({ repoDir: args.repo, admissionPath });
      const payload = buildPayload(store, { repo: args.repo, tab: "queue" });
      return {
        content: [{ type: "text" as const, text: `Enqueued ${args.taskId}` }],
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
