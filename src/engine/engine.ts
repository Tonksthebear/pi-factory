// The Factory engine: tasks from create to local merge, over a FactoryHost.
//
//   queued ──start──▶ building ──submit──▶ gating ──every item passes──▶ merging ──merged──▶ done
//                        ▲                   │ (not the last stage: building, next stage)  │
//                        └──item fails───────┘                                             │
//                        └──merge conflict, refusal, or a branch past the gated commit──────┘
//   queued, building, gating ──cancel──▶ cancelled
//
// The database enforces those transitions (MIGRATIONS[3]). Every method that writes follows one rule: host work (an
// await) first, then, synchronously in one transaction, recheck that the task is still where the work started
// (phase, round, stage, worker, run) and write. No await sits between a recheck and its write.
//
// A side effect that a state change implies (a message to a thread, a worker's start, a thread's stop, a finished
// task's cleanup) is written to the outbox (MIGRATIONS[11], `effects`) in the same transaction as the change, and
// delivered after it commits (#drain). A crash between the two leaves the effect pending, and recover() delivers it.
// A replay never repeats a write: an effect that writes state (start_worker, cleanup) settles itself in the same
// transaction as its writes, and the others are idempotent (a message carries the effect's id as its requestId, so
// pi-durable admits it once; a stop of a stopped thread changes nothing). A delivery that throws stays pending, counts
// an attempt, is recorded on the task, and holds back the task's later effects; after EFFECT_ATTEMPTS it fails, and
// recover() puts failed effects back in the queue.
//
// The gate judges one commit, the run's commit_sha: checks require the checkout's HEAD to be it, the reviewer reads
// its diff and its answer counts only while HEAD is still it, and the merge merges exactly that commit after checking
// that the branch did not move past it.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { FactoryError, Forbidden, RetiredThreadError } from "../errors.js";
import { isInsideProtectedDir } from "../host/sandbox.js";
import type {
  FactoryHost,
  ProtectedPathRuleSet,
  ReadThreadTranscriptOptions,
  ThreadStatus,
  ThreadTranscriptUpdate,
  ThreadUsage,
} from "../host/types.js";
import {
  computeTaskActivityStarts,
  createThreadTranscriptService,
  listAgentThreadSummaries,
  type AgentThreadSummary,
  type ThreadTranscriptSnapshot,
  type ThreadTranscriptSubscription,
} from "./thread-transcript.js";

export type { AgentThreadSummary, ProtectedPathRuleSet, ThreadTranscriptSnapshot, ThreadTranscriptSubscription };
import type { TaskPhase } from "../store/migrations.js";
import {
  Store,
  type CardRow,
  type EffectRow,
  type GateResultRow,
  type GateRunRow,
  type OverlapPolicy,
  type ProjectDelegateRow,
  type ProjectPersonNoteRow,
  type ProjectRow,
  type SwapRole,
  type TaskReworkLinkRow,
  type TaskRow,
  type TestRunRow,
  type ThreadLinkRow,
} from "../store/store.js";
import {
  cardHolderLabel,
  createDelegation,
  formatHolderCardPrompt,
  matchSlice,
  type SliceView,
} from "./delegation.js";
import { createMessaging } from "./messaging.js";
import {
  builtinPipeline,
  expandProjectChecks,
  isBuiltinPipelineId,
  loosens,
  MAX_PROJECT_CHECKS,
  modelFamily,
  parseExpandedPipeline,
  parsePipeline,
  PROTECTED_PATHS_RESULT_ID,
  type DefaultRoleModels,
  type Pipeline,
  type QuestionItem,
  type SavedPipeline,
  type Stage,
} from "./pipeline.js";
import { cancelledWith } from "./goal-tree.js";
import { createPipelineLibrary, type PipelineListEntry } from "./pipeline-library.js";
import type { ProposedTask } from "./planner.js";
import { PRIORITY_MAX, PRIORITY_MIN } from "./priority.js";
import {
  amendmentMessage,
  findingsMessage,
  goalVerifyContext,
  proofsOf,
  reviewerInstructions,
  reviewMessage,
  stageMessage,
  workerInstructions,
} from "./prompts.js";
import { parseRoleAgents, withRoleAgents, type RoleAgent, type RoleAgents } from "./role-agents.js";
import { createRoleSwap, type SwapThreadInput, type SwapThreadResult } from "./role-swap.js";
import { DEFAULT_PIN, dependencyCycle, leavesRepository, normalizeGlob, pickReadyTasks, type SchedulableTask } from "./scheduler.js";
import { actorWords, createProjectSettings, matchedProtectedPaths } from "./settings.js";
import { ORCHESTRATOR_ROLE, resolveShapingAgents, SHAPING_REVIEWER_ROLE, type ShapingAgents } from "./shaping-settings.js";
import { StopManager } from "./stops.js";
import { createSlotAdmission } from "./slot-admission.js";
import { createTickets } from "./tickets.js";
import { createWatches, type EventsInput, type EventsResult, type WatchInput, type WatchView } from "./watches.js";

/** Who acts: a thread the host vouches for (a tool call or daemon bearer token), or null for the person (a command). */
export type Actor = { threadId: string; vouched?: boolean } | null;

export const PI_FACTORY_TOKEN_ENV = "PI_FACTORY_TOKEN";
export const PI_FACTORY_SOCKET_ENV = "PI_FACTORY_SOCKET";

const hashToken = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

export interface EngineOptions {
  /** Tasks that work at once (building, gating, merging); more wait queued. Default 4. */
  maxRunning?: number;
  /** Where a task's worktree goes; default `<repo>/../<repo name>-factory/<key>`. */
  worktreePath?: (project: ProjectRow, key: string) => string;
  /** Time limit of one check command. Default 10 minutes. */
  checkTimeoutMs?: number;
  /** Optional daemon Unix socket path injected into spawned threads' environment as PI_FACTORY_SOCKET. */
  daemonSocketPath?: string;
  /** Optional default cross-family worker/reviewer models used by built-in pipeline presets. */
  defaultRoleModels?: DefaultRoleModels;
}

export interface Evidence {
  criterion: number;
  evidence: string;
}

export interface CardOption {
  id: string;
  label: string;
}

export interface TaskDetail {
  task: TaskRow;
  pipeline: Pipeline;
  stage: Stage;
  children: TaskRow[];
  reworkLinks: TaskReworkLinkRow[];
  regressions: TaskReworkLinkRow[];
  runs: (GateRunRow & { results: GateResultRow[] })[];
  cards: CardRow[];
  /** Side effects not delivered yet (pending) or given up on (failed), with their attempts and last error. */
  effects: EffectRow[];
  threads: (ThreadLinkRow & { status: ThreadStatus | null; usage: ThreadUsage | null })[];
}

const ENDED: readonly TaskPhase[] = ["done", "cancelled"];
const WORKING: readonly TaskPhase[] = ["building", "gating", "merging"];
const short = (commit: string | null) => (commit ?? "?").slice(0, 12);
/** Deliveries of one effect before it fails (until the next recover()). */
export const EFFECT_ATTEMPTS = 5;

export class Engine {
  readonly store: Store;
  readonly stops: StopManager;
  readonly roles: ReturnType<typeof createRoleSwap>;
  /** Failures of background work (a gate step, a merge, an effect), also recorded as events. */
  readonly errors: Error[] = [];
  readonly #inflight = new Set<Promise<unknown>>();
  /** Tasks whose worktree creation is in flight, mapped to the base branch reserved by schedule(). */
  readonly #starting = new Map<string, string>();
  readonly #pipelineLib: ReturnType<typeof createPipelineLibrary>;
  readonly #settings: ReturnType<typeof createProjectSettings>;
  readonly #delegation: ReturnType<typeof createDelegation>;
  readonly #watches: ReturnType<typeof createWatches>;
  readonly #messaging: ReturnType<typeof createMessaging>;
  readonly #tickets: ReturnType<typeof createTickets>;
  readonly #slots: ReturnType<typeof createSlotAdmission>;
  /** Track active pause/unblocks hold reasons per thread so scheduler admission can release held workers cleanly. */
  readonly #pausedThreadHolds = new Map<string, Set<string>>();
  readonly #pendingEmits: { id: number; taskKey: string | null; kind: string; actor: string; body: string }[] = [];
  readonly #interactiveSubscriberCounts = new Map<string, number>();
  readonly #maxRunning: number;
  readonly #checkTimeoutMs: number;
  readonly #worktreePath: (project: ProjectRow, key: string) => string;
  readonly #daemonSocketPath: string | undefined;
  readonly #defaultRoleModels: DefaultRoleModels | undefined;
  /** Plaintext bearer tokens held in daemon process memory only (SQLite stores SHA-256 hashes only). */
  readonly #liveTokens = new Map<string, string>();
  /** All runtime secrets (issued thread tokens and daemon human tokens) scrubbed from transcripts and updates. */
  readonly #redactedSecrets = new Set<string>();
  readonly #threadTranscripts: ReturnType<typeof createThreadTranscriptService>;
  /** Tasks whose checkout repair failed on startup; held out of dispatch/gating/merging until repaired. */
  readonly #brokenWorktrees = new Set<string>();
  /** Gate runs and task merges currently executing in-process so live repair() never duplicates them. */
  readonly #activeGates = new Set<number>();
  readonly #activeMerges = new Set<string>();
  #repairing: Promise<{ readiness: "starting" | "ready" | "degraded"; brokenWorktrees: string[] }> | null = null;
  /** The outbox delivers one effect at a time, in id order. */
  #draining: Promise<void> = Promise.resolve();
  #drainScheduled = false;
  #ready: Promise<void> = Promise.resolve();
  #readiness: "starting" | "ready" | "degraded" = "ready";

  constructor(
    private readonly host: FactoryHost,
    options: EngineOptions = {},
  ) {
    this.store = new Store(host.storage, () => host.now());
    this.#maxRunning = options.maxRunning ?? 4;
    this.#checkTimeoutMs = options.checkTimeoutMs ?? 10 * 60_000;
    this.#worktreePath = options.worktreePath ?? ((project, key) => join(dirname(project.repo_path), `${basename(project.repo_path)}-factory`, key));
    this.#daemonSocketPath = options.daemonSocketPath;
    this.#defaultRoleModels = options.defaultRoleModels;
    this.stops = new StopManager({
      store: this.store,
      host: this.host,
      atomic: (work, drain) => this.#atomic(work, drain),
      track: (work, what, taskKey) => this.#track(work, what, taskKey ?? null),
      revokeToken: (threadId) => void this.revokeToken(threadId),
      onConfirmed: (intent) => this.roles.onStopConfirmed(intent),
      onDeferred: (intent) => {
        this.#atomic(() => this.#event(intent.task_key, "stop_deferred", "factory", `Deferred strict idle stop of thread ${intent.thread_id}: active turn in progress.`), false);
      },
      onError: (error, intent) => {
        this.#fail(error, `Reconciling stop intent for thread ${intent.thread_id}`, intent.task_key, "stop_reconcile_failed");
      },
    });
    this.roles = createRoleSwap({
      store: this.store,
      host: this.host,
      stops: this.stops,
      atomic: (work, drain) => this.#atomic(work, drain),
      event: (taskKey, kind, actor, body) => this.#event(taskKey, kind, actor, body),
      message: (taskKey, threadId, body, role) => this.#message(taskKey, threadId, body, role),
      track: (work, what, taskKey) => this.#track(work, what, taskKey ?? null),
      fail: (error, what, taskKey) => void this.#fail(error, what, taskKey ?? null),
      issueToken: (threadId, role) => this.issueToken(threadId, role),
      refuseOwn: (by, on, what) => this.refuseOwn(by, on, what),
      refuseLoosening: (by, on, what) => this.refuseLoosening(by, on, what),
      onRoleAdopted: (info) => this.#delegation.transferCardsOnSwap(info),
    });
    this.#pipelineLib = createPipelineLibrary({
      store: this.store,
      project: (projectId) => this.#project(projectId),
      atomic: (work) => this.#atomic(work),
      event: (taskKey, kind, actor, body) => this.#event(taskKey, kind, actor, body),
    });
    this.#settings = createProjectSettings({
      store: this.store,
      project: (projectId) => this.#project(projectId),
      atomic: (work) => this.#atomic(work),
      event: (taskKey, kind, actor, body) => this.#event(taskKey, kind, actor, body),
      refuseLoosening: (by, on, what) => this.refuseLoosening(by, on, what),
      schedule: () => this.schedule(),
    });
    this.#delegation = createDelegation({
      store: this.store,
      now: () => this.host.now(),
      project: (projectId) => this.#project(projectId),
      loadTask: (key) => this.#load(key),
      atomic: (work, drain) => this.#atomic(work, drain),
      event: (taskKey, kind, actor, body) => this.#event(taskKey, kind, actor, body),
      message: (taskKey, threadId, body, role, cardId) => this.#message(taskKey, threadId, body, role, cardId),
      refuseOwn: (by, on, what) => this.refuseOwn(by, on, what),
      isWorkerInLineage: (threadId, task) => {
        const own = this.#heldWorkerTaskRow(threadId);
        return own !== null && this.#sameLineage(own, task);
      },
      ensureThreadToken: (threadId, role) => {
        if (this.store.tokenByThread(threadId) === null && !this.store.wasTokenRevoked(threadId)) {
          this.issueToken(threadId, role);
        }
      },
    });
    this.#watches = createWatches({
      store: this.store,
      host: this.host,
      project: (projectId) => this.#project(projectId),
      loadTask: (key) => this.#load(key),
      hasPipeline: (pipelineId) => this.#pipelineLib.pipelineById(pipelineId) !== null,
      canReceiveEvent: (threadId, taskKey) => this.canReceiveEvent(threadId, taskKey),
      eventScope: (threadId) => this.eventScope(threadId),
      atomic: (work, drain) => this.#atomic(work, drain),
      event: (taskKey, kind, actor, body) => this.#event(taskKey, kind, actor, body),
      track: (work, what, taskKey) => this.#track(work, what, taskKey ?? null),
      onError: (error, watch) =>
        void this.#fail(
          error,
          `Delivering watch ${watch.id} to thread ${watch.thread_id}`,
          watch.scope_kind === "task" ? watch.scope : null,
          "watch_delivery_failed",
        ),
    });
    this.#messaging = createMessaging({
      store: this.store,
      host: this.host,
      loadTask: (key) => this.#load(key),
      effectiveOrchestrator: (task) => this.#delegation.effectiveOrchestrator(task),
      atomic: (work, drain) => this.#atomic(work, drain),
      event: (taskKey, kind, actor, body) => this.#event(taskKey, kind, actor, body),
      message: (taskKey, threadId, body, role) => this.#message(taskKey, threadId, body, role),
      track: (work, what, taskKey) => this.#track(work, what, taskKey ?? null),
      fail: (error, what, taskKey, kind) => void this.#fail(error, what, taskKey ?? null, kind),
    });
    this.#tickets = createTickets({
      store: this.store,
      host: this.host,
      defaultRoleModels: this.#defaultRoleModels,
      activeGates: this.#activeGates,
      project: (projectId) => this.#project(projectId),
      loadTask: (key) => this.#load(key),
      currentRun: (runId) => this.#current(runId),
      pipelineById: (id) => this.pipelineById(id),
      resolveDefaultPipeline: (project) => this.#resolveDefaultPipeline(project),
      resolvePipelineForProject: (projectId, source) => this.#resolvePipelineForProject(projectId, source),
      withDefaultRoleModels: (pipeline) => this.#withDefaultRoleModels(pipeline),
      validatePipelineChecksInTx: (projectId, pipeline) => this.#validatePipelineChecksInTx(projectId, pipeline),
      validateDependenciesInTx: (projectId, taskKey, dependsOn, parentKey) => this.#validateDependenciesInTx(projectId, taskKey, dependsOn, parentKey),
      effectiveLead: (task) => this.#delegation.effectiveLead(task),
      shapingAgents: (projectId) => this.shapingAgents(projectId),
      isPaused: (task) => this.#isPaused(task),
      holdThreadForWait: (threadId, reason) => this.#holdThreadForPause(threadId, reason),
      refuseOwn: (by, on, what) => this.refuseOwn(by, on, what),
      issueToken: (threadId, role) => this.issueToken(threadId, role),
      atomic: (work, drain) => this.#atomic(work, drain),
      event: (taskKey, kind, actor, body) => this.#event(taskKey, kind, actor, body),
      message: (taskKey, threadId, body, role, cardId) => this.#message(taskKey, threadId, body, role, cardId),
      track: (work, what, taskKey) => this.#track(work, what, taskKey ?? null),
      schedule: () => this.schedule(),
    });
    this.#slots = createSlotAdmission({
      store: this.store,
      isGoal: (task) => this.#isGoal(task),
      isPaused: (task) => this.#isPaused(task),
      pauseOwnerKeys: (task) => this.#pauseOwnerKeys(task),
      releasesSlot: (task) => this.#releasesSlot(task),
      isBrokenWorktree: (key) => this.#brokenWorktrees.has(key),
      hasActiveGate: (runId) => this.#activeGates.has(runId),
      hasActiveMerge: (key) => this.#activeMerges.has(key),
      isThreadPausedHeld: (threadId) =>
        this.#pausedThreadHolds.has(threadId) || this.host.threads.isHeld?.(threadId) === true,
      stageOf: (task) => this.#stage(task),
      loadTask: (key) => this.#load(key),
      atomic: (work, drain) => this.#atomic(work, drain),
      flushAfterCommit: () => {
        this.#drain();
        this.#watches.scheduleDelivery();
      },
      event: (taskKey, kind, actor, body) => this.#event(taskKey, kind, actor, body),
      message: (taskKey, threadId, body, role, stageIndex) => this.#message(taskKey, threadId, body, role, null, stageIndex),
      unholdThreadPauses: (threadId) => this.#unholdThreadPauses(threadId),
      startSlotWaitingCheckout: (key, reservedBase, waveFailed) => {
        this.#starting.set(key, reservedBase);
        this.#track(
          this.#startSlotWaiting(key, reservedBase)
            .catch((error) => {
              waveFailed.add(key);
              throw error;
            })
            .finally(() => {
              this.#starting.delete(key);
              this.schedule(waveFailed);
            }),
          `Starting checkout for ${key}`,
          key,
        );
      },
      dispatchGate: (runId, taskKey) => this.#track(this.#runGate(runId), `Resuming gate of ${taskKey}`, taskKey),
      dispatchMerge: (key) => this.#track(this.#merge(key), `Resuming merge of ${key}`, key),
    });
    this.#threadTranscripts = createThreadTranscriptService({
      store: this.store,
      threads: this.host.threads,
      effectiveOrchestrator: (task) => this.#delegation.effectiveOrchestrator(task),
      effectiveLead: (task) => this.#delegation.effectiveLead(task),
      effectiveSliceLead: (task) => this.#delegation.effectiveSliceLead(task),
      getSecrets: () => [...this.#redactedSecrets],
    });
    this.host.threads.onThreadIdle?.((threadId) => {
      this.#track(this.#onThreadIdle(threadId), `Handling idle thread ${threadId}`);
    });
    // Inject each thread's random bearer token and daemon socket path via env var, and pass structured
    // root-anchored protected-path rules directly to the durable harness (preserving globs with commas/braces).
    this.host.threads.setThreadEnv?.((threadId) => {
      const token = this.tokenForThread(threadId);
      if (token === null && this.#daemonSocketPath === undefined) return undefined;
      return {
        ...(token === null ? {} : { [PI_FACTORY_TOKEN_ENV]: token }),
        ...(this.#daemonSocketPath === undefined ? {} : { [PI_FACTORY_SOCKET_ENV]: this.#daemonSocketPath }),
      };
    });
    this.host.threads.setThreadProtectedPaths?.((threadId) => this.protectedPathRulesFor({ threadId }));
  }

  // ── background work ─────────────────────────────────────────────────────────────────────────────────────────

  /** Record a background failure, on its task when it has one, so describe() and the task's events show it. */
  #fail(error: unknown, what: string, taskKey: string | null = null, kind = "error"): Error {
    const failure = error instanceof Error ? error : new Error(String(error));
    this.errors.push(failure);
    // No drain from here: a failed delivery is retried by the next state change or recover(), not in a loop.
    this.#atomic(() => this.#event(taskKey, kind, "factory", `${what}: ${failure.message}`), false);
    return failure;
  }

  #track(work: Promise<unknown>, what: string, taskKey: string | null = null): void {
    const tracked = work.catch((error: unknown) => void this.#fail(error, what, taskKey));
    this.#inflight.add(tracked);
    void tracked.finally(() => this.#inflight.delete(tracked));
  }

  /** Resolve once no engine work is in flight and every thread is idle: the Factory has nothing left to do now. */
  async settled(): Promise<void> {
    for (;;) {
      while (this.#inflight.size > 0) await Promise.allSettled([...this.#inflight]);
      await this.host.threads.waitForIdle();
      if (this.#inflight.size === 0) return;
    }
  }

  /** One synchronous transaction; its events reach the host's listeners, and its effects the outbox, once it committed. */
  #atomic<T>(work: () => T, drain = true): T {
    let result: T;
    try {
      result = this.store.atomic(work);
    } catch (error) {
      this.#pendingEmits.length = 0;
      throw error;
    }
    const emitted = this.#pendingEmits.splice(0);
    for (const event of emitted) this.host.events.emit({ ...event, at: this.host.now() });
    if (drain) {
      this.#drain();
      if (emitted.some((ev) => ev.kind !== "watch" && ev.kind !== "unwatch")) {
        this.#watches.scheduleDelivery();
      }
    }
    return result;
  }

  #event(taskKey: string | null, kind: string, actor: string, body: string): void {
    const row = this.store.insertEvent({ taskKey, kind, actor, body });
    this.#pendingEmits.push({ id: row.id, taskKey, kind, actor, body });
  }

  /** Register an active interactive Pi thread connected to the daemon event stream (ref-counted for multi-socket sessions). */
  registerInteractiveSubscriber(threadId: string): () => void {
    this.#interactiveSubscriberCounts.set(threadId, (this.#interactiveSubscriberCounts.get(threadId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.#interactiveSubscriberCounts.get(threadId) ?? 1) - 1;
      if (count > 0) {
        this.#interactiveSubscriberCounts.set(threadId, count);
        return;
      }
      this.#interactiveSubscriberCounts.delete(threadId);
      // When the last interactive socket for a non-durable holder disconnects, escalate any open cards it still holds.
      if (!/^\d+$/.test(threadId)) {
        try {
          if (this.store.openCardsHeldBy(threadId).length > 0) {
            this.#delegation.escalateHeldCardsForThread(threadId, `Holder interactive session ${threadId} disconnected`);
          }
        } catch {
          // Ignore if store is already closing during shutdown.
        }
      }
    };
  }

  /**
   * Called after a durable thread completes a run (and during startup/live recovery for idle workers and agent-held cards):
   * 1. Escalates any unanswered open card held by that thread once that specific card's prompt has been delivered.
   * 2. Opens a stop card if an active current-stage building worker is idle without pending messages, submit, or ask.
   */
  async #onThreadIdle(threadId: string): Promise<void> {
    const status = await this.host.threads.status(threadId);
    if (status === null) {
      // Missing durable thread or disconnected interactive holder on restart: escalate non-blocked held cards if not live on socket.
      if (
        !this.#interactiveSubscriberCounts.has(threadId) &&
        this.store.openCardsHeldBy(threadId).some((c) => !this.#brokenWorktrees.has(c.task_key))
      ) {
        this.#delegation.escalateHeldCardsForThread(threadId, `Holder thread ${threadId} is unavailable`, {
          excludeTaskKeys: this.#brokenWorktrees,
        });
      }
      return;
    }
    if (status.state === "active" || status.queued > 0) return;

    // 1. Escalate unanswered cards held by this thread only when that specific card's prompt is no longer pending (skipping blocked worktrees).
    const heldCards = this.store.openCardsHeldBy(threadId);
    for (const card of heldCards) {
      if (this.#brokenWorktrees.has(card.task_key)) continue;
      const promptPending = this.store
        .effects(card.task_key)
        .some((e) => e.kind === "message" && e.card_id === card.id && e.thread_id === threadId && e.status === "pending");
      if (!promptPending) {
        this.#delegation.escalateHeldCardsForThread(threadId, "Holder thread finished turn without answering", {
          cardId: card.id,
          excludeTaskKeys: this.#brokenWorktrees,
        });
      }
    }

    // 2. Open a stop card if this thread is the active current-stage building worker that exited without submitting or asking.
    const own = this.#heldWorkerTaskRow(threadId);
    const link = own === null ? null : this.store.threadLink(threadId);
    if (
      own !== null &&
      !this.#brokenWorktrees.has(own.key) &&
      link !== null &&
      link.stage_index === own.stage_index &&
      own.phase === "building" &&
      !this.#isPaused(own) &&
      own.slot_waiting === 0 &&
      this.store.pendingRoleSwapForTask(own.key, "worker") === null &&
      this.store.stopIntent(threadId)?.status !== "pending" &&
      !this.store.effects(own.key).some((e) => (e.kind === "start_worker" || (e.kind === "message" && e.thread_id === threadId)) && e.status === "pending") &&
      this.store.cards({ taskKey: own.key, status: "open" }).length === 0
    ) {
      this.#delegation.openStopCard(own.key);
    }
  }

  // ── the outbox ──────────────────────────────────────────────────────────────────────────────────────────────

  /** A message to a thread, delivered once the current transaction commits. Inside a transaction. */
  #message(taskKey: string, threadId: string | null, body: string, role?: SwapRole, cardId?: string | null, stageIndex?: number | null): void {
    if (threadId !== null) {
      this.store.insertEffect({ taskKey, kind: "message", threadId, body, role: role ?? null, cardId: cardId ?? null, stageIndex: stageIndex ?? null });
    }
  }

  /** Deliver the pending effects, one at a time, after whatever delivery runs now. */
  #drain(): void {
    // Keep outbox dispatch behind startup reconciliation while recover() is reconciling worktrees/stops/swaps.
    if (this.#readiness === "starting" || this.#drainScheduled) return;
    this.#drainScheduled = true;
    const next = this.#draining.then(() => {
      this.#drainScheduled = false;
      return this.#deliverPending();
    });
    this.#draining = next.catch(() => undefined);
    this.#track(next, "Delivering effects");
  }

  /**
   * One pass over the pending effects in id order: each is tried at most once per pass, and a task whose effect failed
   * in this pass has its later effects held back, so its messages never arrive out of order. Effects that a delivery
   * adds are delivered in the same pass.
   */
  async #deliverPending(): Promise<void> {
    const tried = new Set<number>();
    const held = new Set<string>();
    for (;;) {
      const effect = this.store
        .pendingEffects()
        .find((each) => {
          if (tried.has(each.id) || held.has(each.task_key) || this.#brokenWorktrees.has(each.task_key)) return false;
          // Stop effects must deliver even if the target thread currently carries a pause hold;
          // start_worker effects reference the previous stage's thread and are gated by task pause/slot_waiting below.
          if (each.kind !== "stop_thread" && each.kind !== "start_worker" && each.thread_id !== null && this.host.threads.isHeld?.(each.thread_id)) {
            return false;
          }
          if (each.kind !== "stop_thread" && each.kind !== "cleanup") {
            const task = this.store.task(each.task_key);
            if (task !== null && this.#isPaused(task)) return false;
            if (each.kind === "start_worker" && task !== null && task.slot_waiting === 1) return false;
          }
          return true;
        });
      if (effect === undefined) return;
      tried.add(effect.id);
      try {
        const outcome = await this.#deliver(effect);
        if (outcome === "retargeted") {
          // The same effect row now points to the replacement thread; deliver it in this pass before settling.
          tried.delete(effect.id);
          continue;
        }
        if (outcome === "deferred") {
          // A swap from this retired thread is still pending; keep the effect pending until adoption drains.
          held.add(effect.task_key);
          continue;
        }
        // start_worker and cleanup settled themselves with their writes; this settles the idempotent ones.
        this.store.settleEffect(effect.id);
      } catch (error) {
        held.add(effect.task_key);
        const message = error instanceof Error ? error.message : String(error);
        const status = this.store.failEffect(effect.id, message, EFFECT_ATTEMPTS);
        const what = status === "failed" ? `The Factory gave up delivering ${effect.kind} (effect ${effect.id}) after ${EFFECT_ATTEMPTS} attempts; a restart retries it` : `Delivering ${effect.kind} (effect ${effect.id}) failed; the Factory retries it`;
        this.#fail(error, what, effect.task_key, status === "failed" ? "effect_failed" : "effect_retry");
        if (
          status === "failed" &&
          effect.kind === "message" &&
          effect.thread_id !== null &&
          effect.card_id !== null
        ) {
          this.#delegation.escalateHeldCardsForThread(
            effect.thread_id,
            `Card prompt delivery failed after ${EFFECT_ATTEMPTS} attempts`,
            { cardId: effect.card_id },
          );
        }
      }
    }
  }

  async #deliver(effect: EffectRow): Promise<"done" | "retargeted" | "deferred"> {
    switch (effect.kind) {
      case "message":
        // Validate card prompts against current card state before dispatch so obsolete prompts are skipped.
        if (effect.card_id !== null) {
          const card = this.store.card(effect.card_id);
          if (card === null || card.status !== "open" || card.holder_thread_id !== effect.thread_id) {
            return "done";
          }
        }
        // Validate reviewer retry prompts (associated with gate run id in stage_index) against the waiting review
        // so closed or superseded reviews never receive obsolete prompts (while preserving swap-thread retargeting).
        if (effect.role === "respondent" && effect.card_id === null && effect.stage_index !== null) {
          const current = this.#current(effect.stage_index);
          const swapped =
            this.store.adoptedSwapFromThread(effect.thread_id!, { taskKey: effect.task_key, role: "respondent" }) !== null ||
            this.store.pendingSwapFromThread(effect.thread_id!, { taskKey: effect.task_key, role: "respondent" }) !== null;
          if (!swapped && (current === null || current.run.waiting_thread_id !== effect.thread_id)) {
            return "done";
          }
        }
        try {
          await this.host.threads.send(effect.thread_id!, effect.body!, { requestId: `factory-effect-${effect.id}` });
          return "done";
        } catch (error) {
          if (error instanceof RetiredThreadError) {
            const task = this.store.task(effect.task_key);
            if (task !== null && !ENDED.includes(task.phase)) {
              // Require the message's original role (persisted on effects.role, falling back to task_threads for
              // legacy rows) so swap lookups never cross roles even after adoption updates live task bindings.
              const originalLink = this.store.taskThreads(task.key).find((l) => l.thread_id === effect.thread_id);
              const originalRole: SwapRole | null =
                effect.role ??
                (originalLink?.kind === "worker"
                  ? "worker"
                  : originalLink?.kind === "reviewer"
                    ? "respondent"
                    : null);
              if (originalRole !== null) {
                const swapFilter = { taskKey: task.key, role: originalRole };
                let cursor = effect.thread_id!;
                let hops = 0;
                while (hops < 10) {
                  const adopted = this.store.adoptedSwapFromThread(cursor, swapFilter);
                  if (adopted === null || adopted.to_thread_id === null || adopted.to_thread_id === cursor) break;
                  cursor = adopted.to_thread_id;
                  hops++;
                }
                // Keep the effect pending if a swap for this exact (task, role) binding has not adopted yet.
                if (this.store.pendingSwapFromThread(cursor, swapFilter) !== null) {
                  return "deferred";
                }
                let replacement: string | null = cursor !== effect.thread_id ? cursor : null;
                if (replacement === null && originalRole === "worker" && task.worker_thread_id !== null && task.worker_thread_id !== effect.thread_id) {
                  if (originalLink?.kind === "worker" && originalLink.stage_index === task.stage_index) {
                    replacement = task.worker_thread_id;
                  }
                }
                if (replacement !== null && replacement !== effect.thread_id) {
                  // For card prompts, role adoption already transfers the card and queues a fresh prompt for the
                  // replacement holder; settle this obsolete pre-adoption prompt instead of retargeting a duplicate.
                  if (effect.card_id !== null) {
                    return "done";
                  }
                  this.#atomic(() => {
                    this.store.retargetEffect(effect.id, replacement!);
                    this.#event(
                      effect.task_key,
                      "message_rerouted_after_retire",
                      "factory",
                      `Rerouted undelivered message (effect ${effect.id}) from retired thread ${effect.thread_id} to replacement thread ${replacement}.`,
                    );
                  }, false);
                  return "retargeted";
                }
              }
            }
            this.#atomic(() => this.#event(effect.task_key, "message_skipped_retired", "factory", `Skipped undelivered message (effect ${effect.id}) to retired thread ${effect.thread_id}.`), false);
            if (effect.card_id !== null) {
              this.#delegation.escalateHeldCardsForThread(
                effect.thread_id!,
                `Holder thread ${effect.thread_id} is retired`,
                { cardId: effect.card_id },
              );
            }
            return "done";
          }
          const isMissingThread =
            error instanceof Error && /There is no thread|does not exist|not found/i.test(error.message);
          if (isMissingThread && effect.card_id !== null) {
            // Only skip escalation when the target is an active interactive Pi subscriber receiving notices over the socket.
            if (!this.#interactiveSubscriberCounts.has(effect.thread_id!)) {
              this.#atomic(
                () =>
                  this.#event(
                    effect.task_key,
                    "message_skipped_missing",
                    "factory",
                    `Skipped undelivered message (effect ${effect.id}) to missing thread ${effect.thread_id}.`,
                  ),
                false,
              );
              this.#delegation.escalateHeldCardsForThread(
                effect.thread_id!,
                `Holder thread ${effect.thread_id} is unavailable`,
                { cardId: effect.card_id },
              );
            }
            return "done";
          }
          throw error;
        }
      case "start_worker":
        return await this.#startWorker(effect);
      case "start_orchestrator":
        return await this.#tickets.startOrchestrator(effect);
      case "stop_thread":
        await this.host.threads.stop(effect.thread_id!);
        return "done";
      case "cleanup":
        await this.#cleanup(effect);
        return "done";
    }
  }

  // ── reads ───────────────────────────────────────────────────────────────────────────────────────────────────

  #load(key: string): TaskRow {
    const task = this.store.task(key);
    if (task === null) throw new FactoryError(`There is no task ${key}.`);
    return task;
  }

  pipelineOf(task: TaskRow): Pipeline {
    return JSON.parse(task.pipeline_json) as Pipeline;
  }

  #stage(task: TaskRow, index = task.stage_index): Stage {
    const stage = this.pipelineOf(task).stages[index];
    if (stage === undefined) throw new Error(`${task.key} has no stage ${index}.`);
    return stage;
  }

  task(key: string): TaskRow {
    return this.#load(key);
  }

  tasks(filter: { projectId?: string; phase?: TaskPhase } = {}): TaskRow[] {
    return this.store.tasks(filter);
  }

  async describe(key: string): Promise<TaskDetail> {
    const task = this.#load(key);
    const links = this.store.taskThreads(key);
    const threads = await Promise.all(links.map(async (link) => ({ ...link, status: await this.host.threads.status(link.thread_id), usage: await this.host.threads.usage(link.thread_id) })));
    return {
      task,
      pipeline: this.pipelineOf(task),
      stage: this.#stage(task),
      children: this.store.childTasks(key),
      reworkLinks: this.store.reworkLinksFor(key),
      regressions: this.store.regressionsOf(key),
      runs: this.store.runs(key).map((run) => ({ ...run, results: this.store.results(run.id) })),
      cards: this.store.cards({ taskKey: key }),
      effects: this.store.effects(key).filter((effect) => effect.status !== "done"),
      threads,
    };
  }

  // ── the self-judging rules ──────────────────────────────────────────────────────────────────────────────────

  /**
   * The task a thread actively builds as its current worker while that task has not ended.
   * Store reads only: the caller's write follows with no wait.
   */
  #heldWorkerTaskRow(threadId: string): TaskRow | null {
    const link = this.store.threadLink(threadId);
    if (link === null || link.kind !== "worker" || link.retired === 1) return null;
    const own = this.store.task(link.task_key);
    if (own === null || ENDED.includes(own.phase) || own.worker_thread_id !== threadId) return null;
    return own;
  }

  /**
   * Every open task a thread holds: its active worker task plus any open task or goal it orchestrates.
   * A reviewer judges the work and does not do it, so it holds nothing. Store reads only.
   */
  #heldTaskRows(threadId: string): TaskRow[] {
    const byKey = new Map<string, TaskRow>();
    const workerTask = this.#heldWorkerTaskRow(threadId);
    if (workerTask !== null) byKey.set(workerTask.key, workerTask);
    for (const task of this.store.tasks()) {
      if (ENDED.includes(task.phase)) continue;
      if (task.orchestrator_thread_id === threadId) byKey.set(task.key, task);
    }
    return [...byKey.values()];
  }

  /** Whether `a` and `b` are the same task or in the same goal/child ancestry lineage. */
  #sameLineage(a: TaskRow, b: TaskRow): boolean {
    if (a.key === b.key) return true;
    const seenA = new Set<string>([a.key]);
    let cur: TaskRow | null = a;
    while (cur.parent_key !== null && !seenA.has(cur.parent_key)) {
      if (cur.parent_key === b.key) return true;
      seenA.add(cur.parent_key);
      cur = this.store.task(cur.parent_key);
      if (cur === null) break;
    }
    const seenB = new Set<string>([b.key]);
    cur = b;
    while (cur.parent_key !== null && !seenB.has(cur.parent_key)) {
      if (cur.parent_key === a.key) return true;
      seenB.add(cur.parent_key);
      cur = this.store.task(cur.parent_key);
      if (cur === null) break;
    }
    return false;
  }

  heldTask(threadId: string, on: { projectId: string } | { task: TaskRow }): string | null {
    const held = this.#heldTaskRows(threadId);
    for (const own of held) {
      if ("projectId" in on) {
        if (own.project_id === on.projectId) return own.key;
      } else if (this.#sameLineage(own, on.task)) {
        return own.key;
      }
    }
    return null;
  }

  /** Return the active task keys and project IDs currently held by `threadId` (matching `heldTask`). */
  ownedScope(threadId: string): { taskKeys: string[]; projectIds: string[] } {
    const held = this.#heldTaskRows(threadId);
    return {
      taskKeys: held.map((t) => t.key),
      projectIds: [...new Set(held.map((t) => t.project_id))],
    };
  }

  /** Return the tasks, projects, and pipelines a thread is authorized to observe (worker, orchestrator, lead, slice, delegate, unreserved watches). */
  eventScope(threadId: string): {
    taskKeys: string[];
    projectIds: string[];
    pipelines: Array<{ pipelineId: string; projectId: string | null }>;
  } {
    const taskKeys = new Set<string>();
    const projectIds = new Set<string>();
    const pipelines: Array<{ pipelineId: string; projectId: string | null }> = [];
    const seenPipelines = new Set<string>();
    const own = this.#heldWorkerTaskRow(threadId);
    if (own !== null) taskKeys.add(own.key);

    for (const task of this.store.tasks()) {
      if (ENDED.includes(task.phase)) continue;
      if (
        this.#delegation.effectiveOrchestrator(task) === threadId ||
        this.#delegation.effectiveLead(task) === threadId ||
        this.#delegation.effectiveSliceLead(task) === threadId
      ) {
        taskKeys.add(task.key);
      }
    }
    for (const binding of this.store.projectDelegatesByThread(threadId)) {
      projectIds.add(binding.project_id);
    }
    const reserved = this.store.reservedWatchIds();
    for (const watch of this.store.watchesForThread(threadId)) {
      if (reserved.has(watch.id)) continue;
      if (watch.scope_kind === "task") taskKeys.add(watch.scope);
      if (watch.scope_kind === "project") {
        projectIds.add(watch.scope);
        if (watch.project_id !== null) projectIds.add(watch.project_id);
      }
      if (watch.scope_kind === "pipeline") {
        const key = `${watch.scope}\0${watch.project_id ?? "*"}`;
        if (!seenPipelines.has(key)) {
          seenPipelines.add(key);
          pipelines.push({ pipelineId: watch.scope, projectId: watch.project_id });
        }
      }
    }
    return { taskKeys: [...taskKeys], projectIds: [...projectIds], pipelines };
  }

  /**
   * Whether `threadId` is authorized to receive an event or card notice for `taskKey`:
   * - Active worker, orchestrator, task lead, or slice lead for `taskKey`
   * - Project delegate for `taskKey`'s project
   * - Active, non-reserved thread watch targeting `taskKey`, its project, or its pipeline
   */
  canReceiveEvent(threadId: string, taskKey: string | null): boolean {
    if (taskKey === null) return false;
    const scope = this.eventScope(threadId);
    if (scope.taskKeys.includes(taskKey)) return true;
    const task = this.store.task(taskKey);
    if (task === null) return false;
    if (scope.projectIds.includes(task.project_id)) return true;
    for (const p of scope.pipelines) {
      if (task.pipeline_id === p.pipelineId && (p.projectId === null || p.projectId === task.project_id)) {
        return true;
      }
    }
    return false;
  }

  /** Register a runtime secret (such as daemon humanToken) so it is always redacted from transcripts and updates. */
  registerRedactedSecret(secret: string): () => void {
    this.#redactedSecrets.add(secret);
    return () => this.#redactedSecrets.delete(secret);
  }

  threadMetadata(threadId: string): { role: string | null; taskKey: string | null; retired: boolean } {
    return this.#threadTranscripts.threadMetadata(threadId);
  }

  canAccessThread(by: Actor, targetThreadId: string): boolean {
    return this.#threadTranscripts.canAccessThread(by, targetThreadId);
  }

  assertThreadAccess(by: Actor, targetThreadId: string): void {
    this.#threadTranscripts.assertThreadAccess(by, targetThreadId);
  }

  threadTranscript(
    threadId: string,
    options: ReadThreadTranscriptOptions = {},
    by: Actor = null,
  ): Promise<ThreadTranscriptSnapshot> {
    return this.#threadTranscripts.threadTranscript(threadId, options, by);
  }

  subscribeThread(
    threadId: string,
    onUpdate: (update: ThreadTranscriptUpdate) => void,
    options: ReadThreadTranscriptOptions = {},
    by: Actor = null,
    onAccessLost?: () => void,
  ): Promise<ThreadTranscriptSubscription> {
    return this.#threadTranscripts.subscribeThread(threadId, onUpdate, options, by, onAccessLost);
  }

  /** A thread never loosens the gate of a task it holds; the person and other threads may. Synchronous. */
  refuseLoosening(by: Actor, on: { projectId: string } | { task: TaskRow }, what: string): void {
    if (by === null) return;
    if (by.vouched === false) throw new Forbidden(`${what}: caller thread identity is not vouched.`);
    const held = this.heldTask(by.threadId, on);
    if (held !== null) throw new Forbidden(`${what} would loosen the gate of ${held}, which this thread works on. A thread never loosens the gate of a task it holds: the person or another thread can make this change.`);
  }

  /** A thread never answers a card of, resumes, cancels or judges a task it holds. Synchronous. */
  refuseOwn(by: Actor, on: { projectId: string } | { task: TaskRow }, what: string): void {
    if (by === null) return;
    if (by.vouched === false) throw new Forbidden(`${what}: caller thread identity is not vouched.`);
    const held = this.heldTask(by.threadId, on);
    if (held !== null) throw new Forbidden(`${what}: this thread works on ${held}, and a thread never does that to a task it holds. The person or another thread can.`);
  }

  // ── per-thread bearer tokens (server-side vouched identity) ─────────────────────────────────────────────────

  /**
   * Issue a per-thread random bearer token. SQLite stores only its SHA-256 hash (never plaintext), while the live
   * plaintext token stays in daemon process memory for env injection (never in prompts).
   */
  issueToken(threadId: string, role: string): string {
    const token = randomBytes(32).toString("hex");
    this.store.insertToken({ tokenHash: hashToken(token), token: "", threadId, role });
    this.#liveTokens.set(threadId, token);
    this.#redactedSecrets.add(token);
    return token;
  }

  /** Verify a bearer token using constant-time hash comparison; returns vouched thread identity or null. */
  verifyToken(token: string): { threadId: string; role: string } | null {
    if (token.trim() === "") return null;
    const digest = hashToken(token);
    const row = this.store.tokenByHash(digest);
    if (row === null) return null;
    const expected = Buffer.from(row.token_hash, "hex");
    const actual = Buffer.from(digest, "hex");
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
    return { threadId: row.thread_id, role: row.role };
  }

  revokeToken(threadId: string): boolean {
    this.#liveTokens.delete(threadId);
    return this.store.revokeToken(threadId);
  }

  tokenForThread(threadId: string): string | null {
    if (this.store.tokenByThread(threadId) === null) return null;
    return this.#liveTokens.get(threadId) ?? null;
  }

  // ── projects ────────────────────────────────────────────────────────────────────────────────────────────────

  #project(projectId: string): ProjectRow {
    const project = this.store.project(projectId);
    if (project === null) throw new FactoryError(`There is no project ${projectId}.`);
    return project;
  }

  addProject(input: { id: string; repoPath: string; keyPrefix: string; pipeline?: unknown }): ProjectRow {
    const pipelineJson = input.pipeline === undefined ? null : JSON.stringify(parsePipeline(input.pipeline));
    if (!/^[A-Z][A-Z0-9]{0,9}$/.test(input.keyPrefix)) throw new FactoryError("A key prefix is 1 to 10 capital letters and digits, starting with a letter.");
    this.#atomic(() => {
      if (this.store.project(input.id) !== null) throw new FactoryError(`There is a project ${input.id} already.`);
      this.store.insertProject({ id: input.id, repoPath: input.repoPath, keyPrefix: input.keyPrefix, defaultPipelineJson: pipelineJson });
      this.#event(null, "project", "person", `Project ${input.id} at ${input.repoPath}.`);
    });
    return this.store.project(input.id)!;
  }

  /** Set or remove a project check command. A thread that works on a task of the project never changes them. */
  setCheck(projectId: string, name: string, command: string | null, by: Actor): void {
    this.#atomic(() => {
      this.#project(projectId);
      this.refuseLoosening(by, { projectId }, `Changing the check command ${name}`);
      if (command !== null && this.store.check(projectId, name) === null && this.store.checks(projectId).length >= MAX_PROJECT_CHECKS) {
        throw new FactoryError(`A project has at most ${MAX_PROJECT_CHECKS} check commands.`);
      }
      this.store.setCheck(projectId, name, command);
      this.#event(null, "check", actorWords(by), command === null ? `Removed the check ${name} of ${projectId}.` : `The check ${name} of ${projectId} runs: ${command}`);
    });
  }

  // ── saved pipeline library ──────────────────────────────────────────────────────────────────────────────────

  #withDefaultRoleModels(pipeline: SavedPipeline): SavedPipeline {
    if (this.#defaultRoleModels === undefined || !isBuiltinPipelineId(pipeline.id)) return pipeline;
    return builtinPipeline(pipeline.id, this.#defaultRoleModels) ?? pipeline;
  }

  #resolveDefaultPipeline(project: ProjectRow): { pipeline: Pipeline; pipelineId: string | null } {
    const resolved = this.#pipelineLib.resolveDefault(project);
    if (resolved.pipelineId === null) return resolved;
    return { pipeline: this.#withDefaultRoleModels(resolved.pipeline as SavedPipeline), pipelineId: resolved.pipelineId };
  }

  pipelines(): PipelineListEntry[] {
    return this.#pipelineLib.pipelines().map((entry) => (entry.builtin ? { ...entry, pipeline: this.#withDefaultRoleModels(entry.pipeline) } : entry));
  }

  pipelineById(id: string): SavedPipeline | null {
    const found = this.#pipelineLib.pipelineById(id);
    return found === null ? null : this.#withDefaultRoleModels(found);
  }

  pipelineFor(projectId: string): Pipeline {
    return this.#resolveDefaultPipeline(this.#project(projectId)).pipeline;
  }

  savePipeline(input: unknown, by: Actor = null): SavedPipeline {
    return this.#pipelineLib.savePipeline(input, actorWords(by));
  }

  removePipeline(id: string, by: Actor = null): { id: string; resetProjects: number } {
    return this.#pipelineLib.removePipeline(id, actorWords(by));
  }

  usePipeline(projectId: string, pipelineId: string, by: Actor = null): { projectId: string; pipeline: SavedPipeline } {
    const res = this.#pipelineLib.usePipeline(projectId, pipelineId, actorWords(by));
    return { ...res, pipeline: this.#withDefaultRoleModels(res.pipeline) };
  }

  // ── project settings ────────────────────────────────────────────────────────────────────────────────────────

  baseBranch(projectId: string): string | null {
    return this.#settings.baseBranch(projectId);
  }

  setBaseBranch(projectId: string, branch: string | null, by: Actor = null): { projectId: string; baseBranch: string | null } {
    return this.#settings.setBaseBranch(projectId, branch, by);
  }

  projectLimit(projectId: string): number | null {
    return this.#settings.projectLimit(projectId);
  }

  setProjectLimit(projectId: string, maxWorkers: number | null, by: Actor = null): { projectId: string; limit: number | null } {
    return this.#settings.setProjectLimit(projectId, maxWorkers, by);
  }

  roleAgents(projectId: string): RoleAgents {
    return this.#settings.roleAgents(projectId);
  }

  setRoleAgent(projectId: string, role: string, agent: RoleAgent | null, by: Actor = null): { projectId: string; role: string; agent: RoleAgent | null; agents: RoleAgents } {
    return this.#settings.setRoleAgent(projectId, role, agent, by);
  }

  shapingAgents(projectId: string): ShapingAgents {
    this.#project(projectId);
    return resolveShapingAgents(projectId, parseRoleAgents(this.store.projectRoleAgents(projectId)), this.#defaultRoleModels);
  }

  setShapingAgent(projectId: string, role: "orchestrator" | "reviewer", agent: RoleAgent | null, by: Actor = null): ShapingAgents {
    const mapped = role === "orchestrator" ? ORCHESTRATOR_ROLE : SHAPING_REVIEWER_ROLE;
    this.setRoleAgent(projectId, mapped, agent, by);
    return this.shapingAgents(projectId);
  }

  keyPrefix(projectId: string): { projectId: string; keyPrefix: string; nextSeq: number; nextKey: string } {
    return this.#settings.keyPrefix(projectId);
  }

  setKeyPrefix(projectId: string, prefix: string, by: Actor = null): { projectId: string; keyPrefix: string; nextSeq: number; nextKey: string } {
    return this.#settings.setKeyPrefix(projectId, prefix, by);
  }

  /** Return a project's configured protected path globs (also exposed for extension tool_call hooks). */
  protectedPaths(projectId: string): string[] {
    return this.#settings.protectedPaths(projectId);
  }

  /**
   * Resolve effective protected path rule sets (each carrying its checkout or repository root) so extension
   * `tool_call` guards evaluate rules against the repository/worktree root even when invoked from subdirectories.
   */
  protectedPathRulesFor(context: { threadId?: string; cwd?: string }): ProtectedPathRuleSet[] {
    const byRoot = new Map<string, Set<string>>();
    const addRules = (root: string, raw: string) => {
      try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return;
        let bucket = byRoot.get(root);
        for (const item of parsed) {
          if (typeof item === "string" && item.trim() !== "") {
            if (bucket === undefined) {
              bucket = new Set<string>();
              byRoot.set(root, bucket);
            }
            bucket.add(item.trim());
          }
        }
      } catch {
        // Ignore malformed JSON.
      }
    };

    if (context.threadId !== undefined) {
      const own = this.#heldWorkerTaskRow(context.threadId);
      if (own !== null) {
        const project = this.store.project(own.project_id);
        const root = own.checkout_path ?? project?.repo_path;
        if (root !== undefined) {
          addRules(root, own.protected_paths_json);
          if (project !== null) addRules(root, project.protected_paths_json);
        }
      }
    }

    if (context.cwd !== undefined && context.cwd.trim() !== "") {
      for (const task of this.store.tasks()) {
        if (ENDED.includes(task.phase) || task.checkout_path === null) continue;
        if (isInsideProtectedDir(context.cwd, context.cwd, task.checkout_path)) {
          addRules(task.checkout_path, task.protected_paths_json);
          const project = this.store.project(task.project_id);
          if (project !== null) addRules(task.checkout_path, project.protected_paths_json);
        }
      }
      for (const project of this.store.projects()) {
        if (isInsideProtectedDir(context.cwd, context.cwd, project.repo_path)) {
          addRules(project.repo_path, project.protected_paths_json);
        }
      }
    }

    return [...byRoot.entries()].map(([root, paths]) => ({ root, paths: [...paths] }));
  }

  /**
   * Resolve effective protected path globs for an active thread and/or working directory.
   */
  protectedPathsFor(context: { threadId?: string; cwd?: string }): string[] {
    const merged = new Set<string>();
    for (const ruleSet of this.protectedPathRulesFor(context)) {
      for (const p of ruleSet.paths) merged.add(p);
    }
    return [...merged];
  }

  setProtectedPaths(
    projectId: string,
    update: { add?: readonly string[]; remove?: readonly string[]; clear?: boolean },
    by: Actor = null,
  ): { projectId: string; protectedPaths: string[] } {
    return this.#settings.setProtectedPaths(projectId, update, by);
  }

  sharedPaths(projectId: string): string[] {
    return this.#settings.sharedPaths(projectId);
  }

  setSharedPaths(projectId: string, globs: readonly string[], by: Actor = null): { projectId: string; sharedPaths: string[] } {
    return this.#settings.setSharedPaths(projectId, globs, by);
  }

  overlapPolicy(projectId: string): OverlapPolicy {
    return this.#settings.overlapPolicy(projectId);
  }

  setOverlapPolicy(projectId: string, policy: OverlapPolicy, by: Actor = null): { projectId: string; overlapPolicy: OverlapPolicy } {
    return this.#settings.setOverlapPolicy(projectId, policy, by);
  }

  /** Resolve project-checks placeholders and project role-agent overrides, then validate expanded pipeline invariants. */
  #resolvePipelineForProject(projectId: string, source: unknown): Pipeline {
    const parsed = parsePipeline(source);
    const expanded = expandProjectChecks(parsed, this.store.checks(projectId));
    const withAgents = withRoleAgents(expanded, parseRoleAgents(this.store.projectRoleAgents(projectId)));
    return parseExpandedPipeline(withAgents);
  }

  /** Whether a task is waiting on child tasks (a goal's children-done stage) and therefore releases its scheduler slot. */
  #releasesSlot(task: TaskRow): boolean {
    if (task.phase !== "building" && task.phase !== "gating") return false;
    const stage = this.pipelineOf(task).stages[task.stage_index];
    return stage !== undefined && stage.gate.some((item) => item.kind === "children-done");
  }

  /** Whether a parent task can still accept new child tasks (must be an active goal with a children-done stage not yet passed, and not drafting/shaping/in shaping review). */
  #canAcceptChildren(parent: TaskRow): { ok: true } | { ok: false; reason: string } {
    if (ENDED.includes(parent.phase)) {
      return { ok: false, reason: `Parent task ${parent.key} is ${parent.phase} and cannot accept new child tasks.` };
    }
    if (parent.phase === "drafting" || parent.phase === "shaping" || this.#isShapingReview(parent)) {
      return { ok: false, reason: `Parent task ${parent.key} is ${parent.phase === "gating" ? "in shaping review" : parent.phase} and cannot accept child tasks until shaping completes.` };
    }
    const stages = this.pipelineOf(parent).stages;
    const childrenStageIndex = stages.findIndex((stage) => stage.gate.some((item) => item.kind === "children-done"));
    if (childrenStageIndex === -1) {
      return { ok: false, reason: `Parent task ${parent.key} does not have a goal child-execution stage and cannot accept child tasks.` };
    }
    if (parent.stage_index > childrenStageIndex) {
      return { ok: false, reason: `Parent task ${parent.key} has already passed its child-execution stage and cannot accept new child tasks.` };
    }
    return { ok: true };
  }

  /** Validate every named project check referenced in a resolved pipeline. */
  #validatePipelineChecksInTx(projectId: string, pipeline: Pipeline): void {
    for (const stage of pipeline.stages) {
      for (const item of stage.gate) {
        if (item.kind === "check" && item.check !== undefined && this.store.check(projectId, item.check) === null) {
          throw new FactoryError(`The gate of ${stage.id} runs the check ${item.check}, which the project ${projectId} does not define.`);
        }
      }
    }
  }

  /** Whether a task is a goal (a multi-task goal from shaping or a pipeline with a children-done stage). */
  #isGoal(task: TaskRow): boolean {
    return task.shaped_kind === "goal" || this.pipelineOf(task).stages.some((stage) => stage.gate.some((item) => item.kind === "children-done"));
  }

  /** Whether a task is currently in its shaping review gate run. */
  #isShapingReview(task: TaskRow): boolean {
    return task.phase === "gating" && task.request !== null && task.shaped_kind !== null && this.store.runningRun(task.key)?.commit_sha === "shaping";
  }

  /** Return every key (self and all ancestors) with `paused === 1`. Store reads only. */
  #pauseOwnerKeys(task: TaskRow): string[] {
    const owners: string[] = [];
    let cur: TaskRow | null = task;
    const seen = new Set<string>();
    while (cur !== null && !seen.has(cur.key)) {
      if (cur.paused === 1) owners.push(cur.key);
      seen.add(cur.key);
      cur = cur.parent_key === null ? null : this.store.task(cur.parent_key);
    }
    return owners;
  }

  /** Whether `task` or any of its ancestor goals is paused (live synchronous store read). */
  #isPaused(task: TaskRow): boolean {
    return this.#pauseOwnerKeys(task).length > 0;
  }

  /** Unified execution guard: true when `task` is paused (self/ancestor) OR waiting for scheduler slot admission. */
  #isHeldFromRunning(task: TaskRow): boolean {
    return this.#isPaused(task) || task.slot_waiting === 1;
  }

  /** Whether `task` has any declared dependency whose phase is not yet `done`. */
  #hasUnmetDeps(task: TaskRow): boolean {
    const deps = JSON.parse(task.depends_on_json) as string[];
    return deps.some((depKey) => this.store.task(depKey)?.phase !== "done");
  }

  /** Track and apply a host pause hold on `threadId`. */
  #holdThreadForPause(threadId: string, reason: string): void {
    let reasons = this.#pausedThreadHolds.get(threadId);
    if (reasons === undefined) {
      reasons = new Set<string>();
      this.#pausedThreadHolds.set(threadId, reasons);
    }
    reasons.add(reason);
    void this.host.threads.hold?.(threadId, reason);
  }

  /** Release all tracked pause holds on `threadId`. */
  #unholdThreadPauses(threadId: string): void {
    const reasons = this.#pausedThreadHolds.get(threadId);
    if (reasons === undefined) return;
    this.#pausedThreadHolds.delete(threadId);
    for (const reason of reasons) {
      this.host.threads.unhold?.(threadId, reason);
    }
  }

  /** Release a specific pause hold reason from tracked threads (excluding any thread keys in `keepThreads`). */
  #unholdPauseReason(reason: string, keepThreads: ReadonlySet<string> = new Set()): void {
    for (const [threadId, reasons] of [...this.#pausedThreadHolds.entries()]) {
      if (keepThreads.has(threadId)) continue;
      if (reasons.delete(reason)) {
        this.host.threads.unhold?.(threadId, reason);
        if (reasons.size === 0) this.#pausedThreadHolds.delete(threadId);
      }
    }
  }

  /** Validate dependsOn keys for a task in `projectId` and check for dependency cycles. */
  #validateDependenciesInTx(projectId: string, taskKey: string, dependsOn: readonly string[], parentKey: string | null): string[] {
    const unique = [...new Set(dependsOn.map((dep) => dep.trim()).filter((dep) => dep !== ""))];
    const allTasks = this.store.tasks();
    const byKey = new Map(allTasks.map((t) => [t.key, t]));
    for (const dep of unique) {
      if (dep === taskKey) throw new FactoryError(`${taskKey} cannot depend on itself.`);
      const found = byKey.get(dep);
      if (found === undefined) throw new FactoryError(`There is no task ${dep} to depend on.`);
      if (found.project_id !== projectId) {
        throw new FactoryError(`${taskKey} cannot depend on ${dep}, which belongs to another project (${found.project_id}).`);
      }
    }
    if (unique.length > 0) {
      const board = allTasks.map((t) => ({
        key: t.key,
        dependsOn: t.key === taskKey ? unique : (JSON.parse(t.depends_on_json) as string[]),
        parentKey: t.key === taskKey ? parentKey : t.parent_key,
        phase: t.phase,
      }));
      if (!byKey.has(taskKey)) {
        board.push({ key: taskKey, dependsOn: unique, parentKey, phase: "queued" });
      }
      const cycle = dependencyCycle(board, [taskKey]);
      if (cycle !== null) throw new FactoryError(`The dependencies make a cycle: ${cycle.join(" -> ")}.`);
    }
    return unique;
  }

  // ── create, tickets, shaping, and start ─────────────────────────────────────────────────────────────────────

  createTask(
    input: {
      projectId: string;
      title: string;
      brief: string;
      proofs: string[];
      pipeline?: unknown;
      pipelineId?: string;
      parentKey?: string;
      orchestratorThreadId?: string;
      leadThreadId?: string;
      scope?: readonly string[];
      labels?: readonly string[];
      exclusive?: boolean;
      dependsOn?: readonly string[];
      priority?: number;
      start?: boolean;
    },
    by: Actor,
  ): TaskRow {
    if (input.pipeline !== undefined && input.pipelineId !== undefined) {
      throw new FactoryError("Give an inline pipeline or a pipelineId, not both.");
    }
    const priority = input.priority ?? 0;
    if (!Number.isInteger(priority) || priority < PRIORITY_MIN || priority > PRIORITY_MAX) {
      throw new FactoryError(`A priority is a whole number from ${PRIORITY_MIN} to ${PRIORITY_MAX}.`);
    }
    const outsideScope = (input.scope ?? []).find(leavesRepository);
    if (outsideScope !== undefined) {
      throw new FactoryError(`The scope glob ${outsideScope} leaves the repository. Write paths from the repository root.`);
    }
    const startNow = input.start !== false;
    const key = this.#atomic(() => {
      const project = this.#project(input.projectId);
      if (input.parentKey !== undefined) {
        const parent = this.store.task(input.parentKey);
        if (parent === null) throw new FactoryError(`There is no parent task ${input.parentKey}.`);
        if (parent.project_id !== project.id) throw new FactoryError(`Parent task ${input.parentKey} belongs to another project (${parent.project_id}).`);
        const acceptable = this.#canAcceptChildren(parent);
        if (!acceptable.ok) throw new FactoryError(acceptable.reason);
      }
      let source: unknown;
      let resolvedPipelineId: string | null = null;
      if (input.pipeline !== undefined) {
        source = input.pipeline;
      } else if (input.pipelineId !== undefined) {
        const found = this.pipelineById(input.pipelineId);
        if (found === null) throw new FactoryError(`There is no pipeline ${input.pipelineId}.`);
        source = found;
        resolvedPipelineId = found.id;
      } else {
        const resolved = this.#resolveDefaultPipeline(project);
        source = resolved.pipeline;
        resolvedPipelineId = resolved.pipelineId;
      }
      const pipeline = this.#resolvePipelineForProject(project.id, source);
      this.#validatePipelineChecksInTx(project.id, pipeline);
      const matchedSlice = matchSlice(this.store.slices(project.id), input.scope ?? [], input.labels ?? []);
      const seq = this.store.takeSeq(project.id);
      const keyNumber = this.store.takePrefixSeq(project.key_prefix);
      const key = `${project.key_prefix}-${keyNumber}`;
      const dependsOn = this.#validateDependenciesInTx(project.id, key, input.dependsOn ?? [], input.parentKey ?? null);
      const cleanScope = (input.scope ?? []).map((glob) => normalizeGlob(glob.trim())).filter((glob) => glob !== "");
      this.store.insertTask({
        key,
        projectId: project.id,
        seq,
        title: input.title,
        brief: input.brief,
        proofsJson: JSON.stringify(input.proofs),
        pipelineJson: JSON.stringify(pipeline),
        pipelineId: resolvedPipelineId,
        parentKey: input.parentKey ?? null,
        sliceId: matchedSlice?.id ?? null,
        orchestratorThreadId: input.orchestratorThreadId ?? null,
        leadThreadId: input.leadThreadId ?? null,
        scopeJson: JSON.stringify(cleanScope),
        exclusive: input.exclusive === true,
        protectedPathsJson: project.protected_paths_json,
        phase: startNow ? "queued" : "drafting",
        dependsOnJson: JSON.stringify(dependsOn),
        priority,
      });
      this.#event(key, "created", actorWords(by), `Created ${key}${startNow ? "" : " (draft)"}: ${input.title}`);
      return key;
    });
    if (startNow) this.schedule();
    return this.#load(key);
  }

  /** Create a free-text ticket in `shaping` phase and spawn its shaping orchestrator thread via the outbox. */
  createTicket(
    input: {
      projectId: string;
      request: string;
      unblocks?: readonly string[];
      regresses?: readonly string[];
      labels?: readonly string[];
      review?: boolean;
    },
    by: Actor,
  ): TaskRow {
    return this.#tickets.createTicket(input, by);
  }

  /** Start a drafting task: transitions `drafting -> queued` and wakes the scheduler. */
  startTask(key: string, by: Actor): TaskRow {
    this.#atomic(() => {
      const task = this.#load(key);
      if (task.phase !== "drafting") {
        throw new FactoryError(`${key} is ${task.phase}, not drafting: only a drafting task can be started with start-task.`);
      }
      this.store.updateTask(key, { phase: "queued" });
      this.#event(key, "started_from_draft", actorWords(by), `Queued ${key} from draft.`);
    });
    this.schedule();
    return this.#load(key);
  }

  /** Shaping orchestrator finalizes a ticket into a single structured task (with optional shaping review). */
  shapeTask(
    by: Actor,
    input: {
      title: string;
      brief: string;
      proofs: string[];
      scope?: readonly string[];
      exclusive?: boolean;
      dependsOn?: readonly string[];
      priority?: number;
      pipelineId?: string;
    },
  ): Promise<{ key: string; review: boolean; phase: TaskPhase }> {
    return this.#tickets.shapeTask(by, input);
  }

  /** Shaping orchestrator decomposes a ticket into a multi-task plan-verify goal with child tasks. */
  proposeTasks(
    by: Actor,
    input: {
      title?: string;
      brief?: string;
      proofs?: string[];
      tasks: ProposedTask[];
    },
  ): Promise<{ key: string; review: boolean; childKeys: string[]; phase: TaskPhase }> {
    return this.#tickets.proposeTasks(by, input);
  }

  /** Start queued tasks and admit slot-waiting tasks while dependencies, pause state, priority, limits, overlap policy, and shared paths allow. */
  schedule(waveFailed?: Set<string>): void {
    const failedInWave = waveFailed ?? new Set<string>();
    const projects = new Map(this.store.projects().map((project) => [project.id, project]));
    const allTasks = this.store.tasks();
    const byKey = new Map(allTasks.map((task) => [task.key, task]));
    const taskPhases = new Map<string, TaskPhase>(allTasks.map((task) => [task.key, task.phase]));
    const toSchedulable = (task: TaskRow): SchedulableTask => {
      const project = projects.get(task.project_id);
      const reservedBase = this.#starting.get(task.key);
      return {
        key: task.key,
        projectId: task.project_id,
        seq: task.seq,
        priority: task.priority,
        dependsOn: JSON.parse(task.depends_on_json) as string[],
        parentKey: task.parent_key,
        paused: this.#isPaused(task),
        scope: JSON.parse(task.scope_json) as string[],
        base: reservedBase ?? task.base_branch ?? project?.base_branch ?? DEFAULT_PIN,
        exclusive: task.exclusive === 1,
      };
    };
    const inFlight = allTasks
      .filter(
        (task) =>
          (WORKING.includes(task.phase) &&
            task.slot_waiting === 0 &&
            !this.#isPaused(task) &&
            !this.#isShapingReview(task) &&
            !this.#releasesSlot(task)) ||
          this.#starting.has(task.key),
      )
      .map(toSchedulable);
    const waiting = allTasks
      .filter(
        (task) =>
          !failedInWave.has(task.key) &&
          !this.#brokenWorktrees.has(task.key) &&
          !this.#starting.has(task.key) &&
          (task.phase === "queued" || (WORKING.includes(task.phase) && task.slot_waiting === 1)),
      )
      .map(toSchedulable);
    const picked = pickReadyTasks({
      queued: waiting,
      inFlight,
      taskPhases,
      globalLimit: this.#maxRunning,
      projectLimit: (projectId) => projects.get(projectId)?.max_workers ?? null,
      sharedPaths: (projectId) => {
        const project = projects.get(projectId);
        return project === undefined ? [] : (JSON.parse(project.shared_paths_json) as string[]);
      },
      overlapPolicy: (projectId) => projects.get(projectId)?.overlap_policy ?? "run",
    });
    for (const pickedTask of picked) {
      const row = byKey.get(pickedTask.key);
      if (row === undefined) continue;
      if (WORKING.includes(row.phase) && row.slot_waiting === 1) {
        this.#slots.admitSlotWaitingTask(row, pickedTask.base, failedInWave);
        continue;
      }
      this.#starting.set(pickedTask.key, pickedTask.base);
      this.#track(
        this.#start(pickedTask.key, pickedTask.base)
          .catch((error) => {
            failedInWave.add(pickedTask.key);
            throw error;
          })
          .finally(() => {
            this.#starting.delete(pickedTask.key);
            // Always wake other eligible queued tasks when the reservation ends; accumulate failed keys in
            // failedInWave so two broken checkouts never ping-pong each other within the same scheduling pass.
            this.schedule(failedInWave);
          }),
        `Starting ${pickedTask.key}`,
        pickedTask.key,
      );
    }
  }

  async #start(key: string, reservedBase: string): Promise<void> {
    const task = this.#load(key);
    if (task.phase !== "queued" || this.#isPaused(task)) return;
    const project = this.store.project(task.project_id)!;
    // Host work first: use the exact base branch reserved by schedule() (or repo default when DEFAULT_PIN).
    const base = reservedBase === DEFAULT_PIN ? await this.host.environments.defaultBranch(project.repo_path) : reservedBase;
    const branch = `factory/${key.toLowerCase()}`;
    const checkout = await this.host.environments.createWorktree({ repo: project.repo_path, branch, base, path: this.#worktreePath(project, key) });
    this.#atomic(() => {
      const now = this.#load(key);
      if (now.phase !== "queued" || this.#isPaused(now)) return;
      this.store.updateTask(key, { phase: "building", branch, checkout_path: checkout.path, base_branch: base, base_commit: checkout.baseCommit });
      this.store.insertEffect({ taskKey: key, kind: "start_worker", stageIndex: 0, threadId: null });
      this.#event(key, "started", "factory", `Worktree ${checkout.path} on ${branch} from ${base} (${short(checkout.baseCommit)}).`);
    });
  }

  /** Create a fresh worktree for a slot-waiting goal entering verification (after all children merged into base). */
  async #startSlotWaiting(key: string, reservedBase: string): Promise<void> {
    const task = this.#load(key);
    if (task.phase !== "building" || task.slot_waiting !== 1 || this.#isPaused(task)) return;
    const project = this.store.project(task.project_id)!;
    const base = reservedBase === DEFAULT_PIN ? await this.host.environments.defaultBranch(project.repo_path) : reservedBase;
    const branch = `factory/${key.toLowerCase()}`;
    const checkout = await this.host.environments.createWorktree({ repo: project.repo_path, branch, base, path: this.#worktreePath(project, key) });
    this.#atomic(() => {
      const now = this.#load(key);
      if (now.phase !== "building" || now.slot_waiting !== 1 || this.#isPaused(now) || this.#brokenWorktrees.has(now.key)) return;
      this.store.updateTask(key, { branch, checkout_path: checkout.path, base_branch: base, base_commit: checkout.baseCommit, slot_waiting: 0 });
      this.store.insertEffect({ taskKey: key, kind: "start_worker", stageIndex: now.stage_index, threadId: now.worker_thread_id });
      this.#event(key, "slot_admitted", "factory", `Admitted ${key} to a scheduler slot for stage ${this.#stage(now).label} (worktree ${checkout.path}).`);
    });
  }

  /**
   * The start_worker effect: give stage `stageIndex` a worker, the previous stage's thread when the role's model is
   * the same, else a new thread. Recorded only while the task still builds that stage with that previous worker; a
   * replay after the worker was recorded does nothing. The stage message goes out through the outbox.
   */
  async #startWorker(effect: EffectRow): Promise<"done" | "deferred"> {
    const key = effect.task_key;
    const stageIndex = effect.stage_index!;
    const previousThreadId = effect.thread_id;
    const task = this.#load(key);
    // Due while the effect is pending and the task still builds that stage with that previous worker. The effect is
    // settled in the transaction that records the worker, so a replay after it finds it done, also when the worker is
    // the previous stage's thread.
    const baseDue = (row: TaskRow) =>
      this.store.effect(effect.id)?.status === "pending" &&
      row.phase === "building" &&
      row.stage_index === stageIndex &&
      row.worker_thread_id === previousThreadId;
    if (!baseDue(task)) return "done";
    if (this.#isPaused(task) || task.slot_waiting === 1) return "deferred";
    const stage = this.#stage(task, stageIndex);
    const previous = previousThreadId === null ? null : this.#stage(task, stageIndex - 1);
    const reuse =
      previous !== null &&
      previous.role.providerId === stage.role.providerId &&
      previous.role.model === stage.role.model &&
      previous.role.reasoningLevel === stage.role.reasoningLevel &&
      previous.role.permissionMode === stage.role.permissionMode;
    const threadId = reuse
      ? previousThreadId!
      : await this.host.threads.create({
          role: "worker",
          title: `${key} ${stage.label}: ${task.title}`,
          model: { providerId: stage.role.providerId, model: stage.role.model },
          ...(stage.role.reasoningLevel === undefined ? {} : { reasoningLevel: stage.role.reasoningLevel }),
          ...(stage.role.permissionMode === undefined ? {} : { permissionMode: stage.role.permissionMode }),
          cwd: task.checkout_path!,
          instructions: workerInstructions(),
          creationKey: `start_worker:${effect.id}`,
        });
    const outcome = this.#atomic<"recorded" | "deferred" | "obsolete">(() => {
      const now = this.#load(key);
      if (!baseDue(now)) return "obsolete";
      if (this.#isPaused(now) || now.slot_waiting === 1) return "deferred";
      this.store.settleEffect(effect.id);
      if (!reuse) {
        this.issueToken(threadId, "worker");
        this.store.linkThread(threadId, key, "worker", stageIndex);
        if (previousThreadId !== null) {
          this.store.retireThread(previousThreadId);
          this.store.revokeToken(previousThreadId);
        }
      } else {
        this.store.updateThreadStage(threadId, stageIndex);
      }
      this.store.updateTask(key, { worker_thread_id: threadId });
      const children = this.store.childTasks(key);
      const basePrompt = stageMessage(now, stage, now.checkout_path!);
      const fullPrompt =
        children.length > 0 && !stage.gate.some((item) => item.kind === "children-done")
          ? `${basePrompt}\n\n## Completed child tasks\n${goalVerifyContext(now, children)}`
          : basePrompt;
      this.#message(key, threadId, fullPrompt, "worker");
      this.#event(key, "worker", "factory", `${stage.label}: worker thread ${threadId} (${stage.role.providerId} ${stage.role.model}).`);
      return "recorded";
    });
    if (outcome !== "recorded" && !reuse) await this.host.threads.stop(threadId);
    return outcome === "deferred" ? "deferred" : "done";
  }

  // ── the worker's submit and ask ─────────────────────────────────────────────────────────────────────────────

  #workerTask(by: Actor, what: string): TaskRow {
    if (by === null) throw new Forbidden(`Only a task's worker thread can ${what}.`);
    if (by.vouched === false) throw new Forbidden(`Caller thread identity is not vouched, so it cannot ${what}.`);
    const link = this.store.threadLink(by.threadId);
    const task = link === null ? null : this.store.task(link.task_key);
    if (task === null || link?.kind !== "worker" || task.worker_thread_id !== by.threadId) throw new Forbidden(`This thread is not the current worker of a task, so it cannot ${what}.`);
    return task;
  }

  async submit(by: Actor, input: { summary: string; evidence: Evidence[] }): Promise<{ key: string; runId: number; commit: string }> {
    const task = this.#workerTask(by, "submit");
    if (task.phase !== "building") throw new FactoryError(`${task.key} is ${task.phase}, not building: there is nothing to submit now.`);
    if (this.#isPaused(task)) throw new FactoryError(`${task.key} is paused and cannot submit until resumed.`);
    if (task.slot_waiting === 1) throw new FactoryError(`${task.key} is waiting for a scheduler slot and cannot submit until admitted.`);
    if (this.#hasUnmetDeps(task)) throw new FactoryError(`${task.key} is waiting on unfinished dependencies and cannot submit yet.`);
    if (this.store.pendingRoleSwapForTask(task.key, "worker") !== null || this.store.stopIntent(by!.threadId)?.status === "pending") {
      throw new FactoryError(`${task.key}'s worker is being swapped and cannot submit now.`);
    }
    const stage = this.#stage(task);
    if (stage.evidence) {
      const proofs = proofsOf(task);
      const given = new Set(input.evidence.map((entry) => entry.criterion));
      const missing = proofs.map((_, index) => index + 1).filter((criterion) => !given.has(criterion));
      if (missing.length > 0) throw new FactoryError(`Give evidence for every acceptance criterion: ${missing.join(", ")} ${missing.length === 1 ? "has" : "have"} none.`);
      const unknown = [...given].filter((criterion) => criterion < 1 || criterion > proofs.length);
      if (unknown.length > 0) throw new FactoryError(`${task.key} has no criterion ${unknown.join(", ")}.`);
    }
    const round = task.round;
    // Host work: commit what the worker left in its checkout.
    const { commit } = await this.host.workspace.commitAll(task.checkout_path!, `${task.key}: ${input.summary.split("\n")[0]!.slice(0, 72)}`);
    const runId = this.#atomic(() => {
      const now = this.#load(task.key);
      if (now.phase !== "building" || this.#isHeldFromRunning(now) || this.#hasUnmetDeps(now) || now.worker_thread_id !== by!.threadId || now.round !== round || now.stage_index !== task.stage_index) {
        throw new FactoryError(`${task.key} moved on while the Factory committed your work (it is ${now.phase}${this.#isPaused(now) ? ", paused" : ""}${now.slot_waiting === 1 ? ", waiting for a slot" : ""}). Read the task and go on from there.`);
      }
      if (this.store.pendingRoleSwapForTask(task.key, "worker") !== null || this.store.stopIntent(by!.threadId)?.status === "pending") {
        throw new FactoryError(`${task.key}'s worker is being swapped and cannot submit now.`);
      }
      this.store.updateTask(task.key, { phase: "gating", round: round + 1, submitted_commit: commit, summary: input.summary, evidence_json: JSON.stringify(input.evidence) });
      this.store.cancelStopCards(task.key);
      const runId = this.store.insertRun({ taskKey: task.key, stageIndex: task.stage_index, round: round + 1, commit });
      this.#event(task.key, "submitted", actorWords(by), `Round ${round + 1} of ${stage.label} at ${short(commit)}: ${input.summary}`);
      return runId;
    });
    this.#track(this.#runGate(runId), `The gate of ${task.key}`, task.key);
    return { key: task.key, runId, commit };
  }

  ask(by: Actor, input: { question: string; options: CardOption[] }): CardRow {
    const id = randomUUID();
    this.#atomic(() => {
      if (by === null) throw new Forbidden("Only a task's worker or shaping orchestrator thread can ask the person.");
      if (by.vouched === false) throw new Forbidden("Caller thread identity is not vouched, so it cannot ask the person.");
      const link = this.store.threadLink(by.threadId);
      const linkedTask = link === null ? null : this.store.task(link.task_key);
      const isShapingOrchestrator =
        linkedTask !== null &&
        link?.kind === "orchestrator" &&
        link.retired === 0 &&
        linkedTask.phase === "shaping" &&
        linkedTask.orchestrator_thread_id === by.threadId;
      const task = isShapingOrchestrator ? linkedTask : this.#workerTask(by, "ask the person");
      if (ENDED.includes(task.phase)) throw new FactoryError(`${task.key} is ${task.phase}.`);
      if (!isShapingOrchestrator) {
        if (task.slot_waiting === 1) throw new FactoryError(`${task.key} is waiting for a scheduler slot and cannot ask until admitted.`);
        if (this.store.pendingRoleSwapForTask(task.key, "worker") !== null || this.store.stopIntent(by.threadId)?.status === "pending") {
          throw new FactoryError(`${task.key}'s worker is being swapped and cannot ask now.`);
        }
      }
      this.store.cancelStopCards(task.key);
      // Shaping orchestrator clarifying questions skip the orchestrator itself and go to lead/slice/delegate/human.
      const target = isShapingOrchestrator
        ? this.#delegation.resolveNextHolder(task, "orchestrator")
        : this.#delegation.resolveNextHolder(task, null);
      this.store.insertCard({
        id,
        taskKey: task.key,
        kind: "ask",
        threadId: by.threadId,
        runId: null,
        itemId: null,
        question: input.question,
        options: input.options,
        holderKind: target.kind,
        holderThreadId: target.threadId,
      });
      const created = this.store.card(id)!;
      if (target.threadId !== null) {
        const role: SwapRole = target.kind === "orchestrator" ? "orchestrator" : target.kind === "delegate" ? "delegate" : "lead";
        this.#message(task.key, target.threadId, formatHolderCardPrompt(task, created, target.kind), role, created.id);
      }
      this.#event(task.key, "card", actorWords(by), `Asked (${cardHolderLabel(created)}): ${input.question}`);
    });
    return this.store.card(id)!;
  }

  // ── the gate ────────────────────────────────────────────────────────────────────────────────────────────────

  /** Whether the run is still the task's current gate run: the recheck before every gate write. */
  #current(runId: number): { run: GateRunRow; task: TaskRow } | null {
    const run = this.store.run(runId);
    if (run === null || run.status !== "running") return null;
    const task = this.#load(run.task_key);
    if (task.phase !== "gating" || task.round !== run.round || task.stage_index !== run.stage_index) return null;
    return { run, task };
  }

  /** Fail the run and send the task back to its worker with the findings (through the outbox). Inside a transaction. */
  #failRun(run: GateRunRow, label: string, findings: string): void {
    this.store.updateRun(run.id, { status: "failed", ended_at: this.host.now(), waiting_thread_id: null, waiting_card_id: null });
    this.store.updateTask(run.task_key, { phase: "building" });
    this.#message(run.task_key, this.#load(run.task_key).worker_thread_id, findingsMessage(run.task_key, label, findings), "worker");
    this.#event(run.task_key, "gate_failed", "factory", `"${label}" failed in round ${run.round}.`);
  }

  /** Run the gate's items from the run's position until one waits (a reviewer, a card), fails, or all pass. */
  async #runGate(runId: number): Promise<void> {
    if (this.#activeGates.has(runId)) return;
    this.#activeGates.add(runId);
    try {
      await this.#runGateLoop(runId);
    } finally {
      this.#activeGates.delete(runId);
    }
  }

  async #runGateLoop(runId: number): Promise<void> {
    for (;;) {
      const current = this.#current(runId);
      if (current === null || current.run.waiting_thread_id !== null || current.run.waiting_card_id !== null) return;
      const { run, task } = current;
      if (this.#isHeldFromRunning(task)) return;
      const stage = this.#stage(task, run.stage_index);

      // Enforce task-pinned protected paths before gate items run, using a reserved non-colliding result ID.
      const protectedPaths = JSON.parse(task.protected_paths_json) as string[];
      if (protectedPaths.length > 0 && run.item_index === 0 && !this.store.results(runId).some((res) => res.item_id === PROTECTED_PATHS_RESULT_ID)) {
        const headBefore = await this.host.workspace.head(task.checkout_path!);
        const dirtyBefore = await this.host.workspace.dirty(task.checkout_path!);
        const preProt = this.#current(runId);
        if (preProt === null || preProt.run.item_index !== 0 || this.#isHeldFromRunning(preProt.task)) return;
        const dirtyAtStart = headBefore !== run.commit_sha || dirtyBefore.length > 0;
        const changed = dirtyAtStart ? [] : await this.host.workspace.changedFiles(task.checkout_path!, task.base_commit!, run.commit_sha);
        const hits = dirtyAtStart ? [] : matchedProtectedPaths(changed, protectedPaths);
        const pass = !dirtyAtStart && hits.length === 0;
        const output = dirtyAtStart
          ? `The checkout was not clean at ${short(run.commit_sha)} before the protected-paths check ran (head ${short(headBefore)}, ${dirtyBefore.length} changed files).`
          : hits.length > 0
            ? `The diff touches protected paths:\n${hits.map((hit) => `- ${hit.path} (matches ${hit.glob})`).join("\n")}`
            : `No protected paths touched (${protectedPaths.length} protected globs checked).`;
        const passed = this.#atomic(() => {
          const again = this.#current(runId);
          if (again === null || again.run.item_index !== 0 || this.#isHeldFromRunning(again.task)) return false;
          if (this.store.results(runId).some((res) => res.item_id === PROTECTED_PATHS_RESULT_ID)) return true;
          this.store.insertResult({ runId, itemId: PROTECTED_PATHS_RESULT_ID, kind: "check", outcome: pass ? "pass" : "fail", respondent: "protected-paths", output });
          if (!pass) {
            this.#failRun(again.run, "Protected paths", output);
            return false;
          }
          this.#event(task.key, "protected_paths_passed", "factory", "Protected paths check passed.");
          return true;
        });
        if (passed) continue;
        return;
      }

      const item = stage.gate[run.item_index];
      if (item === undefined) return this.#passStage(runId);

      if (item.kind === "project-checks") {
        // Unexpanded project-checks placeholder (legacy/manual row): advance cleanly.
        const advanced = this.#atomic(() => {
          const again = this.#current(runId);
          if (again === null || again.run.item_index !== run.item_index) return false;
          this.store.updateRun(runId, { item_index: run.item_index + 1 });
          return true;
        });
        if (advanced) continue;
        return;
      }

      if (item.kind === "children-done") {
        const passed = this.#atomic(() => {
          const again = this.#current(runId);
          if (again === null || again.run.item_index !== run.item_index) return false;
          const children = this.store.childTasks(task.key);
          const open = children.filter((child) => !ENDED.includes(child.phase));
          const pass = children.length > 0 && open.length === 0;
          const output =
            children.length === 0
              ? `No child tasks exist for goal ${task.key}. Create child tasks with parentKey="${task.key}" and wait until they finish before submitting.`
              : open.length > 0
                ? `Goal ${task.key} still has open child tasks: ${open.map((child) => `${child.key} (${child.phase})`).join(", ")}.`
                : `All ${children.length} child tasks of goal ${task.key} have ended (${children.map((child) => `${child.key}: ${child.phase}`).join(", ")}).`;
          this.store.insertResult({ runId, itemId: item.id, kind: "check", outcome: pass ? "pass" : "fail", respondent: "children-done", output });
          if (!pass) {
            this.#failRun(again.run, item.label, output);
            return false;
          }
          this.store.updateRun(runId, { item_index: run.item_index + 1 });
          this.#event(task.key, "children_done", "factory", output);
          return true;
        });
        if (passed) continue;
        return;
      }

      if (item.kind === "check") {
        const command = item.command ?? this.store.check(task.project_id, item.check!);
        // Verify checkout integrity BEFORE running the check command so a pre-dirty or moved checkout cannot pass.
        const headBefore = await this.host.workspace.head(task.checkout_path!);
        const dirtyBefore = await this.host.workspace.dirty(task.checkout_path!);
        // Recheck slot admission right before launching the check subprocess.
        const preCheck = this.#current(runId);
        if (preCheck === null || preCheck.run.item_index !== run.item_index || this.#isHeldFromRunning(preCheck.task)) return;
        const dirtyAtStart = headBefore !== run.commit_sha || dirtyBefore.length > 0;
        const result = dirtyAtStart
          ? { exitCode: null, timedOut: false, output: `The checkout was not clean at ${short(run.commit_sha)} before the check ran (head ${short(headBefore)}, ${dirtyBefore.length} changed files).` }
          : command === null
            ? { exitCode: null, timedOut: false, output: `The project has no check ${item.check}.` }
            : await this.host.workspace.run(task.checkout_path!, command, { timeoutMs: this.#checkTimeoutMs });
        // Verify checkout integrity AFTER the check command too, and exclude timed-out runs from verified evidence.
        const headAfter = await this.host.workspace.head(task.checkout_path!);
        const dirtyAfter = await this.host.workspace.dirty(task.checkout_path!);
        const changedAfter = headAfter !== run.commit_sha || dirtyAfter.length > 0;
        const changed = dirtyAtStart || changedAfter;
        const pass = !result.timedOut && result.exitCode === 0 && !changed;
        const output = dirtyAtStart
          ? result.output
          : changedAfter
            ? `${result.output}\n\nThe checkout is not the gated commit ${short(run.commit_sha)} (head ${short(headAfter)}, ${dirtyAfter.length} changed files), so the check proves nothing.`
            : result.timedOut
              ? `${result.output}\n\nThe check timed out.`
              : result.output;
        const passed = this.#atomic(() => {
          const again = this.#current(runId);
          if (again === null || again.run.item_index !== run.item_index || this.#isHeldFromRunning(again.task)) return false;
          this.store.insertResult({ runId, itemId: item.id, kind: "check", outcome: pass ? "pass" : "fail", respondent: `command: ${command ?? item.check}`, output });
          if (!pass) {
            this.#failRun(again.run, item.label, `Exit status: ${result.exitCode ?? "none"}\n\n${output.slice(-4000)}`);
            return false;
          }
          // Record the verified check execution so it is retained across worker thread swaps.
          this.store.insertTestRun({
            id: randomUUID(),
            taskKey: task.key,
            threadId: again.task.worker_thread_id ?? "factory",
            commitSha: again.run.commit_sha,
            command: command ?? item.check!,
            exitCode: result.exitCode ?? 0,
            passed: true,
          });
          this.store.updateRun(runId, { item_index: run.item_index + 1 });
          this.#event(task.key, "check_passed", "factory", `${item.label} passed.`);
          return true;
        });
        if (passed) continue;
        return;
      }
      return this.#ask(runId, task, stage, item);
    }
  }

  async #ask(runId: number, task: TaskRow, stage: Stage, item: QuestionItem): Promise<void> {
    const respondent = item.askedOf;
    if (respondent.kind === "human") {
      const cardId = randomUUID();
      this.#atomic(() => {
        const again = this.#current(runId);
        if (again === null || again.run.waiting_card_id !== null || this.#isHeldFromRunning(again.task)) return;
        this.store.insertCard({ id: cardId, taskKey: task.key, kind: "gate", threadId: null, runId, itemId: item.id, question: `${item.label} (commit ${short(again.run.commit_sha)}): ${item.prompt}`, options: [{ id: "pass", label: "Yes" }, { id: "fail", label: "No" }] });
        this.store.updateRun(runId, { waiting_card_id: cardId });
        this.#event(task.key, "card", "factory", `The gate asks the person: ${item.label}`);
      });
      return;
    }
    // The independent review: never a reviewer of the worker's model family (rechecked here, at the ask).
    const workerFamily = modelFamily(stage.role);
    if (workerFamily !== null && workerFamily === modelFamily(respondent)) {
      this.#atomic(() => {
        const again = this.#current(runId);
        if (again !== null) this.#failRun(again.run, item.label, `The reviewer and the worker are one model family, ${workerFamily}: the review would not be independent. The person must change the pipeline.`);
      });
      return;
    }
    const run = this.store.run(runId)!;
    // The reviewer reads the gated commit's diff, not whatever the checkout's HEAD is by then.
    const diff = await this.host.workspace.diff(task.checkout_path!, task.base_commit!, run.commit_sha);
    // Recheck slot admission right before creating the reviewer thread.
    const preCreate = this.#current(runId);
    if (preCreate === null || preCreate.run.waiting_thread_id !== null || this.#isHeldFromRunning(preCreate.task)) return;
    const threadId = await this.host.threads.create({
      role: "reviewer",
      title: `${task.key} review: ${item.label}`,
      model: { providerId: respondent.providerId, model: respondent.model },
      ...(respondent.reasoningLevel === undefined ? {} : { reasoningLevel: respondent.reasoningLevel }),
      ...(respondent.permissionMode === undefined ? {} : { permissionMode: respondent.permissionMode }),
      cwd: task.checkout_path!,
      instructions: reviewerInstructions(),
      creationKey: `review:${runId}:${item.id}`,
    });
    const asked = this.#atomic(() => {
      const again = this.#current(runId);
      if (again === null || again.run.waiting_thread_id !== null || this.#isHeldFromRunning(again.task)) return false;
      this.issueToken(threadId, "reviewer");
      this.store.linkThread(threadId, task.key, "reviewer", again.run.stage_index);
      this.store.updateRun(runId, { waiting_thread_id: threadId });
      this.#message(task.key, threadId, reviewMessage(again.task, stage, item, diff), "respondent");
      this.#event(task.key, "review_asked", "factory", `${item.label}: reviewer thread ${threadId} (${respondent.providerId} ${respondent.model}) on ${short(run.commit_sha)}.`);
      return true;
    });
    if (!asked) await this.host.threads.stop(threadId);
  }

  /**
   * The reviewer's answer to the question its gate run waits on. It counts for the run's commit only while the
   * checkout's HEAD is still that commit: an answer given after the worker moved the branch is recorded as a fail.
   */
  async answerReview(by: Actor, input: { outcome: "pass" | "fail"; response: string }): Promise<{ key: string; outcome: "pass" | "fail" }> {
    if (by === null) throw new Forbidden("Only the reviewer thread the gate asked answers its review.");
    if (by.vouched === false) throw new Forbidden("Caller thread identity is not vouched, so it cannot answer a review.");
    const asked = this.store.runWaitingOn(by.threadId);
    if (asked === null) throw new FactoryError("No gate waits on a review by this thread.");
    if (asked.commit_sha === "shaping") {
      return this.#tickets.answerShapingReview(by, asked, input);
    }
    // Host read first: the commit the checkout is on now.
    const head = await this.host.workspace.head(this.#load(asked.task_key).checkout_path!);
    const result = this.#atomic(() => {
      const waiting = this.store.runWaitingOn(by.threadId);
      if (waiting === null || waiting.id !== asked.id) throw new FactoryError("No gate waits on a review by this thread any more.");
      const current = this.#current(waiting.id);
      if (current === null) throw new FactoryError(`${waiting.task_key} moved on: the review is no longer needed.`);
      if (this.#isHeldFromRunning(current.task)) {
        throw new FactoryError(`${current.task.key} is ${this.#isPaused(current.task) ? "paused" : "waiting for a scheduler slot"} and cannot accept a review answer until admitted.`);
      }
      if (this.store.pendingRoleSwapForTask(current.task.key, "respondent") !== null || this.store.stopIntent(by.threadId)?.status === "pending") {
        throw new FactoryError(`${current.task.key}'s reviewer is being swapped and cannot answer now.`);
      }
      this.refuseOwn(by, { task: current.task }, `Answering the review of ${current.task.key}`);
      const item = this.#stage(current.task, waiting.stage_index).gate[waiting.item_index];
      if (item?.kind !== "question" || item.askedOf.kind !== "agent") throw new Error(`The gate of ${current.task.key} waits on a thread at an item that asks no agent.`);
      const moved = head !== waiting.commit_sha;
      const outcome = moved ? "fail" : input.outcome;
      const output = moved ? `The checkout moved from the gated commit ${short(waiting.commit_sha)} to ${short(head)} during the review, so the review does not count for the gated commit.\n\nThe reviewer said (${input.outcome}): ${input.response}` : input.response;
      this.store.insertResult({ runId: waiting.id, itemId: item.id, kind: "question", outcome, respondent: `agent ${item.askedOf.providerId}/${item.askedOf.model} (thread ${by.threadId})`, output });
      this.store.retireThread(by.threadId);
      this.store.revokeToken(by.threadId);
      if (outcome === "fail") {
        this.#failRun(current.run, item.label, output);
        return { key: current.task.key, runId: waiting.id, outcome, gate: false };
      }
      this.store.updateRun(waiting.id, { item_index: waiting.item_index + 1, waiting_thread_id: null });
      this.#event(current.task.key, "review_passed", actorWords(by), `${item.label} passed.`);
      return { key: current.task.key, runId: waiting.id, outcome, gate: true };
    });
    if (result.gate) this.#track(this.#runGate(result.runId), `The gate of ${result.key}`, result.key);
    return { key: result.key, outcome: result.outcome };
  }

  async #passStage(runId: number): Promise<void> {
    const outcome = this.#atomic(() => {
      const current = this.#current(runId);
      if (current === null || this.#isHeldFromRunning(current.task)) return null;
      const { task, run } = current;
      this.store.updateRun(runId, { status: "passed", ended_at: this.host.now() });
      const pipeline = this.pipelineOf(task);
      const stage = this.#stage(task, run.stage_index);
      if (run.stage_index + 1 < pipeline.stages.length) {
        const nextStage = pipeline.stages[run.stage_index + 1]!;
        const wasReleased = stage.gate.some((item) => item.kind === "children-done");
        const nextReleases = nextStage.gate.some((item) => item.kind === "children-done");
        const needsAdmission = wasReleased && !nextReleases;
        this.store.updateTask(task.key, { phase: "building", stage_index: run.stage_index + 1, slot_waiting: needsAdmission ? 1 : 0 });
        if (!needsAdmission) {
          this.store.insertEffect({ taskKey: task.key, kind: "start_worker", stageIndex: run.stage_index + 1, threadId: task.worker_thread_id });
        }
        this.#event(task.key, "stage_passed", "factory", `${stage.label} passed its gate; next stage: ${nextStage.label}${needsAdmission ? " (waiting for a scheduler slot)" : ""}.`);
        return { kind: "next" as const, reschedule: nextReleases || needsAdmission };
      }
      if (pipeline.merge === "none") {
        const openChildren = this.store.childTasks(task.key).filter((child) => !ENDED.includes(child.phase));
        if (openChildren.length > 0) {
          this.#failRun(run, stage.label, `Cannot complete ${task.key} while child tasks are still open: ${openChildren.map((c) => `${c.key} (${c.phase})`).join(", ")}.`);
          return null;
        }
        this.store.updateTask(task.key, { phase: "done" });
        for (const link of this.store.taskThreads(task.key)) {
          this.store.retireThread(link.thread_id);
          this.store.revokeToken(link.thread_id);
        }
        this.store.supersedeRoleSwapsForTask(task.key, "task completed");
        this.#event(task.key, "done", "factory", `${stage.label} passed its gate; completed with no merge.`);
        this.#maybeWakeParentGoalInTx(this.#load(task.key));
        return { kind: "done" as const };
      }
      this.store.updateTask(task.key, { phase: "merging" });
      this.#event(task.key, "stage_passed", "factory", `${stage.label} passed its gate at ${short(run.commit_sha)}; merging.`);
      return { kind: "merge" as const, key: task.key };
    });
    if (outcome?.kind === "merge") return this.#merge(outcome.key);
    if (outcome?.kind === "done" || (outcome?.kind === "next" && outcome.reschedule)) this.schedule();
  }

  /**
   * Check whether a `plan-verify` goal at its child-execution stage now has all child tasks `done`,
   * and if so advance it to its verification stage (`slot_waiting: 1`) so the scheduler wakes its verifier.
   */
  #maybeWakeGoalIfChildrenDoneInTx(goal: TaskRow): boolean {
    if (goal.phase !== "building" || this.#isPaused(goal)) return false;
    if (!this.#releasesSlot(goal)) return false;
    const pipeline = this.pipelineOf(goal);
    if (goal.stage_index + 1 >= pipeline.stages.length) return false;
    const children = this.store.childTasks(goal.key);
    if (children.length === 0 || !children.every((child) => child.phase === "done")) return false;
    if (goal.shaped_kind !== "goal" && goal.worker_thread_id !== null) return false;
    const nextStage = pipeline.stages[goal.stage_index + 1]!;
    this.store.updateTask(goal.key, { stage_index: goal.stage_index + 1, slot_waiting: 1 });
    this.#event(
      goal.key,
      "children_done",
      "factory",
      `All ${children.length} child tasks of goal ${goal.key} are done; waking ${nextStage.label}.`,
    );
    return true;
  }

  /**
   * When a child task reaches `done`, check if its parent `plan-verify` goal is waiting on children
   * (with all children now `done`) and advance it to the verification stage so its verifier wakes up.
   */
  #maybeWakeParentGoalInTx(childTask: TaskRow): boolean {
    if (childTask.parent_key === null) return false;
    const parent = this.store.task(childTask.parent_key);
    if (parent === null) return false;
    return this.#maybeWakeGoalIfChildrenDoneInTx(parent);
  }

  // ── cards ───────────────────────────────────────────────────────────────────────────────────────────────────

  cards(filter: { taskKey?: string; status?: CardRow["status"] } = {}): CardRow[] {
    return this.store.cards(filter);
  }

  /**
   * List cards visible to `by`. Humans see all matching cards; all thread callers (workers, delegates, and
   * watchers) are scoped live via `canReceiveEvent` across slash commands, tools, watch notices, and the footer.
   */
  cardsForActor(filter: { taskKey?: string; status?: CardRow["status"] } = {}, by: Actor = null): CardRow[] {
    const rows = this.store.cards(filter);
    if (by === null) return rows;
    return rows.filter((card) => {
      if (this.canReceiveEvent(by.threadId, card.task_key)) return true;
      if (card.status !== "open" || card.holder_thread_id !== by.threadId) return false;
      if (card.holder_kind === "delegate") {
        const task = this.store.task(card.task_key);
        return task !== null && this.store.projectDelegate(task.project_id)?.thread_id === by.threadId;
      }
      return true;
    });
  }

  /** Return only the owning `task_key` of `cardId` (for in-harness ownership checks without leaking card contents). */
  cardTaskKey(cardId: string): string | null {
    return this.store.card(cardId)?.task_key ?? null;
  }

  /**
   * Answer, hand up (`handUp`), or escalate a stop card to the person (`askPerson`).
   * A thread never answers or escalates a card of a task it holds (`refuseOwn`), and human gate cards remain human-only.
   */
  decide(
    cardId: string,
    input: {
      option?: string;
      note?: string;
      handUp?: string;
      askPerson?: { question: string; options: CardOption[] };
    },
    by: Actor,
  ): CardRow {
    const modes = [input.option !== undefined, input.handUp !== undefined, input.askPerson !== undefined].filter(Boolean).length;
    if (modes !== 1) {
      throw new FactoryError("Give exactly one of option, handUp, or askPerson.");
    }
    const outcome = this.#atomic(() => {
      const card = this.store.card(cardId);
      if (card === null) throw new FactoryError(`There is no card ${cardId}.`);
      if (card.status !== "open") throw new FactoryError(`The card ${cardId} is ${card.status}.`);
      const task = this.#load(card.task_key);
      if (input.handUp !== undefined) {
        const escalated = this.#delegation.handUpCardInTx(card, task, input.handUp, by);
        return { card: escalated, gateRun: null as number | null };
      }
      if (input.askPerson !== undefined) {
        const personCard = this.#delegation.askPersonFromStopCardInTx(card, task, input.askPerson, by);
        return { card: personCard, gateRun: null as number | null };
      }
      if ((card.kind === "gate" || card.person_only === 1) && by !== null) {
        throw new Forbidden(`Only the person can answer the human-only card of ${task.key}.`);
      }
      // An orchestrator holding a builder's ask card may answer it (unless it asked the card itself or is a worker in lineage).
      const isOrchestratorHolder =
        card.kind === "ask" &&
        card.holder_kind === "orchestrator" &&
        by !== null &&
        by.vouched !== false &&
        card.holder_thread_id === by.threadId &&
        card.thread_id !== by.threadId &&
        this.#heldWorkerTaskRow(by.threadId) === null;
      if (!isOrchestratorHolder) {
        this.refuseOwn(by, { task }, `Answering a card of ${task.key}`);
      }
      const options = JSON.parse(card.options_json) as CardOption[];
      const chosen = options.find((option) => option.id === input.option);
      if (chosen === undefined) throw new FactoryError(`The card has no option ${input.option}: ${options.map((option) => option.id).join(", ")}.`);
      const note = input.note?.trim() === "" ? null : (input.note ?? null);
      if (card.kind === "ask") {
        this.store.answerCard(cardId, chosen.id, note, actorWords(by));
        this.#event(task.key, "card_answered", actorWords(by), `${card.question} → ${chosen.label}`);
        if (card.stop_card === 1 && chosen.id === "cancel" && !ENDED.includes(task.phase) && task.phase !== "merging") {
          const cancelled = this.#cancelGoalOrTaskInTx(task, by, `Cancelled via stop card ${cardId}`);
          return { card: this.store.card(cardId)!, gateRun: null as number | null, reschedule: true, unholdKeys: cancelled.keys, unholdThreads: cancelled.threads };
        }
        let targetThread: string | null = null;
        let targetRole: SwapRole = "worker";
        if (card.thread_id !== null && !ENDED.includes(task.phase)) {
          if (task.phase === "shaping") {
            targetRole = "orchestrator";
            if (task.orchestrator_thread_id === card.thread_id) {
              targetThread = card.thread_id;
            } else {
              let cursor = card.thread_id;
              let hops = 0;
              while (hops < 10) {
                const adopted = this.store.adoptedSwapFromThread(cursor, { taskKey: task.key, role: "orchestrator" });
                if (adopted === null || adopted.to_thread_id === null || adopted.to_thread_id === cursor) break;
                cursor = adopted.to_thread_id;
                hops++;
              }
              if (cursor === task.orchestrator_thread_id || this.store.pendingSwapFromThread(cursor, { taskKey: task.key, role: "orchestrator" }) !== null) {
                targetThread = cursor;
              }
            }
          } else if (task.worker_thread_id === card.thread_id) {
            targetThread = card.thread_id;
          } else {
            // Follow any adopted worker swap chain from the asking thread so answers given after swap adoption
            // reach the current replacement worker (and if a worker swap is still pending, target the tail so
            // #deliver defers and retargets on adoption).
            let cursor = card.thread_id;
            let hops = 0;
            while (hops < 10) {
              const adopted = this.store.adoptedSwapFromThread(cursor, { taskKey: task.key, role: "worker" });
              if (adopted === null || adopted.to_thread_id === null || adopted.to_thread_id === cursor) break;
              cursor = adopted.to_thread_id;
              hops++;
            }
            if (cursor === task.worker_thread_id || this.store.pendingSwapFromThread(cursor, { taskKey: task.key, role: "worker" }) !== null) {
              targetThread = cursor;
            }
          }
        }
        const replyBody =
          card.stop_card === 1 && chosen.id === "resume"
            ? `Resume working on ${task.key} and call factory_submit when ready.${note === null ? "" : `\nNote: ${note}`}`
            : `Your question "${card.question}" was answered: ${chosen.label}${note === null ? "" : `\nNote: ${note}`}`;
        this.#message(task.key, targetThread, replyBody, targetRole);
        return { card: this.store.card(cardId)!, gateRun: null as number | null, reschedule: false };
      }
      if (this.#isHeldFromRunning(task)) {
        throw new FactoryError(`${task.key} is ${this.#isPaused(task) ? "paused" : "waiting for a scheduler slot"}: wait until it is admitted before answering its gate card.`);
      }
      const current = card.run_id === null ? null : this.#current(card.run_id);
      if (current === null || current.run.waiting_card_id !== cardId) throw new FactoryError(`The gate of ${task.key} moved on: the card no longer counts.`);
      this.store.answerCard(cardId, chosen.id, note, actorWords(by));
      this.store.insertResult({ runId: current.run.id, itemId: card.item_id!, kind: "question", outcome: chosen.id === "pass" ? "pass" : "fail", respondent: actorWords(by), output: note ?? chosen.label });
      if (chosen.id !== "pass") {
        this.#failRun(current.run, card.question, note ?? "The person answered No.");
        return { card: this.store.card(cardId)!, gateRun: null as number | null, reschedule: false };
      }
      this.store.updateRun(current.run.id, { item_index: current.run.item_index + 1, waiting_card_id: null });
      this.#event(task.key, "card_answered", actorWords(by), `${card.question} → ${chosen.label}`);
      return { card: this.store.card(cardId)!, gateRun: current.run.id, reschedule: false };
    });
    if (outcome.gateRun !== null) this.#track(this.#runGate(outcome.gateRun), `The card ${cardId}`, outcome.card.task_key);
    if ("unholdThreads" in outcome && outcome.unholdThreads !== undefined) {
      for (const threadId of outcome.unholdThreads) this.#unholdThreadPauses(threadId);
    }
    if ("unholdKeys" in outcome && outcome.unholdKeys !== undefined) {
      for (const unholdKey of outcome.unholdKeys) {
        this.#unholdPauseReason(`paused:${unholdKey}`);
        this.host.threads.unholdReason?.(`paused:${unholdKey}`);
      }
    }
    if ("reschedule" in outcome && outcome.reschedule) this.schedule();
    return outcome.card;
  }

  // ── agent-to-agent messaging (steer, message, tell) ────────────────────────────────────────────────────────

  steer(key: string, text: string, by: Actor, expectedThreadId?: string): { key: string; threadId: string; phase: TaskPhase } {
    return this.#messaging.steer(key, text, by, expectedThreadId);
  }

  message(key: string, text: string, by: Actor, expectedThreadId?: string): { key: string; threadId: string; phase: TaskPhase } {
    return this.#messaging.message(key, text, by, expectedThreadId);
  }

  tell(threadId: string, text: string, by: Actor): Promise<{ threadId: string; from: string; taskKey: string | null }> {
    return this.#messaging.tell(threadId, text, by);
  }

  // ── event watches & cursor reads ───────────────────────────────────────────────────────────────────────────

  watch(input: WatchInput, by: Actor): WatchView {
    return this.#watches.watch(input, by);
  }

  unwatch(input: { id?: string; task?: string; thread?: string }, by: Actor): string[] {
    return this.#watches.unwatch(input, by);
  }

  watches(input: { thread?: string } = {}, by: Actor = null): WatchView[] {
    return this.#watches.watches(input, by);
  }

  events(input: EventsInput = {}, by: Actor = null): EventsResult {
    return this.#watches.events(input, by);
  }

  matchEventForThread(
    threadId: string,
    event: { id?: number; taskKey: string | null; kind: string; actor?: string; body: string; at: number },
  ): {
    allow: boolean;
    deliverAs?: "steer" | "followUp";
    independentCard: boolean;
    interactiveUpdates: Array<{ id: string; endTask: boolean }>;
  } {
    return this.#watches.matchEventForThread(threadId, event);
  }

  advanceInteractiveWatches(
    threadId: string,
    eventId: number | undefined,
    updates: ReadonlyArray<{ id: string; endTask: boolean }>,
  ): void {
    if (eventId === undefined || updates.length === 0) return;
    this.#watches.advanceInteractiveWatches(threadId, eventId, updates);
  }

  pendingInteractiveEvents(
    threadId: string,
    options?: { limit?: number },
  ): {
    items: Array<{
      eventId: number;
      event?: { id: number; taskKey: string | null; kind: string; actor: string; body: string; at: number; deliverAs?: "steer" | "followUp" };
      interactiveUpdates: Array<{ id: string; endTask: boolean }>;
    }>;
    hasMore: boolean;
  } {
    return this.#watches.pendingInteractiveEvents(threadId, options);
  }

  // ── delegation hierarchy (delegate, lead, slice, stop cards) ───────────────────────────────────────────────

  projects(): ProjectRow[] {
    return this.store.projects();
  }

  projectDelegates(): ProjectDelegateRow[] {
    return this.store.listProjectDelegates();
  }

  agentThreads(): Promise<AgentThreadSummary[]> {
    return listAgentThreadSummaries(this.store, this.host?.threads);
  }

  taskActivityStarts(): Record<string, number> {
    return computeTaskActivityStarts(this.store);
  }

  projectDelegate(projectId: string): ProjectDelegateRow | null {
    return this.#delegation.projectDelegate(projectId);
  }

  setProjectDelegate(projectId: string, threadId: string | null, by: Actor): { projectId: string; delegate: ProjectDelegateRow | null; changed: boolean } {
    return this.#delegation.setProjectDelegate(projectId, threadId, by);
  }

  personNote(projectId: string): ProjectPersonNoteRow | null {
    return this.#delegation.personNote(projectId);
  }

  listPersonNotes(): ProjectPersonNoteRow[] {
    return this.#delegation.listPersonNotes();
  }

  tellPerson(
    projectId: string,
    body: string,
    by: Actor,
  ): { project: string; note: ProjectPersonNoteRow; changed: boolean } {
    return this.#delegation.tellPerson(projectId, body, by);
  }

  taskLead(taskKey: string): { key: string; leadThreadId: string | null; inheritedFrom: string | null } {
    return this.#delegation.taskLead(taskKey);
  }

  setTaskLead(taskKey: string, threadId: string | null, by: Actor): { key: string; leadThreadId: string | null; changed: boolean } {
    return this.#delegation.setTaskLead(taskKey, threadId, by);
  }

  slices(projectId: string): SliceView[] {
    return this.#delegation.listSlices(projectId);
  }

  createSlice(
    projectId: string,
    input: { name: string; leadThreadId: string; scope?: readonly string[]; labels?: readonly string[] },
    by: Actor,
  ): SliceView {
    return this.#delegation.createSlice(projectId, input, by);
  }

  handOverSlice(projectId: string, name: string, leadThreadId: string | null, by: Actor): { slice: SliceView; changed: boolean } {
    return this.#delegation.handOverSlice(projectId, name, leadThreadId, by);
  }

  openStopCard(taskKey: string, input: { question?: string; options?: CardOption[] } = {}): CardRow {
    return this.#delegation.openStopCard(taskKey, input);
  }

  // ── merge ───────────────────────────────────────────────────────────────────────────────────────────────────

  /** Merge the gated commit (task.submitted_commit), and only while the branch has not moved past it. */
  async #merge(key: string): Promise<void> {
    if (this.#activeMerges.has(key)) return;
    this.#activeMerges.add(key);
    try {
      await this.#mergeOnce(key);
    } finally {
      this.#activeMerges.delete(key);
    }
  }

  async #mergeOnce(key: string): Promise<void> {
    const task = this.#load(key);
    if (task.phase !== "merging" || this.#isHeldFromRunning(task)) return;
    const project = this.store.project(task.project_id)!;
    const gated = task.submitted_commit!;
    // Host reads first: the branch's tip, then recheck pause and slot admission before running git merge.
    const tip = await this.host.workspace.head(task.checkout_path!);
    const beforeMerge = this.#load(key);
    if (beforeMerge.phase !== "merging" || beforeMerge.submitted_commit !== gated || this.#isHeldFromRunning(beforeMerge)) return;
    const result =
      tip !== gated
        ? { status: "moved" as const, output: `The branch is at ${short(tip)}, past the gated commit ${short(gated)}: commits made after your submit have not been through the gate.` }
        : await this.host.workspace.merge({ repo: project.repo_path, commit: gated, into: task.base_branch!, message: `Merge ${key}: ${task.title}` });
    const mergedDone = this.#atomic(() => {
      const now = this.#load(key);
      if (now.phase !== "merging" || now.submitted_commit !== gated) return false;
      if (result.status !== "merged") {
        this.store.updateTask(key, { phase: "building" });
        this.#message(key, now.worker_thread_id, `The Factory did not merge ${key} into ${task.base_branch} (${result.status}):\n${result.output}\n\n${result.status === "moved" ? "Call factory_submit again so the gate checks your latest commit." : `Merge ${task.base_branch} into your branch, resolve it, commit, and call factory_submit again.`}`, "worker");
        this.#event(key, "merge_failed", "factory", `The local merge of ${short(gated)} into ${task.base_branch} did not happen (${result.status}).`);
        return false;
      }
      this.store.updateTask(key, { phase: "done", merged_commit: result.commit });
      for (const link of this.store.taskThreads(key)) {
        this.store.retireThread(link.thread_id);
        this.store.revokeToken(link.thread_id);
      }
      this.store.supersedeRoleSwapsForTask(key, "task merged");
      this.store.insertEffect({ taskKey: key, kind: "cleanup" });
      this.#event(key, "merged", "factory", `Merged ${short(gated)} into ${task.base_branch} at ${short(result.commit)}.`);
      this.#maybeWakeParentGoalInTx(this.#load(key));
      return true;
    });
    if (mergedDone) this.schedule();
  }

  /** The cleanup effect of a merged task: its worktree and its merged branch, then the next queued task. */
  async #cleanup(effect: EffectRow): Promise<void> {
    const key = effect.task_key;
    const task = this.#load(key);
    if (task.phase !== "done" || task.merged_commit === null) return;
    const project = this.store.project(task.project_id)!;
    // Both host steps are idempotent (a removed worktree, a deleted branch); the event and the settle are one write.
    const removed = await this.host.environments.removeWorktree({ repo: project.repo_path, path: task.checkout_path! });
    const deleted = removed.removed && (await this.host.workspace.deleteBranch({ repo: project.repo_path, branch: task.branch!, mergedInto: task.merged_commit }));
    this.#atomic(() => {
      if (!this.store.settleEffect(effect.id)) return;
      this.#event(key, "cleanup", "factory", `Worktree ${removed.removed ? "removed" : `kept: ${removed.output}`}; branch ${deleted ? "deleted" : "kept"}.`);
    }, false);
    this.schedule();
  }

  // ── cancel, pipeline changes, recovery ──────────────────────────────────────────────────────────────────────

  /** Shared task cancellation transition inside an active transaction (used by cancel() and stop-card Cancel). */
  #cancelTaskInTx(task: TaskRow, by: Actor, reasonPrefix = "Cancelled"): string[] {
    this.store.updateTask(task.key, { phase: "cancelled", slot_waiting: 0, paused: 0 });
    const run = this.store.runningRun(task.key);
    if (run !== null) this.store.updateRun(run.id, { status: "cancelled", ended_at: this.host.now(), waiting_thread_id: null, waiting_card_id: null });
    this.store.cancelCards(task.key);
    this.store.supersedeRoleSwapsForTask(task.key, reasonPrefix.toLowerCase());
    const retiredThreads: string[] = [];
    for (const link of this.store.taskThreads(task.key).filter((each) => each.retired === 0)) {
      this.store.retireThread(link.thread_id);
      this.store.revokeToken(link.thread_id);
      retiredThreads.push(link.thread_id);
      // A thread stopping its own task would abort the call it makes: only other threads are stopped.
      if (link.thread_id !== by?.threadId) this.store.insertEffect({ taskKey: task.key, kind: "stop_thread", threadId: link.thread_id });
    }
    this.#tickets.releaseUnblocksOnCancelInTx(task, by);
    this.#event(task.key, "cancelled", actorWords(by), `${reasonPrefix}; the worktree ${task.checkout_path ?? "(none)"} stays.`);
    return retiredThreads;
  }

  /** Cancel a task or cascadingly cancel a goal and all its open non-merging descendants inside an active transaction. */
  #cancelGoalOrTaskInTx(task: TaskRow, by: Actor, reasonPrefix: string): { keys: string[]; threads: string[] } {
    const keys: string[] = [];
    const threads: string[] = [];
    const descendants = this.#isGoal(task)
      ? cancelledWith(task.key, (parentKey) => this.store.childTasks(parentKey), (child) => this.#isGoal(child))
      : [];
    for (const child of descendants) {
      this.refuseOwn(by, { task: child }, `Cancelling ${child.key} with goal ${task.key}`);
      if (child.phase === "merging") {
        throw new FactoryError(`Child task ${child.key} of goal ${task.key} is merging: wait for its merge to end.`);
      }
    }
    for (const child of descendants) {
      threads.push(...this.#cancelTaskInTx(child, by, `Cancelled with goal ${task.key}`));
      keys.push(child.key);
    }
    threads.push(
      ...this.#cancelTaskInTx(
        task,
        by,
        descendants.length > 0 ? `${reasonPrefix} (with ${descendants.length} child ${descendants.length === 1 ? "task" : "tasks"})` : reasonPrefix,
      ),
    );
    keys.push(task.key);
    return { keys, threads };
  }

  cancel(key: string, by: Actor): TaskRow {
    const cancelled = this.#atomic(() => {
      const task = this.#load(key);
      this.refuseOwn(by, { task }, `Cancelling ${key}`);
      if (ENDED.includes(task.phase)) throw new FactoryError(`${key} is ${task.phase} already.`);
      if (task.phase === "merging") throw new FactoryError(`${key} is merging: wait for the merge to end.`);
      return this.#cancelGoalOrTaskInTx(task, by, "Cancelled");
    });
    for (const threadId of cancelled.threads) {
      this.#unholdThreadPauses(threadId);
    }
    for (const unholdKey of cancelled.keys) {
      this.#unholdPauseReason(`paused:${unholdKey}`);
      this.host.threads.unholdReason?.(`paused:${unholdKey}`);
    }
    this.schedule();
    return this.#load(key);
  }

  /**
   * Amend an active, queued, or drafting task's brief and/or acceptance criteria without resetting its stage or checkout.
   * Refuses ended, merging, shaping, shaping-review, and goal tasks, and refuses self-amendment (`refuseOwn`).
   * On a started task, bumps `round` (invalidating any in-flight pre-amendment submit), retires the old worker,
   * and starts a fresh worker on the amended criteria in the same stage and checkout.
   */
  amend(key: string, input: { brief?: string; proofs?: string[] }, by: Actor): TaskRow {
    if (input.brief === undefined && input.proofs === undefined) {
      throw new FactoryError("Give a new brief, new acceptance criteria, or both.");
    }
    this.#atomic(() => {
      const task = this.#load(key);
      if (ENDED.includes(task.phase)) throw new FactoryError(`${key} is ${task.phase}: its brief does not change any more.`);
      if (task.phase === "merging") throw new FactoryError(`${key} is merging: wait for the merge to end.`);
      if (task.phase === "shaping" || this.#isShapingReview(task)) {
        throw new FactoryError(`${key} is ${task.phase === "gating" ? "in shaping review" : "shaping"}: wait for shaping to finish or cancel the ticket.`);
      }
      if (this.#isGoal(task)) throw new FactoryError(`${key} is a goal: amend its child tasks instead.`);
      this.refuseOwn(by, { task }, `Amending ${key}`);
      const nextBrief = input.brief === undefined ? task.brief : input.brief.trim();
      const currentProofs = proofsOf(task);
      const nextProofs = input.proofs === undefined ? currentProofs : input.proofs.map((p) => p.trim());
      if (nextBrief === "") throw new FactoryError("The brief cannot be empty.");
      if (nextProofs.some((p) => p === "")) throw new FactoryError("Acceptance criteria cannot be empty.");
      const sameProofs = nextProofs.length === currentProofs.length && nextProofs.every((p, idx) => p === currentProofs[idx]);
      if (nextBrief === task.brief && sameProofs) {
        throw new FactoryError(`That is ${key}'s brief and acceptance criteria now: nothing changes.`);
      }
      const actor = actorWords(by);
      const started = task.phase === "building" || task.phase === "gating" || task.worker_thread_id !== null;
      this.store.updateTask(key, {
        brief: nextBrief,
        proofs_json: JSON.stringify(nextProofs),
        evidence_json: null,
        ...(started ? { round: task.round + 1 } : {}),
      });
      this.store.insertAmendment({
        taskKey: key,
        oldBrief: task.brief,
        oldProofsJson: task.proofs_json,
        newBrief: nextBrief,
        newProofsJson: JSON.stringify(nextProofs),
        actor,
      });
      if (started) {
        // Cancel any in-flight gate run because its evidence answered the old criteria.
        if (task.phase === "gating") {
          const run = this.store.runningRun(key);
          if (run !== null) {
            this.store.updateRun(run.id, { status: "cancelled", ended_at: this.host.now(), waiting_thread_id: null, waiting_card_id: null });
            if (run.waiting_card_id !== null) {
              this.store.cancelCards(key);
            }
            if (run.waiting_thread_id !== null) {
              this.store.retireThread(run.waiting_thread_id);
              this.store.revokeToken(run.waiting_thread_id);
              this.store.insertEffect({ taskKey: key, kind: "stop_thread", threadId: run.waiting_thread_id });
            }
          }
        }
        // Retire the old worker so pre-amendment work cannot submit against amended criteria,
        // close any stale open ask cards from that worker, and start a fresh worker in the same stage & checkout
        // (preserving pending slot admission if paused or already waiting for a slot).
        if (task.worker_thread_id !== null) {
          this.store.cancelCardsByThread(key, task.worker_thread_id);
          this.store.retireThread(task.worker_thread_id);
          this.store.revokeToken(task.worker_thread_id);
          this.store.insertEffect({ taskKey: key, kind: "stop_thread", threadId: task.worker_thread_id });
        }
        const pausedNow = this.#isPaused(this.#load(key));
        const waitSlot = pausedNow || task.slot_waiting === 1;
        this.store.updateTask(key, {
          phase: "building",
          worker_thread_id: null,
          slot_waiting: waitSlot ? 1 : 0,
        });
        if (!waitSlot) {
          this.store.insertEffect({ taskKey: key, kind: "start_worker", stageIndex: task.stage_index, threadId: null });
        }
      }
      if (task.orchestrator_thread_id !== null && task.orchestrator_thread_id !== task.worker_thread_id) {
        this.#message(key, task.orchestrator_thread_id, amendmentMessage(key, nextBrief, nextProofs, actor), "orchestrator");
      }
      this.#event(key, "amended", actor, `Amended brief and acceptance criteria of ${key}.`);
    });
    return this.#load(key);
  }

  /** Pause an open task or goal: holds active threads (workers, orchestrators, reviewers), releases slots, and wakes waiting work. */
  pause(key: string, by: Actor): TaskRow {
    const holdThreads: string[] = [];
    this.#atomic(() => {
      const task = this.#load(key);
      this.refuseOwn(by, { task }, `Pausing ${key}`);
      if (ENDED.includes(task.phase)) throw new FactoryError(`${key} is ${task.phase}.`);
      if (task.phase === "merging") throw new FactoryError(`${key} is merging: wait for the merge to end.`);
      if (task.paused === 1) return;
      const descendants = this.#isGoal(task)
        ? cancelledWith(task.key, (parentKey) => this.store.childTasks(parentKey), (child) => this.#isGoal(child))
        : [];
      for (const child of descendants) {
        if (child.phase === "merging") {
          throw new FactoryError(`Child task ${child.key} of goal ${key} is merging: wait for its merge to end before pausing.`);
        }
      }
      this.store.updateTask(key, { paused: 1 });
      const collect = (row: TaskRow) => {
        if (row.worker_thread_id !== null) holdThreads.push(row.worker_thread_id);
        if (row.phase === "shaping" && row.orchestrator_thread_id !== null) holdThreads.push(row.orchestrator_thread_id);
        if (row.phase === "gating") {
          const run = this.store.runningRun(row.key);
          if (run?.waiting_thread_id != null) holdThreads.push(run.waiting_thread_id);
        }
      };
      collect(task);
      for (const child of descendants) collect(child);
      this.#event(key, "paused", actorWords(by), `Paused ${key}.`);
    });
    for (const threadId of holdThreads) {
      this.#holdThreadForPause(threadId, `paused:${key}`);
    }
    this.schedule();
    return this.#load(key);
  }

  /**
   * Resume a paused task or goal: routes every resumed slot-holding phase (`building`, ordinary `gating`, `merging`)
   * through `slot_waiting = 1` so concurrency limits are enforced, wakes goals whose children finished while paused,
   * and resumes shaping reviews immediately (no slot required).
   */
  resume(key: string, by: Actor): TaskRow {
    const resumeState = this.#atomic(() => {
      const task = this.#load(key);
      this.refuseOwn(by, { task }, `Resuming ${key}`);
      if (ENDED.includes(task.phase)) throw new FactoryError(`${key} is ${task.phase}.`);
      if (task.paused === 0) throw new FactoryError(`${key} is not paused.`);
      this.store.updateTask(key, { paused: 0 });
      this.#event(key, "resumed", actorWords(by), `Resumed ${key}.`);
      return this.#slots.prepareResumeInTx(task, (goal) => this.#maybeWakeGoalIfChildrenDoneInTx(goal));
    }, false);

    // Release pause hold on non-slot-waiting threads (e.g. shaping orchestrators & shaping reviewers);
    // slot-waiting workers and ordinary reviewers unhold only when schedule() admits their slot.
    this.#unholdPauseReason(`paused:${key}`, resumeState.keepHeldThreads);
    for (const review of resumeState.resumeShapingReviews) {
      this.#track(this.#tickets.runShapingReview(review.runId), `Resuming shaping review of ${review.taskKey}`, review.taskKey);
    }
    this.#drain();
    this.#watches.scheduleDelivery();
    this.schedule();
    return this.#load(key);
  }

  /** Set an open task's scheduling priority (higher starts first) and reorder the queue immediately. */
  setPriority(key: string, priority: number, by: Actor): TaskRow {
    if (!Number.isInteger(priority) || priority < PRIORITY_MIN || priority > PRIORITY_MAX) {
      throw new FactoryError(`A priority is a whole number from ${PRIORITY_MIN} to ${PRIORITY_MAX}.`);
    }
    let changed = false;
    this.#atomic(() => {
      const task = this.#load(key);
      if (ENDED.includes(task.phase)) throw new FactoryError(`${key} is ${task.phase}.`);
      if (this.#isShapingReview(task)) {
        throw new FactoryError(`${key} is a ticket in shaping review: its priority cannot change during review.`);
      }
      if (task.priority !== priority) {
        this.store.updateTask(key, { priority });
        this.#event(key, "priority", actorWords(by), `Set priority of ${key} to ${priority}.`);
        changed = true;
      }
    });
    if (changed) this.schedule();
    return this.#load(key);
  }

  /** Replace a task's pipeline before it merges. A change that loosens the gate is refused to a thread that holds it. */
  setPipeline(key: string, pipeline: unknown, by: Actor): TaskRow {
    this.#atomic(() => {
      const task = this.#load(key);
      if (!["queued", "building"].includes(task.phase)) throw new FactoryError(`${key} is ${task.phase}: its pipeline changes only while it is queued or building.`);
      const next = this.#resolvePipelineForProject(task.project_id, pipeline);
      const current = this.pipelineOf(task);
      if (next.stages.length <= task.stage_index || next.stages[task.stage_index]!.id !== current.stages[task.stage_index]!.id) throw new FactoryError(`The new pipeline must keep the current stage ${current.stages[task.stage_index]!.id} at its place.`);
      if (loosens(current, next)) this.refuseLoosening(by, { task }, `Changing the pipeline of ${key}`);
      this.store.updateTask(key, { pipeline_json: JSON.stringify(next) });
      this.#event(key, "pipeline", actorWords(by), "Changed the pipeline.");
    });
    return this.#load(key);
  }

  // ── swap-thread and verified test runs ─────────────────────────────────────────────────────────────────────

  swapThread(input: SwapThreadInput, by: Actor = null): Promise<SwapThreadResult> {
    return this.roles.swapThread(input, by);
  }

  testRuns(taskKey: string, commitSha?: string): TestRunRow[] {
    return this.store.testRuns(taskKey, commitSha);
  }

  /** Current startup readiness state: starting -> ready (all steps ok) or degraded (contained item failure). */
  get readiness(): "starting" | "ready" | "degraded" {
    return this.#readiness;
  }

  /** Resolve once startup reconciliation (worktrees, stops, swaps) has completed. */
  ready(): Promise<void> {
    return this.#ready;
  }

  /**
   * Reconcile missing worktrees for active tasks whose checkout directory disappeared before a restart.
   * Failures are contained to the affected task and hold that task out of dispatch/gating/merging until repaired.
   */
  async #reconcileWorktrees(): Promise<boolean> {
    let allOk = true;
    for (const task of this.store.tasks()) {
      if (!WORKING.includes(task.phase) || task.checkout_path === null || task.branch === null || task.base_branch === null) {
        if (this.#brokenWorktrees.delete(task.key)) this.#unholdTaskThreads(task.key);
        continue;
      }
      if (existsSync(task.checkout_path)) {
        if (this.#brokenWorktrees.delete(task.key)) this.#unholdTaskThreads(task.key);
        continue;
      }
      const project = this.store.project(task.project_id);
      if (project === null) {
        allOk = false;
        this.#brokenWorktrees.add(task.key);
        this.#fail(new Error(`Missing project ${task.project_id}`), `Reconciling missing worktree for ${task.key}`, task.key, "worktree_repair_failed");
        continue;
      }
      try {
        await this.host.environments.createWorktree({ repo: project.repo_path, branch: task.branch, base: task.base_branch, path: task.checkout_path });
        if (this.#brokenWorktrees.delete(task.key)) this.#unholdTaskThreads(task.key);
        this.#atomic(() => this.#event(task.key, "worktree_reconciled", "factory", `Reconciled missing worktree ${task.checkout_path} on ${task.branch}.`), false);
      } catch (error) {
        allOk = false;
        this.#brokenWorktrees.add(task.key);
        this.#fail(error, `Reconciling missing worktree for ${task.key}`, task.key, "worktree_repair_failed");
      }
    }
    return allOk;
  }

  /** Re-issue fresh in-memory bearer tokens for all live non-revoked roles (including slice leads) after restart. */
  #refreshActiveTokens(): void {
    const active = new Map<string, string>();
    for (const task of this.store.tasks()) {
      if (ENDED.includes(task.phase)) continue;
      for (const link of this.store.taskThreads(task.key)) {
        if (link.retired === 0) active.set(link.thread_id, link.kind);
      }
      if (task.orchestrator_thread_id !== null) active.set(task.orchestrator_thread_id, "orchestrator");
      if (task.lead_thread_id !== null) active.set(task.lead_thread_id, "lead");
    }
    for (const project of this.store.projects()) {
      const del = this.store.projectDelegate(project.id);
      if (del !== null) active.set(del.thread_id, "delegate");
    }
    for (const slice of this.store.allSlices()) {
      if (slice.lead_thread_id !== null) active.set(slice.lead_thread_id, "lead");
    }
    this.#atomic(() => {
      for (const [threadId, role] of active) {
        // Never restore credentials for an explicitly revoked thread.
        if (!this.#liveTokens.has(threadId) && !this.store.wasTokenRevoked(threadId)) {
          this.issueToken(threadId, role);
        }
      }
    }, false);
  }

  #taskThreadIds(key: string): Set<string> {
    const ids = new Set<string>();
    const task = this.store.task(key);
    if (task === null) return ids;
    if (task.worker_thread_id !== null) ids.add(task.worker_thread_id);
    if (task.orchestrator_thread_id !== null) ids.add(task.orchestrator_thread_id);
    if (task.lead_thread_id !== null) ids.add(task.lead_thread_id);
    for (const link of this.store.taskThreads(key)) ids.add(link.thread_id);
    return ids;
  }

  /** Hold all durable conversations belonging to tasks whose checkout repair failed before any scheduler resume. */
  async #holdBrokenWorktreeThreads(): Promise<void> {
    if (this.#brokenWorktrees.size === 0 || this.host.threads.hold === undefined) return;
    for (const key of this.#brokenWorktrees) {
      const reason = `worktree:${key}`;
      for (const threadId of this.#taskThreadIds(key)) {
        await this.host.threads.hold(threadId, reason);
      }
    }
  }

  /** Restore in-memory host pause holds for paused tasks (all ancestors) and slot-waiting workers/reviewers BEFORE host.threads.resume(). */
  async #holdPausedTaskThreads(): Promise<void> {
    if (this.host.threads.hold === undefined) return;
    for (const { threadId, reason } of this.#slots.collectStartupHolds()) {
      this.#holdThreadForPause(threadId, reason);
    }
  }

  /** Release this task's worktree hold reason from every thread holding it (even if bindings changed while held). */
  #unholdTaskThreads(key: string): void {
    const reason = `worktree:${key}`;
    if (this.host.threads.unholdReason !== undefined) {
      this.host.threads.unholdReason(reason);
      return;
    }
    if (this.host.threads.unhold === undefined) return;
    for (const threadId of this.#taskThreadIds(key)) {
      this.host.threads.unhold(threadId, reason);
    }
  }

  /**
   * Run live reconciliation on a running daemon: serialized against concurrent repair() calls, repairs broken
   * worktrees and releases held threads, and resumes only gating/merging tasks that are NOT already in flight.
   */
  async repair(): Promise<{ readiness: "starting" | "ready" | "degraded"; brokenWorktrees: string[] }> {
    if (this.#repairing !== null) return this.#repairing;
    const run = (async () => {
      await this.#ready;
      const requeued = this.store.atomic(() => this.store.requeueFailedEffects());
      for (const effect of requeued) this.store.insertEvent({ taskKey: effect.task_key, kind: "effect_requeued", actor: "factory", body: `Retrying ${effect.kind} (effect ${effect.id}) during repair.` });
      this.#refreshActiveTokens();
      let degraded = false;
      try {
        const wtOk = await this.#reconcileWorktrees();
        await this.#holdBrokenWorktreeThreads();
        await this.#holdPausedTaskThreads();
        const stopsOk = await this.stops.reconcile(this.#brokenWorktrees);
        const swapsOk = await this.roles.reconcilePendingSwaps(this.#brokenWorktrees);
        degraded = !(wtOk && stopsOk && swapsOk);
      } catch (error) {
        degraded = true;
        this.#fail(error, "Unexpected failure during live repair");
      }
      this.#readiness = degraded ? "degraded" : "ready";
      this.#drain();
      this.#messaging.recoverDeliveries();
      this.#watches.scheduleDelivery();
      for (const task of this.store.tasks()) {
        if (this.#brokenWorktrees.has(task.key) || this.#isPaused(task)) continue;
        if (task.phase === "gating" && task.slot_waiting === 0) {
          const gateRun = this.store.runningRun(task.key);
          if (gateRun !== null && !this.#activeGates.has(gateRun.id)) {
            if (gateRun.commit_sha === "shaping") {
              this.#track(this.#tickets.runShapingReview(gateRun.id), `Repairing shaping review of ${task.key}`, task.key);
            } else {
              this.#track(this.#runGate(gateRun.id), `Repairing ${task.key}`, task.key);
            }
          }
        }
        if (task.phase === "merging" && task.slot_waiting === 0 && !this.#activeMerges.has(task.key)) {
          this.#track(this.#merge(task.key), `Repairing ${task.key}`, task.key);
        }
        if (task.phase === "building" && task.slot_waiting === 0 && task.worker_thread_id !== null) {
          this.#track(this.#onThreadIdle(task.worker_thread_id), `Checking idle worker for ${task.key}`, task.key);
        }
      }
      this.#reconcileOpenAgentHeldCards();
      this.host.threads.resume?.();
      this.schedule();
      return { readiness: this.#readiness, brokenWorktrees: [...this.#brokenWorktrees] };
    })();
    this.#repairing = run;
    this.#track(run, "Repairing Factory state");
    try {
      return await run;
    } finally {
      if (this.#repairing === run) this.#repairing = null;
    }
  }

  /**
   * After a restart: reconcile missing worktrees FIRST, hold conversations for any failed checkout repair BEFORE any
   * scheduler resume, then reconcile healthy pending stop intents and role swaps (containing per-item failures),
   * transition readiness (starting -> ready | degraded), and dispatch healthy effects, gates, merges, and turns.
   */
  recover(): void {
    this.#readiness = "starting";
    const requeued = this.store.atomic(() => this.store.requeueFailedEffects());
    for (const effect of requeued) this.store.insertEvent({ taskKey: effect.task_key, kind: "effect_requeued", actor: "factory", body: `Retrying ${effect.kind} (effect ${effect.id}) after a restart.` });
    this.#refreshActiveTokens();
    const recovery = (async () => {
      let degraded = false;
      try {
        const wtOk = await this.#reconcileWorktrees();
        await this.#holdBrokenWorktreeThreads();
        await this.#holdPausedTaskThreads();
        const stopsOk = await this.stops.reconcile(this.#brokenWorktrees);
        const swapsOk = await this.roles.reconcilePendingSwaps(this.#brokenWorktrees);
        degraded = !(wtOk && stopsOk && swapsOk);
      } catch (error) {
        degraded = true;
        this.#fail(error, "Unexpected failure during startup reconciliation");
      } finally {
        this.#readiness = degraded ? "degraded" : "ready";
      }
      this.#drain();
      this.#messaging.recoverDeliveries();
      this.#watches.scheduleDelivery();
      for (const task of this.store.tasks()) {
        if (this.#brokenWorktrees.has(task.key) || this.#isPaused(task)) continue;
        if (task.phase === "gating" && task.slot_waiting === 0) {
          const run = this.store.runningRun(task.key);
          if (run !== null) {
            if (run.commit_sha === "shaping") {
              this.#track(this.#tickets.runShapingReview(run.id), `Recovering shaping review of ${task.key}`, task.key);
            } else {
              this.#track(this.#runGate(run.id), `Recovering ${task.key}`, task.key);
            }
          }
        }
        if (task.phase === "merging" && task.slot_waiting === 0) this.#track(this.#merge(task.key), `Recovering ${task.key}`, task.key);
        if (task.phase === "building" && task.slot_waiting === 0 && task.worker_thread_id !== null) {
          this.#track(this.#onThreadIdle(task.worker_thread_id), `Checking idle worker for ${task.key}`, task.key);
        }
      }
      this.#reconcileOpenAgentHeldCards();
      this.host.threads.resume?.();
      this.schedule();
    })();
    this.#ready = recovery.catch(() => undefined);
    this.#track(recovery, "Recovering Factory state");
  }

  /** Reconcile any open agent-held cards whose holder finished a turn or disconnected before/across a restart. */
  #reconcileOpenAgentHeldCards(): void {
    const holders = new Set<string>();
    for (const card of this.store.cards({ status: "open" })) {
      if (card.holder_thread_id === null || this.#brokenWorktrees.has(card.task_key)) continue;
      holders.add(card.holder_thread_id);
    }
    for (const holderThreadId of holders) {
      this.#track(this.#onThreadIdle(holderThreadId), `Reconciling open cards held by ${holderThreadId}`);
    }
  }
}
