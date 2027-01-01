import type {
  ActiveRepoSnapshot,
  EngineKind,
  FactoryTab,
  ReviewerSummary,
  TaskSnapshot,
} from "../core/types.js";

export function formatModelName(raw: string): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "inherit") return "Default model";
  if (lower === "flash_lite" || lower === "flash-lite") return "Gemini Flash Lite";
  if (lower === "flash") return "Gemini Flash";
  if (lower === "pro") return "Gemini Pro";
  return trimmed;
}

export function formatEngineLabel(engine: EngineKind): string {
  if (engine === "coordinator") return "Planning";
  if (engine === "feature") return "Feature & Fix";
  return "Performance";
}

export function cleanPreviewText(raw: string, maxLen = 155): string {
  const cleaned = raw
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  const cut = cleaned.slice(0, maxLen - 1);
  const sp = cut.lastIndexOf(" ");
  const safe = sp > maxLen * 0.6 ? cut.slice(0, sp) : cut;
  return `${safe.replace(/[,:;.\-–—(\s]+$/, "")}…`;
}

export function formatScore(score: number, scoreScale?: 10 | 100): string {
  const scale = scoreScale ?? (score > 10 ? 100 : 10);
  return `${score}/${scale}`;
}

export function formatReviewerBrief(label: string, rev: ReviewerSummary | null): string | null {
  if (!rev) return null;
  const verdictWord = rev.status === "PASS" ? "approved" : "rejected";
  const issuePart =
    rev.blockingCount > 0
      ? `, ${rev.blockingCount} ${rev.blockingCount === 1 ? "issue" : "issues"}`
      : "";
  return `${label} ${verdictWord} (${formatScore(rev.score, rev.scoreScale)}${issuePart})`;
}

export function formatElapsed(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return "<1m";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`;
}

export function formatTaskStage(stage: TaskSnapshot["stage"]): {
  label: string;
  cls: string;
  explanation: string;
} {
  switch (stage) {
    case "landed":
      return {
        label: "Shipped",
        cls: "ok",
        explanation: "Approved by 2 reviewers and verified by the release queue.",
      };
    case "admitted":
      return {
        label: "Approved",
        cls: "ok",
        explanation: "Passed both independent reviewers.",
      };
    case "queued":
      return {
        label: "Waiting to ship",
        cls: "",
        explanation: "In the release queue awaiting cross-OS verification.",
      };
    case "reviewing":
      return {
        label: "In review",
        cls: "warn",
        explanation: "Two independent reviewers are checking builder solutions.",
      };
    case "building":
      return {
        label: "In progress",
        cls: "warn",
        explanation: "Isolated builders are implementing solutions separately.",
      };
    case "evicted":
      return {
        label: "Blocked by tests",
        cls: "err",
        explanation: "Failed release verification and was removed so healthy code could ship.",
      };
    case "rejected":
      return {
        label: "Needs revision",
        cls: "err",
        explanation: "Did not pass both independent reviewers.",
      };
    case "archived":
      return {
        label: "Archived",
        cls: "",
        explanation: "Temporary workspaces were cleaned up from disk.",
      };
  }
}

export function formatLiveProgressText(task: TaskSnapshot): string {
  const lp = task.liveProgress;
  if (!lp) return formatTaskStage(task.stage).explanation;
  if (task.stage === "reviewing") {
    if (lp.reviewer1Done && !lp.reviewer2Done) return "Reviewer 1 finished · waiting on Reviewer 2";
    if (!lp.reviewer1Done && lp.reviewer2Done) return "Reviewer 2 finished · waiting on Reviewer 1";
    return "Both independent reviewers are checking submissions";
  }
  if (task.stage === "building") {
    if (lp.builderBCommitted === null) {
      return lp.builderACommitted
        ? "Revision builder committed · ready to package for review"
        : "Revision builder is implementing the fix";
    }
    if (lp.builderACommitted && lp.builderBCommitted) {
      return "Both builders committed · ready to package for review";
    }
    if (lp.builderACommitted) return "Builder A committed · waiting on Builder B";
    if (lp.builderBCommitted) return "Builder B committed · waiting on Builder A";
    return "Builder A and Builder B are implementing in isolation";
  }
  return formatTaskStage(task.stage).explanation;
}

const KNOWN_PHASE_LABELS: Record<string, string> = {
  "task-init": "Started",
  "task-revise": "Revised",
  "task-packet": "Packaged",
  "task-adjudicate": "Reviewed",
  "mq-enqueue": "Queued",
  "mq-land": "Shipped",
  "mq-bisect": "Split batch",
  "mq-evict": "Blocked",
  "mq-error": "Paused",
  "skill-ab": "Rule test",
  "docs-bootstrap": "Setup",
  bootstrap: "Setup",
  "coordinator-research": "Research",
  "coordinator-audit": "Audit",
  "release-ci": "Release CI",
};

export function isKnownPhase(phase: string): boolean {
  return Object.prototype.hasOwnProperty.call(KNOWN_PHASE_LABELS, phase);
}

export function formatPhaseLabel(phase: string): string {
  return KNOWN_PHASE_LABELS[phase] ?? phase;
}

export function formatResultBadge(result: string): { label: string; cls: string } {
  const trimmed = result.trim();
  if (!trimmed) return { label: "", cls: "" };
  const upper = trimmed.toUpperCase();
  if (upper === "LANDED") return { label: "Shipped", cls: "ok" };
  if (upper === "ADMITTED") return { label: "Approved", cls: "ok" };
  if (upper === "SHIP") return { label: "Kept edit", cls: "ok" };
  if (upper === "DROP") return { label: "Rejected edit", cls: "err" };
  if (upper === "REJECTED") return { label: "Blocked", cls: "err" };
  if (upper === "SPLIT") return { label: "Split", cls: "warn" };
  if (upper === "REQUEUED") return { label: "Requeued", cls: "warn" };
  if (trimmed.toLowerCase() === "ready") return { label: "Ready", cls: "" };
  if (trimmed.startsWith("queue_depth=")) return { label: `Queue ${trimmed.slice(12)}`, cls: "" };
  return { label: trimmed, cls: "" };
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso.slice(0, 16).replace("T", " ");
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return iso.slice(0, 16).replace("T", " ");
  }
}

export function humanizeSlug(slug: string): string {
  const versionMatch = slug.match(/[-_]v(\d+)$/i);
  const versionSuffix = versionMatch ? ` (v${versionMatch[1]})` : "";
  const baseSlug = versionMatch ? slug.slice(0, -versionMatch[0].length) : slug;
  const cleaned = baseSlug
    .replace(/^(feat|coord|perf)-/i, "")
    .replace(/[-_]+/g, " ")
    .trim();
  if (!cleaned) return slug;
  const formatted = cleaned
    .replace(/\b(ui|ci|db|ret|dp|rc)(\d+)\b/gi, (_, p, n) => `${String(p).toUpperCase()}-${n}`)
    .replace(/\bg(\d+)\b/gi, (_, n) => `G-${n}`)
    .replace(/\bp(\d+)\b/gi, (_, n) => `P-${n}`)
    .replace(/\b(\d+)mib\b/gi, (_, n) => `${n} MiB`)
    .replace(/\b(\d+)mb\b/gi, (_, n) => `${n} MB`)
    .replace(/\b(\d+)kb\b/gi, (_, n) => `${n} KB`)
    .replace(
      /\b(ci|os|ui|ux|api|mcp|tsv|sha|pr|prs|ab|pii|sql|ssr|dom|css|js|ts|tsx)\b/gi,
      (m) => m.toUpperCase(),
    );
  const titled = formatted.charAt(0).toUpperCase() + formatted.slice(1);
  return `${titled}${versionSuffix}`;
}

export interface OverviewStatus {
  tone: "ok" | "warn" | "err" | "";
  headline: string;
  detail: string;
  ctaLabel: string;
  ctaTab: FactoryTab;
}

export function buildOverviewStatus(repo: ActiveRepoSnapshot): OverviewStatus {
  const branch = repo.queue.mainBranch || repo.branch || "main";
  const pending = repo.counts.pendingQueue;
  const landed = repo.counts.landedCommits;
  const evicted = repo.counts.evictedCommits;
  const latestBatch = repo.queue.landed[0] ?? null;
  const latestRejected = repo.queue.rejected[0] ?? null;
  const rejectedNewer =
    Boolean(latestRejected) &&
    (!latestBatch ||
      Date.parse(latestRejected!.rejectedAt) > Date.parse(latestBatch.landedAt));

  if (rejectedNewer && latestRejected) {
    const failedOs = latestRejected.failedPlatforms.map((f) => f.platform).join(", ") || "checks";
    return {
      tone: "err",
      headline: `1 change was blocked on ${failedOs} so ${branch} stayed safe`,
      detail: `"${humanizeSlug(latestRejected.taskId)}" failed verification and was removed from the batch automatically.`,
      ctaLabel: "Inspect blocked change",
      ctaTab: "queue",
    };
  }

  const activeTask = repo.tasks.find((t) => t.stage === "reviewing" || t.stage === "building");
  if (activeTask) {
    const elapsed = formatElapsed(activeTask.createdAt);
    const attemptPart =
      activeTask.chainSize > 1 ? ` · attempt ${activeTask.attemptNumber}/${activeTask.chainSize}` : "";
    const approvedNote =
      repo.counts.approvedTasks > 0
        ? ` ${repo.counts.approvedTasks} reviewed ${repo.counts.approvedTasks === 1 ? "task is" : "tasks are"} already approved.`
        : "";
    return {
      tone: "warn",
      headline: `${activeTask.stage === "reviewing" ? "In review" : "Building"}: ${activeTask.title}${attemptPart}`,
      detail: `${formatLiveProgressText(activeTask)}${elapsed ? ` (${elapsed} elapsed)` : ""}.${approvedNote}`,
      ctaLabel: "View live review",
      ctaTab: "tasks",
    };
  }

  if (pending > 0) {
    return {
      tone: "warn",
      headline: `${pending} approved ${pending === 1 ? "change is" : "changes are"} waiting to ship to ${branch}`,
      detail: `Next batch will test up to ${Math.min(pending, 3)} ${Math.min(pending, 3) === 1 ? "change" : "changes"} identically across ${repo.queue.requiredPlatforms.join(", ")}.`,
      ctaLabel: "Open Release Queue",
      ctaTab: "queue",
    };
  }

  if (repo.mainVerifiedByReceipt) {
    const parts: string[] = [];
    parts.push(
      `${landed} verified ${landed === 1 ? "change has" : "changes have"} shipped to ${branch}.`,
    );
    if (repo.counts.shippedSkills + repo.counts.droppedSkills > 0) {
      parts.push(
        `Rule tests: ${repo.counts.shippedSkills} kept, ${repo.counts.droppedSkills} rejected.`,
      );
    }
    if (!repo.principlesFile || !repo.goalsFile) {
      return {
        tone: "ok",
        headline: `${branch} is healthy and verified across Linux, macOS, and Windows`,
        detail: `${parts.join(" ")} Add project principles and goals so AI reviewers know your tradeoffs.`,
        ctaLabel: "Set up Rules & Goals",
        ctaTab: "skills",
      };
    }
    return {
      tone: "ok",
      headline: `${branch} is healthy and verified across Linux, macOS, and Windows`,
      detail: `${parts.join(" ")} Nothing is waiting in the queue.`,
      ctaLabel: "Start a reviewed task",
      ctaTab: "tasks",
    };
  }

  if (landed > 0) {
    return {
      tone: "ok",
      headline: `${landed} verified ${landed === 1 ? "change" : "changes"} shipped through the release queue`,
      detail:
        evicted > 0
          ? `${evicted} broken ${evicted === 1 ? "change was" : "changes were"} caught and blocked before reaching ${branch}.`
          : `All queued batches passed cross-OS verification.`,
      ctaLabel: "View Release Queue",
      ctaTab: "queue",
    };
  }

  if (repo.tasks.length > 0) {
    const latest = repo.tasks[0]!;
    if (latest.stage === "rejected") {
      return {
        tone: "err",
        headline: `Latest review needs revision: ${latest.title}`,
        detail:
          latest.blockingSummary[0] ||
          `${repo.counts.approvedTasks} approved, ${repo.counts.rejectedTasks} needing revision across ${repo.tasks.length} reviewed tasks.`,
        ctaLabel: "Inspect issues",
        ctaTab: "tasks",
      };
    }
    const aheadPart =
      repo.aheadOfMain > 0
        ? ` Branch ${repo.branch} is ${repo.aheadOfMain} ${repo.aheadOfMain === 1 ? "commit" : "commits"} ahead of ${branch}.`
        : "";
    return {
      tone: "ok",
      headline: `${repo.counts.approvedTasks} independently approved ${repo.counts.approvedTasks === 1 ? "task" : "tasks"} in ${repo.name}`,
      detail: `${repo.tasks.length} total tasks recorded (${repo.counts.approvedTasks} approved, ${repo.counts.rejectedTasks} needing revision).${aheadPart}`,
      ctaLabel: "Open Reviews",
      ctaTab: "tasks",
    };
  }

  return {
    tone: "",
    headline: `Ready to run independently reviewed changes in ${repo.name}`,
    detail:
      "Each change is built by 2 isolated models, checked by 2 independent reviewers, and tested across 3 operating systems before landing.",
    ctaLabel: "Start first task",
    ctaTab: "tasks",
  };
}

export interface OverviewHighlight {
  id: string;
  dotCls: string;
  badge: string;
  badgeCls: string;
  title: string;
  subtitle: string;
  time: string;
  tab: FactoryTab;
}

export function buildOverviewHighlights(repo: ActiveRepoSnapshot): OverviewHighlight[] {
  const items: Array<OverviewHighlight & { sortTs: string }> = [];

  for (const batch of repo.queue.landed.slice(0, 3)) {
    const names = batch.commits.map((c) => humanizeSlug(c.taskId)).join(", ") || batch.batchId;
    items.push({
      id: `landed-${batch.batchId}-${batch.landingSha}`,
      dotCls: "ok",
      badge: "Shipped",
      badgeCls: "ok",
      title: names,
      subtitle: `Verified on commit ${batch.landingSha.slice(0, 8)}`,
      time: formatShortTime(batch.landedAt),
      sortTs: batch.landedAt || "",
      tab: "queue",
    });
  }

  for (const rej of repo.queue.rejected.slice(0, 2)) {
    const osList = rej.failedPlatforms.map((f) => f.platform).join(", ");
    items.push({
      id: `evicted-${rej.batchId}-${rej.taskId}`,
      dotCls: "err",
      badge: "Blocked",
      badgeCls: "err",
      title: humanizeSlug(rej.taskId),
      subtitle: osList
        ? `Failed on ${osList} and was removed from the batch automatically`
        : "Conflicted with latest changes and was removed from the batch",
      time: formatShortTime(rej.rejectedAt),
      sortTs: rej.rejectedAt || "",
      tab: "queue",
    });
  }

  for (const run of repo.skillAbRuns.slice(0, 2)) {
    const kept = run.decision === "SHIP";
    const dropped = run.decision === "DROP";
    items.push({
      id: `ab-${run.runId}`,
      dotCls: kept ? "ok" : dropped ? "err" : "warn",
      badge: kept ? "Rule kept" : dropped ? "Rule rejected" : "Testing rule",
      badgeCls: kept ? "ok" : dropped ? "err" : "warn",
      title: `Rule edit for ${run.skillName}`,
      subtitle:
        run.decision === "PENDING"
          ? `Testing across ${run.tally.totalTasks} realistic tasks`
          : `Blind test result: ${run.tally.candidateWins} wins, ${run.tally.baselineWins} losses, ${run.tally.ties} ties (judge: ${formatModelName(run.judgeModel)})`,
      time: formatShortTime(run.decidedAt),
      sortTs: run.decidedAt || "",
      tab: "skills",
    });
  }

  const remainingSlots = Math.max(2, 5 - items.length);
  const seenChains = new Set<string>();
  const diverseTasks: TaskSnapshot[] = [];
  for (const t of repo.tasks) {
    if (t.stage === "landed" || t.stage === "archived") continue;
    if (seenChains.has(t.chainKey)) continue;
    seenChains.add(t.chainKey);
    diverseTasks.push(t);
    if (diverseTasks.length >= remainingSlots) break;
  }
  for (const task of diverseTasks) {
    const st = formatTaskStage(task.stage);
    const subtitle =
      task.stage === "building" || task.stage === "reviewing"
        ? formatLiveProgressText(task)
        : task.stage === "rejected" && task.blockingSummary[0]
          ? cleanPreviewText(task.blockingSummary[0], 155)
          : cleanPreviewText(task.summary || st.explanation, 155);
    items.push({
      id: `task-${task.taskId}`,
      dotCls:
        task.stage === "evicted" || task.stage === "rejected"
          ? "err"
          : task.stage === "admitted"
            ? "ok"
            : "warn",
      badge: st.label,
      badgeCls: st.cls,
      title: task.title,
      subtitle,
      time: formatShortTime(task.createdAt),
      sortTs: task.createdAt || "",
      tab: "tasks",
    });
  }

  return items
    .sort((a, b) => b.sortTs.localeCompare(a.sortTs))
    .slice(0, 5);
}
