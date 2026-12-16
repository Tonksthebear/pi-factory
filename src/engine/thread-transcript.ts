// Thread transcript metadata, vouched access checks, credential redaction, and live subscription helpers.
import { FactoryError, Forbidden } from "../errors.js";
import type {
  ReadThreadTranscriptOptions,
  ThreadLiveState,
  ThreadMessage,
  ThreadsHost,
  ThreadToolCall,
  ThreadTranscript,
  ThreadTranscriptUpdate,
} from "../host/types.js";
import type { Store, TaskRow } from "../store/store.js";
import type { Actor } from "./engine.js";

/** Read-only snapshot of a thread's durable transcript enriched with Factory role and task metadata. */
export interface ThreadTranscriptSnapshot extends ThreadTranscript {
  role: string | null;
  taskKey: string | null;
  retired: boolean;
}

export interface ThreadTranscriptSubscription {
  transcript: ThreadTranscriptSnapshot;
  unsubscribe: () => void;
}

export interface ThreadTranscriptDeps {
  store: Store;
  threads: ThreadsHost;
  effectiveOrchestrator: (task: TaskRow) => string | null;
  effectiveLead: (task: TaskRow) => string | null;
  effectiveSliceLead: (task: TaskRow) => string | null;
  getSecrets: () => readonly string[];
}

const TOKEN_ENV_PATTERN = /\b(PI_FACTORY(?:_HUMAN)?_TOKEN)\s*([=:])\s*([^\s"'`\\;,)}\]]+)/g;

export function redactString(value: string, secrets: readonly string[]): string {
  let out = value.replace(TOKEN_ENV_PATTERN, "$1$2[REDACTED]");
  for (const secret of secrets) {
    if (secret.length >= 8 && out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function redactUnknown(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactString(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactUnknown(item, secrets));
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      Object.defineProperty(copy, redactString(k, secrets), {
        value: redactUnknown(v, secrets),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return copy;
  }
  return value;
}

function redactToolCall(call: ThreadToolCall, secrets: readonly string[]): ThreadToolCall {
  return {
    ...call,
    ...(call.arguments === undefined ? {} : { arguments: redactUnknown(call.arguments, secrets) as Record<string, unknown> }),
    ...(call.output === undefined ? {} : { output: redactString(call.output, secrets) }),
  };
}

function redactMessage(msg: ThreadMessage, secrets: readonly string[]): ThreadMessage {
  return {
    ...msg,
    text: redactString(msg.text, secrets),
    ...(msg.thinking === undefined ? {} : { thinking: redactString(msg.thinking, secrets) }),
    ...(msg.toolCalls === undefined ? {} : { toolCalls: msg.toolCalls.map((c) => redactToolCall(c, secrets)) }),
  };
}

function redactLiveState(live: ThreadLiveState, secrets: readonly string[]): ThreadLiveState {
  return {
    ...live,
    ...(live.streamingText === undefined ? {} : { streamingText: redactString(live.streamingText, secrets) }),
    ...(live.streamingThinking === undefined ? {} : { streamingThinking: redactString(live.streamingThinking, secrets) }),
    activeTools: live.activeTools.map((c) => redactToolCall(c, secrets)),
    lastFailure: live.lastFailure === null ? null : redactString(live.lastFailure, secrets),
    ...(live.retry === undefined
      ? {}
      : {
          retry:
            live.retry === null
              ? null
              : {
                  ...live.retry,
                  error: redactString(live.retry.error, secrets),
                },
        }),
  };
}

export function redactTranscript(transcript: ThreadTranscript, secrets: readonly string[]): ThreadTranscript {
  return {
    ...transcript,
    messages: transcript.messages.map((m) => redactMessage(m, secrets)),
    live: redactLiveState(transcript.live, secrets),
  };
}

export function redactTranscriptUpdate(update: ThreadTranscriptUpdate, secrets: readonly string[]): ThreadTranscriptUpdate {
  return {
    ...update,
    appendedMessages: update.appendedMessages.map((m) => redactMessage(m, secrets)),
    live: redactLiveState(update.live, secrets),
  };
}

export function createThreadTranscriptService(deps: ThreadTranscriptDeps) {
  /** Return Factory metadata (role, taskKey, retired) associated with `threadId`. */
  const threadMetadata = (threadId: string): { role: string | null; taskKey: string | null; retired: boolean } => {
    const link = deps.store.threadLink(threadId);
    if (link !== null) {
      return { role: link.kind, taskKey: link.task_key, retired: link.retired === 1 };
    }
    const token = deps.store.tokenByThread(threadId);
    if (token !== null) {
      return { role: token.role, taskKey: null, retired: false };
    }
    if (deps.store.projectDelegatesByThread(threadId).length > 0) {
      return { role: "delegate", taskKey: null, retired: false };
    }
    return { role: null, taskKey: null, retired: false };
  };

  /**
   * Whether `by` is authorized to inspect or subscribe to `targetThreadId`:
   * - Vouched human (`by === null`): allowed for any thread.
   * - Vouched thread inspecting itself (`by.threadId === targetThreadId`): allowed.
   * - Vouched orchestrator, task lead, slice lead, or project delegate of the target thread's task: allowed.
   * - Unvouched callers or unrelated/worker threads inspecting other threads: refused.
   */
  const canAccessThread = (by: Actor, targetThreadId: string): boolean => {
    if (by === null) return true;
    if (by.vouched === false) return false;
    if (by.threadId === targetThreadId) return true;
    const link = deps.store.threadLink(targetThreadId);
    if (link === null) return false;
    const task = deps.store.task(link.task_key);
    if (task === null) return false;
    if (
      deps.effectiveOrchestrator(task) === by.threadId ||
      deps.effectiveLead(task) === by.threadId ||
      deps.effectiveSliceLead(task) === by.threadId
    ) {
      return true;
    }
    return deps.store.projectDelegatesByThread(by.threadId).some((binding) => binding.project_id === task.project_id);
  };

  const assertThreadAccess = (by: Actor, targetThreadId: string): void => {
    if (by !== null && by.vouched === false) {
      throw new Forbidden(`Inspect thread ${targetThreadId}: caller thread identity is not vouched.`);
    }
    if (!canAccessThread(by, targetThreadId)) {
      throw new Forbidden(`Thread ${by?.threadId ?? "unknown"} is not authorized to access thread ${targetThreadId}.`);
    }
  };

  /** Read a thread's durable transcript snapshot, rechecking caller access after host reads and redacting secrets. */
  const threadTranscript = async (
    threadId: string,
    options: ReadThreadTranscriptOptions = {},
    by: Actor = null,
  ): Promise<ThreadTranscriptSnapshot> => {
    assertThreadAccess(by, threadId);
    const reader = deps.threads.readThreadTranscript;
    if (reader === undefined) {
      throw new FactoryError("Thread transcript inspection is not supported by this host.");
    }
    const transcript = await reader.call(deps.threads, threadId, options);
    // Recheck current access after host await before publishing the snapshot.
    assertThreadAccess(by, threadId);
    if (transcript === null) {
      throw new FactoryError(`There is no thread ${threadId}.`);
    }
    const meta = threadMetadata(threadId);
    return {
      ...redactTranscript(transcript, deps.getSecrets()),
      role: meta.role,
      taskKey: meta.taskKey,
      retired: meta.retired,
    };
  };

  /** Subscribe to live updates from an atomic snapshot baseline, rechecking access after host setup and redacting secrets. */
  const subscribeThread = async (
    threadId: string,
    onUpdate: (update: ThreadTranscriptUpdate) => void,
    options: ReadThreadTranscriptOptions = {},
    by: Actor = null,
    onAccessLost?: () => void,
  ): Promise<ThreadTranscriptSubscription> => {
    assertThreadAccess(by, threadId);
    const subscriber = deps.threads.subscribeThread;
    if (subscriber === undefined) {
      throw new FactoryError("Live thread subscriptions are not supported by this host.");
    }
    let detachHost: (() => void) | undefined;
    let revoked = false;
    const handle = await subscriber.call(
      deps.threads,
      threadId,
      (update) => {
        if (revoked) return;
        if (!canAccessThread(by, threadId)) {
          revoked = true;
          detachHost?.();
          onAccessLost?.();
          return;
        }
        onUpdate(redactTranscriptUpdate(update, deps.getSecrets()));
      },
      options,
    );
    if (handle === null) {
      assertThreadAccess(by, threadId);
      throw new FactoryError(`There is no thread ${threadId}.`);
    }
    detachHost = handle.unsubscribe;
    if (revoked) {
      handle.unsubscribe();
      assertThreadAccess(by, threadId);
    }
    try {
      // Recheck current access after host await before returning the baseline snapshot.
      assertThreadAccess(by, threadId);
    } catch (error) {
      handle.unsubscribe();
      throw error;
    }
    const meta = threadMetadata(threadId);
    return {
      transcript: {
        ...redactTranscript(handle.snapshot, deps.getSecrets()),
        role: meta.role,
        taskKey: meta.taskKey,
        retired: meta.retired,
      },
      unsubscribe: handle.unsubscribe,
    };
  };

  return {
    threadMetadata,
    canAccessThread,
    assertThreadAccess,
    threadTranscript,
    subscribeThread,
  };
}

export interface AgentThreadSummary {
  threadId: string;
  role: "worker" | "reviewer" | "orchestrator" | "delegate" | "lead";
  targetLabel: string;
  taskKey: string | null;
  projectId: string | null;
  retired: boolean;
  model: string | null;
  tokens: number | null;
  state: "active" | "idle" | "retired";
  activeTool: string | null;
}

/**
 * List all Factory thread bindings across project delegates and task threads, keyed by
 * `(role, projectId, taskKey, threadId)` so multi-project delegates and multi-role threads
 * preserve every binding, enriched with live host status, usage, and model config.
 */
export async function listAgentThreadSummaries(
  store: Store,
  threadsHost: ThreadsHost | undefined,
): Promise<AgentThreadSummary[]> {
  const raw = new Map<
    string,
    {
      threadId: string;
      role: AgentThreadSummary["role"];
      targetLabel: string;
      taskKey: string | null;
      projectId: string | null;
      retired: boolean;
      model: string | null;
    }
  >();

  const bindingKey = (
    role: AgentThreadSummary["role"],
    projectId: string | null,
    taskKey: string | null,
    threadId: string,
  ): string => `${role}:${projectId ?? ""}:${taskKey ?? ""}:${threadId}`;

  for (const del of store.listProjectDelegates()) {
    const model = del.provider_id && del.model ? `${del.provider_id}/${del.model}` : del.model;
    raw.set(bindingKey("delegate", del.project_id, null, del.thread_id), {
      threadId: del.thread_id,
      role: "delegate",
      targetLabel: del.project_id,
      taskKey: null,
      projectId: del.project_id,
      retired: false,
      model: model ?? null,
    });
  }

  for (const task of store.tasks()) {
    for (const link of store.taskThreads(task.key)) {
      const k = bindingKey(link.kind, task.project_id, task.key, link.thread_id);
      const existing = raw.get(k);
      if (existing === undefined || (existing.retired && link.retired === 0)) {
        raw.set(k, {
          threadId: link.thread_id,
          role: link.kind,
          targetLabel: task.key,
          taskKey: task.key,
          projectId: task.project_id,
          retired: link.retired === 1,
          model: existing?.model ?? null,
        });
      }
    }
    if (task.worker_thread_id) {
      const k = bindingKey("worker", task.project_id, task.key, task.worker_thread_id);
      if (!raw.has(k)) {
        raw.set(k, {
          threadId: task.worker_thread_id,
          role: "worker",
          targetLabel: task.key,
          taskKey: task.key,
          projectId: task.project_id,
          retired: false,
          model: null,
        });
      }
    }
    if (task.orchestrator_thread_id) {
      const k = bindingKey("orchestrator", task.project_id, task.key, task.orchestrator_thread_id);
      if (!raw.has(k)) {
        raw.set(k, {
          threadId: task.orchestrator_thread_id,
          role: "orchestrator",
          targetLabel: task.key,
          taskKey: task.key,
          projectId: task.project_id,
          retired: false,
          model: null,
        });
      }
    }
    if (task.lead_thread_id) {
      const k = bindingKey("lead", task.project_id, task.key, task.lead_thread_id);
      if (!raw.has(k)) {
        raw.set(k, {
          threadId: task.lead_thread_id,
          role: "lead",
          targetLabel: task.key,
          taskKey: task.key,
          projectId: task.project_id,
          retired: false,
          model: null,
        });
      }
    }
  }

  const entries = [...raw.values()];
  // Deduplicate host lookups per unique threadId.
  const uniqueIds = [...new Set(entries.map((e) => e.threadId))];
  const liveByThread = new Map<
    string,
    {
      model: string | null;
      tokens: number | null;
      state: "active" | "idle";
      activeTool: string | null;
    }
  >();

  await Promise.all(
    uniqueIds.map(async (threadId) => {
      const [status, usage, config] = await Promise.all([
        threadsHost && typeof threadsHost.status === "function"
          ? threadsHost.status(threadId).catch(() => null)
          : Promise.resolve(null),
        threadsHost && typeof threadsHost.usage === "function"
          ? threadsHost.usage(threadId).catch(() => null)
          : Promise.resolve(null),
        threadsHost && typeof threadsHost.config === "function"
          ? threadsHost.config(threadId).catch(() => null)
          : Promise.resolve(null),
      ]);
      const configModel =
        config?.providerId && config?.model
          ? `${config.providerId}/${config.model}`
          : config?.model ?? null;
      liveByThread.set(threadId, {
        model: configModel,
        tokens: usage?.totalTokens ?? null,
        state: status?.state === "active" ? "active" : "idle",
        activeTool: status?.activeTools[0] ?? null,
      });
    }),
  );

  return entries
    .map((entry): AgentThreadSummary => {
      const live = liveByThread.get(entry.threadId);
      const state: AgentThreadSummary["state"] = entry.retired ? "retired" : (live?.state ?? "idle");
      return {
        ...entry,
        model: live?.model ?? entry.model,
        tokens: live?.tokens ?? null,
        state,
        activeTool: entry.retired ? null : (live?.activeTool ?? null),
      };
    })
    .sort((a, b) => Number(a.retired) - Number(b.retired));
}

const STAGE_START_EVENTS_BY_PHASE: Record<string, readonly string[]> = {
  building: ["worker", "stage_passed", "slot_admitted", "started", "gate_failed", "merge_failed"],
  gating: ["submitted"],
  merging: ["stage_passed"],
  shaping: ["created"],
};

/**
 * Compute the activity start timestamp for each open task from the latest stage/phase entry event
 * (so reused workers across stages and returns from failed gates/merges reflect the new stage/attempt
 * start time and unrelated edits like priority do not reset elapsed time), falling back to the active
 * stage thread link or `task.created_at`.
 */
export function computeTaskActivityStarts(store: Store): Record<string, number> {
  const starts: Record<string, number> = {};
  for (const task of store.tasks()) {
    const kinds = STAGE_START_EVENTS_BY_PHASE[task.phase];
    if (kinds !== undefined && kinds.length > 0) {
      const eventAt = store.latestTaskEventAt(task.key, kinds);
      if (eventAt !== null) {
        starts[task.key] = eventAt;
        continue;
      }
    }
    const links = store.taskThreads(task.key);
    const activeStageLinks = links.filter((l) => l.stage_index === task.stage_index && l.retired === 0);
    if (activeStageLinks.length > 0) {
      starts[task.key] = Math.min(...activeStageLinks.map((l) => l.created_at));
    } else if (links.length > 0) {
      starts[task.key] = links[links.length - 1]!.created_at;
    } else {
      starts[task.key] = task.created_at;
    }
  }
  return starts;
}
