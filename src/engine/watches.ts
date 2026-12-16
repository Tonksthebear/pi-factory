// Event watches (task, project, pipeline scopes), cursor-based event reads, and durable watch notice delivery
// to subscribed agent threads via pi.inbox (host.threads.send).
import { randomUUID } from "node:crypto";
import { FactoryError, Forbidden, RetiredThreadError } from "../errors.js";
import type { FactoryEvent, FactoryHost } from "../host/types.js";
import type { EventRow, ProjectRow, Store, TaskRow, ThreadWatchRow } from "../store/store.js";
import type { Actor } from "./engine.js";
import { actorWords } from "./settings.js";

const FINAL_EVENT_KINDS = new Set(["done", "merged", "cancelled"]);
const IGNORED_WATCH_EVENT_KINDS = new Set(["watch", "unwatch"]);

export interface WatchView {
  id: string;
  threadId: string;
  projectId: string | null;
  scopeKind: ThreadWatchRow["scope_kind"];
  scope: string;
  role: string | null;
  kinds: string[];
  mode: "queue" | "steer";
  until: "task-end" | "never";
  cursor: number;
  createdAt: number;
}

export interface WatchInput {
  task?: string;
  project?: string;
  pipeline?: string;
  kinds?: readonly string[];
  mode?: "queue" | "steer";
  until?: "task-end" | "never";
  thread?: string;
}

export interface EventsInput {
  since?: number;
  task?: string;
  project?: string;
  limit?: number;
}

export interface EventsResult {
  events: EventRow[];
  cursor: number;
}

export function parseWatchKinds(kindsJson: string): string[] {
  try {
    const parsed = JSON.parse(kindsJson);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function toWatchView(row: ThreadWatchRow): WatchView {
  return {
    id: row.id,
    threadId: row.thread_id,
    projectId: row.project_id,
    scopeKind: row.scope_kind,
    scope: row.scope,
    role: row.role,
    kinds: parseWatchKinds(row.kinds_json),
    mode: row.mode,
    until: row.until,
    cursor: row.cursor,
    createdAt: row.created_at,
  };
}

export function formatWatchLine(watch: WatchView): string {
  const scopeDesc =
    watch.scopeKind === "pipeline" && watch.projectId !== null
      ? `pipeline ${watch.scope} in ${watch.projectId}`
      : `${watch.scopeKind} ${watch.scope}`;
  const kindsDesc = watch.kinds.length === 0 ? "every kind" : watch.kinds.join(", ");
  const parts = [`${watch.id}: ${scopeDesc}`, kindsDesc, `${watch.mode}, until ${watch.until}`];
  if (watch.role !== null) parts.push(`role: ${watch.role}`);
  return `${parts.join(" · ")} → thread ${watch.threadId}`;
}

export function formatWatchNotice(watch: ThreadWatchRow, events: readonly EventRow[]): string {
  const header = `[Factory watch ${watch.id} (${watch.scope_kind} ${watch.scope})]`;
  const lines = events.map((ev) => {
    const target = ev.task_key === null ? "" : `${ev.task_key} `;
    return `- #${ev.id} ${target}[${ev.kind}] ${ev.body}`;
  });
  return [header, ...lines].join("\n");
}

export interface WatchesDeps {
  store: Store;
  host: FactoryHost;
  project: (projectId: string) => ProjectRow;
  loadTask: (key: string) => TaskRow;
  hasPipeline: (pipelineId: string) => boolean;
  canReceiveEvent: (threadId: string, taskKey: string | null) => boolean;
  eventScope: (threadId: string) => {
    taskKeys: string[];
    projectIds: string[];
    pipelines: { pipelineId: string; projectId: string | null }[];
  };
  atomic: <T>(work: () => T, drain?: boolean) => T;
  event: (taskKey: string | null, kind: string, actor: string, body: string) => void;
  track: (work: Promise<unknown>, what: string, taskKey?: string | null) => void;
  onError?: (error: unknown, watch: ThreadWatchRow) => void;
}

export function createWatches(deps: WatchesDeps) {
  const { store, host, project, loadTask, hasPipeline, canReceiveEvent, eventScope, atomic, event, track, onError } = deps;
  let deliveryChain: Promise<void> = Promise.resolve();
  let deliveryScheduled = false;

  const assertVouched = (by: Actor, what: string): void => {
    if (by !== null && by.vouched === false) {
      throw new Forbidden(`${what}: caller thread identity is not vouched.`);
    }
  };

  /** Determine whether `ev` matches `watch`'s scope and kind filter against `cursor`. */
  const eventMatchesWatch = (
    watch: ThreadWatchRow,
    ev: EventRow,
    taskCache: Map<string, TaskRow | null>,
    cursor: number = watch.cursor,
  ): boolean => {
    if (ev.id <= cursor) return false;
    if (IGNORED_WATCH_EVENT_KINDS.has(ev.kind)) return false;

    const kinds = parseWatchKinds(watch.kinds_json);
    if (kinds.length > 0 && !kinds.includes(ev.kind)) return false;

    // Do not echo a thread's own non-final actions back to it.
    if (ev.actor === `thread ${watch.thread_id}` && !FINAL_EVENT_KINDS.has(ev.kind)) return false;

    if (watch.scope_kind === "task") {
      return ev.task_key === watch.scope;
    }
    if (watch.scope_kind === "project") {
      if (ev.task_key === null) return false;
      let task = taskCache.get(ev.task_key);
      if (task === undefined) {
        task = store.task(ev.task_key);
        taskCache.set(ev.task_key, task);
      }
      return task !== null && task.project_id === watch.scope;
    }
    if (watch.scope_kind === "pipeline") {
      if (ev.task_key === null) return false;
      let task = taskCache.get(ev.task_key);
      if (task === undefined) {
        task = store.task(ev.task_key);
        taskCache.set(ev.task_key, task);
      }
      if (task === null) return false;
      if (watch.project_id !== null && task.project_id !== watch.project_id) return false;
      return task.pipeline_id === watch.scope;
    }
    return false;
  };

  const watch = (input: WatchInput, by: Actor): WatchView => {
    assertVouched(by, "Creating a watch");
    if (input.task !== undefined && (input.project !== undefined || input.pipeline !== undefined)) {
      throw new FactoryError("Watch a task, or a project/pipeline, not both.");
    }
    if (input.task === undefined && input.project === undefined && input.pipeline === undefined) {
      throw new FactoryError("Name a task, a project, or a pipeline to watch.");
    }

    let subscriberThreadId: string;
    if (by !== null) {
      if (input.thread !== undefined && input.thread !== by.threadId) {
        throw new Forbidden("A thread can create watches only for itself.");
      }
      subscriberThreadId = by.threadId;
    } else {
      if (input.thread === undefined || input.thread.trim() === "") {
        throw new FactoryError("Name the thread (--thread) that should receive watch notices.");
      }
      subscriberThreadId = input.thread.trim();
    }

    return atomic(() => {
      let scopeKind: ThreadWatchRow["scope_kind"];
      let scope: string;
      let projectId: string | null = null;

      if (input.task !== undefined) {
        const task = loadTask(input.task);
        scopeKind = "task";
        scope = task.key;
        projectId = task.project_id;
      } else if (input.pipeline !== undefined) {
        if (!hasPipeline(input.pipeline)) {
          throw new FactoryError(`There is no pipeline ${input.pipeline}.`);
        }
        if (input.project !== undefined) {
          project(input.project);
          projectId = input.project;
        }
        scopeKind = "pipeline";
        scope = input.pipeline;
      } else {
        project(input.project!);
        scopeKind = "project";
        scope = input.project!;
        projectId = input.project!;
      }

      const kinds = [...new Set((input.kinds ?? []).map((k) => k.trim()).filter(Boolean))];
      const mode = input.mode ?? "queue";
      const until = input.until ?? (scopeKind === "task" ? "task-end" : "never");
      const cursor = store.latestEventId();
      const id = `watch_${randomUUID().slice(0, 8)}`;

      const row = store.addWatch({
        id,
        threadId: subscriberThreadId,
        projectId,
        scopeKind,
        scope,
        kindsJson: JSON.stringify(kinds),
        mode,
        until,
        cursor,
      });
      event(
        scopeKind === "task" ? scope : null,
        "watch",
        actorWords(by),
        `Subscribed thread ${subscriberThreadId} to ${scopeKind} ${scope} (${id}).`,
      );
      return toWatchView(row);
    }, false);
  };

  const unwatch = (input: { id?: string; task?: string; thread?: string }, by: Actor): string[] => {
    assertVouched(by, "Removing a watch");
    if (by !== null && input.thread !== undefined && input.thread !== by.threadId) {
      throw new Forbidden("A thread can remove only its own watches.");
    }
    const targetThread = by !== null ? by.threadId : input.thread?.trim();
    if (targetThread === undefined && input.id === undefined && input.task === undefined) {
      throw new FactoryError("Name a watch id, a task, or a thread whose watches to remove.");
    }

    return atomic(() => {
      const candidates = targetThread !== undefined ? store.watchesForThread(targetThread) : store.allWatches();
      const matching = candidates.filter(
        (w) =>
          (input.id === undefined || w.id === input.id) &&
          (input.task === undefined || (w.scope_kind === "task" && w.scope === input.task)),
      );
      if (input.id !== undefined && matching.some((w) => w.role === "delegate")) {
        throw new FactoryError(
          `${input.id} is the project delegate's role watch: it ends only when the delegate steps down via delegate.`,
        );
      }
      const removable = matching.filter((w) => w.role !== "delegate");
      if (removable.length === 0) {
        throw new FactoryError(
          input.id !== undefined ? `There is no watch ${input.id}.` : "No matching watches to remove.",
        );
      }
      const removedIds: string[] = [];
      for (const w of removable) {
        if (store.removeWatch(w.id)) removedIds.push(w.id);
      }
      event(
        input.task ?? null,
        "unwatch",
        actorWords(by),
        `Removed ${removedIds.length} ${removedIds.length === 1 ? "watch" : "watches"}: ${removedIds.join(", ")}.`,
      );
      return removedIds;
    }, false);
  };

  const watches = (input: { thread?: string }, by: Actor): WatchView[] => {
    assertVouched(by, "Listing watches");
    if (by !== null && input.thread !== undefined && input.thread !== by.threadId) {
      throw new Forbidden("A thread can list only its own watches.");
    }
    const threadFilter = by !== null ? by.threadId : input.thread?.trim();
    const rows = threadFilter !== undefined ? store.watchesForThread(threadFilter) : store.allWatches();
    return rows.map(toWatchView);
  };

  const events = (input: EventsInput, by: Actor): EventsResult => {
    assertVouched(by, "Reading events");
    if (input.task !== undefined) loadTask(input.task);
    if (input.project !== undefined) project(input.project);
    const limit = Math.max(1, Math.min(200, input.limit ?? 100));

    if (by === null) {
      const rows = store.eventsSince({
        ...(input.since === undefined ? {} : { since: input.since }),
        ...(input.task === undefined ? {} : { taskKey: input.task }),
        ...(input.project === undefined ? {} : { projectId: input.project }),
        limit,
      });
      const lastId = rows.length > 0 ? rows[rows.length - 1]!.id : (input.since ?? store.latestEventId());
      return { events: rows, cursor: lastId };
    }

    // Apply visibility scope directly in SQL BEFORE LIMIT so both default and `since` queries return
    // exact bounded pages without scanning or missing older visible events.
    const scope = eventScope(by.threadId);
    const rows = store.eventsSince({
      ...(input.since === undefined ? {} : { since: input.since }),
      ...(input.task === undefined ? {} : { taskKey: input.task }),
      ...(input.project === undefined ? {} : { projectId: input.project }),
      scope,
      limit,
    });
    const latestId = store.latestEventId();
    const cursor = rows.length > 0 ? rows[rows.length - 1]!.id : Math.max(input.since ?? 0, latestId);
    return { events: rows, cursor };
  };

  /**
   * Evaluate a live event for an interactive Pi thread subscriber (`DaemonServer` -> `pi.sendMessage`).
   * Uses `interactive_cursor` (separate from durable `cursor`), honors `kinds`, `mode`, actor non-echo,
   * and swap reservations, and returns pending cursor updates to commit ONLY AFTER confirmed socket write.
   */
  const matchEventForThread = (
    threadId: string,
    ev: FactoryEvent,
  ): {
    allow: boolean;
    deliverAs?: "steer" | "followUp";
    independentCard: boolean;
    interactiveUpdates: { id: string; endTask: boolean }[];
  } => {
    const reserved = store.reservedWatchIds();
    const threadWatches = store
      .watchesForThread(threadId)
      .filter((w) => (w.scope_kind === "task" || w.scope_kind === "project" || w.scope_kind === "pipeline") && !reserved.has(w.id));

    // Card routing/escalation notices for a card currently held by `threadId` always reach the holder.
    const holdsCardOnTask =
      ev.taskKey !== null &&
      (ev.kind === "card" || ev.kind === "card_routed" || ev.kind === "card_escalated") &&
      store.openCardsHeldBy(threadId, { taskKey: ev.taskKey }).length > 0;

    if (threadWatches.length === 0) {
      // Independent role access only (canReceiveEvent excludes reserved watches).
      return {
        allow: holdsCardOnTask || canReceiveEvent(threadId, ev.taskKey),
        independentCard: holdsCardOnTask,
        interactiveUpdates: [],
      };
    }

    const eventId = ev.id;
    const taskCache = new Map<string, TaskRow | null>();
    const syntheticRow: EventRow = {
      id: eventId ?? store.latestEventId() + 1,
      task_key: ev.taskKey,
      kind: ev.kind,
      actor: ev.actor ?? "",
      body: ev.body,
      created_at: ev.at,
    };

    let matched = false;
    let mode: "steer" | "followUp" = "followUp";
    const interactiveUpdates: { id: string; endTask: boolean }[] = [];
    for (const w of threadWatches) {
      if (eventId !== undefined && eventId <= w.interactive_cursor) continue;
      const isTaskEnd =
        w.until === "task-end" &&
        w.scope_kind === "task" &&
        ev.taskKey === w.scope &&
        FINAL_EVENT_KINDS.has(ev.kind);
      if (eventMatchesWatch(w, syntheticRow, taskCache, w.interactive_cursor)) {
        matched = true;
        if (w.mode === "steer") mode = "steer";
      }
      if (eventId !== undefined) {
        interactiveUpdates.push({ id: w.id, endTask: isTaskEnd });
      }
    }

    if (matched) return { allow: true, deliverAs: mode, independentCard: holdsCardOnTask, interactiveUpdates };
    if (holdsCardOnTask) return { allow: true, independentCard: true, interactiveUpdates };

    // Also allow non-watch role events (active worker, orchestrator, task lead, slice lead) when not filtered out.
    const own = store.tasks().some(
      (t) =>
        t.key === ev.taskKey &&
        (t.worker_thread_id === threadId || t.orchestrator_thread_id === threadId || t.lead_thread_id === threadId),
    );
    return { allow: own, independentCard: false, interactiveUpdates };
  };

  /**
   * Commit interactive watch cursor advancements AFTER client confirmation (`ack_event`, never touching durable `cursor`).
   * For non-durable interactive subscribers, also removes ended `task-end` watches.
   */
  const advanceInteractiveWatches = (
    threadId: string,
    eventId: number,
    updates: readonly { id: string; endTask: boolean }[],
  ): void => {
    if (updates.length === 0) return;
    const isDurableThread = /^\d+$/.test(threadId);
    atomic(() => {
      const nowReserved = store.reservedWatchIds();
      for (const item of updates) {
        const fresh = store.watch(item.id);
        if (fresh === null || fresh.thread_id !== threadId || nowReserved.has(item.id)) continue;
        store.updateWatchInteractiveCursor(item.id, threadId, eventId);
        // Only remove task-end watch here for interactive-only subscribers; durable subscribers clean up in deliverNow.
        if (item.endTask && !isDurableThread) store.removeWatch(item.id);
      }
    }, false);
  };

  /**
   * Compute one bounded page of unconfirmed interactive watch events for `threadId` since `min(interactive_cursor)`
   * so a reconnecting or catching-up Pi session drains all replay pages in order before resuming live broadcasts.
   */
  const pendingInteractiveEvents = (
    threadId: string,
    options?: { limit?: number },
  ): {
    items: Array<{
      eventId: number;
      event?: { id: number; taskKey: string | null; kind: string; actor: string; body: string; at: number; deliverAs?: "steer" | "followUp" };
      interactiveUpdates: Array<{ id: string; endTask: boolean }>;
    }>;
    hasMore: boolean;
  } => {
    const reserved = store.reservedWatchIds();
    const active = store
      .watchesForThread(threadId)
      .filter((w) => !reserved.has(w.id) && (w.scope_kind === "task" || w.scope_kind === "project" || w.scope_kind === "pipeline"));
    if (active.length === 0) return { items: [], hasMore: false };

    const pageLimit = Math.max(1, Math.min(200, options?.limit ?? 128));
    const minCursor = active.reduce((min, w) => Math.min(min, w.interactive_cursor), active[0]!.interactive_cursor);
    const rows = store.eventsSince({ since: minCursor, limit: pageLimit + 1 });
    const hasMore = rows.length > pageLimit;
    const pageRows = hasMore ? rows.slice(0, pageLimit) : rows;
    const items: Array<{
      eventId: number;
      event?: { id: number; taskKey: string | null; kind: string; actor: string; body: string; at: number; deliverAs?: "steer" | "followUp" };
      interactiveUpdates: Array<{ id: string; endTask: boolean }>;
    }> = [];

    for (const row of pageRows) {
      const ev = { id: row.id, taskKey: row.task_key, kind: row.kind, actor: row.actor, body: row.body, at: row.created_at };
      const decision = matchEventForThread(threadId, ev);
      if (decision.interactiveUpdates.length === 0) continue;
      if (decision.allow) {
        items.push({
          eventId: row.id,
          event: decision.deliverAs === undefined ? ev : { ...ev, deliverAs: decision.deliverAs },
          interactiveUpdates: decision.interactiveUpdates,
        });
      } else {
        items.push({
          eventId: row.id,
          interactiveUpdates: decision.interactiveUpdates,
        });
      }
    }
    return { items, hasMore };
  };

  /** Deliver pending watch notices to subscribed durable agent threads via pi.inbox (multi-batch, isolated errors). */
  const deliverNow = async (): Promise<void> => {
    const allWatches = store
      .allWatches()
      .filter((w) => w.scope_kind === "task" || w.scope_kind === "project" || w.scope_kind === "pipeline");
    if (allWatches.length === 0) return;

    const latestId = store.latestEventId();
    if (latestId === 0) return;

    const taskCache = new Map<string, TaskRow | null>();
    for (const initial of allWatches) {
      try {
        for (;;) {
          const w = store.watch(initial.id);
          if (w === null || w.thread_id !== initial.thread_id) break;
          if (store.reservedWatchIds().has(w.id)) break;
          if (w.cursor >= latestId) break;

          const expectedThreadId = w.thread_id;
          const batch = store.eventsSince({ since: w.cursor, limit: 200 });
          if (batch.length === 0) break;

          const maxScannedId = batch[batch.length - 1]!.id;
          // task-end cleanup depends on whether the task ended in this scanned range, regardless of `kinds` filter.
          const taskEndedInBatch =
            w.until === "task-end" &&
            w.scope_kind === "task" &&
            batch.some((ev) => ev.task_key === w.scope && FINAL_EVENT_KINDS.has(ev.kind));

          const matched = batch.filter((ev) => eventMatchesWatch(w, ev, taskCache));
          if (matched.length === 0) {
            atomic(() => {
              const fresh = store.watch(w.id);
              if (fresh === null || fresh.thread_id !== expectedThreadId || store.reservedWatchIds().has(w.id)) return;
              store.updateWatchCursor(w.id, expectedThreadId, maxScannedId);
              if (taskEndedInBatch) store.removeWatch(w.id);
            }, false);
            if (taskEndedInBatch || batch.length < 200) break;
            continue;
          }

          // Check whether the subscriber is a durable agent thread hosted by pi-durable.
          const threadStatus = await host.threads.status(expectedThreadId);
          if (threadStatus === null) break;

          // Recheck watch subscriber & swap reservation right before sending after the async host read.
          const beforeSend = store.watch(w.id);
          if (beforeSend === null || beforeSend.thread_id !== expectedThreadId || store.reservedWatchIds().has(w.id)) {
            break;
          }

          const notice = formatWatchNotice(w, matched);
          try {
            await host.threads.send(expectedThreadId, notice, {
              requestId: `factory-watch-${w.id}-${maxScannedId}`,
              mode: w.mode,
            });
          } catch (error) {
            if (error instanceof RetiredThreadError) {
              atomic(() => {
                const fresh = store.watch(w.id);
                if (fresh === null || fresh.thread_id !== expectedThreadId || store.reservedWatchIds().has(w.id)) return;
                store.updateWatchCursor(w.id, expectedThreadId, maxScannedId);
                if (taskEndedInBatch) store.removeWatch(w.id);
              }, false);
              break;
            }
            throw error;
          }

          // Recheck watch existence, subscriber identity, and reservation synchronously before advancing cursor.
          atomic(() => {
            const fresh = store.watch(w.id);
            if (fresh === null || fresh.thread_id !== expectedThreadId || store.reservedWatchIds().has(w.id)) return;
            store.updateWatchCursor(w.id, expectedThreadId, maxScannedId);
            if (taskEndedInBatch) store.removeWatch(w.id);
          }, false);

          if (taskEndedInBatch || batch.length < 200) break;
        }
      } catch (error) {
        onError?.(error, initial);
      }
    }
  };

  /** Schedule serialized watch notice delivery in the background after an atomic commit. */
  const scheduleDelivery = (): void => {
    if (deliveryScheduled) return;
    deliveryScheduled = true;
    const next = deliveryChain.then(() => {
      deliveryScheduled = false;
      return deliverNow();
    });
    deliveryChain = next.catch(() => undefined);
    track(next, "Delivering watch notices");
  };

  return {
    watch,
    unwatch,
    watches,
    events,
    matchEventForThread,
    advanceInteractiveWatches,
    pendingInteractiveEvents,
    deliverNow,
    scheduleDelivery,
  };
}
