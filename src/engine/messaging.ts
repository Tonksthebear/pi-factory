// Agent-to-agent messaging operations (steer, message, tell) and durable outbox delivery for direct thread tells.
// All messages preserve task phase, stage, round, and active gate state.
import { randomUUID } from "node:crypto";
import { FactoryError, Forbidden, RetiredThreadError } from "../errors.js";
import type { FactoryHost } from "../host/types.js";
import type { TaskPhase } from "../store/migrations.js";
import type { Store, SwapRole, TaskRow } from "../store/store.js";
import type { Actor } from "./engine.js";
import { actorWords } from "./settings.js";

const ENDED: readonly TaskPhase[] = ["done", "cancelled"];
const DELIVERY_ATTEMPTS = 5;

export interface MessagingDeps {
  store: Store;
  host: FactoryHost;
  loadTask: (key: string) => TaskRow;
  effectiveOrchestrator: (task: TaskRow) => string | null;
  atomic: <T>(work: () => T, drain?: boolean) => T;
  event: (taskKey: string | null, kind: string, actor: string, body: string) => void;
  message: (taskKey: string, threadId: string | null, body: string, role?: SwapRole) => void;
  track: (work: Promise<unknown>, what: string, taskKey?: string | null) => void;
  fail: (error: unknown, what: string, taskKey?: string | null, kind?: string) => void;
}

export function createMessaging(deps: MessagingDeps) {
  const { store, host, loadTask, effectiveOrchestrator, atomic, event, message, track, fail } = deps;
  let drainChain: Promise<void> = Promise.resolve();
  let drainScheduled = false;

  const assertVouched = (by: Actor, what: string): void => {
    if (by !== null && by.vouched === false) {
      throw new Forbidden(`${what}: caller thread identity is not vouched.`);
    }
  };

  /** Deliver guidance to a task's active worker via pi.inbox without resetting task phase or active gate state. */
  const steer = (
    key: string,
    text: string,
    by: Actor,
    expectedThreadId?: string,
  ): { key: string; threadId: string; phase: TaskPhase } => {
    assertVouched(by, `Steering ${key}`);
    const trimmed = text.trim();
    if (trimmed === "") throw new FactoryError("Give a message to steer the worker.");
    return atomic(() => {
      const task = loadTask(key);
      if (ENDED.includes(task.phase)) throw new FactoryError(`${task.key} is ${task.phase} and cannot be steered.`);
      if (task.worker_thread_id === null) throw new FactoryError(`${task.key} has no active worker thread yet.`);
      if (expectedThreadId !== undefined && task.worker_thread_id !== expectedThreadId) {
        throw new FactoryError(
          `Thread ${expectedThreadId} is no longer ${task.key}'s active worker (current worker: ${task.worker_thread_id}).`,
        );
      }
      message(task.key, task.worker_thread_id, `[Factory steer from ${actorWords(by)}]\n${trimmed}`, "worker");
      event(task.key, "steered", actorWords(by), trimmed);
      return { key: task.key, threadId: task.worker_thread_id, phase: task.phase };
    });
  };

  /** Deliver a message to a task or goal's orchestrator thread via pi.inbox without resetting task or gate state. */
  const messageOrchestrator = (
    key: string,
    text: string,
    by: Actor,
    expectedThreadId?: string,
  ): { key: string; threadId: string; phase: TaskPhase } => {
    assertVouched(by, `Messaging ${key}`);
    const trimmed = text.trim();
    if (trimmed === "") throw new FactoryError("Give a message to send to the orchestrator.");
    return atomic(() => {
      const task = loadTask(key);
      if (ENDED.includes(task.phase)) throw new FactoryError(`${task.key} is ${task.phase} and cannot be messaged.`);
      const orchestrator = effectiveOrchestrator(task);
      if (orchestrator === null) throw new FactoryError(`${task.key} has no orchestrator thread.`);
      if (expectedThreadId !== undefined && orchestrator !== expectedThreadId) {
        throw new FactoryError(
          `Thread ${expectedThreadId} is no longer ${task.key}'s active orchestrator (current orchestrator: ${orchestrator}).`,
        );
      }
      message(task.key, orchestrator, `[Factory message from ${actorWords(by)}]\n${trimmed}`, "orchestrator");
      event(task.key, "message", actorWords(by), trimmed);
      return { key: task.key, threadId: orchestrator, phase: task.phase };
    });
  };

  /**
   * Deliver pending `thread_deliveries` rows durably to pi.inbox. Each row carries a stable `request_id` persisted
   * atomically with its audit event so crash recovery never drops or duplicates a message.
   */
  const deliverPending = async (): Promise<void> => {
    const tried = new Set<number>();
    for (;;) {
      const row = store.pendingThreadDeliveries().find((entry) => !tried.has(entry.id));
      if (row === undefined) return;
      tried.add(row.id);
      try {
        await host.threads.send(row.to_thread_id, row.body, { requestId: row.request_id });
        store.settleThreadDelivery(row.id);
      } catch (error) {
        if (error instanceof RetiredThreadError) {
          atomic(() => {
            store.settleThreadDelivery(row.id);
            event(
              row.task_key,
              "tell_skipped_retired",
              "factory",
              `Skipped undelivered tell (delivery ${row.id}) to retired thread ${row.to_thread_id}.`,
            );
          }, false);
          continue;
        }
        const errMsg = error instanceof Error ? error.message : String(error);
        const status = store.failThreadDelivery(row.id, errMsg, DELIVERY_ATTEMPTS);
        fail(
          error,
          status === "failed"
            ? `Gave up delivering tell (delivery ${row.id}) to thread ${row.to_thread_id} after ${DELIVERY_ATTEMPTS} attempts`
            : `Delivering tell (delivery ${row.id}) to thread ${row.to_thread_id} failed; will retry`,
          row.task_key,
          status === "failed" ? "tell_failed" : "tell_retry",
        );
      }
    }
  };

  const scheduleDeliveries = (): void => {
    if (drainScheduled) return;
    drainScheduled = true;
    const next = drainChain.then(() => {
      drainScheduled = false;
      return deliverPending();
    });
    drainChain = next.catch(() => undefined);
    track(next, "Delivering thread tells");
  };

  /**
   * Deliver a direct thread-to-thread message with sender attribution via the durable `thread_deliveries` outbox.
   * Host thread existence is checked first; the delivery row and audit event are committed atomically together.
   */
  const tell = async (
    threadId: string,
    text: string,
    by: Actor,
  ): Promise<{ threadId: string; from: string; taskKey: string | null }> => {
    assertVouched(by, `Telling thread ${threadId}`);
    const target = threadId.trim();
    const trimmed = text.trim();
    if (target === "") throw new FactoryError("Name a target thread id.");
    if (trimmed === "") throw new FactoryError("Give a message to send.");
    if (by !== null && by.threadId === target) {
      throw new FactoryError("A thread cannot tell itself.");
    }
    const status = await host.threads.status(target);
    if (status === null) throw new FactoryError(`There is no thread ${target}.`);
    const from = actorWords(by);
    const requestId = `factory-tell-${randomUUID()}`;
    const formatted = `[Factory message from ${from}]\n${trimmed}`;

    const taskKey = atomic(() => {
      const link = store.threadLink(target);
      if (link !== null && link.retired === 1) {
        throw new RetiredThreadError(target);
      }
      const key = link?.task_key ?? null;
      store.insertThreadDelivery({
        requestId,
        fromActor: from,
        toThreadId: target,
        taskKey: key,
        body: formatted,
      });
      event(key, "tell", from, `To thread ${target}: ${trimmed}`);
      return key;
    }, true);

    scheduleDeliveries();
    return { threadId: target, from, taskKey };
  };

  const recoverDeliveries = (): void => {
    store.atomic(() => store.requeueFailedThreadDeliveries());
    scheduleDeliveries();
  };

  return {
    steer,
    message: messageOrchestrator,
    tell,
    scheduleDeliveries,
    recoverDeliveries,
  };
}
