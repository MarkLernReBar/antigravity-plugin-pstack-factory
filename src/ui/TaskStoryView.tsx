import type {
  ActiveRepoSnapshot,
  LiveThreadEvent,
  LiveThreadSnapshot,
  TaskDetailPayload,
  TaskSnapshot,
} from "../core/types.js";
import {
  cleanPreviewText,
  formatElapsed,
  formatEngineLabel,
  formatLiveProgressText,
  formatModelName,
  formatReviewerBrief,
  formatScore,
  formatShortTime,
  formatTaskStage,
} from "./humanize.js";

function InlineCode({ text }: { text: string }) {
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

function summarizeDiffStat(diffStat: string): string {
  const lines = diffStat
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const summaryLine = lines[lines.length - 1] ?? "";
  if (/file[s]?\s+changed/i.test(summaryLine)) return summaryLine;
  if (lines.length > 0) return `${lines.length} changed paths`;
  return "No diff summary recorded";
}

function eventKindLabel(kind: LiveThreadEvent["kind"]): { label: string; cls: string } {
  switch (kind) {
    case "focus":
      return { label: "Focus", cls: "warn" };
    case "running":
      return { label: "Running", cls: "warn" };
    case "command":
      return { label: "Check", cls: "" };
    case "edit":
      return { label: "Edited", cls: "ok" };
    case "read":
      return { label: "Read", cls: "" };
    case "agent":
      return { label: "Spawned", cls: "" };
    case "message":
      return { label: "Reported", cls: "ok" };
    case "update":
      return { label: "Update", cls: "" };
    case "thought":
      return { label: "Thinking", cls: "" };
    case "error":
      return { label: "Error", cls: "err" };
  }
}

function buildPlainNarrative(
  task: TaskSnapshot,
  threads: TaskDetailPayload["threads"] | null,
): string {
  const r1 = task.reviewers.reviewer1;
  const r2 = task.reviewers.reviewer2;
  const runningSeats = (["builderA", "builderB", "reviewer1", "reviewer2"] as const).filter(
    (s) => threads?.[s]?.status === "running",
  );

  if (runningSeats.length > 0) {
    const names = runningSeats.map((s) =>
      s === "builderA"
        ? "Builder A"
        : s === "builderB"
          ? "Builder B"
          : s === "reviewer1"
            ? "Reviewer 1"
            : "Reviewer 2",
    );
    const activeLead = threads?.[runningSeats[0]!]?.currentAction;
    return `${names.join(" and ")} ${names.length === 1 ? "is" : "are"} streaming live right now.${activeLead ? ` Latest step: ${cleanPreviewText(activeLead, 130)}` : ""}`;
  }

  if (task.stage === "building" || task.stage === "reviewing") {
    return `${formatLiveProgressText(task)}.`;
  }

  if (task.stage === "landed") {
    return `Two isolated builders produced independent solutions, both reviewers approved the winning fix, and the release queue shipped commit ${task.commitSha ?? ""}.`;
  }

  if (task.stage === "queued") {
    return `Both independent reviewers approved this change. It is now waiting in the release queue for cross-OS verification.`;
  }

  if (task.stage === "admitted") {
    const winner =
      task.winnerSeat === "builderA"
        ? `Builder A (${formatModelName(task.seats.builderA)})`
        : task.winnerSeat === "builderB"
          ? `Builder B (${formatModelName(task.seats.builderB)})`
          : "the winning builder";
    if (r1 && r2) {
      return `Two isolated builders created competing solutions. Both independent reviewers verified the code (${formatScore(r1.score, r1.scoreScale)} and ${formatScore(r2.score, r2.scoreScale)} across ${r1.commandsCount + r2.commandsCount} checks) and selected ${winner}.`;
    }
    return `Passed both independent reviewers and is ready for the release queue.`;
  }

  if (task.stage === "rejected") {
    const parts = [
      formatReviewerBrief("Reviewer 1", r1),
      formatReviewerBrief("Reviewer 2", r2),
    ].filter(Boolean);
    const reason = task.blockingSummary[0]
      ? ` Key issue found: ${cleanPreviewText(task.blockingSummary[0], 150)}`
      : "";
    return `${parts.length > 0 ? `${parts.join("; ")}.` : "Independent reviewers found blocking defects."}${reason}`;
  }

  if (task.stage === "evicted") {
    return "Passed AI review, but failed automated cross-OS verification in the release queue and was automatically removed to keep the branch safe.";
  }

  return "Temporary builder and review workspaces for this historical task were cleaned up from disk.";
}

function ThreadStreamCard({
  roleLabel,
  assignedModel,
  thread,
  badgeText,
  badgeCls,
  winnerTag,
}: {
  roleLabel: string;
  assignedModel: string;
  thread: LiveThreadSnapshot | null;
  badgeText: string;
  badgeCls: string;
  winnerTag?: boolean;
}) {
  const isLive = thread?.status === "running";
  return (
    <div className={`pf-thread-card ${isLive ? "live" : ""}`}>
      <div className="pf-row">
        <div className="pf-row-left" style={{ gap: 6 }}>
          <span className={`pf-dot ${isLive ? "warn" : badgeCls || ""}`} />
          <span style={{ fontWeight: 600, fontSize: 12.5 }}>{roleLabel}</span>
          {winnerTag && <span className="pf-tag ok">Selected</span>}
        </div>
        <div className="pf-row-left" style={{ gap: 6 }}>
          <span className={`pf-tag ${isLive ? "warn" : badgeCls}`}>
            {isLive ? "Streaming live" : badgeText}
          </span>
        </div>
      </div>

      <div className="pf-row" style={{ fontSize: 11.5 }}>
        <span className="pf-mono pf-muted">
          {thread?.model || formatModelName(assignedModel)}
        </span>
        {thread && (
          <span className="pf-mono pf-faint">
            thread {thread.shortId} · {thread.stepCount} steps · {formatShortTime(thread.lastActivityAt)}
          </span>
        )}
      </div>

      {thread ? (
        <>
          <div className="pf-thread-action">
            <InlineCode text={cleanPreviewText(thread.currentAction, 165)} />
          </div>

          {thread.filesTouched.length > 0 && (
            <div className="pf-row-left" style={{ gap: 4 }}>
              <span className="pf-faint" style={{ fontSize: 10.5 }}>Files:</span>
              {thread.filesTouched.slice(0, 4).map((f) => (
                <code key={f} className="pf-code-inline" style={{ fontSize: 10.5 }}>
                  {f}
                </code>
              ))}
              {thread.filesTouched.length > 4 && (
                <span className="pf-faint" style={{ fontSize: 10.5 }}>
                  +{thread.filesTouched.length - 4} more
                </span>
              )}
            </div>
          )}

          {thread.events.length > 0 && (
            <div className="pf-thread-feed" aria-label={`${roleLabel} live activity stream`}>
              {thread.events.slice(0, 8).map((ev, idx) => {
                const k = eventKindLabel(ev.kind);
                return (
                  <div key={`${ev.ts}-${idx}`} className="pf-thread-event">
                    <span className={`pf-tag ${k.cls}`} style={{ fontSize: 10, padding: "1px 5px" }}>
                      {k.label}
                    </span>
                    <span className="pf-thread-event-text">{ev.text}</span>
                    <span className="pf-mono pf-faint" style={{ fontSize: 10, whiteSpace: "nowrap" }}>
                      {formatShortTime(ev.ts).replace(/^.*,\s*/, "")}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </>
      ) : (
        <div className="pf-muted" style={{ fontSize: 12 }}>
          No live Antigravity subagent transcript matched for this seat yet.
        </div>
      )}
    </div>
  );
}

interface TaskStoryViewProps {
  repo: ActiveRepoSnapshot;
  task: TaskSnapshot;
  detail: TaskDetailPayload | null;
  loading: boolean;
  busy: boolean;
  onBack: () => void;
  onSelectTask: (taskId: string) => void;
  onEnqueueTask: (taskId: string) => void;
}

export function TaskStoryView({
  repo,
  task,
  detail,
  loading,
  busy,
  onBack,
  onSelectTask,
  onEnqueueTask,
}: TaskStoryViewProps) {
  const stageInfo = formatTaskStage(task.stage);
  const chainTasks = repo.tasks
    .filter((t) => t.chainKey === task.chainKey)
    .slice()
    .sort((a, b) => a.attemptNumber - b.attemptNumber);

  // Merge freshest live threads from repo.liveThreads with detail.threads
  const repoTaskThreads = repo.liveThreads?.byTask?.[task.taskId] ?? {};
  const threads: TaskDetailPayload["threads"] = {
    builderA: repoTaskThreads.builderA ?? detail?.threads?.builderA ?? null,
    builderB: repoTaskThreads.builderB ?? detail?.threads?.builderB ?? null,
    reviewer1: repoTaskThreads.reviewer1 ?? detail?.threads?.reviewer1 ?? null,
    reviewer2: repoTaskThreads.reviewer2 ?? detail?.threads?.reviewer2 ?? null,
  };

  const anyStreaming = Object.values(threads).some((t) => t?.status === "running");
  const goalText = detail?.plainGoal || task.summary || "Deliver the requested repository change safely.";
  const narrative = buildPlainNarrative(task, threads);

  const step1State =
    task.stage === "building"
      ? "active"
      : task.stage === "archived"
        ? "done"
        : "done";
  const step2State =
    task.stage === "reviewing"
      ? "active"
      : task.stage === "rejected"
        ? "err"
        : task.stage === "admitted" || task.stage === "queued" || task.stage === "landed" || task.stage === "evicted"
          ? "done"
          : "pending";
  const step3State =
    task.stage === "queued"
      ? "active"
      : task.stage === "evicted"
        ? "err"
        : task.stage === "landed"
          ? "done"
          : "pending";
  const step4State = task.stage === "landed" ? "done" : "pending";

  const elapsed =
    task.stage === "building" || task.stage === "reviewing" ? formatElapsed(task.createdAt) : "";

  const r1 = task.reviewers.reviewer1;
  const r2 = task.reviewers.reviewer2;

  return (
    <div className="pf-section">
      {/* Top Breadcrumb + Action Bar */}
      <div className="pf-story-header">
        <div className="pf-row">
          <div className="pf-row-left" style={{ gap: 8 }}>
            <button className="pf-btn sm" onClick={onBack}>
              ← Back
            </button>
            <span className={`pf-dot ${task.engine}`} />
            <h2 className="pf-story-title">{task.title}</h2>
            <span className={`pf-tag ${stageInfo.cls}`}>{stageInfo.label}</span>
            <span className="pf-tag">{formatEngineLabel(task.engine)}</span>
            {elapsed && <span className="pf-tag warn">{elapsed} elapsed</span>}
          </div>
          <div className="pf-controls">
            <span className="pf-mono pf-faint">{formatShortTime(task.createdAt)}</span>
            {task.stage === "admitted" && task.hasAdmission && (
              <button
                className="pf-btn sm primary"
                disabled={busy}
                onClick={() => onEnqueueTask(task.taskId)}
              >
                Add to Queue
              </button>
            )}
          </div>
        </div>

        {/* Attempt Timeline Switcher for Multi-Attempt Chains */}
        {chainTasks.length > 1 && (
          <div className="pf-row-left" style={{ gap: 6, paddingTop: 4 }}>
            <span className="pf-faint" style={{ fontSize: 11 }}>Attempts:</span>
            {chainTasks.map((ct) => {
              const st = formatTaskStage(ct.stage);
              const isCur = ct.taskId === task.taskId;
              return (
                <button
                  key={ct.taskId}
                  className={`pf-chip ${isCur ? "active" : ""}`}
                  onClick={() => onSelectTask(ct.taskId)}
                >
                  <span className={`pf-dot ${st.cls || ""}`} />
                  Attempt {ct.attemptNumber} · {st.label}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* 1. Plain-Language Story Card + 4-Stage Journey */}
      <div className="pf-story-card">
        <div className="pf-story-block">
          <div className="pf-detail-label">What this task is trying to do</div>
          <div className="pf-story-goal">
            <InlineCode text={goalText} />
          </div>
        </div>

        <div className="pf-story-block">
          <div className="pf-detail-label">What is happening right now</div>
          <div className="pf-story-narrative">
            <InlineCode text={narrative} />
          </div>
        </div>

        <div className="pf-stepper" role="list" aria-label="Task progress stages">
          {(
            [
              { num: "1", title: "Isolated Build", sub: "2 AIs behind wall", st: step1State },
              { num: "2", title: "Independent Review", sub: "2 different AIs", st: step2State },
              { num: "3", title: "Release Queue", sub: "Cross-OS test batch", st: step3State },
              { num: "4", title: `Shipped to ${repo.queue.mainBranch}`, sub: task.commitSha || "Protected branch", st: step4State },
            ] as const
          ).map((step) => (
            <div key={step.num} className={`pf-step ${step.st}`} role="listitem">
              <div className="pf-step-head">
                <span className="pf-step-num">{step.st === "done" ? "✓" : step.st === "err" ? "!" : step.num}</span>
                <span className="pf-step-title">{step.title}</span>
              </div>
              <div className="pf-step-sub">{step.sub}</div>
            </div>
          ))}
        </div>
      </div>

      {/* 2. Live Streaming AI Threads (2x2 Control Room) */}
      <div className="pf-section">
        <div className="pf-section-head">
          <div>
            <h3 className="pf-section-title">
              AI Worker &amp; Reviewer Threads
            </h3>
            <div className="pf-section-sub">
              {anyStreaming
                ? "Live real-time step stream directly from active Antigravity subagent threads."
                : "Plain-language replay of what each isolated builder and independent reviewer actually did."}
            </div>
          </div>
          {anyStreaming && (
            <span className="pf-tag warn">
              <span className="pf-dot warn" /> Streaming live (2s)
            </span>
          )}
        </div>

        <div className="pf-grid-2">
          <div className="pf-thread-col">
            <ThreadStreamCard
              roleLabel="Builder A"
              assignedModel={task.seats.builderA}
              thread={threads.builderA}
              badgeText={
                task.stage === "building"
                  ? task.liveProgress?.builderACommitted
                    ? "Committed"
                    : "Working"
                  : "Finished"
              }
              badgeCls={
                task.stage === "building" && !task.liveProgress?.builderACommitted ? "warn" : "ok"
              }
              winnerTag={task.winnerSeat === "builderA"}
            />
            <div className="pf-wall-divider" title="Builder A and Builder B work in isolated clones">
              <span className="pf-wall-label">physical wall · cannot see each other</span>
            </div>
            <ThreadStreamCard
              roleLabel="Builder B"
              assignedModel={task.seats.builderB}
              thread={threads.builderB}
              badgeText={
                task.liveProgress?.builderBCommitted === null
                  ? "Single-builder mode"
                  : task.stage === "building"
                    ? task.liveProgress?.builderBCommitted
                      ? "Committed"
                      : "Working"
                    : "Finished"
              }
              badgeCls={
                task.liveProgress?.builderBCommitted === null
                  ? ""
                  : task.stage === "building" && !task.liveProgress?.builderBCommitted
                    ? "warn"
                    : "ok"
              }
              winnerTag={task.winnerSeat === "builderB"}
            />
          </div>

          <div className="pf-thread-col">
            <ThreadStreamCard
              roleLabel="Reviewer 1"
              assignedModel={task.seats.reviewer1}
              thread={threads.reviewer1}
              badgeText={
                r1
                  ? `${r1.status === "PASS" ? "Approved" : "Blocked"} · ${formatScore(r1.score, r1.scoreScale)}`
                  : task.stage === "reviewing"
                    ? "Reviewing"
                    : "Waiting"
              }
              badgeCls={
                r1 ? (r1.status === "PASS" ? "ok" : "err") : task.stage === "reviewing" ? "warn" : ""
              }
            />
            <ThreadStreamCard
              roleLabel="Reviewer 2"
              assignedModel={task.seats.reviewer2}
              thread={threads.reviewer2}
              badgeText={
                r2
                  ? `${r2.status === "PASS" ? "Approved" : "Blocked"} · ${formatScore(r2.score, r2.scoreScale)}`
                  : task.stage === "reviewing"
                    ? "Reviewing"
                    : "Waiting"
              }
              badgeCls={
                r2 ? (r2.status === "PASS" ? "ok" : "err") : task.stage === "reviewing" ? "warn" : ""
              }
            />
          </div>
        </div>
      </div>

      {/* 3. Plain-Language Reviewer Verdicts & Code Submissions */}
      {loading ? (
        <div className="pf-muted">Loading reviewer reports and code diff…</div>
      ) : detail ? (
        <>
          {detail.reconciledNote && (
            <div className="pf-verdict-strip">
              <span>{detail.reconciledNote}</span>
            </div>
          )}

          {(detail.verdicts.reviewer1 || detail.verdicts.reviewer2) && (
            <div className="pf-section">
              <div className="pf-section-head">
                <div>
                  <h3 className="pf-section-title">Why the Reviewers Decided</h3>
                  <div className="pf-section-sub">
                    Both independent reviewers run real tests against both blind submissions before voting.
                  </div>
                </div>
              </div>
              <div className="pf-grid-2">
                {(["reviewer1", "reviewer2"] as const).map((seat) => {
                  const rev = detail.verdicts[seat];
                  if (!rev) return null;
                  return (
                    <div key={seat} className="pf-seat-col">
                      <div className="pf-row">
                        <span style={{ fontWeight: 600 }}>
                          {seat === "reviewer1" ? "Reviewer 1" : "Reviewer 2"}
                        </span>
                        <span className="pf-mono pf-muted">{formatModelName(rev.model)}</span>
                      </div>
                      {Object.entries(rev.submissions).map(([label, sub]) => (
                        <div key={label} className="pf-verdict-entry">
                          <div className="pf-row">
                            <span className="pf-mono">{label}</span>
                            <span className={`pf-tag ${sub.status === "PASS" ? "ok" : "err"}`}>
                              {sub.status === "PASS" ? "Approved" : "Blocked"} ·{" "}
                              {formatScore(sub.score, sub.scoreScale)}
                            </span>
                          </div>
                          {sub.blockingFindings.length > 0 && (
                            <ul className="pf-finding-list">
                              {sub.blockingFindings.map((finding, fIdx) => (
                                <li key={fIdx}>
                                  <InlineCode text={finding} />
                                </li>
                              ))}
                            </ul>
                          )}
                          {sub.notes && (
                            <div className="pf-muted">
                              <InlineCode text={sub.notes} />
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

          {detail.submissions.length > 0 && (
            <div className="pf-section">
              <div className="pf-section-head">
                <div>
                  <h3 className="pf-section-title">What Was Built (Code Changes)</h3>
                  <div className="pf-section-sub">
                    High-level file scope first; expand any submission to inspect raw git diffs.
                  </div>
                </div>
              </div>
              <div className="pf-list">
                {detail.submissions.map((sub) => (
                  <div key={sub.label} className="pf-list-row">
                    <div className="pf-row">
                      <div className="pf-row-left">
                        <span style={{ fontWeight: 600 }}>{sub.label}</span>
                        {task.winningSubmission === sub.label && (
                          <span className="pf-tag ok">Selected winner</span>
                        )}
                        <span className="pf-muted">{summarizeDiffStat(sub.diffStat)}</span>
                      </div>
                      <span className="pf-mono pf-faint">
                        {sub.commitSha.slice(0, 10)} · {sub.commitCount}{" "}
                        {sub.commitCount === 1 ? "commit" : "commits"}
                      </span>
                    </div>
                    {sub.diffStat && (
                      <details className="pf-checks-details">
                        <summary className="pf-muted">Changed files list</summary>
                        <pre className="pf-diff-pre">{sub.diffStat}</pre>
                      </details>
                    )}
                    {sub.diffPreview && (
                      <details className="pf-checks-details">
                        <summary className="pf-muted">
                          View code diff{sub.diffTruncated ? " (truncated)" : ""}
                        </summary>
                        <pre className="pf-diff-pre">{sub.diffPreview}</pre>
                      </details>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {detail.brief && (
            <details className="pf-checks-details">
              <summary className="pf-detail-label" style={{ cursor: "pointer" }}>
                Full Technical Specification
              </summary>
              <pre className="pf-diff-pre">{detail.brief.trim()}</pre>
            </details>
          )}
        </>
      ) : null}
    </div>
  );
}
