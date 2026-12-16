// Dedicated scrollable BB-style Ticket / Task Detail View for the Center Pane of `/factory` dashboard.
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { cardHolderLabel } from "../engine/delegation.js";
import type { TaskDetail } from "../engine/engine.js";
import type { FactoryEvent } from "../host/types.js";
import type { CardRow, TaskRow } from "../store/store.js";
import {
  createModalFrame,
  PANEL_BG,
  sanitizeInline,
  sanitizeMultiline,
  SELECTED_BG,
} from "./tui-frame.js";
import { parseCardOptions } from "./watch.js";

export interface TicketLinkTarget {
  key: string;
  relation: "parent" | "depends" | "child";
  task: TaskRow | null;
}

export interface TicketViewRenderInput {
  width: number;
  height: number;
  focused: boolean;
  rawTheme: unknown;
  taskKey: string;
  task: TaskRow | null;
  detail: TaskDetail | undefined;
  allTasks: readonly TaskRow[];
  openCards: readonly CardRow[];
  recentEvents: readonly FactoryEvent[];
  tabLabel: string;
  statusBanner: string;
  nowMs: number;
  ticketScroll: number;
  ticketLinkIndex: number;
  scrollToSelectedLink: boolean;
  taskGlyph: (task: TaskRow) => { glyph: string; color: ThemeColor };
  resolveTaskStageLabel: (task: TaskRow) => string;
  formatRelativeTime: (timestampMs: number, nowMs: number) => string;
}

export interface TicketViewRenderResult {
  lines: string[];
  ticketScroll: number;
  ticketLinkIndex: number;
  maxScroll: number;
  pageSize: number;
}

export function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function safeParseEvidence(raw: string | null | undefined): Map<number, string> {
  const out = new Map<number, string>();
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return out;
    for (const item of parsed) {
      if (item && typeof item === "object" && typeof (item as { criterion?: unknown }).criterion === "number") {
        const entry = item as { criterion: number; evidence?: unknown };
        out.set(entry.criterion, typeof entry.evidence === "string" ? entry.evidence : "");
      }
    }
  } catch {
    // Ignore malformed evidence JSON.
  }
  return out;
}

export function collectTicketLinks(
  task: TaskRow,
  detail: TaskDetail | undefined,
  allTasks: readonly TaskRow[],
): TicketLinkTarget[] {
  const links: TicketLinkTarget[] = [];
  const byKey = new Map(allTasks.map((t) => [t.key, t]));
  if (task.parent_key) {
    links.push({ key: task.parent_key, relation: "parent", task: byKey.get(task.parent_key) ?? null });
  }
  for (const depKey of safeParseStringArray(task.depends_on_json)) {
    links.push({ key: depKey, relation: "depends", task: byKey.get(depKey) ?? null });
  }
  const children =
    detail && detail.children.length > 0 ? detail.children : allTasks.filter((t) => t.parent_key === task.key);
  for (const child of children) {
    links.push({ key: child.key, relation: "child", task: child });
  }
  return links;
}

export function renderTicketView(input: TicketViewRenderInput): TicketViewRenderResult {
  const {
    width,
    height,
    focused,
    rawTheme,
    taskKey,
    task,
    detail,
    allTasks,
    openCards,
    recentEvents,
    tabLabel,
    statusBanner,
    nowMs,
    taskGlyph,
    resolveTaskStageLabel,
    formatRelativeTime,
  } = input;

  const frame = createModalFrame(rawTheme, { focused });
  const { theme } = frame;
  const innerWidth = width >= 5 ? width - 4 : Math.max(1, width - 2);

  if (task === null) {
    const emptyLines: string[] = [
      frame.buildTopBorder(width, `← ${sanitizeInline(taskKey)}`),
      frame.buildBoxRow(theme.fg("muted", `Ticket ${sanitizeInline(taskKey)} not found.`), width),
    ];
    while (emptyLines.length < height - 1) emptyLines.push(frame.buildBoxRow("", width));
    emptyLines.push(frame.buildBottomBorder(width));
    return {
      lines: emptyLines.slice(0, height),
      ticketScroll: 0,
      ticketLinkIndex: 0,
      maxScroll: 0,
      pageSize: Math.max(4, height - 4),
    };
  }

  const { glyph, color: glyphColor } = taskGlyph(task);
  const phasePlain =
    task.paused === 1 ? `⏸ ${sanitizeInline(task.phase)} (paused)` : `${glyph} ${sanitizeInline(task.phase)}`;
  const phaseBadge = {
    plain: phasePlain,
    styled:
      task.paused === 1
        ? theme.bold(theme.fg("warning", phasePlain))
        : theme.bold(theme.fg(glyphColor, phasePlain)),
  };

  const lines: string[] = [frame.buildTopBorder(width, `← ${sanitizeInline(task.key)}`, phaseBadge)];

  const bodyRows: { text: string; bg?: typeof PANEL_BG | typeof SELECTED_BG }[] = [];
  const pushWrapped = (
    raw: string,
    indent: string,
    color: ThemeColor,
    options?: { bg?: typeof PANEL_BG | typeof SELECTED_BG; bold?: boolean },
  ) => {
    const wrapWidth = Math.max(8, innerWidth - visibleWidth(indent));
    const wrapped = wrapTextWithAnsi(sanitizeMultiline(raw), wrapWidth);
    for (const wLine of wrapped) {
      const content = `${indent}${wLine}`;
      const styled = options?.bold ? theme.bold(theme.fg(color, content)) : theme.fg(color, content);
      bodyRows.push({ text: styled, ...(options?.bg ? { bg: options.bg } : {}) });
    }
  };

  // 1. Header: key, title, phase/stage/round, pipeline name/id, priority, paused badge, branch
  pushWrapped(`${task.key} — ${task.title}`, "", "text", { bold: true });
  const stageSummary = detail
    ? `Stage ${detail.task.stage_index + 1}/${detail.pipeline.stages.length}: ${sanitizeInline(detail.stage.label)} (round ${detail.task.round})`
    : `Stage: ${sanitizeInline(resolveTaskStageLabel(task))} (round ${task.round})`;
  const pipelineLabel = detail?.pipeline.label?.trim();
  const pipelineId = task.pipeline_id?.trim();
  const pipelineDisplay =
    pipelineLabel && pipelineId && pipelineLabel !== pipelineId
      ? `${sanitizeInline(pipelineLabel)} (${sanitizeInline(pipelineId)})`
      : sanitizeInline(pipelineLabel || pipelineId || "custom");
  pushWrapped(`Status: ${sanitizeInline(task.phase)} · ${stageSummary}`, "", "muted");
  const metaParts = [`Pipeline: ${pipelineDisplay}`, `Priority: ${task.priority}`];
  if (task.paused === 1) metaParts.push("[PAUSED]");
  pushWrapped(metaParts.join(" · "), "", "muted");
  if (task.branch) {
    const branchInfo = task.base_branch
      ? `Branch: ${sanitizeInline(task.branch)} (base: ${sanitizeInline(task.base_branch)})`
      : `Branch: ${sanitizeInline(task.branch)}`;
    pushWrapped(branchInfo, "", "muted");
  }

  // 2. Request & Brief
  if (task.request && task.request.trim().length > 0) {
    bodyRows.push({ text: "" });
    bodyRows.push({ text: theme.bold(theme.fg("accent", "Request")) });
    pushWrapped(task.request, "  ", "text");
  }
  bodyRows.push({ text: "" });
  bodyRows.push({ text: theme.bold(theme.fg("accent", "Brief")) });
  if (task.brief && task.brief.trim().length > 0) {
    pushWrapped(task.brief, "  ", "text");
  } else {
    bodyRows.push({ text: theme.fg("dim", "  (no brief)") });
  }

  // 3. Acceptance Criteria (proofs + evidence submission state; never fabricate criterion pass/fail from unrelated gate runs)
  const proofs = safeParseStringArray(task.proofs_json);
  const evidenceMap = safeParseEvidence(task.evidence_json);
  bodyRows.push({ text: "" });
  bodyRows.push({ text: theme.bold(theme.fg("accent", `Acceptance Criteria (${proofs.length})`)) });
  if (proofs.length === 0) {
    bodyRows.push({ text: theme.fg("dim", "  (none)") });
  } else {
    for (let i = 0; i < proofs.length; i += 1) {
      const num = i + 1;
      const ev = evidenceMap.get(num);
      let statusGlyph = "○";
      let statusColor: ThemeColor = "muted";
      if (task.phase === "done") {
        statusGlyph = "✓";
        statusColor = "success";
      } else if (ev !== undefined) {
        statusGlyph = "●";
        statusColor = "accent";
      }
      const prefix = `  ${num}. ${statusGlyph} `;
      const wrapWidth = Math.max(8, innerWidth - visibleWidth(prefix));
      const wrappedProof = wrapTextWithAnsi(sanitizeMultiline(proofs[i]!), wrapWidth);
      for (let j = 0; j < wrappedProof.length; j += 1) {
        if (j === 0) {
          bodyRows.push({
            text: theme.fg(statusColor, prefix) + theme.fg("text", wrappedProof[j]!),
          });
        } else {
          bodyRows.push({
            text: theme.fg("text", `${" ".repeat(visibleWidth(prefix))}${wrappedProof[j]!}`),
          });
        }
      }
      if (ev !== undefined) {
        const evSummary = ev.trim();
        if (evSummary.length > 0) {
          pushWrapped(`↳ ${evSummary}`, "     ", "muted");
        }
      }
    }
  }

  // 4. Pipeline & Gate Runs
  bodyRows.push({ text: "" });
  bodyRows.push({ text: theme.bold(theme.fg("accent", "Pipeline & Gate Runs")) });
  if (!detail) {
    bodyRows.push({ text: theme.fg("muted", "  Loading task details...") });
  } else {
    const stageSteps = detail.pipeline.stages
      .map((st, idx) => {
        const mark = task.phase === "done" || idx < task.stage_index ? "✓" : idx === task.stage_index ? "●" : "○";
        return `${idx + 1}. ${mark} ${sanitizeInline(st.label)}`;
      })
      .join("  →  ");
    pushWrapped(stageSteps, "  ", "text");
    if (detail.runs.length === 0) {
      bodyRows.push({ text: theme.fg("dim", "  No gate runs yet.") });
    } else {
      for (const run of [...detail.runs].reverse().slice(0, 5)) {
        const runGlyph =
          run.status === "passed" ? "✓" : run.status === "failed" ? "✕" : run.status === "running" ? "◐" : "○";
        const runColor: ThemeColor =
          run.status === "passed"
            ? "success"
            : run.status === "failed"
              ? "error"
              : run.status === "running"
                ? "warning"
                : "muted";
        const sha = run.commit_sha ? run.commit_sha.slice(0, 7) : "?";
        pushWrapped(`${runGlyph} Round ${run.round} · ${run.status} · ${sha}`, "  ", runColor);
        for (const res of run.results) {
          const resGlyph = res.outcome === "pass" ? "✓" : "✕";
          const resColor: ThemeColor = res.outcome === "pass" ? "success" : "error";
          const outSnippet = sanitizeInline(res.output).trim();
          const outPart = outSnippet ? ` — ${outSnippet}` : "";
          pushWrapped(`${resGlyph} [${res.kind}] ${res.item_id} (${res.respondent})${outPart}`, "    ", resColor);
        }
      }
    }
  }

  // 5. Goal & Dependencies (wrapped and selectable/jumpable)
  const links = collectTicketLinks(task, detail, allTasks);
  let nextLinkIndex = input.ticketLinkIndex;
  let selectedLinkRow: number | null = null;
  if (links.length > 0) {
    nextLinkIndex = Math.max(0, Math.min(nextLinkIndex, links.length - 1));
    bodyRows.push({ text: "" });
    bodyRows.push({
      text:
        theme.bold(theme.fg("accent", `Goal & Dependencies (${links.length})`)) +
        ` ${theme.fg("dim", "(Tab: select · Enter: jump)")}`,
    });
    for (let i = 0; i < links.length; i += 1) {
      const link = links[i]!;
      const isSelected = i === nextLinkIndex;
      if (isSelected) selectedLinkRow = bodyRows.length;
      const rowBg = isSelected ? SELECTED_BG : PANEL_BG;
      const pointer = isSelected ? "▸" : " ";
      const relLabel = link.relation === "parent" ? "Parent" : link.relation === "depends" ? "Depends on" : "Child";
      if (link.task) {
        const { glyph: lg, color: lc } = taskGlyph(link.task);
        const prefix = `${pointer} ${relLabel}: ${lg} `;
        const rest = `${sanitizeInline(link.task.key)} [${link.task.phase}] ${sanitizeInline(link.task.title)}`;
        const wrapWidth = Math.max(8, innerWidth - visibleWidth(prefix));
        const wrappedRest = wrapTextWithAnsi(rest, wrapWidth);
        for (let j = 0; j < wrappedRest.length; j += 1) {
          if (j === 0) {
            bodyRows.push({
              text: isSelected
                ? theme.bold(theme.fg("accent", `${prefix}${wrappedRest[j]!}`))
                : theme.fg(lc, prefix) + theme.fg("text", wrappedRest[j]!),
              bg: rowBg,
            });
          } else {
            const cont = `${" ".repeat(visibleWidth(prefix))}${wrappedRest[j]!}`;
            bodyRows.push({
              text: isSelected ? theme.bold(theme.fg("accent", cont)) : theme.fg("text", cont),
              bg: rowBg,
            });
          }
        }
      } else {
        pushWrapped(`${pointer} ${relLabel}: ${sanitizeInline(link.key)}`, "", isSelected ? "accent" : "muted", {
          bg: rowBg,
          bold: isSelected,
        });
      }
    }
  }

  // 6. Open Cards
  const taskOpenCards = (detail?.cards ?? openCards.filter((c) => c.task_key === task.key)).filter(
    (c) => c.status === "open",
  );
  bodyRows.push({ text: "" });
  bodyRows.push({
    text:
      theme.bold(theme.fg(taskOpenCards.length > 0 ? "warning" : "muted", `Open Cards (${taskOpenCards.length})`)) +
      (taskOpenCards.length > 0 ? ` ${theme.fg("dim", "(c: answer)")}` : ""),
  });
  if (taskOpenCards.length === 0) {
    bodyRows.push({ text: theme.fg("dim", "  No open cards.") });
  } else {
    for (const card of taskOpenCards) {
      const holder = cardHolderLabel(card);
      pushWrapped(`! [${holder}] ${card.question}`, "  ", "warning");
      if (card.hand_up_reason) {
        pushWrapped(`Escalation: ${card.hand_up_reason}`, "    ", "muted");
      }
      const opts = parseCardOptions(card.options_json);
      if (opts.length > 0) {
        pushWrapped(opts.map((o) => `[${sanitizeInline(o.label)}]`).join(" "), "    ", "accent");
      }
    }
  }

  // 7. Threads & Recent Events (wrapped so UUID thread IDs never hide status or tokens)
  bodyRows.push({ text: "" });
  bodyRows.push({ text: theme.bold(theme.fg("accent", "Threads & Recent Events")) });
  if (detail && detail.threads.length > 0) {
    for (const th of detail.threads) {
      const st = th.retired === 1 ? "retired" : (th.status?.state ?? "idle");
      const tok = th.usage?.totalTokens !== undefined ? ` · ${th.usage.totalTokens.toLocaleString("en-US")} tok` : "";
      pushWrapped(`[${th.kind}] #${sanitizeInline(th.thread_id)} (${st})${tok}`, "  ", st === "active" ? "accent" : "muted");
    }
  } else {
    const fallbackThreads: { kind: string; id: string }[] = [];
    if (task.worker_thread_id) fallbackThreads.push({ kind: "worker", id: task.worker_thread_id });
    if (task.orchestrator_thread_id) fallbackThreads.push({ kind: "orchestrator", id: task.orchestrator_thread_id });
    if (task.lead_thread_id) fallbackThreads.push({ kind: "lead", id: task.lead_thread_id });
    if (fallbackThreads.length === 0) {
      bodyRows.push({ text: theme.fg("dim", "  No attached threads.") });
    } else {
      for (const th of fallbackThreads) {
        pushWrapped(`[${th.kind}] #${sanitizeInline(th.id)}`, "  ", "muted");
      }
    }
  }

  if (recentEvents.length === 0) {
    bodyRows.push({ text: theme.fg("dim", "  No recent events.") });
  } else {
    for (const ev of [...recentEvents].reverse().slice(0, 10)) {
      const rel = formatRelativeTime(ev.at, nowMs);
      pushWrapped(`${rel} · ${ev.kind}: ${ev.body}`, "  ", "muted");
    }
  }

  const headerOverhead = height >= 5 ? 3 : 1; // top + sub-header + divider (or just top)
  const bodyBudget = Math.max(0, height - headerOverhead - 1);
  const pageSize = Math.max(4, bodyBudget - 2);
  const maxScroll = Math.max(0, bodyRows.length - bodyBudget);
  let nextScroll = Math.max(0, Math.min(input.ticketScroll, maxScroll));

  if (input.scrollToSelectedLink && selectedLinkRow !== null && bodyBudget > 0) {
    if (selectedLinkRow < nextScroll) {
      nextScroll = selectedLinkRow;
    } else if (selectedLinkRow >= nextScroll + bodyBudget) {
      nextScroll = Math.max(0, Math.min(maxScroll, selectedLinkRow - bodyBudget + 1));
    }
  }

  if (height >= 5) {
    const backPlain = `← Back to ${tabLabel} (Esc/Bksp)`;
    const scrollPlain =
      maxScroll > 0 ? `${nextScroll + 1}-${Math.min(bodyRows.length, nextScroll + bodyBudget)}/${bodyRows.length}` : "";
    if (scrollPlain && visibleWidth(backPlain) + 2 + visibleWidth(scrollPlain) <= innerWidth) {
      const gap = " ".repeat(Math.max(1, innerWidth - visibleWidth(backPlain) - visibleWidth(scrollPlain)));
      lines.push(frame.buildBoxRow(theme.fg("accent", backPlain) + gap + theme.fg("dim", scrollPlain), width));
    } else {
      lines.push(frame.buildBoxRow(theme.fg("accent", backPlain), width));
    }
    lines.push(frame.buildDivider(width, statusBanner || undefined));
  }

  const visibleBody = bodyRows.slice(nextScroll, nextScroll + bodyBudget);
  for (const row of visibleBody) {
    lines.push(frame.buildBoxRow(row.text, width, row.bg ?? PANEL_BG));
  }

  while (lines.length < height - 1) lines.push(frame.buildBoxRow("", width));
  lines.push(frame.buildBottomBorder(width));
  return {
    lines: lines.slice(0, height),
    ticketScroll: nextScroll,
    ticketLinkIndex: nextLinkIndex,
    maxScroll,
    pageSize,
  };
}
