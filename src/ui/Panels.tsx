import { useState } from "react";
import type {
  ActiveRepoSnapshot,
  EngineKind,
  PstackHealth,
  TaskDetailPayload,
  TaskSnapshot,
} from "../core/types.js";

const SLUG_RX = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function stageTagClass(stage: TaskSnapshot["stage"]): string {
  if (stage === "landed" || stage === "admitted") return "ok";
  if (stage === "evicted" || stage === "rejected") return "err";
  if (stage === "building") return "warn";
  return "";
}

/* ---------- Tasks (Blind 2x2 Gate) ---------- */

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
    onDispatchPrompt(prompt, "Dispatched /factory-task");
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
          <h2 className="pf-section-title">Blind 2x2 Task Gate</h2>
          <div className="pf-section-sub">
            Two isolated builder clones behind a wall, cross-reviewed by two independent models.
          </div>
        </div>
        <button
          className={`pf-btn sm ${composerOpen ? "" : "primary"}`}
          onClick={() => setComposerOpen((v) => !v)}
        >
          {composerOpen ? "Close Composer" : "+ New 2x2 Task"}
        </button>
      </div>

      {composerOpen && (
        <div className="pf-drawer">
          <div className="pf-form-grid">
            <div className="pf-field">
              <label htmlFor="pf-task-id">Task slug</label>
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
              <label htmlFor="pf-task-engine">Workstream</label>
              <select
                id="pf-task-engine"
                className="pf-select"
                value={engine}
                onChange={(e) => setEngine(e.target.value as EngineKind)}
              >
                <option value="coordinator">Coordinator (strategy, triage, audits)</option>
                <option value="feature">Feature Engine (builds + fixes)</option>
                <option value="performance">Performance Engine (makes it fast)</option>
              </select>
            </div>
            <div className="pf-field">
              <label htmlFor="pf-seat-ba">Builder A model</label>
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
              <label htmlFor="pf-seat-bb">Builder B model (wall)</label>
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
              <label htmlFor="pf-seat-r1">Reviewer 1 model</label>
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
              <label htmlFor="pf-seat-r2">Reviewer 2 model</label>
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
            <label htmlFor="pf-task-brief">Blind specification (identical for Builder A and Builder B)</label>
            <textarea
              id="pf-task-brief"
              className="pf-textarea"
              rows={2}
              placeholder="State the behavior change and acceptance check..."
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
            />
          </div>

          <div className="pf-row">
            <div className="pf-controls">
              <button className="pf-btn sm" disabled={busy} onClick={checkSeats}>
                Verify 4-Model Gate
              </button>
              <button className="pf-btn sm" disabled={busy || !slugValid} onClick={scaffoldTask}>
                Init 2x2 Worktrees
              </button>
              <button className="pf-btn sm primary" disabled={busy || !slugValid} onClick={launchTask}>
                {canMessage ? "Launch /factory-task" : "Copy /factory-task Prompt"}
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
          <div style={{ fontWeight: 600 }}>No tasks recorded in this repository yet</div>
          <div className="pf-muted">Create a 2x2 task above or launch the Demo Sandbox from the header.</div>
        </div>
      ) : (
        <div className="pf-list">
          {repo.tasks.map((task) => {
            const isExpanded = expandedTaskId === task.taskId;
            return (
              <div key={task.taskId} className="pf-list-row">
                <div className="pf-row">
                  <div className="pf-row-left">
                    <span className={`pf-dot ${task.engine}`} />
                    <span className="pf-mono" style={{ fontWeight: 600, color: "var(--fg)" }}>
                      {task.taskId}
                    </span>
                    <span className="pf-tag">{task.engine}</span>
                    <span className={`pf-tag ${stageTagClass(task.stage)}`}>
                      {task.stage}
                    </span>
                    {!task.seatsValid && <span className="pf-tag err">seat violation</span>}
                  </div>
                  <div className="pf-controls">
                    {task.commitSha && (
                      <span className="pf-mono pf-faint">{task.commitSha}</span>
                    )}
                    <button
                      className="pf-btn sm ghost"
                      aria-expanded={isExpanded}
                      onClick={() => void toggleInspect(task.taskId)}
                    >
                      {isExpanded ? "Hide Details" : "Inspect"}
                    </button>
                    {task.stage === "admitted" && (
                      <button className="pf-btn sm primary" disabled={busy} onClick={() => onEnqueueTask(task.taskId)}>
                        Enqueue
                      </button>
                    )}
                  </div>
                </div>

                <div className="pf-wall-grid">
                  <div className="pf-seat-col">
                    <div className="pf-seat-line">
                      <span className="pf-seat-role">Builder A</span>
                      <span className="pf-mono">
                        {task.seats.builderA}
                        {task.winnerSeat === "builderA" ? " · won" : ""}
                      </span>
                    </div>
                    <div className="pf-wall-divider" title="Builder A and Builder B cannot see each other">
                      <span className="pf-wall-label">wall · blind</span>
                    </div>
                    <div className="pf-seat-line">
                      <span className="pf-seat-role">Builder B</span>
                      <span className="pf-mono">
                        {task.seats.builderB}
                        {task.winnerSeat === "builderB" ? " · won" : ""}
                      </span>
                    </div>
                  </div>

                  <div className="pf-cross-arrow" title="Both blinded submissions reviewed by both independent reviewers">
                    <span className="pf-arrow-h">2x2 →</span>
                    <span className="pf-arrow-v">↓ 2x2 review</span>
                  </div>

                  <div className="pf-seat-col" style={{ justifyContent: "space-between" }}>
                    <div className="pf-seat-line">
                      <span className="pf-seat-role">Reviewer 1</span>
                      <span className="pf-mono">
                        {task.seats.reviewer1}
                        {task.reviewers.reviewer1
                          ? ` · ${task.reviewers.reviewer1.score}/10 (${task.reviewers.reviewer1.commandsCount} cmd)`
                          : ""}
                      </span>
                    </div>
                    <div className="pf-seat-line">
                      <span className="pf-seat-role">Reviewer 2</span>
                      <span className="pf-mono">
                        {task.seats.reviewer2}
                        {task.reviewers.reviewer2
                          ? ` · ${task.reviewers.reviewer2.score}/10 (${task.reviewers.reviewer2.commandsCount} cmd)`
                          : ""}
                      </span>
                    </div>
                  </div>
                </div>

                {isExpanded && (
                  <div className="pf-detail-drawer">
                    {loadingDetail ? (
                      <div className="pf-muted">Loading task details...</div>
                    ) : taskDetail ? (
                      <>
                        {taskDetail.brief && (
                          <div>
                            <div className="pf-detail-label">Specification</div>
                            <pre className="pf-diff-pre">{taskDetail.brief.trim()}</pre>
                          </div>
                        )}

                        {(taskDetail.verdicts.reviewer1 || taskDetail.verdicts.reviewer2) && (
                          <div>
                            <div className="pf-detail-label">Independent Reviewer Verdicts</div>
                            <div className="pf-grid-2">
                              {(["reviewer1", "reviewer2"] as const).map((seat) => {
                                const rev = taskDetail.verdicts[seat];
                                if (!rev) return null;
                                return (
                                  <div key={seat} className="pf-seat-col">
                                    <div className="pf-row">
                                      <span style={{ fontWeight: 600 }}>{seat}</span>
                                      <span className="pf-mono pf-muted">{rev.model}</span>
                                    </div>
                                    {Object.entries(rev.submissions).map(([label, sub]) => (
                                      <div key={label} className="pf-verdict-entry">
                                        <div className="pf-row">
                                          <span className="pf-mono">{label}</span>
                                          <span className={`pf-tag ${sub.status === "PASS" ? "ok" : "err"}`}>
                                            {sub.status} · {sub.score}/10
                                          </span>
                                        </div>
                                        {sub.commandsRun.length > 0 && (
                                          <div className="pf-mono pf-muted">
                                            cmd: {sub.commandsRun.join("; ")}
                                          </div>
                                        )}
                                        {sub.blockingFindings.length > 0 && (
                                          <div className="pf-tag err">
                                            Blocking: {sub.blockingFindings.join(" | ")}
                                          </div>
                                        )}
                                        {sub.notes && <div className="pf-muted">{sub.notes}</div>}
                                      </div>
                                    ))}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {taskDetail.submissions.length > 0 && (
                          <div>
                            <div className="pf-detail-label">Blinded Submissions</div>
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
                                    <summary className="pf-muted" style={{ cursor: "pointer", fontSize: 11.5 }}>
                                      View patch{sub.diffTruncated ? " (truncated)" : ""}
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
                      <div className="pf-muted">No detail artifacts found for this task yet.</div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ---------- Merge Queue (Batches <= 3 + Cross-OS Bisect) ---------- */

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
            <h2 className="pf-section-title">Active Batch Tray (Cap 3)</h2>
            <div className="pf-section-sub">
              One integration commit tested identically on Linux, macOS, and Windows.
            </div>
          </div>
          <div className="pf-controls">
            {!queue.initialized && (
              <button className="pf-btn sm" disabled={busy} onClick={onInitQueue}>Init Queue</button>
            )}
            <button
              className="pf-btn sm"
              disabled={busy || repo.hasPrePushHook}
              onClick={handleInstallPrePush}
            >
              {repo.hasPrePushHook ? "pre-push enforced" : "Install pre-push hook"}
            </button>
            <button
              className="pf-btn sm"
              disabled={busy || repo.hasMatrixWorkflow}
              onClick={() => onInstallTemplates({ matrixWorkflow: true })}
            >
              {repo.hasMatrixWorkflow ? "3-OS matrix ready" : "Install 3-OS workflow"}
            </button>
            <button
              className="pf-btn sm primary"
              disabled={busy || queue.pending.length === 0}
              onClick={() =>
                onDispatchPrompt(
                  `/factory-merge-queue Process pending merge queue batch (max 3) in ${repo.path} across Linux, macOS, and Windows.`,
                  "Sent /factory-merge-queue",
                )
              }
            >
              {canMessage ? "Drain Batch" : "Copy Drain Prompt"}
            </button>
          </div>
        </div>

        {confirmHookOverwrite && (
          <div className="pf-confirm-bar">
            <span>
              Existing custom <code className="pf-mono">.git/hooks/pre-push</code> detected. Replace it with the signed merge-queue hook?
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
                    {item.engine}
                  </span>
                </div>
                <div className="pf-mono" style={{ fontWeight: 600 }}>{item.taskId}</div>
                <div className="pf-mono pf-muted">{item.commitSha.slice(0, 10)}</div>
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
              <span className="pf-mono pf-faint">{queue.pending.length} total pending</span>
            </div>
            <div className="pf-list">
              {overflowPending.map((item, idx) => (
                <div key={item.commitSha} className="pf-list-row" style={{ padding: "8px 12px" }}>
                  <div className="pf-row">
                    <div className="pf-row-left">
                      <span className="pf-mono pf-faint">#{idx + 4}</span>
                      <span className={`pf-dot ${item.engine}`} />
                      <span className="pf-mono" style={{ fontWeight: 600 }}>{item.taskId}</span>
                      <span className="pf-tag">{item.engine}</span>
                    </div>
                    <span className="pf-mono pf-muted">{item.commitSha.slice(0, 10)}</span>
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
            <h2 className="pf-section-title">Evicted by Bisection ({queue.rejected.length})</h2>
            <span className="pf-section-sub">Isolated failing commits kicked out so healthy work lands</span>
          </div>
          <div className="pf-list">
            {queue.rejected.map((rej) => (
              <div key={`${rej.batchId}-${rej.taskId}`} className="pf-list-row">
                <div className="pf-row">
                  <div className="pf-row-left">
                    <span className="pf-dot err" />
                    <span className="pf-mono" style={{ fontWeight: 600 }}>{rej.taskId}</span>
                    <span className="pf-tag">{rej.engine}</span>
                    {rej.failedPlatforms.map((fp) => (
                      <span key={fp.platform} className="pf-tag err">
                        {fp.platform} fail · exit {fp.exitCode}
                      </span>
                    ))}
                  </div>
                  <button
                    className="pf-btn sm"
                    onClick={() =>
                      onDispatchPrompt(
                        `/factory-task Fix evicted ${rej.engine} task "${rej.taskId}" in ${repo.path}. Failure: ${rej.failedPlatforms.map((f) => `${f.platform} (${f.log})`).join("; ")}.`,
                        `Routed ${rej.taskId} back to ${rej.engine}`,
                      )
                    }
                  >
                    {canMessage ? `Route fix to ${rej.engine}` : `Copy fix prompt (${rej.engine})`}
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
          <h2 className="pf-section-title">Landed on {queue.mainBranch} ({queue.landed.length})</h2>
          <span className="pf-section-sub">Exact commit SHA signed off across all three operating systems</span>
        </div>
        {queue.landed.length === 0 ? (
          <div className="pf-muted">No batches landed yet.</div>
        ) : (
          <div className="pf-list">
            {queue.landed.map((batch) => (
              <div key={batch.batchId} className="pf-list-row">
                <div className="pf-row">
                  <div className="pf-row-left">
                    <span className="pf-dot ok" />
                    <span className="pf-mono" style={{ fontWeight: 600 }}>
                      {batch.batchId}
                    </span>
                    <span className="pf-mono pf-muted">
                      → {queue.mainBranch}@{batch.landingSha.slice(0, 10)}
                    </span>
                  </div>
                  <div className="pf-row-left">
                    {(["linux", "macos", "windows"] as const).map((os) => (
                      <span
                        key={os}
                        className={`pf-tag ${batch.osResults?.[os]?.status === "PASS" ? "ok" : "err"}`}
                      >
                        {os} {batch.osResults?.[os]?.status === "PASS" ? "pass" : "fail"}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="pf-row">
                  <span className="pf-muted">
                    {batch.commits.map((c) => `${c.taskId} (${c.engine})`).join(" · ")}
                  </span>
                  <span className="pf-mono pf-faint">
                    {batch.landedAt.slice(0, 19).replace("T", " ")}Z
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

/* ---------- Skills & A/B (Judgment vs Code Rules) ---------- */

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
            <span style={{ fontWeight: 600 }}>Skills hold judgment</span>
            <span className="pf-tag ok">3 elemental skills</span>
          </div>
          <div className="pf-muted">
            Only durable tradeoffs, success metrics, and empirical validation live in skill prose.
          </div>
          <div className="pf-row-left">
            <span className={`pf-tag ${pstackHealth.threeNewSkillsPresent.designPrinciples ? "ok" : "err"}`}>
              /design-principles
            </span>
            <span className={`pf-tag ${pstackHealth.threeNewSkillsPresent.projectGoals ? "ok" : "err"}`}>
              /project-goals
            </span>
            <span className={`pf-tag ${pstackHealth.threeNewSkillsPresent.empiricalResearch ? "ok" : "err"}`}>
              /empirical-research
            </span>
          </div>
          <div className="pf-controls" style={{ paddingTop: 4 }}>
            {repo.principlesFile ? (
              <button className="pf-btn sm" onClick={() => onOpenFile(repo.principlesFile!)}>
                Open Principles ({repo.principles.length})
              </button>
            ) : (
              <button
                className="pf-btn sm"
                disabled={busy}
                onClick={() => onBootstrapDocs({ principles: true })}
              >
                Bootstrap Principles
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
                Bootstrap Goals
              </button>
            )}
          </div>
        </div>

        <div className="pf-engine-card">
          <div className="pf-engine-rail" style={{ background: "var(--line-strong)" }} />
          <div className="pf-row">
            <span style={{ fontWeight: 600 }}>Code and tests enforce rules</span>
            <span className="pf-tag">zero prose patches</span>
          </div>
          <div className="pf-muted">
            Repeated mechanical mistakes move into types, lints, hooks, and tests via pstack <span className="pf-mono">/correct</span>.
          </div>
          <div className="pf-row-left">
            <span className="pf-tag pf-mono">task-pipeline.mjs</span>
            <span className="pf-tag pf-mono">merge-queue.mjs</span>
            <span className="pf-tag pf-mono">skill-ab.mjs</span>
          </div>
          <div className="pf-controls" style={{ paddingTop: 4 }}>
            <button
              className="pf-btn sm"
              onClick={() =>
                onDispatchPrompt(
                  `/correct Audit repeated agent mistakes in ${repo.path} and enforce them in code, types, lints, or tests.`,
                  "Sent /correct",
                )
              }
            >
              {canMessage ? "Run /correct" : "Copy /correct Prompt"}
            </button>
          </div>
        </div>
      </div>

      <div className="pf-section">
        <div className="pf-section-head">
          <div>
            <h2 className="pf-section-title">Blind Skill A/B Verdicts ({repo.skillAbRuns.length})</h2>
            <div className="pf-section-sub">Every edit ships only when a blinded judge scores a strict win with zero regressions.</div>
          </div>
          <div className="pf-controls">
            <button className="pf-btn sm" onClick={() => setScannerOpen((v) => !v)}>
              {scannerOpen ? "Close Leak Scanner" : "Blinding Leak Check"}
            </button>
            <button
              className="pf-btn sm primary"
              onClick={() =>
                onDispatchPrompt(
                  `/factory-skill-ab Propose a skill edit and run a blind A/B test in ${repo.path}. Ship only if strictly better.`,
                  "Sent /factory-skill-ab",
                )
              }
            >
              {canMessage ? "New Blind A/B Test" : "Copy A/B Prompt"}
            </button>
          </div>
        </div>

        {scannerOpen && (
          <div className="pf-drawer">
            <div className="pf-field">
              <label htmlFor="pf-leak-probe">Paste an organic prompt to verify zero eval leakage words</label>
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
                Check Blinding
              </button>
              {probeResult && (
                <span className={`pf-tag ${probeResult.ok ? "ok" : "err"}`}>
                  {probeResult.ok
                    ? "Clean · 0 forbidden words"
                    : `Leaked: ${probeResult.leaks.map((l) => l.word).join(", ")}`}
                </span>
              )}
            </div>
          </div>
        )}

        {repo.skillAbRuns.length === 0 ? (
          <div className="pf-muted">No blind A/B skill runs recorded yet.</div>
        ) : (
          <div className="pf-list">
            {repo.skillAbRuns.map((run) => {
              const total = Math.max(run.tally.totalTasks, 1);
              return (
                <div key={run.runId} className="pf-list-row">
                  <div className="pf-row">
                    <div className="pf-row-left">
                      <span className={`pf-tag ${run.decision === "SHIP" ? "ok" : run.decision === "DROP" ? "err" : "warn"}`}>
                        {run.decision}
                      </span>
                      <span className="pf-mono" style={{ fontWeight: 600 }}>{run.skillName}</span>
                      <span className="pf-mono pf-faint">{run.runId}</span>
                    </div>
                    <span className="pf-mono pf-muted">
                      judge {run.judgeModel} · {run.tally.candidateWins}W / {run.tally.baselineWins}L / {run.tally.ties}T
                      {run.tally.candidateGuardrailRegressions > 0
                        ? ` · ${run.tally.candidateGuardrailRegressions} regressed`
                        : ""}
                    </span>
                  </div>
                  <div className="pf-ab-track">
                    <div className="pf-ab-win" style={{ width: `${(run.tally.candidateWins / total) * 100}%` }} />
                    <div className="pf-ab-tie" style={{ width: `${(run.tally.ties / total) * 100}%` }} />
                    <div className="pf-ab-loss" style={{ width: `${(run.tally.baselineWins / total) * 100}%` }} />
                  </div>
                  <div className="pf-muted">{run.reason}</div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {(repo.principles.length > 0 || repo.goals.length > 0) && (
        <div className={repo.principles.length > 0 && repo.goals.length > 0 ? "pf-grid-2" : "pf-section"}>
          {repo.principles.length > 0 && (
            <div className="pf-section">
              <div className="pf-section-head">
                <h2 className="pf-section-title">Design Principles ({repo.principles.length})</h2>
                <span className="pf-mono pf-faint">{repo.referenceCaseCount} reference cases</span>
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
                    {dp.rule && <div className="pf-muted">{dp.rule}</div>}
                  </div>
                ))}
              </div>
            </div>
          )}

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
                      <th>Type</th>
                      <th>Baseline</th>
                      <th>Target</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {repo.goals.map((g) => (
                      <tr key={g.id}>
                        <td className="pf-mono">{g.id}</td>
                        <td><span className="pf-tag">{g.type}</span></td>
                        <td className="pf-mono pf-muted">{g.baseline}</td>
                        <td className="pf-mono">{g.target}</td>
                        <td><span className={`pf-tag ${g.status === "met" ? "ok" : "warn"}`}>{g.status}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}

/* ---------- Decisions Trail TSV ---------- */

export function TrailPanel({ repo }: { repo: ActiveRepoSnapshot }) {
  const [phaseFilter, setPhaseFilter] = useState("all");
  const [query, setQuery] = useState("");
  const phases = Array.from(new Set(repo.decisions.map((d) => d.phase)));
  const rows = repo.decisions.filter((d) => {
    if (phaseFilter !== "all" && d.phase !== phaseFilter) return false;
    if (!query.trim()) return true;
    const q = query.trim().toLowerCase();
    return `${d.phase} ${d.decision} ${d.why} ${d.evidence} ${d.result}`.toLowerCase().includes(q);
  });

  return (
    <div className="pf-section">
      <div className="pf-section-head">
        <div>
          <h2 className="pf-section-title">Decision Logbook</h2>
          <div className="pf-section-sub">
            Append-only TSV trail at <code className="pf-mono">.pstack-factory/decisions.tsv</code>.
          </div>
        </div>
        <div className="pf-controls">
          <input
            className="pf-input"
            aria-label="Filter decision trail"
            placeholder="Filter trail..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <select
            className="pf-select"
            aria-label="Filter trail by phase"
            value={phaseFilter}
            onChange={(e) => setPhaseFilter(e.target.value)}
          >
            <option value="all">All phases ({repo.decisions.length})</option>
            {phases.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
        </div>
      </div>

      {repo.decisions.length === 0 ? (
        <div className="pf-muted">No decisions recorded yet.</div>
      ) : rows.length === 0 ? (
        <div className="pf-muted">No matching rows.</div>
      ) : (
        <div className="pf-table-wrap">
          <table className="pf-table">
            <thead>
              <tr>
                <th>UTC</th>
                <th>Phase</th>
                <th>Decision</th>
                <th>Evidence</th>
                <th>Result</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`${r.ts}-${i}`}>
                  <td className="pf-mono pf-faint">{r.ts.slice(11, 19)}</td>
                  <td><span className="pf-tag pf-mono">{r.phase}</span></td>
                  <td>
                    <div>{r.decision}</div>
                    {r.why && <div className="pf-muted" style={{ fontSize: 11.5 }}>{r.why}</div>}
                  </td>
                  <td className="pf-mono pf-muted">{r.evidence}</td>
                  <td>
                    <span
                      className={`pf-tag ${
                        r.result === "LANDED" || r.result === "ADMITTED" || r.result === "SHIP"
                          ? "ok"
                          : r.result === "REJECTED" || r.result === "DROP"
                            ? "err"
                            : ""
                      }`}
                    >
                      {r.result}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
