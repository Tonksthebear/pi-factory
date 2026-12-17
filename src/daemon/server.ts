// Local Unix-socket daemon server (pi-factoryd): acquires exclusive DaemonLock BEFORE opening any SQLite store or
// pi-durable harness, holds the lock through host shutdown, and authenticates human and per-thread callers separately
// using cryptographic bearer tokens so tokenless socket connections never obtain human authority.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import type { Actor } from "../engine/engine.js";
import { FactoryError, Forbidden } from "../errors.js";
import type { Factory } from "../factory.js";
import type { FactoryEvent } from "../host/types.js";
import { parseOperationInput, runCommandWords, splitWords, type AnyOperation } from "../operations/registry.js";
import { DaemonHttpServer, type AllowedOriginsConfig } from "./http-server.js";
import { DaemonAlreadyRunningError, DaemonLock } from "./lock.js";
import { ThreadStreamManager } from "./thread-stream.js";
import { canonicalizeDir, constantTimeEquals, writeAtomicSecretFile } from "./utils.js";
import {
  daemonPaths,
  encodeFrame,
  type DaemonIdentity,
  type DaemonPaths,
  type DaemonRequest,
  type DaemonResponse,
  type DaemonServerFrame,
  type DaemonStatus,
} from "./protocol.js";

export { DaemonAlreadyRunningError };

export interface DaemonServerOptions {
  dataDir: string;
  socketPath?: string;
  /**
   * Factory opener invoked ONLY AFTER the exclusive daemon lock is acquired, so losing contenders never open
   * SQLite stores or run recovery. Provide either `openFactory` or `factory`.
   */
  openFactory?: (context: { dataDir: string; socketPath: string }) => Promise<Factory>;
  factory?: Factory;
  /** Optional explicit human bearer token; a 32-byte random token is generated and persisted (0600) by default. */
  humanToken?: string;
  /** Optional loopback (127.0.0.1) HTTP/WS port (0 picks an ephemeral port; omitted disables HTTP unless webDir is set). */
  httpPort?: number;
  /** Optional directory containing a static SPA bundle served by the loopback HTTP server. */
  webDir?: string;
  /** Opt-in allowed VPN/HTTPS origins (pre-parsed config, comma-separated string, or array) for Host/Origin/CSP allowlists. */
  allowedOrigins?: AllowedOriginsConfig | string | readonly string[];
  /** Opt-in reverse-proxy trust (`PI_FACTORY_TRUST_PROXY=1`): honors `X-Forwarded-Proto: https` for `Secure` cookies. */
  trustProxy?: boolean;
  /** Optional VAPID subject URI (`mailto:...` or `https://...`) for Web Push. */
  vapidSubject?: string;
  /** Whether close() also closes factory.host before releasing the exclusive lock (default true when openFactory is used). */
  closeHostOnShutdown?: boolean;
}

function writeAtomicSecret(path: string, value: string): void {
  writeAtomicSecretFile(path, `${value}\n`);
}

type ResolvedAuth =
  | { actor: null; role: "human" }
  | { actor: { threadId: string; vouched: true }; role: string; token: string };

type InteractiveWatchUpdate = { id: string; endTask: boolean };

/** Maximum outstanding per-socket interactive delivery/skip entries before pausing live pushes to resume from SQLite. */
const MAX_INTERACTIVE_QUEUE = 128;

type PendingInteractiveEntry = {
  eventId: number;
  acked: boolean;
  updates: InteractiveWatchUpdate[];
};

type ThreadEventSubscription = {
  kind: "thread";
  threadId: string;
  token: string;
  unregisterInteractive: () => void;
  /** Ordered ascending by eventId; cursor commits only the contiguous acked/skipped prefix from index 0. */
  queue: PendingInteractiveEntry[];
  /** True when replay has more pages or queue hit MAX_INTERACTIVE_QUEUE; live pushes pause and resume from cursor. */
  backlogPending: boolean;
  /** True when a yielded `setImmediate` backlog page pump is already scheduled for this socket. */
  pumpScheduled: boolean;
};

type EventSubscription = { kind: "human" } | ThreadEventSubscription;

export class DaemonServer {
  readonly paths: DaemonPaths;
  readonly startedAt: number;
  readonly humanToken: string;
  readonly #opsByName: Map<string, AnyOperation>;
  readonly #sockets = new Set<Socket>();
  readonly #eventSubscribers = new Map<Socket, EventSubscription>();
  readonly #threadStreams: ThreadStreamManager;
  readonly #recentEvents: FactoryEvent[] = [];
  readonly #eventQueue: FactoryEvent[] = [];
  #broadcasting = false;
  readonly #unsubscribeEvents: () => void;
  readonly #unregisterHumanSecret: () => void;
  #httpServer: DaemonHttpServer | null = null;
  #httpStartup: Promise<DaemonHttpServer> | null = null;
  readonly #allowedOrigins: AllowedOriginsConfig | string | readonly string[] | undefined;
  readonly #trustProxy: boolean;
  readonly #vapidSubject: string | undefined;
  #closed = false;

  private constructor(
    paths: DaemonPaths,
    private readonly lock: DaemonLock,
    private readonly server: Server,
    readonly factory: Factory,
    humanToken: string,
    private readonly closeHostOnShutdown: boolean,
    allowedOrigins: AllowedOriginsConfig | string | readonly string[] | undefined,
    trustProxy: boolean,
    vapidSubject: string | undefined,
  ) {
    this.paths = paths;
    this.startedAt = Date.now();
    this.humanToken = humanToken;
    this.#allowedOrigins = allowedOrigins;
    this.#trustProxy = trustProxy;
    this.#vapidSubject = vapidSubject;
    this.#unregisterHumanSecret = factory.engine.registerRedactedSecret(humanToken);
    this.#threadStreams = new ThreadStreamManager({
      engine: factory.engine,
      isClosed: () => this.#closed,
      send: (socket, frame) => this.#send(socket, frame),
      assertStillAuthorized: (auth, threadId) => this.#assertStillAuthorized(auth, threadId),
    });
    this.#opsByName = new Map(factory.operations.map((op) => [op.name, op]));
    this.#unsubscribeEvents = factory.host.events.subscribe((event) => {
      this.#eventQueue.push(event);
      if (this.#broadcasting) return;
      this.#broadcasting = true;
      try {
        while (this.#eventQueue.length > 0) {
          const next = this.#eventQueue.shift()!;
          this.#broadcastOne(next);
        }
      } finally {
        this.#broadcasting = false;
      }
    });
  }

  #broadcastOne(event: FactoryEvent): void {
    this.#recentEvents.push(event);
    if (this.#recentEvents.length > 50) this.#recentEvents.splice(0, this.#recentEvents.length - 50);
    const deferredUnregisters: Array<() => void> = [];
    for (const [subscriber, sub] of [...this.#eventSubscribers.entries()]) {
      if (subscriber.destroyed || !subscriber.writable) {
        const unreg = this.#detachEventSubscriber(subscriber);
        if (unreg !== undefined) deferredUnregisters.push(unreg);
        continue;
      }
      const decision = this.#eventAccess(sub, event);
      if (decision.kind === "revoked") {
        const unreg = this.#detachEventSubscriber(subscriber);
        if (unreg !== undefined) deferredUnregisters.push(unreg);
        continue;
      }
      if (sub.kind === "thread" && event.id !== undefined && (sub.backlogPending || sub.queue.length >= MAX_INTERACTIVE_QUEUE)) {
        // Pause live watch pushes while replay pages remain or the outstanding window is full; resume from cursor on ack.
        sub.backlogPending = true;
        // Preserve independently routed card notices and non-watch role events across the watch backpressure pause.
        if (decision.kind === "allow" && (decision.independentCard || decision.interactiveUpdates.length === 0)) {
          const payload: FactoryEvent =
            decision.deliverAs === undefined ? event : { ...event, deliverAs: decision.deliverAs };
          this.#send(subscriber, { type: "event", event: payload });
        }
        continue;
      }
      if (decision.kind === "allow") {
        const payload: FactoryEvent =
          decision.deliverAs === undefined ? event : { ...event, deliverAs: decision.deliverAs };
        if (sub.kind === "thread" && event.id !== undefined && decision.interactiveUpdates.length > 0) {
          const sent = this.#send(subscriber, { type: "event", event: payload });
          if (sent) {
            sub.queue.push({ eventId: event.id, acked: false, updates: decision.interactiveUpdates });
          } else {
            sub.backlogPending = true;
          }
        } else {
          this.#send(subscriber, { type: "event", event: payload });
        }
      } else if (sub.kind === "thread" && event.id !== undefined && decision.interactiveUpdates.length > 0) {
        sub.queue.push({ eventId: event.id, acked: true, updates: decision.interactiveUpdates });
        this.#commitContiguousPrefix(sub);
      }
    }
    // Run disconnect escalations AFTER this broadcast finishes so any emitted escalation events queue in order.
    for (const unreg of deferredUnregisters) {
      unreg();
    }
  }

  static async start(options: DaemonServerOptions): Promise<DaemonServer> {
    if (options.openFactory === undefined && options.factory === undefined) {
      throw new Error("DaemonServer.start requires either openFactory or factory.");
    }
    mkdirSync(options.dataDir, { recursive: true });
    const paths = daemonPaths(options.dataDir, options.socketPath);

    // Acquire exclusive ownership BEFORE opening any store or pi-durable harness.
    const lock = DaemonLock.acquire(paths.lockPath, paths.socketPath);
    let openedFactory: Factory | null = null;
    const closeHostOnShutdown = options.closeHostOnShutdown ?? options.openFactory !== undefined;

    try {
      const factory = options.openFactory !== undefined ? await options.openFactory({ dataDir: paths.dataDir, socketPath: paths.socketPath }) : options.factory!;
      if (options.openFactory !== undefined) openedFactory = factory;
      // Wait for startup reconciliation (worktrees, stops, swaps) BEFORE listening and accepting client writes.
      await factory.engine.ready();

      if (existsSync(paths.socketPath)) {
        try {
          unlinkSync(paths.socketPath);
        } catch {
          // Ignore if already unlinked.
        }
      }

      const humanToken = options.humanToken ?? randomBytes(32).toString("hex");
      // Scrub any human token from the daemon's own process.env so child processes cannot inherit it.
      delete process.env.PI_FACTORY_HUMAN_TOKEN;
      const server = createServer();
      const daemon = new DaemonServer(
        paths,
        lock,
        server,
        factory,
        humanToken,
        closeHostOnShutdown,
        options.allowedOrigins,
        options.trustProxy ?? false,
        options.vapidSubject,
      );
      server.on("connection", (socket) => daemon.#handleConnection(socket));

      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(paths.socketPath);
      });

      chmodSync(paths.socketPath, 0o600);
      writeAtomicSecret(paths.humanTokenPath, humanToken);
      writeAtomicSecret(paths.pidPath, String(process.pid));

      if (options.httpPort !== undefined || options.webDir !== undefined) {
        try {
          await daemon.ensureHttpServer({
            port: options.httpPort ?? 0,
            ...(options.webDir === undefined ? {} : { webDir: options.webDir }),
          });
        } catch (httpError) {
          await daemon.close();
          throw httpError;
        }
      } else if (existsSync(paths.httpPath)) {
        try {
          unlinkSync(paths.httpPath);
        } catch {
          // Ignore stale http file cleanup errors.
        }
      }

      return daemon;
    } catch (error) {
      if (openedFactory !== null) {
        try {
          await openedFactory.host.close();
        } catch {
          // Ignore cleanup errors on failed startup.
        }
      }
      lock.release();
      throw error;
    }
  }

  get socketPath(): string {
    return this.paths.socketPath;
  }

  get httpUrl(): string | null {
    return this.#httpServer?.url ?? null;
  }

  get httpPort(): number | null {
    return this.#httpServer?.port ?? null;
  }

  issueHttpLaunchUrl(): string {
    if (this.#httpServer === null) {
      throw new FactoryError("HTTP server is not enabled on this daemon.");
    }
    return this.#httpServer.issueLaunchUrl();
  }

  #reconcileHttpConfig(httpServer: DaemonHttpServer, options: { port?: number; webDir?: string }): void {
    if (options.port !== undefined && options.port !== 0 && options.port !== httpServer.port) {
      throw new FactoryError(`HTTP server is already running on port ${httpServer.port}; requested port ${options.port} conflicts.`);
    }
    if (options.webDir !== undefined) {
      const requested = canonicalizeDir(options.webDir);
      if (httpServer.webDir === null) {
        httpServer.setWebDir(options.webDir);
      } else if (httpServer.webDir !== requested) {
        throw new FactoryError(`HTTP server is already serving web directory "${httpServer.webDir}"; requested "${requested}" conflicts.`);
      }
    }
  }

  async ensureHttpServer(options: { port?: number; webDir?: string } = {}): Promise<DaemonHttpServer> {
    if (this.#closed) {
      throw new FactoryError("Daemon is shutting down.");
    }
    if (this.#httpServer !== null) {
      this.#reconcileHttpConfig(this.#httpServer, options);
      return this.#httpServer;
    }
    if (this.#httpStartup !== null) {
      const httpServer = await this.#httpStartup;
      if (this.#closed) {
        throw new FactoryError("Daemon is shutting down.");
      }
      this.#reconcileHttpConfig(httpServer, options);
      return httpServer;
    }

    const startup = (async () => {
      const httpServer = await DaemonHttpServer.start({
        factory: this.factory,
        humanToken: this.humanToken,
        port: options.port ?? 0,
        dataDir: this.paths.dataDir,
        ...(options.webDir === undefined ? {} : { webDir: options.webDir }),
        ...(this.#allowedOrigins === undefined ? {} : { allowedOrigins: this.#allowedOrigins }),
        ...(this.#vapidSubject === undefined ? {} : { vapidSubject: this.#vapidSubject }),
        trustProxy: this.#trustProxy,
      });
      try {
        if (this.#closed) {
          throw new FactoryError("Daemon is shutting down.");
        }
        writeAtomicSecret(this.paths.httpPath, httpServer.url);
        this.#httpServer = httpServer;
        return httpServer;
      } catch (error) {
        await httpServer.close();
        throw error;
      }
    })();

    this.#httpStartup = startup;
    try {
      return await startup;
    } finally {
      if (this.#httpStartup === startup) {
        this.#httpStartup = null;
      }
    }
  }

  status(): DaemonStatus {
    const activeTasks = this.factory.engine.tasks().filter((t) => t.phase !== "done" && t.phase !== "cancelled").length;
    return {
      pid: process.pid,
      socketPath: this.paths.socketPath,
      startedAt: this.startedAt,
      activeTasks,
      ...(this.#httpServer === null ? {} : { httpUrl: this.#httpServer.url }),
    };
  }

  #handleConnection(socket: Socket): void {
    this.#sockets.add(socket);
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
        void this.#handleLine(socket, line);
      }
    });

    socket.on("close", () => {
      this.#sockets.delete(socket);
      this.#removeEventSubscriber(socket);
      this.#threadStreams.removeSocket(socket);
    });
    socket.on("error", () => {
      this.#sockets.delete(socket);
      this.#removeEventSubscriber(socket);
      this.#threadStreams.removeSocket(socket);
    });
  }

  #detachEventSubscriber(socket: Socket): (() => void) | undefined {
    const existing = this.#eventSubscribers.get(socket);
    if (existing !== undefined) {
      this.#eventSubscribers.delete(socket);
      if (existing.kind === "thread") return existing.unregisterInteractive;
    }
    return undefined;
  }

  #removeEventSubscriber(socket: Socket): void {
    const unreg = this.#detachEventSubscriber(socket);
    unreg?.();
  }

  #assertStillAuthorized(auth: ResolvedAuth, threadId?: string): void {
    if (auth.actor !== null) {
      const verified = this.factory.engine.verifyToken(auth.token);
      if (verified === null || verified.threadId !== auth.actor.threadId) {
        throw new Forbidden("Invalid or revoked bearer token.");
      }
    }
    if (threadId !== undefined) {
      this.factory.engine.assertThreadAccess(auth.actor, threadId);
    }
  }

  /** Commit only the contiguous acknowledged/skipped prefix from the front of `sub.queue`. */
  #commitContiguousPrefix(sub: ThreadEventSubscription): void {
    while (sub.queue.length > 0 && sub.queue[0]!.acked) {
      const entry = sub.queue.shift()!;
      this.factory.engine.advanceInteractiveWatches(sub.threadId, entry.eventId, entry.updates);
    }
  }

  /**
   * Process AT MOST ONE bounded replay page (up to MAX_INTERACTIVE_QUEUE rows) from the persisted `interactive_cursor`
   * so filtered backlogs never block the daemon event loop. When `socket` is provided, deliveries are pushed as live
   * frames; otherwise they are returned for `subscribe_events`.
   */
  #pumpInteractiveBacklog(sub: ThreadEventSubscription, socket?: Socket): FactoryEvent[] {
    const collected: FactoryEvent[] = [];
    if (sub.queue.length > 0) return collected;
    const page = this.factory.engine.pendingInteractiveEvents(sub.threadId, { limit: MAX_INTERACTIVE_QUEUE });
    if (page.items.length === 0) {
      sub.backlogPending = false;
      return collected;
    }
    let writeFailed = false;
    for (const item of page.items) {
      if (item.event !== undefined) {
        if (socket !== undefined) {
          if (!this.#send(socket, { type: "event", event: item.event })) {
            writeFailed = true;
            break;
          }
        } else {
          collected.push(item.event);
        }
        sub.queue.push({ eventId: item.eventId, acked: false, updates: item.interactiveUpdates });
      } else {
        sub.queue.push({ eventId: item.eventId, acked: true, updates: item.interactiveUpdates });
      }
    }
    this.#commitContiguousPrefix(sub);
    sub.backlogPending = writeFailed ? true : page.hasMore;
    return collected;
  }

  /** Yield via `setImmediate` before pumping the next bounded replay page so other daemon requests stay responsive. */
  #scheduleBacklogPump(socket: Socket, sub: ThreadEventSubscription): void {
    if (sub.pumpScheduled || !sub.backlogPending || sub.queue.length > 0) return;
    sub.pumpScheduled = true;
    setImmediate(() => {
      sub.pumpScheduled = false;
      if (this.#closed || socket.destroyed || !socket.writable) return;
      if (this.#eventSubscribers.get(socket) !== sub) return;
      if (!sub.backlogPending || sub.queue.length > 0) return;
      this.#pumpInteractiveBacklog(sub, socket);
      if (sub.backlogPending && sub.queue.length === 0) {
        this.#scheduleBacklogPump(socket, sub);
      }
    });
  }

  /** Check whether a subscriber is still authorized and scoped to receive `event` (honoring watch kinds, cursor, mode). */
  #eventAccess(
    sub: EventSubscription,
    event: FactoryEvent,
  ):
    | { kind: "allow"; deliverAs?: "steer" | "followUp"; independentCard: boolean; interactiveUpdates: { id: string; endTask: boolean }[] }
    | { kind: "skip"; interactiveUpdates: { id: string; endTask: boolean }[] }
    | { kind: "revoked" } {
    if (sub.kind === "human") return { kind: "allow", independentCard: false, interactiveUpdates: [] };
    const verified = this.factory.engine.verifyToken(sub.token);
    if (verified === null || verified.threadId !== sub.threadId) return { kind: "revoked" };
    const matched = this.factory.engine.matchEventForThread(sub.threadId, event);
    if (!matched.allow) return { kind: "skip", interactiveUpdates: matched.interactiveUpdates };
    return matched.deliverAs === undefined
      ? { kind: "allow", independentCard: matched.independentCard, interactiveUpdates: matched.interactiveUpdates }
      : { kind: "allow", deliverAs: matched.deliverAs, independentCard: matched.independentCard, interactiveUpdates: matched.interactiveUpdates };
  }

  /** Authenticate every request server-side once. Tokenless connections never receive human authority. */
  #resolveAuth(request: { token?: string; claimedThreadId?: string }): ResolvedAuth {
    if (request.token === undefined || request.token.trim() === "") {
      throw new Forbidden("Authentication required: provide a valid human or thread bearer token.");
    }
    if (constantTimeEquals(request.token, this.humanToken)) {
      return { actor: null, role: "human" };
    }
    const verified = this.factory.engine.verifyToken(request.token);
    if (verified === null) {
      throw new Forbidden("Invalid or revoked bearer token.");
    }
    return { actor: { threadId: verified.threadId, vouched: true }, role: verified.role, token: request.token };
  }

  async #handleLine(socket: Socket, line: string): Promise<void> {
    let request: DaemonRequest;
    try {
      request = JSON.parse(line) as DaemonRequest;
    } catch {
      this.#send(socket, { id: "unknown", ok: false, error: "Malformed JSON request.", code: "FACTORY_ERROR" });
      return;
    }

    try {
      const response = await this.#dispatch(socket, request);
      this.#send(socket, response);
      if (request.method === "shutdown") {
        setImmediate(() => void this.close());
      }
    } catch (error) {
      if (error instanceof Forbidden) {
        this.#send(socket, { id: request.id, ok: false, error: error.message, code: "FORBIDDEN" });
      } else if (error instanceof FactoryError) {
        this.#send(socket, { id: request.id, ok: false, error: error.message, code: "FACTORY_ERROR" });
      } else {
        this.#send(socket, { id: request.id, ok: false, error: error instanceof Error ? error.message : String(error), code: "INTERNAL" });
      }
    }
  }

  async #dispatch(socket: Socket, request: DaemonRequest): Promise<DaemonResponse> {
    switch (request.method) {
      case "ping":
        return { id: request.id, ok: true, result: { pong: true, pid: process.pid } };
      case "status": {
        this.#resolveAuth(request);
        return { id: request.id, ok: true, result: this.status() };
      }
      case "whoami": {
        const auth = this.#resolveAuth(request);
        if (auth.actor === null) {
          const identity: DaemonIdentity = { kind: "human", role: "human", ownTaskKeys: [], ownProjectIds: [] };
          return { id: request.id, ok: true, result: identity };
        }
        const owned = this.factory.engine.ownedScope(auth.actor.threadId);
        const eventScope = this.factory.engine.eventScope(auth.actor.threadId);
        const protectedPathRules = this.factory.engine.protectedPathRulesFor({ threadId: auth.actor.threadId });
        const protectedPaths = this.factory.engine.protectedPathsFor({ threadId: auth.actor.threadId });
        const identity: DaemonIdentity = {
          kind: "thread",
          role: auth.role,
          threadId: auth.actor.threadId,
          ownTaskKeys: owned.taskKeys,
          ownProjectIds: owned.projectIds,
          scopedTaskKeys: eventScope.taskKeys,
          scopedProjectIds: eventScope.projectIds,
          protectedPaths,
          protectedPathRules,
        };
        return { id: request.id, ok: true, result: identity };
      }
      case "card_owner": {
        this.#resolveAuth(request);
        return { id: request.id, ok: true, result: { taskKey: this.factory.engine.cardTaskKey(request.cardId) } };
      }
      case "dashboard_meta": {
        this.#resolveAuth(request);
        return {
          id: request.id,
          ok: true,
          result: {
            projects: this.factory.engine.projects(),
            delegates: this.factory.engine.projectDelegates(),
            notes: this.factory.engine.listPersonNotes(),
            threads: await this.factory.engine.agentThreads(),
            taskActivityStarts: this.factory.engine.taskActivityStarts(),
          },
        };
      }
      case "protected_paths": {
        const auth = this.#resolveAuth(request);
        const ctx = {
          ...(auth.actor === null ? {} : { threadId: auth.actor.threadId }),
          ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
        };
        const rules = this.factory.engine.protectedPathRulesFor(ctx);
        const paths = this.factory.engine.protectedPathsFor(ctx);
        return { id: request.id, ok: true, result: { protectedPaths: paths, protectedPathRules: rules } };
      }
      case "subscribe_events": {
        const auth = this.#resolveAuth(request);
        const prev = this.#eventSubscribers.get(socket);
        // Replace registration in place without a disconnect transition when repeating subscribe_events for the same thread.
        let sub: EventSubscription;
        if (auth.actor === null) {
          sub = { kind: "human" };
          this.#eventSubscribers.set(socket, sub);
          if (prev?.kind === "thread") prev.unregisterInteractive();
        } else if (prev?.kind === "thread" && prev.threadId === auth.actor.threadId) {
          sub = {
            kind: "thread",
            threadId: auth.actor.threadId,
            token: auth.token,
            unregisterInteractive: prev.unregisterInteractive,
            queue: [],
            backlogPending: false,
            pumpScheduled: false,
          };
          this.#eventSubscribers.set(socket, sub);
        } else {
          sub = {
            kind: "thread",
            threadId: auth.actor.threadId,
            token: auth.token,
            unregisterInteractive: this.factory.engine.registerInteractiveSubscriber(auth.actor.threadId),
            queue: [],
            backlogPending: false,
            pumpScheduled: false,
          };
          this.#eventSubscribers.set(socket, sub);
          if (prev?.kind === "thread") prev.unregisterInteractive();
        }
        const recent = this.#recentEvents.filter((event) => this.#eventAccess(sub, event).kind === "allow");
        const replay = sub.kind === "thread" ? this.#pumpInteractiveBacklog(sub) : [];
        if (sub.kind === "thread" && sub.backlogPending && sub.queue.length === 0) {
          this.#scheduleBacklogPump(socket, sub);
        }
        return { id: request.id, ok: true, result: { subscribed: true, recent, replay } };
      }
      case "ack_event": {
        const auth = this.#resolveAuth(request);
        const sub = this.#eventSubscribers.get(socket);
        if (sub?.kind === "thread" && auth.actor !== null && sub.threadId === auth.actor.threadId) {
          const entry = sub.queue.find((item) => item.eventId === request.eventId);
          if (entry !== undefined) {
            entry.acked = true;
            this.#commitContiguousPrefix(sub);
          }
          if (sub.backlogPending && sub.queue.length === 0) {
            this.#pumpInteractiveBacklog(sub, socket);
            if (sub.backlogPending && sub.queue.length === 0) {
              this.#scheduleBacklogPump(socket, sub);
            }
          }
        }
        return { id: request.id, ok: true, result: { acked: true } };
      }
      case "thread_transcript": {
        const auth = this.#resolveAuth(request);
        const transcript = await this.factory.engine.threadTranscript(
          request.threadId,
          request.limit === undefined ? {} : { limit: request.limit },
          auth.actor,
        );
        // Recheck token validity and thread access after the host read before publishing the snapshot.
        this.#assertStillAuthorized(auth, request.threadId);
        return { id: request.id, ok: true, result: transcript };
      }
      case "subscribe_thread": {
        const auth = this.#resolveAuth(request);
        const result = await this.#threadStreams.subscribe(socket, auth, request.threadId, request.limit);
        return { id: request.id, ok: true, result };
      }
      case "unsubscribe_thread": {
        const auth = this.#resolveAuth(request);
        const result = this.#threadStreams.unsubscribe(socket, auth, request.threadId);
        return { id: request.id, ok: true, result };
      }
      case "http_launch_url": {
        const { actor } = this.#resolveAuth(request);
        if (actor !== null) throw new Forbidden("Only the person can open the web UI.");
        const httpServer = await this.ensureHttpServer({
          ...(request.port === undefined ? {} : { port: request.port }),
          ...(request.webDir === undefined ? {} : { webDir: request.webDir }),
        });
        return {
          id: request.id,
          ok: true,
          result: { url: httpServer.url, launchUrl: httpServer.issueLaunchUrl() },
        };
      }
      case "shutdown": {
        const { actor } = this.#resolveAuth(request);
        if (actor !== null) throw new Forbidden("Only the person can shut down pi-factoryd.");
        return { id: request.id, ok: true, result: { shuttingDown: true } };
      }
      case "add_project": {
        const { actor } = this.#resolveAuth(request);
        if (actor !== null) throw new Forbidden("Only the person can add a project.");
        const project = this.factory.engine.addProject(request.input);
        return { id: request.id, ok: true, result: project };
      }
      case "command": {
        const auth = this.#resolveAuth(request);
        const words = splitWords(request.line);
        const result = await runCommandWords(this.factory.commands, words, auth.actor);
        if (words[0] === "thread") {
          this.#assertStillAuthorized(auth);
        }
        if (!result.ok) {
          return { id: request.id, ok: false, error: result.text, code: "FACTORY_ERROR" };
        }
        return { id: request.id, ok: true, result: result.text, text: result.text };
      }
      case "op": {
        const auth = this.#resolveAuth(request);
        const op = this.#opsByName.get(request.name);
        if (op === undefined) {
          throw new FactoryError(`Unknown operation "${request.name}".`);
        }
        const parsed = parseOperationInput(op, request.input);
        if (!parsed.ok) {
          throw new FactoryError(parsed.error);
        }
        const value = await op.execute(parsed.data as never, auth.actor, this.factory);
        if (request.name === "thread") {
          this.#assertStillAuthorized(auth);
        }
        return { id: request.id, ok: true, result: value, text: op.format(value) };
      }
      default: {
        const raw = request as { id?: string; method?: string };
        return {
          id: raw.id ?? "unknown",
          ok: false,
          error: `Unsupported daemon method "${String(raw.method)}". Restart pi-factoryd with "pi-factory stop".`,
          code: "FACTORY_ERROR",
        };
      }
    }
  }

  #send(socket: Socket, frame: DaemonServerFrame): boolean {
    if (!socket.destroyed && socket.writable) {
      socket.write(encodeFrame(frame));
      return true;
    }
    return false;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribeEvents();
    this.#unregisterHumanSecret();
    for (const socket of [...this.#eventSubscribers.keys()]) this.#removeEventSubscriber(socket);
    this.#threadStreams.closeAll();
    try {
      for (const socket of this.#sockets) {
        socket.destroy();
      }
      this.#sockets.clear();
      await new Promise<void>((resolveClose) => this.server.close(() => resolveClose()));
      if (this.#httpStartup !== null) {
        await this.#httpStartup.catch(() => undefined);
      }
      if (this.#httpServer !== null) {
        const httpServer = this.#httpServer;
        this.#httpServer = null;
        await httpServer.close();
      }
      for (const file of [this.paths.socketPath, this.paths.pidPath, this.paths.humanTokenPath, this.paths.httpPath]) {
        try {
          if (existsSync(file)) unlinkSync(file);
        } catch {
          // Ignore cleanup errors on shutdown.
        }
      }
      if (this.closeHostOnShutdown) {
        await this.factory.host.close();
      }
    } finally {
      // Release the exclusive lock only AFTER host.close() has settled.
      this.lock.release();
    }
  }
}
