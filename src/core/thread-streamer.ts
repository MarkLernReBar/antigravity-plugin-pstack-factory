import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { LiveThreadEvent, LiveThreadSnapshot, ThreadRole } from "./types.js";

interface RawTranscriptLine {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  content?: string;
  thinking?: string;
  exit_code?: number;
  tool_calls?: Array<{
    name?: string;
    args?: Record<string, unknown>;
  }>;
}

interface IndexedTranscript {
  conversationId: string;
  logPath: string;
  mtimeMs: number;
  size: number;
  headNorm: string;
  tailNorm: string;
  repoHints: string[];
  parentRecipientIds: string[];
  taskMatches: Array<{ taskId: string; workspaceHint: string | null; verdictSeat: "reviewer1" | "reviewer2" | null }>;
  snapshot: Omit<LiveThreadSnapshot, "role" | "taskId">;
}

function normalizePathText(raw: string): string {
  return raw.replace(/\\\\+/g, "/").replace(/\\/g, "/");
}

const HEAD_BYTES = 8 * 1024;
const TAIL_BYTES = 56 * 1024;
const MAX_CANDIDATE_DIRS = 140;
const DIR_SCAN_THROTTLE_MS = 3500;
const ACTIVE_WINDOW_MS = 95_000;
const INDEX_WINDOW_MS = 72 * 60 * 60 * 1000;

function readSlice(filePath: string, offset: number, length: number): string {
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(length);
    const bytesRead = readSync(fd, buf, 0, length, offset);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function unquoteArg(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed.trim();
    } catch {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function cleanPlainProse(raw: string, maxLen = 165): string {
  const cleaned = raw
    .replace(/\[([^\]]+)\]\((?:file|conversation|https?):\/\/[^)]+\)/g, "$1")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\b([0-9a-f]{40})\b/gi, (_, sha) => String(sha).slice(0, 8))
    .replace(/^#+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;
  const cut = cleaned.slice(0, maxLen - 1);
  const sp = cut.lastIndexOf(" ");
  const safe = sp > maxLen * 0.55 ? cut.slice(0, sp) : cut;
  return `${safe.replace(/[,:;.\-–—(\s]+$/, "")}…`;
}

function firstSentence(raw: string, maxLen = 140): string {
  const plain = cleanPlainProse(raw, maxLen * 2);
  if (!plain) return "";
  const m = plain.match(/^(.{18,}?[.!?])(?:\s|$)/);
  const picked = m ? m[1]! : plain;
  return cleanPlainProse(picked, maxLen);
}

export function formatRuntimeModel(raw: string | null | undefined): string {
  const s = (raw ?? "").trim();
  if (!s) return "";
  if (/^gemini-4-neon/i.test(s)) {
    const tier = s.match(/-(xhigh|high|medium|low)$/i)?.[1];
    return tier ? `Gemini 4 Neon (${tier.toUpperCase()})` : "Gemini 4 Neon";
  }
  if (/^gemini-4-hydrogen/i.test(s)) return "Gemini 4 Hydrogen";
  if (/^gemini-4-carbon/i.test(s)) return "Gemini 4 Carbon";
  if (/^gemini-(?:4-)?helium/i.test(s)) return "Gemini Helium";
  if (/^gemini-3\.5-flash-lite/i.test(s)) return "Gemini Flash Lite";
  if (/^gemini-3\.5-flash/i.test(s)) return "Gemini Flash";
  if (/^gemini-3-pro/i.test(s)) return "Gemini 3 Pro";
  return s;
}

function shortFileLabel(rawPath: string): string {
  const cleaned = unquoteArg(rawPath).replace(/^file:\/\//, "");
  if (!cleaned) return "";
  const parts = cleaned.split(/[/\\]+/).filter(Boolean);
  if (parts.length <= 2) return parts.join("/");
  return parts.slice(-2).join("/");
}

function parseJsonlChunk(chunk: string, isTailSlice: boolean): RawTranscriptLine[] {
  const rawLines = chunk.split(/\r?\n/);
  const lines = isTailSlice && rawLines.length > 1 ? rawLines.slice(1) : rawLines;
  const out: RawTranscriptLine[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    try {
      out.push(JSON.parse(trimmed) as RawTranscriptLine);
    } catch {
      // Ignore partial trailing line mid-write.
    }
  }
  return out;
}

function extractTaskMatches(
  text: string,
): Array<{ taskId: string; workspaceHint: string | null; verdictSeat: "reviewer1" | "reviewer2" | null }> {
  const byTask = new Map<
    string,
    { taskId: string; workspaceHint: string | null; verdictSeat: "reviewer1" | "reviewer2" | null }
  >();

  const rx = /\.pstack-factory\/(?:private\/)?tasks\/([a-zA-Z0-9._-]+)(?:\/([^\s"'`\\,;)}\]]+))?/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(text)) !== null) {
    const taskId = m[1]!;
    const sub = m[2] ?? "";
    const existing = byTask.get(taskId) ?? {
      taskId,
      workspaceHint: null,
      verdictSeat: null,
    };
    const wsMatch = sub.match(/^builders\/(ws-[a-f0-9]+)/i);
    if (wsMatch) existing.workspaceHint = wsMatch[1]!;
    if (sub.includes("verdict-reviewer-1.json")) existing.verdictSeat = "reviewer1";
    else if (sub.includes("verdict-reviewer-2.json")) existing.verdictSeat = "reviewer2";
    else if (sub.startsWith("review/")) {
      if (!existing.workspaceHint) existing.workspaceHint = "review";
    }
    byTask.set(taskId, existing);
  }

  // Fallback seat detection from reviewer prompt text when verdict path wasn't in head/tail slice
  for (const entry of byTask.values()) {
    if (entry.workspaceHint === "review" && !entry.verdictSeat) {
      if (/\bReviewer\s*1\b|"reviewerSeat"\s*:\s*"reviewer1"/i.test(text)) {
        entry.verdictSeat = "reviewer1";
      } else if (/\bReviewer\s*2\b|"reviewerSeat"\s*:\s*"reviewer2"/i.test(text)) {
        entry.verdictSeat = "reviewer2";
      }
    }
  }

  return Array.from(byTask.values());
}

function buildThreadSnapshot(
  conversationId: string,
  mtimeMs: number,
  headLines: RawTranscriptLine[],
  tailLines: RawTranscriptLine[],
): Omit<LiveThreadSnapshot, "role" | "taskId"> {
  const all = tailLines.length > 0 ? tailLines : headLines;
  const startedAt =
    headLines.find((l) => l.created_at)?.created_at ??
    all.find((l) => l.created_at)?.created_at ??
    new Date(mtimeMs).toISOString();
  const lastLine = all[all.length - 1];
  const lastActivityAt = lastLine?.created_at ?? new Date(mtimeMs).toISOString();

  let model = "";
  let stepCount = 0;
  let currentFocus = "";
  let lastMeaningfulAction = "";
  let sentCompletion = false;
  const filesTouched = new Set<string>();
  const events: LiveThreadEvent[] = [];

  for (const row of all) {
    if (typeof row.step_index === "number" && row.step_index > stepCount) {
      stepCount = row.step_index;
    }
    if (row.model) model = row.model;
    const ts = row.created_at ?? lastActivityAt;

    if (row.type === "PLANNER_RESPONSE") {
      const tcs = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      const readFiles: string[] = [];
      let hadExplicitToolEvent = false;

      for (const tc of tcs) {
        const name = tc.name ?? "";
        const args = tc.args ?? {};
        if (name === "update_focus") {
          const focus = cleanPlainProse(unquoteArg(args.focus), 120);
          if (focus) {
            currentFocus = focus;
            lastMeaningfulAction = focus;
            hadExplicitToolEvent = true;
            events.push({ ts, kind: "focus", text: focus });
          }
        } else if (name === "run_command") {
          const summary = cleanPlainProse(unquoteArg(args.toolSummary), 110);
          const cmdRaw = unquoteArg(args.CommandLine);
          const label = summary || cleanPlainProse(cmdRaw.split("\n")[0] ?? "Ran command", 90);
          if (label) {
            lastMeaningfulAction = label;
            hadExplicitToolEvent = true;
            events.push({ ts, kind: "command", text: label });
          }
        } else if (name === "edit_file" || name === "write_file") {
          const f = shortFileLabel(String(args.Path ?? ""));
          if (f) {
            filesTouched.add(f);
            const verb = name === "write_file" ? "Wrote" : "Edited";
            const txt = `${verb} ${f}`;
            lastMeaningfulAction = txt;
            hadExplicitToolEvent = true;
            events.push({ ts, kind: "edit", text: txt });
          }
        } else if (name === "read_file") {
          const f = shortFileLabel(String(args.Path ?? ""));
          if (f && !f.endsWith("SKILL.md")) readFiles.push(f);
        } else if (name === "invoke_subagent") {
          const role = cleanPlainProse(unquoteArg(args.Role), 70);
          const txt = role ? `Launched ${role}` : "Launched subagent";
          lastMeaningfulAction = txt;
          hadExplicitToolEvent = true;
          events.push({ ts, kind: "agent", text: txt });
        } else if (name === "send_message") {
          sentCompletion = true;
          hadExplicitToolEvent = true;
          events.push({ ts, kind: "message", text: "Reported results back to Coordinator" });
        } else if (name === "call_mcp_tool") {
          const tn = unquoteArg(args.ToolName);
          if (tn) {
            const txt = `Used tool ${tn}`;
            lastMeaningfulAction = txt;
            hadExplicitToolEvent = true;
            events.push({ ts, kind: "command", text: txt });
          }
        }
      }

      if (readFiles.length > 0) {
        const uniq = Array.from(new Set(readFiles));
        const shown = uniq.slice(0, 2).join(", ");
        const extra = uniq.length > 2 ? ` (+${uniq.length - 2} more)` : "";
        const txt = `Read ${shown}${extra}`;
        if (!hadExplicitToolEvent) lastMeaningfulAction = txt;
        events.push({ ts, kind: "read", text: txt });
      }

      if (row.content) {
        const plain = cleanPlainProse(row.content, 170);
        if (plain) {
          lastMeaningfulAction = plain;
          events.push({ ts, kind: "update", text: plain });
        }
      } else if (row.thinking && !hadExplicitToolEvent) {
        const thought = firstSentence(row.thinking, 135);
        if (thought) {
          lastMeaningfulAction = thought;
          events.push({ ts, kind: "thought", text: thought });
        }
      }
    } else if (row.type === "GENERIC" && row.status === "RUNNING") {
      const descMatch = String(row.content ?? "").match(/Task Description:\s*(.+)/);
      const runningLabel = descMatch
        ? cleanPlainProse(descMatch[1]!, 100)
        : "Running background check…";
      lastMeaningfulAction = runningLabel;
      events.push({ ts, kind: "running", text: runningLabel });
    } else if (row.type === "GENERIC" && typeof row.exit_code === "number" && row.exit_code !== 0) {
      events.push({
        ts,
        kind: "error",
        text: `Command exited with code ${row.exit_code}`,
      });
    }
  }

  const ageMs = Math.max(0, Date.now() - mtimeMs);
  const lastStatusRunning = lastLine?.status === "RUNNING";
  const isRunning =
    lastStatusRunning || (ageMs < ACTIVE_WINDOW_MS && !(sentCompletion && lastLine?.status === "DONE"));

  const status: LiveThreadSnapshot["status"] = isRunning
    ? "running"
    : sentCompletion || ageMs >= ACTIVE_WINDOW_MS
      ? "completed"
      : "idle";

  const currentAction =
    (isRunning && currentFocus) ||
    lastMeaningfulAction ||
    currentFocus ||
    (status === "completed" ? "Finished work" : "Waiting for next step");

  // Keep newest 14 distinct-adjacent events
  const deduped: LiveThreadEvent[] = [];
  for (const ev of events) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.kind === ev.kind && prev.text === ev.text) continue;
    deduped.push(ev);
  }

  return {
    conversationId,
    shortId: conversationId.slice(0, 8),
    model: formatRuntimeModel(model),
    status,
    currentAction,
    stepCount,
    startedAt,
    lastActivityAt,
    filesTouched: Array.from(filesTouched).slice(-8),
    events: deduped.slice(-14).reverse(),
  };
}

export class AntigravityThreadStreamer {
  readonly brainDir: string;
  private readonly cache = new Map<string, IndexedTranscript>();
  private lastDirScanMs = 0;

  constructor(brainDir?: string) {
    this.brainDir =
      brainDir ??
      process.env.PSTACK_FACTORY_BRAIN_DIR ??
      join(homedir(), ".gemini", "antigravity", "brain");
  }

  private refreshIndex(): void {
    if (!existsSync(this.brainDir)) return;
    const now = Date.now();

    // Always re-stat already-cached recent entries on every poll for instant live streaming
    for (const [cid, entry] of this.cache.entries()) {
      try {
        const st = statSync(entry.logPath);
        if (st.mtimeMs !== entry.mtimeMs || st.size !== entry.size) {
          this.indexTranscript(cid, entry.logPath, st.mtimeMs, st.size);
        }
      } catch {
        this.cache.delete(cid);
      }
    }

    // Throttle full directory enumeration across brain/*
    if (now - this.lastDirScanMs < DIR_SCAN_THROTTLE_MS && this.cache.size > 0) {
      return;
    }
    this.lastDirScanMs = now;

    const candidates: Array<{ cid: string; logPath: string; mtimeMs: number; size: number }> = [];
    let entries: string[] = [];
    try {
      entries = readdirSync(this.brainDir);
    } catch {
      return;
    }

    for (const cid of entries) {
      const logPath = join(this.brainDir, cid, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = statSync(logPath);
        if (now - st.mtimeMs > INDEX_WINDOW_MS) continue;
        candidates.push({ cid, logPath, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // No transcript.jsonl in this brain folder.
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const cand of candidates.slice(0, MAX_CANDIDATE_DIRS)) {
      const cached = this.cache.get(cand.cid);
      if (cached && cached.mtimeMs === cand.mtimeMs && cached.size === cand.size) continue;
      this.indexTranscript(cand.cid, cand.logPath, cand.mtimeMs, cand.size);
    }
  }

  private indexTranscript(cid: string, logPath: string, mtimeMs: number, size: number): void {
    try {
      const headLen = Math.min(size, HEAD_BYTES);
      const headText = headLen > 0 ? readSlice(logPath, 0, headLen) : "";
      const tailOffset = Math.max(0, size - TAIL_BYTES);
      const tailText =
        tailOffset === 0 ? headText : readSlice(logPath, tailOffset, Math.min(size, TAIL_BYTES));
      const combined = tailOffset === 0 ? headText : `${headText}\n${tailText}`;

      const headLines = parseJsonlChunk(headText, false);
      const tailLines = parseJsonlChunk(tailText, tailOffset > 0);
      const snapshot = buildThreadSnapshot(cid, mtimeMs, headLines, tailLines);
      const headNorm = normalizePathText(headText);
      const tailNorm = normalizePathText(tailText);
      const combinedNorm = tailOffset === 0 ? headNorm : `${headNorm}\n${tailNorm}`;
      const taskMatches = extractTaskMatches(combinedNorm);

      const repoHints: string[] = [];
      const repoRx = /(?:[A-Za-z]:)?\/[^\s"'`\\,;)}\]]+\/\.pstack-factory/g;
      let rm: RegExpExecArray | null;
      while ((rm = repoRx.exec(combinedNorm)) !== null) {
        const repoPath = rm[0].slice(0, -"/".length - ".pstack-factory".length);
        if (!repoHints.includes(repoPath)) repoHints.push(repoPath);
      }

      const parentRecipientIds: string[] = [];
      const msgRx = /Message sent to\s+\\?"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\?"/gi;
      let pm: RegExpExecArray | null;
      while ((pm = msgRx.exec(combined)) !== null) {
        if (!parentRecipientIds.includes(pm[1]!)) parentRecipientIds.push(pm[1]!);
      }

      this.cache.set(cid, {
        conversationId: cid,
        logPath,
        mtimeMs,
        size,
        headNorm,
        tailNorm,
        repoHints,
        parentRecipientIds,
        taskMatches,
        snapshot,
      });
    } catch {
      // Ignore unreadable transient transcript file.
    }
  }

  getThreadsForRepo(
    repoPath: string,
    tasks: Array<{
      taskId: string;
      alphaWorktreeName: string | null;
      betaWorktreeName: string | null;
    }>,
  ): {
    coordinator: LiveThreadSnapshot | null;
    byTask: Record<string, Partial<Record<Exclude<ThreadRole, "coordinator">, LiveThreadSnapshot>>>;
    activeThreads: LiveThreadSnapshot[];
  } {
    this.refreshIndex();

    const taskLookup = new Map(tasks.map((t) => [t.taskId, t]));
    const byTask: Record<string, Partial<Record<Exclude<ThreadRole, "coordinator">, LiveThreadSnapshot>>> =
      {};
    let coordinator: LiveThreadSnapshot | null = null;
    let coordinatorMtime = -1;
    const parentVotes = new Map<string, { count: number; latestMs: number }>();

    const repoNorm = normalizePathText(repoPath).replace(/\/+$/, "");
    const repoName = basename(repoPath);

    for (const entry of this.cache.values()) {
      const mentionsRepo =
        entry.headNorm.includes(repoNorm) ||
        entry.tailNorm.includes(repoNorm) ||
        entry.repoHints.includes(repoNorm);

      let matchedSubagent = false;

      for (const tm of entry.taskMatches) {
        const meta = taskLookup.get(tm.taskId);
        if (!meta) continue;

        let seat: Exclude<ThreadRole, "coordinator"> | null = null;
        if (tm.workspaceHint && tm.workspaceHint === meta.alphaWorktreeName) {
          seat = "builderA";
        } else if (tm.workspaceHint && tm.workspaceHint === meta.betaWorktreeName) {
          seat = "builderB";
        } else if (tm.verdictSeat) {
          seat = tm.verdictSeat;
        }

        if (seat) {
          matchedSubagent = true;
          const bucket = byTask[tm.taskId] ?? {};
          const prev = bucket[seat];
          if (!prev || entry.snapshot.lastActivityAt > prev.lastActivityAt) {
            bucket[seat] = { ...entry.snapshot, role: seat, taskId: tm.taskId };
          }
          byTask[tm.taskId] = bucket;

          for (const pid of entry.parentRecipientIds) {
            const cur = parentVotes.get(pid) ?? { count: 0, latestMs: 0 };
            cur.count += 1;
            if (entry.mtimeMs > cur.latestMs) cur.latestMs = entry.mtimeMs;
            parentVotes.set(pid, cur);
          }
        }
      }

      // Fallback Coordinator match if no explicit subagent parent votes exist
      if (!matchedSubagent && (mentionsRepo || entry.tailNorm.includes(repoName))) {
        const isFactoryCoordinator =
          entry.tailNorm.includes(`${repoNorm}/.pstack-factory`) ||
          entry.headNorm.includes(`${repoNorm}/.pstack-factory`) ||
          entry.repoHints.includes(repoNorm);
        if (isFactoryCoordinator && entry.mtimeMs > coordinatorMtime) {
          const looksLikePluginDev =
            entry.headNorm.includes("antigravity-plugin-pstack-factory") ||
            entry.tailNorm.includes("antigravity-plugin-pstack-factory") ||
            entry.tailNorm.includes("plugins/pstack-factory/src/");
          if (!looksLikePluginDev) {
            coordinatorMtime = entry.mtimeMs;
            coordinator = { ...entry.snapshot, role: "coordinator", taskId: null };
          }
        }
      }
    }

    // Prefer exact parent Coordinator proven by matched subagent send_message recipients
    if (parentVotes.size > 0) {
      const sortedParents = Array.from(parentVotes.entries()).sort((a, b) => {
        if (b[1].count !== a[1].count) return b[1].count - a[1].count;
        return b[1].latestMs - a[1].latestMs;
      });
      const topParentId = sortedParents[0]![0];
      let parentEntry = this.cache.get(topParentId);
      if (!parentEntry) {
        const parentLog = join(this.brainDir, topParentId, ".system_generated", "logs", "transcript.jsonl");
        if (existsSync(parentLog)) {
          try {
            const st = statSync(parentLog);
            this.indexTranscript(topParentId, parentLog, st.mtimeMs, st.size);
            parentEntry = this.cache.get(topParentId);
          } catch {
            // Ignore unreadable parent transcript.
          }
        }
      }
      if (parentEntry) {
        coordinator = { ...parentEntry.snapshot, role: "coordinator", taskId: null };
      }
    }

    const activeThreads: LiveThreadSnapshot[] = [];
    if (coordinator) activeThreads.push(coordinator);
    for (const bucket of Object.values(byTask)) {
      for (const t of Object.values(bucket)) {
        if (t && t.status === "running") activeThreads.push(t);
      }
    }
    activeThreads.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));

    return { coordinator, byTask, activeThreads };
  }
}
