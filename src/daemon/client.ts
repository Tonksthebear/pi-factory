// Local Unix-socket client for pi-factoryd.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { PI_FACTORY_TOKEN_ENV, type AgentThreadSummary, type ThreadTranscriptSnapshot } from "../engine/engine.js";
import type { ProjectDelegateRow, ProjectPersonNoteRow, ProjectRow } from "../store/store.js";
import { applyThreadTranscriptUpdate } from "../engine/transcript-state.js";
import { FactoryError, Forbidden } from "../errors.js";
import type { FactoryEvent, ReadThreadTranscriptOptions, ThreadTranscriptUpdate } from "../host/types.js";
import {
  encodeFrame,
  PI_FACTORY_HUMAN_TOKEN_ENV,
  type DaemonIdentity,
  type DaemonRequest,
  type DaemonResponse,
  type DaemonServerFrame,
  type DaemonStatus,
} from "./protocol.js";

export interface DaemonClientOptions {
  socketPath: string;
  /**
   * Bearer token for caller authentication.
   * - string: use this exact bearer token
   * - null: explicitly send NO token (for testing unauthenticated rejection)
   * - undefined: use PI_FACTORY_TOKEN, else PI_FACTORY_HUMAN_TOKEN, else read humanTokenPath if provided
   */
  token?: string | null;
  /** Path to factoryd.token for local human authentication when no env token is set. */
  humanTokenPath?: string;
  claimedThreadId?: string;
  connectTimeoutMs?: number;
  /** Maximum time to wait for handshake/probe RPCs (`ping`, `whoami`, `subscribe_events`). Default 3000ms. */
  handshakeTimeoutMs?: number;
}

type DaemonRequestPayload = DaemonRequest extends infer R ? (R extends DaemonRequest ? Omit<R, "id"> : never) : never;

interface PendingCall {
  resolve: (response: DaemonResponse) => void;
  reject: (error: Error) => void;
}

export interface SubscribeThreadClientOptions extends ReadThreadTranscriptOptions {
  /** Called when the daemon closes the thread stream or the socket disconnects unexpectedly. */
  onClose?: (reason: "server_closed" | "disconnected") => void;
}

interface ThreadListenerEntry {
  readonly listener: (update: ThreadTranscriptUpdate) => void;
  readonly onClose?: (reason: "server_closed" | "disconnected") => void;
  /** Non-null until the caller has received the returned snapshot and queued updates have flushed. */
  pendingBuffer: ThreadTranscriptUpdate[] | null;
}

interface ThreadClientStream {
  closed: boolean;
  closeReason: null | "server_closed" | "disconnected" | "local_cancel";
  live: boolean;
  latestSnapshot: ThreadTranscriptSnapshot | null;
  readonly listeners: Map<symbol, ThreadListenerEntry>;
}

function sliceSnapshotLimit(snapshot: ThreadTranscriptSnapshot, limit?: number): ThreadTranscriptSnapshot {
  if (limit === undefined || snapshot.messages.length <= limit) {
    return { ...snapshot, messages: [...snapshot.messages] };
  }
  return {
    ...snapshot,
    messages: snapshot.messages.slice(snapshot.messages.length - limit),
    hasEarlier: true,
  };
}

function mergeOlderSnapshot(
  older: ThreadTranscriptSnapshot,
  current: ThreadTranscriptSnapshot,
  limit?: number,
): ThreadTranscriptSnapshot {
  const seen = new Set<string>();
  const combined = [];
  for (const msg of older.messages) {
    if (!seen.has(msg.id)) {
      seen.add(msg.id);
      combined.push(msg);
    }
  }
  for (const msg of current.messages) {
    if (!seen.has(msg.id)) {
      seen.add(msg.id);
      combined.push(msg);
    }
  }
  return sliceSnapshotLimit(
    {
      ...current,
      messages: combined,
      hasEarlier: older.hasEarlier || current.hasEarlier,
    },
    limit,
  );
}

function readTokenFile(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  try {
    const token = readFileSync(path, "utf8").trim();
    return token === "" ? undefined : token;
  } catch {
    return undefined;
  }
}

export class DaemonClient {
  readonly #pending = new Map<string, PendingCall>();
  readonly #closeListeners = new Set<() => void>();
  readonly #eventListeners = new Set<(event: FactoryEvent) => void>();
  readonly #threadStreams = new Map<string, ThreadClientStream>();
  #eventsSubscribed = false;
  readonly #token: string | undefined;
  readonly #claimedThreadId: string | undefined;
  readonly #handshakeTimeoutMs: number;
  #closed = false;

  private constructor(
    private readonly socket: Socket,
    token: string | undefined,
    claimedThreadId: string | undefined,
    handshakeTimeoutMs: number,
  ) {
    this.#token = token;
    this.#claimedThreadId = claimedThreadId;
    this.#handshakeTimeoutMs = handshakeTimeoutMs;
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline === -1) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line === "") continue;
        try {
          const frame = JSON.parse(line) as DaemonServerFrame;
          if ("type" in frame && frame.type === "event") {
            for (const listener of [...this.#eventListeners]) {
              try {
                listener(frame.event);
              } catch {
                // Ignore event listener errors.
              }
            }
            continue;
          }
          if ("type" in frame && frame.type === "thread_update") {
            const stream = this.#threadStreams.get(frame.threadId);
            if (stream !== undefined && !stream.closed) {
              if (stream.latestSnapshot !== null) {
                stream.latestSnapshot = applyThreadTranscriptUpdate(stream.latestSnapshot, frame.update);
              }
              for (const entry of [...stream.listeners.values()]) {
                if (entry.pendingBuffer !== null) {
                  entry.pendingBuffer.push(frame.update);
                  continue;
                }
                try {
                  entry.listener(frame.update);
                } catch {
                  // Ignore thread update listener errors.
                }
              }
            }
            continue;
          }
          if ("type" in frame && frame.type === "thread_closed") {
            this.#closeClientThreadStream(frame.threadId, "server_closed");
            continue;
          }
          const response = frame as DaemonResponse;
          const entry = this.#pending.get(response.id);
          if (entry !== undefined) {
            this.#pending.delete(response.id);
            entry.resolve(response);
          }
        } catch {
          // Ignore malformed frame.
        }
      }
    });
    const failAll = (error: Error) => {
      this.#closed = true;
      for (const threadId of [...this.#threadStreams.keys()]) {
        this.#closeClientThreadStream(threadId, "disconnected");
      }
      for (const entry of this.#pending.values()) entry.reject(error);
      this.#pending.clear();
      for (const listener of [...this.#closeListeners]) {
        try {
          listener();
        } catch {
          // Ignore listener errors.
        }
      }
    };
    socket.on("error", (error) => failAll(error));
    socket.on("close", () => failAll(new Error("Daemon connection closed.")));
  }

  get isClosed(): boolean {
    return this.#closed || this.socket.destroyed;
  }

  onClose(listener: () => void): () => void {
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  static connect(options: DaemonClientOptions): Promise<DaemonClient> {
    const token =
      options.token === null
        ? undefined
        : (options.token ?? process.env[PI_FACTORY_TOKEN_ENV] ?? process.env[PI_FACTORY_HUMAN_TOKEN_ENV] ?? readTokenFile(options.humanTokenPath));
    const timeoutMs = options.connectTimeoutMs ?? 5_000;
    return new Promise<DaemonClient>((resolve, reject) => {
      const socket = createConnection(options.socketPath);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`Timed out connecting to pi-factoryd at ${options.socketPath}.`));
      }, timeoutMs);
      const onError = (error: Error) => {
        clearTimeout(timer);
        reject(error);
      };
      const onConnect = () => {
        clearTimeout(timer);
        socket.off("error", onError);
        resolve(new DaemonClient(socket, token, options.claimedThreadId, options.handshakeTimeoutMs ?? 3_000));
      };
      socket.once("error", onError);
      socket.once("connect", onConnect);
    });
  }

  async #request(payload: DaemonRequestPayload, timeoutMs?: number): Promise<DaemonResponse & { ok: true }> {
    if (this.isClosed) throw new Error("DaemonClient is closed.");
    const id = randomUUID();
    const full = { id, ...payload } as DaemonRequest;
    const response = await new Promise<DaemonResponse>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (this.#pending.delete(id)) {
            reject(
              new Error(
                `Daemon request "${payload.method}" timed out after ${timeoutMs}ms. An older pi-factoryd may be running; restart it with "pi-factory stop".`,
              ),
            );
          }
        }, timeoutMs);
        timer.unref?.();
      }
      this.#pending.set(id, {
        resolve: (res) => {
          if (timer !== undefined) clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          if (timer !== undefined) clearTimeout(timer);
          reject(err);
        },
      });
      this.socket.write(encodeFrame(full));
    });
    if (!response.ok) {
      if (response.code === "FORBIDDEN") throw new Forbidden(response.error);
      if (response.code === "FACTORY_ERROR") throw new FactoryError(response.error);
      throw new Error(response.error);
    }
    return response;
  }

  #authFields(): { token?: string; claimedThreadId?: string } {
    return {
      ...(this.#token === undefined ? {} : { token: this.#token }),
      ...(this.#claimedThreadId === undefined ? {} : { claimedThreadId: this.#claimedThreadId }),
    };
  }

  async ping(timeoutMs = this.#handshakeTimeoutMs): Promise<{ pong: true; pid: number }> {
    const res = await this.#request({ method: "ping" }, timeoutMs);
    return res.result as { pong: true; pid: number };
  }

  async status(): Promise<DaemonStatus> {
    const res = await this.#request({ method: "status", ...(this.#token === undefined ? {} : { token: this.#token }) });
    return res.result as DaemonStatus;
  }

  async whoami(timeoutMs = this.#handshakeTimeoutMs): Promise<DaemonIdentity> {
    const res = await this.#request({ method: "whoami", ...(this.#token === undefined ? {} : { token: this.#token }) }, timeoutMs);
    return res.result as DaemonIdentity;
  }

  async cardOwner(cardId: string): Promise<string | undefined> {
    const res = await this.#request({
      method: "card_owner",
      cardId,
      ...(this.#token === undefined ? {} : { token: this.#token }),
    });
    const payload = res.result as { taskKey?: string | null } | undefined;
    return typeof payload?.taskKey === "string" ? payload.taskKey : undefined;
  }

  async dashboardMeta(): Promise<{
    projects: ProjectRow[];
    delegates: ProjectDelegateRow[];
    notes: ProjectPersonNoteRow[];
    threads: AgentThreadSummary[];
    taskActivityStarts: Record<string, number>;
  }> {
    const res = await this.#request({
      method: "dashboard_meta",
      ...(this.#token === undefined ? {} : { token: this.#token }),
    });
    const payload = res.result as
      | {
          projects?: ProjectRow[];
          delegates?: ProjectDelegateRow[];
          notes?: ProjectPersonNoteRow[];
          threads?: AgentThreadSummary[];
          taskActivityStarts?: Record<string, number>;
        }
      | undefined;
    return {
      projects: Array.isArray(payload?.projects) ? payload.projects : [],
      delegates: Array.isArray(payload?.delegates) ? payload.delegates : [],
      notes: Array.isArray(payload?.notes) ? payload.notes : [],
      threads: Array.isArray(payload?.threads) ? payload.threads : [],
      taskActivityStarts:
        payload?.taskActivityStarts && typeof payload.taskActivityStarts === "object"
          ? payload.taskActivityStarts
          : {},
    };
  }

  async protectedPaths(cwd?: string): Promise<string[]> {
    const res = await this.#request({
      method: "protected_paths",
      ...(cwd === undefined ? {} : { cwd }),
      ...(this.#token === undefined ? {} : { token: this.#token }),
    });
    const payload = res.result as { protectedPaths?: unknown } | undefined;
    return Array.isArray(payload?.protectedPaths)
      ? payload.protectedPaths.filter((item): item is string => typeof item === "string")
      : [];
  }

  async protectedPathRules(cwd?: string): Promise<{ root: string; paths: string[] }[]> {
    const res = await this.#request({
      method: "protected_paths",
      ...(cwd === undefined ? {} : { cwd }),
      ...(this.#token === undefined ? {} : { token: this.#token }),
    });
    const payload = res.result as { protectedPathRules?: unknown; protectedPaths?: unknown } | undefined;
    if (Array.isArray(payload?.protectedPathRules)) {
      return payload.protectedPathRules.filter(
        (entry): entry is { root: string; paths: string[] } =>
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as { root?: unknown }).root === "string" &&
          Array.isArray((entry as { paths?: unknown }).paths),
      );
    }
    if (Array.isArray(payload?.protectedPaths) && cwd !== undefined) {
      const paths = payload.protectedPaths.filter((item): item is string => typeof item === "string");
      return paths.length === 0 ? [] : [{ root: cwd, paths }];
    }
    return [];
  }

  async subscribeEvents(
    listener: (event: FactoryEvent) => void,
    timeoutMs = this.#handshakeTimeoutMs,
  ): Promise<{ recent: FactoryEvent[]; replay: FactoryEvent[]; unsubscribe: () => void }> {
    this.#eventListeners.add(listener);
    let recent: FactoryEvent[] = [];
    let replay: FactoryEvent[] = [];
    if (!this.#eventsSubscribed) {
      this.#eventsSubscribed = true;
      try {
        const res = await this.#request(
          {
            method: "subscribe_events",
            ...(this.#token === undefined ? {} : { token: this.#token }),
          },
          timeoutMs,
        );
        const payload = res.result as { recent?: FactoryEvent[]; replay?: FactoryEvent[] } | undefined;
        recent = Array.isArray(payload?.recent) ? payload.recent : [];
        replay = Array.isArray(payload?.replay) ? payload.replay : [];
      } catch (error) {
        this.#eventsSubscribed = false;
        this.#eventListeners.delete(listener);
        throw error;
      }
    }
    return {
      recent,
      replay,
      unsubscribe: () => {
        this.#eventListeners.delete(listener);
      },
    };
  }

  async ackEvent(eventId: number): Promise<void> {
    await this.#request({
      method: "ack_event",
      eventId,
      ...(this.#token === undefined ? {} : { token: this.#token }),
    });
  }

  async threadTranscript(threadId: string, options: ReadThreadTranscriptOptions = {}): Promise<ThreadTranscriptSnapshot> {
    const res = await this.#request({
      method: "thread_transcript",
      threadId,
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(this.#token === undefined ? {} : { token: this.#token }),
    });
    return res.result as ThreadTranscriptSnapshot;
  }

  #closeClientThreadStream(threadId: string, reason: "server_closed" | "disconnected" | "local_cancel"): void {
    const stream = this.#threadStreams.get(threadId);
    if (stream === undefined) return;
    stream.closed = true;
    stream.closeReason = reason;
    stream.live = false;
    stream.latestSnapshot = null;
    const listeners = [...stream.listeners.values()];
    for (const entry of listeners) {
      entry.pendingBuffer = null;
    }
    stream.listeners.clear();
    this.#threadStreams.delete(threadId);
    if (reason !== "local_cancel") {
      for (const entry of listeners) {
        try {
          entry.onClose?.(reason);
        } catch {
          // Ignore thread close listener errors.
        }
      }
    }
  }

  async #removeThreadListener(threadId: string, stream: ThreadClientStream, registrationId: symbol): Promise<void> {
    if (stream.closed || this.#threadStreams.get(threadId) !== stream) return;
    const entry = stream.listeners.get(registrationId);
    if (entry === undefined) return;
    entry.pendingBuffer = null;
    stream.listeners.delete(registrationId);
    if (stream.listeners.size === 0) {
      const wasLive = stream.live;
      this.#closeClientThreadStream(threadId, "local_cancel");
      if (wasLive && !this.isClosed) {
        await this.unsubscribeThread(threadId);
      }
    }
  }

  #scheduleListenerActivation(
    threadId: string,
    stream: ThreadClientStream,
    registrationId: symbol,
    entry: ThreadListenerEntry,
  ): void {
    // Flush after the caller's await continuation completes so the caller installs its baseline snapshot first.
    setImmediate(() => {
      if (stream.closed || this.#threadStreams.get(threadId) !== stream || stream.listeners.get(registrationId) !== entry) {
        entry.pendingBuffer = null;
        return;
      }
      const buffered = entry.pendingBuffer;
      entry.pendingBuffer = null;
      if (buffered === null) return;
      for (const update of buffered) {
        if (stream.closed || this.#threadStreams.get(threadId) !== stream || stream.listeners.get(registrationId) !== entry) {
          return;
        }
        try {
          entry.listener(update);
        } catch {
          // Ignore thread update listener errors.
        }
      }
    });
  }

  async subscribeThread(
    threadId: string,
    listener: (update: ThreadTranscriptUpdate) => void,
    options: SubscribeThreadClientOptions = {},
  ): Promise<
    | { subscribed: true; transcript: ThreadTranscriptSnapshot; unsubscribe: () => Promise<void> }
    | { subscribed: false; transcript?: undefined; unsubscribe: () => Promise<void> }
  > {
    const registrationId = Symbol("thread-sub");
    const makeUnsubscribe = (stream: ThreadClientStream): (() => Promise<void>) => {
      let unsubscribed = false;
      return async () => {
        if (unsubscribed) return;
        unsubscribed = true;
        await this.#removeThreadListener(threadId, stream, registrationId);
      };
    };

    const makeListenerEntry = (): ThreadListenerEntry => ({
      listener,
      ...(options.onClose === undefined ? {} : { onClose: options.onClose }),
      pendingBuffer: [],
    });

    // Reuse an already-live server stream without replacing the host observer, aligning the new
    // listener's baseline snapshot with the stream's exact latestSnapshot position.
    const existing = this.#threadStreams.get(threadId);
    if (existing !== undefined && !existing.closed && existing.live && existing.latestSnapshot !== null) {
      const requestedLimit = options.limit ?? 50;
      const needsOlderHistory =
        existing.latestSnapshot.hasEarlier && requestedLimit > existing.latestSnapshot.messages.length;
      const entry = makeListenerEntry();
      existing.listeners.set(registrationId, entry);

      let olderSnapshot: ThreadTranscriptSnapshot | null = null;
      if (needsOlderHistory) {
        try {
          olderSnapshot = await this.threadTranscript(threadId, options);
        } catch (error) {
          // Run the shared last-listener cleanup so a failed join never leaves an orphaned server stream.
          try {
            await this.#removeThreadListener(threadId, existing, registrationId);
          } catch {
            // Preserve the original snapshot error.
          }
          throw error;
        }
      }

      if (existing.closed || this.#threadStreams.get(threadId) !== existing || !existing.listeners.has(registrationId)) {
        entry.pendingBuffer = null;
        // Explicit local cancellation is final for this registration; only fall through on server_closed.
        if (existing.closeReason !== "server_closed" || this.isClosed) {
          return { subscribed: false, unsubscribe: async () => undefined };
        }
      } else {
        // Align baseline to existing.latestSnapshot (which already incorporates every update received so far),
        // and discard updates already folded into latestSnapshot while keeping entry.pendingBuffer for future ones.
        const current = existing.latestSnapshot!;
        const transcript =
          olderSnapshot === null
            ? sliceSnapshotLimit(current, options.limit)
            : mergeOlderSnapshot(olderSnapshot, current, options.limit);
        entry.pendingBuffer = [];
        this.#scheduleListenerActivation(threadId, existing, registrationId, entry);
        return { subscribed: true, transcript, unsubscribe: makeUnsubscribe(existing) };
      }
    }

    const entry = makeListenerEntry();
    const stream: ThreadClientStream = {
      closed: false,
      closeReason: null,
      live: false,
      latestSnapshot: null,
      listeners: new Map([[registrationId, entry]]),
    };
    this.#threadStreams.set(threadId, stream);

    let payload: { subscribed?: boolean; transcript?: ThreadTranscriptSnapshot };
    try {
      const res = await this.#request({
        method: "subscribe_thread",
        threadId,
        ...(options.limit === undefined ? {} : { limit: options.limit }),
        ...(this.#token === undefined ? {} : { token: this.#token }),
      });
      payload = (res.result ?? {}) as { subscribed?: boolean; transcript?: ThreadTranscriptSnapshot };
    } catch (error) {
      await this.#removeThreadListener(threadId, stream, registrationId);
      throw error;
    }

    // Verify this registration still owns an open stream (guards against same-read thread_closed or local cancel).
    if (
      stream.closed ||
      this.#threadStreams.get(threadId) !== stream ||
      !stream.listeners.has(registrationId) ||
      payload.subscribed !== true ||
      payload.transcript === undefined
    ) {
      await this.#removeThreadListener(threadId, stream, registrationId);
      return { subscribed: false, unsubscribe: async () => undefined };
    }

    // Build latestSnapshot from baseline + any updates buffered in the same read chunk, while keeping
    // entry.pendingBuffer intact so the caller installs baseline first and then receives those updates in order.
    let latest = payload.transcript;
    for (const bufferedUpdate of entry.pendingBuffer ?? []) {
      latest = applyThreadTranscriptUpdate(latest, bufferedUpdate);
    }
    stream.latestSnapshot = latest;
    stream.live = true;
    this.#scheduleListenerActivation(threadId, stream, registrationId, entry);
    return {
      subscribed: true,
      transcript: payload.transcript,
      unsubscribe: makeUnsubscribe(stream),
    };
  }

  async unsubscribeThread(threadId: string): Promise<void> {
    this.#closeClientThreadStream(threadId, "local_cancel");
    if (this.isClosed) return;
    await this.#request({
      method: "unsubscribe_thread",
      threadId,
      ...(this.#token === undefined ? {} : { token: this.#token }),
    });
  }

  async callOperation<T = unknown>(name: string, input: Record<string, unknown> = {}): Promise<{ result: T; text: string }> {
    const res = await this.#request({ method: "op", name, input, ...this.#authFields() });
    return { result: res.result as T, text: res.text ?? "" };
  }

  async runCommand(line: string): Promise<string> {
    const res = await this.#request({ method: "command", line, ...this.#authFields() });
    return res.text ?? String(res.result ?? "");
  }

  async addProject(input: { id: string; repoPath: string; keyPrefix: string; pipeline?: unknown }): Promise<unknown> {
    const res = await this.#request({ method: "add_project", input, ...this.#authFields() });
    return res.result;
  }

  async httpLaunchUrl(options: { port?: number; webDir?: string } = {}): Promise<{ url: string; launchUrl: string }> {
    const res = await this.#request({
      method: "http_launch_url",
      ...(options.port === undefined ? {} : { port: options.port }),
      ...(options.webDir === undefined ? {} : { webDir: options.webDir }),
      ...(this.#token === undefined ? {} : { token: this.#token }),
    });
    return res.result as { url: string; launchUrl: string };
  }

  async shutdown(): Promise<void> {
    await this.#request({ method: "shutdown", ...(this.#token === undefined ? {} : { token: this.#token }) });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.socket.destroy();
  }
}
