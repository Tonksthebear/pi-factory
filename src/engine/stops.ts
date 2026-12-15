// Durable stop intents for strict idle-guarded swap retirement and task cancellation.
// For strict stops (swap-thread retirement), this module calls host.threads.stopIfIdle(), which atomically checks
// pi-durable's pi.live and pi.inbox and seals RetiredDoc so an active turn is never interrupted, admitted inbox
// messages are never discarded, and no new turn can start after confirmation. When a strict stop defers because a
// turn is active, StopManager automatically retries once the thread becomes idle.
import type { FactoryHost } from "../host/types.js";
import type { StopIntentRow, Store } from "../store/store.js";

export type StopAttemptOutcome = "confirmed" | "deferred" | "noop";

export interface StopsDeps {
  store: Store;
  host: FactoryHost;
  atomic: <T>(work: () => T, drain?: boolean) => T;
  track: (work: Promise<unknown>, what: string, taskKey?: string | null) => void;
  revokeToken: (threadId: string) => void;
  onConfirmed: (intent: StopIntentRow) => void;
  onDeferred?: (intent: StopIntentRow) => void;
  onError?: (error: unknown, intent: StopIntentRow) => void;
}

export class StopManager {
  readonly #running = new Set<string>();
  readonly #waitingIdle = new Set<string>();

  constructor(private readonly deps: StopsDeps) {}

  /** Record a stop intent synchronously inside the caller's transaction. */
  claim(input: { threadId: string; taskKey: string | null; kind: StopIntentRow["kind"]; strict: boolean; stageIndex?: number | null }): void {
    this.deps.store.addStopIntent(input);
  }

  /** Attempt to stop a thread with a pending stop intent. Never interrupts an active turn when strict === 1. */
  async attempt(threadId: string): Promise<StopAttemptOutcome> {
    if (this.#running.has(threadId)) return "noop";
    const initial = this.deps.store.stopIntent(threadId);
    if (initial === null || initial.status !== "pending") return "noop";
    this.#running.add(threadId);
    try {
      if (initial.strict === 1) {
        const result = await this.deps.host.threads.stopIfIdle(threadId);
        if (result === "active") {
          const updated = this.deps.atomic(() => {
            const current = this.deps.store.stopIntent(threadId);
            if (current === null || current.status !== "pending") return null;
            this.deps.store.failStopIntent(threadId, "thread is active; deferred without interrupting");
            return this.deps.store.stopIntent(threadId);
          }, false);
          if (updated !== null) {
            this.deps.onDeferred?.(updated);
            this.#scheduleRetryWhenIdle(threadId, updated.task_key);
          }
          return "deferred";
        }
        return this.#confirm(threadId, initial);
      }

      // Non-strict stop (e.g., task cancellation): abort running work and withdraw queued inputs.
      const status = await this.deps.host.threads.status(threadId);
      if (status !== null) await this.deps.host.threads.stop(threadId);
      return this.#confirm(threadId, initial);
    } finally {
      this.#running.delete(threadId);
    }
  }

  #scheduleRetryWhenIdle(threadId: string, taskKey: string | null): void {
    const waitForIdle = this.deps.host.threads.waitForThreadIdle;
    if (waitForIdle === undefined || this.#waitingIdle.has(threadId)) return;
    this.#waitingIdle.add(threadId);
    this.deps.track(
      waitForIdle
        .call(this.deps.host.threads, threadId)
        .finally(() => this.#waitingIdle.delete(threadId))
        .then(() => {
          const current = this.deps.store.stopIntent(threadId);
          if (current !== null && current.status === "pending") {
            return this.attempt(threadId);
          }
          return undefined;
        }),
      `Waiting for thread ${threadId} to become idle for retirement`,
      taskKey,
    );
  }

  #confirm(threadId: string, expected: StopIntentRow): StopAttemptOutcome {
    const confirmed = this.deps.atomic(() => {
      const current = this.deps.store.stopIntent(threadId);
      if (current === null || current.status !== "pending") return null;
      if (current.kind !== expected.kind || current.task_key !== expected.task_key) return null;
      if (!this.deps.store.confirmStopIntent(threadId)) return null;
      // Mark thread retired and revoke its bearer token ONLY once stop is confirmed, keeping self-judging rules
      // active throughout any deferred retirement window.
      this.deps.store.retireThread(threadId);
      this.deps.revokeToken(threadId);
      return current;
    });
    if (confirmed === null) return "noop";
    this.deps.onConfirmed(confirmed);
    return "confirmed";
  }

  /** Retry all pending stop intents after a daemon restart; per-intent errors are contained and held tasks are skipped. */
  async reconcile(skipTaskKeys?: ReadonlySet<string>): Promise<boolean> {
    let hadError = false;
    for (const intent of this.deps.store.pendingStopIntents()) {
      if (intent.task_key !== null && skipTaskKeys?.has(intent.task_key)) continue;
      try {
        await this.attempt(intent.thread_id);
      } catch (error) {
        hadError = true;
        this.deps.onError?.(error, intent);
      }
    }
    return !hadError;
  }
}
