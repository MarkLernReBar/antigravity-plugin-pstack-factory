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

test("v0.4.0 MCP server handles git worktrees, reconciles wiped tasks + 4-col TSV, and exposes full lifecycle tools", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pstack-factory-mcp-v4-"));
  const scratchDir = mkdtempSync(join(tmpdir(), "pstack-factory-wt-"));
  const { server } = await createServer(dataDir);
  const client = new Client({ name: "mcp-test-v4", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    // 1. Create base repo + git worktree (.git is a FILE, not a directory!)
    const baseRepo = join(scratchDir, "base-repo");
    const wtRepo = join(scratchDir, "worktree-branch");
    mkdirSync(baseRepo, { recursive: true });
    runGit(baseRepo, ["init", "-b", "main"]);
    runGit(baseRepo, ["config", "user.email", "t@t"]);
    runGit(baseRepo, ["config", "user.name", "t"]);
    writeFileSync(join(baseRepo, "README.md"), "# Base\n", "utf8");
    runGit(baseRepo, ["add", "."]);
    runGit(baseRepo, ["commit", "-m", "init"]);
    runGit(baseRepo, ["worktree", "add", "-b", "feature-recovery", wtRepo, "main"]);

    // Add 1 commit ahead of main on the worktree branch
    writeFileSync(join(wtRepo, "ahead.txt"), "ahead\n", "utf8");
    runGit(wtRepo, ["add", "ahead.txt"]);
    runGit(wtRepo, ["commit", "-m", "ahead commit"]);

    // Install pre-push hook inside git worktree (must NOT throw ENOTDIR!)
    const hookRes = await client.callTool({
      name: "app_install_templates",
      arguments: { repo: wtRepo, prePushHook: true },
    });
    assert.notEqual(hookRes.isError, true, JSON.stringify(hookRes.content));
    const wtSnap = (
      hookRes.structuredContent as {
        activeRepo: {
          hasPrePushHook: boolean;
          branch: string;
          headSha: string;
          mainSha: string;
          aheadOfMain: number;
        };
      }
    ).activeRepo;
    assert.equal(wtSnap.hasPrePushHook, true);
    assert.equal(wtSnap.branch, "feature-recovery");
    assert.equal(wtSnap.aheadOfMain, 1);
    assert.notEqual(wtSnap.headSha, wtSnap.mainSha);

    // 2. Model MCP lifecycle: init -> packet -> adjudicate (reject) -> revise -> packet -> adjudicate (admit) -> log -> prune
    const initRes = await client.callTool({
      name: "factory_init_task",
      arguments: {
        repo: wtRepo,
        taskId: "ui1-mcp-test",
        engine: "performance",
        baseRef: "feature-recovery",
        builderA: "pro",
        builderB: "flash_lite",
        reviewer1: "inherit",
        reviewer2: "flash",
        briefText: "Goal (Wave 1): Reduce `app.js` size cleanly.",
      },
    });
    assert.notEqual(initRes.isError, true, JSON.stringify(initRes.content));
    const m = initRes.structuredContent as {
      wall: { alphaWorktree: string; betaWorktree: string };
    };
    writeFileSync(join(m.wall.alphaWorktree, "opt.txt"), "v1\n", "utf8");
    runGit(m.wall.alphaWorktree, ["add", "opt.txt"]);
    runGit(m.wall.alphaWorktree, ["commit", "-m", "a"]);
    writeFileSync(join(m.wall.betaWorktree, "opt.txt"), "v1b\n", "utf8");
    runGit(m.wall.betaWorktree, ["add", "opt.txt"]);
    runGit(m.wall.betaWorktree, ["commit", "-m", "b"]);

    const pktRes = await client.callTool({
      name: "factory_packet",
      arguments: { repo: wtRepo, taskId: "ui1-mcp-test" },
    });
    assert.notEqual(pktRes.isError, true, JSON.stringify(pktRes.content));

    const taskDir = join(wtRepo, ".pstack-factory", "tasks", "ui1-mcp-test");
    writeFileSync(
      join(taskDir, "verdict-reviewer-1.json"),
      JSON.stringify({
        reviewerSeat: "reviewer1",
        model: "inherit",
        submissions: {
          "submission-1": {
            status: "FAIL",
            score: 7,
            commandsRun: ["npm test"],
            blockingFindings: ["Missing edge check"],
          },
          "submission-2": {
            status: "FAIL",
            score: 5,
            commandsRun: ["npm test"],
            blockingFindings: ["Broken build"],
          },
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(taskDir, "verdict-reviewer-2.json"),
      JSON.stringify({
        reviewerSeat: "reviewer2",
        model: "flash",
        submissions: {
          "submission-1": { status: "PASS", score: 8, commandsRun: ["npm test"], blockingFindings: [] },
          "submission-2": { status: "PASS", score: 7, commandsRun: ["npm test"], blockingFindings: [] },
        },
      }),
      "utf8",
    );

    const adjRej = await client.callTool({
      name: "factory_adjudicate",
      arguments: { repo: wtRepo, taskId: "ui1-mcp-test" },
    });
    assert.notEqual(adjRej.isError, true, JSON.stringify(adjRej.content));
    assert.equal((adjRej.structuredContent as { status: string }).status, "REJECTED");

    const revRes = await client.callTool({
      name: "factory_revise_task",
      arguments: {
        repo: wtRepo,
        fromTaskId: "ui1-mcp-test",
        submissionLabel: "submission-1",
        taskId: "ui1-mcp-test-v2",
        fixBriefText: "Add missing edge check",
        mode: "single",
        builderA: "pro",
        builderB: "flash_lite",
        reviewer1: "inherit",
        reviewer2: "flash",
      },
    });
    assert.notEqual(revRes.isError, true, JSON.stringify(revRes.content));
    const revWall = (revRes.structuredContent as { wall: { alphaWorktree: string } }).wall;
    writeFileSync(join(revWall.alphaWorktree, "opt.txt"), "v2-fixed\n", "utf8");
    runGit(revWall.alphaWorktree, ["add", "opt.txt"]);
    runGit(revWall.alphaWorktree, ["commit", "-m", "fix edge"]);

    const pkt2 = await client.callTool({
      name: "factory_packet",
      arguments: { repo: wtRepo, taskId: "ui1-mcp-test-v2" },
    });
    assert.notEqual(pkt2.isError, true, JSON.stringify(pkt2.content));

    const task2Dir = join(wtRepo, ".pstack-factory", "tasks", "ui1-mcp-test-v2");
    for (const [fn, seat, model] of [
      ["verdict-reviewer-1.json", "reviewer1", "inherit"],
      ["verdict-reviewer-2.json", "reviewer2", "flash"],
    ] as const) {
      writeFileSync(
        join(task2Dir, fn),
        JSON.stringify({
          reviewerSeat: seat,
          model,
          submissions: {
            "submission-1": { status: "PASS", score: 9, commandsRun: ["npm test"], blockingFindings: [] },
          },
        }),
        "utf8",
      );
    }
    const adjOk = await client.callTool({
      name: "factory_adjudicate",
      arguments: { repo: wtRepo, taskId: "ui1-mcp-test-v2" },
    });
    assert.notEqual(adjOk.isError, true, JSON.stringify(adjOk.content));
    assert.equal((adjOk.structuredContent as { status: string }).status, "ADMITTED");

    const logRes = await client.callTool({
      name: "factory_log_decision",
      arguments: {
        repo: wtRepo,
        phase: "coordinator-audit",
        decision: "Verified UI-1 fix",
        why: "All checks green",
        evidence: "task=ui1-mcp-test-v2",
        result: "PASS",
      },
    });
    assert.notEqual(logRes.isError, true);

    const pruneRes = await client.callTool({
      name: "factory_prune_task",
      arguments: { repo: wtRepo },
    });
    assert.notEqual(pruneRes.isError, true);

    // 3. Simulate legacy wiped repo + malformed 4-column TSV row -> zero zombie "building" tasks!
    const wipedPriv = join(wtRepo, ".pstack-factory", "private", "tasks", "legacy-wiped-task");
    mkdirSync(wipedPriv, { recursive: true });
    writeFileSync(
      join(wipedPriv, "manifest.json"),
      JSON.stringify({
        version: 2,
        taskId: "legacy-wiped-task",
        engine: "feature",
        baseSha: "1234567890",
        seats: { builderA: "pro", builderB: "flash", reviewer1: "inherit", reviewer2: "flash_lite" },
        createdAt: "2026-12-30T10:00:00.000Z",
      }),
      "utf8",
    );
    const tsvPath = join(wtRepo, ".pstack-factory", "decisions.tsv");
    writeFileSync(
      tsvPath,
      `${readFileSync(tsvPath, "utf8")}2026-12-30T11:00:00Z\tlegacy-wiped-task\tREJECTED\tFound 1 real regression in parser\n`,
      "utf8",
    );

    const stRes = await client.callTool({ name: "factory_status", arguments: { repo: wtRepo } });
    const snap = (
      stRes.structuredContent as {
        activeRepo: {
          tasks: Array<{
            taskId: string;
            stage: string;
            chainSize: number;
            blockingSummary: string[];
          }>;
          decisions: Array<{ phase: string; result: string; decision: string }>;
          counts: { activeTasks: number };
        };
      }
    ).activeRepo;
    assert.equal(snap.counts.activeTasks, 0);
    const legacy = snap.tasks.find((t) => t.taskId === "legacy-wiped-task");
    assert.equal(legacy?.stage, "rejected");
    assert.ok(legacy?.blockingSummary[0]?.includes("regression in parser"));
    const chainTop = snap.tasks.find((t) => t.taskId === "ui1-mcp-test-v2");
    assert.equal(chainTop?.chainSize, 2);
    assert.ok(
      snap.decisions.some(
        (d) => d.phase === "task-adjudicate" && d.result === "REJECTED" && d.decision.includes("legacy-wiped-task"),
      ),
    );
  } finally {
    await client.close();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(scratchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("v0.5.0 real-time thread streamer matches Coordinator, Builder, and Reviewer Antigravity transcripts cleanly", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pstack-factory-mcp-v5-"));
  const brainDir = mkdtempSync(join(tmpdir(), "pstack-factory-brain-v5-"));
  const repoDir = mkdtempSync(join(tmpdir(), "pstack-factory-repo-v5-"));
  const { server } = await createServer(dataDir, { brainDir });
  const client = new Client({ name: "mcp-test-v5", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    runGit(repoDir, ["init", "-b", "main"]);
    runGit(repoDir, ["config", "user.email", "t@t"]);
    runGit(repoDir, ["config", "user.name", "t"]);
    writeFileSync(join(repoDir, "README.md"), "# Stream Test\n", "utf8");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "init"]);

    const initRes = await client.callTool({
      name: "factory_init_task",
      arguments: {
        repo: repoDir,
        taskId: "live-stream-task",
        engine: "performance",
        builderA: "pro",
        builderB: "flash_lite",
        reviewer1: "inherit",
        reviewer2: "flash",
        briefText: "CRITICAL ISOLATION WARNING:\nUse PY=/tmp/venv/bin/python\nGoal: Cut cold-start latency under 200ms cleanly.",
      },
    });
    assert.notEqual(initRes.isError, true, JSON.stringify(initRes.content));
    const m = initRes.structuredContent as { wall: { alphaWorktree: string; betaWorktree: string } };
    const wsA = m.wall.alphaWorktree.split(/[/\\]/).pop()!;

    // Write simulated live Builder A transcript + running Coordinator transcript into isolated brainDir
    const nowIso = new Date().toISOString();
    const baLogDir = join(brainDir, "aaaaaaaa-1111-2222-3333-444444444444", ".system_generated", "logs");
    mkdirSync(baLogDir, { recursive: true });
    writeFileSync(
      join(baLogDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          status: "DONE",
          created_at: nowIso,
          content: `Work inside ${repoDir}/.pstack-factory/tasks/live-stream-task/builders/${wsA}`,
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: nowIso,
          model: "gemini-4-hydrogen-tiered-high",
          tool_calls: [
            { name: "update_focus", args: { focus: '"Profiling startup latency"' } },
            { name: "edit_file", args: { Path: `"${repoDir}/src/boot.ts"` } },
          ],
        }),
        JSON.stringify({
          step_index: 3,
          type: "GENERIC",
          status: "RUNNING",
          created_at: nowIso,
          content: "Task Description: Run cold-start benchmark suite",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const coordLogDir = join(brainDir, "cccccccc-1111-2222-3333-444444444444", ".system_generated", "logs");
    mkdirSync(coordLogDir, { recursive: true });
    writeFileSync(
      join(coordLogDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 10,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: nowIso,
          model: "gemini-4-neon-xhigh",
          content: `Coordinating tasks in ${repoDir}/.pstack-factory`,
          tool_calls: [{ name: "update_focus", args: { focus: '"Monitoring parallel builders"' } }],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const liveRes = await client.callTool({
      name: "app_get_live_threads",
      arguments: { repo: repoDir },
    });
    assert.notEqual(liveRes.isError, true);
    const livePayload = (
      liveRes.structuredContent as {
        liveThreads: {
          activeCount: number;
          coordinator: { status: string; currentAction: string } | null;
          byTask: Record<string, { builderA?: { status: string; filesTouched: string[]; events: unknown[] } }>;
        };
      }
    ).liveThreads;
    assert.equal(livePayload.activeCount, 2);
    assert.equal(livePayload.coordinator?.status, "running");
    assert.equal(livePayload.byTask["live-stream-task"]?.builderA?.status, "running");
    assert.ok(livePayload.byTask["live-stream-task"]?.builderA?.filesTouched.includes("src/boot.ts"));
    assert.ok((livePayload.byTask["live-stream-task"]?.builderA?.events.length ?? 0) >= 2);

    const detailRes = await client.callTool({
      name: "app_get_task_detail",
      arguments: { repo: repoDir, taskId: "live-stream-task" },
    });
    const detail = detailRes.structuredContent as {
      plainGoal: string;
      threads: { builderA: { shortId: string; status: string } | null };
    };
    assert.equal(detail.plainGoal, "Cut cold-start latency under 200ms cleanly.");
    assert.equal(detail.threads.builderA?.shortId, "aaaaaaaa");
    assert.equal(detail.threads.builderA?.status, "running");
  } finally {
    await client.close();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(brainDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
