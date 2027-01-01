import { useMemo, useState } from "react";
import type {
  ActiveRepoSnapshot,
  EngineKind,
  PstackHealth,
  TaskDetailPayload,
  TaskSnapshot,
} from "../core/types.js";
import {
  cleanPreviewText,
  formatElapsed,
  formatEngineLabel,
  formatLiveProgressText,
  formatModelName,
  formatPhaseLabel,
  formatResultBadge,
  formatReviewerBrief,
  formatScore,
  formatShortTime,
  formatTaskStage,
  humanizeSlug,
  isKnownPhase,
} from "./humanize.js";

const SLUG_RX = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function InlineRichText({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g);
  return (
    <>
      {parts.map((part, idx) =>
        part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
          <code key={idx} className="pf-code-inline">
            {part.slice(1, -1)}
          </code>
        ) : (
          <span key={idx}>{part}</span>
        ),
      )}
    </>
  );
}

/* ---------- Reviews (Blind 2x2 Gate) ---------- */

interface TasksPanelProps {
  repo: ActiveRepoSnapshot;
  canMessage: boolean;
  busy: boolean;
  onDispatchPrompt: (prompt: string, label: string) => void;
  onInitTask: (params: {
    taskId: string;
    engine: EngineKind;
    builderA: string;
    builderB: string;
    reviewer1: string;
    reviewer2: string;
    briefText: string;
  }) => Promise<boolean>;
  onInspectTask: (taskId: string) => Promise<TaskDetailPayload | null>;
  onOpenTaskStory?: (taskId: string) => void;
  onEnqueueTask: (taskId: string) => void;
  onValidateSeats: (seats: {
    builderA: string;
    builderB: string;
    reviewer1: string;
    reviewer2: string;
  }) => Promise<{ ok: boolean; error: string | null }>;
}

export function TasksPanel({
  repo,
  canMessage,
  busy,
  onDispatchPrompt,
  onInitTask,
  onInspectTask,
  onOpenTaskStory,
  onEnqueueTask,
  onValidateSeats,
}: TasksPanelProps) {
  const [composerOpen, setComposerOpen] = useState(repo.tasks.length === 0);
  const [taskId, setTaskId] = useState("feat-new-task");
  const [engine, setEngine] = useState<EngineKind>("feature");
  const [builderA, setBuilderA] = useState("gemini-3-pro");
  const [builderB, setBuilderB] = useState("claude-sonnet-4.6");
  const [reviewer1, setReviewer1] = useState("gpt-5.4");
  const [reviewer2, setReviewer2] = useState("deepseek-v4.1-flash");
  const [brief, setBrief] = useState("");
  const [seatCheck, setSeatCheck] = useState<{ ok: boolean; error: string | null } | null>(null);

  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [taskDetail, setTaskDetail] = useState<TaskDetailPayload | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const [stageFilter, setStageFilter] = useState<
    "all" | "active" | "admitted" | "rejected" | "archived"
  >("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [groupChains, setGroupChains] = useState(true);
  const [expandedChains, setExpandedChains] = useState<Record<string, boolean>>({});

  const hasRetryChains = useMemo(
    () => repo.tasks.some((t) => t.chainSize > 1),
    [repo.tasks],
  );

  const stageCounts = useMemo(() => {
    let active = 0;
    let admitted = 0;
    let rejected = 0;
    let archived = 0;
    for (const t of repo.tasks) {
      if (t.stage === "building" || t.stage === "reviewing") active += 1;
      else if (t.stage === "admitted" || t.stage === "queued" || t.stage === "landed") admitted += 1;
      else if (t.stage === "rejected" || t.stage === "evicted") rejected += 1;
      else if (t.stage === "archived") archived += 1;
    }
    return { all: repo.tasks.length, active, admitted, rejected, archived };
  }, [repo.tasks]);

  const filteredTasks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return repo.tasks.filter((t) => {
      if (stageFilter === "active" && t.stage !== "building" && t.stage !== "reviewing") return false;
      if (
        stageFilter === "admitted" &&
        t.stage !== "admitted" &&
        t.stage !== "queued" &&
        t.stage !== "landed"
      ) {
        return false;
      }
      if (stageFilter === "rejected" && t.stage !== "rejected" && t.stage !== "evicted") return false;
      if (stageFilter === "archived" && t.stage !== "archived") return false;
      if (!q) return true;
      return `${t.taskId} ${t.title} ${t.summary} ${t.blockingSummary.join(" ")}`
        .toLowerCase()
        .includes(q);
    });
  }, [repo.tasks, searchQuery, stageFilter]);

  const displayItems = useMemo(() => {
    if (!groupChains || searchQuery.trim() || stageFilter !== "all") {
      return filteredTasks.map((t) => ({ primary: t, priorAttempts: [] as TaskSnapshot[] }));
    }
    const grouped = new Map<string, TaskSnapshot[]>();
    for (const t of filteredTasks) {
      const list = grouped.get(t.chainKey) ?? [];
      list.push(t);
      grouped.set(t.chainKey, list);
    }
    const out: Array<{ primary: TaskSnapshot; priorAttempts: TaskSnapshot[] }> = [];
    for (const list of grouped.values()) {
      const [latest, ...rest] = list;
      if (latest) out.push({ primary: latest, priorAttempts: rest });
    }
    return out;
  }, [filteredTasks, groupChains, searchQuery, stageFilter]);

  const trimmedTaskId = taskId.trim();
  const slugValid = SLUG_RX.test(trimmedTaskId) && trimmedTaskId !== "." && trimmedTaskId !== "..";

  const checkSeats = async () => {
    const res = await onValidateSeats({ builderA, builderB, reviewer1, reviewer2 });
    setSeatCheck(res);
    return res.ok;
  };

  const scaffoldTask = async () => {
    if (!slugValid) return;
    const valid = await checkSeats();
    if (!valid) return;
    const ok = await onInitTask({
      taskId: trimmedTaskId,
      engine,
      builderA: builderA.trim(),
      builderB: builderB.trim(),
      reviewer1: reviewer1.trim(),
      reviewer2: reviewer2.trim(),
      briefText: brief.trim(),
    });
    if (ok) {
      setComposerOpen(false);
    }
  };

  const launchTask = async () => {
    if (!slugValid) return;
    const valid = await checkSeats();
    if (!valid) return;
    const prompt = [
      `/factory-task Run blind 2x2 task "${trimmedTaskId}" (${engine}) in ${repo.path}.`,
      `Seats (4 distinct models, no self-review): builderA=${builderA.trim()}, builderB=${builderB.trim()}, reviewer1=${reviewer1.trim()}, reviewer2=${reviewer2.trim()}.`,
      brief.trim()
        ? `Specification: ${brief.trim()}`
        : "Use docs/design-principles.md and docs/project-goals.md.",
    ].join("\n");
    onDispatchPrompt(prompt, "Started independent review task");
  };

  const toggleInspect = async (id: string) => {
    if (expandedTaskId === id) {
      setExpandedTaskId(null);
      setTaskDetail(null);
      return;
    }
    setExpandedTaskId(id);
    setLoadingDetail(true);
    const detail = await onInspectTask(id);
    setTaskDetail(detail);
    setLoadingDetail(false);
  };

  return (
    <div className="pf-section">
      <div className="pf-section-head">
        <div>
          <h2 className="pf-section-title">Independent AI Reviews</h2>
          <div className="pf-section-sub">
            Every change is built separately by two AI models and verified by two different reviewers before it can ship.
          </div>
        </div>
        <button
          className={`pf-btn sm ${composerOpen ? "" : "primary"}`}
          onClick={() => setComposerOpen((v) => !v)}
        >
          {composerOpen ? "Close Form" : "+ New Task"}
        </button>
      </div>

      {composerOpen && (
        <div className="pf-drawer">
          <div className="pf-form-grid">
            <div className="pf-field">
              <label htmlFor="pf-task-id">Task ID</label>
              <input
                id="pf-task-id"
                className="pf-input pf-mono"
                value={taskId}
                onChange={(e) => setTaskId(e.target.value)}
              />
              {!slugValid && (
                <span className="pf-tag err">Use letters, numbers, dots, underscores, or hyphens</span>
              )}
            </div>
            <div className="pf-field">
              <label htmlFor="pf-task-engine">Track</label>
              <select
                id="pf-task-engine"
                className="pf-select"
                value={engine}
                onChange={(e) => setEngine(e.target.value as EngineKind)}
              >
                <option value="coordinator">Planning &amp; Audits</option>
                <option value="feature">Features &amp; Fixes</option>
                <option value="performance">Speed &amp; Performance</option>
              </select>
            </div>
            <div className="pf-field">
              <label htmlFor="pf-seat-ba">Builder A</label>
              <input
                id="pf-seat-ba"
                className="pf-input pf-mono"
                value={builderA}
                onChange={(e) => {
                  setBuilderA(e.target.value);
                  setSeatCheck(null);
                }}
              />
            </div>
            <div className="pf-field">
              <label htmlFor="pf-seat-bb">Builder B (isolated)</label>
              <input
                id="pf-seat-bb"
                className="pf-input pf-mono"
                value={builderB}
                onChange={(e) => {
                  setBuilderB(e.target.value);
                  setSeatCheck(null);
                }}
              />
            </div>
            <div className="pf-field">
              <label htmlFor="pf-seat-r1">Reviewer 1</label>
              <input
                id="pf-seat-r1"
                className="pf-input pf-mono"
                value={reviewer1}
                onChange={(e) => {
                  setReviewer1(e.target.value);
                  setSeatCheck(null);
                }}
              />
            </div>
            <div className="pf-field">
              <label htmlFor="pf-seat-r2">Reviewer 2</label>
              <input
                id="pf-seat-r2"
                className="pf-input pf-mono"
                value={reviewer2}
                onChange={(e) => {
                  setReviewer2(e.target.value);
                  setSeatCheck(null);
                }}
              />
            </div>
          </div>

          <div className="pf-field">
            <label htmlFor="pf-task-brief">What should change? (shared identically with both builders)</label>
            <textarea
              id="pf-task-brief"
              className="pf-textarea"
              rows={2}
              placeholder="Describe the change and how to verify it..."
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
            />
          </div>

          <div className="pf-row">
            <div className="pf-controls">
              <button className="pf-btn sm" disabled={busy} onClick={checkSeats}>
                Check 4 Models
              </button>
              <button className="pf-btn sm" disabled={busy || !slugValid} onClick={scaffoldTask}>
                Prepare Workspaces
              </button>
              <button className="pf-btn sm primary" disabled={busy || !slugValid} onClick={launchTask}>
                {canMessage ? "Run Reviewed Task" : "Copy Task Prompt"}
              </button>
            </div>
            {seatCheck && (
              <span className={`pf-tag ${seatCheck.ok ? "ok" : "err"}`}>
                {seatCheck.ok ? "4 distinct models · no self-review" : seatCheck.error}
              </span>
            )}
          </div>
        </div>
      )}

      {repo.tasks.length === 0 ? (
        <div className="pf-empty">
          <div style={{ fontWeight: 600 }}>No reviewed tasks yet</div>
          <div className="pf-muted">Start a task above or load the sample project from the header.</div>
        </div>
      ) : (
        <>
          <div className="pf-filter-bar">
            <div className="pf-controls">
              {(
                [
                  ["all", "All", stageCounts.all],
                  ["active", "Active", stageCounts.active],
                  ["admitted", "Approved", stageCounts.admitted],
                  ["rejected", "Needs revision", stageCounts.rejected],
                  ["archived", "Archived", stageCounts.archived],
                ] as const
              )
                .filter(([key, , count]) => key === "all" || count > 0)
                .map(([key, label, count]) => (
                  <button
                    key={key}
                    className={`pf-chip ${stageFilter === key ? "active" : ""}`}
                    onClick={() => setStageFilter(key)}
                  >
                    {label} <span className="pf-mono">{count}</span>
                  </button>
                ))}
            </div>
            <div className="pf-controls">
              <input
                className="pf-input"
                aria-label="Search reviews"
                placeholder="Filter tasks..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {hasRetryChains && stageFilter === "all" && !searchQuery.trim() && (
                <button
                  className={`pf-btn sm ${groupChains ? "" : "ghost"}`}
                  aria-pressed={groupChains}
                  onClick={() => setGroupChains((v) => !v)}
                >
                  {groupChains ? "Grouped retries" : "Flat list"}
                </button>
              )}
            </div>
          </div>

          {displayItems.length === 0 ? (
            <div className="pf-muted">No tasks match this filter.</div>
          ) : (
            <div className="pf-list">
              {displayItems.map(({ primary: task, priorAttempts }) => {
                const renderTaskCard = (t: TaskSnapshot, nested = false) => {
                  const isExpanded = expandedTaskId === t.taskId;
                  const stageInfo = formatTaskStage(t.stage);
                  const r1 = t.reviewers.reviewer1;
                  const r2 = t.reviewers.reviewer2;
                  const winnerLabel =
                    t.winnerSeat === "builderA"
                      ? `Builder A (${formatModelName(t.seats.builderA)}) won`
                      : t.winnerSeat === "builderB"
                        ? `Builder B (${formatModelName(t.seats.builderB)}) won`
                        : null;
                  const chainOpen = Boolean(expandedChains[t.chainKey]);
                  const elapsed =
                    t.stage === "building" || t.stage === "reviewing"
                      ? formatElapsed(t.createdAt)
                      : "";

                  return (
                    <div
                      key={t.taskId}
                      className={`pf-list-row ${nested ? "pf-chain-nested" : ""}`}
                    >
                      <div className="pf-row">
                        <div className="pf-row-left">
                          <span className={`pf-dot ${t.engine}`} />
                          {onOpenTaskStory ? (
                            <button
                              className="pf-task-title-btn"
                              onClick={() => onOpenTaskStory(t.taskId)}
                            >
                              {t.title}
                            </button>
                          ) : (
                            <span style={{ fontWeight: 600, color: "var(--fg)", fontSize: 13.5 }}>
                              {t.title}
                            </span>
                          )}
                          <span className={`pf-tag ${stageInfo.cls}`}>{stageInfo.label}</span>
                          <span className="pf-tag">{formatEngineLabel(t.engine)}</span>
                          {Object.keys(repo.liveThreads?.byTask?.[t.taskId] ?? {}).length > 0 && (
                            <span
                              className={`pf-tag ${
                                Object.values(repo.liveThreads?.byTask?.[t.taskId] ?? {}).some(
                                  (th) => th?.status === "running",
                                )
                                  ? "warn"
                                  : ""
                              }`}
                            >
                              {Object.keys(repo.liveThreads?.byTask?.[t.taskId] ?? {}).length} threads
                            </span>
                          )}
                          {!nested && priorAttempts.length > 0 && (
                            <button
                              className="pf-tag pf-chain-btn"
                              aria-expanded={chainOpen}
                              onClick={() =>
                                setExpandedChains((prev) => ({
                                  ...prev,
                                  [t.chainKey]: !prev[t.chainKey],
                                }))
                              }
                            >
                              {priorAttempts.length + 1} attempts {chainOpen ? "▴" : "▾"}
                            </button>
                          )}
                          {elapsed && (
                            <span className="pf-tag warn">{elapsed} elapsed</span>
                          )}
                          {!t.seatsValid && <span className="pf-tag err">model rule violated</span>}
                        </div>
                        <div className="pf-controls">
                          <span className="pf-mono pf-faint">{formatShortTime(t.createdAt)}</span>
                          {onOpenTaskStory && (
                            <button
                              className="pf-btn sm"
                              onClick={() => onOpenTaskStory(t.taskId)}
                            >
                              Open Story →
                            </button>
                          )}
                          <button
                            className="pf-btn sm ghost"
                            aria-expanded={isExpanded}
                            onClick={() => void toggleInspect(t.taskId)}
                          >
                            {isExpanded ? "Hide Quick" : "Quick View"}
                          </button>
                          {t.stage === "admitted" && t.hasAdmission && (
                            <button
                              className="pf-btn sm primary"
                              disabled={busy}
                              onClick={() => onEnqueueTask(t.taskId)}
                            >
                              Add to Queue
                            </button>
                          )}
                        </div>
                      </div>

                      {t.summary && (
                        <div className="pf-muted">
                          <InlineRichText text={t.summary} />
                        </div>
                      )}

                      {/* Live per-seat progress pills for active tasks */}
                      {t.liveProgress && (
                        <div className="pf-live-seats">
                          <span className={`pf-seat-pill ${t.liveProgress.builderACommitted ? "ok" : "warn"}`}>
                            Builder A {t.liveProgress.builderACommitted ? "✓ committed" : "working"}
                          </span>
                          {t.liveProgress.builderBCommitted !== null && (
                            <span className={`pf-seat-pill ${t.liveProgress.builderBCommitted ? "ok" : "warn"}`}>
                              Builder B {t.liveProgress.builderBCommitted ? "✓ committed" : "working"}
                            </span>
                          )}
                          {t.stage === "reviewing" && (
                            <>
                              <span className={`pf-seat-pill ${t.liveProgress.reviewer1Done ? "ok" : "warn"}`}>
                                Reviewer 1 {t.liveProgress.reviewer1Done ? "✓ done" : "checking"}
                              </span>
                              <span className={`pf-seat-pill ${t.liveProgress.reviewer2Done ? "ok" : "warn"}`}>
                                Reviewer 2 {t.liveProgress.reviewer2Done ? "✓ done" : "checking"}
                              </span>
                            </>
                          )}
                        </div>
                      )}

                      {/* Plain-English Verdict Summary */}
                      <div className="pf-verdict-strip">
                        {t.stage === "admitted" || t.stage === "landed" || t.stage === "queued" ? (
                          r1 && r2 ? (
                            <span>
                              Approved by 2 independent reviewers ({formatScore(r1.score, r1.scoreScale)} and{" "}
                              {formatScore(r2.score, r2.scoreScale)} · {r1.commandsCount + r2.commandsCount} checks)
                              {winnerLabel ? ` · ${winnerLabel}` : ""}
                            </span>
                          ) : (
                            <span>
                              {t.reconciledFromLog
                                ? "Approved by both independent reviewers (recorded in activity log; workspace pruned)."
                                : stageInfo.explanation}
                            </span>
                          )
                        ) : t.stage === "rejected" ? (
                          <span>
                            {r1 || r2
                              ? [
                                  formatReviewerBrief("Reviewer 1", r1),
                                  formatReviewerBrief("Reviewer 2", r2),
                                ]
                                  .filter(Boolean)
                                  .join(" · ")
                              : t.reconciledFromLog
                                ? "Rejected by independent review (recorded in activity log; workspace pruned)."
                                : stageInfo.explanation}
                          </span>
                        ) : (
                          <span>{formatLiveProgressText(t)}</span>
                        )}
                        <span className="pf-mono pf-faint">
                          {t.taskId}
                          {t.commitSha ? ` · ${t.commitSha}` : ""}
                        </span>
                      </div>

                      {t.stage === "rejected" && t.blockingSummary.length > 0 && !isExpanded && (
                        <div className="pf-finding-preview">
                          <span className="pf-tag err">Blocking</span>
                          <span className="pf-muted">
                            {cleanPreviewText(t.blockingSummary[0]!, 165)}
                          </span>
                        </div>
                      )}

                      {isExpanded && (
                        <div className="pf-detail-drawer">
                          <div>
                            <div className="pf-detail-label">Four-Model Isolation Map</div>
                            <div className="pf-wall-grid">
                              <div className="pf-seat-col">
                                <div className="pf-seat-line">
                                  <span className="pf-seat-role">Builder A</span>
                                  <span className="pf-mono">
                                    {formatModelName(t.seats.builderA)}
                                    {t.winnerSeat === "builderA" ? " · selected" : ""}
                                  </span>
                                </div>
                                <div
                                  className="pf-wall-divider"
                                  title="Builder A and Builder B work in separate isolated clones"
                                >
                                  <span className="pf-wall-label">isolated · cannot see each other</span>
                                </div>
                                <div className="pf-seat-line">
                                  <span className="pf-seat-role">Builder B</span>
                                  <span className="pf-mono">
                                    {formatModelName(t.seats.builderB)}
                                    {t.winnerSeat === "builderB" ? " · selected" : ""}
                                  </span>
                                </div>
                              </div>

                              <div className="pf-cross-arrow">
                                <span className="pf-arrow-h">reviewed by →</span>
                                <span className="pf-arrow-v">↓ reviewed by</span>
                              </div>

                              <div className="pf-seat-col" style={{ justifyContent: "space-between" }}>
                                <div className="pf-seat-line">
                                  <span className="pf-seat-role">Reviewer 1</span>
                                  <span className="pf-mono">
                                    {formatModelName(t.seats.reviewer1)}
                                    {r1 ? ` · ${formatScore(r1.score, r1.scoreScale)} (${r1.commandsCount} checks)` : ""}
                                  </span>
                                </div>
                                <div className="pf-seat-line">
                                  <span className="pf-seat-role">Reviewer 2</span>
                                  <span className="pf-mono">
                                    {formatModelName(t.seats.reviewer2)}
                                    {r2 ? ` · ${formatScore(r2.score, r2.scoreScale)} (${r2.commandsCount} checks)` : ""}
                                  </span>
                                </div>
                              </div>
                            </div>
                          </div>

                          {loadingDetail ? (
                            <div className="pf-muted">Loading task details...</div>
                          ) : taskDetail ? (
                            <>
                              {taskDetail.reconciledNote && (
                                <div className="pf-verdict-strip">
                                  <span>{taskDetail.reconciledNote}</span>
                                </div>
                              )}

                              {(taskDetail.verdicts.reviewer1 || taskDetail.verdicts.reviewer2) && (
                                <div>
                                  <div className="pf-detail-label">Reviewer Reports</div>
                                  <div className="pf-grid-2">
                                    {(["reviewer1", "reviewer2"] as const).map((seat) => {
                                      const rev = taskDetail.verdicts[seat];
                                      if (!rev) return null;
                                      return (
                                        <div key={seat} className="pf-seat-col">
                                          <div className="pf-row">
                                            <span style={{ fontWeight: 600 }}>
                                              {seat === "reviewer1" ? "Reviewer 1" : "Reviewer 2"}
                                            </span>
                                            <span className="pf-mono pf-muted">
                                              {formatModelName(rev.model)}
                                            </span>
                                          </div>
                                          {Object.entries(rev.submissions).map(([label, sub]) => (
                                            <div key={label} className="pf-verdict-entry">
                                              <div className="pf-row">
                                                <span className="pf-mono">{label}</span>
                                                <span
                                                  className={`pf-tag ${sub.status === "PASS" ? "ok" : "err"}`}
                                                >
                                                  {sub.status === "PASS" ? "Approved" : "Rejected"} ·{" "}
                                                  {formatScore(sub.score, sub.scoreScale)}
                                                </span>
                                              </div>
                                              {sub.blockingFindings.length > 0 && (
                                                <ul className="pf-finding-list">
                                                  {sub.blockingFindings.map((finding, fIdx) => (
                                                    <li key={fIdx}>
                                                      <InlineRichText text={finding} />
                                                    </li>
                                                  ))}
                                                </ul>
                                              )}
                                              {sub.notes && (
                                                <div className="pf-muted">
                                                  <InlineRichText text={sub.notes} />
                                                </div>
                                              )}
                                              {sub.commandsRun.length > 0 && (
                                                <details className="pf-checks-details">
                                                  <summary className="pf-mono pf-faint">
                                                    Checks run ({sub.commandsRun.length}{" "}
                                                    {sub.commandsRun.length === 1 ? "command" : "commands"})
                                                  </summary>
                                                  <ul className="pf-checks-list">
                                                    {sub.commandsRun.map((cmd, cIdx) => (
                                                      <li key={cIdx} className="pf-mono">
                                                        {cmd}
                                                      </li>
                                                    ))}
                                                  </ul>
                                                </details>
                                              )}
                                            </div>
                                          ))}
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>
                              )}

                              {taskDetail.brief && (
                                <details className="pf-checks-details">
                                  <summary className="pf-detail-label" style={{ cursor: "pointer", marginBottom: 0 }}>
                                    Task Specification
                                  </summary>
                                  <pre className="pf-diff-pre">{taskDetail.brief.trim()}</pre>
                                </details>
                              )}

                              {taskDetail.submissions.length > 0 && (
                                <div>
                                  <div className="pf-detail-label">Code Submissions</div>
                                  {taskDetail.submissions.map((sub) => (
                                    <div key={sub.label} className="pf-verdict-entry">
                                      <div className="pf-row">
                                        <span className="pf-mono" style={{ fontWeight: 600 }}>
                                          {sub.label} · {sub.commitSha.slice(0, 10)} ({sub.commitCount}{" "}
                                          {sub.commitCount === 1 ? "commit" : "commits"})
                                        </span>
                                      </div>
                                      {sub.diffStat && <pre className="pf-diff-pre">{sub.diffStat}</pre>}
                                      {sub.diffPreview && (
                                        <details>
                                          <summary
                                            className="pf-muted"
                                            style={{ cursor: "pointer", fontSize: 11.5 }}
                                          >
                                            View code diff{sub.diffTruncated ? " (truncated)" : ""}
                                          </summary>
                                          <pre className="pf-diff-pre">{sub.diffPreview}</pre>
                                        </details>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </>
                          ) : (
                            <div className="pf-muted">No review details recorded yet.</div>
                          )}
                        </div>
                      )}

                      {!nested && priorAttempts.length > 0 && chainOpen && (
                        <div className="pf-chain-list">
                          <div className="pf-detail-label">Earlier Attempts</div>
                          <div className="pf-list">
                            {priorAttempts.map((prev) => renderTaskCard(prev, true))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                };

                return renderTaskCard(task, false);
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/* ---------- Release Queue (Batches <= 3 + Cross-OS Bisect) ---------- */

interface QueuePanelProps {
  repo: ActiveRepoSnapshot;
  canMessage: boolean;
  busy: boolean;
  onInitQueue: () => void;
  onInstallTemplates: (opts: { prePushHook?: boolean; matrixWorkflow?: boolean; force?: boolean }) => void;
  onDispatchPrompt: (prompt: string, label: string) => void;
}

export function QueuePanel({
  repo,
  canMessage,
  busy,
  onInitQueue,
  onInstallTemplates,
  onDispatchPrompt,
}: QueuePanelProps) {
  const [confirmHookOverwrite, setConfirmHookOverwrite] = useState(false);
  const { queue } = repo;
  const slots = [0, 1, 2].map((i) => queue.pending[i] ?? null);
  const overflowPending = queue.pending.slice(3);

  const handleInstallPrePush = () => {
    if (repo.hasCustomPrePushHook) {
      setConfirmHookOverwrite(true);
      return;
    }
    onInstallTemplates({ prePushHook: true });
  };

  return (
    <>
      <div className="pf-section">
        <div className="pf-section-head">
          <div>
            <h2 className="pf-section-title">Next Release Batch (Up to 3 Changes)</h2>
            <div className="pf-section-sub">
              Every batch is tested at one exact commit on Linux, macOS, and Windows. Failing batches split automatically to block only the broken change.
            </div>
          </div>
          <div className="pf-controls">
            {!queue.initialized && (
              <button className="pf-btn sm" disabled={busy} onClick={onInitQueue}>Enable Queue</button>
            )}
            <button
              className="pf-btn sm"
              disabled={busy || repo.hasPrePushHook}
              onClick={handleInstallPrePush}
            >
              {repo.hasPrePushHook ? "Direct push blocked" : "Block direct push"}
            </button>
            <button
              className="pf-btn sm"
              disabled={busy || repo.hasMatrixWorkflow}
              onClick={() => onInstallTemplates({ matrixWorkflow: true })}
            >
              {repo.hasMatrixWorkflow ? "3-OS tests enabled" : "Install 3-OS tests"}
            </button>
            <button
              className="pf-btn sm primary"
              disabled={busy || queue.pending.length === 0}
              onClick={() =>
                onDispatchPrompt(
                  `/factory-merge-queue Process pending merge queue batch (max 3) in ${repo.path} across Linux, macOS, and Windows.`,
                  "Started 3-OS release check",
                )
              }
            >
              {canMessage ? "Test & Ship Batch" : "Copy Ship Prompt"}
            </button>
          </div>
        </div>

        {confirmHookOverwrite && (
          <div className="pf-confirm-bar">
            <span>
              An existing custom <code className="pf-mono">.git/hooks/pre-push</code> hook was found. Replace it with the signed release-queue guard?
            </span>
            <div className="pf-controls">
              <button
                className="pf-btn sm primary"
                disabled={busy}
                onClick={() => {
                  setConfirmHookOverwrite(false);
                  onInstallTemplates({ prePushHook: true, force: true });
                }}
              >
                Replace Hook
              </button>
              <button className="pf-btn sm ghost" onClick={() => setConfirmHookOverwrite(false)}>
                Cancel
              </button>
            </div>
          </div>
        )}

        <div className="pf-tray">
          {slots.map((item, idx) =>
            item ? (
              <div key={item.commitSha} className="pf-slot">
                <div className="pf-row">
                  <span className="pf-mono pf-faint">SLOT 0{idx + 1}</span>
                  <span className="pf-tag">
                    <span className={`pf-dot ${item.engine}`} />
                    {formatEngineLabel(item.engine)}
                  </span>
                </div>
                <div style={{ fontWeight: 600 }}>{humanizeSlug(item.taskId)}</div>
                <div className="pf-mono pf-muted">{item.taskId} · {item.commitSha.slice(0, 8)}</div>
              </div>
            ) : (
              <div key={idx} className="pf-slot empty">
                <span className="pf-mono">SLOT 0{idx + 1} · OPEN</span>
              </div>
            ),
          )}
        </div>

        {overflowPending.length > 0 && (
          <div className="pf-overflow-queue">
            <div className="pf-row">
              <span className="pf-mono pf-muted" style={{ fontWeight: 600 }}>
                WAITING BEHIND NEXT BATCH (+{overflowPending.length})
              </span>
              <span className="pf-mono pf-faint">{queue.pending.length} total waiting</span>
            </div>
            <div className="pf-list">
              {overflowPending.map((item, idx) => (
                <div key={item.commitSha} className="pf-list-row" style={{ padding: "8px 12px" }}>
                  <div className="pf-row">
                    <div className="pf-row-left">
                      <span className="pf-mono pf-faint">#{idx + 4}</span>
                      <span className={`pf-dot ${item.engine}`} />
                      <span style={{ fontWeight: 600 }}>{humanizeSlug(item.taskId)}</span>
                      <span className="pf-mono pf-faint">{item.taskId}</span>
                    </div>
                    <span className="pf-mono pf-muted">{item.commitSha.slice(0, 8)}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {queue.rejected.length > 0 && (
        <div className="pf-section">
          <div className="pf-section-head">
            <div>
              <h2 className="pf-section-title">Caught &amp; Blocked ({queue.rejected.length})</h2>
              <div className="pf-section-sub">Removed from the batch automatically so healthy changes could still ship</div>
            </div>
          </div>
          <div className="pf-list">
            {queue.rejected.map((rej) => (
              <div key={`${rej.batchId}-${rej.taskId}`} className="pf-list-row">
                <div className="pf-row">
                  <div className="pf-row-left">
                    <span className="pf-dot err" />
                    <span style={{ fontWeight: 600 }}>{humanizeSlug(rej.taskId)}</span>
                    <span className="pf-tag">{formatEngineLabel(rej.engine)}</span>
                    {rej.failedPlatforms.map((fp) => (
                      <span key={fp.platform} className="pf-tag err">
                        {fp.platform} failed (exit {fp.exitCode})
                      </span>
                    ))}
                  </div>
                  <button
                    className="pf-btn sm"
                    onClick={() =>
                      onDispatchPrompt(
                        `/factory-task Fix evicted ${rej.engine} task "${rej.taskId}" in ${repo.path}. Failure: ${rej.failedPlatforms.map((f) => `${f.platform} (${f.log})`).join("; ")}.`,
                        `Sent fix task for ${rej.taskId}`,
                      )
                    }
                  >
                    {canMessage ? "Fix in New Task" : "Copy Fix Prompt"}
                  </button>
                </div>
                {rej.failedPlatforms[0]?.log && (
                  <div className="pf-mono pf-muted" style={{ paddingLeft: 14 }}>
                    {rej.failedPlatforms[0].log}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="pf-section">
        <div className="pf-section-head">
          <div>
            <h2 className="pf-section-title">Shipped to {queue.mainBranch} ({queue.landed.length})</h2>
            <div className="pf-section-sub">Verified at the exact same commit across Linux, macOS, and Windows</div>
          </div>
        </div>
        {queue.landed.length === 0 ? (
          <div className="pf-muted">No batches have shipped yet.</div>
        ) : (
          <div className="pf-list">
            {queue.landed.map((batch) => (
              <div key={`${batch.batchId}-${batch.landingSha}`} className="pf-list-row">
                <div className="pf-row">
                  <div className="pf-row-left">
                    <span className="pf-dot ok" />
                    <span style={{ fontWeight: 600 }}>
                      {batch.commits.map((c) => humanizeSlug(c.taskId)).join(", ") || batch.batchId}
                    </span>
                    <span className="pf-mono pf-muted">
                      {queue.mainBranch}@{batch.landingSha.slice(0, 8)}
                    </span>
                  </div>
                  <div className="pf-row-left">
                    {((batch.requiredPlatforms?.length
                      ? batch.requiredPlatforms
                      : ["linux", "macos", "windows"]) as Array<"linux" | "macos" | "windows">).map(
                      (os) => (
                        <span
                          key={os}
                          className={`pf-tag ${batch.osResults?.[os]?.status === "PASS" ? "ok" : "err"}`}
                        >
                          {os === "macos" ? "macOS" : os.charAt(0).toUpperCase() + os.slice(1)}{" "}
                          {batch.osResults?.[os]?.status === "PASS" ? "passed" : "failed"}
                        </span>
                      ),
                    )}
                  </div>
                </div>
                <div className="pf-row">
                  <span className="pf-mono pf-faint">
                    Batch {batch.batchId}
                    {batch.commits.length > 0
                      ? ` · ${batch.commits.map((c) => c.taskId).join(", ")}`
                      : ""}
                  </span>
                  <span className="pf-mono pf-faint" title={batch.landedAt}>
                    {formatShortTime(batch.landedAt)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

/* ---------- Rules & Tests (Judgment vs Code + Blind A/B) ---------- */

interface SkillsPanelProps {
  repo: ActiveRepoSnapshot;
  pstackHealth: PstackHealth;
  canMessage: boolean;
  busy: boolean;
  onOpenFile: (absPath: string) => void;
  onBootstrapDocs: (opts: { principles?: boolean; goals?: boolean }) => void;
  onDispatchPrompt: (prompt: string, label: string) => void;
  onCheckBlinding: (
    text: string,
  ) => Promise<{ ok: boolean; leaks: Array<{ word: string; context: string }> }>;
}

export function SkillsPanel({
  repo,
  pstackHealth,
  canMessage,
  busy,
  onOpenFile,
  onBootstrapDocs,
  onDispatchPrompt,
  onCheckBlinding,
}: SkillsPanelProps) {
  const [scannerOpen, setScannerOpen] = useState(false);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [probeText, setProbeText] = useState("");
  const [probeResult, setProbeResult] = useState<{
    ok: boolean;
    leaks: Array<{ word: string; context: string }>;
  } | null>(null);

  const runProbe = async () => {
    const res = await onCheckBlinding(probeText);
    setProbeResult(res);
  };

  return (
    <>
      <div className="pf-grid-2">
        <div className="pf-engine-card">
          <div className="pf-engine-rail" style={{ background: "var(--fg)" }} />
          <div className="pf-row">
            <span style={{ fontWeight: 600 }}>Human judgment lives in rules</span>
            <span className="pf-tag ok">3 core skills</span>
          </div>
          <div className="pf-muted">
            Write down project tradeoffs and measurable goals so AI agents make consistent decisions without micromanagement.
          </div>
          <div className="pf-row-left">
            <span className={`pf-tag ${pstackHealth.threeNewSkillsPresent.designPrinciples ? "ok" : "err"}`}>
              Principles
            </span>
            <span className={`pf-tag ${pstackHealth.threeNewSkillsPresent.projectGoals ? "ok" : "err"}`}>
              Goals
            </span>
            <span className={`pf-tag ${pstackHealth.threeNewSkillsPresent.empiricalResearch ? "ok" : "err"}`}>
              Research
            </span>
          </div>
          <div className="pf-controls" style={{ paddingTop: 4 }}>
            {repo.principlesFile ? (
              <button className="pf-btn sm" onClick={() => onOpenFile(repo.principlesFile!)}>
                Open Principles ({repo.principles.length})
              </button>
            ) : (
              <button
                className="pf-btn sm primary"
                disabled={busy}
                onClick={() => onBootstrapDocs({ principles: true })}
              >
                Create Principles
              </button>
            )}
            {repo.goalsFile ? (
              <button className="pf-btn sm" onClick={() => onOpenFile(repo.goalsFile!)}>
                Open Goals ({repo.goals.length})
              </button>
            ) : (
              <button
                className="pf-btn sm"
                disabled={busy}
                onClick={() => onBootstrapDocs({ goals: true })}
              >
                Create Goals
              </button>
            )}
          </div>
        </div>

        <div className="pf-engine-card">
          <div className="pf-engine-rail" style={{ background: "var(--line-strong)" }} />
          <div className="pf-row">
            <span style={{ fontWeight: 600 }}>Repeatable rules live in code</span>
            <span className="pf-tag">enforced automatically</span>
          </div>
          <div className="pf-muted">
            Whenever an AI repeats a mechanical mistake, turn it into a test, type check, or git hook instead of adding longer instructions.
          </div>
          <div className="pf-controls" style={{ paddingTop: 4 }}>
            <button
              className="pf-btn sm"
              onClick={() =>
                onDispatchPrompt(
                  `/correct Audit repeated agent mistakes in ${repo.path} and enforce them in code, types, lints, or tests.`,
                  "Started code-rule audit",
                )
              }
            >
              {canMessage ? "Turn Mistakes into Tests" : "Copy Audit Prompt"}
            </button>
          </div>
        </div>
      </div>

      <div className="pf-section">
        <div className="pf-section-head">
          <div>
            <h2 className="pf-section-title">Blind Rule A/B Tests ({repo.skillAbRuns.length})</h2>
            <div className="pf-section-sub">
              Every edit to a rule or skill is tested blind against the original across real tasks. Only strict wins with zero regressions are kept.
            </div>
          </div>
          <div className="pf-controls">
            <button className="pf-btn sm" onClick={() => setScannerOpen((v) => !v)}>
              {scannerOpen ? "Close Leak Check" : "Check Prompt Leaks"}
            </button>
            <button
              className="pf-btn sm primary"
              onClick={() =>
                onDispatchPrompt(
                  `/factory-skill-ab Propose a skill edit and run a blind A/B test in ${repo.path}. Ship only if strictly better.`,
                  "Started blind rule test",
                )
              }
            >
              {canMessage ? "Test a Rule Edit" : "Copy A/B Prompt"}
            </button>
          </div>
        </div>

        {scannerOpen && (
          <div className="pf-drawer">
            <div className="pf-field">
              <label htmlFor="pf-leak-probe">
                Paste a test prompt to verify it sounds natural and does not reveal it is an experiment
              </label>
              <textarea
                id="pf-leak-probe"
                className="pf-textarea"
                rows={2}
                placeholder="e.g. Add cursor pagination to the orders endpoint..."
                value={probeText}
                onChange={(e) => setProbeText(e.target.value)}
              />
            </div>
            <div className="pf-row">
              <button className="pf-btn sm" disabled={!probeText.trim()} onClick={runProbe}>
                Check Prompt
              </button>
              {probeResult && (
                <span className={`pf-tag ${probeResult.ok ? "ok" : "err"}`}>
                  {probeResult.ok
                    ? "Natural prompt · 0 test-leak words"
                    : `Remove experiment words: ${probeResult.leaks.map((l) => l.word).join(", ")}`}
                </span>
              )}
            </div>
          </div>
        )}

        {repo.skillAbRuns.length === 0 ? (
          <div className="pf-muted">No blind rule A/B tests have run yet.</div>
        ) : (
          <div className="pf-list">
            {repo.skillAbRuns.map((run) => {
              const total = Math.max(run.tally.totalTasks, 1);
              const kept = run.decision === "SHIP";
              const dropped = run.decision === "DROP";
              const isOpen = expandedRunId === run.runId;
              return (
                <div key={run.runId} className="pf-list-row">
                  <div className="pf-row">
                    <div className="pf-row-left">
                      <span className={`pf-tag ${kept ? "ok" : dropped ? "err" : "warn"}`}>
                        {kept ? "Kept edit" : dropped ? "Rejected edit" : "Testing"}
                      </span>
                      <span style={{ fontWeight: 600 }}>{humanizeSlug(run.skillName)}</span>
                      <span className="pf-mono pf-faint">{run.skillName}</span>
                    </div>
                    <div className="pf-controls">
                      <span className="pf-mono pf-muted">
                        {run.tally.candidateWins} wins · {run.tally.baselineWins} losses · {run.tally.ties} ties
                      </span>
                      {run.breakdown.length > 0 && (
                        <button
                          className="pf-btn sm ghost"
                          aria-expanded={isOpen}
                          onClick={() => setExpandedRunId(isOpen ? null : run.runId)}
                        >
                          {isOpen ? "Hide breakdown" : "Why?"}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="pf-ab-track">
                    <div className="pf-ab-win" style={{ width: `${(run.tally.candidateWins / total) * 100}%` }} />
                    <div className="pf-ab-tie" style={{ width: `${(run.tally.ties / total) * 100}%` }} />
                    <div className="pf-ab-loss" style={{ width: `${(run.tally.baselineWins / total) * 100}%` }} />
                  </div>
                  <div className="pf-row">
                    <span className="pf-muted">{run.reason}</span>
                    <span className="pf-mono pf-faint">
                      Judge: {formatModelName(run.judgeModel)}
                      {run.decidedAt ? ` · ${formatShortTime(run.decidedAt)}` : ""}
                    </span>
                  </div>

                  {isOpen && run.breakdown.length > 0 && (
                    <div className="pf-detail-drawer">
                      <div className="pf-detail-label">Per-Task Blind Judging Breakdown</div>
                      <div className="pf-list">
                        {run.breakdown.map((b) => {
                          const winLabel =
                            b.unblindedWinner === "candidate"
                              ? "Edited rule won"
                              : b.unblindedWinner === "baseline"
                                ? "Original rule won"
                                : "Tie";
                          const winCls =
                            b.unblindedWinner === "candidate"
                              ? "ok"
                              : b.unblindedWinner === "baseline"
                                ? "err"
                                : "warn";
                          return (
                            <div key={b.taskId} className="pf-list-row" style={{ padding: "8px 11px", gap: 4 }}>
                              <div className="pf-row">
                                <span style={{ fontWeight: 600 }}>{humanizeSlug(b.taskId)}</span>
                                <div className="pf-row-left">
                                  <span className={`pf-tag ${winCls}`}>{winLabel}</span>
                                  {b.candidateGuardrail !== "PASS" && (
                                    <span className="pf-tag err">Safety regressed</span>
                                  )}
                                </div>
                              </div>
                              {b.rationale && <div className="pf-muted">{b.rationale}</div>}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {(repo.principles.length > 0 || repo.goals.length > 0) && (
        <>
          {repo.goals.length > 0 && (
            <div className="pf-section">
              <div className="pf-section-head">
                <h2 className="pf-section-title">Project Goals ({repo.goals.length})</h2>
                <span className="pf-mono pf-faint">docs/project-goals.md</span>
              </div>
              <div className="pf-table-wrap">
                <table className="pf-table">
                  <thead>
                    <tr>
                      <th>ID</th>
                      <th>Goal</th>
                      <th>Baseline</th>
                      <th>Target</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {repo.goals.map((g) => (
                      <tr key={g.id}>
                        <td className="pf-goal-id">
                          <div className="pf-mono" style={{ fontWeight: 600 }}>{g.id}</div>
                          {g.type && <span className="pf-tag">{g.type}</span>}
                        </td>
                        <td>
                          <div>
                            <InlineRichText text={g.goal || g.metric || "—"} />
                          </div>
                          {g.subsystem && g.subsystem !== "Overall" && (
                            <div className="pf-faint" style={{ fontSize: 11 }}>{g.subsystem}</div>
                          )}
                        </td>
                        <td className="pf-muted">
                          <InlineRichText text={g.baseline} />
                        </td>
                        <td>
                          <InlineRichText text={g.target} />
                        </td>
                        <td>
                          <span className={`pf-tag ${g.status === "met" ? "ok" : "warn"}`}>
                            {g.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {repo.principles.length > 0 && (
            <div className="pf-section">
              <div className="pf-section-head">
                <h2 className="pf-section-title">Project Principles ({repo.principles.length})</h2>
                <span className="pf-mono pf-faint">{repo.referenceCaseCount} examples</span>
              </div>
              <div className="pf-list">
                {repo.principles.map((dp) => (
                  <div key={dp.id} className="pf-list-row" style={{ gap: 4 }}>
                    <div className="pf-row">
                      <span style={{ fontWeight: 600 }}>
                        <span className="pf-mono pf-muted">{dp.id}</span> {dp.title}
                      </span>
                      <span className={`pf-tag ${dp.status === "confirmed" ? "ok" : "warn"}`}>{dp.status}</span>
                    </div>
                    {dp.rule && (
                      <div className="pf-muted">
                        <InlineRichText text={dp.rule} />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </>
  );
}

/* ---------- Activity Logbook ---------- */

export function TrailPanel({ repo }: { repo: ActiveRepoSnapshot }) {
  const [phaseFilter, setPhaseFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [showRaw, setShowRaw] = useState(false);

  const knownPhases = Array.from(
    new Set(repo.decisions.map((d) => d.phase).filter((p) => isKnownPhase(p))),
  );
  const hasOtherPhases = repo.decisions.some((d) => !isKnownPhase(d.phase));
  const rows = repo.decisions.filter((d) => {
    if (phaseFilter === "__other__") {
      if (isKnownPhase(d.phase)) return false;
    } else if (phaseFilter !== "all" && d.phase !== phaseFilter) {
      return false;
    }
    if (!query.trim()) return true;
    const q = query.trim().toLowerCase();
    return `${d.phase} ${formatPhaseLabel(d.phase)} ${d.decision} ${d.why} ${d.evidence} ${d.result}`
      .toLowerCase()
      .includes(q);
  });

  return (
    <div className="pf-section">
      <div className="pf-section-head">
        <div>
          <h2 className="pf-section-title">Activity Timeline</h2>
          <div className="pf-section-sub">
            Permanent chronological log of every review, release batch, and rule test.
          </div>
        </div>
        <div className="pf-controls">
          <input
            className="pf-input"
            aria-label="Search activity"
            placeholder="Search activity..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <select
            className="pf-select"
            aria-label="Filter activity by event type"
            value={phaseFilter}
            onChange={(e) => setPhaseFilter(e.target.value)}
          >
            <option value="all">All events ({repo.decisions.length})</option>
            {knownPhases.map((p) => (
              <option key={p} value={p}>{formatPhaseLabel(p)}</option>
            ))}
            {hasOtherPhases && <option value="__other__">Other events</option>}
          </select>
          <button
            className="pf-btn sm ghost"
            aria-pressed={showRaw}
            onClick={() => setShowRaw((v) => !v)}
          >
            {showRaw ? "Plain view" : "Technical IDs"}
          </button>
        </div>
      </div>

      {repo.decisions.length === 0 ? (
        <div className="pf-muted">No activity recorded yet.</div>
      ) : rows.length === 0 ? (
        <div className="pf-muted">No matching events.</div>
      ) : (
        <div className="pf-table-wrap">
          <table className="pf-table">
            <thead>
              <tr>
                <th>When</th>
                <th>Event</th>
                <th>Summary</th>
                {showRaw && <th>Reference</th>}
                <th>Outcome</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const badge = formatResultBadge(r.result);
                const outcomeText = showRaw ? r.result.trim() : badge.label;
                return (
                  <tr key={`${r.ts}-${i}`}>
                    <td className="pf-mono pf-faint" style={{ whiteSpace: "nowrap" }} title={r.ts}>
                      {formatShortTime(r.ts)}
                    </td>
                    <td>
                      <span className="pf-tag">{showRaw ? r.phase : formatPhaseLabel(r.phase)}</span>
                    </td>
                    <td>
                      <div>{r.decision}</div>
                      {r.why && <div className="pf-muted" style={{ fontSize: 11.5 }}>{r.why}</div>}
                    </td>
                    {showRaw && <td className="pf-mono pf-muted">{r.evidence}</td>}
                    <td>
                      {outcomeText ? (
                        <span className={`pf-tag ${badge.cls}`}>{outcomeText}</span>
                      ) : (
                        <span className="pf-faint">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
