// Daemon-backed transport and connection/reconnect lifecycle for the Pi coding agent extension.
// - Explicit tool/command calls auto-start pi-factoryd via `ensureDaemon`.
// - Idle session startup and background reconnects probe via `connectExistingDaemon` only, so an
//   intentionally stopped daemon is never resurrected while Pi is idle, yet an externally started or
//   restarted daemon is adopted automatically.
// - Auth/subscribe handshake runs BEFORE adopting a socket; competing connects share ownership and
//   close whichever socket loses; delegate card refreshes are scoped to the delegate's bound projects
//   and watches.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  connectExistingDaemon,
  ensureDaemon,
  type DaemonClient,
  type DaemonIdentity,
  type EnsureDaemonOptions,
} from "../daemon/index.js";
import type { TaskDetail } from "../engine/engine.js";
import { parsePipeline } from "../engine/pipeline.js";
import { Forbidden } from "../errors.js";
import type { FactoryEvent, ProviderModels } from "../host/types.js";
import type { AnyOperation } from "../operations/registry.js";
import type { CardRow, TaskRow } from "../store/store.js";
import {
  findOp,
  registerWithTransport,
  toSessionRole,
  toToolRole,
  type FactoryExtensionHandle,
  type FactoryExtensionOptions,
  type PiExtensionApi,
} from "./pi-extension.js";
import { requiresThreadCredential, type LiveOwnershipSnapshot, type SandboxOptions, type SessionRole } from "./sandbox.js";
import type { FactoryDataSource } from "./tui.js";

function isMatchingVouchedIdentity(configuredRole: SessionRole, identity: DaemonIdentity): boolean {
  if (requiresThreadCredential(configuredRole)) {
    return identity.kind === "thread" && identity.role === configuredRole;
  }
  return true;
}

function isProtocolMismatchError(error: unknown): boolean {
  return error instanceof Error && /timed out|Unsupported daemon method/i.test(error.message);
}

/**
 * Register the Factory extension backed by a local pi-factoryd Unix-socket daemon. Multiple Pi sessions share
 * one durable daemon, live daemon events update the status footer and deliver watch notices, and idle sessions
 * automatically reconnect when a daemon becomes available without resurrecting an intentionally stopped daemon.
 */
export function registerDaemonFactoryExtension(
  pi: PiExtensionApi,
  operations: readonly AnyOperation[],
  daemonOptions: EnsureDaemonOptions = {},
  extensionOptions: FactoryExtensionOptions = {},
): FactoryExtensionHandle {
  const maxEvents = extensionOptions.maxRecentEvents ?? 50;
  const baseReconnectDelayMs = Math.max(10, extensionOptions.reconnectDelayMs ?? 500);
  const eventLog: FactoryEvent[] = [];
  const localEventListeners = new Set<(event: FactoryEvent) => void>();

  const initialSandboxRole =
    typeof extensionOptions.sandbox?.policy === "object" ? extensionOptions.sandbox.policy.role : undefined;
  const configuredRole = toSessionRole(initialSandboxRole ?? extensionOptions.role);
  const requiresThreadIdentity = requiresThreadCredential(configuredRole);

  let activeClient: DaemonClient | null = null;
  let explicitConnectPromise: Promise<DaemonClient> | null = null;
  let idleProbePromise: Promise<DaemonClient | null> | null = null;
  let unsubscribeDaemonEvents: (() => void) | null = null;
  let vouchedIdentity: DaemonIdentity | null = null;
  let activeUi: Pick<ExtensionContext, "ui">["ui"] | null = null;
  let sessionActive = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempts = 0;
  let authFailed = false;
  let notifiedAuthWarning = false;
  let notifiedProtocolWarning = false;
  let disposed = false;

  const notifyWarning = (message: string) => {
    if (!disposed && activeUi && typeof activeUi.notify === "function") {
      activeUi.notify(message, "warning");
    }
  };

  const cancelReconnect = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  let deliveryRetryTimer: ReturnType<typeof setTimeout> | null = null;
  const failedDeliveries = new Map<number, { event: FactoryEvent; attempts: number }>();

  const cancelDeliveryRetry = () => {
    if (deliveryRetryTimer !== null) {
      clearTimeout(deliveryRetryTimer);
      deliveryRetryTimer = null;
    }
    failedDeliveries.clear();
  };

  const clearClient = (target?: DaemonClient) => {
    if (target === undefined || activeClient === target) {
      cancelDeliveryRetry();
      unsubscribeDaemonEvents?.();
      unsubscribeDaemonEvents = null;
      activeClient = null;
      vouchedIdentity = null;
    }
  };

  let handle!: FactoryExtensionHandle;

  const recordEvent = (event: FactoryEvent, deliverWatch: boolean): boolean => {
    const duplicate = eventLog.some((existing) =>
      existing.id !== undefined && event.id !== undefined
        ? existing.id === event.id
        : existing.at === event.at &&
          existing.kind === event.kind &&
          existing.taskKey === event.taskKey &&
          existing.body === event.body,
    );
    if (!duplicate) {
      eventLog.push(event);
      if (eventLog.length > maxEvents) eventLog.splice(0, eventLog.length - maxEvents);
      for (const listener of [...localEventListeners]) {
        try {
          listener(event);
        } catch {
          // Ignore listener errors.
        }
      }
    }
    if (!deliverWatch) return false;
    try {
      if (handle.watch.deliverEvent(event)) return true;
      return event.id !== undefined && handle.watch.wasEventDelivered(event.id);
    } catch {
      return false;
    }
  };

  const scheduleDeliveryRetry = (client: DaemonClient) => {
    if (disposed || deliveryRetryTimer !== null || failedDeliveries.size === 0) return;
    deliveryRetryTimer = setTimeout(() => {
      deliveryRetryTimer = null;
      if (disposed || activeClient !== client || client.isClosed) {
        failedDeliveries.clear();
        return;
      }
      const entries = [...failedDeliveries.values()].sort((a, b) => (a.event.id ?? 0) - (b.event.id ?? 0));
      for (const entry of entries) {
        if (recordEvent(entry.event, true)) {
          failedDeliveries.delete(entry.event.id!);
          void client.ackEvent(entry.event.id!).catch(() => undefined);
          continue;
        }
        entry.attempts += 1;
        if (entry.attempts >= 3) {
          // Transient Pi rejection persisted: reconnect cleanly without advancing interactive_cursor.
          failedDeliveries.clear();
          client.close();
          return;
        }
      }
      if (failedDeliveries.size > 0) scheduleDeliveryRetry(client);
    }, 25);
    deliveryRetryTimer.unref?.();
  };

  const deliverAndAck = (client: DaemonClient, event: FactoryEvent) => {
    const delivered = recordEvent(event, true);
    if (delivered) {
      if (event.id !== undefined) void client.ackEvent(event.id).catch(() => undefined);
      return;
    }
    if (event.id !== undefined && typeof pi.sendMessage === "function" && !disposed) {
      if (!failedDeliveries.has(event.id)) {
        failedDeliveries.set(event.id, { event, attempts: 0 });
      }
      scheduleDeliveryRetry(client);
    }
  };

  const refreshVouchedIdentity = async (client: DaemonClient): Promise<LiveOwnershipSnapshot> => {
    try {
      const identity = await client.whoami();
      if (disposed) return { vouched: false, ownTaskKeys: [], ownProjectIds: [] };
      if (!isMatchingVouchedIdentity(configuredRole, identity)) {
        vouchedIdentity = null;
        return { vouched: false, ownTaskKeys: [], ownProjectIds: [] };
      }
      vouchedIdentity = identity;
      return {
        vouched: true,
        ownTaskKeys: identity.ownTaskKeys,
        ownProjectIds: identity.ownProjectIds,
      };
    } catch {
      vouchedIdentity = null;
      return { vouched: false, ownTaskKeys: [], ownProjectIds: [] };
    }
  };

  /**
   * Perform handshake (`whoami` + `subscribe_events`) BEFORE adopting `candidate` as `activeClient`.
   * - Closes `candidate` and rejects/returns null on auth failure, protocol mismatch, or disposal.
   * - Rechecks `disposed` and `activeClient` after every `await`, closing whichever competing socket lost.
   */
  const adoptCandidate = async (candidate: DaemonClient, mode: "idle" | "explicit"): Promise<DaemonClient | null> => {
    if (disposed) {
      candidate.close();
      if (mode === "explicit") throw new Error("Factory extension has been disposed.");
      return null;
    }
    if (activeClient !== null && !activeClient.isClosed) {
      candidate.close();
      return activeClient;
    }

    let identity: DaemonIdentity;
    try {
      identity = await candidate.whoami();
    } catch (error) {
      candidate.close();
      if (error instanceof Forbidden) {
        authFailed = true;
        if (!notifiedAuthWarning) {
          notifiedAuthWarning = true;
          notifyWarning(
            `Factory session credential was rejected or rotated (${error.message}). Reauthenticate this session with a fresh PI_FACTORY_TOKEN.`,
          );
        }
        if (mode === "explicit") throw error;
        return null;
      }
      if (isProtocolMismatchError(error)) {
        if (!notifiedProtocolWarning) {
          notifiedProtocolWarning = true;
          notifyWarning((error as Error).message);
        }
        if (mode === "explicit") throw error;
        return null;
      }
      if (mode === "explicit") throw error;
      return null;
    }

    if (disposed) {
      candidate.close();
      if (mode === "explicit") throw new Error("Factory extension has been disposed.");
      return null;
    }
    if (activeClient !== null && !activeClient.isClosed) {
      candidate.close();
      return activeClient;
    }

    if (!isMatchingVouchedIdentity(configuredRole, identity)) {
      candidate.close();
      authFailed = true;
      const reason = `Factory session requires a vouched "${configuredRole}" thread credential, not "${identity.role}".`;
      if (!notifiedAuthWarning) {
        notifiedAuthWarning = true;
        notifyWarning(reason);
      }
      if (mode === "explicit") throw new Forbidden(reason);
      return null;
    }

    let sub: { recent: FactoryEvent[]; replay: FactoryEvent[]; unsubscribe: () => void };
    const preAdoptionEvents: FactoryEvent[] = [];
    try {
      sub = await candidate.subscribeEvents((event) => {
        if (disposed) return;
        if (activeClient === candidate) {
          deliverAndAck(candidate, event);
          void handle.refresh();
        } else if (activeClient === null) {
          // Buffer live events that arrive while handshake is still completing; flush only if this candidate wins.
          preAdoptionEvents.push(event);
        }
      });
    } catch (error) {
      candidate.close();
      if (error instanceof Forbidden) {
        authFailed = true;
        if (!notifiedAuthWarning) {
          notifiedAuthWarning = true;
          notifyWarning(
            `Factory event subscription was rejected (${error.message}). Reauthenticate this session with a fresh PI_FACTORY_TOKEN.`,
          );
        }
        if (mode === "explicit") throw error;
        return null;
      }
      if (isProtocolMismatchError(error)) {
        if (!notifiedProtocolWarning) {
          notifiedProtocolWarning = true;
          notifyWarning((error as Error).message);
        }
        if (mode === "explicit") throw error;
        return null;
      }
      if (mode === "explicit") throw error;
      return null;
    }

    // Recheck both disposal and competing connection winner synchronously right before adopting.
    if (disposed) {
      sub.unsubscribe();
      candidate.close();
      if (mode === "explicit") throw new Error("Factory extension has been disposed.");
      return null;
    }
    if (activeClient !== null && !activeClient.isClosed) {
      sub.unsubscribe();
      candidate.close();
      return activeClient;
    }

    cancelReconnect();
    reconnectAttempts = 0;
    authFailed = false;
    notifiedAuthWarning = false;
    notifiedProtocolWarning = false;
    activeClient = candidate;
    vouchedIdentity = identity;
    unsubscribeDaemonEvents?.();
    unsubscribeDaemonEvents = sub.unsubscribe;

    const replayedIds = new Set<number>();
    for (const replayEvent of sub.replay) {
      if (replayEvent.id !== undefined) replayedIds.add(replayEvent.id);
    }
    for (const recentEvent of sub.recent) {
      if (recentEvent.id !== undefined && replayedIds.has(recentEvent.id)) continue;
      recordEvent(recentEvent, false);
    }
    for (const replayEvent of sub.replay) {
      deliverAndAck(candidate, replayEvent);
    }
    if (preAdoptionEvents.length > 0) {
      for (const bufferedEvent of preAdoptionEvents) {
        if (bufferedEvent.id !== undefined && replayedIds.has(bufferedEvent.id)) continue;
        deliverAndAck(candidate, bufferedEvent);
      }
      void handle.refresh();
    } else if (sub.replay.length > 0) {
      void handle.refresh();
    }

    candidate.onClose(() => {
      clearClient(candidate);
      scheduleReconnect();
    });

    return candidate;
  };

  /** Probe an already-running daemon without spawning a new process (used for startup & idle reconnect). */
  const connectExisting = async (): Promise<DaemonClient | null> => {
    if (disposed || authFailed) return null;
    if (activeClient !== null && !activeClient.isClosed) return activeClient;
    if (activeClient !== null && activeClient.isClosed) clearClient();
    if (explicitConnectPromise !== null) {
      try {
        return await explicitConnectPromise;
      } catch {
        return null;
      }
    }
    if (idleProbePromise !== null) return idleProbePromise;

    idleProbePromise = (async () => {
      const candidate = await connectExistingDaemon(daemonOptions);
      if (candidate === null) return null;
      return adoptCandidate(candidate, "idle");
    })().finally(() => {
      idleProbePromise = null;
    });
    return idleProbePromise;
  };

  /**
   * Schedule a non-spawning retry timer while the session stays active, not disposed, and not blocked on
   * a rejected/rotated credential (`authFailed`). Legacy protocol mismatches continue retrying with backoff
   * so restarting with a compatible daemon externally recovers automatically.
   */
  const scheduleReconnect = () => {
    if (disposed || !sessionActive || authFailed || reconnectTimer !== null || (activeClient !== null && !activeClient.isClosed)) {
      return;
    }
    const delayMs = Math.min(5_000, baseReconnectDelayMs * Math.max(1, 2 ** Math.min(reconnectAttempts, 4)));
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (disposed || !sessionActive || authFailed) return;
      void connectExisting()
        .then((client) => {
          if (disposed || !sessionActive) return undefined;
          if (client === null) {
            scheduleReconnect();
            return undefined;
          }
          reconnectAttempts = 0;
          return handle.refresh();
        })
        .catch(() => {
          scheduleReconnect();
        });
    }, delayMs);
    reconnectTimer.unref?.();
  };

  /** Connect to or auto-start pi-factoryd on demand for explicit tool/command invocations. */
  const getClient = async (): Promise<DaemonClient> => {
    if (disposed) throw new Error("Factory extension has been disposed.");
    if (activeClient !== null && !activeClient.isClosed) return activeClient;
    if (activeClient !== null && activeClient.isClosed) clearClient();
    if (explicitConnectPromise === null) {
      explicitConnectPromise = ensureDaemon(daemonOptions)
        .then(async (candidate) => {
          const adopted = await adoptCandidate(candidate, "explicit");
          if (adopted === null) throw new Error("Factory extension failed to adopt daemon client.");
          return adopted;
        })
        .finally(() => {
          explicitConnectPromise = null;
        });
    }
    return explicitConnectPromise;
  };

  // Daemon transport delegates input validation and thread card scoping to DaemonServer.
  const callOperation = async (op: AnyOperation, input: unknown): Promise<string> => {
    const client = await getClient();
    const { text } = await client.callOperation(op.name, (input ?? {}) as Record<string, unknown>);
    return text;
  };

  const dataSource: FactoryDataSource = {
    listTasks: async () => {
      const client = await getClient();
      const { result } = await client.callOperation<TaskRow[]>("list-tasks", {});
      return result;
    },
    getTask: async (key) => {
      const client = await getClient();
      const { result } = await client.callOperation<TaskDetail>("get-task", { key });
      return result;
    },
    listCards: async (filter) => {
      const client = await getClient();
      const { result } = await client.callOperation<CardRow[]>("cards", {
        ...(filter?.taskKey === undefined ? {} : { task: filter.taskKey }),
        ...(filter?.status === undefined ? {} : { status: filter.status }),
      });
      return result;
    },
    listProviders: async () => {
      const client = await getClient();
      const { result } = await client.callOperation<ProviderModels[]>("providers", {});
      return result;
    },
    loadDashboardMeta: async () => {
      try {
        const client = await getClient();
        return await client.dashboardMeta();
      } catch {
        return { projects: [], delegates: [], notes: [], threads: [], taskActivityStarts: {} };
      }
    },
    recentEvents: (taskKey) => (taskKey === undefined ? [...eventLog] : eventLog.filter((ev) => ev.taskKey === taskKey)),
    subscribeEvents: (onEvent) => {
      localEventListeners.add(onEvent);
      return () => {
        localEventListeners.delete(onEvent);
      };
    },
    decideCard: (input) => callOperation(findOp(operations, "decide"), input),
    swapThread: (input) => callOperation(findOp(operations, "swap-thread"), input),
    pauseTask: (input) => callOperation(findOp(operations, "pause"), input),
    resumeTask: (input) => callOperation(findOp(operations, "resume"), input),
    createTask: (input) => callOperation(findOp(operations, "create-task"), input),
    createTicket: (input) => callOperation(findOp(operations, "create-ticket"), input),
    readThreadTranscript: async (threadId, options) => {
      const client = await getClient();
      return client.threadTranscript(threadId, options);
    },
    subscribeThread: async (threadId, onUpdate, options) => {
      const client = await getClient();
      return client.subscribeThread(threadId, onUpdate, options);
    },
    steerTask: (input) => callOperation(findOp(operations, "steer"), input),
    messageOrchestrator: (input) => callOperation(findOp(operations, "message"), input),
    tellThread: (input) => callOperation(findOp(operations, "tell"), input),
  };

  const sandboxOptions: SandboxOptions = {
    ...extensionOptions.sandbox,
    policy: () => {
      const base =
        typeof extensionOptions.sandbox?.policy === "function"
          ? extensionOptions.sandbox.policy()
          : (extensionOptions.sandbox?.policy ?? {});
      const matchedIdentity =
        vouchedIdentity !== null && isMatchingVouchedIdentity(configuredRole, vouchedIdentity) ? vouchedIdentity : null;
      return {
        ...base,
        // Keep the sandbox role locked to the exact role used for tool registration.
        role: configuredRole,
        vouched: requiresThreadIdentity ? matchedIdentity !== null : (base.vouched ?? true),
        ownTaskKeys: matchedIdentity?.ownTaskKeys ?? base.ownTaskKeys ?? [],
        ownProjectIds: matchedIdentity?.ownProjectIds ?? base.ownProjectIds ?? [],
        ...(matchedIdentity?.protectedPathRules && matchedIdentity.protectedPathRules.length > 0 && base.protectedPathRules === undefined
          ? { protectedPathRules: matchedIdentity.protectedPathRules }
          : {}),
        resolveProtectedPathRules:
          base.resolveProtectedPathRules ??
          (async (cwd: string) => {
            try {
              const client = activeClient !== null && !activeClient.isClosed ? activeClient : await connectExisting();
              if (client === null) return matchedIdentity?.protectedPathRules ?? [];
              return await client.protectedPathRules(cwd);
            } catch {
              return matchedIdentity?.protectedPathRules ?? [];
            }
          }),
        resolveLiveOwnership:
          base.resolveLiveOwnership ??
          (async () => {
            try {
              const client = await getClient();
              return await refreshVouchedIdentity(client);
            } catch {
              return { vouched: false, ownTaskKeys: [], ownProjectIds: [] };
            }
          }),
        resolveCardTaskKey:
          base.resolveCardTaskKey ??
          (async (cardId: string) => {
            try {
              const client = await getClient();
              return await client.cardOwner(cardId);
            } catch {
              return undefined;
            }
          }),
        resolveTaskPipeline:
          base.resolveTaskPipeline ??
          (async (taskKey: string) => {
            try {
              const client = await getClient();
              const { result } = await client.callOperation<TaskDetail>("get-task", { key: taskKey });
              return parsePipeline(JSON.parse(result.task.pipeline_json));
            } catch {
              return undefined;
            }
          }),
      };
    },
  };

  handle = registerWithTransport(
    pi,
    operations,
    {
      callOperation,
      runCommand: async (args) => {
        try {
          const client = await getClient();
          return { ok: true, text: await client.runCommand(args) };
        } catch (error) {
          return { ok: false, text: error instanceof Error ? error.message : String(error) };
        }
      },
      dataSource,
      onSessionStart: async (ctx) => {
        activeUi = ctx.ui;
        sessionActive = true;
        const client = await connectExisting();
        if (client === null && !authFailed) {
          scheduleReconnect();
        }
      },
      isConnected: () => activeClient !== null && !activeClient.isClosed,
    },
    { ...extensionOptions, role: toToolRole(configuredRole), sandbox: sandboxOptions },
    () => {
      disposed = true;
      sessionActive = false;
      activeUi = null;
      cancelReconnect();
      const current = activeClient;
      localEventListeners.clear();
      clearClient();
      current?.close();
    },
  );

  return handle;
}
