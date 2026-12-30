import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { appendDecisionRow, runGit } from "../scripts/common.mjs";
import { createServer } from "../src/mcp-server.js";

const TEST_KEY_DIR = mkdtempSync(join(tmpdir(), "pstack-factory-mcp-key-"));
process.env.PSTACK_FACTORY_SIGNING_KEY_FILE = join(TEST_KEY_DIR, "signing.key");

test.after(() => {
  rmSync(TEST_KEY_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
});

test("MCP App server exposes UI resource, runs live demo sandbox, and enforces security and UX invariants", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pstack-factory-mcp-"));
  const scratchDir = mkdtempSync(join(tmpdir(), "pstack-factory-mcp-repos-"));
  const { server } = await createServer(dataDir);
  const client = new Client({ name: "mcp-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. UI resource & entrypoints
    const res = await client.readResource({ uri: "ui://pstack-factory/app.html" });
    assert.equal(res.contents.length, 1);
    const first = res.contents[0] as { mimeType?: string; text?: string };
    assert.equal(first.mimeType, "text/html;profile=mcp-app");
    assert.ok((first.text ?? "").includes('<div id="root"></div>'));

    const { tools } = await client.listTools();
    const openTool = tools.find((t) => t.name === "factory_open") as
      | { _meta?: Record<string, unknown> }
      | undefined;
    assert.ok(openTool);
    const agyMeta = openTool._meta?.["com.google.antigravity/ui"] as
      | { entrypoints?: Array<{ type: string }> }
      | undefined;
    const types = (agyMeta?.entrypoints ?? []).map((e) => e.type);
    assert.ok(types.includes("aux_pane"));
    assert.ok(types.includes("global"));

    // 2. Demo sandbox creates full live pipeline state
    const demoRes = await client.callTool({ name: "app_create_demo", arguments: {} });
    assert.notEqual(demoRes.isError, true, JSON.stringify(demoRes.content));
    const demoSc = demoRes.structuredContent as {
      demoSandboxExists?: boolean;
      activeRepo?: {
        path: string;
        mainVerifiedByReceipt: boolean;
        principles: unknown[];
        goals: unknown[];
        tasks: Array<{ taskId: string; title: string; summary: string }>;
        skillAbRuns: Array<{ runId: string; breakdown: Array<{ taskId: string; rationale: string }> }>;
        counts: {
          landedCommits: number;
          evictedCommits: number;
          pendingQueue: number;
          shippedSkills: number;
          droppedSkills: number;
        };
      };
    };
    assert.equal(demoSc.demoSandboxExists, true);
    assert.ok(demoSc.activeRepo);
    assert.equal(demoSc.activeRepo.mainVerifiedByReceipt, true);
    assert.equal(demoSc.activeRepo.principles.length, 3);
    assert.equal(demoSc.activeRepo.goals.length, 3);
    assert.equal(demoSc.activeRepo.tasks.length, 4);
    assert.ok(demoSc.activeRepo.tasks[0]!.title.length > 0);
    assert.ok(demoSc.activeRepo.tasks[0]!.summary.length > 0);
    assert.equal(demoSc.activeRepo.skillAbRuns.length, 2);
    assert.equal(demoSc.activeRepo.skillAbRuns[0]!.breakdown.length, 3);
    assert.equal(demoSc.activeRepo.counts.landedCommits, 2);
    assert.equal(demoSc.activeRepo.counts.evictedCommits, 1);
    assert.equal(demoSc.activeRepo.counts.pendingQueue, 1);

    // 3. Task detail inspection returns brief, diff preview, and verdicts
    const detailRes = await client.callTool({
      name: "app_get_task_detail",
      arguments: { repo: demoSc.activeRepo.path, taskId: "feat-cursor-paging" },
    });
    assert.notEqual(detailRes.isError, true);
    const detail = detailRes.structuredContent as {
      brief: string;
      submissions: Array<{ diffPreview: string }>;
      verdicts: { reviewer1: { model: string } | null };
    };
    assert.ok(detail.brief.includes("feat-cursor-paging"));
    assert.ok(detail.submissions.length >= 2);
    assert.ok(detail.submissions[0]!.diffPreview.includes("paging.mjs"));
    assert.ok(detail.verdicts.reviewer1?.model);

    // 4. Path traversal blocked on app_enqueue_task and app_get_task_detail
    const travEnqueue = await client.callTool({
      name: "app_enqueue_task",
      arguments: { repo: demoSc.activeRepo.path, taskId: "../../../outside-task" },
    });
    assert.equal(travEnqueue.isError, true);

    // 5. Non-git directory rejected on app_add_repo
    const nonGit = join(scratchDir, "not-git");
    mkdirSync(nonGit, { recursive: true });
    const badRepo = await client.callTool({ name: "app_add_repo", arguments: { repo: nonGit } });
    assert.equal(badRepo.isError, true);

    // 6. Real git repo: custom hook protected unless force=true, parsers handle variants, bootstrap works, init_task works, remove_repo works
    const realRepo = join(scratchDir, "real-repo");
    mkdirSync(realRepo, { recursive: true });
    runGit(realRepo, ["init", "-b", "master"]);
    runGit(realRepo, ["config", "user.email", "t@t"]);
    runGit(realRepo, ["config", "user.name", "t"]);
    writeFileSync(join(realRepo, "README.md"), "# Real\n", "utf8");
    runGit(realRepo, ["add", "."]);
    runGit(realRepo, ["commit", "-m", "init"]);

    const customHook = join(realRepo, ".git", "hooks", "pre-push");
    writeFileSync(customHook, "#!/bin/sh\necho CUSTOM\n", "utf8");

    const addOk = await client.callTool({ name: "app_add_repo", arguments: { repo: realRepo } });
    assert.notEqual(addOk.isError, true);
    const addedRepo = (addOk.structuredContent as { activeRepo?: { hasCustomPrePushHook: boolean } }).activeRepo;
    assert.equal(addedRepo?.hasCustomPrePushHook, true);

    // Without force, custom hook is preserved
    const hookBlock = await client.callTool({
      name: "app_install_templates",
      arguments: { repo: realRepo, prePushHook: true },
    });
    assert.equal(hookBlock.isError, true);
    assert.ok(readFileSync(customHook, "utf8").includes("CUSTOM"));

    // With force=true, hook is replaced
    const hookForce = await client.callTool({
      name: "app_install_templates",
      arguments: { repo: realRepo, prePushHook: true, force: true },
    });
    assert.notEqual(hookForce.isError, true);
    assert.ok(readFileSync(customHook, "utf8").includes("PSTACK_FACTORY_QUEUE_TICKET"));

    // Bootstrap missing judgment docs
    const bootRes = await client.callTool({
      name: "app_bootstrap_docs",
      arguments: { repo: realRepo, principles: true, goals: true },
    });
    assert.notEqual(bootRes.isError, true);
    assert.equal(existsSync(join(realRepo, "docs", "design-principles.md")), true);
    assert.equal(existsSync(join(realRepo, "docs", "project-goals.md")), true);

    // Parser variants: bold/dash DP headings, 10-col & 8-col goals with escaped pipe, formula-guarded TSV display
    writeFileSync(
      join(realRepo, "docs", "design-principles.md"),
      [
        "## DP-1: Standard",
        "- **Status:** confirmed",
        "## **DP-2:** Bold heading",
        "- **Status**: confirmed",
        "* **Scope:** api",
        "## DP-3 — Em-dash heading",
        "- **Status:** draft",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(realRepo, "docs", "project-goals.md"),
      [
        "## Core",
        "| ID | Type | Goal | Metric | Baseline | Target | Measurement | Kill | Extra | Status |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        "| G-10 | improve | Fast a \\| b | ms | 10 | 5 | bench | stop | note | met |",
        "",
        "## Slim",
        "| ID | Type | Goal | Metric | Baseline | Target | Status |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        "| G-7 | guardrail | Safe | err | 0 | 0 | met |",
      ].join("\n"),
      "utf8",
    );
    appendDecisionRow(join(realRepo, ".pstack-factory", "decisions.tsv"), {
      phase: "test",
      decision: "=FORMULA",
      why: "display check",
      evidence: "ev",
      result: "OK",
    });

    // Direct UI task scaffold on master-branch repo
    const initUi = await client.callTool({
      name: "app_init_task",
      arguments: {
        repo: realRepo,
        taskId: "ui-scaffold",
        engine: "feature",
        builderA: "m1",
        builderB: "m2",
        reviewer1: "m3",
        reviewer2: "m4",
        briefText: "Build feature X",
      },
    });
    assert.notEqual(initUi.isError, true, JSON.stringify(initUi.content));

    const statusRes = await client.callTool({ name: "factory_status", arguments: { repo: realRepo } });
    const parsedRepo = (
      statusRes.structuredContent as {
        activeRepo: {
          principles: Array<{ id: string; status: string; scope: string }>;
          goals: Array<{ id: string; goal: string; status: string }>;
          decisions: Array<{ decision: string }>;
          tasks: Array<{ taskId: string }>;
        };
      }
    ).activeRepo;
    assert.deepEqual(parsedRepo.principles.map((p) => p.id), ["DP-1", "DP-2", "DP-3"]);
    assert.equal(parsedRepo.principles[1]!.scope, "api");
    assert.equal(parsedRepo.goals.length, 2);
    assert.equal(parsedRepo.goals[0]!.goal, "Fast a | b");
    assert.equal(parsedRepo.goals[0]!.status, "met");
    assert.equal(parsedRepo.goals[1]!.id, "G-7");
    assert.equal(parsedRepo.goals[1]!.status, "met");
    assert.ok(parsedRepo.decisions.some((d) => d.decision === "=FORMULA"));
    assert.ok(parsedRepo.tasks.some((t) => t.taskId === "ui-scaffold"));

    // Detach repo via app_remove_repo
    const rmRes = await client.callTool({ name: "app_remove_repo", arguments: { repo: realRepo } });
    assert.notEqual(rmRes.isError, true);
    const remaining = (rmRes.structuredContent as { repos: Array<{ path: string }> }).repos;
    assert.equal(remaining.some((r) => r.path === realRepo), false);

    // Seat validation & inflected blinding check
    const badSeat = await client.callTool({
      name: "app_validate_seats",
      arguments: { builderA: "m1", builderB: "M1", reviewer1: "m3", reviewer2: "m4" },
    });
    assert.equal((badSeat.structuredContent as { ok: boolean }).ok, false);

    const leakCheck = await client.callTool({
      name: "app_check_blinding",
      arguments: { text: "Evaluating and testing scoring" },
    });
    assert.equal((leakCheck.structuredContent as { ok: boolean }).ok, false);
  } finally {
    await client.close();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(scratchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
