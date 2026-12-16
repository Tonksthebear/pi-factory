// Interactive pi-tui views for the Pi coding agent extension:
// - Persistent status footer (`ctx.ui.setStatus`)
// - Interactive task board overlay (`ctx.ui.custom`) with viewport scroll window and stale-request cancellation
// - Open-card answer modal (`ctx.ui.select`)
// - Quick `swap-thread` model picker (`ctx.ui.select`)
import type { ExtensionContext, ExtensionUIContext, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, Key, matchesKey, visibleWidth } from "@earendil-works/pi-tui";
import { cardHolderLabel } from "../engine/delegation.js";
import type { AgentThreadSummary, TaskDetail, ThreadTranscriptSnapshot } from "../engine/engine.js";
import type {
  FactoryEvent,
  ProviderModels,
  ReadThreadTranscriptOptions,
  ThreadTranscriptUpdate,
} from "../host/types.js";
import type { CardRow, ProjectDelegateRow, ProjectPersonNoteRow, ProjectRow, SwapRole, TaskRow } from "../store/store.js";
import type {
  ThreadViewerSubscribeOptions,
  ThreadViewerSubscriptionFailed,
  ThreadViewerSubscriptionResult,
} from "./thread-viewer.js";
import {
  createModalFrame,
  DEFAULT_MODAL_OVERLAY_OPTIONS,
  isInteractiveTui,
  PANEL_BG,
  resolveModalViewportHeight,
  SELECTED_BG,
  truncateLine,
} from "./tui-frame.js";
import { parseCardOptions, type FactoryUiState, type TaskBoardFilter } from "./watch.js";

export const FACTORY_STATUS_KEY = "pi-factory";

export interface DashboardMeta {
  projects: ProjectRow[];
  delegates: ProjectDelegateRow[];
  notes: ProjectPersonNoteRow[];
  threads: AgentThreadSummary[];
  taskActivityStarts?: Record<string, number>;
}

export interface FactoryDataSource {
  listTasks(): Promise<TaskRow[]>;
  getTask(key: string): Promise<TaskDetail>;
  listCards(filter?: { taskKey?: string; status?: "open" | "answered" | "cancelled" }): Promise<CardRow[]>;
  listProviders(): Promise<ProviderModels[]>;
  loadDashboardMeta?(): Promise<DashboardMeta>;
  recentEvents(taskKey?: string): FactoryEvent[];
  subscribeEvents?(onEvent: (event: FactoryEvent) => void): () => void;
  decideCard(input: { card: string; option: string; note?: string }): Promise<string>;
  swapThread(input: {
    thread?: string;
    task?: string;
    role?: SwapRole;
    project?: string;
    provider: string;
    model: string;
    reason: string;
  }): Promise<string>;
  pauseTask?(input: { key: string }): Promise<string>;
  resumeTask?(input: { key: string }): Promise<string>;
  createTask?(input: { project: string; title: string; brief: string }): Promise<string>;
  createTicket?(input: { project: string; request: string }): Promise<string>;
  readThreadTranscript?(threadId: string, options?: ReadThreadTranscriptOptions): Promise<ThreadTranscriptSnapshot>;
  subscribeThread?(
    threadId: string,
    onUpdate: (update: ThreadTranscriptUpdate) => void,
    options?: ThreadViewerSubscribeOptions,
  ): Promise<ThreadViewerSubscriptionResult | ThreadViewerSubscriptionFailed>;
  steerTask?(input: { key: string; text: string; thread?: string }): Promise<string>;
  messageOrchestrator?(input: { key: string; text: string; thread?: string }): Promise<string>;
  tellThread?(input: { thread: string; text: string }): Promise<string>;
}

export type TaskBoardAction =
  | { action: "close" }
  | { action: "answer-card"; taskKey: string | null }
  | { action: "swap-thread"; taskKey: string | null }
  | { action: "view-thread"; taskKey: string | null };

export interface TaskBoardOptions {
  initialState?: Partial<Pick<FactoryUiState, "filter" | "selectedTaskKey" | "detailOpen">>;
  onStateChange?: (patch: Partial<Pick<FactoryUiState, "filter" | "selectedTaskKey" | "detailOpen">>) => void;
  /** Optional maximum overlay height in terminal rows (defaults to terminal rows or 20). */
  maxHeight?: number;
}

const ACTIVE_PHASES = new Set(["shaping", "building", "gating", "merging"]);
const QUEUED_PHASES = new Set(["drafting", "queued"]);
const DONE_PHASES = new Set(["done", "cancelled"]);
const FILTER_ORDER: readonly TaskBoardFilter[] = ["active", "queued", "done", "all"];
const MIN_INTERIOR_HEIGHT = 14;
const MIN_BOARD_HEIGHT = MIN_INTERIOR_HEIGHT + 2;

/** Order tasks as a goal tree: each parent goal is immediately followed by its child tasks. */
export function orderTaskTree(tasks: readonly TaskRow[]): { task: TaskRow; depth: number }[] {
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const childrenByParent = new Map<string, TaskRow[]>();
  const roots: TaskRow[] = [];
  for (const task of tasks) {
    if (task.parent_key !== null && byKey.has(task.parent_key)) {
      const bucket = childrenByParent.get(task.parent_key) ?? [];
      bucket.push(task);
      childrenByParent.set(task.parent_key, bucket);
    } else {
      roots.push(task);
    }
  }
  const ordered: { task: TaskRow; depth: number }[] = [];
  const visited = new Set<string>();
  const visit = (task: TaskRow, depth: number) => {
    if (visited.has(task.key)) return;
    visited.add(task.key);
    ordered.push({ task, depth });
    for (const child of childrenByParent.get(task.key) ?? []) {
      visit(child, depth + 1);
    }
  };
  for (const root of roots) visit(root, 0);
  for (const task of tasks) visit(task, 0);
  return ordered;
}

export function filterTaskTree(tasks: readonly TaskRow[], filter: TaskBoardFilter): { task: TaskRow; depth: number }[] {
  const filtered =
    filter === "active"
      ? tasks.filter((task) => ACTIVE_PHASES.has(task.phase))
      : filter === "queued"
        ? tasks.filter((task) => QUEUED_PHASES.has(task.phase))
        : filter === "done"
          ? tasks.filter((task) => DONE_PHASES.has(task.phase))
          : [...tasks];
  return orderTaskTree(filtered);
}

export function filterTasks(tasks: readonly TaskRow[], filter: TaskBoardFilter): TaskRow[] {
  return filterTaskTree(tasks, filter).map((entry) => entry.task);
}

function phaseThemeColor(phase: string): ThemeColor {
  if (phase === "done") return "success";
  if (ACTIVE_PHASES.has(phase)) return "accent";
  if (phase === "cancelled") return "error";
  return "muted";
}

function buildHelpLines(detailOpen: boolean, innerWidth: number, compactSingleLine = false): string[] {
  const singleLine = detailOpen
    ? "j/k: select  J/K,[/]: scroll  1-4/Tab: filter  Enter: details  t: thread  c: card  s: swap  r: refresh  q/Esc: close"
    : "j/k: select  1-4/Tab: filter  Enter: details  t: thread  c: card  s: swap  r: refresh  q/Esc: close";
  if (innerWidth >= 92 && visibleWidth(singleLine) <= innerWidth) {
    return [singleLine];
  }
  if (compactSingleLine) {
    const compact = detailOpen
      ? "j/k: sel  J/K: scr  Tab: tab  Enter: det  t: thread  c: card  s: swap  q"
      : "j/k: sel  Tab: tab  Enter: det  t: thread  c: card  s: swap  q: close";
    return [truncateLine(compact, innerWidth)];
  }
  const line1 = detailOpen
    ? "j/k: select  J/K,[/]: scroll  1-4/Tab: filter  Enter: details"
    : "j/k: select  1-4/Tab: filter  Enter: details";
  const line2 = "t: thread  c: card  s: swap  r: refresh  q/Esc: close";
  return [truncateLine(line1, innerWidth), truncateLine(line2, innerWidth)];
}

/** Format the persistent footer status text in human-first terms. */
export function formatStatusFooter(tasks: readonly TaskRow[], openCards: readonly CardRow[]): string {
  const shapingCount = tasks.filter((task) => task.phase === "shaping").length;
  const activeCount = tasks.filter((task) => ACTIVE_PHASES.has(task.phase) && task.phase !== "shaping").length;
  const queuedCount = tasks.filter((task) => QUEUED_PHASES.has(task.phase)).length;
  const openCount = openCards.filter((card) => card.status === "open").length;

  const parts: string[] = [];
  if (openCount > 0) parts.push(`${openCount} ${openCount === 1 ? "card" : "cards"} waiting`);
  if (shapingCount > 0) parts.push(`${shapingCount} shaping`);
  if (activeCount > 0) parts.push(`${activeCount} active`);
  if (queuedCount > 0) parts.push(`${queuedCount} queued`);
  if (parts.length === 0) return "Factory: idle";
  return `Factory: ${parts.join(" · ")}`;
}

/** Update the persistent Factory status footer on `ctx.ui`. */
export function updateFactoryStatus(
  ui: Pick<ExtensionUIContext, "setStatus">,
  tasks: readonly TaskRow[],
  openCards: readonly CardRow[],
): string {
  const text = formatStatusFooter(tasks, openCards);
  ui.setStatus(FACTORY_STATUS_KEY, text);
  return text;
}

/** Clear the persistent Factory status footer on `ctx.ui`. */
export function clearFactoryStatus(ui: Pick<ExtensionUIContext, "setStatus">): void {
  ui.setStatus(FACTORY_STATUS_KEY, undefined);
}

/**
 * Open the interactive Factory task board overlay via `ctx.ui.custom()`.
 * Allows filtering (active / queued / done / all), viewport-bounded scrolling, inspecting task details
 * (stage, gate runs, open cards, recent events), and jumping directly to the open-card answer modal
 * or `swap-thread` model picker.
 */
export async function openTaskBoardOverlay(
  ctx: Pick<ExtensionContext, "ui" | "hasUI"> & { mode?: ExtensionContext["mode"] },
  dataSource: FactoryDataSource,
  options: TaskBoardOptions = {},
): Promise<TaskBoardAction> {
  if (!isInteractiveTui(ctx)) {
    ctx.ui.notify("Interactive task board requires an interactive Pi TUI session.", "warning");
    return { action: "close" };
  }

  let tasks = await dataSource.listTasks();
  let openCards = await dataSource.listCards({ status: "open" });
  let filter: TaskBoardFilter = options.initialState?.filter ?? "active";
  let detailOpen = options.initialState?.detailOpen ?? false;
  let detail: TaskDetail | null = null;
  let detailRequestSeq = 0;
  let refreshRequestSeq = 0;
  let scrollOffset = 0;
  let detailScrollOffset = 0;
  let maxDetailScroll = 0;
  let statusMessage = "";
  let closed = false;

  let visibleTree = filterTaskTree(tasks, filter);
  if (filter === "active" && visibleTree.length === 0 && tasks.length > 0) {
    filter = "all";
    visibleTree = filterTaskTree(tasks, filter);
  }

  let selectedIndex = 0;
  if (options.initialState?.selectedTaskKey) {
    const idx = visibleTree.findIndex((entry) => entry.task.key === options.initialState!.selectedTaskKey);
    if (idx >= 0) selectedIndex = idx;
  }

  const currentTask = (): TaskRow | null => visibleTree[selectedIndex]?.task ?? null;

  const emitState = () => {
    options.onStateChange?.({
      filter,
      selectedTaskKey: currentTask()?.key ?? null,
      detailOpen,
    });
  };

  const loadSelectedDetail = async (): Promise<boolean> => {
    const seq = ++detailRequestSeq;
    const task = currentTask();
    if (!detailOpen || task === null) {
      detail = null;
      return false;
    }
    const requestedKey = task.key;
    try {
      const loaded = await dataSource.getTask(requestedKey);
      if (closed || seq !== detailRequestSeq || !detailOpen || currentTask()?.key !== requestedKey) {
        return false;
      }
      detail = loaded;
      statusMessage = "";
      return true;
    } catch (error) {
      if (closed || seq !== detailRequestSeq || !detailOpen || currentTask()?.key !== requestedKey) {
        return false;
      }
      detail = null;
      statusMessage = error instanceof Error ? error.message : String(error);
      return true;
    }
  };

  if (detailOpen && currentTask() !== null) {
    await loadSelectedDetail();
  }

  const action = await ctx.ui.custom<TaskBoardAction>(
    (tui, rawTheme, _keybindings, done) => {
      const frame = createModalFrame(rawTheme);
      const { theme, buildDivider, buildBottomBorder, buildBoxRow } = frame;
      const requestRender = () => {
        if (!closed && typeof (tui as { requestRender?: () => void }).requestRender === "function") {
          (tui as { requestRender: () => void }).requestRender();
        }
      };

      const finish = (result: TaskBoardAction) => {
        closed = true;
        detailRequestSeq += 1;
        refreshRequestSeq += 1;
        done(result);
      };

      const setFilter = (next: TaskBoardFilter) => {
        filter = next;
        visibleTree = filterTaskTree(tasks, filter);
        selectedIndex = Math.min(selectedIndex, Math.max(0, visibleTree.length - 1));
        scrollOffset = 0;
        detailScrollOffset = 0;
        detailRequestSeq += 1;
        detail = null;
        emitState();
        if (detailOpen) {
          void loadSelectedDetail().then((updated) => {
            if (updated) requestRender();
          });
        }
        requestRender();
      };

      const moveSelection = (delta: number) => {
        if (visibleTree.length === 0) return;
        selectedIndex = (selectedIndex + delta + visibleTree.length) % visibleTree.length;
        detailScrollOffset = 0;
        detailRequestSeq += 1;
        detail = null;
        emitState();
        if (detailOpen) {
          void loadSelectedDetail().then((updated) => {
            if (updated) requestRender();
          });
        }
        requestRender();
      };

      const scrollDetails = (delta: number) => {
        if (!detailOpen) return;
        detailScrollOffset = Math.max(0, Math.min(maxDetailScroll, detailScrollOffset + delta));
        requestRender();
      };

      const refresh = () => {
        const seq = ++refreshRequestSeq;
        statusMessage = "Refreshing...";
        requestRender();
        void Promise.all([dataSource.listTasks(), dataSource.listCards({ status: "open" })])
          .then(async ([nextTasks, nextCards]) => {
            if (closed || seq !== refreshRequestSeq) return;
            tasks = nextTasks;
            openCards = nextCards;
            visibleTree = filterTaskTree(tasks, filter);
            selectedIndex = Math.min(selectedIndex, Math.max(0, visibleTree.length - 1));
            statusMessage = "";
            if (detailOpen) await loadSelectedDetail();
            requestRender();
          })
          .catch((error) => {
            if (closed || seq !== refreshRequestSeq) return;
            statusMessage = error instanceof Error ? error.message : String(error);
            requestRender();
          });
      };

      const resolveViewportHeight = (): number => resolveModalViewportHeight(tui, options.maxHeight);

      const buildTopBorder = (safeWidth: number, openCardCount: number): string => {
        const cardsPlain = `(${openCardCount} open ${openCardCount === 1 ? "card" : "cards"})`;
        const cardsStyled =
          openCardCount > 0 ? theme.bold(theme.fg("warning", cardsPlain)) : theme.fg("muted", cardsPlain);
        return frame.buildTopBorder(safeWidth, "Factory Board", { plain: cardsPlain, styled: cardsStyled });
      };

      const buildDetailLines = (selected: TaskRow, safeWidth: number, innerWidth: number): string[] => {
        const lines: string[] = [];
        lines.push(buildDivider(safeWidth));
        const pausedTag = selected.paused === 1 ? " [PAUSED]" : "";
        const headerPlain = truncateLine(`Task ${selected.key}: ${selected.title}${pausedTag}`, innerWidth);
        lines.push(buildBoxRow(theme.bold(theme.fg("accent", headerPlain)), safeWidth));
        if (detail !== null && detail.task.key === selected.key) {
          const pipelineLabel = detail.task.pipeline_id ?? detail.pipeline.id ?? "inline";
          lines.push(
            buildBoxRow(
              theme.fg(
                "text",
                truncateLine(
                  `Stage ${detail.task.stage_index + 1}/${detail.pipeline.stages.length}: ${detail.stage.label} (round ${detail.task.round}) · pipeline: ${pipelineLabel}`,
                  innerWidth,
                ),
              ),
              safeWidth,
            ),
          );
          if (detail.task.priority !== 0) {
            lines.push(
              buildBoxRow(
                theme.fg(
                  "text",
                  truncateLine(
                    `Priority: ${detail.task.priority > 0 ? `+${detail.task.priority}` : detail.task.priority}`,
                    innerWidth,
                  ),
                ),
                safeWidth,
              ),
            );
          }
          if (detail.task.parent_key !== null) {
            lines.push(
              buildBoxRow(theme.fg("text", truncateLine(`Parent goal: ${detail.task.parent_key}`, innerWidth)), safeWidth),
            );
          }
          const deps = JSON.parse(detail.task.depends_on_json || "[]") as string[];
          if (deps.length > 0) {
            lines.push(
              buildBoxRow(theme.fg("text", truncateLine(`Depends on: ${deps.join(", ")}`, innerWidth)), safeWidth),
            );
          }
          if (detail.task.request !== null) {
            lines.push(
              buildBoxRow(
                theme.fg("text", truncateLine(`Request: ${detail.task.request.split(/\r?\n/)[0] ?? ""}`, innerWidth)),
                safeWidth,
              ),
            );
          }
          if (detail.task.branch) {
            lines.push(buildBoxRow(theme.fg("text", truncateLine(`Branch: ${detail.task.branch}`, innerWidth)), safeWidth));
          }
          if (detail.children.length > 0) {
            const doneCount = detail.children.filter((c) => c.phase === "done").length;
            lines.push(
              buildBoxRow(
                theme.fg("muted", truncateLine(`Goal children (${doneCount}/${detail.children.length} done):`, innerWidth)),
                safeWidth,
              ),
            );
            for (const child of detail.children) {
              const childPipe = child.pipeline_id ? ` · ${child.pipeline_id}` : "";
              const childPaused = child.paused === 1 ? " · paused" : "";
              lines.push(
                buildBoxRow(
                  theme.fg(
                    "text",
                    truncateLine(`  └─ ${child.key} [${child.phase}${childPaused}] ${child.title}${childPipe}`, innerWidth),
                  ),
                  safeWidth,
                ),
              );
            }
          }
          const taskOpenCards = detail.cards.filter((card) => card.status === "open");
          if (taskOpenCards.length > 0) {
            lines.push(buildBoxRow(theme.bold(theme.fg("warning", "Open cards:")), safeWidth));
            for (const card of taskOpenCards) {
              const holder = cardHolderLabel(card);
              lines.push(
                buildBoxRow(
                  theme.fg("text", truncateLine(`  • ${card.id} [holder: ${holder}]: ${card.question}`, innerWidth)),
                  safeWidth,
                ),
              );
              if (card.hand_up_reason) {
                lines.push(
                  buildBoxRow(
                    theme.fg("warning", truncateLine(`    Escalated: ${card.hand_up_reason}`, innerWidth)),
                    safeWidth,
                  ),
                );
              }
            }
          }
          if (detail.runs.length > 0) {
            lines.push(buildBoxRow(theme.fg("muted", "Gate runs:"), safeWidth));
            for (const run of detail.runs.slice(-3)) {
              const runLine = truncateLine(`  • Round ${run.round} (${run.commit_sha.slice(0, 8)}): ${run.status}`, innerWidth);
              const runStyled =
                run.status === "failed"
                  ? theme.fg("error", runLine)
                  : run.status === "passed"
                    ? theme.fg("success", runLine)
                    : theme.fg("text", runLine);
              lines.push(buildBoxRow(runStyled, safeWidth));
            }
          }
        } else {
          const pipePart = selected.pipeline_id ? `  Pipeline: ${selected.pipeline_id}` : "";
          lines.push(
            buildBoxRow(
              theme.fg("text", truncateLine(`Phase: ${selected.phase} (round ${selected.round})${pipePart}`, innerWidth)),
              safeWidth,
            ),
          );
        }
        const events = dataSource.recentEvents(selected.key).slice(-3);
        if (events.length > 0) {
          lines.push(buildBoxRow(theme.fg("muted", "Recent events:"), safeWidth));
          for (const ev of events) {
            lines.push(buildBoxRow(theme.fg("text", truncateLine(`  • [${ev.kind}] ${ev.body}`, innerWidth)), safeWidth));
          }
        }
        return lines;
      };

      const renderTaskRows = (
        task: TaskRow,
        depth: number,
        isSelected: boolean,
        children: readonly TaskRow[],
        taskCards: number,
        innerWidth: number,
      ): string[] => {
        const markerPlain = isSelected ? ">" : " ";
        const indentPlain = depth > 0 ? `${"  ".repeat(depth)}└─ ` : "";
        const phasePlain = `[${task.phase}]`;

        interface BadgeItem {
          text: string;
          style: (text: string) => string;
        }

        const allBadges: BadgeItem[] = [];
        if (task.paused === 1) {
          allBadges.push({ text: "paused", style: (t) => theme.fg("warning", t) });
        }
        if (task.pipeline_id) {
          allBadges.push({ text: task.pipeline_id, style: (t) => theme.fg("muted", t) });
        }
        if (task.priority !== 0) {
          const prioText = `p${task.priority > 0 ? `+${task.priority}` : task.priority}`;
          allBadges.push({ text: prioText, style: (t) => theme.fg("muted", t) });
        }
        if (children.length > 0) {
          const doneChildren = children.filter((c) => c.phase === "done").length;
          const goalText = `goal ${doneChildren}/${children.length} done`;
          const goalColor: ThemeColor = doneChildren === children.length ? "success" : "muted";
          allBadges.push({ text: goalText, style: (t) => theme.fg(goalColor, t) });
        }
        if (taskCards > 0) {
          const cardText = `${taskCards} card${taskCards === 1 ? "" : "s"}`;
          allBadges.push({ text: cardText, style: (t) => theme.bold(theme.fg("warning", t)) });
        }

        const measureInlineBadges = (items: readonly BadgeItem[]): number =>
          items.length === 0 ? 0 : items.reduce((sum, item) => sum + 3 + visibleWidth(item.text), 0);

        const markerStyled = isSelected ? theme.bold(theme.fg("accent", ">")) : " ";
        const indentStyled = indentPlain.length > 0 ? theme.fg("dim", indentPlain) : "";
        const keyStyled = isSelected ? theme.bold(theme.fg("accent", task.key)) : theme.fg("text", task.key);
        const phaseStyled = theme.fg(phaseThemeColor(task.phase), phasePlain);
        const sepStyled = theme.fg("dim", " · ");

        const prefixPlain = `${markerPlain} ${indentPlain}${task.key} ${phasePlain} `;
        const prefixWidth = visibleWidth(prefixPlain);
        const prefixStyled = `${markerStyled} ${indentStyled}${keyStyled} ${phaseStyled} `;

        const renderInlineBadges = (items: readonly BadgeItem[]): string =>
          items.length === 0 ? "" : `${sepStyled}${items.map((b) => b.style(b.text)).join(sepStyled)}`;

        const fullBadgeWidth = measureInlineBadges(allBadges);
        const minTitleWidth = Math.min(visibleWidth(task.title), 4);
        const availableForTitle = innerWidth - prefixWidth - fullBadgeWidth;

        // Fast path: full badges and title (possibly truncated) fit on one row.
        if (allBadges.length === 0 || availableForTitle >= minTitleWidth) {
          const clippedTitle =
            availableForTitle >= 1 ? truncateLine(task.title, availableForTitle) : "";
          const titleStyled = isSelected ? theme.bold(theme.fg("text", clippedTitle)) : theme.fg("text", clippedTitle);
          return [`${prefixStyled}${titleStyled}${renderInlineBadges(allBadges)}`];
        }

        // Continuation path: preserve every badge in full (never truncate pipeline_id or badges) on indented
        // continuation row(s) below the title row, truncating only task.title.
        const titleBudget = Math.max(0, innerWidth - prefixWidth);
        const clippedTitle = titleBudget >= 1 ? truncateLine(task.title, titleBudget) : "";
        const titleStyled = isSelected ? theme.bold(theme.fg("text", clippedTitle)) : theme.fg("text", clippedTitle);
        const primaryRow = `${prefixStyled}${titleStyled}`;

        const contIndent = " ".repeat(Math.min(4 + depth * 2, Math.max(0, innerWidth - 1)));
        const contIndentWidth = visibleWidth(contIndent);
        const badgeRows: string[] = [];
        let currentBadges: BadgeItem[] = [];
        let currentWidth = contIndentWidth;

        for (const badge of allBadges) {
          const badgeWidth = visibleWidth(badge.text);
          const sepWidth = currentBadges.length > 0 ? 3 : 0;
          if (currentBadges.length > 0 && currentWidth + sepWidth + badgeWidth > innerWidth) {
            badgeRows.push(`${contIndent}${currentBadges.map((b) => b.style(b.text)).join(sepStyled)}`);
            currentBadges = [badge];
            currentWidth = contIndentWidth + badgeWidth;
          } else {
            currentBadges.push(badge);
            currentWidth += sepWidth + badgeWidth;
          }
        }
        if (currentBadges.length > 0) {
          badgeRows.push(`${contIndent}${currentBadges.map((b) => b.style(b.text)).join(sepStyled)}`);
        }
        return [primaryRow, ...badgeRows];
      };

      return {
        render(width: number): string[] {
          const safeWidth = Math.max(1, Math.floor(width));
          const innerWidth = safeWidth >= 5 ? safeWidth - 4 : Math.max(1, safeWidth - 2);
          const viewportHeight = resolveViewportHeight();
          if (viewportHeight === 1) {
            return [buildTopBorder(safeWidth, openCards.length)];
          }
          if (viewportHeight === 2) {
            return [buildTopBorder(safeWidth, openCards.length), buildBottomBorder(safeWidth)];
          }
          const lines: string[] = [];

          const includeTabs = viewportHeight >= 5;
          const includeTopDivider = viewportHeight >= 7;
          const includeHelp = viewportHeight >= 4;
          const includeFooterDivider = viewportHeight >= 6;
          const compactHelp = viewportHeight <= 7;

          lines.push(buildTopBorder(safeWidth, openCards.length));
          if (includeTabs) {
            const tabs = FILTER_ORDER.map((tab) =>
              tab === filter ? theme.bold(theme.fg("accent", `[${tab.toUpperCase()}]`)) : theme.fg("muted", tab),
            ).join("  ");
            lines.push(buildBoxRow(tabs, safeWidth));
          }
          if (includeTopDivider) {
            lines.push(buildDivider(safeWidth));
          }

          const helpLines = includeHelp
            ? buildHelpLines(detailOpen, innerWidth, compactHelp).map((helpLine) =>
                buildBoxRow(theme.fg("muted", helpLine), safeWidth),
              )
            : [];
          const baseFooterCount = (includeFooterDivider ? 1 : 0) + helpLines.length + 1;
          const footerLines: string[] = [];
          if (includeFooterDivider) {
            if (statusMessage !== "") {
              // Reserve at least 1 row for the selected task: use a dedicated status row when it fits,
              // otherwise embed the status message inside the footer divider so task rows are never starved.
              if (lines.length + baseFooterCount + 1 + 1 <= viewportHeight) {
                footerLines.push(buildBoxRow(theme.fg("warning", truncateLine(statusMessage, innerWidth)), safeWidth));
                footerLines.push(buildDivider(safeWidth));
              } else {
                footerLines.push(buildDivider(safeWidth, statusMessage));
              }
            } else {
              footerLines.push(buildDivider(safeWidth));
            }
          }
          footerLines.push(...helpLines);
          footerLines.push(buildBottomBorder(safeWidth));

          const remaining = Math.max(0, viewportHeight - lines.length - footerLines.length);
          const selected = currentTask();
          let detailLines: string[] = [];
          maxDetailScroll = 0;
          if (detailOpen && selected !== null && remaining >= 2) {
            const rawDetail = buildDetailLines(selected, safeWidth, innerWidth);
            const listNeeded = Math.max(1, visibleTree.length);
            const reservedList = Math.min(listNeeded, Math.max(1, Math.floor(remaining / 2)));
            const maxDetailBudget = Math.min(Math.max(3, remaining - reservedList), remaining - 1);
            if (rawDetail.length > maxDetailBudget) {
              if (maxDetailBudget >= 3) {
                const divider = rawDetail[0]!;
                const body = rawDetail.slice(1);
                const bodyWindow = maxDetailBudget - 2;
                maxDetailScroll = Math.max(0, body.length - bodyWindow);
                if (detailScrollOffset > maxDetailScroll) detailScrollOffset = maxDetailScroll;
                const end = Math.min(body.length, detailScrollOffset + bodyWindow);
                detailLines = [
                  divider,
                  ...body.slice(detailScrollOffset, end),
                  buildBoxRow(
                    theme.fg(
                      "muted",
                      truncateLine(`Details ${detailScrollOffset + 1}–${end} of ${body.length} (J/K or [/]: scroll)`, innerWidth),
                    ),
                    safeWidth,
                  ),
                ];
              } else {
                detailScrollOffset = 0;
                detailLines = rawDetail.slice(0, maxDetailBudget);
              }
            } else {
              detailScrollOffset = 0;
              detailLines = rawDetail;
            }
          }

          const availableForList = Math.max(0, remaining - detailLines.length);

          if (availableForList > 0) {
            if (visibleTree.length === 0) {
              lines.push(buildBoxRow(theme.fg("muted", truncateLine(`No ${filter} tasks.`, innerWidth)), safeWidth));
            } else {
              const childrenByParent = new Map<string, TaskRow[]>();
              for (const t of tasks) {
                if (t.parent_key !== null) {
                  const bucket = childrenByParent.get(t.parent_key) ?? [];
                  bucket.push(t);
                  childrenByParent.set(t.parent_key, bucket);
                }
              }

              const renderedEntries = visibleTree.map(({ task, depth }, idx) => {
                const taskCards = openCards.filter((card) => card.task_key === task.key).length;
                const children = childrenByParent.get(task.key) ?? [];
                return renderTaskRows(task, depth, idx === selectedIndex, children, taskCards, innerWidth);
              });
              const totalTaskRows = renderedEntries.reduce((sum, rows) => sum + rows.length, 0);
              const needsScrollIndicator = availableForList >= 2 && totalTaskRows > availableForList;
              const rowBudget = needsScrollIndicator ? availableForList - 1 : availableForList;

              if (selectedIndex < scrollOffset) {
                scrollOffset = selectedIndex;
              }
              // Advance scrollOffset until the selected task fits inside rowBudget.
              const rowsBetween = (start: number, endInclusive: number): number => {
                let sum = 0;
                for (let idx = start; idx <= endInclusive; idx += 1) {
                  sum += renderedEntries[idx]!.length;
                }
                return sum;
              };
              while (scrollOffset < selectedIndex && rowsBetween(scrollOffset, selectedIndex) > rowBudget) {
                scrollOffset += 1;
              }
              if (scrollOffset >= visibleTree.length) {
                scrollOffset = Math.max(0, visibleTree.length - 1);
              }

              let emittedRows = 0;
              let windowEnd = scrollOffset;
              for (let i = scrollOffset; i < visibleTree.length; i += 1) {
                const entryRows = renderedEntries[i]!;
                if (emittedRows > 0 && emittedRows + entryRows.length > rowBudget) break;
                const sliceCount = Math.min(entryRows.length, rowBudget - emittedRows);
                const rowBg: ThemeBg = i === selectedIndex ? SELECTED_BG : PANEL_BG;
                for (let r = 0; r < sliceCount; r += 1) {
                  lines.push(buildBoxRow(entryRows[r]!, safeWidth, rowBg));
                }
                emittedRows += sliceCount;
                windowEnd = i + 1;
                if (emittedRows >= rowBudget) break;
              }
              if (needsScrollIndicator) {
                lines.push(
                  buildBoxRow(
                    theme.fg(
                      "muted",
                      truncateLine(`Showing ${scrollOffset + 1}–${windowEnd} of ${visibleTree.length} tasks`, innerWidth),
                    ),
                    safeWidth,
                  ),
                );
              }
            }
          }

          lines.push(...detailLines);
          const minBoardHeight = Math.min(viewportHeight, MIN_BOARD_HEIGHT);
          const padRows = Math.max(0, minBoardHeight - lines.length - footerLines.length);
          for (let i = 0; i < padRows; i += 1) {
            lines.push(buildBoxRow("", safeWidth));
          }
          lines.push(...footerLines);
          return lines;
        },
        handleInput(data: string): void {
          if (isKeyRelease(data)) return;
          if (matchesKey(data, "q") || matchesKey(data, Key.escape)) {
            finish({ action: "close" });
            return;
          }
          if (matchesKey(data, "j") || matchesKey(data, Key.down)) {
            moveSelection(1);
            return;
          }
          if (matchesKey(data, "k") || matchesKey(data, Key.up)) {
            moveSelection(-1);
            return;
          }
          if (matchesKey(data, Key.shift("j")) || matchesKey(data, "]") || matchesKey(data, Key.pageDown)) {
            scrollDetails(1);
            return;
          }
          if (matchesKey(data, Key.shift("k")) || matchesKey(data, "[") || matchesKey(data, Key.pageUp)) {
            scrollDetails(-1);
            return;
          }
          if (matchesKey(data, "1")) {
            setFilter("active");
            return;
          }
          if (matchesKey(data, "2")) {
            setFilter("queued");
            return;
          }
          if (matchesKey(data, "3")) {
            setFilter("done");
            return;
          }
          if (matchesKey(data, "4")) {
            setFilter("all");
            return;
          }
          if (matchesKey(data, Key.tab)) {
            const next = FILTER_ORDER[(FILTER_ORDER.indexOf(filter) + 1) % FILTER_ORDER.length]!;
            setFilter(next);
            return;
          }
          if (matchesKey(data, Key.enter) || data === "\n") {
            detailOpen = !detailOpen;
            detailScrollOffset = 0;
            detailRequestSeq += 1;
            emitState();
            if (detailOpen) {
              void loadSelectedDetail().then((updated) => {
                if (updated) requestRender();
              });
            } else {
              detail = null;
            }
            requestRender();
            return;
          }
          if (matchesKey(data, "t")) {
            finish({ action: "view-thread", taskKey: currentTask()?.key ?? null });
            return;
          }
          if (matchesKey(data, "c")) {
            finish({ action: "answer-card", taskKey: currentTask()?.key ?? null });
            return;
          }
          if (matchesKey(data, "s")) {
            finish({ action: "swap-thread", taskKey: currentTask()?.key ?? null });
            return;
          }
          if (matchesKey(data, "r")) {
            refresh();
          }
        },
        invalidate(): void {
          // Stateless line rendering; next render() recomputes output.
        },
        dispose(): void {
          closed = true;
          detailRequestSeq += 1;
          refreshRequestSeq += 1;
        },
      };
    },
    {
      overlay: true,
      overlayOptions: DEFAULT_MODAL_OVERLAY_OPTIONS,
      blocked: { kind: "question", message: "Factory task board" },
    },
  );

  return action ?? { action: "close" };
}

/**
 * Open a `ctx.ui.select()` modal to pick and answer an open decision card.
 * Returns the formatted decision result, or null if the user cancelled (including Esc on the note prompt)
 * or no open cards exist.
 */
export async function openCardAnswerModal(
  ctx: Pick<ExtensionContext, "ui" | "hasUI">,
  dataSource: FactoryDataSource,
  options: { cardId?: string; taskKey?: string; signal?: AbortSignal } = {},
): Promise<string | null> {
  if (!ctx.hasUI) {
    ctx.ui.notify("Interactive card modal requires an interactive Pi TUI session. Use /factory decide <card> <option>.", "warning");
    return null;
  }
  const dialogOpts = options.signal ? { signal: options.signal } : undefined;
  if (options.signal?.aborted) return null;

  const openCards = await dataSource.listCards({
    ...(options.taskKey === undefined ? {} : { taskKey: options.taskKey }),
    status: "open",
  });
  if (options.signal?.aborted) return null;
  if (openCards.length === 0) {
    ctx.ui.notify(options.taskKey ? `No open cards for ${options.taskKey}.` : "No open cards waiting on you.", "info");
    return null;
  }

  let selectedCard: CardRow | undefined;
  if (options.cardId !== undefined) {
    selectedCard = openCards.find((card) => card.id === options.cardId);
    if (selectedCard === undefined) {
      ctx.ui.notify(`Open card ${options.cardId} was not found.`, "error");
      return null;
    }
  } else if (openCards.length === 1) {
    selectedCard = openCards[0]!;
  } else {
    const labels = openCards.map((card) => {
      const holder = cardHolderLabel(card);
      const esc = card.hand_up_reason ? ` · escalated: ${card.hand_up_reason}` : "";
      return `${card.task_key} [${holder}${esc}]: ${card.question} [${card.id}]`;
    });
    const picked = await ctx.ui.select("Select an open Factory card to answer", labels, dialogOpts);
    if (options.signal?.aborted || picked === undefined) return null;
    const index = labels.indexOf(picked);
    selectedCard = index >= 0 ? openCards[index] : undefined;
  }
  if (selectedCard === undefined) return null;

  const cardOptions = parseCardOptions(selectedCard.options_json);
  if (cardOptions.length === 0) {
    ctx.ui.notify(`Card ${selectedCard.id} has no selectable options.`, "error");
    return null;
  }

  const optionLabels = cardOptions.map((opt) => `${opt.label} (${opt.id})`);
  const chosenLabel = await ctx.ui.select(`${selectedCard.task_key}: ${selectedCard.question}`, optionLabels, dialogOpts);
  if (options.signal?.aborted || chosenLabel === undefined) return null;
  const optionIndex = optionLabels.indexOf(chosenLabel);
  const chosenOption = optionIndex >= 0 ? cardOptions[optionIndex] : undefined;
  if (chosenOption === undefined) return null;

  const note = await ctx.ui.input("Optional note for the worker (Enter to skip, Esc to cancel)", "", dialogOpts);
  if (options.signal?.aborted || note === undefined) return null;
  const trimmedNote = note.trim();

  try {
    const text = await dataSource.decideCard({
      card: selectedCard.id,
      option: chosenOption.id,
      ...(trimmedNote ? { note: trimmedNote } : {}),
    });
    ctx.ui.notify(text, "info");
    return text;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(message, "error");
    return null;
  }
}

/**
 * Open a quick `ctx.ui.select()` picker to run `swap-thread` on an active task's worker.
 * Returns the formatted swap result, or null if cancelled or no swappable tasks/providers exist.
 */
export async function openSwapThreadPicker(
  ctx: Pick<ExtensionContext, "ui" | "hasUI">,
  dataSource: FactoryDataSource,
  options: { threadId?: string; taskKey?: string; role?: SwapRole; projectId?: string; signal?: AbortSignal } = {},
): Promise<string | null> {
  if (!ctx.hasUI) {
    ctx.ui.notify("Interactive swap picker requires an interactive Pi TUI session. Use /factory swap-thread.", "warning");
    return null;
  }
  const dialogOpts = options.signal ? { signal: options.signal } : undefined;
  if (options.signal?.aborted) return null;

  let targetThreadId = options.threadId;
  let targetKey = options.taskKey;

  if (targetThreadId === undefined && targetKey === undefined) {
    const tasks = await dataSource.listTasks();
    if (options.signal?.aborted) return null;
    const activeTasks = tasks.filter((task) => ACTIVE_PHASES.has(task.phase) && task.worker_thread_id !== null);
    if (activeTasks.length === 0) {
      ctx.ui.notify("No active tasks with a running worker thread to swap.", "info");
      return null;
    }
    if (activeTasks.length === 1) {
      targetKey = activeTasks[0]!.key;
    } else {
      const taskLabels = activeTasks.map((task) => `${task.key} [${task.phase}] ${task.title}`);
      const pickedTask = await ctx.ui.select("Select a task to swap onto another model", taskLabels, dialogOpts);
      if (options.signal?.aborted || pickedTask === undefined) return null;
      const idx = taskLabels.indexOf(pickedTask);
      targetKey = idx >= 0 ? activeTasks[idx]!.key : undefined;
    }
  }
  if (targetThreadId === undefined && targetKey === undefined) return null;

  const targetLabel =
    targetThreadId !== undefined
      ? targetKey !== undefined && options.role !== undefined
        ? `${targetKey} ${options.role} (thread ${targetThreadId})`
        : options.projectId !== undefined && options.role !== undefined
          ? `${options.projectId} ${options.role} (thread ${targetThreadId})`
          : `thread ${targetThreadId}`
      : targetKey!;

  const providers = await dataSource.listProviders();
  if (options.signal?.aborted) return null;
  const modelChoices: { providerId: string; modelId: string; label: string }[] = [];
  for (const provider of providers) {
    for (const model of provider.models) {
      modelChoices.push({
        providerId: provider.providerId,
        modelId: model.id,
        label: `${provider.providerId}/${model.id}${model.name && model.name !== model.id ? ` (${model.name})` : ""}`,
      });
    }
  }

  if (modelChoices.length === 0) {
    ctx.ui.notify("No model providers are available for swap-thread.", "warning");
    return null;
  }

  const choiceLabels = modelChoices.map((choice) => choice.label);
  const pickedModel = await ctx.ui.select(`Swap ${targetLabel} to which model?`, choiceLabels, dialogOpts);
  if (options.signal?.aborted || pickedModel === undefined) return null;
  const choiceIndex = choiceLabels.indexOf(pickedModel);
  const chosen = choiceIndex >= 0 ? modelChoices[choiceIndex] : undefined;
  if (chosen === undefined) return null;

  const reasonInput = await ctx.ui.input(
    `Reason for swapping ${targetLabel} to ${chosen.providerId}/${chosen.modelId}`,
    "Swapped from Pi TUI",
    dialogOpts,
  );
  if (options.signal?.aborted || reasonInput === undefined) return null;
  const reason = reasonInput.trim() || "Swapped from Pi TUI";

  try {
    // role-swap accepts either `thread` OR `task`, never both.
    // For task-scoped roles (`lead`, `worker`, `orchestrator`) with a known taskKey, prefer `{ task, role }`
    // so a shared thread leading multiple tasks in the same project targets the exact task unambiguously.
    // For `respondent` (multiple reviewers can exist per task) and `delegate` (project-scoped), use `{ thread, role, project }`.
    const useTaskRoleSelector =
      targetKey !== undefined &&
      (options.role === "lead" || options.role === "worker" || options.role === "orchestrator");
    const text = await dataSource.swapThread(
      useTaskRoleSelector
        ? {
            task: targetKey!,
            role: options.role!,
            provider: chosen.providerId,
            model: chosen.modelId,
            reason,
          }
        : {
            ...(targetThreadId !== undefined ? { thread: targetThreadId } : { task: targetKey! }),
            ...(options.role !== undefined ? { role: options.role } : {}),
            ...(options.projectId !== undefined ? { project: options.projectId } : {}),
            provider: chosen.providerId,
            model: chosen.modelId,
            reason,
          },
    );
    ctx.ui.notify(text, "info");
    return text;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(message, "error");
    return null;
  }
}
