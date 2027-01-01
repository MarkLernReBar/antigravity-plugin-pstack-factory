import { useMemo, useState } from "react";
import type {
  ActiveRepoSnapshot,
  FactoryTab,
  LiveThreadSnapshot,
  PstackHealth,
  TaskSnapshot,
} from "../core/types.js";
import { cleanPreviewText, formatLiveProgressText, formatTaskStage } from "./humanize.js";

type NodeFocus =
  | "coordinator"
  | "engines"
  | "task-gate"
  | "merge-queue"
  | "cross-os"
  | "main"
  | "skills-ab";

interface PipelineDiagramProps {
  repo: ActiveRepoSnapshot | null;
  pstackHealth: PstackHealth;
  onSelectTab: (tab: FactoryTab) => void;
  onOpenTask?: (taskId: string) => void;
}

function FlowPacket({
  pathD,
  color,
  dur = "2.2s",
  begin = "0s",
  r = 3.2,
}: {
  pathD: string;
  color: string;
  dur?: string;
  begin?: string;
  r?: number;
}) {
  return (
    <g className="pf-packet-g" aria-hidden="true">
      <circle r={r + 2.4} fill={color} opacity="0.22">
        <animateMotion dur={dur} begin={begin} repeatCount="indefinite" path={pathD} />
      </circle>
      <circle r={r} fill={color}>
        <animateMotion dur={dur} begin={begin} repeatCount="indefinite" path={pathD} />
      </circle>
    </g>
  );
}

function PulseRing({ cx, cy, color }: { cx: number; cy: number; color: string }) {
  return (
    <circle cx={cx} cy={cy} r="3" fill="none" stroke={color} strokeWidth="1.6" className="pf-svg-pulse">
      <animate attributeName="r" from="3" to="11" dur="1.7s" repeatCount="indefinite" />
      <animate attributeName="opacity" from="0.85" to="0" dur="1.7s" repeatCount="indefinite" />
    </circle>
  );
}

function SeatLiveBadge(
  stage: TaskSnapshot["stage"] | null,
  role: "builderA" | "builderB" | "reviewer1" | "reviewer2",
  task: TaskSnapshot | null,
  thread: LiveThreadSnapshot | null,
): { text: string; color: string; running: boolean; done: boolean } {
  if (!task || !stage) return { text: "IDLE", color: "var(--fg-faint)", running: false, done: false };

  if (thread?.status === "running") {
    return { text: "LIVE", color: "var(--sig-warn)", running: true, done: false };
  }

  if (role === "builderA" || role === "builderB") {
    const isA = role === "builderA";
    const committed = isA
      ? Boolean(task.liveProgress?.builderACommitted)
      : Boolean(task.liveProgress?.builderBCommitted);
    const singleMode = !isA && task.liveProgress?.builderBCommitted === null;
    if (singleMode) return { text: "SKIP", color: "var(--fg-faint)", running: false, done: false };
    if (stage === "building") {
      return committed
        ? { text: "DONE", color: "var(--sig-ok)", running: false, done: true }
        : { text: "BUILD", color: "var(--sig-warn)", running: true, done: false };
    }
    if (task.winnerSeat === role) {
      return { text: "WON", color: "var(--sig-ok)", running: false, done: true };
    }
    if (stage === "reviewing" || stage === "admitted" || stage === "queued" || stage === "landed" || stage === "rejected") {
      return { text: "DONE", color: "var(--sig-ok)", running: false, done: true };
    }
    return { text: "IDLE", color: "var(--fg-faint)", running: false, done: false };
  }

  const rev = role === "reviewer1" ? task.reviewers.reviewer1 : task.reviewers.reviewer2;
  const revDone =
    role === "reviewer1"
      ? Boolean(task.liveProgress?.reviewer1Done)
      : Boolean(task.liveProgress?.reviewer2Done);

  if (stage === "reviewing") {
    return revDone
      ? { text: "DONE", color: "var(--sig-ok)", running: false, done: true }
      : { text: "CHECK", color: "var(--sig-warn)", running: true, done: false };
  }
  if (rev) {
    return rev.status === "PASS"
      ? { text: "PASS", color: "var(--sig-ok)", running: false, done: true }
      : { text: "BLOCK", color: "var(--sig-err)", running: false, done: true };
  }
  if (stage === "admitted" || stage === "queued" || stage === "landed") {
    return { text: "PASS", color: "var(--sig-ok)", running: false, done: true };
  }
  if (stage === "rejected") {
    return { text: "BLOCK", color: "var(--sig-err)", running: false, done: true };
  }
  return { text: "WAIT", color: "var(--fg-faint)", running: false, done: false };
}

export function PipelineDiagram({
  repo,
  pstackHealth,
  onSelectTab,
  onOpenTask,
}: PipelineDiagramProps) {
  const [focus, setFocus] = useState<NodeFocus | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string>("");

  const coordCount = repo?.counts.coordinatorTasks ?? 0;
  const featCount = repo?.counts.featureTasks ?? 0;
  const perfCount = repo?.counts.performanceTasks ?? 0;
  const pendingCount = repo?.counts.pendingQueue ?? 0;
  const landedCount = repo?.counts.landedCommits ?? 0;
  const evictedCount = repo?.counts.evictedCommits ?? 0;
  const shippedSkills = repo?.counts.shippedSkills ?? 0;
  const droppedSkills = repo?.counts.droppedSkills ?? 0;
  const mainBranch = repo?.queue.mainBranch || "main";
  const mainSha = repo?.mainSha || "HEAD";
  const headSha = repo?.headSha || mainSha;
  const dpCount = repo?.principles.length ?? 0;
  const goalCount = repo?.goals.length ?? 0;

  // Pick the most informative task to animate (user selection -> active task -> latest task with live threads -> newest task)
  const watchedTask = useMemo<TaskSnapshot | null>(() => {
    if (!repo || repo.tasks.length === 0) return null;
    if (selectedTaskId) {
      const explicit = repo.tasks.find((t) => t.taskId === selectedTaskId);
      if (explicit) return explicit;
    }
    const active = repo.tasks.find((t) => t.stage === "building" || t.stage === "reviewing");
    if (active) return active;
    const withThreads = repo.tasks.find(
      (t) => Object.keys(repo.liveThreads?.byTask?.[t.taskId] ?? {}).length > 0,
    );
    return withThreads ?? repo.tasks[0] ?? null;
  }, [repo, selectedTaskId]);

  const coordThread = repo?.liveThreads?.coordinator ?? null;
  const watchedThreads = watchedTask ? (repo?.liveThreads?.byTask?.[watchedTask.taskId] ?? {}) : {};
  const coordRunning = coordThread?.status === "running";

  const baState = SeatLiveBadge(watchedTask?.stage ?? null, "builderA", watchedTask, watchedThreads.builderA ?? null);
  const bbState = SeatLiveBadge(watchedTask?.stage ?? null, "builderB", watchedTask, watchedThreads.builderB ?? null);
  const r1State = SeatLiveBadge(watchedTask?.stage ?? null, "reviewer1", watchedTask, watchedThreads.reviewer1 ?? null);
  const r2State = SeatLiveBadge(watchedTask?.stage ?? null, "reviewer2", watchedTask, watchedThreads.reviewer2 ?? null);

  const isBuilding = watchedTask?.stage === "building" || baState.running || bbState.running;
  const isReviewing = watchedTask?.stage === "reviewing" || r1State.running || r2State.running;
  const isApprovedOrQueued =
    watchedTask?.stage === "admitted" || watchedTask?.stage === "queued" || watchedTask?.stage === "landed";
  const isQueueMoving = pendingCount > 0;

  const latestBatch = repo?.queue.landed[0] ?? null;
  const latestRejected = repo?.queue.rejected[0] ?? null;

  const osState = (platform: "linux" | "macos" | "windows") => {
    const rejectedMatch = latestRejected?.failedPlatforms.some((f) => f.platform === platform) ?? false;
    const landedPass = latestBatch?.osResults?.[platform]?.status === "PASS";
    const rejectedTs = latestRejected?.rejectedAt ? Date.parse(latestRejected.rejectedAt) : -1;
    const landedTs = latestBatch?.landedAt ? Date.parse(latestBatch.landedAt) : -1;

    if (rejectedMatch && (!landedPass || rejectedTs > landedTs)) {
      return { text: "EVICT", cls: "err", fill: "var(--sig-err)" };
    }
    if (landedPass) {
      return { text: "PASS", cls: "ok", fill: "var(--sig-ok)" };
    }
    if (pendingCount > 0) {
      return { text: "NEXT", cls: "warn", fill: "var(--sig-warn)" };
    }
    return { text: "IDLE", cls: "", fill: "var(--fg-faint)" };
  };

  const linuxS = osState("linux");
  const macosS = osState("macos");
  const winS = osState("windows");

  const anyLiveMotion = Boolean(
    coordRunning || isBuilding || isReviewing || isQueueMoving || evictedCount > 0,
  );

  // Default focus tracks the live active stage automatically until hovered
  const resolvedFocus: NodeFocus =
    focus ??
    (isBuilding || isReviewing
      ? "task-gate"
      : coordRunning
        ? "coordinator"
        : pendingCount > 0 || evictedCount > 0
          ? "merge-queue"
          : watchedTask
            ? "task-gate"
            : "merge-queue");

  const openTaskOrTab = (targetTab: FactoryTab, preferTask = false) => {
    if (preferTask && watchedTask && onOpenTask) {
      onOpenTask(watchedTask.taskId);
      return;
    }
    onSelectTab(targetTab);
  };

  const nodeInteractive = (
    node: NodeFocus,
    targetTab: FactoryTab,
    label: string,
    preferTask = false,
  ) => ({
    className: "pf-node",
    role: "button" as const,
    tabIndex: 0,
    "aria-label": label,
    onMouseEnter: () => setFocus(node),
    onMouseLeave: () => setFocus(null),
    onFocus: () => setFocus(node),
    onClick: () => openTaskOrTab(targetTab, preferTask),
    onKeyDown: (e: React.KeyboardEvent<SVGGElement>) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openTaskOrTab(targetTab, preferTask);
      }
    },
  });

  const inspectorCopy: Record<
    NodeFocus,
    { title: string; detail: string; action: () => void; cta: string }
  > = {
    coordinator: {
      title: coordRunning ? "Coordinator (Streaming Live)" : "Coordinator",
      detail: coordThread
        ? cleanPreviewText(coordThread.currentAction, 130)
        : `Strategy, triage, and audits (${coordCount} tasks).`,
      action: () => onSelectTab("trail"),
      cta: "Open Activity",
    },
    engines: {
      title: "Parallel Workstreams",
      detail: `Coordinator (${coordCount}), Feature (${featCount}), and Performance (${perfCount}) run independently and feed the same review gate.`,
      action: () => onSelectTab("tasks"),
      cta: "Browse Reviews",
    },
    "task-gate": {
      title: watchedTask
        ? `${watchedTask.title} · ${formatTaskStage(watchedTask.stage).label}`
        : "Blind 2x2 Gate",
      detail: watchedTask
        ? cleanPreviewText(
            watchedThreads.builderA?.status === "running"
              ? `Builder A live: ${watchedThreads.builderA.currentAction}`
              : watchedThreads.builderB?.status === "running"
                ? `Builder B live: ${watchedThreads.builderB.currentAction}`
                : watchedThreads.reviewer1?.status === "running"
                  ? `Reviewer 1 live: ${watchedThreads.reviewer1.currentAction}`
                  : watchedThreads.reviewer2?.status === "running"
                    ? `Reviewer 2 live: ${watchedThreads.reviewer2.currentAction}`
                    : formatLiveProgressText(watchedTask),
            145,
          )
        : "Two isolated builders implement solutions behind a wall; two independent reviewers verify both.",
      action: () => openTaskOrTab("tasks", true),
      cta: watchedTask && onOpenTask ? "Drill Into Task" : "Open Reviews",
    },
    "merge-queue": {
      title: "Release Queue (No PRs)",
      detail: `Batches up to 3 approved commits onto ${mainBranch} (${pendingCount}/3 waiting, ${evictedCount} blocked, ${landedCount} shipped).`,
      action: () => onSelectTab("queue"),
      cta: "Open Queue",
    },
    "cross-os": {
      title: "Cross-OS Verification & Bisection",
      detail: `Tests the exact same commit on Linux (${linuxS.text}), macOS (${macosS.text}), and Windows (${winS.text}). Failing batches split automatically.`,
      action: () => onSelectTab("queue"),
      cta: "View Receipts",
    },
    main: {
      title: `Protected ${mainBranch} (${mainSha})`,
      detail: repo?.hasPrePushHook
        ? `Direct pushes to ${mainBranch} are blocked; landing requires a signed cross-OS receipt.`
        : "Install the pre-push guard in Release Queue to require signed receipts.",
      action: () => onSelectTab("queue"),
      cta: "Check Guardrails",
    },
    "skills-ab": {
      title: "Judgment in Rules · Mechanics in Code",
      detail: `${dpCount} principles, ${goalCount} goals, ${pstackHealth.checkedPstackSkills} active skills. Blind A/B tests: ${shippedSkills} kept, ${droppedSkills} rejected.`,
      action: () => onSelectTab("skills"),
      cta: "Open Rules & Tests",
    },
  };

  const activeInfo = inspectorCopy[resolvedFocus];
  const wireStroke = (active: boolean, tone?: string) =>
    active ? (tone ?? "var(--fg)") : "var(--line-strong)";
  const wireWidth = (active: boolean) => (active ? 1.9 : 1.3);

  // Exact SVG path strings reused for both wires and animated <animateMotion> packets
  const P_COORD_MQ = "M 240 65 C 378 65, 456 126, 534 218";
  const P_FEAT_MQ = "M 240 121 C 374 121, 452 162, 530 226";
  const P_PERF_MQ = "M 240 177 C 368 177, 448 202, 526 234";
  const P_TASK_BA = "M 98 290 L 136 263";
  const P_TASK_BB = "M 98 302 L 136 343";
  const P_BA_R1 = "M 266 260 L 332 260";
  const P_BA_R2 = "M 266 268 L 332 338";
  const P_BB_R1 = "M 266 338 L 332 268";
  const P_BB_R2 = "M 266 346 L 332 346";
  const P_R1_MQ = "M 466 263 C 496 263, 502 268, 524 274";
  const P_R2_MQ = "M 466 343 C 496 343, 502 316, 524 306";
  const P_MQ_LIN = "M 690 266 C 716 258, 722 228, 744 224";
  const P_MQ_MAC = "M 690 278 L 744 278";
  const P_MQ_WIN = "M 690 290 C 716 298, 722 328, 744 332";
  const P_LIN_MAIN = "M 894 224 C 918 228, 924 262, 942 270";
  const P_MAC_MAIN = "M 894 278 L 942 278";
  const P_WIN_MAIN = "M 894 332 C 918 328, 924 294, 942 286";
  const P_BISECT = "M 818 202 C 778 140, 662 142, 616 216";

  const activeEngine = watchedTask?.engine ?? null;
  const recentBase = (repo?.tasks ?? []).slice(0, 12);
  const recentSelectable =
    watchedTask && !recentBase.some((t) => t.taskId === watchedTask.taskId)
      ? [watchedTask, ...recentBase]
      : recentBase;

  return (
    <div className="pf-stage">
      <div className="pf-stage-bar">
        <div className="pf-row-left" style={{ gap: 8 }}>
          <span className={`pf-live-dot ${anyLiveMotion ? "active" : ""}`} />
          <span className="pf-mono" style={{ letterSpacing: "0.02em", fontWeight: 600, color: "var(--fg)" }}>
            {anyLiveMotion ? "LIVE PIPELINE" : "PIPELINE TOPOLOGY"}
          </span>
          {repo && (
            <span className="pf-mono pf-faint">
              {repo.branch}@{headSha}
            </span>
          )}
        </div>

        <div className="pf-controls">
          {recentSelectable.length > 0 && (
            <select
              className="pf-select pf-stage-task-select"
              aria-label="Task shown on live pipeline"
              value={watchedTask?.taskId ?? ""}
              onChange={(e) => setSelectedTaskId(e.target.value)}
            >
              {recentSelectable.map((t) => (
                <option key={t.taskId} value={t.taskId}>
                  {t.stage === "building" || t.stage === "reviewing" ? "● " : ""}
                  {t.title} ({formatTaskStage(t.stage).label})
                </option>
              ))}
            </select>
          )}
          {watchedTask && onOpenTask && (
            <button
              className="pf-btn sm primary"
              onClick={() => onOpenTask(watchedTask.taskId)}
            >
              Drill Into Task →
            </button>
          )}
        </div>
      </div>

      {/* Wide viewport: live animated Swiss drafting-table SVG */}
      <div className="pf-stage-canvas pf-schematic-wide">
        <svg
          className="pf-diagram-svg"
          viewBox="0 0 1060 532"
          role="img"
          aria-label="Live pstack Factory pipeline"
        >
          <defs>
            <pattern id="pf-wall-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1="0" y1="0" x2="0" y2="6" stroke="var(--fg-faint)" strokeWidth="1.5" />
            </pattern>
            <marker id="pf-head" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--fg-muted)" />
            </marker>
            <marker id="pf-head-ok" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--sig-ok)" />
            </marker>
            <marker id="pf-head-warn" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--sig-warn)" />
            </marker>
            <marker id="pf-head-err" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--sig-err)" />
            </marker>
          </defs>

          {/* Subtle corner registration crosshairs */}
          {[
            [12, 12],
            [1048, 12],
            [12, 520],
            [1048, 520],
          ].map(([cx, cy], idx) => (
            <g key={idx} stroke="var(--line-strong)" strokeWidth="1">
              <line x1={cx! - 5} y1={cy} x2={cx! + 5} y2={cy} />
              <line x1={cx} y1={cy! - 5} x2={cx} y2={cy! + 5} />
            </g>
          ))}

          {/* Group label: 01 Parallel Workstreams */}
          <text x="26" y="28" fontSize="10.5" fontFamily="var(--font-mono)" fill="var(--fg-faint)">
            01 · THREE PARALLEL WORKSTREAMS
          </text>

          {/* Coordinator */}
          <g {...nodeInteractive("coordinator", "trail", `Coordinator: ${coordCount} tasks`)}>
            <rect
              className="pf-node-box"
              x="26"
              y="42"
              width="214"
              height="46"
              rx="7"
              fill="var(--bg-surface)"
              stroke={coordRunning ? "var(--ws-coord)" : resolvedFocus === "coordinator" ? "var(--fg)" : "var(--line-strong)"}
              strokeWidth={coordRunning ? "1.8" : "1.2"}
            />
            <rect x="26" y="49" width="3" height="32" rx="1.5" fill="var(--ws-coord)" />
            {coordRunning && <PulseRing cx={40} cy={57} color="var(--ws-coord)" />}
            <circle cx="40" cy="57" r="3" fill={coordRunning ? "var(--ws-coord)" : "var(--fg-faint)"} />
            <text x="50" y="61" fontSize="12.5" fontWeight="600" fill="var(--fg)">Coordinator</text>
            <text x="228" y="61" textAnchor="end" fontSize="10" fontFamily="var(--font-mono)" fontWeight="600" fill={coordRunning ? "var(--ws-coord)" : "var(--fg-muted)"}>
              {coordRunning ? "LIVE" : String(coordCount)}
            </text>
            <text x="40" y="77" fontSize="10" fill="var(--fg-muted)">
              {coordThread ? cleanPreviewText(coordThread.currentAction, 31) : "strategy, triage, audits"}
            </text>
          </g>

          {/* Feature Engine */}
          <g {...nodeInteractive("engines", "tasks", `Feature Engine: ${featCount} tasks`)}>
            <rect
              className="pf-node-box"
              x="26"
              y="98"
              width="214"
              height="46"
              rx="7"
              fill="var(--bg-surface)"
              stroke={activeEngine === "feature" && (isBuilding || isReviewing) ? "var(--ws-feature)" : resolvedFocus === "engines" ? "var(--fg)" : "var(--line-strong)"}
              strokeWidth={activeEngine === "feature" && (isBuilding || isReviewing) ? "1.8" : "1.2"}
            />
            <rect x="26" y="105" width="3" height="32" rx="1.5" fill="var(--ws-feature)" />
            <text x="40" y="117" fontSize="12.5" fontWeight="600" fill="var(--fg)">Feature Engine</text>
            <text x="228" y="117" textAnchor="end" fontSize="10.5" fontFamily="var(--font-mono)" fontWeight="600" fill={activeEngine === "feature" && (isBuilding || isReviewing) ? "var(--ws-feature)" : "var(--fg-muted)"}>
              {activeEngine === "feature" && (isBuilding || isReviewing) ? "ACTIVE" : String(featCount)}
            </text>
            <text x="40" y="133" fontSize="10.5" fill="var(--fg-muted)">builds + fixes</text>
          </g>

          {/* Performance Engine */}
          <g {...nodeInteractive("engines", "tasks", `Performance Engine: ${perfCount} tasks`)}>
            <rect
              className="pf-node-box"
              x="26"
              y="154"
              width="214"
              height="46"
              rx="7"
              fill="var(--bg-surface)"
              stroke={activeEngine === "performance" && (isBuilding || isReviewing) ? "var(--ws-perf)" : resolvedFocus === "engines" ? "var(--fg)" : "var(--line-strong)"}
              strokeWidth={activeEngine === "performance" && (isBuilding || isReviewing) ? "1.8" : "1.2"}
            />
            <rect x="26" y="161" width="3" height="32" rx="1.5" fill="var(--ws-perf)" />
            <text x="40" y="173" fontSize="12.5" fontWeight="600" fill="var(--fg)">Performance Engine</text>
            <text x="228" y="173" textAnchor="end" fontSize="10.5" fontFamily="var(--font-mono)" fontWeight="600" fill={activeEngine === "performance" && (isBuilding || isReviewing) ? "var(--ws-perf)" : "var(--fg-muted)"}>
              {activeEngine === "performance" && (isBuilding || isReviewing) ? "ACTIVE" : String(perfCount)}
            </text>
            <text x="40" y="189" fontSize="10.5" fill="var(--fg-muted)">makes it fast</text>
          </g>

          {/* Connectors: 3 Engines -> Merge Queue */}
          <path d={P_COORD_MQ} fill="none" stroke={wireStroke(coordRunning || resolvedFocus === "coordinator", "var(--ws-coord)")} strokeWidth={wireWidth(coordRunning)} strokeDasharray={coordRunning ? "6 4" : undefined} className={coordRunning ? "pf-flow-dash" : undefined} markerEnd="url(#pf-head)" />
          <path d={P_FEAT_MQ} fill="none" stroke={wireStroke(activeEngine === "feature" && (isBuilding || isReviewing), "var(--ws-feature)")} strokeWidth={wireWidth(activeEngine === "feature" && (isBuilding || isReviewing))} markerEnd="url(#pf-head)" />
          <path d={P_PERF_MQ} fill="none" stroke={wireStroke(activeEngine === "performance" && (isBuilding || isReviewing), "var(--ws-perf)")} strokeWidth={wireWidth(activeEngine === "performance" && (isBuilding || isReviewing))} markerEnd="url(#pf-head)" />

          {coordRunning && <FlowPacket pathD={P_COORD_MQ} color="var(--ws-coord)" dur="2.6s" />}
          {activeEngine === "feature" && (isBuilding || isReviewing) && <FlowPacket pathD={P_FEAT_MQ} color="var(--ws-feature)" dur="2.4s" />}
          {activeEngine === "performance" && (isBuilding || isReviewing) && <FlowPacket pathD={P_PERF_MQ} color="var(--ws-perf)" dur="2.4s" />}

          {/* Group label: 02 Blind 2x2 Task Gate */}
          <text x="26" y="232" fontSize="10.5" fontFamily="var(--font-mono)" fill="var(--fg-faint)">
            02 · ACTIVE TASK GATE · {watchedTask ? cleanPreviewText(watchedTask.title, 34).toUpperCase() : "4 DISTINCT MODELS"}
          </text>

          {/* Task node */}
          <g {...nodeInteractive("task-gate", "tasks", "Drill into task story", true)}>
            <rect
              className="pf-node-box"
              x="26"
              y="274"
              width="72"
              height="44"
              rx="6"
              fill="var(--bg-subtle)"
              stroke={isBuilding || isReviewing ? "var(--sig-warn)" : resolvedFocus === "task-gate" ? "var(--fg)" : "var(--line-strong)"}
              strokeWidth={isBuilding || isReviewing ? "1.6" : "1.2"}
            />
            <text x="62" y="294" textAnchor="middle" fontSize="11.5" fontWeight="600" fill="var(--fg)">task</text>
            <text x="62" y="309" textAnchor="middle" fontSize="9" fontFamily="var(--font-mono)" fill="var(--fg-muted)">
              {watchedTask ? (watchedTask.chainSize > 1 ? `try ${watchedTask.attemptNumber}/${watchedTask.chainSize}` : formatTaskStage(watchedTask.stage).label.slice(0, 8)) : "ready"}
            </text>
          </g>

          {/* Builder A */}
          <g {...nodeInteractive("task-gate", "tasks", "Builder A isolated clone", true)}>
            <rect
              className="pf-node-box"
              x="138"
              y="242"
              width="128"
              height="42"
              rx="6"
              fill="var(--bg-surface)"
              stroke={baState.running ? "var(--sig-warn)" : baState.done ? "var(--sig-ok-line)" : "var(--line-strong)"}
              strokeWidth={baState.running ? "1.8" : "1.2"}
            />
            {baState.running && <PulseRing cx={152} cy={263} color={baState.color} />}
            <circle cx="152" cy="263" r="3" fill={baState.color} />
            <text x="162" y="261" fontSize="11.5" fontWeight="600" fill="var(--fg)">Builder A</text>
            <text x="162" y="275" fontSize="9.2" fontFamily="var(--font-mono)" fill="var(--fg-muted)">
              {watchedThreads.builderA ? `${watchedThreads.builderA.stepCount} steps` : "isolated"}
            </text>
            <text x="258" y="261" textAnchor="end" fontSize="9.5" fontFamily="var(--font-mono)" fontWeight="600" fill={baState.color}>
              {baState.text}
            </text>
          </g>

          {/* Physical Isolation Wall */}
          <rect x="138" y="290" width="128" height="12" rx="3" fill="url(#pf-wall-hatch)" stroke="var(--line-strong)" strokeWidth="1" />
          <text x="202" y="314" textAnchor="middle" fontSize="9.5" fontFamily="var(--font-mono)" fill="var(--fg-faint)">
            WALL · BLIND ISOLATION
          </text>

          {/* Builder B */}
          <g {...nodeInteractive("task-gate", "tasks", "Builder B isolated clone", true)}>
            <rect
              className="pf-node-box"
              x="138"
              y="322"
              width="128"
              height="42"
              rx="6"
              fill="var(--bg-surface)"
              stroke={bbState.running ? "var(--sig-warn)" : bbState.done ? "var(--sig-ok-line)" : "var(--line-strong)"}
              strokeWidth={bbState.running ? "1.8" : "1.2"}
            />
            {bbState.running && <PulseRing cx={152} cy={343} color={bbState.color} />}
            <circle cx="152" cy="343" r="3" fill={bbState.color} />
            <text x="162" y="341" fontSize="11.5" fontWeight="600" fill="var(--fg)">Builder B</text>
            <text x="162" y="355" fontSize="9.2" fontFamily="var(--font-mono)" fill="var(--fg-muted)">
              {watchedThreads.builderB ? `${watchedThreads.builderB.stepCount} steps` : "isolated"}
            </text>
            <text x="258" y="341" textAnchor="end" fontSize="9.5" fontFamily="var(--font-mono)" fontWeight="600" fill={bbState.color}>
              {bbState.text}
            </text>
          </g>

          {/* Task -> Builders */}
          <path d={P_TASK_BA} fill="none" stroke={wireStroke(isBuilding, "var(--sig-warn)")} strokeWidth={wireWidth(isBuilding)} markerEnd={isBuilding ? "url(#pf-head-warn)" : "url(#pf-head)"} />
          <path d={P_TASK_BB} fill="none" stroke={wireStroke(isBuilding && bbState.text !== "SKIP", "var(--sig-warn)")} strokeWidth={wireWidth(isBuilding && bbState.text !== "SKIP")} markerEnd={isBuilding ? "url(#pf-head-warn)" : "url(#pf-head)"} />
          {baState.running && <FlowPacket pathD={P_TASK_BA} color="var(--sig-warn)" dur="1.4s" />}
          {bbState.running && <FlowPacket pathD={P_TASK_BB} color="var(--sig-warn)" dur="1.4s" begin="0.5s" />}

          {/* Reviewer 1 */}
          <g {...nodeInteractive("task-gate", "tasks", "Reviewer 1 independent review", true)}>
            <rect
              className="pf-node-box"
              x="334"
              y="242"
              width="132"
              height="42"
              rx="6"
              fill="var(--bg-surface)"
              stroke={r1State.running ? "var(--sig-warn)" : r1State.text === "PASS" ? "var(--sig-ok-line)" : r1State.text === "BLOCK" ? "var(--sig-err-line)" : "var(--line-strong)"}
              strokeWidth={r1State.running ? "1.8" : "1.2"}
            />
            {r1State.running && <PulseRing cx={348} cy={263} color={r1State.color} />}
            <circle cx="348" cy="263" r="3" fill={r1State.color} />
            <text x="358" y="261" fontSize="11.5" fontWeight="600" fill="var(--fg)">Reviewer 1</text>
            <text x="358" y="275" fontSize="9.2" fontFamily="var(--font-mono)" fill="var(--fg-muted)">
              {watchedThreads.reviewer1 ? `${watchedThreads.reviewer1.stepCount} steps` : "independent"}
            </text>
            <text x="458" y="261" textAnchor="end" fontSize="9.5" fontFamily="var(--font-mono)" fontWeight="600" fill={r1State.color}>
              {r1State.text}
            </text>
          </g>

          {/* Reviewer 2 */}
          <g {...nodeInteractive("task-gate", "tasks", "Reviewer 2 independent review", true)}>
            <rect
              className="pf-node-box"
              x="334"
              y="322"
              width="132"
              height="42"
              rx="6"
              fill="var(--bg-surface)"
              stroke={r2State.running ? "var(--sig-warn)" : r2State.text === "PASS" ? "var(--sig-ok-line)" : r2State.text === "BLOCK" ? "var(--sig-err-line)" : "var(--line-strong)"}
              strokeWidth={r2State.running ? "1.8" : "1.2"}
            />
            {r2State.running && <PulseRing cx={348} cy={343} color={r2State.color} />}
            <circle cx="348" cy="343" r="3" fill={r2State.color} />
            <text x="358" y="341" fontSize="11.5" fontWeight="600" fill="var(--fg)">Reviewer 2</text>
            <text x="358" y="355" fontSize="9.2" fontFamily="var(--font-mono)" fill="var(--fg-muted)">
              {watchedThreads.reviewer2 ? `${watchedThreads.reviewer2.stepCount} steps` : "independent"}
            </text>
            <text x="458" y="341" textAnchor="end" fontSize="9.5" fontFamily="var(--font-mono)" fontWeight="600" fill={r2State.color}>
              {r2State.text}
            </text>
          </g>

          {/* 2x2 cross-review wires */}
          <path d={P_BA_R1} fill="none" stroke={wireStroke(isReviewing || baState.done, isReviewing ? "var(--ws-perf)" : "var(--sig-ok)")} strokeWidth={wireWidth(isReviewing)} markerEnd="url(#pf-head)" />
          <path d={P_BA_R2} fill="none" stroke={wireStroke(isReviewing || baState.done, isReviewing ? "var(--ws-perf)" : "var(--sig-ok)")} strokeWidth={wireWidth(isReviewing)} markerEnd="url(#pf-head)" />
          <path d={P_BB_R1} fill="none" stroke={wireStroke(isReviewing || bbState.done, isReviewing ? "var(--ws-perf)" : "var(--sig-ok)")} strokeWidth={wireWidth(isReviewing)} markerEnd="url(#pf-head)" />
          <path d={P_BB_R2} fill="none" stroke={wireStroke(isReviewing || bbState.done, isReviewing ? "var(--ws-perf)" : "var(--sig-ok)")} strokeWidth={wireWidth(isReviewing)} markerEnd="url(#pf-head)" />

          {(isReviewing || (isBuilding && baState.done)) && (
            <>
              <FlowPacket pathD={P_BA_R1} color="var(--ws-perf)" dur="1.7s" />
              <FlowPacket pathD={P_BA_R2} color="var(--ws-perf)" dur="1.9s" begin="0.3s" />
            </>
          )}
          {(isReviewing || (isBuilding && bbState.done)) && (
            <>
              <FlowPacket pathD={P_BB_R1} color="var(--ws-perf)" dur="1.9s" begin="0.6s" />
              <FlowPacket pathD={P_BB_R2} color="var(--ws-perf)" dur="1.7s" begin="0.9s" />
            </>
          )}

          <text x="400" y="382" textAnchor="middle" fontSize="10" fontFamily="var(--font-mono)" fill="var(--fg-muted)">
            nobody reviews their own work · click to drill in
          </text>

          {/* Reviewers -> Merge Queue */}
          <path d={P_R1_MQ} fill="none" stroke={wireStroke(isApprovedOrQueued, "var(--sig-ok)")} strokeWidth={wireWidth(isApprovedOrQueued)} markerEnd={isApprovedOrQueued ? "url(#pf-head-ok)" : "url(#pf-head)"} />
          <path d={P_R2_MQ} fill="none" stroke={wireStroke(isApprovedOrQueued, "var(--sig-ok)")} strokeWidth={wireWidth(isApprovedOrQueued)} markerEnd={isApprovedOrQueued ? "url(#pf-head-ok)" : "url(#pf-head)"} />
          {isApprovedOrQueued && (
            <>
              <FlowPacket pathD={P_R1_MQ} color="var(--sig-ok)" dur="1.8s" />
              <FlowPacket pathD={P_R2_MQ} color="var(--sig-ok)" dur="1.8s" begin="0.6s" />
            </>
          )}

          {/* Merge Queue */}
          <g {...nodeInteractive("merge-queue", "queue", `Merge Queue: ${pendingCount} queued, ${evictedCount} evicted`)}>
            <rect
              className="pf-node-box"
              x="526"
              y="220"
              width="164"
              height="114"
              rx="9"
              fill="var(--bg-surface)"
              stroke={isQueueMoving ? "var(--ws-queue)" : resolvedFocus === "merge-queue" ? "var(--fg)" : "var(--line-strong)"}
              strokeWidth={isQueueMoving ? "1.9" : "1.5"}
            />
            <rect x="526" y="220" width="164" height="3" rx="1.5" fill="var(--ws-queue)" />
            <text x="608" y="246" textAnchor="middle" fontSize="13" fontWeight="600" fill="var(--fg)">
              merge queue
            </text>
            <text x="608" y="266" textAnchor="middle" fontSize="10.5" fill="var(--fg-muted)">
              only way into {mainBranch} · no PRs
            </text>
            <text x="608" y="282" textAnchor="middle" fontSize="10.5" fill="var(--fg-muted)">
              batches of 3 or less
            </text>
            <line x1="542" y1="296" x2="674" y2="296" stroke="var(--line)" strokeWidth="1" />
            <text x="608" y="317" textAnchor="middle" fontSize="11" fontFamily="var(--font-mono)" fill="var(--fg)">
              {pendingCount}/3 queued · {evictedCount} evicted
            </text>
          </g>

          {/* Cross-OS Matrix */}
          {(
            [
              { y: 204, label: "Linux", state: linuxS },
              { y: 258, label: "macOS", state: macosS },
              { y: 312, label: "Windows", state: winS },
            ] as const
          ).map((os) => (
            <g key={os.label} {...nodeInteractive("cross-os", "queue", `${os.label} status: ${os.state.text}`)}>
              <rect className="pf-node-box" x="746" y={os.y} width="148" height="40" rx="6" fill="var(--bg-surface)" stroke={resolvedFocus === "cross-os" ? "var(--fg)" : "var(--line-strong)"} strokeWidth="1.2" />
              {os.state.text === "NEXT" && <PulseRing cx={760} cy={os.y + 20} color={os.state.fill} />}
              <circle cx="760" cy={os.y + 20} r="3" fill={os.state.fill} />
              <text x="770" y={os.y + 24} fontSize="12" fontWeight="600" fill="var(--fg)">{os.label}</text>
              <text x="884" y={os.y + 24} textAnchor="end" fontSize="9.5" fontFamily="var(--font-mono)" fontWeight="600" fill={os.state.fill}>
                {os.state.text}
              </text>
            </g>
          ))}

          <text x="820" y="370" textAnchor="middle" fontSize="10" fontFamily="var(--font-mono)" fill="var(--fg-muted)">
            same SHA on all 3
          </text>

          {/* Queue -> OS */}
          <path d={P_MQ_LIN} fill="none" stroke={wireStroke(isQueueMoving || linuxS.text === "PASS", isQueueMoving ? "var(--ws-queue)" : "var(--sig-ok)")} strokeWidth={wireWidth(isQueueMoving)} markerEnd="url(#pf-head)" />
          <path d={P_MQ_MAC} fill="none" stroke={wireStroke(isQueueMoving || macosS.text === "PASS", isQueueMoving ? "var(--ws-queue)" : "var(--sig-ok)")} strokeWidth={wireWidth(isQueueMoving)} markerEnd="url(#pf-head)" />
          <path d={P_MQ_WIN} fill="none" stroke={wireStroke(isQueueMoving || winS.text === "PASS", isQueueMoving ? "var(--ws-queue)" : "var(--sig-ok)")} strokeWidth={wireWidth(isQueueMoving)} markerEnd="url(#pf-head)" />
          {isQueueMoving && (
            <>
              <FlowPacket pathD={P_MQ_LIN} color="var(--ws-queue)" dur="1.8s" />
              <FlowPacket pathD={P_MQ_MAC} color="var(--ws-queue)" dur="1.8s" begin="0.3s" />
              <FlowPacket pathD={P_MQ_WIN} color="var(--ws-queue)" dur="1.8s" begin="0.6s" />
            </>
          )}

          {/* Bisect feedback arc */}
          <path
            className="pf-flow-dash"
            d={P_BISECT}
            fill="none"
            stroke="var(--sig-err)"
            strokeWidth={evictedCount > 0 ? "1.9" : "1.4"}
            strokeDasharray="5 4"
            markerEnd="url(#pf-head-err)"
          />
          {evictedCount > 0 && <FlowPacket pathD={P_BISECT} color="var(--sig-err)" dur="2.6s" r={2.8} />}
          <text x="744" y="108" textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--sig-err)">
            fails? split batch in half
          </text>
          <text x="744" y="123" textAnchor="middle" fontSize="10.5" fill="var(--fg-muted)">
            kick out bad commit, land the rest
          </text>

          {/* main node */}
          <g {...nodeInteractive("main", "queue", `Protected ${mainBranch} at ${mainSha}`)}>
            <rect className="pf-node-box" x="944" y="254" width="96" height="48" rx="7" fill="var(--bg-surface)" stroke={resolvedFocus === "main" ? "var(--fg)" : "var(--sig-ok-line)"} strokeWidth="1.5" />
            <text x="992" y="274" textAnchor="middle" fontSize="12.5" fontWeight="600" fill="var(--fg)">{mainBranch}</text>
            <text x="992" y="291" textAnchor="middle" fontSize="10" fontFamily="var(--font-mono)" fill="var(--sig-ok)">
              {mainSha}
            </text>
          </g>

          {/* OS -> main */}
          <path d={P_LIN_MAIN} fill="none" stroke={wireStroke(landedCount > 0, "var(--sig-ok)")} strokeWidth={wireWidth(landedCount > 0)} markerEnd={landedCount > 0 ? "url(#pf-head-ok)" : "url(#pf-head)"} />
          <path d={P_MAC_MAIN} fill="none" stroke={wireStroke(landedCount > 0, "var(--sig-ok)")} strokeWidth={wireWidth(landedCount > 0)} markerEnd={landedCount > 0 ? "url(#pf-head-ok)" : "url(#pf-head)"} />
          <path d={P_WIN_MAIN} fill="none" stroke={wireStroke(landedCount > 0, "var(--sig-ok)")} strokeWidth={wireWidth(landedCount > 0)} markerEnd={landedCount > 0 ? "url(#pf-head-ok)" : "url(#pf-head)"} />
          {landedCount > 0 && (
            <>
              <FlowPacket pathD={P_LIN_MAIN} color="var(--sig-ok)" dur="2.2s" />
              <FlowPacket pathD={P_MAC_MAIN} color="var(--sig-ok)" dur="2.2s" begin="0.4s" />
              <FlowPacket pathD={P_WIN_MAIN} color="var(--sig-ok)" dur="2.2s" begin="0.8s" />
            </>
          )}

          {/* Bottom-right: Self-improving skill loop */}
          <g {...nodeInteractive("skills-ab", "skills", `Skills and blind A/B loop: ${shippedSkills} shipped, ${droppedSkills} dropped`)}>
            <rect
              className="pf-node-box"
              x="526"
              y="394"
              width="514"
              height="118"
              rx="9"
              fill="var(--bg-chrome)"
              stroke={resolvedFocus === "skills-ab" ? "var(--fg)" : "var(--line-strong)"}
              strokeWidth="1.2"
            />

            <rect x="540" y="412" width="206" height="38" rx="5" fill="var(--bg-surface)" stroke="var(--line-strong)" strokeWidth="1" />
            <text x="550" y="428" fontSize="11.5" fontWeight="600" fill="var(--fg)">skills = judgment</text>
            <text x="550" y="443" fontSize="9.8" fill="var(--fg-muted)">principles · goals · research</text>

            <rect x="540" y="460" width="206" height="38" rx="5" fill="var(--bg-surface)" stroke="var(--line-strong)" strokeWidth="1" />
            <text x="550" y="476" fontSize="11.5" fontWeight="600" fill="var(--fg)">code + tests = rules</text>
            <text x="550" y="491" fontSize="9.8" fill="var(--fg-muted)">mechanics enforced in code</text>

            <text x="766" y="412" fontSize="9.5" fontFamily="var(--font-mono)" fill="var(--fg-faint)">
              EVERY SKILL EDIT
            </text>

            <rect x="766" y="420" width="90" height="26" rx="5" fill="var(--bg-surface)" stroke="var(--line-strong)" strokeWidth="1" />
            <text x="811" y="437" textAnchor="middle" fontSize="10.5" fontWeight="600" fill="var(--fg)">edit skill</text>

            <line x1="856" y1="433" x2="880" y2="433" stroke="var(--fg-muted)" strokeWidth="1.2" markerEnd="url(#pf-head)" />

            <rect x="884" y="420" width="142" height="26" rx="5" fill="var(--bg-surface)" stroke="var(--ws-queue)" strokeWidth="1.2" />
            <text x="955" y="437" textAnchor="middle" fontSize="10.5" fontWeight="600" fill="var(--fg)">blind A/B test</text>

            <path d="M 936 446 L 936 458 L 830 458 L 830 470" fill="none" stroke="var(--sig-ok)" strokeWidth="1.3" markerEnd="url(#pf-head-ok)" />
            <path d="M 974 446 L 974 470" fill="none" stroke="var(--sig-err)" strokeWidth="1.3" markerEnd="url(#pf-head-err)" />

            <rect x="766" y="474" width="128" height="24" rx="5" fill="var(--sig-ok-bg)" stroke="var(--sig-ok-line)" strokeWidth="1" />
            <text x="830" y="490" textAnchor="middle" fontSize="10.5" fontWeight="600" fill="var(--sig-ok)">
              better → ship ({shippedSkills})
            </text>

            <rect x="906" y="474" width="120" height="24" rx="5" fill="var(--sig-err-bg)" stroke="var(--sig-err-line)" strokeWidth="1" />
            <text x="966" y="490" textAnchor="middle" fontSize="10.5" fontWeight="600" fill="var(--sig-err)">
              worse → drop ({droppedSkills})
            </text>
          </g>
        </svg>
      </div>

      {/* Narrow side-pane viewport (<= 760px): live animated vertical pipeline */}
      <div className="pf-schematic-compact">
        <button
          className={`pf-compact-stage ${coordRunning ? "live" : ""}`}
          onClick={() => onSelectTab("trail")}
        >
          <div className="pf-row">
            <span className="pf-mono pf-faint">01 · WORKSTREAMS</span>
            <span className="pf-mono pf-muted">
              {coordRunning ? "● Coordinator live" : `${coordCount + featCount + perfCount} tasks`}
            </span>
          </div>
          {coordThread && (
            <div className="pf-muted" style={{ fontSize: 11.5 }}>
              {cleanPreviewText(coordThread.currentAction, 95)}
            </div>
          )}
          <div className="pf-compact-chips">
            <span className="pf-tag"><span className="pf-dot coord" />Coordinator {coordCount}</span>
            <span className="pf-tag"><span className="pf-dot feature" />Feature {featCount}</span>
            <span className="pf-tag"><span className="pf-dot performance" />Perf {perfCount}</span>
          </div>
        </button>

        <div className={`pf-compact-arrow ${isBuilding || isReviewing ? "live" : ""}`}>↓</div>

        <button
          className={`pf-compact-stage ${isBuilding || isReviewing ? "live" : ""}`}
          onClick={() => openTaskOrTab("tasks", true)}
        >
          <div className="pf-row">
            <span className="pf-mono pf-faint">02 · BLIND 2x2 GATE</span>
            <span className="pf-mono pf-muted">
              {watchedTask ? formatTaskStage(watchedTask.stage).label : "ready"}
            </span>
          </div>
          {watchedTask && (
            <div style={{ fontWeight: 600, fontSize: 12.5 }}>{watchedTask.title}</div>
          )}
          <div className="pf-compact-chips">
            <span className={`pf-tag ${baState.done ? "ok" : baState.running ? "warn" : ""}`}>Builder A · {baState.text}</span>
            <span className="pf-mono pf-faint">║</span>
            <span className={`pf-tag ${bbState.done ? "ok" : bbState.running ? "warn" : ""}`}>Builder B · {bbState.text}</span>
            <span className="pf-mono pf-faint">→</span>
            <span className={`pf-tag ${r1State.text === "PASS" ? "ok" : r1State.text === "BLOCK" ? "err" : r1State.running ? "warn" : ""}`}>R1 · {r1State.text}</span>
            <span className={`pf-tag ${r2State.text === "PASS" ? "ok" : r2State.text === "BLOCK" ? "err" : r2State.running ? "warn" : ""}`}>R2 · {r2State.text}</span>
          </div>
        </button>

        <div className={`pf-compact-arrow ${isQueueMoving ? "live" : ""}`}>↓</div>

        <button
          className={`pf-compact-stage ${isQueueMoving ? "live" : ""}`}
          onClick={() => onSelectTab("queue")}
        >
          <div className="pf-row">
            <span className="pf-mono pf-faint">03 · RELEASE QUEUE → {mainBranch}@{mainSha}</span>
            <span className="pf-mono">{pendingCount}/3 · {evictedCount} blocked</span>
          </div>
          <div className="pf-compact-chips">
            <span className={`pf-tag ${linuxS.cls}`}>Linux {linuxS.text}</span>
            <span className={`pf-tag ${macosS.cls}`}>macOS {macosS.text}</span>
            <span className={`pf-tag ${winS.cls}`}>Windows {winS.text}</span>
            <span className="pf-tag ok">{mainBranch} ({landedCount})</span>
          </div>
        </button>
      </div>

      {/* Live Schematic Inspector Footer (wide only) */}
      <div className="pf-stage-inspector pf-schematic-wide">
        <div className="pf-row-left" style={{ gap: 10, minWidth: 0, flex: 1 }}>
          <span className="pf-mono" style={{ fontWeight: 600, color: "var(--fg)", whiteSpace: "nowrap" }}>
            {activeInfo.title}
          </span>
          <span className="pf-muted" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
            {activeInfo.detail}
          </span>
        </div>
        <button className="pf-btn sm" onClick={activeInfo.action}>
          {activeInfo.cta} →
        </button>
      </div>
    </div>
  );
}
