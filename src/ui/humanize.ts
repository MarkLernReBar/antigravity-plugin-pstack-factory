import type { ActiveRepoSnapshot, EngineKind, FactoryTab, TaskSnapshot } from "../core/types.js";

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

export function formatTaskStage(stage: TaskSnapshot["stage"]): {
  label: string;
  cls: string;
  explanation: string;
} {
  switch (stage) {
    case "landed":
      return { label: "Shipped", cls: "ok", explanation: "Approved by 2 reviewers and passed Linux, macOS, and Windows." };
    case "admitted":
      return { label: "Approved", cls: "ok", explanation: "Passed both independent reviewers. Ready to enter the release queue." };
    case "queued":
      return { label: "Waiting to ship", cls: "", explanation: "In the release queue awaiting Linux, macOS, and Windows checks." };
    case "reviewing":
      return { label: "In review", cls: "", explanation: "Two independent reviewers are checking both builder solutions." };
    case "building":
      return { label: "In progress", cls: "warn", explanation: "Two isolated builders are implementing solutions separately." };
    case "evicted":
      return { label: "Blocked by tests", cls: "err", explanation: "Failed cross-OS verification and was removed so healthy code could ship." };
    case "rejected":
      return { label: "Needs revision", cls: "err", explanation: "Did not pass both independent reviewers." };
  }
}

export function formatPhaseLabel(phase: string): string {
  switch (phase) {
    case "task-init":
      return "Started";
    case "task-packet":
      return "Packaged";
    case "task-adjudicate":
      return "Reviewed";
    case "mq-enqueue":
      return "Queued";
    case "mq-land":
      return "Shipped";
    case "mq-bisect":
      return "Split batch";
    case "mq-evict":
      return "Blocked";
    case "mq-error":
      return "Paused";
    case "skill-ab":
      return "Rule test";
    case "docs-bootstrap":
      return "Setup";
    default:
      return phase;
  }
}

export function formatResultBadge(result: string): { label: string; cls: string } {
  const upper = result.toUpperCase();
  if (upper === "LANDED") return { label: "Shipped", cls: "ok" };
  if (upper === "ADMITTED") return { label: "Approved", cls: "ok" };
  if (upper === "SHIP") return { label: "Kept edit", cls: "ok" };
  if (upper === "DROP") return { label: "Rejected edit", cls: "err" };
  if (upper === "REJECTED") return { label: "Blocked", cls: "err" };
  if (upper === "SPLIT") return { label: "Split", cls: "warn" };
  if (upper === "REQUEUED") return { label: "Requeued", cls: "warn" };
  if (result.toLowerCase() === "ready") return { label: "Ready", cls: "" };
  if (result.startsWith("queue_depth=")) return { label: `Queue ${result.slice(12)}`, cls: "" };
  return { label: result, cls: "" };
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
  const cleaned = slug
    .replace(/^(feat|coord|perf)-/i, "")
    .replace(/[-_]+/g, " ")
    .trim();
  if (!cleaned) return slug;
  const spaced = cleaned.replace(/\b(ci|os|ui|ux|api|mcp|tsv|sha|pr|prs|ab)\b/gi, (m) =>
    m.toUpperCase(),
  );
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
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

  if (pending > 0) {
    return {
      tone: "warn",
      headline: `${pending} approved ${pending === 1 ? "change is" : "changes are"} waiting to ship to ${branch}`,
      detail: `Next batch will test up to ${Math.min(pending, 3)} ${Math.min(pending, 3) === 1 ? "change" : "changes"} identically on Linux, macOS, and Windows.`,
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
          : `All queued batches passed Linux, macOS, and Windows checks.`,
      ctaLabel: "View Release Queue",
      ctaTab: "queue",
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
      subtitle: `Passed Linux, macOS, and Windows on commit ${batch.landingSha.slice(0, 8)}`,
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

  for (const task of repo.tasks.filter((t) => t.stage !== "landed").slice(0, 2)) {
    const st = formatTaskStage(task.stage);
    items.push({
      id: `task-${task.taskId}`,
      dotCls: task.stage === "evicted" || task.stage === "rejected" ? "err" : task.stage === "admitted" ? "ok" : "warn",
      badge: st.label,
      badgeCls: st.cls,
      title: task.title,
      subtitle: task.summary || st.explanation,
      time: formatShortTime(task.createdAt),
      sortTs: task.createdAt || "",
      tab: "tasks",
    });
  }

  return items
    .sort((a, b) => b.sortTs.localeCompare(a.sortTs))
    .slice(0, 5);
}
