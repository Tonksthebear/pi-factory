// Per-socket live thread transcript subscription manager for pi-factoryd.
// Owns pending/live subscription state, strict FIFO handoff after the subscribe_thread reply,
// ownership and revocation checks, and socket disconnect cleanup.
import type { Socket } from "node:net";
import type { Engine, ThreadTranscriptSnapshot } from "../engine/engine.js";
import { Forbidden } from "../errors.js";
import type { ThreadTranscriptUpdate } from "../host/types.js";
import type { DaemonServerFrame } from "./protocol.js";

export type ThreadStreamAuth =
  | { actor: null; role: "human" }
  | { actor: { threadId: string; vouched: true }; role: string; token: string };

interface ThreadStreamSubscription {
  readonly threadId: string;
  readonly auth: ThreadStreamAuth;
  state: "pending" | "live" | "closed";
  unsubscribe: (() => void) | null;
  readonly buffer: ThreadTranscriptUpdate[];
}

export interface ThreadStreamManagerDeps {
  engine: Engine;
  isClosed: () => boolean;
  send: (socket: Socket, frame: DaemonServerFrame) => boolean;
  assertStillAuthorized: (auth: ThreadStreamAuth, threadId?: string) => void;
}

export type SubscribeThreadResult =
  | { subscribed: true; transcript: ThreadTranscriptSnapshot }
  | { subscribed: false };

export class ThreadStreamManager {
  readonly #subscribers = new Map<Socket, Map<string, ThreadStreamSubscription>>();

  constructor(private readonly deps: ThreadStreamManagerDeps) {}

  #isCurrent(socket: Socket, sub: ThreadStreamSubscription): boolean {
    return sub.state !== "closed" && this.#subscribers.get(socket)?.get(sub.threadId) === sub;
  }

  #closeSubscription(socket: Socket, sub: ThreadStreamSubscription): void {
    if (sub.state === "closed") return;
    sub.state = "closed";
    sub.buffer.length = 0;
    const byThread = this.#subscribers.get(socket);
    if (byThread?.get(sub.threadId) === sub) {
      byThread.delete(sub.threadId);
      if (byThread.size === 0) this.#subscribers.delete(socket);
    }
    const unsub = sub.unsubscribe;
    sub.unsubscribe = null;
    unsub?.();
  }

  #isAuthorized(sub: ThreadStreamSubscription): boolean {
    try {
      this.deps.assertStillAuthorized(sub.auth, sub.threadId);
      return true;
    } catch {
      return false;
    }
  }

  #assertOwner(auth: ThreadStreamAuth, sub: ThreadStreamSubscription): void {
    if (auth.actor === null) return;
    if (sub.auth.actor === null || sub.auth.actor.threadId !== auth.actor.threadId) {
      throw new Forbidden("Only the subscribing caller or the person can modify this thread subscription.");
    }
  }

  async subscribe(
    socket: Socket,
    auth: ThreadStreamAuth,
    threadId: string,
    limit?: number,
  ): Promise<SubscribeThreadResult> {
    this.deps.engine.assertThreadAccess(auth.actor, threadId);

    let byThread = this.#subscribers.get(socket);
    const existing = byThread?.get(threadId);
    if (existing !== undefined) {
      this.#assertOwner(auth, existing);
      this.#closeSubscription(socket, existing);
    }

    const sub: ThreadStreamSubscription = {
      threadId,
      auth,
      state: "pending",
      unsubscribe: null,
      buffer: [],
    };

    byThread = this.#subscribers.get(socket);
    if (byThread === undefined) {
      byThread = new Map();
      this.#subscribers.set(socket, byThread);
    }
    byThread.set(threadId, sub);

    const deliverOne = (update: ThreadTranscriptUpdate): void => {
      if (!this.#isCurrent(socket, sub) || this.deps.isClosed() || socket.destroyed || !socket.writable) {
        this.#closeSubscription(socket, sub);
        return;
      }
      if (!this.#isAuthorized(sub)) {
        this.#closeSubscription(socket, sub);
        this.deps.send(socket, { type: "thread_closed", threadId: sub.threadId, reason: "unauthorized" });
        return;
      }
      if (!this.deps.send(socket, { type: "thread_update", threadId: sub.threadId, update })) {
        this.#closeSubscription(socket, sub);
      }
    };

    let handle: Awaited<ReturnType<Engine["subscribeThread"]>>;
    try {
      handle = await this.deps.engine.subscribeThread(
        threadId,
        (update) => {
          if (!this.#isCurrent(socket, sub)) return;
          if (sub.state === "pending") {
            sub.buffer.push(update);
            return;
          }
          deliverOne(update);
        },
        limit === undefined ? {} : { limit },
        auth.actor,
        () => {
          const wasCurrent = this.#isCurrent(socket, sub);
          this.#closeSubscription(socket, sub);
          if (wasCurrent) {
            this.deps.send(socket, { type: "thread_closed", threadId: sub.threadId, reason: "unauthorized" });
          }
        },
      );
    } catch (error) {
      this.#closeSubscription(socket, sub);
      throw error;
    }

    // If canceled, replaced, or disconnected during setup, detach immediately and never return transcript data.
    if (!this.#isCurrent(socket, sub) || this.deps.isClosed() || socket.destroyed || !socket.writable) {
      handle.unsubscribe();
      this.#closeSubscription(socket, sub);
      return { subscribed: false };
    }

    sub.unsubscribe = handle.unsubscribe;
    try {
      // Recheck token validity and thread access after setup before publishing the baseline snapshot.
      this.deps.assertStillAuthorized(auth, threadId);
    } catch (error) {
      this.#closeSubscription(socket, sub);
      throw error;
    }

    // Flush buffered updates strictly AFTER the subscribe_thread reply is written, preserving FIFO order.
    setImmediate(() => {
      if (!this.#isCurrent(socket, sub)) return;
      while (sub.buffer.length > 0 && this.#isCurrent(socket, sub)) {
        const next = sub.buffer.shift()!;
        deliverOne(next);
      }
      if (this.#isCurrent(socket, sub)) {
        sub.state = "live";
      }
    });

    return { subscribed: true, transcript: handle.transcript };
  }

  unsubscribe(socket: Socket, auth: ThreadStreamAuth, threadId: string): { unsubscribed: true; wasSubscribed: boolean } {
    const existing = this.#subscribers.get(socket)?.get(threadId);
    if (existing !== undefined) {
      // Allow the authenticated subscribing owner (or human) to release its own subscription even after losing access.
      this.#assertOwner(auth, existing);
      this.#closeSubscription(socket, existing);
      return { unsubscribed: true, wasSubscribed: true };
    }
    this.deps.engine.assertThreadAccess(auth.actor, threadId);
    return { unsubscribed: true, wasSubscribed: false };
  }

  removeSocket(socket: Socket): void {
    const byThread = this.#subscribers.get(socket);
    if (byThread === undefined) return;
    for (const sub of [...byThread.values()]) {
      this.#closeSubscription(socket, sub);
    }
  }

  closeAll(): void {
    for (const socket of [...this.#subscribers.keys()]) {
      this.removeSocket(socket);
    }
  }
}
