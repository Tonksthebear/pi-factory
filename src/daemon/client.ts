// Local Unix-socket client for pi-factoryd.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { PI_FACTORY_TOKEN_ENV } from "../engine/engine.js";
import { FactoryError, Forbidden } from "../errors.js";
import type { FactoryEvent } from "../host/types.js";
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

  async shutdown(): Promise<void> {
    await this.#request({ method: "shutdown", ...(this.#token === undefined ? {} : { token: this.#token }) });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.socket.destroy();
  }
}
