// Local Unix-socket NDJSON protocol for pi-factoryd.
import { join } from "node:path";
import type { FactoryEvent, ProtectedPathRuleSet, ThreadTranscriptUpdate } from "../host/types.js";

export const PI_FACTORY_HUMAN_TOKEN_ENV = "PI_FACTORY_HUMAN_TOKEN";

export interface DaemonPaths {
  dataDir: string;
  socketPath: string;
  pidPath: string;
  lockPath: string;
  humanTokenPath: string;
  httpPath: string;
}

export function daemonPaths(dataDir: string, socketPath?: string): DaemonPaths {
  return {
    dataDir,
    socketPath: socketPath ?? join(dataDir, "factoryd.sock"),
    pidPath: join(dataDir, "factoryd.pid"),
    lockPath: join(dataDir, "factoryd.lock"),
    humanTokenPath: join(dataDir, "factoryd.token"),
    httpPath: join(dataDir, "factoryd.http"),
  };
}

export interface DaemonIdentity {
  kind: "human" | "thread";
  role: string;
  threadId?: string;
  ownTaskKeys: string[];
  ownProjectIds: string[];
  /** Task keys observable via worker assignment or task watches. */
  scopedTaskKeys?: string[];
  /** Project IDs observable via project delegate bindings or project watches. */
  scopedProjectIds?: string[];
  /** Effective protected path globs for this caller's active task/project. */
  protectedPaths?: string[];
  /** Root-anchored protected path rule sets for this caller's active task/project. */
  protectedPathRules?: ProtectedPathRuleSet[];
}

export type DaemonRequest =
  | { id: string; method: "ping" }
  | { id: string; method: "status"; token?: string }
  | { id: string; method: "whoami"; token?: string }
  | { id: string; method: "card_owner"; cardId: string; token?: string }
  | { id: string; method: "dashboard_meta"; token?: string }
  | { id: string; method: "protected_paths"; cwd?: string; token?: string }
  | { id: string; method: "subscribe_events"; token?: string }
  | { id: string; method: "ack_event"; eventId: number; token?: string }
  | { id: string; method: "thread_transcript"; threadId: string; limit?: number; token?: string }
  | { id: string; method: "subscribe_thread"; threadId: string; limit?: number; token?: string }
  | { id: string; method: "unsubscribe_thread"; threadId: string; token?: string }
  | { id: string; method: "http_launch_url"; port?: number; webDir?: string; token?: string }
  | { id: string; method: "shutdown"; token?: string }
  | { id: string; method: "op"; name: string; input: Record<string, unknown>; token?: string; claimedThreadId?: string }
  | { id: string; method: "command"; line: string; token?: string; claimedThreadId?: string }
  | { id: string; method: "add_project"; input: { id: string; repoPath: string; keyPrefix: string; pipeline?: unknown }; token?: string; claimedThreadId?: string };

export type DaemonErrorCode = "FORBIDDEN" | "FACTORY_ERROR" | "INTERNAL";

export type DaemonResponse =
  | { id: string; ok: true; result: unknown; text?: string }
  | { id: string; ok: false; error: string; code: DaemonErrorCode };

export interface DaemonPushEvent {
  type: "event";
  event: FactoryEvent;
}

export interface DaemonPushThreadUpdate {
  type: "thread_update";
  threadId: string;
  update: ThreadTranscriptUpdate;
}

export interface DaemonPushThreadClosed {
  type: "thread_closed";
  threadId: string;
  reason: "unauthorized" | "closed";
}

export type DaemonServerFrame = DaemonResponse | DaemonPushEvent | DaemonPushThreadUpdate | DaemonPushThreadClosed;

export interface DaemonStatus {
  pid: number;
  socketPath: string;
  startedAt: number;
  activeTasks: number;
  httpUrl?: string;
}

export function encodeFrame(payload: DaemonRequest | DaemonServerFrame): string {
  return `${JSON.stringify(payload)}\n`;
}
