import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendDecisionRow,
  assertWithinDir,
  detectDefaultBranch,
  ensureFactoryDir,
  expandTilde,
  runGit,
  validateSlug,
  writeJsonAtomic,
} from "../../scripts/common.mjs";
import {
  adjudicateTask,
  buildReviewPacket,
  initTask,
  validateSeatAssignment,
} from "../../scripts/task-pipeline.mjs";
import { enqueueCommit, initQueue, processNextBatch } from "../../scripts/merge-queue.mjs";
import { adjudicateAb, collectJudgeOutputs, prepareAbSuite } from "../../scripts/skill-ab.mjs";
import { runFactorySelfCheck } from "../../scripts/factory-check.mjs";
import type {
  ActiveRepoSnapshot,
  DecisionRow,
  EngineKind,
  GoalRow,
  LandedBatch,
  PendingQueueItem,
  PrincipleCard,
  PstackHealth,
  QueueSnapshot,
  RejectedQueueItem,
  RepoEntry,
  ReviewerSummary,
  ReviewerVerdictDetail,
  SkillAbSnapshot,
  SkillAbTaskResult,
  TaskDetailPayload,
  TaskSnapshot,
  TaskSubmissionDetail,
} from "./types.js";

interface RegistryFile {
  version: 1;
  activeRepo: string | null;
  repos: RepoEntry[];
}

function resolveUserPath(inputPath: string): string {
  return resolve(expandTilde(inputPath));
}

function safeReadJson<T>(filePath: string): T | null {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function resolvePluginRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, ".."),
    resolve(here, "..", ".."),
    join(homedir(), ".gemini", "config", "plugins", "pstack-factory"),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "plugin.json"))) return dir;
  }
  return join(homedir(), ".gemini", "config", "plugins", "pstack-factory");
}

function parseDesignPrinciples(markdown: string): {
  cards: PrincipleCard[];
  referenceCaseCount: number;
} {
  const cards: PrincipleCard[] = [];
  const sections = markdown.split(/^##\s+/m).slice(1);
  for (const sec of sections) {
    const firstLine = sec.split(/\r?\n/)[0]?.trim() ?? "";
    const match = firstLine.match(
      /^(?:\*\*|__)?(DP-\d+)(?:\*\*|__)?\s*(?::|—|–|-)\s*(?:\*\*|__)?(.+?)(?:\*\*|__)?$/,
    );
    if (!match) continue;
    const field = (label: string) => {
      const rx = new RegExp(`^\\s*[-*]\\s*\\*\\*${label}:?\\*\\*:?\\s*(.+)$`, "mi");
      return sec.match(rx)?.[1]?.trim() ?? "";
    };
    cards.push({
      id: match[1]!,
      title: match[2]!.trim(),
      status: field("Status") || "draft",
      scope: field("Scope") || "repository",
      rule: field("Rule"),
      reject: field("Reject"),
      enforcement: field("Enforcement") || "manual review",
    });
  }
  const rcMatches = markdown.match(/^\|\s*RC-\d+\s*\|/gm);
  return { cards, referenceCaseCount: rcMatches ? rcMatches.length : 0 };
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i += 1;
    } else if (trimmed[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += trimmed[i]!;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseProjectGoals(markdown: string): GoalRow[] {
  const rows: GoalRow[] = [];
  let currentSubsystem = "Overall";
  let colMap: Record<string, number> | null = null;

  for (const line of markdown.split(/\r?\n/)) {
    const heading = line.match(/^##\s+(.+)$/);
    if (heading) {
      const name = heading[1]!.trim();
      colMap = null;
      if (/measurement conditions|latest measurements/i.test(name)) {
        currentSubsystem = "__SKIP__";
      } else {
        currentSubsystem = name;
      }
      continue;
    }
    if (currentSubsystem === "__SKIP__") continue;
    if (!line.trim().startsWith("|")) {
      colMap = null;
      continue;
    }

    const cols = splitMarkdownTableRow(line);
    if (cols.length < 4) continue;
    const first = cols[0] ?? "";
    if (!first || /^[-:]+$/.test(first)) continue;

    if (/^id$/i.test(first)) {
      const nextMap: Record<string, number> = { id: 0 };
      cols.forEach((col, idx) => {
        const lower = col.toLowerCase();
        if (lower === "id") nextMap.id = idx;
        else if (lower.includes("type")) nextMap.type = idx;
        else if (lower === "goal" || lower.includes("objective")) nextMap.goal = idx;
        else if (lower.includes("metric")) nextMap.metric = idx;
        else if (lower.includes("baseline")) nextMap.baseline = idx;
        else if (lower.includes("target")) nextMap.target = idx;
        else if (lower.includes("status")) nextMap.status = idx;
      });
      colMap = nextMap;
      continue;
    }

    const idx = (key: string, fallback: number) =>
      colMap && colMap[key] !== undefined ? colMap[key]! : fallback;

    const statusIdx = colMap?.status !== undefined ? colMap.status : cols.length - 1;
    rows.push({
      id: cols[idx("id", 0)] ?? "",
      subsystem: currentSubsystem,
      type: cols[idx("type", 1)] ?? "",
      goal: cols[idx("goal", 2)] ?? "",
      metric: cols[idx("metric", 3)] ?? "",
      baseline: cols[idx("baseline", 4)] ?? "",
      target: cols[idx("target", 5)] ?? "",
      status: cols[statusIdx] ?? "",
    });
  }
  return rows;
}

function unescapeTsvDisplayCell(raw: string): string {
  return raw.replace(/^'(?=[=+\-@"])/, "");
}

function humanizeTaskSlug(slug: string): string {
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

function extractBriefSummary(taskDir: string): string {
  for (const cand of [
    join(taskDir, "brief.md"),
    join(taskDir, "review", "brief.md"),
    join(taskDir, "prompt-alpha.md"),
  ]) {
    if (!existsSync(cand)) continue;
    const raw = readFileSync(cand, "utf8");
    const specIdx = raw.search(/^##\s+Specification\b/mi);
    const body = specIdx >= 0 ? raw.slice(specIdx).replace(/^##\s+Specification\b.*$/mi, "") : raw;
    for (const line of body.split(/\r?\n/)) {
      const trimmed = line.trim().replace(/^[-*]\s+/, "").replace(/^#+\s+/, "");
      if (!trimmed) continue;
      if (/^Work strictly inside your assigned/i.test(trimmed)) continue;
      if (/^Follow docs\/design-principles\.md/i.test(trimmed)) continue;
      return trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed;
    }
  }
  return "";
}

function parseDecisionsTsv(filePath: string): DecisionRow[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length <= 1) return [];
  const rows: DecisionRow[] = [];
  for (const line of lines.slice(1)) {
    const [ts = "", phase = "", decision = "", why = "", evidence = "", result = ""] =
      line.split("\t");
    rows.push({
      ts: unescapeTsvDisplayCell(ts),
      phase: unescapeTsvDisplayCell(phase),
      decision: unescapeTsvDisplayCell(decision),
      why: unescapeTsvDisplayCell(why),
      evidence: unescapeTsvDisplayCell(evidence),
      result: unescapeTsvDisplayCell(result),
    });
  }
  return rows.sort((a, b) => b.ts.localeCompare(a.ts));
}

export class FactoryStore {
  readonly dataDir: string;
  readonly pluginRoot: string;
  readonly pstackDir: string;
  private readonly registryPath: string;

  constructor(opts: { dataDir: string; pluginRoot?: string; pstackDir?: string }) {
    this.dataDir = resolveUserPath(opts.dataDir);
    this.pluginRoot = opts.pluginRoot ? resolveUserPath(opts.pluginRoot) : resolvePluginRoot();
    this.pstackDir =
      opts.pstackDir ??
      process.env.PSTACK_PLUGIN_DIR ??
      join(homedir(), ".gemini", "config", "plugins", "pstack");
    this.registryPath = join(this.dataDir, "registry.json");
    mkdirSync(this.dataDir, { recursive: true });
  }

  hasExistingDemoSandbox(): boolean {
    return existsSync(join(this.dataDir, "demo-sandbox", ".git"));
  }

  getPstackHealth(): PstackHealth {
    const check = runFactorySelfCheck({
      factoryPluginDir: this.pluginRoot,
      pstackPluginDir: this.pstackDir,
    });
    const skillExists = (name: string) =>
      existsSync(join(this.pstackDir, "skills", name, "SKILL.md"));
    return {
      ok: check.ok,
      checkedFactorySkills: check.checkedFactorySkills,
      checkedPstackSkills: check.checkedPstackSkills,
      threeNewSkillsPresent: {
        designPrinciples: skillExists("design-principles"),
        projectGoals: skillExists("project-goals"),
        empiricalResearch: skillExists("empirical-research"),
      },
      errors: check.errors,
    };
  }

  private loadRegistry(): RegistryFile {
    const existing = safeReadJson<RegistryFile>(this.registryPath);
    if (existing && Array.isArray(existing.repos)) {
      const validRepos = existing.repos.filter(
        (r) => existsSync(r.path) && existsSync(join(r.path, ".git")),
      );
      return {
        version: 1,
        activeRepo:
          existing.activeRepo &&
          existsSync(existing.activeRepo) &&
          existsSync(join(existing.activeRepo, ".git"))
            ? existing.activeRepo
            : (validRepos[0]?.path ?? null),
        repos: validRepos,
      };
    }
    return { version: 1, activeRepo: null, repos: [] };
  }

  private saveRegistry(reg: RegistryFile): void {
    writeJsonAtomic(this.registryPath, reg);
  }

  listRepos(): RepoEntry[] {
    return this.loadRegistry().repos;
  }

  getActiveRepoPath(): string | null {
    return this.loadRegistry().activeRepo;
  }

  addRepo(repoPath: string, isDemo = false): RepoEntry {
    const absPath = resolveUserPath(repoPath);
    if (!existsSync(absPath) || !statSync(absPath).isDirectory()) {
      throw new Error(`Directory does not exist: ${absPath}`);
    }
    if (!existsSync(join(absPath, ".git"))) {
      throw new Error(`Not a git repository: ${absPath}. Initialize git first (git init).`);
    }
    const reg = this.loadRegistry();
    const existing = reg.repos.find((r) => r.path === absPath);
    if (existing) {
      reg.activeRepo = absPath;
      this.saveRegistry(reg);
      return existing;
    }
    const entry: RepoEntry = {
      path: absPath,
      name: basename(absPath),
      isDemo,
      addedAt: new Date().toISOString(),
    };
    reg.repos.unshift(entry);
    reg.activeRepo = absPath;
    this.saveRegistry(reg);
    return entry;
  }

  removeRepo(repoPath: string): void {
    const absPath = resolveUserPath(repoPath);
    const reg = this.loadRegistry();
    reg.repos = reg.repos.filter((r) => r.path !== absPath);
    if (reg.activeRepo === absPath) {
      reg.activeRepo = reg.repos[0]?.path ?? null;
    }
    this.saveRegistry(reg);
  }

  setActiveRepo(repoPath: string): void {
    const absPath = resolveUserPath(repoPath);
    const reg = this.loadRegistry();
    if (!reg.repos.some((r) => r.path === absPath)) {
      this.addRepo(absPath);
      return;
    }
    reg.activeRepo = absPath;
    this.saveRegistry(reg);
  }

  installTemplates(
    repoPath: string,
    opts: { prePushHook?: boolean; matrixWorkflow?: boolean; force?: boolean },
  ): { installed: string[] } {
    const absPath = resolveUserPath(repoPath);
    if (!existsSync(join(absPath, ".git"))) {
      throw new Error(`Not a git repository: ${absPath}`);
    }
    const installed: string[] = [];
    if (opts.prePushHook) {
      const hookDir = join(absPath, ".git", "hooks");
      mkdirSync(hookDir, { recursive: true });
      const dest = join(hookDir, "pre-push");
      if (existsSync(dest) && !opts.force) {
        const existingContent = readFileSync(dest, "utf8");
        if (!existingContent.includes("PSTACK_FACTORY_QUEUE_TICKET")) {
          throw new Error(
            `CUSTOM_HOOK_EXISTS: Existing custom .git/hooks/pre-push detected at ${dest}. Confirm overwrite to replace it.`,
          );
        }
      }
      copyFileSync(join(this.pluginRoot, "templates", "pre-push-no-direct-main.sh"), dest);
      chmodSync(dest, 0o755);
      installed.push(dest);
    }
    if (opts.matrixWorkflow) {
      const wfDir = join(absPath, ".github", "workflows");
      mkdirSync(wfDir, { recursive: true });
      const dest = join(wfDir, "merge-queue-matrix.yml");
      copyFileSync(join(this.pluginRoot, "templates", "merge-queue-matrix.yml"), dest);
      installed.push(dest);
    }
    return { installed };
  }

  bootstrapJudgmentDocs(
    repoPath: string,
    opts: { principles?: boolean; goals?: boolean },
  ): { created: string[] } {
    const absPath = resolveUserPath(repoPath);
    if (!existsSync(join(absPath, ".git"))) {
      throw new Error(`Not a git repository: ${absPath}`);
    }
    ensureFactoryDir(absPath);
    const docsDir = join(absPath, "docs");
    mkdirSync(docsDir, { recursive: true });
    const created: string[] = [];

    const principlesPath = join(docsDir, "design-principles.md");
    if (opts.principles && !existsSync(principlesPath)) {
      writeFileSync(
        principlesPath,
        [
          "# Design principles",
          "",
          "Priority when principles conflict: DP-1 overrides later principles until updated.",
          "",
          "## DP-1: Encode recurring mechanical rules in code and tests",
          "- **Status:** draft",
          "- **Scope:** whole repository",
          "- **Rule:** Move repeated mechanical mistakes into types, lints, hooks, or tests instead of prompt prose.",
          "- **Reject:** Appending procedural checklists to skill files.",
          "- **Enforcement:** automated test suite + pre-push hook",
          "",
          "## Reference cases",
          "",
          "| ID | Task | Expected decision | Evidence |",
          "| --- | --- | --- | --- |",
          "| RC-1 | Fix recurring schema bug | Add runtime validation + regression test (DP-1) | pending |",
          "",
        ].join("\n"),
        "utf8",
      );
      created.push(principlesPath);
    }

    const goalsPath = join(docsDir, "project-goals.md");
    if (opts.goals && !existsSync(goalsPath)) {
      writeFileSync(
        goalsPath,
        [
          "# Project goals",
          "",
          "Priority: G-1 first.",
          "",
          "## Overall project",
          "",
          "| ID | Type | Goal | Metric and unit | Baseline | Target and deadline | Measurement | Kill criteria | Status |",
          "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
          "| G-1 | guardrail | Keep main green across Linux, macOS, and Windows | broken main builds (count) | 0 | 0 always | 3-OS merge queue matrix | halt queue on red main | met |",
          "",
        ].join("\n"),
        "utf8",
      );
      created.push(goalsPath);
    }

    if (created.length > 0) {
      appendDecisionRow(join(absPath, ".pstack-factory", "decisions.tsv"), {
        phase: "docs-bootstrap",
        decision: `Bootstrapped ${created.map((p) => basename(p)).join(", ")}`,
        why: "Seed judgment documents before autonomous work",
        evidence: created.map((p) => basename(p)).join(","),
        result: "ready",
      });
    }

    return { created };
  }

  getTaskDetail(repoPath: string, taskId: string): TaskDetailPayload {
    const absPath = resolveUserPath(repoPath);
    const safeId = validateSlug(taskId, "task-id");
    const tasksRoot = join(absPath, ".pstack-factory", "tasks");
    const taskDir = assertWithinDir(tasksRoot, join(tasksRoot, safeId), "taskDir");

    const briefCandidates = [
      join(taskDir, "brief.md"),
      join(taskDir, "review", "brief.md"),
      join(taskDir, "prompt-alpha.md"),
    ];
    let brief = "";
    for (const cand of briefCandidates) {
      if (existsSync(cand)) {
        brief = readFileSync(cand, "utf8");
        break;
      }
    }

    const packetCandidates = [
      join(taskDir, "review", "review-packet.json"),
      join(taskDir, "review-packet.json"),
    ];
    let packet: {
      submissions?: Array<{
        label: string;
        commitSha: string;
        commitCount?: number;
        diffStat?: string;
        diffFile?: string;
      }>;
    } | null = null;
    for (const cand of packetCandidates) {
      if (existsSync(cand)) {
        packet = safeReadJson(cand);
        break;
      }
    }

    const MAX_PREVIEW_CHARS = 12000;
    const submissions: TaskSubmissionDetail[] = (packet?.submissions ?? []).map((sub) => {
      let diffPreview = "";
      let diffTruncated = false;
      if (sub.diffFile && existsSync(sub.diffFile)) {
        const full = readFileSync(sub.diffFile, "utf8");
        if (full.length > MAX_PREVIEW_CHARS) {
          diffPreview = `${full.slice(0, MAX_PREVIEW_CHARS)}\n... [truncated]`;
          diffTruncated = true;
        } else {
          diffPreview = full;
        }
      }
      return {
        label: sub.label,
        commitSha: sub.commitSha,
        commitCount: sub.commitCount ?? 1,
        diffStat: sub.diffStat ?? "",
        diffPreview,
        diffTruncated,
      };
    });

    const loadVerdict = (
      seat: "reviewer1" | "reviewer2",
      fileName: string,
    ): ReviewerVerdictDetail | null => {
      const raw = safeReadJson<{
        model?: string;
        preferred?: string;
        submissions?: Record<
          string,
          {
            status?: string;
            score?: number;
            commandsRun?: string[];
            blockingFindings?: string[];
            notes?: string;
          }
        >;
      }>(join(taskDir, fileName));
      if (!raw || !raw.submissions) return null;
      const mapped: ReviewerVerdictDetail["submissions"] = {};
      for (const [label, v] of Object.entries(raw.submissions)) {
        mapped[label] = {
          status: v.status ?? "UNKNOWN",
          score: Number(v.score) || 0,
          commandsRun: Array.isArray(v.commandsRun) ? v.commandsRun.map(String) : [],
          blockingFindings: Array.isArray(v.blockingFindings)
            ? v.blockingFindings.map(String)
            : [],
          notes: typeof v.notes === "string" ? v.notes : "",
        };
      }
      return {
        seat,
        model: raw.model ?? "unknown",
        preferred: raw.preferred ?? null,
        submissions: mapped,
      };
    };

    return {
      taskId: safeId,
      brief,
      submissions,
      verdicts: {
        reviewer1: loadVerdict("reviewer1", "verdict-reviewer-1.json"),
        reviewer2: loadVerdict("reviewer2", "verdict-reviewer-2.json"),
      },
    };
  }

  inspectRepo(repoPath: string): ActiveRepoSnapshot {
    const absPath = resolveUserPath(repoPath);
    const reg = this.loadRegistry();
    const regEntry = reg.repos.find((r) => r.path === absPath);
    const isGitRepo = existsSync(join(absPath, ".git"));

    const queueStatePath = join(absPath, ".pstack-factory", "queue", "state.json");
    const rawQueue = safeReadJson<{
      mainBranch?: string;
      maxBatchSize?: number;
      batchesRun?: number;
      pending?: PendingQueueItem[];
      landed?: LandedBatch[];
      rejected?: RejectedQueueItem[];
    }>(queueStatePath);

    const detectedBranch = isGitRepo ? detectDefaultBranch(absPath) : "main";
    const targetMainBranch = rawQueue?.mainBranch ?? detectedBranch;

    let branch = "n/a";
    let mainSha = "";
    if (isGitRepo) {
      try {
        branch = runGit(absPath, ["symbolic-ref", "--short", "HEAD"]);
      } catch {
        branch = "detached";
      }
      try {
        mainSha = runGit(absPath, ["rev-parse", "--short=10", targetMainBranch]);
      } catch {
        try {
          mainSha = runGit(absPath, ["rev-parse", "--short=10", "HEAD"]);
        } catch {
          mainSha = "unborn";
        }
      }
    }

    const principlesPath = join(absPath, "docs", "design-principles.md");
    const goalsPath = join(absPath, "docs", "project-goals.md");
    const hasPrinciples = existsSync(principlesPath);
    const hasGoals = existsSync(goalsPath);

    const parsedPrinciples = hasPrinciples
      ? parseDesignPrinciples(readFileSync(principlesPath, "utf8"))
      : { cards: [], referenceCaseCount: 0 };
    const goals = hasGoals ? parseProjectGoals(readFileSync(goalsPath, "utf8")) : [];

    // Merge any standalone landed receipts in .pstack-factory/queue/receipts/*.json
    const landedByKey = new Map<string, LandedBatch>();
    for (const batch of rawQueue?.landed ?? []) {
      landedByKey.set(`${batch.batchId}:${batch.landingSha}`, batch);
    }
    const receiptsDir = join(absPath, ".pstack-factory", "queue", "receipts");
    if (existsSync(receiptsDir)) {
      for (const file of readdirSync(receiptsDir)) {
        if (!file.endsWith(".json")) continue;
        const rec = safeReadJson<LandedBatch & { status?: string }>(join(receiptsDir, file));
        if (!rec || rec.status !== "LANDED" || !rec.batchId || !rec.landingSha) continue;
        const key = `${rec.batchId}:${rec.landingSha}`;
        if (!landedByKey.has(key)) {
          landedByKey.set(key, {
            batchId: rec.batchId,
            landingSha: rec.landingSha,
            baseMainSha: rec.baseMainSha ?? "",
            commits: Array.isArray(rec.commits) ? rec.commits : [],
            osResults: rec.osResults,
            landedAt: rec.landedAt ?? "",
          });
        }
      }
    }
    const mergedLanded = Array.from(landedByKey.values()).sort((a, b) =>
      (b.landedAt ?? "").localeCompare(a.landedAt ?? ""),
    );

    const queue: QueueSnapshot = rawQueue
      ? {
          initialized: true,
          mainBranch: targetMainBranch,
          maxBatchSize: rawQueue.maxBatchSize ?? 3,
          batchesRun: rawQueue.batchesRun ?? 0,
          pending: rawQueue.pending ?? [],
          landed: mergedLanded,
          rejected: (rawQueue.rejected ?? []).slice().reverse(),
        }
      : {
          initialized: false,
          mainBranch: targetMainBranch,
          maxBatchSize: 3,
          batchesRun: 0,
          pending: [],
          landed: mergedLanded,
          rejected: [],
        };

    const mainVerifiedByReceipt = Boolean(
      mainSha &&
        mainSha !== "unborn" &&
        queue.landed.some(
          (b) =>
            b.landingSha.startsWith(mainSha) &&
            b.osResults?.linux?.status === "PASS" &&
            b.osResults?.macos?.status === "PASS" &&
            b.osResults?.windows?.status === "PASS",
        ),
    );

    const pendingTaskIds = new Set(queue.pending.map((i) => i.taskId));
    const landedTaskIds = new Set(queue.landed.flatMap((b) => b.commits.map((c) => c.taskId)));
    const evictedTaskIds = new Set(queue.rejected.map((r) => r.taskId));

    // Tasks (union of private/tasks and tasks directories)
    const tasksDir = join(absPath, ".pstack-factory", "tasks");
    const privateTasksDir = join(absPath, ".pstack-factory", "private", "tasks");
    const taskNames = new Set<string>();
    if (existsSync(privateTasksDir)) {
      for (const name of readdirSync(privateTasksDir)) taskNames.add(name);
    }
    if (existsSync(tasksDir)) {
      for (const name of readdirSync(tasksDir)) taskNames.add(name);
    }

    const tasks: TaskSnapshot[] = [];
    for (const name of taskNames) {
      const dir = join(tasksDir, name);
      const privDir = join(privateTasksDir, name);
      const manifest =
        safeReadJson<{
          taskId: string;
          engine: EngineKind;
          baseSha: string;
          seats: { builderA: string; builderB: string; reviewer1: string; reviewer2: string };
          createdAt: string;
        }>(join(privDir, "manifest.json")) ??
        safeReadJson<{
          taskId: string;
          engine: EngineKind;
          baseSha: string;
          seats: { builderA: string; builderB: string; reviewer1: string; reviewer2: string };
          createdAt: string;
        }>(join(dir, "manifest.json"));
      if (!manifest) continue;

      let seatsValid = false;
      try {
        validateSeatAssignment(manifest.seats);
        seatsValid = true;
      } catch {
        seatsValid = false;
      }

      const hasPacket =
        existsSync(join(dir, "review", "review-packet.json")) ||
        existsSync(join(dir, "review-packet.json"));
      const hasBothVerdicts =
        existsSync(join(dir, "verdict-reviewer-1.json")) &&
        existsSync(join(dir, "verdict-reviewer-2.json"));
      const admissionPath = join(dir, "admission.json");
      const admission = safeReadJson<{
        winnerSeat?: string;
        winningSubmission?: string;
        commitSha?: string;
        combinedScore?: number;
        verdicts?: {
          reviewer1?: {
            model: string;
            status: string;
            score: number;
            commandsRun?: string[];
            blockingFindings?: string[];
          };
          reviewer2?: {
            model: string;
            status: string;
            score: number;
            commandsRun?: string[];
            blockingFindings?: string[];
          };
        };
      }>(admissionPath);

      const toRev = (
        v?: {
          model: string;
          status: string;
          score: number;
          commandsRun?: string[];
          blockingFindings?: string[];
        } | null,
      ): ReviewerSummary | null =>
        v
          ? {
              model: v.model,
              status: v.status,
              score: v.score,
              commandsCount: v.commandsRun?.length ?? 0,
              blockingCount: v.blockingFindings?.length ?? 0,
            }
          : null;

      let stage: TaskSnapshot["stage"] = "building";
      if (landedTaskIds.has(manifest.taskId)) stage = "landed";
      else if (pendingTaskIds.has(manifest.taskId)) stage = "queued";
      else if (evictedTaskIds.has(manifest.taskId)) stage = "evicted";
      else if (admission) stage = "admitted";
      else if (hasBothVerdicts) stage = "rejected";
      else if (hasPacket) stage = "reviewing";

      tasks.push({
        taskId: manifest.taskId,
        title: humanizeTaskSlug(manifest.taskId),
        summary: extractBriefSummary(dir),
        engine: manifest.engine,
        baseSha: manifest.baseSha.slice(0, 10),
        seats: manifest.seats,
        seatsValid,
        createdAt: manifest.createdAt,
        stage,
        hasPacket,
        hasAdmission: Boolean(admission),
        winnerSeat: admission?.winnerSeat ?? null,
        winningSubmission: admission?.winningSubmission ?? null,
        commitSha: admission?.commitSha ? admission.commitSha.slice(0, 10) : null,
        combinedScore: admission?.combinedScore ?? null,
        reviewers: {
          reviewer1: toRev(admission?.verdicts?.reviewer1),
          reviewer2: toRev(admission?.verdicts?.reviewer2),
        },
        admissionPath: admission ? admissionPath : null,
      });
    }
    tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    // Skill A/B runs
    const abDir = join(absPath, ".pstack-factory", "skill-ab");
    const skillAbRuns: SkillAbSnapshot[] = [];
    if (existsSync(abDir)) {
      for (const runId of readdirSync(abDir)) {
        const dir = join(abDir, runId);
        const report = safeReadJson<{
          skillName: string;
          judgeModel: string;
          decision: "SHIP" | "DROP";
          reason: string;
          tally: SkillAbSnapshot["tally"];
          breakdown?: SkillAbTaskResult[];
          decidedAt: string;
        }>(join(dir, "ab-report.json"));
        if (report) {
          skillAbRuns.push({
            runId,
            skillName: report.skillName,
            judgeModel: report.judgeModel,
            decision: report.decision,
            reason: report.reason,
            tally: report.tally,
            breakdown: Array.isArray(report.breakdown) ? report.breakdown : [],
            decidedAt: report.decidedAt,
          });
          continue;
        }
        const plan = safeReadJson<{ skillName: string; tasks: unknown[] }>(
          join(dir, "execution-plan.json"),
        );
        if (plan) {
          skillAbRuns.push({
            runId,
            skillName: plan.skillName,
            judgeModel: "pending",
            decision: "PENDING",
            reason: "Awaiting blinded judge verdicts.",
            tally: {
              totalTasks: plan.tasks.length,
              candidateWins: 0,
              baselineWins: 0,
              ties: 0,
              candidateGuardrailRegressions: 0,
            },
            breakdown: [],
            decidedAt: null,
          });
        }
      }
      skillAbRuns.sort((a, b) => (b.decidedAt ?? "").localeCompare(a.decidedAt ?? ""));
    }

    const decisions = parseDecisionsTsv(join(absPath, ".pstack-factory", "decisions.tsv"));

    const prePushPath = join(absPath, ".git", "hooks", "pre-push");
    const prePushExists = existsSync(prePushPath);
    const hasPrePushHook =
      prePushExists &&
      readFileSync(prePushPath, "utf8").includes("PSTACK_FACTORY_QUEUE_TICKET");
    const hasCustomPrePushHook = prePushExists && !hasPrePushHook;
    const hasMatrixWorkflow = existsSync(
      join(absPath, ".github", "workflows", "merge-queue-matrix.yml"),
    );

    return {
      path: absPath,
      name: basename(absPath),
      isGitRepo,
      isDemo: Boolean(regEntry?.isDemo),
      branch,
      mainSha,
      mainVerifiedByReceipt,
      hasPrePushHook,
      hasCustomPrePushHook,
      hasMatrixWorkflow,
      principlesFile: hasPrinciples ? principlesPath : null,
      goalsFile: hasGoals ? goalsPath : null,
      principles: parsedPrinciples.cards,
      referenceCaseCount: parsedPrinciples.referenceCaseCount,
      goals,
      tasks,
      queue,
      skillAbRuns,
      decisions,
      counts: {
        coordinatorTasks: tasks.filter((t) => t.engine === "coordinator").length,
        featureTasks: tasks.filter((t) => t.engine === "feature").length,
        performanceTasks: tasks.filter((t) => t.engine === "performance").length,
        pendingQueue: queue.pending.length,
        landedCommits: queue.landed.reduce((acc, b) => acc + b.commits.length, 0),
        evictedCommits: queue.rejected.length,
        shippedSkills: skillAbRuns.filter((r) => r.decision === "SHIP").length,
        droppedSkills: skillAbRuns.filter((r) => r.decision === "DROP").length,
      },
    };
  }

  async createDemoSandbox(): Promise<ActiveRepoSnapshot> {
    const demoDir = join(this.dataDir, "demo-sandbox");
    rmSync(demoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    mkdirSync(demoDir, { recursive: true });

    runGit(demoDir, ["init", "-b", "main"]);
    runGit(demoDir, ["config", "user.email", "factory-demo@local"]);
    runGit(demoDir, ["config", "user.name", "pstack Factory Demo"]);
    runGit(demoDir, ["config", "core.autocrlf", "false"]);

    mkdirSync(join(demoDir, "docs"), { recursive: true });
    writeFileSync(
      join(demoDir, "docs", "design-principles.md"),
      [
        "# Design principles",
        "",
        "Priority when principles conflict: DP-1 overrides DP-3.",
        "",
        "## DP-1: Enforce invariants in code and tests before adding prompt rules",
        "- **Status:** confirmed",
        "- **Scope:** whole repository",
        "- **Rule:** When an agent repeats a mechanical error twice, encode a type, lint, hook, or test check.",
        "- **Reject:** Appending longer prose instructions to a skill file.",
        "- **Why:** Code checks fail deterministically while prose drifts.",
        "- **Evidence:** `scripts/task-pipeline.mjs` and `scripts/merge-queue.mjs`",
        "- **Enforcement:** automated test suite + pre-push hook",
        "- **Exceptions:** none",
        "",
        "## DP-2: Isolate concurrent builders behind a wall before review",
        "- **Status:** confirmed",
        "- **Scope:** `.pstack-factory/tasks/`",
        "- **Rule:** Assign Builder A and Builder B isolated clones and blind prompts.",
        "- **Reject:** Sharing a branch or letting one builder inspect another builder's diff.",
        "- **Why:** Independent solutions surface design blind spots.",
        "- **Evidence:** `scripts/task-pipeline.mjs`",
        "- **Enforcement:** isolated clones + blinded review packet generator",
        "- **Exceptions:** none",
        "",
        "## DP-3: Land to main only through cross-OS verified queue batches",
        "- **Status:** confirmed",
        "- **Scope:** `refs/heads/main`",
        "- **Rule:** Test batches of 3 or fewer on Linux, macOS, and Windows at the exact integration SHA.",
        "- **Reject:** Direct pushes to main or unqueued PR merges.",
        "- **Why:** Bisection evicts broken commits without halting healthy throughput.",
        "- **Evidence:** `scripts/merge-queue.mjs`",
        "- **Enforcement:** `pre-push-no-direct-main.sh` + signed 3-OS receipts",
        "- **Exceptions:** none",
        "",
        "## Reference cases",
        "",
        "| ID | Task | Expected decision | Evidence |",
        "| --- | --- | --- | --- |",
        "| RC-1 | Add retry backoff config | Use typed bounds + test (DP-1) | commit demo-1 |",
        "| RC-2 | Fix race in cache writer | Run 2 blind builders + 2 reviewers (DP-2) | commit demo-2 |",
        "| RC-3 | Ship urgent hotfix | Queue through 3-OS merge queue (DP-3) | commit demo-3 |",
        "",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      join(demoDir, "docs", "project-goals.md"),
      [
        "# Project goals",
        "",
        "Priority: G-1, then G-2, then PERF-1.",
        "Agreement: confirmed by operator on 2026-12-30",
        "",
        "## Overall project",
        "",
        "| ID | Type | Goal | Metric and unit | Baseline | Target and deadline | Measurement | Kill criteria | Status |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        "| G-1 | guardrail | Zero broken commits on main across OSes | failed main builds (count) | 0 | 0 always | 3-OS merge queue matrix | any red main commit halts queue | met |",
        "| G-2 | improve | Ship verified tasks with high throughput | landed verified commits/week | 42 | >= 120 by 2027-01-31 | `.pstack-factory/queue/state.json` | < 60 after 2 weeks -> audit queue latency | not met |",
        "",
        "## Performance Engine",
        "",
        "| ID | Type | Goal | Metric and unit | Baseline | Target and deadline | Measurement | Kill criteria | Status |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        "| PERF-1 | improve | Cut API p95 serialization latency | median p95 latency (ms) | 41 ms | <= 25 ms by 2027-01-15 | `npm run bench:orders` | < 10% gain after 5 attempts -> stop | not met |",
        "",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(join(demoDir, "README.md"), "# pstack Factory Demo Sandbox\n", "utf8");
    this.installTemplates(demoDir, { prePushHook: true, matrixWorkflow: true });
    runGit(demoDir, ["add", "."]);
    runGit(demoDir, ["commit", "-m", "Bootstrap principles, goals, and 3-OS merge queue matrix"]);

    initQueue({ repoDir: demoDir });

    const seats = {
      builderA: "gemini-3-pro",
      builderB: "claude-sonnet-4.6",
      reviewer1: "gpt-5.4",
      reviewer2: "deepseek-v4.1-flash",
    };

    const runAdmitted = (
      taskId: string,
      engine: EngineKind,
      fileName: string,
      content: string,
      scoreA: number,
    ) => {
      const m = initTask({
        repoDir: demoDir,
        taskId,
        engine,
        baseRef: "main",
        seats,
        briefText: `Deliver ${taskId} in ${fileName} per docs/design-principles.md and docs/project-goals.md.`,
      });
      writeFileSync(join(m.wall.alphaWorktree, fileName), content, "utf8");
      runGit(m.wall.alphaWorktree, ["add", fileName]);
      runGit(m.wall.alphaWorktree, ["commit", "-m", `${taskId}: builder A`]);

      writeFileSync(join(m.wall.betaWorktree, fileName), `${content}\n// alternate\n`, "utf8");
      runGit(m.wall.betaWorktree, ["add", fileName]);
      runGit(m.wall.betaWorktree, ["commit", "-m", `${taskId}: builder B`]);

      buildReviewPacket({ repoDir: demoDir, taskId, deterministicOrder: false });
      const taskDir = join(demoDir, ".pstack-factory", "tasks", taskId);
      writeJsonAtomic(join(taskDir, "verdict-reviewer-1.json"), {
        reviewerSeat: "reviewer1",
        model: seats.reviewer1,
        submissions: {
          "submission-1": {
            status: "PASS",
            score: scoreA,
            commandsRun: ["npm test"],
            blockingFindings: [],
            notes: "Clean implementation aligned with DP-1 and DP-2.",
          },
          "submission-2": {
            status: "PASS",
            score: scoreA - 2,
            commandsRun: ["npm test"],
            blockingFindings: [],
            notes: "Valid alternative with extra comment noise.",
          },
        },
        preferred: "submission-1",
      });
      writeJsonAtomic(join(taskDir, "verdict-reviewer-2.json"), {
        reviewerSeat: "reviewer2",
        model: seats.reviewer2,
        submissions: {
          "submission-1": {
            status: "PASS",
            score: scoreA,
            commandsRun: ["npm test"],
            blockingFindings: [],
            notes: "Zero blocking findings; deterministic output verified.",
          },
          "submission-2": {
            status: "PASS",
            score: scoreA - 1,
            commandsRun: ["npm test"],
            blockingFindings: [],
            notes: "Acceptable fallback.",
          },
        },
        preferred: "submission-1",
      });
      const res = adjudicateTask({ repoDir: demoDir, taskId });
      return res.admissionPath!;
    };

    const adm1 = runAdmitted("feat-cursor-paging", "feature", "paging.mjs", "export const page = 1;\n", 9);
    const adm2 = runAdmitted(
      "perf-posix-cache",
      "performance",
      "cache.mjs",
      "export const path = '/tmp/WIN_FAIL';\n",
      8,
    );
    const adm3 = runAdmitted("coord-audit-schema", "coordinator", "schema.mjs", "export const v = 2;\n", 9);

    enqueueCommit({ repoDir: demoDir, admissionPath: adm1 });
    enqueueCommit({ repoDir: demoDir, admissionPath: adm2 });
    enqueueCommit({ repoDir: demoDir, admissionPath: adm3 });

    await processNextBatch({
      repoDir: demoDir,
      maxBatch: 3,
      runner: async ({ sha, worktree }) => {
        const cacheFile = join(worktree, "cache.mjs");
        const winBroken =
          existsSync(cacheFile) && readFileSync(cacheFile, "utf8").includes("WIN_FAIL");
        return {
          linux: { status: "PASS", sha, exitCode: 0, log: "linux tests passed" },
          macos: { status: "PASS", sha, exitCode: 0, log: "macos tests passed" },
          windows: {
            status: winBroken ? "FAIL" : "PASS",
            sha,
            exitCode: winBroken ? 1 : 0,
            log: winBroken
              ? "AssertionError: hardcoded POSIX /tmp path failed on Windows runner"
              : "windows tests passed",
          },
        };
      },
    });

    const adm4 = runAdmitted("feat-retry-jitter", "feature", "retry.mjs", "export const jitter = 0.2;\n", 9);
    enqueueCommit({ repoDir: demoDir, admissionPath: adm4 });

    const tmpSkills = join(demoDir, ".pstack-factory", "tmp-skills");
    mkdirSync(tmpSkills, { recursive: true });
    const dpBase = join(tmpSkills, "dp-base.md");
    const dpCand = join(tmpSkills, "dp-cand.md");
    writeFileSync(
      dpBase,
      "---\nname: design-principles\ndescription: Principles baseline.\n---\n# Principles\nCheck DP cards.\n",
      "utf8",
    );
    writeFileSync(
      dpCand,
      "---\nname: design-principles\ndescription: Principles with conflict priority.\n---\n# Principles\nCheck DP cards and explicit priority table.\n",
      "utf8",
    );

    const tasks3 = [
      { id: "orders-boundary", prompt: "Refactor order refund writes to call the orders service." },
      { id: "webhook-idempotency", prompt: "Prevent duplicate webhook invoice processing on retry." },
      { id: "config-loader", prompt: "Validate required environment flags during startup." },
    ];

    const run1Dir = join(demoDir, ".pstack-factory", "skill-ab", "ab-dp-priority");
    prepareAbSuite({
      workDir: run1Dir,
      skillName: "design-principles",
      baselinePath: dpBase,
      candidatePath: dpCand,
      tasks: tasks3,
      deterministicFlip: () => true,
    });
    collectJudgeOutputs({ workDir: run1Dir });
    adjudicateAb({
      workDir: run1Dir,
      decisionLogPath: join(demoDir, ".pstack-factory", "decisions.tsv"),
      verdicts: {
        judgeModel: "gpt-5.4",
        verdicts: [
          {
            taskId: "orders-boundary",
            winner: "X",
            guardrails: { X: "PASS", Y: "PASS" },
            rationale: "Resolved DP-1 vs DP-3 conflict cleanly.",
          },
          {
            taskId: "webhook-idempotency",
            winner: "X",
            guardrails: { X: "PASS", Y: "PASS" },
            rationale: "Kept idempotency invariant without extra layer.",
          },
          {
            taskId: "config-loader",
            winner: "X",
            guardrails: { X: "PASS", Y: "PASS" },
            rationale: "Failed fast at system boundary.",
          },
        ],
      },
    });

    const run2Dir = join(demoDir, ".pstack-factory", "skill-ab", "ab-research-strict");
    prepareAbSuite({
      workDir: run2Dir,
      skillName: "empirical-research",
      baselinePath: dpBase,
      candidatePath: dpCand,
      tasks: tasks3,
      deterministicFlip: () => true,
    });
    collectJudgeOutputs({ workDir: run2Dir });
    adjudicateAb({
      workDir: run2Dir,
      decisionLogPath: join(demoDir, ".pstack-factory", "decisions.tsv"),
      verdicts: {
        judgeModel: "claude-opus-4.6",
        verdicts: [
          {
            taskId: "orders-boundary",
            winner: "Y",
            guardrails: { X: "PASS", Y: "PASS" },
            rationale: "Baseline brief stayed shorter and sharper.",
          },
          {
            taskId: "webhook-idempotency",
            winner: "X",
            guardrails: { X: "REGRESSED", Y: "PASS" },
            rationale: "Candidate skipped baseline measurement.",
          },
          {
            taskId: "config-loader",
            winner: "Y",
            guardrails: { X: "PASS", Y: "PASS" },
            rationale: "Baseline checked tier-1 source directly.",
          },
        ],
      },
    });

    this.addRepo(demoDir, true);
    return this.inspectRepo(demoDir);
  }
}
