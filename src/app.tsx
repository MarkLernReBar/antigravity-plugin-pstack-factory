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
  FactoryOpenPayload,
  FactoryTab,
  PstackHealth,
  RepoEntry,
} from "./core/types.js";
import { PipelineDiagram } from "./ui/PipelineDiagram.js";
import { QueuePanel, SkillsPanel, TasksPanel, TrailPanel } from "./ui/Panels.js";
import "./ui/theme.css";

const TABS: Array<{ id: FactoryTab; label: string; keyHint: string }> = [
  { id: "pipeline", label: "Pipeline", keyHint: "1" },
  { id: "tasks", label: "Tasks 2x2", keyHint: "2" },
  { id: "queue", label: "Merge Queue", keyHint: "3" },
  { id: "skills", label: "Skills & A/B", keyHint: "4" },
  { id: "trail", label: "Trail", keyHint: "5" },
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
  const noticeTimerRef = useRef<number | null>(null);
  const gotToolPayloadRef = useRef(false);

  const [connected, setConnected] = useState(false);
  const [canMessage, setCanMessage] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [tab, setTab] = useState<FactoryTab>("pipeline");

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
  const [repos, setRepos] = useState<RepoEntry[]>([]);
  const [activeRepo, setActiveRepo] = useState<ActiveRepoSnapshot | null>(null);

  const [addRepoOpen, setAddRepoOpen] = useState(false);
  const [repoInput, setRepoInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const showNotice = useCallback((msg: string) => {
    setError(null);
    setNotice(msg);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(null), 3200);
  }, []);

  const applyPayload = useCallback((raw: Record<string, unknown> | null) => {
    if (!raw || raw.view !== "factory") return;
    const payload = raw as unknown as FactoryOpenPayload;
    gotToolPayloadRef.current = true;
    setPstackHealth(payload.pstackHealth);
    setRepos(payload.repos ?? []);
    setActiveRepo(payload.activeRepo ?? null);
    if (payload.initialTab) {
      setTab(payload.initialTab);
    }
  }, []);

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
        setError((err as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [applyPayload, callTool, tab],
  );

  // Keyboard shortcuts: 1-5 tabs, r refresh
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const idx = Number(e.key) - 1;
      if (idx >= 0 && idx < TABS.length) {
        setTab(TABS[idx]!.id);
      } else if (e.key === "r" || e.key === "R") {
        void refresh(activeRepo?.path);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeRepo?.path, refresh]);

  useEffect(() => {
    const app = new App({ name: "pstack-factory", version: "0.2.0" }, {});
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
        setError((err as Error).message);
      }
    })();
  }, [applyPayload]);

  const dispatchPrompt = useCallback(
    async (prompt: string, label: string) => {
      const app = appRef.current;
      if (app && canMessage) {
        try {
          await app.sendMessage({
            role: "user",
            content: [{ type: "text", text: prompt }],
          });
          showNotice(label);
          return;
        } catch {
          // Fall back to clipboard.
        }
      }
      try {
        await navigator.clipboard?.writeText(prompt);
        showNotice(`Copied prompt (${label})`);
      } catch {
        setError(`Copy manually: ${prompt}`);
      }
    },
    [canMessage, showNotice],
  );

  const openFileInHost = useCallback(
    async (absPath: string) => {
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
        if (res?.isError) showNotice(`File: ${absPath}`);
      } catch {
        showNotice(`File: ${absPath}`);
      }
    },
    [showNotice],
  );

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
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateDemo = async () => {
    setBusy(true);
    try {
      const data = await callTool("app_create_demo", {});
      applyPayload(data);
      showNotice("Loaded live sandbox: 4 tasks, Windows bisection eviction, and 2 blind A/B runs.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleEnqueueTask = async (taskId: string) => {
    if (!activeRepo) return;
    setBusy(true);
    try {
      const data = await callTool("app_enqueue_task", { repo: activeRepo.path, taskId });
      applyPayload(data);
      showNotice(`Queued ${taskId}.`);
    } catch (err) {
      setError((err as Error).message);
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
      showNotice("Initialized queue state.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleInstallTemplates = async (opts: {
    prePushHook?: boolean;
    matrixWorkflow?: boolean;
  }) => {
    if (!activeRepo) return;
    setBusy(true);
    try {
      const data = await callTool("app_install_templates", { repo: activeRepo.path, ...opts });
      applyPayload(data);
      showNotice("Installed enforcement template.");
    } catch (err) {
      setError((err as Error).message);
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

  return (
    <div className="pf-shell" data-theme={theme}>
      <header className="pf-header">
        <div className="pf-brand">
          <FactoryMark />
          <span className="pf-brand-title">pstack Factory</span>
          <span className={`pf-live-dot ${connected ? "" : "idle"}`} title={connected ? "Connected" : "Connecting"} />
          <span className="pf-sep" />
          <span className="pf-mono pf-muted">
            {activeRepo ? `${activeRepo.branch}@${activeRepo.mainSha}` : `pstack ${pstackHealth.checkedPstackSkills}/22`}
          </span>
        </div>

        <div className="pf-controls">
          {repos.length > 0 && (
            <select
              className="pf-select"
              value={activeRepo?.path ?? ""}
              onChange={(e) => void refresh(e.target.value)}
            >
              {repos.map((r) => (
                <option key={r.path} value={r.path}>
                  {r.name}{r.isDemo ? " · sandbox" : ""}
                </option>
              ))}
            </select>
          )}
          <button className="pf-btn sm" onClick={() => setAddRepoOpen((v) => !v)}>
            + Repo
          </button>
          <button className="pf-btn sm" disabled={busy} onClick={handleCreateDemo}>
            Sandbox
          </button>
          <button
            className="pf-btn sm ghost"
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
            style={{ flex: 1, minWidth: 220 }}
            placeholder="/absolute/path/to/git/repository"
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

      <nav className="pf-tabs" role="tablist">
        <div className="pf-tab-list">
          {TABS.map((t) => {
            const count = tabCount(t.id);
            return (
              <button
                key={t.id}
                role="tab"
                aria-selected={tab === t.id}
                className={`pf-tab ${tab === t.id ? "active" : ""}`}
                onClick={() => setTab(t.id)}
              >
                {t.label}
                {count !== null && <span className="pf-tab-num">{count}</span>}
              </button>
            );
          })}
        </div>
      </nav>

      <main className="pf-main">
        <div className="pf-container" key={tab}>
          {notice && (
            <div className="pf-toast">
              <span>{notice}</span>
              <button className="pf-btn sm ghost" onClick={() => setNotice(null)}>Dismiss</button>
            </div>
          )}
          {error && (
            <div className="pf-toast err">
              <span>{error}</span>
              <button className="pf-btn sm ghost" onClick={() => setError(null)}>Dismiss</button>
            </div>
          )}

          {tab === "pipeline" && (
            <>
              {!activeRepo && (
                <div className="pf-empty-bar">
                  <div>
                    <div style={{ fontWeight: 600 }}>No repository attached yet</div>
                    <div className="pf-muted" style={{ fontSize: 12 }}>
                      Load a live git sandbox to test 2x2 review, 3-OS bisection, and blind skill A/B runs, or attach a repo.
                    </div>
                  </div>
                  <div className="pf-controls">
                    <button className="pf-btn sm primary" disabled={busy} onClick={handleCreateDemo}>
                      Load Live Sandbox
                    </button>
                    <button className="pf-btn sm" onClick={() => setAddRepoOpen(true)}>
                      Attach Repository
                    </button>
                  </div>
                </div>
              )}

              <PipelineDiagram
                repo={activeRepo}
                pstackHealth={pstackHealth}
                onSelectTab={setTab}
              />

              {activeRepo && (
                <>
                  <div className="pf-metrics">
                    <div className="pf-metric">
                      <div className="pf-metric-val ok">{activeRepo.counts.landedCommits}</div>
                      <div className="pf-metric-label">Landed on main</div>
                    </div>
                    <div className="pf-metric">
                      <div className="pf-metric-val">{activeRepo.counts.pendingQueue}/3</div>
                      <div className="pf-metric-label">Queue batch tray</div>
                    </div>
                    <div className="pf-metric">
                      <div className={`pf-metric-val ${activeRepo.counts.evictedCommits > 0 ? "err" : ""}`}>
                        {activeRepo.counts.evictedCommits}
                      </div>
                      <div className="pf-metric-label">Bisect evicted</div>
                    </div>
                    <div className="pf-metric">
                      <div className="pf-metric-val">
                        {activeRepo.principles.length} / {activeRepo.goals.length}
                      </div>
                      <div className="pf-metric-label">DP cards / Goals</div>
                    </div>
                    <div className="pf-metric">
                      <div className="pf-metric-val">
                        {activeRepo.counts.shippedSkills} / {activeRepo.counts.droppedSkills}
                      </div>
                      <div className="pf-metric-label">A/B Ship / Drop</div>
                    </div>
                  </div>

                  <div className="pf-grid-3">
                    <div className="pf-engine-card">
                      <div className="pf-engine-rail" style={{ background: "var(--ws-coord)" }} />
                      <div className="pf-row">
                        <span style={{ fontWeight: 600 }}>Coordinator</span>
                        <span className="pf-mono pf-muted">
                          {activeRepo.counts.coordinatorTasks === 1 ? "1 task" : `${activeRepo.counts.coordinatorTasks} tasks`}
                        </span>
                      </div>
                      <div className="pf-muted">
                        Strategy, triage, audits, and empirical spikes grounded in principles and goals.
                      </div>
                      <div>
                        <button
                          className="pf-btn sm"
                          onClick={() =>
                            dispatchPrompt(
                              `/factory Run Coordinator triage and empirical-research check in ${activeRepo.path}.`,
                              "Dispatched Coordinator",
                            )
                          }
                        >
                          {canMessage ? "Run Coordinator" : "Copy Prompt"}
                        </button>
                      </div>
                    </div>

                    <div className="pf-engine-card">
                      <div className="pf-engine-rail" style={{ background: "var(--ws-feature)" }} />
                      <div className="pf-row">
                        <span style={{ fontWeight: 600 }}>Feature Engine</span>
                        <span className="pf-mono pf-muted">
                          {activeRepo.counts.featureTasks === 1 ? "1 task" : `${activeRepo.counts.featureTasks} tasks`}
                        </span>
                      </div>
                      <div className="pf-muted">
                        Builds and fixes routed through two blind builders and two independent reviewers.
                      </div>
                      <div>
                        <button className="pf-btn sm" onClick={() => setTab("tasks")}>
                          Open 2x2 Gate
                        </button>
                      </div>
                    </div>

                    <div className="pf-engine-card">
                      <div className="pf-engine-rail" style={{ background: "var(--ws-perf)" }} />
                      <div className="pf-row">
                        <span style={{ fontWeight: 600 }}>Performance Engine</span>
                        <span className="pf-mono pf-muted">
                          {activeRepo.counts.performanceTasks === 1 ? "1 task" : `${activeRepo.counts.performanceTasks} tasks`}
                        </span>
                      </div>
                      <div className="pf-muted">
                        Measured speedups vetted with benchmark-checklist and hillclimb harnesses.
                      </div>
                      <div>
                        <button
                          className="pf-btn sm"
                          onClick={() =>
                            dispatchPrompt(
                              `/factory Run Performance Engine against docs/project-goals.md in ${activeRepo.path} using benchmark-checklist and hillclimb.`,
                              "Dispatched Performance Engine",
                            )
                          }
                        >
                          {canMessage ? "Run Perf Engine" : "Copy Prompt"}
                        </button>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </>
          )}

          {tab === "tasks" &&
            (activeRepo ? (
              <TasksPanel
                repo={activeRepo}
                canMessage={canMessage}
                onDispatchPrompt={dispatchPrompt}
                onEnqueueTask={handleEnqueueTask}
                onValidateSeats={handleValidateSeats}
              />
            ) : (
              <div className="pf-empty">Attach a repository or load the live sandbox first.</div>
            ))}

          {tab === "queue" &&
            (activeRepo ? (
              <QueuePanel
                repo={activeRepo}
                canMessage={canMessage}
                onInitQueue={handleInitQueue}
                onInstallTemplates={handleInstallTemplates}
                onDispatchPrompt={dispatchPrompt}
              />
            ) : (
              <div className="pf-empty">Attach a repository or load the live sandbox first.</div>
            ))}

          {tab === "skills" &&
            (activeRepo ? (
              <SkillsPanel
                repo={activeRepo}
                pstackHealth={pstackHealth}
                canMessage={canMessage}
                onOpenFile={openFileInHost}
                onDispatchPrompt={dispatchPrompt}
                onCheckBlinding={handleCheckBlinding}
              />
            ) : (
              <div className="pf-empty">Attach a repository or load the live sandbox first.</div>
            ))}

          {tab === "trail" &&
            (activeRepo ? (
              <TrailPanel repo={activeRepo} />
            ) : (
              <div className="pf-empty">Attach a repository or load the live sandbox first.</div>
            ))}
        </div>
      </main>

      <footer className="pf-footer">
        <span>
          <kbd className="pf-kbd">1</kbd>–<kbd className="pf-kbd">5</kbd> views ·{" "}
          <kbd className="pf-kbd">R</kbd> refresh
        </span>
        <span className="pf-mono">
          {pstackHealth.ok ? "pstack 22/22 verified" : "pstack check failed"} · 4-model wall · 3-OS bisect
        </span>
      </footer>
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<PstackFactoryApp />);
}
