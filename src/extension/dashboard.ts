// Full-viewport 3-pane BB-style Factory workspace in pi-tui (`/factory dashboard`, `/factory board`, `/factory ui`).
// Responsive layout:
// - Wide (>= 130 cols): 3 panes side by side (Left Sidebar | Center Today/Work/Agents | Right Live Thread Console)
// - Medium (96-129 cols): 2 panes (Left Sidebar | Center Workspace, with `t` toggling Thread Console)
// - Narrow (< 96 cols, including 80x24): single switchable pane (`b` sidebar, `1`/`2`/`3` center tabs, `t` thread) + 2-line help bar
// - Zoom (`z`): full-screen Pi-like Live Thread Console (`z` or `Esc` pops back to the previous pane focus)
import type { ExtensionContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  isKeyRelease,
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type OverlayHandle,
} from "@earendil-works/pi-tui";
import { cardHolderLabel } from "../engine/delegation.js";
import type { AgentThreadSummary, TaskDetail } from "../engine/engine.js";
import type { CardRow, ProjectDelegateRow, ProjectPersonNoteRow, ProjectRow, TaskRow } from "../store/store.js";
import { AgentSubscriptionManager } from "./agent-subscriptions.js";
import { LiveThreadConsole, toSwapRole, type ActiveCardBanner } from "./thread-console.js";
import type { ThreadViewerDataSource } from "./thread-viewer.js";
import { collectTicketLinks, renderTicketView } from "./ticket-view.js";
import {
  createModalFrame,
  FULL_VIEWPORT_OVERLAY_OPTIONS,
  isInteractiveTui,
  PANEL_BG,
  resolveFullViewportHeight,
  sanitizeInline,
  sanitizeMultiline,
  SELECTED_BG,
  truncateLine,
} from "./tui-frame.js";
import {
  filterTaskTree,
  openCardAnswerModal,
  openSwapThreadPicker,
  orderTaskTree,
  type DashboardMeta,
  type FactoryDataSource,
} from "./tui.js";
import { parseCardOptions, type FactoryUiState, type TaskBoardFilter } from "./watch.js";

export type DashboardTab = "today" | "work" | "agents";
export type DashboardPane = "sidebar" | "center" | "thread";
export type DashboardLayoutMode = "wide" | "medium" | "narrow";

export interface DashboardLayout {
  mode: DashboardLayoutMode;
  sidebarWidth: number;
  centerWidth: number;
  threadWidth: number;
}

export type DashboardAction = { action: "close" };

export interface DashboardOptions {
  initialState?: Partial<Pick<FactoryUiState, "filter" | "selectedTaskKey" | "detailOpen">>;
  onStateChange?: (patch: Partial<Pick<FactoryUiState, "filter" | "selectedTaskKey" | "detailOpen">>) => void;
  /** Optional initial center tab (default "today"). */
  initialTab?: DashboardTab;
  /** Optional maximum overlay height in terminal rows (defaults to full terminal rows or 24). */
  maxHeight?: number;
  /** Optional clock for deterministic relative time rendering in tests. */
  now?: () => number;
  /** Optional hook to register a disposer for session_shutdown cleanup. */
  onRegisterDispose?: (dispose: () => void) => () => void;
}

const ACTIVE_PHASES = new Set(["shaping", "building", "gating", "merging"]);
const FILTER_ORDER: readonly TaskBoardFilter[] = ["active", "queued", "done", "all"];

/** Whether an open card is currently held by the human (or marked person-only). */
export function isHumanCard(card: CardRow): boolean {
  return card.status === "open" && (card.holder_kind === "human" || card.person_only === 1);
}

/** Whether a task is actively running right now (active phase and not paused). */
function isRunningTask(task: TaskRow): boolean {
  return ACTIVE_PHASES.has(task.phase) && task.paused === 0;
}

/** Resolve the human-readable current stage label for a task from its pipeline JSON. */
function resolveTaskStageLabel(task: TaskRow): string {
  try {
    const parsed = JSON.parse(task.pipeline_json) as { stages?: Array<{ label?: unknown }> };
    const label = parsed?.stages?.[task.stage_index]?.label;
    if (typeof label === "string" && label.trim().length > 0) return label.trim();
  } catch {
    // Fall back to phase when pipeline_json cannot be parsed.
  }
  return task.phase;
}

/** Compute responsive pane widths from terminal columns. Sum of visible panes always equals `width`. */
export function resolveDashboardLayout(width: number): DashboardLayout {
  const safeWidth = Math.max(1, Math.floor(width));
  if (safeWidth >= 130) {
    const sidebarWidth = 28;
    const threadWidth = Math.min(54, Math.max(44, Math.floor(safeWidth * 0.34)));
    const centerWidth = Math.max(20, safeWidth - sidebarWidth - threadWidth);
    return { mode: "wide", sidebarWidth, centerWidth, threadWidth };
  }
  if (safeWidth >= 96) {
    const sidebarWidth = 26;
    const mainWidth = Math.max(20, safeWidth - sidebarWidth);
    return { mode: "medium", sidebarWidth, centerWidth: mainWidth, threadWidth: mainWidth };
  }
  return { mode: "narrow", sidebarWidth: safeWidth, centerWidth: safeWidth, threadWidth: safeWidth };
}

/** Format a human-friendly relative time delta (e.g. `just now`, `4m ago`, `2h ago`, `3d ago`). */
export function formatRelativeTime(timestampMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function formatCompactElapsed(timestampMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function taskGlyph(task: TaskRow): { glyph: string; color: ThemeColor } {
  if (task.paused === 1) return { glyph: "⏸", color: "warning" };
  if (task.phase === "building") return { glyph: "●", color: "accent" };
  if (task.phase === "shaping" || task.phase === "gating" || task.phase === "merging") {
    return { glyph: "◐", color: "warning" };
  }
  if (task.phase === "done") return { glyph: "✓", color: "success" };
  if (task.phase === "cancelled") return { glyph: "✕", color: "error" };
  return { glyph: "○", color: "muted" };
}

type SidebarItem =
  | { kind: "project"; projectId: string; delegate: ProjectDelegateRow | null; taskCount: number }
  | { kind: "task"; projectId: string; task: TaskRow; depth: number };

type TodayItem =
  | { kind: "card"; card: CardRow }
  | { kind: "note"; note: ProjectPersonNoteRow }
  | { kind: "running"; task: TaskRow };

function buildSidebarItems(
  projects: readonly ProjectRow[],
  delegates: readonly ProjectDelegateRow[],
  tasks: readonly TaskRow[],
): SidebarItem[] {
  const projectIds = new Set<string>(projects.map((p) => p.id));
  for (const t of tasks) projectIds.add(t.project_id);
  for (const d of delegates) projectIds.add(d.project_id);

  const delegateByProject = new Map(delegates.map((d) => [d.project_id, d]));
  const items: SidebarItem[] = [];
  for (const projectId of [...projectIds].sort()) {
    const projTasks = tasks.filter((t) => t.project_id === projectId);
    items.push({
      kind: "project",
      projectId,
      delegate: delegateByProject.get(projectId) ?? null,
      taskCount: projTasks.length,
    });
    for (const entry of orderTaskTree(projTasks)) {
      items.push({ kind: "task", projectId, task: entry.task, depth: entry.depth });
    }
  }
  return items;
}

function primaryThreadForTask(task: TaskRow | null): string | null {
  if (task === null) return null;
  if (task.worker_thread_id) return task.worker_thread_id;
  if (task.orchestrator_thread_id) return task.orchestrator_thread_id;
  if (task.lead_thread_id) return task.lead_thread_id;
  return null;
}

async function fetchDashboardMeta(dataSource: FactoryDataSource): Promise<DashboardMeta> {
  if (typeof dataSource.loadDashboardMeta === "function") {
    return dataSource.loadDashboardMeta();
  }
  return { projects: [], delegates: [], notes: [], threads: [], taskActivityStarts: {} };
}

/** Quick prompt to create a new Factory task without leaving the workspace. */
export async function openNewTaskPrompt(
  ctx: Pick<ExtensionContext, "ui" | "hasUI">,
  dataSource: FactoryDataSource,
  options: { defaultProject?: string | null; projects?: readonly ProjectRow[]; signal?: AbortSignal } = {},
): Promise<string | null> {
  if (!ctx.hasUI) {
    ctx.ui.notify("Quick task creation requires an interactive Pi TUI session. Use /factory create-task.", "warning");
    return null;
  }
  if (typeof dataSource.createTask !== "function") {
    ctx.ui.notify("Task creation is unavailable in this session.", "warning");
    return null;
  }
  const dialogOpts = options.signal ? { signal: options.signal } : undefined;
  if (options.signal?.aborted) return null;

  const projects = options.projects ?? (await fetchDashboardMeta(dataSource)).projects;
  if (options.signal?.aborted) return null;
  let project = options.defaultProject ?? null;
  if (project === null) {
    if (projects.length === 1) {
      project = projects[0]!.id;
    } else if (projects.length > 1) {
      const picked = await ctx.ui.select(
        "Select project for new task",
        projects.map((p) => p.id),
        dialogOpts,
      );
      if (options.signal?.aborted || picked === undefined) return null;
      project = picked;
    } else {
      const entered = await ctx.ui.input("Project id for new task", "", dialogOpts);
      if (options.signal?.aborted || entered === undefined || entered.trim() === "") return null;
      project = entered.trim();
    }
  }

  const title = await ctx.ui.input(`New task title (${project})`, "", dialogOpts);
  if (options.signal?.aborted || title === undefined || title.trim() === "") return null;

  const brief = await ctx.ui.input(`Task brief for "${title.trim()}" (required, Esc to cancel)`, "", dialogOpts);
  if (options.signal?.aborted || brief === undefined || brief.trim() === "") {
    if (!options.signal?.aborted && brief !== undefined) ctx.ui.notify("Task brief is required; cancelled.", "warning");
    return null;
  }

  try {
    const text = await dataSource.createTask({
      project,
      title: title.trim(),
      brief: brief.trim(),
    });
    if (!options.signal?.aborted) ctx.ui.notify(text, "info");
    return text;
  } catch (error) {
    if (!options.signal?.aborted) ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    return null;
  }
}

/** Quick prompt to create a new Factory ticket without leaving the workspace. */
export async function openNewTicketPrompt(
  ctx: Pick<ExtensionContext, "ui" | "hasUI">,
  dataSource: FactoryDataSource,
  options: { defaultProject?: string | null; projects?: readonly ProjectRow[]; signal?: AbortSignal } = {},
): Promise<string | null> {
  if (!ctx.hasUI) {
    ctx.ui.notify("Quick ticket creation requires an interactive Pi TUI session. Use /factory create-ticket.", "warning");
    return null;
  }
  if (typeof dataSource.createTicket !== "function") {
    ctx.ui.notify("Ticket creation is unavailable in this session.", "warning");
    return null;
  }
  const dialogOpts = options.signal ? { signal: options.signal } : undefined;
  if (options.signal?.aborted) return null;

  const projects = options.projects ?? (await fetchDashboardMeta(dataSource)).projects;
  if (options.signal?.aborted) return null;
  let project = options.defaultProject ?? null;
  if (project === null) {
    if (projects.length === 1) {
      project = projects[0]!.id;
    } else if (projects.length > 1) {
      const picked = await ctx.ui.select(
        "Select project for new ticket",
        projects.map((p) => p.id),
        dialogOpts,
      );
      if (options.signal?.aborted || picked === undefined) return null;
      project = picked;
    } else {
      const entered = await ctx.ui.input("Project id for new ticket", "", dialogOpts);
      if (options.signal?.aborted || entered === undefined || entered.trim() === "") return null;
      project = entered.trim();
    }
  }

  const request = await ctx.ui.input(`New ticket request for ${project} (required, Esc to cancel)`, "", dialogOpts);
  if (options.signal?.aborted || request === undefined || request.trim() === "") {
    if (!options.signal?.aborted && request !== undefined) ctx.ui.notify("Ticket request is required; cancelled.", "warning");
    return null;
  }

  try {
    const text = await dataSource.createTicket({
      project,
      request: request.trim(),
    });
    if (!options.signal?.aborted) ctx.ui.notify(text, "info");
    return text;
  } catch (error) {
    if (!options.signal?.aborted) ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    return null;
  }
}

function toThreadDataSource(ds: FactoryDataSource): ThreadViewerDataSource {
  return {
    getTask: ds.getTask.bind(ds),
    readThreadTranscript:
      typeof ds.readThreadTranscript === "function"
        ? ds.readThreadTranscript.bind(ds)
        : async (threadId) => {
            throw new Error(`Thread transcript unavailable for ${threadId}.`);
          },
    ...(typeof ds.subscribeThread === "function" ? { subscribeThread: ds.subscribeThread.bind(ds) } : {}),
    steerTask:
      typeof ds.steerTask === "function"
        ? ds.steerTask.bind(ds)
        : async () => {
            throw new Error("Steer is unavailable in this session.");
          },
    messageOrchestrator:
      typeof ds.messageOrchestrator === "function"
        ? ds.messageOrchestrator.bind(ds)
        : async () => {
            throw new Error("Message is unavailable in this session.");
          },
    tellThread:
      typeof ds.tellThread === "function"
        ? ds.tellThread.bind(ds)
        : async () => {
            throw new Error("Tell is unavailable in this session.");
          },
  };
}

function computeScrollWindow(total: number, budget: number, focusRow: number): { start: number; end: number } {
  if (budget <= 0 || total <= 0) return { start: 0, end: 0 };
  if (total <= budget) return { start: 0, end: total };
  const clampedFocus = Math.max(0, Math.min(total - 1, focusRow));
  const half = Math.floor(budget / 2);
  const start = Math.max(0, Math.min(clampedFocus - half, total - budget));
  return { start, end: Math.min(total, start + budget) };
}

/**
 * Open the full-viewport 3-pane BB-style Factory workspace overlay via `ctx.ui.custom()`.
 */
export async function openFactoryDashboard(
  ctx: Pick<ExtensionContext, "ui" | "hasUI"> & { mode?: ExtensionContext["mode"] },
  dataSource: FactoryDataSource,
  options: DashboardOptions = {},
): Promise<DashboardAction> {
  if (!isInteractiveTui(ctx)) {
    ctx.ui.notify("Interactive Factory workspace requires an interactive Pi TUI session.", "warning");
    return { action: "close" };
  }

  const nowFn = options.now ?? Date.now;
  let closed = false;
  let doneRef: ((value: DashboardAction) => void) | null = null;
  let requestRenderRef: (() => void) | null = null;
  let overlayHandle: OverlayHandle | null = null;
  let unsubEvents: (() => void) | null = null;
  let modalBusy = false;
  let activeModalAbort: AbortController | null = null;
  let pendingModalPromise: Promise<void> | null = null;

  const abortActiveModal = () => {
    const ctrl = activeModalAbort;
    activeModalAbort = null;
    ctrl?.abort();
  };

  const agentSubManager = new AgentSubscriptionManager(
    typeof dataSource.subscribeThread === "function" ? dataSource.subscribeThread.bind(dataSource) : undefined,
    () => requestRenderRef?.(),
  );

  const threadConsole = new LiveThreadConsole(toThreadDataSource(dataSource), () => {
    requestRenderRef?.();
  });

  const cleanup = () => {
    if (closed) return;
    closed = true;
    abortActiveModal();
    agentSubManager.dispose();
    threadConsole.dispose();
    if (unsubEvents !== null) {
      try {
        unsubEvents();
      } catch {
        // Ignore event unsubscribe errors.
      }
      unsubEvents = null;
    }
    const done = doneRef;
    doneRef = null;
    requestRenderRef = null;
    overlayHandle = null;
    done?.({ action: "close" });
  };

  // Register external session_shutdown disposer BEFORE any await.
  const unregisterExternalDispose = options.onRegisterDispose?.(() => {
    cleanup();
  });

  let tasks: TaskRow[] = [];
  let openCards: CardRow[] = [];
  let projects: ProjectRow[] = [];
  let delegates: ProjectDelegateRow[] = [];
  let personNotes: ProjectPersonNoteRow[] = [];
  let serverThreads: AgentThreadSummary[] = [];
  let taskActivityStarts: Record<string, number> = {};

  try {
    const [initTasks, initCards, initMeta] = await Promise.all([
      dataSource.listTasks(),
      dataSource.listCards({ status: "open" }),
      fetchDashboardMeta(dataSource),
    ]);
    if (closed) return { action: "close" };

    tasks = initTasks;
    openCards = initCards;
    projects = initMeta.projects;
    delegates = initMeta.delegates;
    personNotes = initMeta.notes;
    serverThreads = initMeta.threads;
    taskActivityStarts = initMeta.taskActivityStarts ?? {};

    const loadedDetails = new Map<string, TaskDetail>();

    // Navigation & UI state
    let activeTab: DashboardTab = options.initialTab ?? "today";
    let focusedPane: DashboardPane = "center";
    let focusBeforeZoom: DashboardPane = "center";
    let zoomed = false;
    let mediumThreadOpen = false;
    let lastLayoutMode: DashboardLayoutMode = "wide";
    const isMediumThreadVisible = (): boolean => mediumThreadOpen || focusedPane === "thread";

    let workFilter: TaskBoardFilter = options.initialState?.filter ?? "active";
    let workDetailOpen = options.initialState?.detailOpen ?? false;
    let activeTicketKey: string | null = null;
    let ticketScroll = 0;
    let ticketLinkIndex = 0;
    let scrollToSelectedLink = false;
    let lastTicketMaxScroll = 0;
    let lastTicketPageSize = 10;
    let selectedProjectId: string | null = null;
    let selectedTaskKey: string | null = options.initialState?.selectedTaskKey ?? tasks[0]?.key ?? null;
    let selectedBinding: {
      threadId: string;
      role: AgentThreadSummary["role"];
      taskKey: string | null;
      projectId: string | null;
      cardId?: string | null;
    } | null = null;

    let sidebarIndex = 0;
    let todayIndex = 0;
    let workIndex = 0;
    let agentsIndex = 0;
    let statusBanner = "";
    let refreshSeq = 0;
    let detailSeq = 0;

    if (workFilter === "active" && filterTaskTree(tasks, workFilter).length === 0 && tasks.length > 0) {
      workFilter = "all";
    }

    const scopedTasks = (): TaskRow[] =>
      selectedProjectId === null ? tasks : tasks.filter((t) => t.project_id === selectedProjectId);

    const scopedHumanCards = (): CardRow[] => {
      const humanCards = openCards.filter(isHumanCard);
      if (selectedProjectId === null) return humanCards;
      const keys = new Set(scopedTasks().map((t) => t.key));
      return humanCards.filter((c) => keys.has(c.task_key));
    };

    const scopedNotes = (): ProjectPersonNoteRow[] =>
      selectedProjectId === null ? personNotes : personNotes.filter((n) => n.project === selectedProjectId);

    const buildTodayItems = (): TodayItem[] => {
      const items: TodayItem[] = [];
      for (const card of scopedHumanCards()) items.push({ kind: "card", card });
      for (const note of scopedNotes()) items.push({ kind: "note", note });
      for (const task of scopedTasks().filter(isRunningTask)) {
        items.push({ kind: "running", task });
      }
      return items;
    };

    const currentAgentThreads = (): AgentThreadSummary[] => {
      const base = serverThreads.filter((t) => selectedProjectId === null || t.projectId === selectedProjectId);

      // Overlay live data ONLY from currently active, non-disconnected subscriptions (open console or live Agents tab).
      const activeSnap =
        !threadConsole.streamDisconnected &&
        threadConsole.snapshot !== null &&
        threadConsole.snapshot.threadId === threadConsole.threadId
          ? threadConsole.snapshot
          : null;

      return base.map((item) => {
        if (activeSnap !== null && item.threadId === activeSnap.threadId) {
          const model =
            activeSnap.providerId && activeSnap.model
              ? `${activeSnap.providerId}/${activeSnap.model}`
              : activeSnap.model ?? item.model;
          return {
            ...item,
            model,
            tokens: activeSnap.usage?.totalTokens ?? item.tokens,
            state: activeSnap.retired ? "retired" : activeSnap.live.state,
            activeTool: activeSnap.retired ? null : (activeSnap.live.activeTools[0]?.name ?? null),
          };
        }
        const live = agentSubManager.get(item.threadId);
        if (live !== undefined && !item.retired) {
          return {
            ...item,
            model: live.model ?? item.model,
            tokens: live.tokens ?? item.tokens,
            state: live.state,
            activeTool: live.activeTool,
          };
        }
        return item;
      });
    };

    const syncAgentSubscriptions = () => {
      if (closed || activeTab !== "agents") {
        agentSubManager.clear();
        return;
      }
      const desiredIds = new Set(
        currentAgentThreads()
          .filter((a) => !a.retired && a.threadId !== threadConsole.threadId)
          .map((a) => a.threadId),
      );
      agentSubManager.sync(desiredIds);
    };

    const reconcileActiveConsoleAfterRefresh = () => {
      if (selectedBinding?.cardId) {
        const stillOpen = openCards.some((c) => c.id === selectedBinding!.cardId && c.status === "open");
        if (!stillOpen) {
          selectedBinding = { ...selectedBinding, cardId: null };
        }
      }
      const snap = threadConsole.snapshot;
      if (snap === null || snap.retired) return;
      const viewedId = snap.threadId;
      const activeBinding = selectedBinding?.threadId === viewedId ? selectedBinding : null;
      const effectiveRole = activeBinding?.role ?? snap.role;
      const effectiveTaskKey = activeBinding ? activeBinding.taskKey : snap.taskKey;
      const effectiveProjectId = activeBinding?.projectId ?? selectedProjectId;

      // Delegate swap adoption: check the selected project's current delegate binding directly
      // (the old delegate disappears from project_delegates rather than being marked retired).
      if (effectiveRole === "delegate" && effectiveProjectId !== null) {
        const currentDel = delegates.find((d) => d.project_id === effectiveProjectId);
        if (currentDel && currentDel.thread_id !== viewedId) {
          selectedBinding = {
            threadId: currentDel.thread_id,
            role: "delegate",
            taskKey: null,
            projectId: effectiveProjectId,
          };
          void threadConsole.loadThread(currentDel.thread_id, selectedBinding);
          if (activeTab === "agents") syncAgentSubscriptions();
          return;
        }
        if (!currentDel) {
          threadConsole.markRetired(`Delegate for ${effectiveProjectId} was cleared (read-only).`);
          return;
        }
      }

      const matchingBindings = serverThreads.filter((t) => t.threadId === viewedId);
      const isNowRetired = matchingBindings.length > 0 && matchingBindings.every((t) => t.retired);

      let replacementId: string | null = null;
      if (effectiveTaskKey !== null) {
        const task = tasks.find((t) => t.key === effectiveTaskKey);
        if (effectiveRole === "worker" && task?.worker_thread_id && task.worker_thread_id !== viewedId) {
          replacementId = task.worker_thread_id;
        } else if (
          effectiveRole === "orchestrator" &&
          task?.orchestrator_thread_id &&
          task.orchestrator_thread_id !== viewedId
        ) {
          replacementId = task.orchestrator_thread_id;
        } else if (effectiveRole === "lead" && task?.lead_thread_id && task.lead_thread_id !== viewedId) {
          replacementId = task.lead_thread_id;
        } else if (isNowRetired) {
          const activeSameRole = serverThreads.find(
            (t) => t.taskKey === effectiveTaskKey && t.role === effectiveRole && !t.retired && t.threadId !== viewedId,
          );
          replacementId = activeSameRole?.threadId ?? null;
        }
      }

      if (replacementId !== null) {
        if (activeBinding) {
          selectedBinding = { ...activeBinding, threadId: replacementId };
        }
        void threadConsole.loadThread(replacementId, selectedBinding);
        if (activeTab === "agents") syncAgentSubscriptions();
      } else if (isNowRetired) {
        threadConsole.markRetired("Thread retired after swap (read-only).");
      }
    };

    const emitState = () => {
      options.onStateChange?.({
        filter: workFilter,
        selectedTaskKey,
        detailOpen: workDetailOpen,
      });
    };

    const loadDetailFor = (taskKey: string | null) => {
      if (!taskKey) return;
      const seq = ++detailSeq;
      void dataSource
        .getTask(taskKey)
        .then((detail) => {
          if (closed || seq !== detailSeq) return;
          loadedDetails.set(taskKey, detail);
          requestRenderRef?.();
        })
        .catch(() => undefined);
    };

    const syncWorkSelection = (taskKey: string | null) => {
      if (!taskKey) return;
      const visible = filterTaskTree(scopedTasks(), workFilter);
      const idx = visible.findIndex((entry) => entry.task.key === taskKey);
      if (idx >= 0) {
        workIndex = idx;
      } else {
        // Task is outside current filter; switch to "all" so Work stays synced with Sidebar selection.
        const allVisible = filterTaskTree(scopedTasks(), "all");
        const allIdx = allVisible.findIndex((entry) => entry.task.key === taskKey);
        if (allIdx >= 0) {
          workFilter = "all";
          workIndex = allIdx;
        }
      }
      if (workDetailOpen) loadDetailFor(taskKey);
    };

    const syncThreadForTask = (taskKey: string | null) => {
      const task = taskKey ? (tasks.find((t) => t.key === taskKey) ?? null) : null;
      const targetThread = primaryThreadForTask(task);
      selectedBinding =
        task !== null && targetThread !== null
          ? {
              threadId: targetThread,
              role:
                task.worker_thread_id === targetThread
                  ? "worker"
                  : task.orchestrator_thread_id === targetThread
                    ? "orchestrator"
                    : "lead",
              taskKey: task.key,
              projectId: task.project_id,
            }
          : null;
      // Explicitly clear console when selected task has no thread.
      void threadConsole.loadThread(targetThread, selectedBinding);
    };

    const resolveCardThreadBinding = (card: CardRow): typeof selectedBinding => {
      const task = tasks.find((t) => t.key === card.task_key) ?? null;
      const targetThreadId =
        card.thread_id ||
        card.holder_thread_id ||
        primaryThreadForTask(task) ||
        serverThreads.find((t) => t.taskKey === card.task_key && !t.retired)?.threadId ||
        serverThreads.find((t) => t.taskKey === card.task_key)?.threadId ||
        null;
      if (!targetThreadId) return null;

      let role: AgentThreadSummary["role"] = "worker";
      if (task?.worker_thread_id === targetThreadId) {
        role = "worker";
      } else if (task?.orchestrator_thread_id === targetThreadId) {
        role = "orchestrator";
      } else if (task?.lead_thread_id === targetThreadId) {
        role = "lead";
      } else {
        const matched =
          serverThreads.find((t) => t.threadId === targetThreadId && t.taskKey === card.task_key) ??
          serverThreads.find((t) => t.threadId === targetThreadId);
        if (matched) {
          role = matched.role;
        } else if (
          card.holder_thread_id === targetThreadId &&
          (card.holder_kind === "orchestrator" || card.holder_kind === "lead" || card.holder_kind === "delegate")
        ) {
          role = card.holder_kind;
        }
      }

      return {
        threadId: targetThreadId,
        role,
        taskKey: card.task_key,
        projectId: task?.project_id ?? null,
        cardId: card.id,
      };
    };

    const openTicketView = (taskKey: string) => {
      activeTicketKey = taskKey;
      selectedTaskKey = taskKey;
      ticketScroll = 0;
      ticketLinkIndex = 0;
      scrollToSelectedLink = false;
      focusedPane = "center";
      mediumThreadOpen = false;
      emitState();
      loadDetailFor(taskKey);
      syncWorkSelection(taskKey);
      syncThreadForTask(taskKey);
      requestRenderRef?.();
    };

    const closeTicketView = () => {
      activeTicketKey = null;
      ticketScroll = 0;
      ticketLinkIndex = 0;
      scrollToSelectedLink = false;
      requestRenderRef?.();
    };

    // Load initial thread into Right Thread Console with matching selectedBinding (project + role + task).
    const initialTask = selectedTaskKey ? (tasks.find((t) => t.key === selectedTaskKey) ?? tasks[0] ?? null) : (tasks[0] ?? null);
    const initialTaskThread = primaryThreadForTask(initialTask);
    if (initialTask !== null && initialTaskThread !== null) {
      selectedBinding = {
        threadId: initialTaskThread,
        role:
          initialTask.worker_thread_id === initialTaskThread
            ? "worker"
            : initialTask.orchestrator_thread_id === initialTaskThread
              ? "orchestrator"
              : "lead",
        taskKey: initialTask.key,
        projectId: initialTask.project_id,
      };
      await threadConsole.loadThread(initialTaskThread, selectedBinding);
    } else if (delegates.length > 0) {
      const initialDel = delegates[0]!;
      selectedBinding = {
        threadId: initialDel.thread_id,
        role: "delegate",
        taskKey: null,
        projectId: initialDel.project_id,
      };
      await threadConsole.loadThread(initialDel.thread_id, selectedBinding);
    }
    if (closed) return { action: "close" };

    if (workDetailOpen && selectedTaskKey) {
      loadDetailFor(selectedTaskKey);
    }
    if (activeTab === "agents") {
      syncAgentSubscriptions();
    }

    const refreshData = () => {
      if (closed) return;
      const seq = ++refreshSeq;
      statusBanner = "Refreshing...";
      requestRenderRef?.();
      void Promise.all([
        dataSource.listTasks(),
        dataSource.listCards({ status: "open" }),
        fetchDashboardMeta(dataSource),
      ])
        .then(([nextTasks, nextCards, nextMeta]) => {
          if (closed || seq !== refreshSeq) return;
          tasks = nextTasks;
          openCards = nextCards;
          projects = nextMeta.projects;
          delegates = nextMeta.delegates;
          personNotes = nextMeta.notes;
          serverThreads = nextMeta.threads;
          taskActivityStarts = nextMeta.taskActivityStarts ?? {};
          statusBanner = "";
          reconcileActiveConsoleAfterRefresh();
          if (activeTab === "agents") syncAgentSubscriptions();
          if (activeTicketKey) loadDetailFor(activeTicketKey);
          else if (workDetailOpen && selectedTaskKey) loadDetailFor(selectedTaskKey);
          requestRenderRef?.();
        })
        .catch((error) => {
          if (closed || seq !== refreshSeq) return;
          statusBanner = error instanceof Error ? error.message : String(error);
          requestRenderRef?.();
        });
    };

    // Register event subscription ONLY after checking `!closed` post-await.
    if (!closed && typeof dataSource.subscribeEvents === "function") {
      unsubEvents = dataSource.subscribeEvents(() => {
        if (!closed) refreshData();
      });
    }

    /**
     * Run an interactive dialog prompt (`ctx.ui.select` / `ctx.ui.input`) while temporarily hiding the
     * full-viewport overlay via `OverlayHandle.setHidden(true)` so Pi's base editor dialog is visible and
     * focused, passing an `AbortSignal` that aborts on `session_shutdown`, and restoring the overlay afterward.
     */
    const runInPlaceModal = (runner: (signal: AbortSignal) => Promise<unknown>) => {
      if (modalBusy || closed) return;
      modalBusy = true;
      const controller = new AbortController();
      activeModalAbort = controller;
      overlayHandle?.setHidden(true);
      const p: Promise<void> = runner(controller.signal)
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          if (activeModalAbort === controller) activeModalAbort = null;
          modalBusy = false;
          if (!closed) {
            overlayHandle?.setHidden(false);
            overlayHandle?.focus();
            refreshData();
            requestRenderRef?.();
          }
        });
      pendingModalPromise = p;
      void p.finally(() => {
        if (pendingModalPromise === p) pendingModalPromise = null;
      });
    };

    const togglePauseForTask = (taskKey: string | null) => {
      if (!taskKey) {
        threadConsole.setStatus("No task is bound to this thread.", "info");
        return;
      }
      const task = tasks.find((t) => t.key === taskKey);
      if (!task) return;
      const op = task.paused === 1 ? dataSource.resumeTask : dataSource.pauseTask;
      if (typeof op !== "function") {
        threadConsole.setStatus("Pause/resume is unavailable in this session.", "error");
        return;
      }
      const verb = task.paused === 1 ? "Resuming" : "Pausing";
      threadConsole.setStatus(`${verb} ${taskKey}...`, "info");
      void op({ key: taskKey })
        .then((confirmation) => {
          if (closed) return;
          task.paused = task.paused === 1 ? 0 : 1;
          threadConsole.setStatus(confirmation || `${task.paused === 1 ? "Paused" : "Resumed"} ${taskKey}.`, "success");
          refreshData();
        })
        .catch((error) => {
          if (closed) return;
          threadConsole.setStatus(error instanceof Error ? error.message : String(error), "error");
        });
    };

    const exitZoom = () => {
      zoomed = false;
      focusedPane = focusBeforeZoom;
      if (lastLayoutMode === "medium" && !mediumThreadOpen && focusedPane === "thread") {
        focusedPane = "center";
      }
      requestRenderRef?.();
    };

    await ctx.ui.custom<DashboardAction>(
      (tui, rawTheme, _keybindings, done) => {
        doneRef = done;
        if (closed) done({ action: "close" });

        requestRenderRef = () => {
          if (!closed && typeof (tui as { requestRender?: () => void }).requestRender === "function") {
            (tui as { requestRender: () => void }).requestRender();
          }
        };

        const renderSidebarPane = (width: number, height: number, focused: boolean): string[] => {
          const frame = createModalFrame(rawTheme, { focused });
          const { theme } = frame;
          const innerWidth = width >= 5 ? width - 4 : Math.max(1, width - 2);
          const items = buildSidebarItems(projects, delegates, tasks);
          if (items.length > 0) sidebarIndex = Math.max(0, Math.min(sidebarIndex, items.length - 1));

          const lines: string[] = [frame.buildTopBorder(width, "Projects")];
          const bodyBudget = Math.max(0, height - 2);
          const nowMs = nowFn();

          if (items.length === 0) {
            if (bodyBudget > 0) {
              lines.push(frame.buildBoxRow(theme.fg("muted", truncateLine("No projects yet.", innerWidth)), width));
            }
          } else {
            const { start, end } = computeScrollWindow(items.length, bodyBudget, sidebarIndex);
            for (let i = start; i < end; i += 1) {
              const item = items[i]!;
              const isSelected = i === sidebarIndex;
              const rowBg = isSelected ? SELECTED_BG : PANEL_BG;
              const pointer = isSelected ? "▸" : " ";

              if (item.kind === "project") {
                const delText =
                  item.delegate !== null
                    ? `● del ${formatCompactElapsed(item.delegate.updated_at, nowMs)}`
                    : "○ no del";
                const delStyled =
                  item.delegate !== null ? theme.fg("success", delText) : theme.fg("dim", delText);
                const leftPlain = `${pointer}▾ ${sanitizeInline(item.projectId)}`;
                const leftBudget = Math.max(4, innerWidth - visibleWidth(delText) - 1);
                const leftClipped = truncateLine(leftPlain, leftBudget);
                const pad = " ".repeat(Math.max(1, innerWidth - visibleWidth(leftClipped) - visibleWidth(delText)));
                const rowText =
                  (isSelected ? theme.bold(theme.fg("accent", leftClipped)) : theme.bold(theme.fg("text", leftClipped))) +
                  pad +
                  delStyled;
                lines.push(frame.buildBoxRow(rowText, width, rowBg));
              } else {
                const { glyph, color } = taskGlyph(item.task);
                const indent = " ".repeat(Math.min(6, 1 + item.depth * 2));
                const chip = `${pointer}${indent}${glyph} ${sanitizeInline(item.task.key)}`;
                const remaining = innerWidth - visibleWidth(chip) - 1;
                const titlePart = remaining >= 4 ? ` ${truncateLine(sanitizeInline(item.task.title), remaining)}` : "";
                const styled =
                  theme.fg(color, `${pointer}${indent}${glyph} `) +
                  (isSelected
                    ? theme.bold(theme.fg("accent", sanitizeInline(item.task.key)))
                    : theme.fg("text", sanitizeInline(item.task.key))) +
                  (titlePart ? theme.fg("muted", titlePart) : "");
                lines.push(frame.buildBoxRow(styled, width, rowBg));
              }
            }
          }

          while (lines.length < height - 1) lines.push(frame.buildBoxRow("", width));
          lines.push(frame.buildBottomBorder(width));
          return lines.slice(0, height);
        };

        const renderCenterPane = (width: number, height: number, focused: boolean): string[] => {
          if (activeTicketKey !== null) {
            const key = activeTicketKey;
            const detail = loadedDetails.get(key);
            const task = tasks.find((t) => t.key === key) ?? detail?.task ?? null;
            const tabLabel = activeTab === "today" ? "Today" : activeTab === "work" ? "Work" : "Agents";
            const rendered = renderTicketView({
              width,
              height,
              focused,
              rawTheme,
              taskKey: key,
              task,
              detail,
              allTasks: tasks,
              openCards,
              recentEvents: dataSource.recentEvents(key),
              tabLabel,
              statusBanner,
              nowMs: nowFn(),
              ticketScroll,
              ticketLinkIndex,
              scrollToSelectedLink,
              taskGlyph,
              resolveTaskStageLabel,
              formatRelativeTime,
            });
            ticketScroll = rendered.ticketScroll;
            ticketLinkIndex = rendered.ticketLinkIndex;
            lastTicketMaxScroll = rendered.maxScroll;
            lastTicketPageSize = rendered.pageSize;
            scrollToSelectedLink = false;
            return rendered.lines;
          }
          const frame = createModalFrame(rawTheme, { focused });
          const { theme } = frame;
          const innerWidth = width >= 5 ? width - 4 : Math.max(1, width - 2);
          const nowMs = nowFn();

          const humanOpenCards = scopedHumanCards();
          const runningTasks = scopedTasks().filter(isRunningTask);
          const titlePlain = selectedProjectId ? `Factory · ${sanitizeInline(selectedProjectId)}` : "Factory";
          const runningBadgePlain = `● ${runningTasks.length} running`;
          const runningBadge = {
            plain: runningBadgePlain,
            styled:
              runningTasks.length > 0
                ? theme.bold(theme.fg("accent", runningBadgePlain))
                : theme.fg("muted", runningBadgePlain),
          };

          const lines: string[] = [frame.buildTopBorder(width, titlePlain, runningBadge)];

          if (height >= 5) {
            const heroPlain =
              humanOpenCards.length === 0
                ? "✓ Nothing needs you"
                : humanOpenCards.length === 1
                  ? "! 1 card needs you"
                  : `! ${humanOpenCards.length} cards need you`;
            const heroStyled =
              humanOpenCards.length === 0
                ? theme.bold(theme.fg("success", heroPlain))
                : theme.bold(theme.fg("warning", heroPlain));
            const actionsWide = "[+ New task (n)] [+ New ticket (N)]";
            const actionsShort = "[+n] [+N]";
            const actions =
              visibleWidth(heroPlain) + 2 + visibleWidth(actionsWide) <= innerWidth
                ? actionsWide
                : visibleWidth(heroPlain) + 2 + visibleWidth(actionsShort) <= innerWidth
                  ? actionsShort
                  : "";
            if (actions !== "") {
              const gap = " ".repeat(Math.max(1, innerWidth - visibleWidth(heroPlain) - visibleWidth(actions)));
              lines.push(frame.buildBoxRow(heroStyled + gap + theme.fg("accent", actions), width));
            } else {
              lines.push(frame.buildBoxRow(heroStyled, width));
            }
          }

          if (height >= 6) {
            const tabs: { id: DashboardTab; label: string }[] = [
              { id: "today", label: "1:Today" },
              { id: "work", label: "2:Work" },
              { id: "agents", label: "3:Agents" },
            ];
            const tabRow = tabs
              .map((t) =>
                t.id === activeTab
                  ? theme.bold(theme.fg("accent", `[${t.label}]`))
                  : theme.fg("muted", ` ${t.label} `),
              )
              .join(" ");
            lines.push(frame.buildBoxRow(tabRow, width));
            lines.push(frame.buildDivider(width, statusBanner || undefined));
          }

          const bodyBudget = Math.max(0, height - lines.length - 1);

          if (activeTab === "today") {
            const bodyRows: { text: string; bg?: typeof PANEL_BG | typeof SELECTED_BG }[] = [];
            const todayItems = buildTodayItems();
            if (todayItems.length > 0) todayIndex = Math.max(0, Math.min(todayIndex, todayItems.length - 1));
            const cards = todayItems.filter((i): i is { kind: "card"; card: CardRow } => i.kind === "card");
            const notes = todayItems.filter((i): i is { kind: "note"; note: ProjectPersonNoteRow } => i.kind === "note");
            const running = todayItems.filter((i): i is { kind: "running"; task: TaskRow } => i.kind === "running");

            let flatIdx = 0;
            let focusRow = 0;

            bodyRows.push({
              text: theme.bold(theme.fg(cards.length > 0 ? "warning" : "muted", `Needs you (${cards.length})`)),
            });
            if (cards.length === 0) {
              bodyRows.push({ text: theme.fg("dim", "  All clear — no open cards waiting on you.") });
            } else {
              for (const { card } of cards) {
                const isSelected = flatIdx === todayIndex;
                if (isSelected) focusRow = bodyRows.length;
                flatIdx += 1;
                const rowBg = isSelected ? SELECTED_BG : PANEL_BG;
                const pointer = isSelected ? "▸" : " ";
                const holder = cardHolderLabel(card);
                const opts = parseCardOptions(card.options_json);
                const optPreview = opts.map((o) => `[${sanitizeInline(o.label)}]`).join(" ");
                const head = `${pointer} ${sanitizeInline(card.task_key)} (${holder}): ${sanitizeInline(card.question)}`;
                bodyRows.push({
                  text: isSelected ? theme.bold(theme.fg("warning", head)) : theme.fg("text", head),
                  bg: rowBg,
                });
                if (optPreview !== "") {
                  bodyRows.push({
                    text: theme.fg("accent", truncateLine(`    ${optPreview}  (Enter: thread · c: answer)`, innerWidth)),
                    bg: rowBg,
                  });
                }
              }
            }

            bodyRows.push({ text: "" });
            bodyRows.push({
              text: theme.bold(theme.fg("accent", `From delegates (${notes.length})`)),
            });
            if (notes.length === 0) {
              bodyRows.push({ text: theme.fg("dim", "  No delegate status notes yet.") });
            } else {
              for (const { note } of notes) {
                const isSelected = flatIdx === todayIndex;
                if (isSelected) focusRow = bodyRows.length;
                flatIdx += 1;
                const rowBg = isSelected ? SELECTED_BG : PANEL_BG;
                const pointer = isSelected ? "▸" : " ";
                const rel = formatRelativeTime(note.updated_at, nowMs);
                const header = `${pointer} ${sanitizeInline(note.project)} · ${sanitizeInline(note.author_label)} · ${rel}`;
                bodyRows.push({
                  text: isSelected ? theme.bold(theme.fg("accent", header)) : theme.fg("muted", header),
                  bg: rowBg,
                });
                const wrappedBody = wrapTextWithAnsi(sanitizeMultiline(note.body), Math.max(8, innerWidth - 4));
                for (const bLine of wrappedBody.slice(0, 3)) {
                  bodyRows.push({ text: theme.fg("text", `    ${bLine}`), bg: rowBg });
                }
              }
            }

            bodyRows.push({ text: "" });
            bodyRows.push({
              text: theme.bold(theme.fg("success", `Running now (${running.length})`)),
            });
            if (running.length === 0) {
              bodyRows.push({ text: theme.fg("dim", "  No active tasks running right now.") });
            } else {
              for (const { task } of running) {
                const isSelected = flatIdx === todayIndex;
                if (isSelected) focusRow = bodyRows.length;
                flatIdx += 1;
                const rowBg = isSelected ? SELECTED_BG : PANEL_BG;
                const pointer = isSelected ? "▸" : " ";
                const { glyph, color } = taskGlyph(task);
                const stageLabel = resolveTaskStageLabel(task);
                const startedAt = taskActivityStarts[task.key] ?? task.created_at;
                const elapsed = formatCompactElapsed(startedAt, nowMs);
                const line = `${pointer} ${glyph} ${sanitizeInline(task.key)} [${sanitizeInline(stageLabel)}] ${sanitizeInline(task.title)} · ${elapsed}`;
                bodyRows.push({
                  text: isSelected
                    ? theme.bold(theme.fg("accent", line))
                    : theme.fg(color, `${pointer} ${glyph} `) + theme.fg("text", line.slice(4)),
                  bg: rowBg,
                });
              }
            }

            const { start, end } = computeScrollWindow(bodyRows.length, bodyBudget, focusRow);
            for (let i = start; i < end; i += 1) {
              const row = bodyRows[i]!;
              lines.push(frame.buildBoxRow(row.text, width, row.bg ?? PANEL_BG));
            }
          } else if (activeTab === "work") {
            const visible = filterTaskTree(scopedTasks(), workFilter);
            if (visible.length > 0) workIndex = Math.max(0, Math.min(workIndex, visible.length - 1));
            const filterBar = FILTER_ORDER.map((f) => {
              const count = filterTaskTree(scopedTasks(), f).length;
              const label = `${f}(${count})`;
              return f === workFilter ? theme.bold(theme.fg("accent", `[${label}]`)) : theme.fg("muted", label);
            }).join(" ");

            if (bodyBudget > 0) {
              lines.push(frame.buildBoxRow(`${filterBar}  ${theme.fg("dim", "(f/Tab: filter)")}`, width));
            }
            const remainingBudget = Math.max(0, bodyBudget - 1);

            const selectedTask = visible[workIndex]?.task ?? null;
            const detailRows: string[] = [];
            if (workDetailOpen && selectedTask !== null) {
              detailRows.push(theme.fg("borderMuted", "─".repeat(Math.max(1, innerWidth))));
              detailRows.push(
                theme.bold(theme.fg("accent", `Details: ${sanitizeInline(selectedTask.key)} — ${sanitizeInline(selectedTask.title)}`)),
              );
              const detail = loadedDetails.get(selectedTask.key);
              if (detail) {
                detailRows.push(
                  theme.fg(
                    "text",
                    `Stage ${detail.task.stage_index + 1}/${detail.pipeline.stages.length}: ${sanitizeInline(detail.stage.label)} (round ${detail.task.round})`,
                  ),
                );
                if (detail.task.branch) {
                  detailRows.push(theme.fg("muted", `Branch: ${sanitizeInline(detail.task.branch)}`));
                }
                if (detail.task.request) {
                  detailRows.push(theme.fg("muted", `Request: ${sanitizeInline(detail.task.request)}`));
                }
                const detailCards = detail.cards.filter((c) => c.status === "open");
                if (detailCards.length > 0) {
                  detailRows.push(
                    theme.fg("warning", `Open cards (${detailCards.length}): ${sanitizeInline(detailCards[0]!.question)}`),
                  );
                }
                if (detail.runs.length > 0) {
                  const lastRun = detail.runs[detail.runs.length - 1]!;
                  detailRows.push(theme.fg("muted", `Last gate run: round ${lastRun.round} (${lastRun.status})`));
                }
              } else {
                detailRows.push(theme.fg("muted", "Loading task details..."));
              }
            }

            // Pin Work details at the bottom so a long task list never hides expanded details.
            const reservedDetail = detailRows.length > 0 ? Math.min(detailRows.length, Math.max(3, Math.floor(remainingBudget / 2))) : 0;
            const listBudget = Math.max(0, remainingBudget - reservedDetail);

            if (visible.length === 0) {
              if (listBudget > 0) {
                lines.push(frame.buildBoxRow(theme.fg("muted", `No ${workFilter} tasks.`), width));
              }
            } else {
              const { start, end } = computeScrollWindow(visible.length, listBudget, workIndex);
              for (let i = start; i < end; i += 1) {
                const { task, depth } = visible[i]!;
                const isSelected = i === workIndex;
                const rowBg = isSelected ? SELECTED_BG : PANEL_BG;
                const pointer = isSelected ? "▸" : " ";
                const indent = depth > 0 ? `${"  ".repeat(Math.min(3, depth - 1))}└─ ` : "";
                const { glyph, color } = taskGlyph(task);
                const taskCards = openCards.filter((c) => c.task_key === task.key && c.status === "open").length;
                const cardBadge = taskCards > 0 ? ` [${taskCards} card${taskCards === 1 ? "" : "s"}]` : "";
                const pausedBadge = task.paused === 1 ? " [paused]" : "";
                const prefix = `${pointer} ${indent}${glyph} `;
                const rowPlain = `${prefix}${sanitizeInline(task.key)} [${task.phase}${pausedBadge}] ${sanitizeInline(task.title)}${cardBadge}`;
                lines.push(
                  frame.buildBoxRow(
                    isSelected
                      ? theme.bold(theme.fg("accent", rowPlain))
                      : theme.fg(color, prefix) + theme.fg("text", rowPlain.slice(prefix.length)),
                    width,
                    rowBg,
                  ),
                );
              }
            }

            for (const dRow of detailRows.slice(0, reservedDetail)) {
              lines.push(frame.buildBoxRow(dRow, width));
            }
          } else {
            // Tab 3: Agents
            const agents = currentAgentThreads();
            if (agents.length > 0) agentsIndex = Math.max(0, Math.min(agentsIndex, agents.length - 1));
            if (bodyBudget > 0) {
              lines.push(
                frame.buildBoxRow(
                  theme.bold(theme.fg("accent", `Agent threads (${agents.length})  Enter: open in Thread Console`)),
                  width,
                ),
              );
            }
            const listBudget = Math.max(0, bodyBudget - 1);
            if (agents.length === 0) {
              if (listBudget > 0) {
                lines.push(frame.buildBoxRow(theme.fg("dim", "  No active or idle agent threads."), width));
              }
            } else {
              const agentRows: { text: string; bg: typeof PANEL_BG | typeof SELECTED_BG }[] = [];
              let focusRow = 0;
              for (let i = 0; i < agents.length; i += 1) {
                const ag = agents[i]!;
                const isSelected = i === agentsIndex;
                if (isSelected) focusRow = agentRows.length;
                const rowBg = isSelected ? SELECTED_BG : PANEL_BG;
                const pointer = isSelected ? "▸" : " ";
                const glyph = ag.state === "active" ? "●" : ag.state === "retired" ? "✕" : "○";
                const stateColor: ThemeColor =
                  ag.state === "active" ? "accent" : ag.state === "retired" ? "warning" : "muted";
                const head = `${pointer} ${glyph} [${ag.role}] ${sanitizeInline(ag.targetLabel)} #${sanitizeInline(ag.threadId)} (${ag.state})`;
                agentRows.push({
                  text: isSelected
                    ? theme.bold(theme.fg("accent", head))
                    : theme.fg(stateColor, `${pointer} ${glyph} `) + theme.fg("text", head.slice(4)),
                  bg: rowBg,
                });
                const metaParts: string[] = [];
                if (ag.model) metaParts.push(sanitizeInline(ag.model));
                if (ag.tokens !== null) metaParts.push(`${ag.tokens.toLocaleString("en-US")} tok`);
                if (ag.activeTool) metaParts.push(`⚙ ${sanitizeInline(ag.activeTool)}`);
                if (metaParts.length > 0) {
                  agentRows.push({
                    text: theme.fg("muted", truncateLine(`    ${metaParts.join(" · ")}`, innerWidth)),
                    bg: rowBg,
                  });
                }
              }
              const { start, end } = computeScrollWindow(agentRows.length, listBudget, focusRow);
              for (let i = start; i < end; i += 1) {
                const row = agentRows[i]!;
                lines.push(frame.buildBoxRow(row.text, width, row.bg));
              }
            }
          }

          while (lines.length < height - 1) lines.push(frame.buildBoxRow("", width));
          lines.push(frame.buildBottomBorder(width));
          return lines.slice(0, height);
        };

        const renderHelpBar = (safeWidth: number, mode: DashboardLayoutMode): string[] => {
          const frame = createModalFrame(rawTheme, { focused: false });
          const { theme } = frame;
          const paintBar = (text: string): string => {
            const fitted = truncateToWidth(text, safeWidth, "…", true);
            return frame.paintBg(PANEL_BG, theme.fg("muted", fitted));
          };

          if (focusedPane === "center" && activeTicketKey !== null) {
            if (mode === "narrow") {
              return [
                paintBar(" j/k scroll · Tab link · Enter jump · b sidebar"),
                paintBar(" t thread · c card · s swap · p pause · q close"),
              ];
            }
            return [
              paintBar(
                mode === "wide"
                  ? " j/k scroll · Tab link · Enter jump · c card · s swap · p pause · z zoom · q close"
                  : " j/k scroll · Tab link · Enter jump · t thread · c card · s swap · q close",
              ),
            ];
          }

          if (focusedPane === "thread") {
            if (mode === "narrow") {
              return [
                paintBar(" i reply · j/k scroll · o tools · b sidebar · t center"),
                paintBar(" c card · s swap · p pause · z zoom · q close"),
              ];
            }
            return [
              paintBar(
                mode === "wide"
                  ? " h/l pane · i reply · j/k scroll · o tools · c card · s swap · p pause · z zoom · q close"
                  : " h/l pane · i reply · j/k scroll · o tools · t back · c card · z zoom · q close",
              ),
            ];
          }

          if (focusedPane === "sidebar") {
            if (mode === "narrow") {
              return [
                paintBar(" j/k move · Enter open · b center · t thread · z zoom"),
                paintBar(" c card · s swap · p pause · q close"),
              ];
            }
            return [
              paintBar(
                mode === "wide"
                  ? " h/l pane · j/k move · Enter open · c card · s swap · p pause · z zoom · q close"
                  : " h/l pane · j/k move · Enter open · t thread · c card · z zoom · q close",
              ),
            ];
          }

          if (mode === "narrow") {
            return [
              paintBar(" j/k move · Enter open · b sidebar · t thread · z zoom"),
              paintBar(" c card · s swap · p pause · q close"),
            ];
          }
          return [
            paintBar(
              mode === "wide"
                ? " h/l pane · j/k move · Enter open · c card · s swap · p pause · z zoom · q close"
                : " h/l pane · j/k move · Enter open · t thread · c card · s swap · z zoom · q close",
            ),
          ];
        };

        const resolveCenterTaskKey = (): string | null => {
          if (activeTicketKey !== null) return activeTicketKey;
          if (activeTab === "today") {
            const items = buildTodayItems();
            const item = items[todayIndex];
            if (item?.kind === "card") return item.card.task_key;
            if (item?.kind === "running") return item.task.key;
          }
          if (activeTab === "work") {
            const visible = filterTaskTree(scopedTasks(), workFilter);
            const entry = visible[workIndex];
            if (entry) return entry.task.key;
          }
          if (activeTab === "agents") {
            const agents = currentAgentThreads();
            const ag = agents[agentsIndex];
            if (ag?.taskKey) return ag.taskKey;
          }
          return selectedTaskKey ?? tasks[0]?.key ?? null;
        };

        const handleThreadConsoleAction = (tcAction: ReturnType<LiveThreadConsole["handleInput"]>) => {
          const activeBinding =
            selectedBinding !== null && selectedBinding.threadId === threadConsole.threadId ? selectedBinding : null;
          if (tcAction.type === "toggle-zoom") {
            if (zoomed) {
              exitZoom();
            } else {
              focusBeforeZoom = focusedPane;
              zoomed = true;
              focusedPane = "thread";
              requestRenderRef?.();
            }
          } else if (tcAction.type === "answer-card") {
            const boundTaskKey = activeBinding ? activeBinding.taskKey : tcAction.taskKey;
            if (!boundTaskKey) {
              threadConsole.setStatus("No task is bound to this thread.", "info");
              return;
            }
            const boundCardId =
              activeBinding?.cardId &&
              openCards.some(
                (c) => c.id === activeBinding.cardId && c.task_key === boundTaskKey && c.status === "open",
              )
                ? activeBinding.cardId
                : undefined;
            runInPlaceModal((signal) =>
              openCardAnswerModal(ctx, dataSource, {
                taskKey: boundTaskKey,
                ...(boundCardId ? { cardId: boundCardId } : {}),
                signal,
              }),
            );
          } else if (tcAction.type === "swap-thread") {
            const swapRole = activeBinding ? toSwapRole(activeBinding.role) : tcAction.role;
            const boundTaskKey = activeBinding ? activeBinding.taskKey : tcAction.taskKey;
            const boundProjectId = activeBinding?.projectId ?? undefined;
            runInPlaceModal((signal) =>
              openSwapThreadPicker(ctx, dataSource, {
                threadId: tcAction.threadId,
                ...(boundTaskKey ? { taskKey: boundTaskKey } : {}),
                ...(boundProjectId ? { projectId: boundProjectId } : {}),
                ...(swapRole ? { role: swapRole } : {}),
                signal,
              }),
            );
          } else if (tcAction.type === "toggle-pause") {
            const boundTaskKey = activeBinding ? activeBinding.taskKey : tcAction.taskKey;
            togglePauseForTask(boundTaskKey);
          }
        };

        return {
          render(width: number): string[] {
            const safeWidth = Math.max(1, Math.floor(width));
            const totalHeight = resolveFullViewportHeight(tui, options.maxHeight);
            const layout = resolveDashboardLayout(safeWidth);
            lastLayoutMode = layout.mode;

            const currentThreadTaskKey =
              selectedBinding && selectedBinding.threadId === threadConsole.threadId
                ? selectedBinding.taskKey
                : (threadConsole.snapshot?.taskKey ?? null);
            const currentThreadTask = currentThreadTaskKey
              ? (tasks.find((t) => t.key === currentThreadTaskKey) ?? null)
              : null;
            const threadOpenCards = currentThreadTaskKey
              ? openCards.filter((c) => c.task_key === currentThreadTaskKey && c.status === "open").length
              : 0;
            const boundOpenCard =
              selectedBinding?.cardId && selectedBinding.threadId === threadConsole.threadId
                ? (openCards.find((c) => c.id === selectedBinding!.cardId && c.status === "open") ?? null)
                : null;
            const activeCardBanner: ActiveCardBanner | null = boundOpenCard
              ? {
                  taskKey: boundOpenCard.task_key,
                  question: boundOpenCard.question,
                  options: parseCardOptions(boundOpenCard.options_json).map((o) => o.label),
                }
              : null;

            if (zoomed) {
              return threadConsole.renderPane(safeWidth, totalHeight, rawTheme, {
                focused: true,
                zoomed: true,
                taskPaused: currentThreadTask?.paused === 1,
                openCardCount: threadOpenCards,
                activeCard: activeCardBanner,
              });
            }

            const helpLines = renderHelpBar(safeWidth, layout.mode);
            const paneHeight = Math.max(3, totalHeight - helpLines.length);

            if (layout.mode === "wide") {
              const left = renderSidebarPane(layout.sidebarWidth, paneHeight, focusedPane === "sidebar");
              const center = renderCenterPane(layout.centerWidth, paneHeight, focusedPane === "center");
              const right = threadConsole.renderPane(layout.threadWidth, paneHeight, rawTheme, {
                focused: focusedPane === "thread",
                zoomed: false,
                taskPaused: currentThreadTask?.paused === 1,
                openCardCount: threadOpenCards,
                activeCard: activeCardBanner,
              });
              const combined: string[] = [];
              for (let i = 0; i < paneHeight; i += 1) {
                combined.push((left[i] ?? "") + (center[i] ?? "") + (right[i] ?? ""));
              }
              return [...combined, ...helpLines].slice(0, totalHeight);
            }

            if (layout.mode === "medium") {
              const left = renderSidebarPane(layout.sidebarWidth, paneHeight, focusedPane === "sidebar");
              const right = isMediumThreadVisible()
                ? threadConsole.renderPane(layout.threadWidth, paneHeight, rawTheme, {
                    focused: focusedPane === "thread",
                    zoomed: false,
                    taskPaused: currentThreadTask?.paused === 1,
                    openCardCount: threadOpenCards,
                    activeCard: activeCardBanner,
                  })
                : renderCenterPane(layout.centerWidth, paneHeight, focusedPane === "center");
              const combined: string[] = [];
              for (let i = 0; i < paneHeight; i += 1) {
                combined.push((left[i] ?? "") + (right[i] ?? ""));
              }
              return [...combined, ...helpLines].slice(0, totalHeight);
            }

            const pane =
              focusedPane === "sidebar"
                ? renderSidebarPane(safeWidth, paneHeight, true)
                : focusedPane === "thread"
                  ? threadConsole.renderPane(safeWidth, paneHeight, rawTheme, {
                      focused: true,
                      zoomed: false,
                      taskPaused: currentThreadTask?.paused === 1,
                      openCardCount: threadOpenCards,
                      activeCard: activeCardBanner,
                    })
                  : renderCenterPane(safeWidth, paneHeight, true);
            return [...pane, ...helpLines].slice(0, totalHeight);
          },

          handleInput(data: string): void {
            if (closed || modalBusy || isKeyRelease(data)) return;

            // When Thread Console is in composer input mode, forward all keys directly to it.
            if ((focusedPane === "thread" || zoomed) && threadConsole.inputMode) {
              threadConsole.handleInput(data);
              requestRenderRef?.();
              return;
            }

            // Zoomed Thread Console browse mode
            if (zoomed) {
              if (matchesKey(data, Key.escape) || matchesKey(data, "z")) {
                exitZoom();
                return;
              }
              if (matchesKey(data, "q")) {
                cleanup();
                return;
              }
              handleThreadConsoleAction(threadConsole.handleInput(data));
              return;
            }

            // Return from Ticket View to the previous Center tab without closing the dashboard
            if (
              focusedPane === "center" &&
              activeTicketKey !== null &&
              (matchesKey(data, Key.escape) || matchesKey(data, Key.backspace) || data === "\x7f" || data === "\b")
            ) {
              closeTicketView();
              return;
            }

            // Global close
            if (matchesKey(data, Key.escape) || matchesKey(data, "q")) {
              cleanup();
              return;
            }

            // Full-screen zoom toggle (preserving previous pane focus)
            if (matchesKey(data, "z")) {
              focusBeforeZoom = focusedPane;
              zoomed = true;
              focusedPane = "thread";
              requestRenderRef?.();
              return;
            }

            // Pane focus switching: h/l or Ctrl+Left/Ctrl+Right
            if (matchesKey(data, "h") || matchesKey(data, Key.ctrl("left"))) {
              if (focusedPane === "thread") {
                focusedPane = lastLayoutMode === "medium" && isMediumThreadVisible() ? "sidebar" : "center";
              } else if (focusedPane === "center") {
                focusedPane = "sidebar";
              }
              requestRenderRef?.();
              return;
            }
            if (matchesKey(data, "l") || matchesKey(data, Key.ctrl("right"))) {
              if (focusedPane === "sidebar") {
                focusedPane = lastLayoutMode === "medium" && isMediumThreadVisible() ? "thread" : "center";
              } else if (focusedPane === "center") {
                focusedPane = "thread";
                if (lastLayoutMode === "medium") mediumThreadOpen = true;
              }
              requestRenderRef?.();
              return;
            }

            if (matchesKey(data, "b")) {
              focusedPane = focusedPane === "sidebar" ? "center" : "sidebar";
              requestRenderRef?.();
              return;
            }
            if (matchesKey(data, "t")) {
              if (lastLayoutMode === "medium") {
                const nextOpen = !isMediumThreadVisible();
                mediumThreadOpen = nextOpen;
                focusedPane = nextOpen ? "thread" : "center";
              } else if (lastLayoutMode === "narrow") {
                focusedPane = focusedPane === "thread" ? "center" : "thread";
              } else {
                focusedPane = "thread";
              }
              requestRenderRef?.();
              return;
            }

            if (matchesKey(data, "1")) {
              activeTicketKey = null;
              ticketScroll = 0;
              ticketLinkIndex = 0;
              activeTab = "today";
              focusedPane = "center";
              mediumThreadOpen = false;
              agentSubManager.clear();
              emitState();
              requestRenderRef?.();
              return;
            }
            if (matchesKey(data, "2")) {
              activeTicketKey = null;
              ticketScroll = 0;
              ticketLinkIndex = 0;
              activeTab = "work";
              focusedPane = "center";
              mediumThreadOpen = false;
              agentSubManager.clear();
              emitState();
              requestRenderRef?.();
              return;
            }
            if (matchesKey(data, "3")) {
              activeTicketKey = null;
              ticketScroll = 0;
              ticketLinkIndex = 0;
              activeTab = "agents";
              focusedPane = "center";
              mediumThreadOpen = false;
              syncAgentSubscriptions();
              emitState();
              requestRenderRef?.();
              return;
            }

            // In-place quick creation flows (overlay temporarily hidden so Pi dialog is visible!)
            if (matchesKey(data, "n")) {
              const defaultProject = selectedProjectId ?? projects[0]?.id ?? tasks[0]?.project_id ?? null;
              runInPlaceModal((signal) => openNewTaskPrompt(ctx, dataSource, { defaultProject, projects, signal }));
              return;
            }
            if (matchesKey(data, Key.shift("n"))) {
              const defaultProject = selectedProjectId ?? projects[0]?.id ?? tasks[0]?.project_id ?? null;
              runInPlaceModal((signal) => openNewTicketPrompt(ctx, dataSource, { defaultProject, projects, signal }));
              return;
            }

            if (matchesKey(data, "r")) {
              refreshData();
              return;
            }

            // Thread Console focused
            if (focusedPane === "thread") {
              handleThreadConsoleAction(threadConsole.handleInput(data));
              return;
            }

            // Global action shortcuts from Sidebar or Center (in-place modals!)
            if (matchesKey(data, "c")) {
              if (activeTicketKey === null && activeTab === "today") {
                const items = buildTodayItems();
                const current = items[todayIndex];
                if (current?.kind === "card") {
                  runInPlaceModal((signal) =>
                    openCardAnswerModal(ctx, dataSource, {
                      taskKey: current.card.task_key,
                      cardId: current.card.id,
                      signal,
                    }),
                  );
                  return;
                }
              }
              const key = resolveCenterTaskKey();
              runInPlaceModal((signal) => openCardAnswerModal(ctx, dataSource, { ...(key ? { taskKey: key } : {}), signal }));
              return;
            }
            if (matchesKey(data, "s")) {
              if (activeTab === "agents") {
                const agents = currentAgentThreads();
                const ag = agents[agentsIndex];
                if (ag) {
                  const swapRole = toSwapRole(ag.role);
                  runInPlaceModal((signal) =>
                    openSwapThreadPicker(ctx, dataSource, {
                      threadId: ag.threadId,
                      ...(ag.taskKey ? { taskKey: ag.taskKey } : {}),
                      ...(ag.projectId ? { projectId: ag.projectId } : {}),
                      ...(swapRole ? { role: swapRole } : {}),
                      signal,
                    }),
                  );
                  return;
                }
              }
              const key = resolveCenterTaskKey();
              runInPlaceModal((signal) => openSwapThreadPicker(ctx, dataSource, { ...(key ? { taskKey: key } : {}), signal }));
              return;
            }
            if (matchesKey(data, "p")) {
              togglePauseForTask(resolveCenterTaskKey());
              return;
            }
            if (matchesKey(data, "o")) {
              threadConsole.handleInput("o");
              return;
            }

            // Sidebar navigation
            if (focusedPane === "sidebar") {
              const items = buildSidebarItems(projects, delegates, tasks);
              if (items.length === 0) return;
              const applySidebarSelection = () => {
                const item = items[sidebarIndex];
                if (!item) return;
                if (item.kind === "project") {
                  selectedProjectId = item.projectId;
                  selectedTaskKey = null;
                  selectedBinding = item.delegate
                    ? {
                        threadId: item.delegate.thread_id,
                        role: "delegate",
                        taskKey: null,
                        projectId: item.projectId,
                      }
                    : null;
                  void threadConsole.loadThread(item.delegate?.thread_id ?? null, selectedBinding);
                } else {
                  selectedProjectId = item.projectId;
                  selectedTaskKey = item.task.key;
                  emitState();
                  syncWorkSelection(item.task.key);
                  syncThreadForTask(item.task.key);
                  if (activeTicketKey !== null) {
                    activeTicketKey = item.task.key;
                    ticketScroll = 0;
                    ticketLinkIndex = 0;
                    loadDetailFor(item.task.key);
                  }
                }
                if (activeTab === "agents") syncAgentSubscriptions();
                requestRenderRef?.();
              };
              if (matchesKey(data, "j") || matchesKey(data, Key.down)) {
                sidebarIndex = (sidebarIndex + 1) % items.length;
                applySidebarSelection();
                return;
              }
              if (matchesKey(data, "k") || matchesKey(data, Key.up)) {
                sidebarIndex = (sidebarIndex - 1 + items.length) % items.length;
                applySidebarSelection();
                return;
              }
              if (matchesKey(data, Key.enter) || data === "\n") {
                const item = items[sidebarIndex];
                if (item?.kind === "task") {
                  selectedProjectId = item.projectId;
                  openTicketView(item.task.key);
                } else {
                  applySidebarSelection();
                  activeTicketKey = null;
                  ticketScroll = 0;
                  ticketLinkIndex = 0;
                  focusedPane = "center";
                  requestRenderRef?.();
                }
                return;
              }
              return;
            }

            // Center pane: Ticket Detail View navigation
            if (activeTicketKey !== null) {
              if (matchesKey(data, "j") || matchesKey(data, Key.down)) {
                ticketScroll = Math.min(lastTicketMaxScroll, ticketScroll + 1);
                requestRenderRef?.();
                return;
              }
              if (matchesKey(data, "k") || matchesKey(data, Key.up)) {
                ticketScroll = Math.max(0, ticketScroll - 1);
                requestRenderRef?.();
                return;
              }
              if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl("d"))) {
                ticketScroll = Math.min(lastTicketMaxScroll, ticketScroll + lastTicketPageSize);
                requestRenderRef?.();
                return;
              }
              if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl("u"))) {
                ticketScroll = Math.max(0, ticketScroll - lastTicketPageSize);
                requestRenderRef?.();
                return;
              }
              if (matchesKey(data, "g")) {
                ticketScroll = 0;
                requestRenderRef?.();
                return;
              }
              if (matchesKey(data, Key.shift("g"))) {
                ticketScroll = lastTicketMaxScroll;
                requestRenderRef?.();
                return;
              }
              const currentTask = tasks.find((t) => t.key === activeTicketKey) ?? loadedDetails.get(activeTicketKey)?.task ?? null;
              const links = currentTask ? collectTicketLinks(currentTask, loadedDetails.get(activeTicketKey), tasks) : [];
              if (links.length > 0 && matchesKey(data, Key.tab)) {
                ticketLinkIndex = (ticketLinkIndex + 1) % links.length;
                scrollToSelectedLink = true;
                requestRenderRef?.();
                return;
              }
              if (links.length > 0 && matchesKey(data, Key.shift("tab"))) {
                ticketLinkIndex = (ticketLinkIndex - 1 + links.length) % links.length;
                scrollToSelectedLink = true;
                requestRenderRef?.();
                return;
              }
              if (links.length > 0 && (matchesKey(data, Key.enter) || data === "\n")) {
                const target = links[Math.max(0, Math.min(ticketLinkIndex, links.length - 1))];
                if (target) {
                  openTicketView(target.key);
                }
                return;
              }
              return;
            }

            // Center pane navigation
            if (activeTab === "today") {
              const items = buildTodayItems();
              if (items.length === 0) return;
              const syncTodayItem = () => {
                const current = items[todayIndex];
                if (current?.kind === "running") {
                  selectedTaskKey = current.task.key;
                  syncWorkSelection(current.task.key);
                  syncThreadForTask(current.task.key);
                } else if (current?.kind === "card") {
                  selectedTaskKey = current.card.task_key;
                  syncWorkSelection(current.card.task_key);
                  const binding = resolveCardThreadBinding(current.card);
                  selectedBinding = binding;
                  void threadConsole.loadThread(binding?.threadId ?? null, binding);
                } else if (current?.kind === "note") {
                  selectedBinding = current.note.author_thread_id
                    ? {
                        threadId: current.note.author_thread_id,
                        role: "delegate",
                        taskKey: null,
                        projectId: current.note.project,
                        cardId: null,
                      }
                    : null;
                  void threadConsole.loadThread(current.note.author_thread_id, selectedBinding);
                }
              };
              if (matchesKey(data, "j") || matchesKey(data, Key.down)) {
                todayIndex = (todayIndex + 1) % items.length;
                syncTodayItem();
                requestRenderRef?.();
                return;
              }
              if (matchesKey(data, "k") || matchesKey(data, Key.up)) {
                todayIndex = (todayIndex - 1 + items.length) % items.length;
                syncTodayItem();
                requestRenderRef?.();
                return;
              }
              if (matchesKey(data, Key.enter) || data === "\n") {
                const current = items[todayIndex];
                if (current?.kind === "card") {
                  selectedTaskKey = current.card.task_key;
                  syncWorkSelection(current.card.task_key);
                  const binding = resolveCardThreadBinding(current.card);
                  if (binding !== null) {
                    selectedBinding = binding;
                    void threadConsole.loadThread(binding.threadId, binding);
                    focusedPane = "thread";
                    if (lastLayoutMode === "medium") mediumThreadOpen = true;
                    requestRenderRef?.();
                  } else {
                    openTicketView(current.card.task_key);
                  }
                  return;
                }
                if (current?.kind === "running") {
                  openTicketView(current.task.key);
                  return;
                }
                if (current?.kind === "note" && current.note.author_thread_id) {
                  selectedBinding = {
                    threadId: current.note.author_thread_id,
                    role: "delegate",
                    taskKey: null,
                    projectId: current.note.project,
                  };
                  void threadConsole.loadThread(current.note.author_thread_id, selectedBinding);
                  focusedPane = "thread";
                  if (lastLayoutMode === "medium") mediumThreadOpen = true;
                  requestRenderRef?.();
                  return;
                }
              }
              return;
            }

            if (activeTab === "work") {
              if (matchesKey(data, "f") || matchesKey(data, Key.tab)) {
                workFilter = FILTER_ORDER[(FILTER_ORDER.indexOf(workFilter) + 1) % FILTER_ORDER.length]!;
                workIndex = 0;
                const nextVisible = filterTaskTree(scopedTasks(), workFilter);
                selectedTaskKey = nextVisible[0]?.task.key ?? null;
                emitState();
                if (workDetailOpen && selectedTaskKey) loadDetailFor(selectedTaskKey);
                syncThreadForTask(selectedTaskKey);
                requestRenderRef?.();
                return;
              }
              const visible = filterTaskTree(scopedTasks(), workFilter);
              if (visible.length === 0) return;
              if (matchesKey(data, "j") || matchesKey(data, Key.down)) {
                workIndex = (workIndex + 1) % visible.length;
                selectedTaskKey = visible[workIndex]!.task.key;
                emitState();
                if (workDetailOpen) loadDetailFor(selectedTaskKey);
                syncThreadForTask(selectedTaskKey);
                requestRenderRef?.();
                return;
              }
              if (matchesKey(data, "k") || matchesKey(data, Key.up)) {
                workIndex = (workIndex - 1 + visible.length) % visible.length;
                selectedTaskKey = visible[workIndex]!.task.key;
                emitState();
                if (workDetailOpen) loadDetailFor(selectedTaskKey);
                syncThreadForTask(selectedTaskKey);
                requestRenderRef?.();
                return;
              }
              if (matchesKey(data, Key.enter) || data === "\n") {
                openTicketView(visible[workIndex]!.task.key);
                return;
              }
              return;
            }

            // Tab 3: Agents
            const agents = currentAgentThreads();
            if (agents.length === 0) return;
            if (matchesKey(data, "j") || matchesKey(data, Key.down)) {
              agentsIndex = (agentsIndex + 1) % agents.length;
              requestRenderRef?.();
              return;
            }
            if (matchesKey(data, "k") || matchesKey(data, Key.up)) {
              agentsIndex = (agentsIndex - 1 + agents.length) % agents.length;
              requestRenderRef?.();
              return;
            }
            if (matchesKey(data, Key.enter) || data === "\n") {
              const ag = agents[agentsIndex]!;
              selectedBinding = {
                threadId: ag.threadId,
                role: ag.role,
                taskKey: ag.taskKey,
                projectId: ag.projectId,
              };
              if (ag.taskKey) {
                selectedTaskKey = ag.taskKey;
                syncWorkSelection(ag.taskKey);
              }
              void threadConsole.loadThread(ag.threadId, selectedBinding);
              if (activeTab === "agents") syncAgentSubscriptions();
              focusedPane = "thread";
              if (lastLayoutMode === "medium") mediumThreadOpen = true;
              requestRenderRef?.();
            }
          },

          invalidate(): void {
            // Stateless line rendering; next render() recomputes output.
          },

          dispose(): void {
            cleanup();
          },
        };
      },
      {
        overlay: true,
        overlayOptions: FULL_VIEWPORT_OVERLAY_OPTIONS,
        onHandle: (handle) => {
          overlayHandle = handle;
        },
        blocked: { kind: "question", message: "Factory workspace" },
      },
    );
  } finally {
    // Only wait for an in-flight modal if we were NOT externally aborted by shutdown; on shutdown, abort immediately.
    if (closed) {
      abortActiveModal();
    } else if (pendingModalPromise !== null) {
      await pendingModalPromise;
    }
    cleanup();
    unregisterExternalDispose?.();
  }

  return { action: "close" };
}
