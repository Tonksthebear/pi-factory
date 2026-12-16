// Per-registration-token live subscription manager for non-selected rows in the Agents tab.
// Each subscription registration gets a unique Symbol token so removing and re-adding the same
// thread ID while the tab stays open can never let a stale subscribe result or close callback
// clobber the newer registration.
import type { ThreadTranscriptUpdate } from "../host/types.js";
import type { ThreadViewerDataSource } from "./thread-viewer.js";

export interface LiveAgentState {
  state: "active" | "idle";
  activeTool: string | null;
  tokens: number | null;
  model: string | null;
}

interface SubscriptionEntry {
  token: symbol;
  unsub: () => void | Promise<void>;
  baselineInstalled: boolean;
  pendingUpdates: ThreadTranscriptUpdate[];
}

export class AgentSubscriptionManager {
  readonly #entries = new Map<string, SubscriptionEntry>();
  readonly #liveStates = new Map<string, LiveAgentState>();
  #disposed = false;

  constructor(
    private readonly subscribeThread: ThreadViewerDataSource["subscribeThread"],
    private readonly onUpdate: () => void,
  ) {}

  get(threadId: string): LiveAgentState | undefined {
    return this.#liveStates.get(threadId);
  }

  #applyUpdate(prev: LiveAgentState | undefined, update: ThreadTranscriptUpdate): LiveAgentState {
    return {
      state: update.live.state,
      activeTool: update.live.activeTools[0]?.name ?? null,
      tokens: update.usage?.totalTokens ?? prev?.tokens ?? null,
      model: prev?.model ?? null,
    };
  }

  /** Synchronize live subscriptions to match `desiredThreadIds`, detaching removed threads and subscribing new ones. */
  sync(desiredThreadIds: ReadonlySet<string>): void {
    if (this.#disposed || typeof this.subscribeThread !== "function") {
      this.clear();
      return;
    }

    // Detach threads no longer desired.
    for (const [id, entry] of [...this.#entries.entries()]) {
      if (!desiredThreadIds.has(id)) {
        this.#entries.delete(id);
        this.#liveStates.delete(id);
        this.#safeUnsub(entry.unsub);
      }
    }

    // Subscribe newly desired threads with a unique per-registration token.
    for (const id of desiredThreadIds) {
      if (this.#entries.has(id)) continue;
      const token = Symbol(id);
      const entry: SubscriptionEntry = {
        token,
        unsub: () => undefined,
        baselineInstalled: false,
        pendingUpdates: [],
      };
      this.#entries.set(id, entry);

      void this.subscribeThread(
        id,
        (update) => {
          if (this.#disposed || this.#entries.get(id)?.token !== token) return;
          if (!entry.baselineInstalled) {
            // Buffer early updates arriving before the baseline promise settles so they are never overwritten.
            entry.pendingUpdates.push(update);
            return;
          }
          this.#liveStates.set(id, this.#applyUpdate(this.#liveStates.get(id), update));
          this.onUpdate();
        },
        {
          limit: 1,
          onClose: () => {
            if (this.#entries.get(id)?.token !== token) return;
            this.#entries.delete(id);
            this.#liveStates.delete(id);
            this.onUpdate();
          },
        },
      )
        .then((sub) => {
          if (this.#disposed || this.#entries.get(id)?.token !== token) {
            this.#safeUnsub(sub.unsubscribe);
            return;
          }
          if (sub.subscribed) {
            entry.unsub = sub.unsubscribe;
            const snap = sub.transcript;
            const model =
              snap.providerId && snap.model ? `${snap.providerId}/${snap.model}` : snap.model ?? null;
            let state: LiveAgentState = {
              state: snap.live.state,
              activeTool: snap.live.activeTools[0]?.name ?? null,
              tokens: snap.usage?.totalTokens ?? null,
              model,
            };
            for (const buffered of entry.pendingUpdates.splice(0)) {
              state = this.#applyUpdate(state, buffered);
            }
            entry.baselineInstalled = true;
            this.#liveStates.set(id, state);
            this.onUpdate();
          } else {
            this.#entries.delete(id);
            this.#liveStates.delete(id);
          }
        })
        .catch(() => {
          if (this.#entries.get(id)?.token === token) {
            this.#entries.delete(id);
            this.#liveStates.delete(id);
          }
        });
    }
  }

  /** Unsubscribe all active background agent subscriptions and clear live cache. */
  clear(): void {
    for (const entry of this.#entries.values()) {
      this.#safeUnsub(entry.unsub);
    }
    this.#entries.clear();
    this.#liveStates.clear();
  }

  dispose(): void {
    this.#disposed = true;
    this.clear();
  }

  #safeUnsub(unsub: () => void | Promise<void>): void {
    try {
      void Promise.resolve(unsub()).catch(() => undefined);
    } catch {
      // Ignore teardown errors.
    }
  }
}
