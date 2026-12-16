// Unified slot admission, pause-hold collection, and resume slot-wait transitions across
// building, gating, and merging phases.
import type { TaskPhase } from "../store/migrations.js";
import type { Store, TaskRow } from "../store/store.js";
import { cancelledWith } from "./goal-tree.js";
import type { Stage } from "./pipeline.js";

const ENDED: readonly TaskPhase[] = ["done", "cancelled"];
const WORKING: readonly TaskPhase[] = ["building", "gating", "merging"];

export interface SlotAdmissionDeps {
  store: Store;
  isGoal: (task: TaskRow) => boolean;
  isPaused: (task: TaskRow) => boolean;
  pauseOwnerKeys: (task: TaskRow) => string[];
  releasesSlot: (task: TaskRow) => boolean;
  isBrokenWorktree: (key: string) => boolean;
  hasActiveGate: (runId: number) => boolean;
  hasActiveMerge: (key: string) => boolean;
  isThreadPausedHeld: (threadId: string) => boolean;
  stageOf: (task: TaskRow) => Stage;
  loadTask: (key: string) => TaskRow;
  atomic: <T>(work: () => T, drain?: boolean) => T;
  flushAfterCommit: () => void;
  event: (taskKey: string | null, kind: string, actor: string, body: string) => void;
  message: (
    taskKey: string,
    threadId: string | null,
    body: string,
    role?: "worker" | "respondent" | "orchestrator",
    stageIndex?: number | null,
  ) => void;
  unholdThreadPauses: (threadId: string) => void;
  startSlotWaitingCheckout: (key: string, reservedBase: string, waveFailed: Set<string>) => void;
  dispatchGate: (runId: number, taskKey: string) => void;
  dispatchMerge: (key: string) => void;
}

export function createSlotAdmission(deps: SlotAdmissionDeps) {
  const { store } = deps;

  /** Inside a transaction, enqueue a durable reviewer retry prompt tied to `runId` when no pending message exists for that reviewer. */
  const enqueueReviewerRetryInTx = (taskKey: string, runId: number | null, waitingThreadId: string | null, shaping: boolean): void => {
    if (runId === null || waitingThreadId === null) return;
    const alreadyQueued = store
      .effects(taskKey)
      .some((e) => e.kind === "message" && e.thread_id === waitingThreadId && e.status === "pending");
    if (alreadyQueued) return;
    deps.message(
      taskKey,
      waitingThreadId,
      shaping
        ? `${taskKey} is ready for shaping review. Submit your factory_review answer now.`
        : `${taskKey} is ready for review. Submit your factory_review answer now.`,
      "respondent",
      runId,
    );
  };

  /**
   * Admit a `slot_waiting === 1` task in `building`, `gating`, or `merging` once the scheduler
   * grants it a slot. Releases any pause/unblocks holds on its active threads (including a previous-stage
   * worker when resuming between stages) and dispatches the phase's work.
   */
  const admitSlotWaitingTask = (row: TaskRow, reservedBase: string, waveFailed: Set<string>): void => {
    if (!WORKING.includes(row.phase) || row.slot_waiting !== 1) return;

    if (row.phase === "building" && row.checkout_path === null) {
      deps.startSlotWaitingCheckout(row.key, reservedBase, waveFailed);
      return;
    }

    if (row.phase === "building") {
      const admitted = deps.atomic(() => {
        const now = deps.loadTask(row.key);
        if (now.phase !== "building" || now.slot_waiting !== 1 || deps.isPaused(now) || deps.isBrokenWorktree(now.key)) {
          return null;
        }
        store.updateTask(now.key, { slot_waiting: 0 });
        const sameStageWorker =
          now.worker_thread_id !== null &&
          store.threadLink(now.worker_thread_id)?.stage_index === now.stage_index &&
          deps.isThreadPausedHeld(now.worker_thread_id);
        if (!sameStageWorker) {
          const hasPendingStart = store
            .effects(now.key)
            .some((e) => e.kind === "start_worker" && e.stage_index === now.stage_index && e.status === "pending");
          if (!hasPendingStart) {
            store.insertEffect({ taskKey: now.key, kind: "start_worker", stageIndex: now.stage_index, threadId: now.worker_thread_id });
          }
        }
        deps.event(now.key, "slot_admitted", "factory", `Admitted ${now.key} to a scheduler slot for stage ${deps.stageOf(now).label}.`);
        // Always release pause holds on the current worker_thread_id (both same-stage resumed workers AND
        // previous-stage workers referenced by a pending start_worker effect).
        return { unholdThreadId: now.worker_thread_id };
      }, false);
      if (admitted !== null) {
        if (admitted.unholdThreadId != null) deps.unholdThreadPauses(admitted.unholdThreadId);
        deps.flushAfterCommit();
      }
      return;
    }

    if (row.phase === "gating") {
      const admitted = deps.atomic(() => {
        const now = deps.loadTask(row.key);
        if (now.phase !== "gating" || now.slot_waiting !== 1 || deps.isPaused(now) || deps.isBrokenWorktree(now.key)) {
          return null;
        }
        store.updateTask(now.key, { slot_waiting: 0 });
        const run = store.runningRun(now.key);
        enqueueReviewerRetryInTx(now.key, run?.id ?? null, run?.waiting_thread_id ?? null, false);
        deps.event(now.key, "slot_admitted", "factory", `Admitted ${now.key} to a scheduler slot to continue gating.`);
        return { runId: run?.id ?? null, waitingThreadId: run?.waiting_thread_id ?? null, workerThreadId: now.worker_thread_id };
      }, false);
      if (admitted !== null) {
        if (admitted.workerThreadId !== null) deps.unholdThreadPauses(admitted.workerThreadId);
        if (admitted.waitingThreadId !== null) deps.unholdThreadPauses(admitted.waitingThreadId);
        deps.flushAfterCommit();
        if (admitted.runId !== null && !deps.hasActiveGate(admitted.runId)) {
          deps.dispatchGate(admitted.runId, row.key);
        }
      }
      return;
    }

    if (row.phase === "merging") {
      const admitted = deps.atomic(() => {
        const now = deps.loadTask(row.key);
        if (now.phase !== "merging" || now.slot_waiting !== 1 || deps.isPaused(now) || deps.isBrokenWorktree(now.key)) {
          return null;
        }
        store.updateTask(now.key, { slot_waiting: 0 });
        deps.event(now.key, "slot_admitted", "factory", `Admitted ${now.key} to a scheduler slot to continue merging.`);
        return { workerThreadId: now.worker_thread_id };
      }, false);
      if (admitted !== null) {
        if (admitted.workerThreadId !== null) deps.unholdThreadPauses(admitted.workerThreadId);
        deps.flushAfterCommit();
        if (!deps.hasActiveMerge(row.key)) {
          deps.dispatchMerge(row.key);
        }
      }
    }
  };

  /**
   * Inside a `resume()` transaction, route every resumed slot-holding task (self + unpaused descendants)
   * through `slot_waiting = 1`, wake goals whose children finished while paused, and return threads
   * that must stay held until `schedule()` admits them plus any shaping reviews (no slot needed).
   */
  const prepareResumeInTx = (
    rootTask: TaskRow,
    maybeWakeGoal: (goal: TaskRow) => boolean,
  ): { keepHeldThreads: Set<string>; resumeShapingReviews: { runId: number; taskKey: string }[] } => {
    const affected: TaskRow[] = [deps.loadTask(rootTask.key)];
    if (deps.isGoal(rootTask)) {
      const descendants = cancelledWith(rootTask.key, (parentKey) => store.childTasks(parentKey), (child) => deps.isGoal(child));
      for (const child of descendants) {
        const fresh = deps.loadTask(child.key);
        if (!deps.isPaused(fresh)) affected.push(fresh);
      }
    }

    const keepHeldThreads = new Set<string>();
    const resumeShapingReviews: { runId: number; taskKey: string }[] = [];
    for (const item of affected) {
      if (deps.isPaused(item)) continue;
      maybeWakeGoal(item);
      const now = deps.loadTask(item.key);
      if (now.phase === "building" && !deps.releasesSlot(now)) {
        store.updateTask(now.key, { slot_waiting: 1 });
        if (now.worker_thread_id !== null) keepHeldThreads.add(now.worker_thread_id);
      } else if (now.phase === "gating") {
        const run = store.runningRun(now.key);
        if (run !== null && run.commit_sha === "shaping") {
          if (run.waiting_thread_id !== null) {
            enqueueReviewerRetryInTx(now.key, run.id, run.waiting_thread_id, true);
          } else if (!deps.hasActiveGate(run.id)) {
            resumeShapingReviews.push({ runId: run.id, taskKey: now.key });
          }
        } else {
          store.updateTask(now.key, { slot_waiting: 1 });
          if (now.worker_thread_id !== null) keepHeldThreads.add(now.worker_thread_id);
          if (run?.waiting_thread_id != null) keepHeldThreads.add(run.waiting_thread_id);
        }
      } else if (now.phase === "merging") {
        store.updateTask(now.key, { slot_waiting: 1 });
        if (now.worker_thread_id !== null) keepHeldThreads.add(now.worker_thread_id);
      }
    }
    return { keepHeldThreads, resumeShapingReviews };
  };

  /**
   * Collect every `(threadId, reason)` pause/slot hold that must be restored on restart BEFORE `host.threads.resume()`.
   * Restores ALL paused ancestor holds (not just the nearest one) so resuming a child never releases an ancestor's hold,
   * and restores holds for `slot_waiting === 1` same-stage workers and gating reviewers.
   */
  const collectStartupHolds = (): Array<{ threadId: string; reason: string }> => {
    const holds: Array<{ threadId: string; reason: string }> = [];
    for (const task of store.tasks()) {
      if (ENDED.includes(task.phase)) continue;
      const pauseOwners = deps.pauseOwnerKeys(task);
      if (pauseOwners.length > 0) {
        for (const ownerKey of pauseOwners) {
          const reason = `paused:${ownerKey}`;
          if (task.worker_thread_id !== null) holds.push({ threadId: task.worker_thread_id, reason });
          if (task.phase === "shaping" && task.orchestrator_thread_id !== null) {
            holds.push({ threadId: task.orchestrator_thread_id, reason });
          }
          if (task.phase === "gating") {
            const run = store.runningRun(task.key);
            if (run?.waiting_thread_id != null) holds.push({ threadId: run.waiting_thread_id, reason });
          }
        }
      } else if (task.slot_waiting === 1) {
        const reason = `paused:${task.key}`;
        if (
          task.phase === "building" &&
          task.worker_thread_id !== null &&
          store.threadLink(task.worker_thread_id)?.stage_index === task.stage_index
        ) {
          holds.push({ threadId: task.worker_thread_id, reason });
        } else if (task.phase === "gating") {
          if (task.worker_thread_id !== null) holds.push({ threadId: task.worker_thread_id, reason });
          const run = store.runningRun(task.key);
          if (run?.waiting_thread_id != null) holds.push({ threadId: run.waiting_thread_id, reason });
        }
      }
    }
    return holds;
  };

  return { admitSlotWaitingTask, prepareResumeInTx, collectStartupHolds };
}
