import { useState } from "react";
import type { ActiveRepoSnapshot, FactoryTab, PstackHealth } from "../core/types.js";

type NodeFocus =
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
}

export function PipelineDiagram({ repo, pstackHealth, onSelectTab }: PipelineDiagramProps) {
  const [focus, setFocus] = useState<NodeFocus>("merge-queue");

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
  const dpCount = repo?.principles.length ?? 0;
  const goalCount = repo?.goals.length ?? 0;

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
    return { text: "IDLE", cls: "", fill: "var(--fg-faint)" };
  };

  const linuxS = osState("linux");
  const macosS = osState("macos");
  const winS = osState("windows");

  const nodeInteractive = (node: NodeFocus, targetTab: FactoryTab, label: string) => ({
    className: "pf-node",
    role: "button" as const,
    tabIndex: 0,
    "aria-label": label,
    onMouseEnter: () => setFocus(node),
    onFocus: () => setFocus(node),
    onClick: () => onSelectTab(targetTab),
    onKeyDown: (e: React.KeyboardEvent<SVGGElement>) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onSelectTab(targetTab);
      }
    },
  });

  const inspectorCopy: Record<NodeFocus, { title: string; detail: string; tab: FactoryTab; cta: string }> = {
    engines: {
      title: "Parallel Workstreams",
      detail: `Coordinator (${coordCount}), Feature (${featCount}), and Performance (${perfCount}) feed one queue.`,
      tab: "tasks",
      cta: "Inspect Tasks",
    },
    "task-gate": {
      title: "Blind 2x2 Gate",
      detail: "Builder A and Builder B work behind a wall. Reviewer 1 and Reviewer 2 score both across 4 models.",
      tab: "tasks",
      cta: "Open 2x2 Gate",
    },
    "merge-queue": {
      title: "Merge Queue (No PRs)",
      detail: `Only way into ${mainBranch}. Batches of 3 or fewer (${pendingCount}/3 pending, ${evictedCount} evicted, ${landedCount} landed).`,
      tab: "queue",
      cta: "Open Queue",
    },
    "cross-os": {
      title: "Cross-OS Matrix & Bisection",
      detail: `Same SHA verified on Linux (${linuxS.text}), macOS (${macosS.text}), and Windows (${winS.text}). Failures split in half.`,
      tab: "queue",
      cta: "View OS Receipts",
    },
    main: {
      title: `Protected ${mainBranch} (${mainSha})`,
      detail: repo?.hasPrePushHook
        ? `Direct pushes to ${mainBranch} blocked by signed pre-push hook; fast-forward requires a verified 3-OS receipt.`
        : "Install the pre-push hook in Merge Queue to enforce receipt-only landings.",
      tab: "queue",
      cta: "Check Guardrails",
    },
    "skills-ab": {
      title: "Judgment in Skills · Mechanics in Code",
      detail: `${dpCount} DP cards, ${goalCount} goals, ${pstackHealth.checkedPstackSkills} pstack skills verified. A/B verdicts: ${shippedSkills} shipped, ${droppedSkills} dropped.`,
      tab: "skills",
      cta: "Open Skills & A/B",
    },
  };

  const activeInfo = inspectorCopy[focus];
  const wireStroke = (active: boolean) => (active ? "var(--fg)" : "var(--line-strong)");
  const wireWidth = (active: boolean) => (active ? 1.8 : 1.3);

  return (
    <div className="pf-stage">
      <div className="pf-stage-bar">
        <span className="pf-mono" style={{ letterSpacing: "0.02em" }}>
          SCHEMATIC · TOPOLOGY
        </span>
        <span className="pf-mono">
          {repo ? `${repo.name} · ${repo.branch}@${mainSha}` : "BLUEPRINT · NO REPO"}
        </span>
      </div>

      {/* Wide viewport: crisp horizontal Swiss drafting-table SVG */}
      <div className="pf-stage-canvas pf-schematic-wide">
        <svg
          className="pf-diagram-svg"
          viewBox="0 0 1060 532"
          role="img"
          aria-label="pstack Factory schematic"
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

          {/* Group label: 01 Parallel Projects */}
          <text x="26" y="28" fontSize="10.5" fontFamily="var(--font-mono)" fill="var(--fg-faint)">
            01 · THREE PARALLEL WORKSTREAMS
          </text>

          {/* Coordinator */}
          <g {...nodeInteractive("engines", "tasks", `Coordinator workstream: ${coordCount} tasks`)}>
            <rect className="pf-node-box" x="26" y="42" width="214" height="46" rx="7" fill="var(--bg-surface)" stroke={focus === "engines" ? "var(--fg)" : "var(--line-strong)"} strokeWidth="1.2" />
            <rect x="26" y="49" width="3" height="32" rx="1.5" fill="var(--ws-coord)" />
            <text x="40" y="61" fontSize="12.5" fontWeight="600" fill="var(--fg)">Coordinator</text>
            <text x="228" y="61" textAnchor="end" fontSize="11" fontFamily="var(--font-mono)" fill="var(--fg-muted)">{coordCount}</text>
            <text x="40" y="77" fontSize="10.5" fill="var(--fg-muted)">strategy, triage, audits</text>
          </g>

          {/* Feature Engine */}
          <g {...nodeInteractive("engines", "tasks", `Feature Engine: ${featCount} tasks`)}>
            <rect className="pf-node-box" x="26" y="98" width="214" height="46" rx="7" fill="var(--bg-surface)" stroke={focus === "engines" ? "var(--fg)" : "var(--line-strong)"} strokeWidth="1.2" />
            <rect x="26" y="105" width="3" height="32" rx="1.5" fill="var(--ws-feature)" />
            <text x="40" y="117" fontSize="12.5" fontWeight="600" fill="var(--fg)">Feature Engine</text>
            <text x="228" y="117" textAnchor="end" fontSize="11" fontFamily="var(--font-mono)" fill="var(--fg-muted)">{featCount}</text>
            <text x="40" y="133" fontSize="10.5" fill="var(--fg-muted)">builds + fixes</text>
          </g>

          {/* Performance Engine */}
          <g {...nodeInteractive("engines", "tasks", `Performance Engine: ${perfCount} tasks`)}>
            <rect className="pf-node-box" x="26" y="154" width="214" height="46" rx="7" fill="var(--bg-surface)" stroke={focus === "engines" ? "var(--fg)" : "var(--line-strong)"} strokeWidth="1.2" />
            <rect x="26" y="161" width="3" height="32" rx="1.5" fill="var(--ws-perf)" />
            <text x="40" y="173" fontSize="12.5" fontWeight="600" fill="var(--fg)">Performance Engine</text>
            <text x="228" y="173" textAnchor="end" fontSize="11" fontFamily="var(--font-mono)" fill="var(--fg-muted)">{perfCount}</text>
            <text x="40" y="189" fontSize="10.5" fill="var(--fg-muted)">makes it fast</text>
          </g>

          {/* Connectors: 3 Engines -> Merge Queue */}
          <path d="M 240 65 C 378 65, 456 126, 534 218" fill="none" stroke={wireStroke(focus === "engines")} strokeWidth={wireWidth(focus === "engines")} markerEnd="url(#pf-head)" />
          <path d="M 240 121 C 374 121, 452 162, 530 226" fill="none" stroke={wireStroke(focus === "engines")} strokeWidth={wireWidth(focus === "engines")} markerEnd="url(#pf-head)" />
          <path d="M 240 177 C 368 177, 448 202, 526 234" fill="none" stroke={wireStroke(focus === "engines")} strokeWidth={wireWidth(focus === "engines")} markerEnd="url(#pf-head)" />

          {/* Group label: 02 Blind 2x2 Task Gate */}
          <text x="26" y="232" fontSize="10.5" fontFamily="var(--font-mono)" fill="var(--fg-faint)">
            02 · EVERY TASK (4 DISTINCT MODELS)
          </text>

          {/* Task node */}
          <g {...nodeInteractive("task-gate", "tasks", "Open Blind 2x2 Task Gate")}>
            <rect className="pf-node-box" x="26" y="276" width="72" height="40" rx="6" fill="var(--bg-subtle)" stroke={focus === "task-gate" ? "var(--fg)" : "var(--line-strong)"} strokeWidth="1.2" />
            <text x="62" y="300" textAnchor="middle" fontSize="12" fontWeight="600" fill="var(--fg)">task</text>
          </g>

          {/* Builder A */}
          <g {...nodeInteractive("task-gate", "tasks", "Builder A isolated clone")}>
            <rect className="pf-node-box" x="138" y="244" width="128" height="38" rx="6" fill="var(--bg-surface)" stroke={focus === "task-gate" ? "var(--fg)" : "var(--line-strong)"} strokeWidth="1.2" />
            <circle cx="152" cy="263" r="3" fill="var(--ws-feature)" />
            <text x="162" y="267" fontSize="12" fontWeight="600" fill="var(--fg)">Builder A</text>
          </g>

          {/* Physical Isolation Wall */}
          <rect x="138" y="290" width="128" height="12" rx="3" fill="url(#pf-wall-hatch)" stroke="var(--line-strong)" strokeWidth="1" />
          <text x="202" y="314" textAnchor="middle" fontSize="9.5" fontFamily="var(--font-mono)" fill="var(--fg-faint)">
            WALL · BLIND ISOLATION
          </text>

          {/* Builder B */}
          <g {...nodeInteractive("task-gate", "tasks", "Builder B isolated clone")}>
            <rect className="pf-node-box" x="138" y="324" width="128" height="38" rx="6" fill="var(--bg-surface)" stroke={focus === "task-gate" ? "var(--fg)" : "var(--line-strong)"} strokeWidth="1.2" />
            <circle cx="152" cy="343" r="3" fill="var(--ws-feature)" />
            <text x="162" y="347" fontSize="12" fontWeight="600" fill="var(--fg)">Builder B</text>
          </g>

          {/* Task -> Builders */}
          <path d="M 98 290 L 134 265" fill="none" stroke={wireStroke(focus === "task-gate")} strokeWidth={wireWidth(focus === "task-gate")} markerEnd="url(#pf-head)" />
          <path d="M 98 302 L 134 341" fill="none" stroke={wireStroke(focus === "task-gate")} strokeWidth={wireWidth(focus === "task-gate")} markerEnd="url(#pf-head)" />

          {/* Reviewer 1 */}
          <g {...nodeInteractive("task-gate", "tasks", "Reviewer 1 independent review")}>
            <rect className="pf-node-box" x="334" y="244" width="132" height="38" rx="6" fill="var(--bg-surface)" stroke={focus === "task-gate" ? "var(--fg)" : "var(--line-strong)"} strokeWidth="1.2" />
            <circle cx="348" cy="263" r="3" fill="var(--ws-perf)" />
            <text x="358" y="267" fontSize="12" fontWeight="600" fill="var(--fg)">Reviewer 1</text>
          </g>

          {/* Reviewer 2 */}
          <g {...nodeInteractive("task-gate", "tasks", "Reviewer 2 independent review")}>
            <rect className="pf-node-box" x="334" y="324" width="132" height="38" rx="6" fill="var(--bg-surface)" stroke={focus === "task-gate" ? "var(--fg)" : "var(--line-strong)"} strokeWidth="1.2" />
            <circle cx="348" cy="343" r="3" fill="var(--ws-perf)" />
            <text x="358" y="347" fontSize="12" fontWeight="600" fill="var(--fg)">Reviewer 2</text>
          </g>

          {/* 2x2 cross-review wires */}
          <line x1="266" y1="261" x2="330" y2="261" stroke={wireStroke(focus === "task-gate")} strokeWidth={wireWidth(focus === "task-gate")} markerEnd="url(#pf-head)" />
          <line x1="266" y1="268" x2="330" y2="338" stroke={wireStroke(focus === "task-gate")} strokeWidth={wireWidth(focus === "task-gate")} markerEnd="url(#pf-head)" />
          <line x1="266" y1="338" x2="330" y2="268" stroke={wireStroke(focus === "task-gate")} strokeWidth={wireWidth(focus === "task-gate")} markerEnd="url(#pf-head)" />
          <line x1="266" y1="345" x2="330" y2="345" stroke={wireStroke(focus === "task-gate")} strokeWidth={wireWidth(focus === "task-gate")} markerEnd="url(#pf-head)" />

          <text x="400" y="380" textAnchor="middle" fontSize="10" fontFamily="var(--font-mono)" fill="var(--fg-muted)">
            nobody reviews their own work
          </text>

          {/* Reviewers -> Merge Queue */}
          <path d="M 466 263 C 496 263, 502 268, 522 274" fill="none" stroke={wireStroke(focus === "task-gate" || focus === "merge-queue")} strokeWidth={wireWidth(focus === "merge-queue")} markerEnd="url(#pf-head)" />
          <path d="M 466 343 C 496 343, 502 316, 522 306" fill="none" stroke={wireStroke(focus === "task-gate" || focus === "merge-queue")} strokeWidth={wireWidth(focus === "merge-queue")} markerEnd="url(#pf-head)" />

          {/* Merge Queue */}
          <g {...nodeInteractive("merge-queue", "queue", `Merge Queue: ${pendingCount} queued, ${evictedCount} evicted`)}>
            <rect className="pf-node-box" x="526" y="220" width="164" height="114" rx="9" fill="var(--bg-surface)" stroke={focus === "merge-queue" ? "var(--fg)" : "var(--line-strong)"} strokeWidth="1.5" />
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
              <rect className="pf-node-box" x="746" y={os.y} width="148" height="40" rx="6" fill="var(--bg-surface)" stroke={focus === "cross-os" ? "var(--fg)" : "var(--line-strong)"} strokeWidth="1.2" />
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
          <path d="M 690 266 C 716 258, 722 228, 742 224" fill="none" stroke={wireStroke(focus === "cross-os")} strokeWidth={wireWidth(focus === "cross-os")} markerEnd="url(#pf-head)" />
          <path d="M 690 278 L 742 278" fill="none" stroke={wireStroke(focus === "cross-os")} strokeWidth={wireWidth(focus === "cross-os")} markerEnd="url(#pf-head)" />
          <path d="M 690 290 C 716 298, 722 328, 742 332" fill="none" stroke={wireStroke(focus === "cross-os")} strokeWidth={wireWidth(focus === "cross-os")} markerEnd="url(#pf-head)" />

          {/* Bisect feedback arc */}
          <path
            className="pf-flow-dash"
            d="M 818 202 C 778 140, 662 142, 616 216"
            fill="none"
            stroke="var(--sig-err)"
            strokeWidth="1.5"
            strokeDasharray="5 4"
            markerEnd="url(#pf-head-err)"
          />
          <text x="744" y="108" textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--sig-err)">
            fails? split batch in half
          </text>
          <text x="744" y="123" textAnchor="middle" fontSize="10.5" fill="var(--fg-muted)">
            kick out bad commit, land the rest
          </text>

          {/* main node */}
          <g {...nodeInteractive("main", "queue", `Protected ${mainBranch} at ${mainSha}`)}>
            <rect className="pf-node-box" x="944" y="254" width="96" height="48" rx="7" fill="var(--bg-surface)" stroke={focus === "main" ? "var(--fg)" : "var(--sig-ok-line)"} strokeWidth="1.5" />
            <text x="992" y="274" textAnchor="middle" fontSize="12.5" fontWeight="600" fill="var(--fg)">{mainBranch}</text>
            <text x="992" y="291" textAnchor="middle" fontSize="10" fontFamily="var(--font-mono)" fill="var(--sig-ok)">
              {mainSha}
            </text>
          </g>

          {/* OS -> main */}
          <path d="M 894 224 C 918 228, 924 262, 940 270" fill="none" stroke={wireStroke(focus === "main")} strokeWidth={wireWidth(focus === "main")} markerEnd="url(#pf-head)" />
          <path d="M 894 278 L 940 278" fill="none" stroke={wireStroke(focus === "main")} strokeWidth={wireWidth(focus === "main")} markerEnd="url(#pf-head)" />
          <path d="M 894 332 C 918 328, 924 294, 940 286" fill="none" stroke={wireStroke(focus === "main")} strokeWidth={wireWidth(focus === "main")} markerEnd="url(#pf-head)" />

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
              stroke={focus === "skills-ab" ? "var(--fg)" : "var(--line-strong)"}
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

      {/* Narrow side-pane viewport (<= 760px): vertical schematic with zero horizontal clipping */}
      <div className="pf-schematic-compact">
        <button className="pf-compact-stage" onClick={() => onSelectTab("tasks")}>
          <div className="pf-row">
            <span className="pf-mono pf-faint">01 · PARALLEL WORKSTREAMS</span>
            <span className="pf-mono pf-muted">{coordCount + featCount + perfCount} tasks</span>
          </div>
          <div className="pf-compact-chips">
            <span className="pf-tag"><span className="pf-dot coord" />Coordinator {coordCount}</span>
            <span className="pf-tag"><span className="pf-dot feature" />Feature {featCount}</span>
            <span className="pf-tag"><span className="pf-dot performance" />Perf {perfCount}</span>
          </div>
        </button>

        <div className="pf-compact-arrow">↓</div>

        <button className="pf-compact-stage" onClick={() => onSelectTab("tasks")}>
          <div className="pf-row">
            <span className="pf-mono pf-faint">02 · BLIND 2x2 GATE (4 MODELS)</span>
            <span className="pf-mono pf-muted">no self-review</span>
          </div>
          <div className="pf-compact-chips">
            <span className="pf-tag"><span className="pf-dot feature" />Builder A</span>
            <span className="pf-mono pf-faint">║ WALL ║</span>
            <span className="pf-tag"><span className="pf-dot feature" />Builder B</span>
            <span className="pf-mono pf-faint">→</span>
            <span className="pf-tag"><span className="pf-dot performance" />Rev 1 &amp; 2</span>
          </div>
        </button>

        <div className="pf-compact-arrow">↓</div>

        <button className="pf-compact-stage" onClick={() => onSelectTab("queue")}>
          <div className="pf-row">
            <span className="pf-mono pf-faint">03 · MERGE QUEUE → {mainBranch}@{mainSha}</span>
            <span className="pf-mono">{pendingCount}/3 · {evictedCount} evicted</span>
          </div>
          <div className="pf-compact-chips">
            <span className={`pf-tag ${linuxS.cls}`}>Linux {linuxS.text}</span>
            <span className={`pf-tag ${macosS.cls}`}>macOS {macosS.text}</span>
            <span className={`pf-tag ${winS.cls}`}>Windows {winS.text}</span>
            <span className="pf-tag ok">{mainBranch} ({landedCount})</span>
          </div>
        </button>

        <div className="pf-compact-arrow">↓</div>

        <button className="pf-compact-stage" onClick={() => onSelectTab("skills")}>
          <div className="pf-row">
            <span className="pf-mono pf-faint">04 · SKILLS = JUDGMENT · CODE = RULES</span>
            <span className="pf-mono pf-muted">{dpCount} DP · {goalCount} goals</span>
          </div>
          <div className="pf-compact-chips">
            <span className="pf-tag">blind A/B</span>
            <span className="pf-tag ok">ship {shippedSkills}</span>
            <span className="pf-tag err">drop {droppedSkills}</span>
          </div>
        </button>
      </div>

      {/* Live Schematic Inspector Footer (wide only) */}
      <div className="pf-stage-inspector pf-schematic-wide">
        <div className="pf-row-left" style={{ gap: 10 }}>
          <span className="pf-mono" style={{ fontWeight: 600, color: "var(--fg)" }}>
            {activeInfo.title}
          </span>
          <span className="pf-muted">{activeInfo.detail}</span>
        </div>
        <button className="pf-btn sm" onClick={() => onSelectTab(activeInfo.tab)}>
          {activeInfo.cta} →
        </button>
      </div>
    </div>
  );
}
