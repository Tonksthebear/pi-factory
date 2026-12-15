// Interactive pi-tui views for the Pi coding agent extension:
// - Persistent status footer (`ctx.ui.setStatus`)
// - Interactive task board overlay (`ctx.ui.custom`) with viewport scroll window and stale-request cancellation
// - Open-card answer modal (`ctx.ui.select`)
// - Quick `swap-thread` model picker (`ctx.ui.select`)
import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { TaskDetail } from "../engine/engine.js";
import type { FactoryEvent, ProviderModels } from "../host/types.js";
import type { CardRow, TaskRow } from "../store/store.js";
import { parseCardOptions, type FactoryUiState, type TaskBoardFilter } from "./watch.js";

export const FACTORY_STATUS_KEY = "pi-factory";

export interface FactoryDataSource {
  listTasks(): Promise<TaskRow[]>;
  getTask(key: string): Promise<TaskDetail>;
  listCards(filter?: { taskKey?: string; status?: "open" | "answered" | "cancelled" }): Promise<CardRow[]>;
  listProviders(): Promise<ProviderModels[]>;
  recentEvents(taskKey?: string): FactoryEvent[];
  decideCard(input: { card: string; option: string; note?: string }): Promise<string>;
  swapThread(input: { task: string; provider: string; model: string; reason: string }): Promise<string>;
}

export type TaskBoardAction =
  | { action: "close" }
  | { action: "answer-card"; taskKey: string | null }
  | { action: "swap-thread"; taskKey: string | null };

export interface TaskBoardOptions {
  initialState?: Partial<Pick<FactoryUiState, "filter" | "selectedTaskKey" | "detailOpen">>;
  onStateChange?: (patch: Partial<Pick<FactoryUiState, "filter" | "selectedTaskKey" | "detailOpen">>) => void;
  /** Optional maximum overlay height in terminal rows (defaults to terminal rows or 20). */
  maxHeight?: number;
}

const ACTIVE_PHASES = new Set(["building", "gating", "merging"]);
const DONE_PHASES = new Set(["done", "cancelled"]);
const FILTER_ORDER: readonly TaskBoardFilter[] = ["active", "queued", "done", "all"];

export function filterTasks(tasks: readonly TaskRow[], filter: TaskBoardFilter): TaskRow[] {
  if (filter === "active") return tasks.filter((task) => ACTIVE_PHASES.has(task.phase));
  if (filter === "queued") return tasks.filter((task) => task.phase === "queued");
  if (filter === "done") return tasks.filter((task) => DONE_PHASES.has(task.phase));
  return [...tasks];
}

function truncateLine(text: string, width: number): string {
  if (width <= 0) return "";
  if (text.length <= width) return text;
  if (width === 1) return text.slice(0, 1);
  return `${text.slice(0, width - 1)}…`;
}

/** Format the persistent footer status text in human-first terms. */
export function formatStatusFooter(tasks: readonly TaskRow[], openCards: readonly CardRow[]): string {
  const activeCount = tasks.filter((task) => ACTIVE_PHASES.has(task.phase)).length;
  const queuedCount = tasks.filter((task) => task.phase === "queued").length;
  const openCount = openCards.filter((card) => card.status === "open").length;

  const parts: string[] = [];
  if (openCount > 0) parts.push(`${openCount} ${openCount === 1 ? "card" : "cards"} waiting`);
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
  ctx: Pick<ExtensionContext, "ui" | "hasUI">,
  dataSource: FactoryDataSource,
  options: TaskBoardOptions = {},
): Promise<TaskBoardAction> {
  if (!ctx.hasUI) {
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

  let visible = filterTasks(tasks, filter);
  if (visible.length === 0 && options.initialState?.filter === undefined && tasks.length > 0) {
    filter = "all";
    visible = filterTasks(tasks, filter);
  }

  let selectedIndex = 0;
  if (options.initialState?.selectedTaskKey) {
    const idx = visible.findIndex((task) => task.key === options.initialState!.selectedTaskKey);
    if (idx >= 0) selectedIndex = idx;
  }

  const currentTask = (): TaskRow | null => visible[selectedIndex] ?? null;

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
    (tui, _theme, _keybindings, done) => {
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
        visible = filterTasks(tasks, filter);
        selectedIndex = Math.min(selectedIndex, Math.max(0, visible.length - 1));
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
        if (visible.length === 0) return;
        selectedIndex = (selectedIndex + delta + visible.length) % visible.length;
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
            visible = filterTasks(tasks, filter);
            selectedIndex = Math.min(selectedIndex, Math.max(0, visible.length - 1));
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

      const resolveViewportHeight = (): number => {
        if (options.maxHeight !== undefined) return Math.max(8, options.maxHeight);
        const terminalRows = (tui as { terminal?: { rows?: number } }).terminal?.rows;
        if (typeof terminalRows === "number" && terminalRows > 0) {
          return Math.max(8, terminalRows - 4);
        }
        return 20;
      };

      const buildDetailLines = (selected: TaskRow, safeWidth: number): string[] => {
        const lines: string[] = [];
        lines.push("─".repeat(Math.min(safeWidth, 80)));
        lines.push(truncateLine(`Task ${selected.key}: ${selected.title}`, safeWidth));
        if (detail !== null && detail.task.key === selected.key) {
          lines.push(truncateLine(`Stage ${detail.task.stage_index + 1}/${detail.pipeline.stages.length}: ${detail.stage.label} (round ${detail.task.round})`, safeWidth));
          if (detail.task.branch) {
            lines.push(truncateLine(`Branch: ${detail.task.branch}`, safeWidth));
          }
          const taskOpenCards = detail.cards.filter((card) => card.status === "open");
          if (taskOpenCards.length > 0) {
            lines.push("Open cards:");
            for (const card of taskOpenCards) {
              lines.push(truncateLine(`  • ${card.id}: ${card.question}`, safeWidth));
            }
          }
          if (detail.runs.length > 0) {
            lines.push("Gate runs:");
            for (const run of detail.runs.slice(-3)) {
              lines.push(truncateLine(`  • Round ${run.round} (${run.commit_sha.slice(0, 8)}): ${run.status}`, safeWidth));
            }
          }
        } else {
          lines.push(truncateLine(`Phase: ${selected.phase} (round ${selected.round})`, safeWidth));
        }
        const events = dataSource.recentEvents(selected.key).slice(-3);
        if (events.length > 0) {
          lines.push("Recent events:");
          for (const ev of events) {
            lines.push(truncateLine(`  • [${ev.kind}] ${ev.body}`, safeWidth));
          }
        }
        return lines;
      };

      return {
        render(width: number): string[] {
          const safeWidth = Math.max(20, width);
          const viewportHeight = resolveViewportHeight();
          const lines: string[] = [];
          const tabs = FILTER_ORDER.map((tab) => (tab === filter ? `[${tab.toUpperCase()}]` : tab)).join("  ");
          lines.push(truncateLine(`Factory Board  ${tabs}  (${openCards.length} open ${openCards.length === 1 ? "card" : "cards"})`, safeWidth));
          lines.push("─".repeat(Math.min(safeWidth, 80)));

          const footerLines: string[] = [];
          if (statusMessage !== "") {
            footerLines.push(truncateLine(statusMessage, safeWidth));
          }
          footerLines.push("─".repeat(Math.min(safeWidth, 80)));
          footerLines.push(
            truncateLine(
              detailOpen
                ? "j/k: select  J/K or [/]: scroll details  1-4/Tab: filter  Enter: details  c: card  s: swap  q: close"
                : "j/k: select  1-4/Tab: filter  Enter: details  c: answer card  s: swap model  r: refresh  q: close",
              safeWidth,
            ),
          );

          const selected = currentTask();
          let detailLines: string[] = [];
          maxDetailScroll = 0;
          if (detailOpen && selected !== null) {
            const rawDetail = buildDetailLines(selected, safeWidth);
            const maxDetailBudget = Math.max(4, Math.floor((viewportHeight - lines.length - footerLines.length) / 2));
            if (rawDetail.length > maxDetailBudget) {
              const divider = rawDetail[0]!;
              const body = rawDetail.slice(1);
              const bodyWindow = Math.max(1, maxDetailBudget - 2);
              maxDetailScroll = Math.max(0, body.length - bodyWindow);
              if (detailScrollOffset > maxDetailScroll) detailScrollOffset = maxDetailScroll;
              const end = Math.min(body.length, detailScrollOffset + bodyWindow);
              detailLines = [
                divider,
                ...body.slice(detailScrollOffset, end),
                truncateLine(`Details ${detailScrollOffset + 1}–${end} of ${body.length} (J/K or [/]: scroll)`, safeWidth),
              ];
            } else {
              detailScrollOffset = 0;
              detailLines = rawDetail;
            }
          }

          const availableForList = Math.max(1, viewportHeight - lines.length - detailLines.length - footerLines.length);

          if (visible.length === 0) {
            lines.push(truncateLine(`No ${filter} tasks.`, safeWidth));
          } else {
            const needsScrollIndicator = visible.length > availableForList;
            const listWindowSize = needsScrollIndicator ? Math.max(1, availableForList - 1) : availableForList;

            if (selectedIndex < scrollOffset) {
              scrollOffset = selectedIndex;
            } else if (selectedIndex >= scrollOffset + listWindowSize) {
              scrollOffset = selectedIndex - listWindowSize + 1;
            }
            const maxOffset = Math.max(0, visible.length - listWindowSize);
            if (scrollOffset > maxOffset) scrollOffset = maxOffset;

            const windowEnd = Math.min(visible.length, scrollOffset + listWindowSize);
            for (let i = scrollOffset; i < windowEnd; i += 1) {
              const task = visible[i]!;
              const marker = i === selectedIndex ? ">" : " ";
              const taskCards = openCards.filter((card) => card.task_key === task.key).length;
              const cardBadge = taskCards > 0 ? ` · ${taskCards} card${taskCards === 1 ? "" : "s"}` : "";
              lines.push(truncateLine(`${marker} ${task.key} [${task.phase}] ${task.title}${cardBadge}`, safeWidth));
            }
            if (needsScrollIndicator) {
              lines.push(truncateLine(`Showing ${scrollOffset + 1}–${windowEnd} of ${visible.length} tasks`, safeWidth));
            }
          }

          lines.push(...detailLines);
          lines.push(...footerLines);
          return lines;
        },
        handleInput(data: string): void {
          if (data === "q" || data === "\x1b") {
            finish({ action: "close" });
            return;
          }
          if (data === "j" || data === "\x1b[B") {
            moveSelection(1);
            return;
          }
          if (data === "k" || data === "\x1b[A") {
            moveSelection(-1);
            return;
          }
          if (data === "J" || data === "]" || data === "\x1b[6~") {
            scrollDetails(1);
            return;
          }
          if (data === "K" || data === "[" || data === "\x1b[5~") {
            scrollDetails(-1);
            return;
          }
          if (data === "1") {
            setFilter("active");
            return;
          }
          if (data === "2") {
            setFilter("queued");
            return;
          }
          if (data === "3") {
            setFilter("done");
            return;
          }
          if (data === "4") {
            setFilter("all");
            return;
          }
          if (data === "\t") {
            const next = FILTER_ORDER[(FILTER_ORDER.indexOf(filter) + 1) % FILTER_ORDER.length]!;
            setFilter(next);
            return;
          }
          if (data === "\r" || data === "\n") {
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
          if (data === "c") {
            finish({ action: "answer-card", taskKey: currentTask()?.key ?? null });
            return;
          }
          if (data === "s") {
            finish({ action: "swap-thread", taskKey: currentTask()?.key ?? null });
            return;
          }
          if (data === "r") {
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
  options: { cardId?: string; taskKey?: string } = {},
): Promise<string | null> {
  if (!ctx.hasUI) {
    ctx.ui.notify("Interactive card modal requires an interactive Pi TUI session. Use /factory decide <card> <option>.", "warning");
    return null;
  }

  const openCards = await dataSource.listCards({
    ...(options.taskKey === undefined ? {} : { taskKey: options.taskKey }),
    status: "open",
  });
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
    const labels = openCards.map((card) => `${card.task_key}: ${card.question} [${card.id}]`);
    const picked = await ctx.ui.select("Select an open Factory card to answer", labels);
    if (picked === undefined) return null;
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
  const chosenLabel = await ctx.ui.select(`${selectedCard.task_key}: ${selectedCard.question}`, optionLabels);
  if (chosenLabel === undefined) return null;
  const optionIndex = optionLabels.indexOf(chosenLabel);
  const chosenOption = optionIndex >= 0 ? cardOptions[optionIndex] : undefined;
  if (chosenOption === undefined) return null;

  const note = await ctx.ui.input("Optional note for the worker (Enter to skip, Esc to cancel)", "");
  if (note === undefined) return null;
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
  options: { taskKey?: string } = {},
): Promise<string | null> {
  if (!ctx.hasUI) {
    ctx.ui.notify("Interactive swap picker requires an interactive Pi TUI session. Use /factory swap-thread.", "warning");
    return null;
  }

  const tasks = await dataSource.listTasks();
  const activeTasks = tasks.filter((task) => ACTIVE_PHASES.has(task.phase) && task.worker_thread_id !== null);
  let targetKey = options.taskKey;

  if (targetKey === undefined) {
    if (activeTasks.length === 0) {
      ctx.ui.notify("No active tasks with a running worker thread to swap.", "info");
      return null;
    }
    if (activeTasks.length === 1) {
      targetKey = activeTasks[0]!.key;
    } else {
      const taskLabels = activeTasks.map((task) => `${task.key} [${task.phase}] ${task.title}`);
      const pickedTask = await ctx.ui.select("Select a task to swap onto another model", taskLabels);
      if (pickedTask === undefined) return null;
      const idx = taskLabels.indexOf(pickedTask);
      targetKey = idx >= 0 ? activeTasks[idx]!.key : undefined;
    }
  }
  if (targetKey === undefined) return null;

  const providers = await dataSource.listProviders();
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
  const pickedModel = await ctx.ui.select(`Swap ${targetKey} to which model?`, choiceLabels);
  if (pickedModel === undefined) return null;
  const choiceIndex = choiceLabels.indexOf(pickedModel);
  const chosen = choiceIndex >= 0 ? modelChoices[choiceIndex] : undefined;
  if (chosen === undefined) return null;

  const reasonInput = await ctx.ui.input(`Reason for swapping ${targetKey} to ${chosen.providerId}/${chosen.modelId}`, "Swapped from Pi TUI");
  if (reasonInput === undefined) return null;
  const reason = reasonInput.trim() || "Swapped from Pi TUI";

  try {
    const text = await dataSource.swapThread({
      task: targetKey,
      provider: chosen.providerId,
      model: chosen.modelId,
      reason,
    });
    ctx.ui.notify(text, "info");
    return text;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(message, "error");
    return null;
  }
}
