import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import type {
  ActiveRepoSnapshot,
  EngineKind,
  FactoryOpenPayload,
  FactoryTab,
  LiveThreadSnapshot,
  PstackHealth,
  RepoEntry,
  TaskDetailPayload,
  ThreadRole,
} from "./core/types.js";
import { PipelineDiagram } from "./ui/PipelineDiagram.js";
import { QueuePanel, SkillsPanel, TasksPanel, TrailPanel } from "./ui/Panels.js";
import { TaskStoryView } from "./ui/TaskStoryView.js";
import {
  buildOverviewHighlights,
  buildOverviewStatus,
  cleanPreviewText,
  formatShortTime,
} from "./ui/humanize.js";
import "./ui/theme.css";

const TABS: Array<{ id: FactoryTab; label: string; shortLabel: string; keyHint: string }> = [
  { id: "pipeline", label: "Overview", shortLabel: "Overview", keyHint: "1" },
  { id: "tasks", label: "Reviews", shortLabel: "Reviews", keyHint: "2" },
  { id: "queue", label: "Release Queue", shortLabel: "Queue", keyHint: "3" },
  { id: "skills", label: "Rules & Tests", shortLabel: "Rules", keyHint: "4" },
  { id: "trail", label: "Activity", shortLabel: "Activity", keyHint: "5" },
];

function structuredOf(result: unknown): Record<string, unknown> | null {
  if (!result || typeof result !== "object") return null;
  const sc = (result as { structuredContent?: unknown }).structuredContent;
  return sc && typeof sc === "object" ? (sc as Record<string, unknown>) : null;
}

function errorTextOf(result: { content?: unknown }): string {
  if (!Array.isArray(result.content)) return "Tool failed";
  const text = result.content
    .map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : ""))
    .filter(Boolean)
    .join(" ");
  return text || "Tool failed";
}

function FactoryMark() {
  return (
    <svg className="pf-mark" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <line x1="2.5" y1="5" x2="7.5" y2="5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <line x1="2.5" y1="10" x2="10.5" y2="10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <line x1="2.5" y1="15" x2="7.5" y2="15" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M7.5 5 C10 5, 10 10, 12 10 M7.5 15 C10 15, 10 10, 12 10" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <rect x="12" y="7" width="5.5" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

function PstackFactoryApp() {
  const appRef = useRef<App | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const gotToolPayloadRef = useRef(false);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const [connected, setConnected] = useState(false);
  const [canMessage, setCanMessage] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [tab, setTab] = useState<FactoryTab>("pipeline");
  const [showDiagram, setShowDiagram] = useState(true);
  const [storyTaskId, setStoryTaskId] = useState<string | null>(null);
  const [storyDetail, setStoryDetail] = useState<TaskDetailPayload | null>(null);
  const [storyLoading, setStoryLoading] = useState(false);

  const [pstackHealth, setPstackHealth] = useState<PstackHealth>({
    ok: true,
    checkedFactorySkills: 4,
    checkedPstackSkills: 22,
    threeNewSkillsPresent: {
      designPrinciples: true,
      projectGoals: true,
      empiricalResearch: true,
    },
    errors: [],
  });
  const [demoSandboxExists, setDemoSandboxExists] = useState(false);
  const [repos, setRepos] = useState<RepoEntry[]>([]);
  const [activeRepo, setActiveRepo] = useState<ActiveRepoSnapshot | null>(null);

  const [addRepoOpen, setAddRepoOpen] = useState(false);
  const [repoInput, setRepoInput] = useState("");
  const [confirmSandboxReset, setConfirmSandboxReset] = useState(false);
  const [copyFallback, setCopyFallback] = useState<{ label: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const clearNoticeTimer = useCallback(() => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
  }, []);

  const showNotice = useCallback(
    (msg: string) => {
      setError(null);
      setNotice(msg);
      clearNoticeTimer();
      noticeTimerRef.current = window.setTimeout(() => setNotice(null), 3200);
    },
    [clearNoticeTimer],
  );

  const showError = useCallback(
    (msg: string) => {
      clearNoticeTimer();
      setNotice(null);
      setError(msg);
    },
    [clearNoticeTimer],
  );

  const selectTab = useCallback(
    (next: FactoryTab) => {
      setTab(next);
      setStoryTaskId(null);
      if (mainRef.current) mainRef.current.scrollTop = 0;
      clearNoticeTimer();
      setNotice(null);
      setConfirmSandboxReset(false);
    },
    [clearNoticeTimer],
  );

  const applyPayload = useCallback(
    (raw: Record<string, unknown> | null, preserveTab = false) => {
      if (!raw || raw.view !== "factory") return;
      const payload = raw as unknown as FactoryOpenPayload;
      gotToolPayloadRef.current = true;
      setPstackHealth(payload.pstackHealth);
      setDemoSandboxExists(Boolean(payload.demoSandboxExists));
      setRepos(payload.repos ?? []);
      setActiveRepo(payload.activeRepo ?? null);
      setLastSyncedAt(new Date().toISOString());
      if (!preserveTab && payload.initialTab) {
        setTab(payload.initialTab);
      }
    },
    [],
  );

  const callTool = useCallback(async (name: string, args: Record<string, unknown> = {}) => {
    const app = appRef.current;
    if (!app) throw new Error("App not connected");
    const res = await app.callServerTool({ name, arguments: args });
    if (res.isError) throw new Error(errorTextOf(res));
    return structuredOf(res);
  }, []);

  const refresh = useCallback(
    async (repoPath?: string) => {
      setBusy(true);
      try {
        const data = await callTool("app_get_state", {
          ...(repoPath ? { repo: repoPath } : {}),
          tab,
        });
        applyPayload(data);
      } catch (err) {
        showError((err as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [applyPayload, callTool, showError, tab],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const idx = Number(e.key) - 1;
      if (idx >= 0 && idx < TABS.length) {
        selectTab(TABS[idx]!.id);
      } else if ((e.key === "r" || e.key === "R") && !busy) {
        void refresh(activeRepo?.path);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeRepo?.path, busy, refresh, selectTab]);

  const openTaskStory = useCallback(
    async (taskId: string) => {
      if (!activeRepo) return;
      setStoryTaskId(taskId);
      setStoryLoading(true);
      if (mainRef.current) mainRef.current.scrollTop = 0;
      try {
        const data = await callTool("app_get_task_detail", { repo: activeRepo.path, taskId });
        setStoryDetail(data as unknown as TaskDetailPayload);
      } catch (err) {
        showError((err as Error).message);
      } finally {
        setStoryLoading(false);
      }
    },
    [activeRepo, callTool, showError],
  );

  // Fast real-time thread streaming poll (2s when active / watching task story, 8s otherwise)
  useEffect(() => {
    if (!connected || !activeRepo?.path) return;
    const isLive =
      activeRepo.counts.activeTasks > 0 ||
      (activeRepo.liveThreads?.activeCount ?? 0) > 0 ||
      Boolean(storyTaskId);
    const threadIntervalMs = isLive ? 2000 : 8000;
    const threadTimer = window.setInterval(async () => {
      if (document.hidden || busy) return;
      try {
        const data = await callTool("app_get_live_threads", { repo: activeRepo.path });
        const nextThreads = data?.liveThreads as ActiveRepoSnapshot["liveThreads"] | undefined;
        if (nextThreads) {
          setActiveRepo((prev) => (prev ? { ...prev, liveThreads: nextThreads } : prev));
          setLastSyncedAt(new Date().toISOString());
        }
        if (storyTaskId) {
          const detailData = await callTool("app_get_task_detail", {
            repo: activeRepo.path,
            taskId: storyTaskId,
          });
          if (detailData) setStoryDetail(detailData as unknown as TaskDetailPayload);
        }
      } catch {
        // Silent background stream error.
      }
    }, threadIntervalMs);

    // Full snapshot reconciliation poll (6s when active, 25s when idle)
    const stateIntervalMs = isLive ? 6000 : 25000;
    const stateTimer = window.setInterval(async () => {
      if (document.hidden || busy) return;
      try {
        const data = await callTool("app_get_state", { repo: activeRepo.path, tab });
        applyPayload(data, true);
      } catch {
        // Silent background poll failure; manual refresh remains available.
      }
    }, stateIntervalMs);

    return () => {
      window.clearInterval(threadTimer);
      window.clearInterval(stateTimer);
    };
  }, [
    activeRepo?.counts.activeTasks,
    activeRepo?.liveThreads?.activeCount,
    activeRepo?.path,
    applyPayload,
    busy,
    callTool,
    connected,
    storyTaskId,
    tab,
  ]);

  useEffect(() => {
    gotToolPayloadRef.current = false;
    const app = new App({ name: "pstack-factory", version: "0.5.0" }, {});
    appRef.current = app;

    app.ontoolresult = (result) => {
      applyPayload(structuredOf(result));
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) {
        const next = ctx.theme === "dark" ? "dark" : "light";
        setTheme(next);
        applyDocumentTheme(ctx.theme);
        document.documentElement.dataset.theme = next;
      }
      if (ctx.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
    };

    void (async () => {
      try {
        await app.connect();
        setConnected(true);
        const caps = app.getHostCapabilities();
        setCanMessage(Boolean(caps?.message));
        const ctx = app.getHostContext();
        if (ctx?.theme) {
          const next = ctx.theme === "dark" ? "dark" : "light";
          setTheme(next);
          applyDocumentTheme(ctx.theme);
          document.documentElement.dataset.theme = next;
        }
        if (ctx?.styles?.variables) {
          applyHostStyleVariables(ctx.styles.variables);
        }
        window.setTimeout(async () => {
          if (!gotToolPayloadRef.current) {
            try {
              const res = await app.callServerTool({ name: "app_get_state", arguments: {} });
              if (!res.isError) applyPayload(structuredOf(res));
            } catch {
              // Ignore startup race.
            }
          }
        }, 120);
      } catch (err) {
        showError((err as Error).message);
      }
    })();

    return () => {
      clearNoticeTimer();
    };
  }, [applyPayload, clearNoticeTimer, showError]);

  const copyText = useCallback(
    async (text: string, label: string) => {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          setCopyFallback(null);
          showNotice(`Copied (${label})`);
          return;
        }
      } catch {
        // Fall through to selectable bar.
      }
      setCopyFallback({ label, text });
    },
    [showNotice],
  );

  const dispatchPrompt = useCallback(
    async (prompt: string, label: string) => {
      const app = appRef.current;
      if (app && canMessage) {
        try {
          await app.sendMessage({
            role: "user",
            content: [{ type: "text", text: prompt }],
          });
          setCopyFallback(null);
          showNotice(label);
          return;
        } catch {
          // Fall back to clipboard or selectable bar.
        }
      }
      await copyText(prompt, label);
    },
    [canMessage, copyText, showNotice],
  );

  const openFileInHost = useCallback(async (absPath: string) => {
    const app = appRef.current;
    if (!app) return;
    try {
      const uri = `file://${absPath}`;
      const auxApp = app as unknown as {
        request: (
          req: { method: string; params: Record<string, unknown> },
          schema: z.ZodTypeAny,
        ) => Promise<{ isError?: boolean }>;
      };
      const res = await auxApp.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: { tabType: "fileView", uri },
        },
        z.object({ isError: z.boolean().optional() }).passthrough(),
      );
      if (res?.isError) {
        setCopyFallback({ label: "File path", text: absPath });
      }
    } catch {
      setCopyFallback({ label: "File path", text: absPath });
    }
  }, []);

  const handleAddRepo = async () => {
    const trimmed = repoInput.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      const data = await callTool("app_add_repo", { repo: trimmed });
      applyPayload(data);
      setRepoInput("");
      setAddRepoOpen(false);
      showNotice(`Attached ${trimmed}`);
    } catch (err) {
      showError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveRepo = async () => {
    if (!activeRepo) return;
    const removedName = activeRepo.name;
    setBusy(true);
    try {
      const data = await callTool("app_remove_repo", { repo: activeRepo.path });
      applyPayload(data);
      showNotice(`Detached ${removedName}.`);
    } catch (err) {
      showError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const executeCreateDemo = async () => {
    setBusy(true);
    setConfirmSandboxReset(false);
    try {
      const data = await callTool("app_create_demo", {});
      applyPayload(data);
      showNotice("Loaded demo project with 4 reviewed tasks, 1 blocked Windows failure, and 2 rule tests.");
    } catch (err) {
      showError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleSandboxClick = () => {
    if (demoSandboxExists) {
      setConfirmSandboxReset((v) => !v);
      return;
    }
    void executeCreateDemo();
  };

  const handleInitTask = async (params: {
    taskId: string;
    engine: EngineKind;
    builderA: string;
    builderB: string;
    reviewer1: string;
    reviewer2: string;
    briefText: string;
  }) => {
    if (!activeRepo) return false;
    setBusy(true);
    try {
      const data = await callTool("app_init_task", {
        repo: activeRepo.path,
        ...params,
      });
      applyPayload(data);
      showNotice(`Prepared isolated workspaces for ${params.taskId}.`);
      return true;
    } catch (err) {
      showError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleInspectTask = async (taskId: string): Promise<TaskDetailPayload | null> => {
    if (!activeRepo) return null;
    try {
      const data = await callTool("app_get_task_detail", { repo: activeRepo.path, taskId });
      return data as unknown as TaskDetailPayload;
    } catch (err) {
      showError((err as Error).message);
      return null;
    }
  };

  const handleEnqueueTask = async (taskId: string) => {
    if (!activeRepo) return;
    setBusy(true);
    try {
      const data = await callTool("app_enqueue_task", { repo: activeRepo.path, taskId });
      applyPayload(data);
      showNotice(`Added ${taskId} to the release queue.`);
    } catch (err) {
      showError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleInitQueue = async () => {
    if (!activeRepo) return;
    setBusy(true);
    try {
      const data = await callTool("app_init_queue", { repo: activeRepo.path });
      applyPayload(data);
      showNotice("Release queue is ready.");
    } catch (err) {
      showError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleInstallTemplates = async (opts: {
    prePushHook?: boolean;
    matrixWorkflow?: boolean;
    force?: boolean;
  }) => {
    if (!activeRepo) return;
    setBusy(true);
    try {
      const data = await callTool("app_install_templates", { repo: activeRepo.path, ...opts });
      applyPayload(data);
      showNotice("Installed repository protection.");
    } catch (err) {
      showError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleBootstrapDocs = async (opts: { principles?: boolean; goals?: boolean }) => {
    if (!activeRepo) return;
    setBusy(true);
    try {
      const data = await callTool("app_bootstrap_docs", { repo: activeRepo.path, ...opts });
      applyPayload(data);
      showNotice("Created starter project rules and goals.");
    } catch (err) {
      showError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleValidateSeats = async (seats: {
    builderA: string;
    builderB: string;
    reviewer1: string;
    reviewer2: string;
  }) => {
    const data = await callTool("app_validate_seats", seats);
    return {
      ok: Boolean(data?.ok),
      error: (data?.error as string | null) ?? null,
    };
  };

  const handleCheckBlinding = async (text: string) => {
    const data = await callTool("app_check_blinding", { text });
    return {
      ok: Boolean(data?.ok),
      leaks: (data?.leaks as Array<{ word: string; context: string }>) ?? [],
    };
  };

  const tabCount = (id: FactoryTab): string | null => {
    if (!activeRepo) return null;
    if (id === "tasks") return String(activeRepo.tasks.length);
    if (id === "queue") return `${activeRepo.counts.pendingQueue}/3`;
    if (id === "skills") return String(activeRepo.skillAbRuns.length);
    if (id === "trail") return String(activeRepo.decisions.length);
    return null;
  };

  const onTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (e.key === "ArrowRight") {
      e.preventDefault();
      const next = (idx + 1) % TABS.length;
      selectTab(TABS[next]!.id);
      tabRefs.current[next]?.focus();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      const prev = (idx - 1 + TABS.length) % TABS.length;
      selectTab(TABS[prev]!.id);
      tabRefs.current[prev]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      selectTab(TABS[0]!.id);
      tabRefs.current[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      const last = TABS.length - 1;
      selectTab(TABS[last]!.id);
      tabRefs.current[last]?.focus();
    }
  };

  const renderEmptyRepoCta = () => (
    <div className="pf-empty">
      <div style={{ fontWeight: 600 }}>No project attached yet</div>
      <div className="pf-muted">Attach a local git repository or load the sample demo project to see how it works.</div>
      <div className="pf-controls">
        <button className="pf-btn sm primary" disabled={busy} onClick={handleSandboxClick}>
          Try Sample Project
        </button>
        <button className="pf-btn sm" onClick={() => setAddRepoOpen(true)}>
          Attach Repo
        </button>
      </div>
    </div>
  );

  const overviewStatus = activeRepo ? buildOverviewStatus(activeRepo) : null;
  const overviewHighlights = activeRepo ? buildOverviewHighlights(activeRepo) : [];
  const activeStoryTask =
    activeRepo && storyTaskId
      ? activeRepo.tasks.find((t) => t.taskId === storyTaskId) ?? null
      : null;

  // Pick live / most recent AI threads to stream right on Overview
  const liveStreamCards: Array<{
    key: string;
    roleLabel: string;
    thread: LiveThreadSnapshot;
    taskTitle: string | null;
    taskId: string | null;
  }> = [];
  if (activeRepo?.liveThreads) {
    if (activeRepo.liveThreads.coordinator) {
      liveStreamCards.push({
        key: `coord-${activeRepo.liveThreads.coordinator.conversationId}`,
        roleLabel: "Coordinator",
        thread: activeRepo.liveThreads.coordinator,
        taskTitle: null,
        taskId: null,
      });
    }
    const taskTitleById = new Map(activeRepo.tasks.map((t) => [t.taskId, t.title]));
    const seatNames: Record<Exclude<ThreadRole, "coordinator">, string> = {
      builderA: "Builder A",
      builderB: "Builder B",
      reviewer1: "Reviewer 1",
      reviewer2: "Reviewer 2",
    };
    const subThreads: Array<{
      key: string;
      roleLabel: string;
      thread: LiveThreadSnapshot;
      taskTitle: string | null;
      taskId: string | null;
    }> = [];
    for (const [tid, bucket] of Object.entries(activeRepo.liveThreads.byTask)) {
      for (const seat of ["builderA", "builderB", "reviewer1", "reviewer2"] as const) {
        const th = bucket[seat];
        if (!th) continue;
        subThreads.push({
          key: `${tid}-${seat}-${th.conversationId}`,
          roleLabel: seatNames[seat],
          thread: th,
          taskTitle: taskTitleById.get(tid) ?? tid,
          taskId: tid,
        });
      }
    }
    subThreads.sort((a, b) => {
      if (a.thread.status === "running" && b.thread.status !== "running") return -1;
      if (b.thread.status === "running" && a.thread.status !== "running") return 1;
      return b.thread.lastActivityAt.localeCompare(a.thread.lastActivityAt);
    });
    liveStreamCards.push(...subThreads.slice(0, 4));
  }
  const missingSetup: Array<{ id: string; label: string; hint: string; action: () => void; btn: string }> = activeRepo
    ? [
        ...(!activeRepo.principlesFile
          ? [
              {
                id: "principles",
                label: "Add project principles",
                hint: "Guide design tradeoffs in docs/design-principles.md",
                action: () => void handleBootstrapDocs({ principles: true }),
                btn: "Create file",
              },
            ]
          : []),
        ...(!activeRepo.goalsFile
          ? [
              {
                id: "goals",
                label: "Add measurable goals",
                hint: "Define success metrics in docs/project-goals.md",
                action: () => void handleBootstrapDocs({ goals: true }),
                btn: "Create file",
              },
            ]
          : []),
        ...(!activeRepo.hasPrePushHook
          ? [
              {
                id: "hook",
                label: `Block direct pushes to ${activeRepo.queue.mainBranch}`,
                hint: "Require a 3-OS verified receipt before pushing",
                action: () => selectTab("queue"),
                btn: "Configure",
              },
            ]
          : []),
        ...(!activeRepo.hasMatrixWorkflow
          ? [
              {
                id: "workflow",
                label: "Add 3-OS GitHub Actions tests",
                hint: "Test every release batch on Linux, macOS, and Windows",
                action: () => void handleInstallTemplates({ matrixWorkflow: true }),
                btn: "Install",
              },
            ]
          : []),
      ]
    : [];

  return (
    <div className="pf-shell" data-theme={theme}>
      <header className="pf-header">
        <div className="pf-brand">
          <FactoryMark />
          <span className="pf-brand-title">pstack Factory</span>
          <span
            className={`pf-live-dot ${connected ? (activeRepo?.counts.activeTasks || activeRepo?.liveThreads?.activeCount ? "active" : "") : "idle"}`}
            title={
              connected
                ? activeRepo?.counts.activeTasks || activeRepo?.liveThreads?.activeCount
                  ? "Streaming live (2s)"
                  : "Connected"
                : "Connecting"
            }
          />
          <span className="pf-sep" />
          <span
            className="pf-mono pf-muted pf-branch-badge"
            title={
              activeRepo
                ? `${activeRepo.branch} @ ${activeRepo.headSha || activeRepo.mainSha}${
                    activeRepo.aheadOfMain > 0
                      ? ` (+${activeRepo.aheadOfMain} ahead of ${activeRepo.queue.mainBranch}@${activeRepo.mainSha})`
                      : ""
                  }`
                : undefined
            }
          >
            {activeRepo
              ? `${activeRepo.branch}@${activeRepo.headSha || activeRepo.mainSha}`
              : `${pstackHealth.checkedPstackSkills} skills ready`}
          </span>
          <button
            className="pf-btn sm ghost pf-refresh-compact"
            disabled={busy}
            onClick={() => void refresh(activeRepo?.path)}
            title="Refresh (R)"
            aria-label="Refresh"
          >
            ↻
          </button>
        </div>

        <div className="pf-controls">
          {repos.length > 0 && (
            <select
              className="pf-select pf-repo-select"
              aria-label="Active repository"
              value={activeRepo?.path ?? ""}
              onChange={(e) => void refresh(e.target.value)}
            >
              {repos.map((r) => (
                <option key={r.path} value={r.path}>
                  {r.name}{r.isDemo ? " · sample" : ""}
                </option>
              ))}
            </select>
          )}
          {activeRepo && (
            <button
              className="pf-btn sm ghost"
              disabled={busy}
              onClick={handleRemoveRepo}
              title={`Detach ${activeRepo.name} from list`}
            >
              Detach
            </button>
          )}
          <button className="pf-btn sm" onClick={() => setAddRepoOpen((v) => !v)}>
            + Repo
          </button>
          <button className="pf-btn sm" disabled={busy} onClick={handleSandboxClick}>
            Sandbox
          </button>
          <button
            className="pf-btn sm ghost pf-refresh-wide"
            disabled={busy}
            onClick={() => void refresh(activeRepo?.path)}
            title="Refresh (R)"
          >
            Refresh
          </button>
        </div>
      </header>

      {addRepoOpen && (
        <div className="pf-header" style={{ background: "var(--bg-surface)" }}>
          <input
            className="pf-input pf-mono"
            aria-label="Git repository path"
            style={{ flex: 1, minWidth: 160 }}
            placeholder="~/path/to/git/repo or /abs/path"
            value={repoInput}
            onChange={(e) => setRepoInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleAddRepo();
            }}
          />
          <button className="pf-btn sm primary" disabled={busy} onClick={handleAddRepo}>
            Attach
          </button>
        </div>
      )}

      {confirmSandboxReset && (
        <div className="pf-confirm-bar">
          <span>Reset sample sandbox? This wipes local files in demo-sandbox and recreates it.</span>
          <div className="pf-controls">
            <button className="pf-btn sm primary" disabled={busy} onClick={() => void executeCreateDemo()}>
              Confirm Reset
            </button>
            <button className="pf-btn sm ghost" onClick={() => setConfirmSandboxReset(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <nav className="pf-tabs" role="tablist" aria-label="pstack Factory views">
        <div className="pf-tab-list">
          {TABS.map((t, idx) => {
            const count = tabCount(t.id);
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                id={`pf-tab-${t.id}`}
                role="tab"
                aria-selected={active}
                aria-controls={`pf-panel-${t.id}`}
                tabIndex={active ? 0 : -1}
                className={`pf-tab ${active ? "active" : ""}`}
                onClick={() => selectTab(t.id)}
                onKeyDown={(e) => onTabKeyDown(e, idx)}
              >
                <span className="pf-tab-long">{t.label}</span>
                <span className="pf-tab-short">{t.shortLabel}</span>
                {count !== null && <span className="pf-tab-num">{count}</span>}
              </button>
            );
          })}
        </div>
      </nav>

      <main className="pf-main" ref={mainRef}>
        <div
          className="pf-container"
          key={tab}
          role="tabpanel"
          id={`pf-panel-${tab}`}
          aria-labelledby={`pf-tab-${tab}`}
        >
          {notice && (
            <div className="pf-toast" role="status">
              <span className="pf-toast-msg">{notice}</span>
              <button className="pf-btn sm ghost" onClick={() => setNotice(null)}>Dismiss</button>
            </div>
          )}
          {error && (
            <div className="pf-toast err" role="alert">
              <span className="pf-toast-msg">{error}</span>
              <button className="pf-btn sm ghost" onClick={() => setError(null)}>Dismiss</button>
            </div>
          )}
          {copyFallback && (
            <div className="pf-copy-bar">
              <div className="pf-row">
                <span className="pf-mono pf-muted">{copyFallback.label}</span>
                <div className="pf-controls">
                  <button
                    className="pf-btn sm"
                    onClick={() => void copyText(copyFallback.text, copyFallback.label)}
                  >
                    Copy
                  </button>
                  <button className="pf-btn sm ghost" onClick={() => setCopyFallback(null)}>
                    Close
                  </button>
                </div>
              </div>
              <input
                className="pf-input pf-mono"
                aria-label={copyFallback.label}
                readOnly
                value={copyFallback.text}
                onFocus={(e) => e.currentTarget.select()}
              />
            </div>
          )}

          {activeStoryTask && activeRepo ? (
            <TaskStoryView
              repo={activeRepo}
              task={activeStoryTask}
              detail={storyDetail}
              loading={storyLoading}
              busy={busy}
              onBack={() => setStoryTaskId(null)}
              onSelectTask={(tid) => void openTaskStory(tid)}
              onEnqueueTask={handleEnqueueTask}
            />
          ) : (
            <>
              {tab === "pipeline" && (
                <>
                  {!activeRepo ? (
                    <>
                      <div className="pf-empty-bar">
                        <div>
                          <div style={{ fontWeight: 600 }}>Safe, independently reviewed AI shipping</div>
                          <div className="pf-muted" style={{ fontSize: 12 }}>
                            Attach a git repository or load the sample project to watch live AI threads, animated pipeline flow, and plain-language task stories.
                          </div>
                        </div>
                        <div className="pf-controls">
                          <button className="pf-btn sm primary" disabled={busy} onClick={handleSandboxClick}>
                            Try Sample Project
                          </button>
                          <button className="pf-btn sm" onClick={() => setAddRepoOpen(true)}>
                            Attach Repo
                          </button>
                        </div>
                      </div>
                      <PipelineDiagram
                        repo={null}
                        pstackHealth={pstackHealth}
                        onSelectTab={selectTab}
                      />
                    </>
                  ) : (
                    <>
                      {/* 1. Plain-English Status Hero */}
                      {overviewStatus && (
                        <div className={`pf-hero-status ${overviewStatus.tone}`}>
                          <div className="pf-hero-copy">
                            <div className="pf-hero-heading">
                              <span className={`pf-dot ${overviewStatus.tone || "ok"}`} style={{ marginTop: 7 }} />
                              <span className="pf-hero-title">{overviewStatus.headline}</span>
                            </div>
                            <div className="pf-muted">{overviewStatus.detail}</div>
                          </div>
                          <button
                            className="pf-btn sm primary"
                            onClick={() => {
                              const activeOrFirst =
                                activeRepo.tasks.find((t) => t.stage === "building" || t.stage === "reviewing") ??
                                activeRepo.tasks[0];
                              if (overviewStatus.ctaTab === "tasks" && activeOrFirst) {
                                void openTaskStory(activeOrFirst.taskId);
                              } else {
                                selectTab(overviewStatus.ctaTab);
                              }
                            }}
                          >
                            {overviewStatus.ctaLabel}
                          </button>
                        </div>
                      )}

                      {/* 2. Live Animated Pipeline Canvas (Always visible by default) */}
                      <div className="pf-section">
                        <div className="pf-section-head">
                          <div>
                            <h2 className="pf-section-title">Live Factory Pipeline</h2>
                            <div className="pf-section-sub">
                              Watch work move through isolated builders, independent reviewers, and cross-OS checks. Click any stage or task to drill in.
                            </div>
                          </div>
                          <button
                            className="pf-btn sm ghost"
                            aria-expanded={showDiagram}
                            onClick={() => setShowDiagram((v) => !v)}
                          >
                            {showDiagram ? "Collapse" : "Show Live Pipeline"}
                          </button>
                        </div>
                        {showDiagram && (
                          <PipelineDiagram
                            repo={activeRepo}
                            pstackHealth={pstackHealth}
                            onSelectTab={selectTab}
                            onOpenTask={(tid) => void openTaskStory(tid)}
                          />
                        )}
                      </div>

                      {/* 3. Live Streaming AI Threads Strip */}
                      {liveStreamCards.length > 0 && (
                        <div className="pf-section">
                          <div className="pf-section-head">
                            <div>
                              <h2 className="pf-section-title">
                                Live &amp; Recent AI Threads ({liveStreamCards.length})
                              </h2>
                              <div className="pf-section-sub">
                                Plain-language step stream directly from Coordinator, Builders, and Reviewers.
                              </div>
                            </div>
                            {(activeRepo.liveThreads?.activeCount ?? 0) > 0 && (
                              <span className="pf-tag warn">
                                <span className="pf-dot warn" /> {activeRepo.liveThreads.activeCount} streaming live
                              </span>
                            )}
                          </div>
                          <div className="pf-stream-grid">
                            {liveStreamCards.map((card) => {
                              const isLive = card.thread.status === "running";
                              return (
                                <div key={card.key} className={`pf-thread-card ${isLive ? "live" : ""}`}>
                                  <div className="pf-row">
                                    <div className="pf-row-left" style={{ gap: 6 }}>
                                      <span className={`pf-dot ${isLive ? "warn" : "ok"}`} />
                                      <span style={{ fontWeight: 600, fontSize: 12.5 }}>
                                        {card.roleLabel}
                                      </span>
                                      <span className={`pf-tag ${isLive ? "warn" : ""}`}>
                                        {isLive ? "Live" : "Done"}
                                      </span>
                                    </div>
                                    <span className="pf-mono pf-faint" style={{ fontSize: 10.5 }}>
                                      {card.thread.shortId} · {formatShortTime(card.thread.lastActivityAt)}
                                    </span>
                                  </div>
                                  {card.taskTitle && (
                                    <div className="pf-muted" style={{ fontSize: 11.5 }}>
                                      Task: <strong style={{ color: "var(--fg)" }}>{card.taskTitle}</strong>
                                    </div>
                                  )}
                                  <div className="pf-thread-action">
                                    {cleanPreviewText(card.thread.currentAction, 125)}
                                  </div>
                                  {card.thread.events.length > 0 && (
                                    <div className="pf-thread-mini-feed">
                                      {card.thread.events.slice(0, 3).map((ev, idx) => (
                                        <div key={`${ev.ts}-${idx}`} className="pf-thread-mini-line">
                                          <span className="pf-faint">›</span>
                                          <span>{cleanPreviewText(ev.text, 92)}</span>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                  <div className="pf-row" style={{ marginTop: "auto", paddingTop: 4 }}>
                                    <span className="pf-mono pf-faint" style={{ fontSize: 10.5 }}>
                                      {card.thread.model || "Antigravity"} · {card.thread.stepCount} steps
                                    </span>
                                    {card.taskId && (
                                      <button
                                        className="pf-btn sm ghost"
                                        onClick={() => void openTaskStory(card.taskId!)}
                                      >
                                        Open Story →
                                      </button>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* 4. Four Plain Metrics with Human Context */}
                      {activeRepo.counts.landedCommits === 0 &&
                      activeRepo.counts.pendingQueue === 0 &&
                      activeRepo.counts.evictedCommits === 0 &&
                      activeRepo.tasks.length > 0 ? (
                        <div className="pf-metrics">
                          <button className="pf-metric pf-metric-btn" onClick={() => selectTab("tasks")}>
                            <div className="pf-metric-val ok">{activeRepo.counts.approvedTasks}</div>
                            <div className="pf-metric-label">Approved reviews</div>
                            <div className="pf-metric-sub">
                              {activeRepo.aheadOfMain > 0
                                ? `+${activeRepo.aheadOfMain} commits on ${activeRepo.branch}`
                                : "Passed 2 reviewers"}
                            </div>
                          </button>
                          <button className="pf-metric pf-metric-btn" onClick={() => selectTab("tasks")}>
                            <div className={`pf-metric-val ${activeRepo.counts.activeTasks > 0 ? "warn" : ""}`}>
                              {activeRepo.counts.activeTasks}
                            </div>
                            <div className="pf-metric-label">Active now</div>
                            <div className="pf-metric-sub">
                              {activeRepo.counts.activeTasks > 0 ? "Building or in review" : "No active builds"}
                            </div>
                          </button>
                          <button className="pf-metric pf-metric-btn" onClick={() => selectTab("tasks")}>
                            <div className={`pf-metric-val ${activeRepo.counts.rejectedTasks > 0 ? "err" : ""}`}>
                              {activeRepo.counts.rejectedTasks}
                            </div>
                            <div className="pf-metric-label">Needs revision</div>
                            <div className="pf-metric-sub">Caught before shipping</div>
                          </button>
                          <button className="pf-metric pf-metric-btn" onClick={() => selectTab("queue")}>
                            <div className="pf-metric-val">{activeRepo.counts.landedCommits}</div>
                            <div className="pf-metric-label">Shipped to {activeRepo.queue.mainBranch}</div>
                            <div className="pf-metric-sub">
                              {activeRepo.counts.archivedTasks > 0
                                ? `${activeRepo.counts.archivedTasks} archived`
                                : "Release queue"}
                            </div>
                          </button>
                        </div>
                      ) : (
                        <div className="pf-metrics">
                          <button className="pf-metric pf-metric-btn" onClick={() => selectTab("queue")}>
                            <div className="pf-metric-val ok">{activeRepo.counts.landedCommits}</div>
                            <div className="pf-metric-label">Shipped to {activeRepo.queue.mainBranch}</div>
                            <div className="pf-metric-sub">
                              {activeRepo.mainVerifiedByReceipt ? "Cross-OS verified" : "Verified batches"}
                            </div>
                          </button>
                          <button className="pf-metric pf-metric-btn" onClick={() => selectTab("queue")}>
                            <div className="pf-metric-val">{activeRepo.counts.pendingQueue}</div>
                            <div className="pf-metric-label">Waiting to ship</div>
                            <div className="pf-metric-sub">
                              {activeRepo.counts.pendingQueue === 0 ? "Queue clear" : "Max 3 per test batch"}
                            </div>
                          </button>
                          <button className="pf-metric pf-metric-btn" onClick={() => selectTab("queue")}>
                            <div className={`pf-metric-val ${activeRepo.counts.evictedCommits > 0 ? "err" : ""}`}>
                              {activeRepo.counts.evictedCommits}
                            </div>
                            <div className="pf-metric-label">Caught &amp; blocked</div>
                            <div className="pf-metric-sub">
                              {activeRepo.counts.evictedCommits === 0 ? "Zero broken commits" : "Isolated automatically"}
                            </div>
                          </button>
                          <button className="pf-metric pf-metric-btn" onClick={() => selectTab("skills")}>
                            <div className="pf-metric-val">{activeRepo.skillAbRuns.length}</div>
                            <div className="pf-metric-label">Rule A/B tests</div>
                            <div className="pf-metric-sub">
                              {activeRepo.skillAbRuns.length === 0
                                ? "None run yet"
                                : `${activeRepo.counts.shippedSkills} kept · ${activeRepo.counts.droppedSkills} rejected`}
                            </div>
                          </button>
                        </div>
                      )}

                      {/* 5. Plain-English Recent Outcomes (clickable straight into Task Story!) */}
                      <div className="pf-section">
                        <div className="pf-section-head">
                          <div>
                            <h2 className="pf-section-title">What happened recently</h2>
                            <div className="pf-section-sub">
                              Click any task below to open its plain-language story and AI thread replay.
                            </div>
                          </div>
                          <button className="pf-btn sm ghost" onClick={() => selectTab("trail")}>
                            Full activity log →
                          </button>
                        </div>
                        {overviewHighlights.length === 0 ? (
                          <div className="pf-empty">
                            <div style={{ fontWeight: 600 }}>No activity yet in {activeRepo.name}</div>
                            <div className="pf-muted">Start an independently reviewed task to see results here.</div>
                            <button className="pf-btn sm primary" onClick={() => selectTab("tasks")}>
                              Start a reviewed task
                            </button>
                          </div>
                        ) : (
                          <div className="pf-list">
                            {overviewHighlights.map((item) => (
                              <button
                                key={item.id}
                                className="pf-list-row pf-clickable-row"
                                onClick={() => {
                                  if (item.id.startsWith("task-")) {
                                    void openTaskStory(item.id.slice(5));
                                  } else {
                                    selectTab(item.tab);
                                  }
                                }}
                              >
                                <div className="pf-row">
                                  <div className="pf-row-left">
                                    <span className={`pf-dot ${item.dotCls}`} />
                                    <span className={`pf-tag ${item.badgeCls}`}>{item.badge}</span>
                                    <span style={{ fontWeight: 600, color: "var(--fg)" }}>{item.title}</span>
                                  </div>
                                  {item.time && <span className="pf-mono pf-faint">{item.time}</span>}
                                </div>
                                <div className="pf-muted" style={{ textAlign: "left" }}>{item.subtitle}</div>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* 6. Optional Setup Checklist (only shown when something is missing) */}
                      {missingSetup.length > 0 && (
                        <div className="pf-section">
                          <div className="pf-section-head">
                            <div>
                              <h2 className="pf-section-title">Optional setup ({missingSetup.length} remaining)</h2>
                              <div className="pf-section-sub">
                                Guardrails and project rules that help AI models make better decisions automatically.
                              </div>
                            </div>
                          </div>
                          <div className="pf-list">
                            {missingSetup.map((step) => (
                              <div key={step.id} className="pf-list-row" style={{ padding: "10px 14px" }}>
                                <div className="pf-row">
                                  <div>
                                    <div style={{ fontWeight: 500 }}>{step.label}</div>
                                    <div className="pf-muted" style={{ fontSize: 12 }}>{step.hint}</div>
                                  </div>
                                  <button className="pf-btn sm" disabled={busy} onClick={step.action}>
                                    {step.btn}
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </>
              )}

              {tab === "tasks" &&
                (activeRepo ? (
                  <TasksPanel
                    repo={activeRepo}
                    canMessage={canMessage}
                    busy={busy}
                    onDispatchPrompt={dispatchPrompt}
                    onInitTask={handleInitTask}
                    onInspectTask={handleInspectTask}
                    onOpenTaskStory={(tid) => void openTaskStory(tid)}
                    onEnqueueTask={handleEnqueueTask}
                    onValidateSeats={handleValidateSeats}
                  />
                ) : (
                  renderEmptyRepoCta()
                ))}

              {tab === "queue" &&
                (activeRepo ? (
                  <QueuePanel
                    repo={activeRepo}
                    canMessage={canMessage}
                    busy={busy}
                    onInitQueue={handleInitQueue}
                    onInstallTemplates={handleInstallTemplates}
                    onDispatchPrompt={dispatchPrompt}
                  />
                ) : (
                  renderEmptyRepoCta()
                ))}

              {tab === "skills" &&
                (activeRepo ? (
                  <SkillsPanel
                    repo={activeRepo}
                    pstackHealth={pstackHealth}
                    canMessage={canMessage}
                    busy={busy}
                    onOpenFile={openFileInHost}
                    onBootstrapDocs={handleBootstrapDocs}
                    onDispatchPrompt={dispatchPrompt}
                    onCheckBlinding={handleCheckBlinding}
                  />
                ) : (
                  renderEmptyRepoCta()
                ))}

              {tab === "trail" &&
                (activeRepo ? (
                  <TrailPanel repo={activeRepo} />
                ) : (
                  renderEmptyRepoCta()
                ))}
            </>
          )}
        </div>
      </main>

      <footer className="pf-footer">
        <span>
          <kbd className="pf-kbd">1</kbd>–<kbd className="pf-kbd">5</kbd> tabs ·{" "}
          <kbd className="pf-kbd">R</kbd> refresh
        </span>
        <span className="pf-mono">
          {pstackHealth.ok
            ? `${pstackHealth.checkedPstackSkills} skills active`
            : "pstack check failed"}
          {lastSyncedAt ? ` · synced ${formatShortTime(lastSyncedAt)}` : " · independent review · 3-OS checks"}
        </span>
      </footer>
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<PstackFactoryApp />);
}
