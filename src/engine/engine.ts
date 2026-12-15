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
import type { FactoryHost, ThreadStatus, ThreadUsage } from "../host/types.js";
import type { TaskPhase } from "../store/migrations.js";
import {
  Store,
  type CardRow,
  type EffectRow,
  type GateResultRow,
  type GateRunRow,
  type OverlapPolicy,
  type ProjectRow,
  type SwapRole,
  type TaskRow,
  type TestRunRow,
  type ThreadLinkRow,
} from "../store/store.js";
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
import { createPipelineLibrary, type PipelineListEntry } from "./pipeline-library.js";
import { findingsMessage, proofsOf, reviewerInstructions, reviewMessage, stageMessage, workerInstructions } from "./prompts.js";
import { parseRoleAgents, withRoleAgents, type RoleAgent, type RoleAgents } from "./role-agents.js";
import { createRoleSwap, type SwapThreadInput, type SwapThreadResult } from "./role-swap.js";
import { DEFAULT_PIN, pickReadyTasks, type SchedulableTask } from "./scheduler.js";
import { actorWords, createProjectSettings, matchedProtectedPaths } from "./settings.js";
import { StopManager } from "./stops.js";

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
  readonly #pendingEmits: { taskKey: string | null; kind: string; body: string }[] = [];
  readonly #maxRunning: number;
  readonly #checkTimeoutMs: number;
  readonly #worktreePath: (project: ProjectRow, key: string) => string;
  readonly #daemonSocketPath: string | undefined;
  readonly #defaultRoleModels: DefaultRoleModels | undefined;
  /** Plaintext bearer tokens held in daemon process memory only (SQLite stores SHA-256 hashes only). */
  readonly #liveTokens = new Map<string, string>();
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
    // Inject each thread's random bearer token (and daemon socket path) via env var, never via prompts.
    this.host.threads.setThreadEnv?.((threadId) => {
      const token = this.tokenForThread(threadId);
      if (token === null && this.#daemonSocketPath === undefined) return undefined;
      return {
        ...(token === null ? {} : { [PI_FACTORY_TOKEN_ENV]: token }),
        ...(this.#daemonSocketPath === undefined ? {} : { [PI_FACTORY_SOCKET_ENV]: this.#daemonSocketPath }),
      };
    });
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
    for (const event of this.#pendingEmits.splice(0)) this.host.events.emit({ ...event, at: this.host.now() });
    if (drain) this.#drain();
    return result;
  }

  #event(taskKey: string | null, kind: string, actor: string, body: string): void {
    this.store.insertEvent({ taskKey, kind, actor, body });
    this.#pendingEmits.push({ taskKey, kind, body });
  }

  // ── the outbox ──────────────────────────────────────────────────────────────────────────────────────────────

  /** A message to a thread, delivered once the current transaction commits. Inside a transaction. */
  #message(taskKey: string, threadId: string | null, body: string, role?: SwapRole): void {
    if (threadId !== null) this.store.insertEffect({ taskKey, kind: "message", threadId, body, role: role ?? null });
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
      const effect = this.store.pendingEffects().find((each) => !tried.has(each.id) && !held.has(each.task_key) && !this.#brokenWorktrees.has(each.task_key));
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
      }
    }
  }

  async #deliver(effect: EffectRow): Promise<"done" | "retargeted" | "deferred"> {
    switch (effect.kind) {
      case "message":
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
            return "done";
          }
          throw error;
        }
      case "start_worker":
        await this.#startWorker(effect);
        return "done";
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
      runs: this.store.runs(key).map((run) => ({ ...run, results: this.store.results(run.id) })),
      cards: this.store.cards({ taskKey: key }),
      effects: this.store.effects(key).filter((effect) => effect.status !== "done"),
      threads,
    };
  }

  // ── the self-judging rules ──────────────────────────────────────────────────────────────────────────────────

  /**
   * The task a thread holds: the task it is the current worker of, while that task has not ended. A reviewer judges
   * the work and does not do it, so it holds nothing. Store reads only: the caller's write follows with no wait.
   */
  #heldTaskRow(threadId: string): TaskRow | null {
    const link = this.store.threadLink(threadId);
    if (link === null || link.kind !== "worker" || link.retired === 1) return null;
    const own = this.store.task(link.task_key);
    if (own === null || ENDED.includes(own.phase) || own.worker_thread_id !== threadId) return null;
    return own;
  }

  heldTask(threadId: string, on: { projectId: string } | { task: TaskRow }): string | null {
    const own = this.#heldTaskRow(threadId);
    if (own === null) return null;
    if ("projectId" in on) return own.project_id === on.projectId ? own.key : null;
    return own.key === on.task.key ? own.key : null;
  }

  /** Return the active task keys and project IDs currently held by `threadId` (matching `heldTask`). */
  ownedScope(threadId: string): { taskKeys: string[]; projectIds: string[] } {
    const own = this.#heldTaskRow(threadId);
    return own === null ? { taskKeys: [], projectIds: [] } : { taskKeys: [own.key], projectIds: [own.project_id] };
  }

  /** Return the tasks and projects a thread is authorized to observe (worker task, delegate projects, watches). */
  eventScope(threadId: string): { taskKeys: string[]; projectIds: string[] } {
    const taskKeys = new Set<string>();
    const projectIds = new Set<string>();
    const own = this.#heldTaskRow(threadId);
    if (own !== null) taskKeys.add(own.key);

    for (const binding of this.store.projectDelegatesByThread(threadId)) {
      projectIds.add(binding.project_id);
    }
    for (const watch of this.store.watchesForThread(threadId)) {
      if (watch.scope_kind === "task") taskKeys.add(watch.scope);
      if (watch.scope_kind === "project") {
        projectIds.add(watch.scope);
        if (watch.project_id !== null) projectIds.add(watch.project_id);
      }
    }
    return { taskKeys: [...taskKeys], projectIds: [...projectIds] };
  }

  /**
   * Whether `threadId` is authorized to receive an event or card notice for `taskKey`:
   * - Active worker for `taskKey`
   * - Project delegate for `taskKey`'s project
   * - Active thread watch targeting `taskKey` (`scope_kind = "task"`) or its project (`scope_kind = "project"`)
   */
  canReceiveEvent(threadId: string, taskKey: string | null): boolean {
    if (taskKey === null) return false;
    const scope = this.eventScope(threadId);
    if (scope.taskKeys.includes(taskKey)) return true;
    if (scope.projectIds.length === 0) return false;
    const task = this.store.task(taskKey);
    return task !== null && scope.projectIds.includes(task.project_id);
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

  /** Whether a parent task can still accept new child tasks (must be a goal with a children-done stage not yet passed). */
  #canAcceptChildren(parent: TaskRow): { ok: true } | { ok: false; reason: string } {
    if (ENDED.includes(parent.phase)) {
      return { ok: false, reason: `Parent task ${parent.key} is ${parent.phase} and cannot accept new child tasks.` };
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

  // ── create and start ────────────────────────────────────────────────────────────────────────────────────────

  createTask(
    input: {
      projectId: string;
      title: string;
      brief: string;
      proofs: string[];
      pipeline?: unknown;
      pipelineId?: string;
      parentKey?: string;
      scope?: readonly string[];
      exclusive?: boolean;
    },
    by: Actor,
  ): TaskRow {
    if (input.pipeline !== undefined && input.pipelineId !== undefined) {
      throw new FactoryError("Give an inline pipeline or a pipelineId, not both.");
    }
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
      for (const stage of pipeline.stages) {
        for (const item of stage.gate) {
          if (item.kind === "check" && item.check !== undefined && this.store.check(project.id, item.check) === null) {
            throw new FactoryError(`The gate of ${stage.id} runs the check ${item.check}, which the project ${project.id} does not define.`);
          }
        }
      }
      const seq = this.store.takeSeq(project.id);
      const keyNumber = this.store.takePrefixSeq(project.key_prefix);
      const key = `${project.key_prefix}-${keyNumber}`;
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
        scopeJson: JSON.stringify(input.scope ?? []),
        exclusive: input.exclusive === true,
        protectedPathsJson: project.protected_paths_json,
      });
      this.#event(key, "created", actorWords(by), `Created ${key}: ${input.title}`);
      return key;
    });
    this.schedule();
    return this.#load(key);
  }

  /** Start queued tasks and admit slot-waiting tasks while limits, overlap policy, and shared paths allow. */
  schedule(): void {
    const projects = new Map(this.store.projects().map((project) => [project.id, project]));
    const toSchedulable = (task: TaskRow): SchedulableTask => {
      const project = projects.get(task.project_id);
      const reservedBase = this.#starting.get(task.key);
      return {
        key: task.key,
        projectId: task.project_id,
        seq: task.seq,
        scope: JSON.parse(task.scope_json) as string[],
        base: reservedBase ?? task.base_branch ?? project?.base_branch ?? DEFAULT_PIN,
        exclusive: task.exclusive === 1,
      };
    };
    const allTasks = this.store.tasks();
    const byKey = new Map(allTasks.map((task) => [task.key, task]));
    const inFlight = allTasks
      .filter((task) => (WORKING.includes(task.phase) && task.slot_waiting === 0 && !this.#releasesSlot(task)) || this.#starting.has(task.key))
      .map(toSchedulable);
    const waiting = allTasks
      .filter(
        (task) =>
          !this.#brokenWorktrees.has(task.key) &&
          ((task.phase === "queued" && !this.#starting.has(task.key)) || (task.phase === "building" && task.slot_waiting === 1)),
      )
      .map(toSchedulable);
    const picked = pickReadyTasks({
      queued: waiting,
      inFlight,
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
      if (row.phase === "building" && row.slot_waiting === 1) {
        this.#atomic(() => {
          const now = this.#load(row.key);
          if (now.phase !== "building" || now.slot_waiting !== 1 || this.#brokenWorktrees.has(now.key)) return;
          this.store.updateTask(now.key, { slot_waiting: 0 });
          this.store.insertEffect({ taskKey: now.key, kind: "start_worker", stageIndex: now.stage_index, threadId: now.worker_thread_id });
          this.#event(now.key, "slot_admitted", "factory", `Admitted ${now.key} to a scheduler slot for stage ${this.#stage(now).label}.`);
        });
        continue;
      }
      this.#starting.set(pickedTask.key, pickedTask.base);
      this.#track(
        this.#start(pickedTask.key, pickedTask.base).finally(() => {
          this.#starting.delete(pickedTask.key);
          // If the task moved on (e.g., cancelled while starting) or transitioned out of queued, wake the scheduler
          // so any task waiting behind this reservation can start immediately without spin-retrying a failed start.
          if (this.store.task(pickedTask.key)?.phase !== "queued") this.schedule();
        }),
        `Starting ${pickedTask.key}`,
        pickedTask.key,
      );
    }
  }

  async #start(key: string, reservedBase: string): Promise<void> {
    const task = this.#load(key);
    if (task.phase !== "queued") return;
    const project = this.store.project(task.project_id)!;
    // Host work first: use the exact base branch reserved by schedule() (or repo default when DEFAULT_PIN).
    const base = reservedBase === DEFAULT_PIN ? await this.host.environments.defaultBranch(project.repo_path) : reservedBase;
    const branch = `factory/${key.toLowerCase()}`;
    const checkout = await this.host.environments.createWorktree({ repo: project.repo_path, branch, base, path: this.#worktreePath(project, key) });
    this.#atomic(() => {
      if (this.#load(key).phase !== "queued") return;
      this.store.updateTask(key, { phase: "building", branch, checkout_path: checkout.path, base_branch: base, base_commit: checkout.baseCommit });
      this.store.insertEffect({ taskKey: key, kind: "start_worker", stageIndex: 0, threadId: null });
      this.#event(key, "started", "factory", `Worktree ${checkout.path} on ${branch} from ${base} (${short(checkout.baseCommit)}).`);
    });
  }

  /**
   * The start_worker effect: give stage `stageIndex` a worker, the previous stage's thread when the role's model is
   * the same, else a new thread. Recorded only while the task still builds that stage with that previous worker; a
   * replay after the worker was recorded does nothing. The stage message goes out through the outbox.
   */
  async #startWorker(effect: EffectRow): Promise<void> {
    const key = effect.task_key;
    const stageIndex = effect.stage_index!;
    const previousThreadId = effect.thread_id;
    const task = this.#load(key);
    // Due while the effect is pending and the task still builds that stage with that previous worker. The effect is
    // settled in the transaction that records the worker, so a replay after it finds it done, also when the worker is
    // the previous stage's thread.
    const stillDue = (row: TaskRow) => this.store.effect(effect.id)?.status === "pending" && row.phase === "building" && row.stage_index === stageIndex && row.worker_thread_id === previousThreadId;
    if (!stillDue(task)) return;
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
    const recorded = this.#atomic(() => {
      const now = this.#load(key);
      if (!stillDue(now)) return false;
      this.store.settleEffect(effect.id);
      if (!reuse) {
        this.issueToken(threadId, "worker");
        this.store.linkThread(threadId, key, "worker", stageIndex);
        if (previousThreadId !== null) {
          this.store.retireThread(previousThreadId);
          this.store.revokeToken(previousThreadId);
        }
      }
      this.store.updateTask(key, { worker_thread_id: threadId });
      this.#message(key, threadId, stageMessage(now, stage, now.checkout_path!), "worker");
      this.#event(key, "worker", "factory", `${stage.label}: worker thread ${threadId} (${stage.role.providerId} ${stage.role.model}).`);
      return true;
    });
    if (!recorded && !reuse) await this.host.threads.stop(threadId);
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
    if (task.slot_waiting === 1) throw new FactoryError(`${task.key} is waiting for a scheduler slot and cannot submit until admitted.`);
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
      if (now.phase !== "building" || now.slot_waiting !== 0 || now.worker_thread_id !== by!.threadId || now.round !== round || now.stage_index !== task.stage_index) {
        throw new FactoryError(`${task.key} moved on while the Factory committed your work (it is ${now.phase}${now.slot_waiting === 1 ? ", waiting for a slot" : ""}). Read the task and go on from there.`);
      }
      if (this.store.pendingRoleSwapForTask(task.key, "worker") !== null || this.store.stopIntent(by!.threadId)?.status === "pending") {
        throw new FactoryError(`${task.key}'s worker is being swapped and cannot submit now.`);
      }
      this.store.updateTask(task.key, { phase: "gating", round: round + 1, submitted_commit: commit, summary: input.summary, evidence_json: JSON.stringify(input.evidence) });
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
      const task = this.#workerTask(by, "ask the person");
      if (ENDED.includes(task.phase)) throw new FactoryError(`${task.key} is ${task.phase}.`);
      if (task.slot_waiting === 1) throw new FactoryError(`${task.key} is waiting for a scheduler slot and cannot ask until admitted.`);
      if (this.store.pendingRoleSwapForTask(task.key, "worker") !== null || this.store.stopIntent(by!.threadId)?.status === "pending") {
        throw new FactoryError(`${task.key}'s worker is being swapped and cannot ask now.`);
      }
      this.store.insertCard({ id, taskKey: task.key, kind: "ask", threadId: by!.threadId, runId: null, itemId: null, question: input.question, options: input.options });
      this.#event(task.key, "card", actorWords(by), `Asked: ${input.question}`);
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
      const stage = this.#stage(task, run.stage_index);

      // Enforce task-pinned protected paths before gate items run, using a reserved non-colliding result ID.
      const protectedPaths = JSON.parse(task.protected_paths_json) as string[];
      if (protectedPaths.length > 0 && run.item_index === 0 && !this.store.results(runId).some((res) => res.item_id === PROTECTED_PATHS_RESULT_ID)) {
        const headBefore = await this.host.workspace.head(task.checkout_path!);
        const dirtyBefore = await this.host.workspace.dirty(task.checkout_path!);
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
          if (again === null || again.run.item_index !== 0) return false;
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
          if (again === null || again.run.item_index !== run.item_index) return false;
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
        if (again === null || again.run.waiting_card_id !== null) return;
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
      if (again === null || again.run.waiting_thread_id !== null) return false;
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
    // Host read first: the commit the checkout is on now.
    const head = await this.host.workspace.head(this.#load(asked.task_key).checkout_path!);
    const result = this.#atomic(() => {
      const waiting = this.store.runWaitingOn(by.threadId);
      if (waiting === null || waiting.id !== asked.id) throw new FactoryError("No gate waits on a review by this thread any more.");
      const current = this.#current(waiting.id);
      if (current === null) throw new FactoryError(`${waiting.task_key} moved on: the review is no longer needed.`);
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
      if (current === null) return null;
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
        return { kind: "done" as const };
      }
      this.store.updateTask(task.key, { phase: "merging" });
      this.#event(task.key, "stage_passed", "factory", `${stage.label} passed its gate at ${short(run.commit_sha)}; merging.`);
      return { kind: "merge" as const, key: task.key };
    });
    if (outcome?.kind === "merge") return this.#merge(outcome.key);
    if (outcome?.kind === "done" || (outcome?.kind === "next" && outcome.reschedule)) this.schedule();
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
    return rows.filter((card) => this.canReceiveEvent(by.threadId, card.task_key));
  }

  /** Return only the owning `task_key` of `cardId` (for in-harness ownership checks without leaking card contents). */
  cardTaskKey(cardId: string): string | null {
    return this.store.card(cardId)?.task_key ?? null;
  }

  /** Answer a card. A thread never answers a card of a task it holds (refuseOwn). */
  decide(cardId: string, input: { option: string; note?: string }, by: Actor): CardRow {
    const gateRun = this.#atomic(() => {
      const card = this.store.card(cardId);
      if (card === null) throw new FactoryError(`There is no card ${cardId}.`);
      if (card.status !== "open") throw new FactoryError(`The card ${cardId} is ${card.status}.`);
      const task = this.#load(card.task_key);
      if (card.kind === "gate" && by !== null) {
        throw new Forbidden(`Only the person can answer the human gate card of ${task.key}.`);
      }
      this.refuseOwn(by, { task }, `Answering a card of ${task.key}`);
      const options = JSON.parse(card.options_json) as CardOption[];
      const chosen = options.find((option) => option.id === input.option);
      if (chosen === undefined) throw new FactoryError(`The card has no option ${input.option}: ${options.map((option) => option.id).join(", ")}.`);
      const note = input.note?.trim() === "" ? null : (input.note ?? null);
      if (card.kind === "ask") {
        this.store.answerCard(cardId, chosen.id, note, actorWords(by));
        this.#event(task.key, "card_answered", actorWords(by), `${card.question} → ${chosen.label}`);
        let targetWorker: string | null = null;
        if (card.thread_id !== null && !ENDED.includes(task.phase)) {
          if (task.worker_thread_id === card.thread_id) {
            targetWorker = card.thread_id;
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
              targetWorker = cursor;
            }
          }
        }
        this.#message(task.key, targetWorker, `Your question "${card.question}" was answered: ${chosen.label}${note === null ? "" : `\nNote: ${note}`}`, "worker");
        return null;
      }
      const current = card.run_id === null ? null : this.#current(card.run_id);
      if (current === null || current.run.waiting_card_id !== cardId) throw new FactoryError(`The gate of ${task.key} moved on: the card no longer counts.`);
      this.store.answerCard(cardId, chosen.id, note, actorWords(by));
      this.store.insertResult({ runId: current.run.id, itemId: card.item_id!, kind: "question", outcome: chosen.id === "pass" ? "pass" : "fail", respondent: actorWords(by), output: note ?? chosen.label });
      if (chosen.id !== "pass") {
        this.#failRun(current.run, card.question, note ?? "The person answered No.");
        return null;
      }
      this.store.updateRun(current.run.id, { item_index: current.run.item_index + 1, waiting_card_id: null });
      this.#event(task.key, "card_answered", actorWords(by), `${card.question} → ${chosen.label}`);
      return current.run.id;
    });
    if (gateRun !== null) this.#track(this.#runGate(gateRun), `The card ${cardId}`, this.store.card(cardId)!.task_key);
    return this.store.card(cardId)!;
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
    if (task.phase !== "merging") return;
    const project = this.store.project(task.project_id)!;
    const gated = task.submitted_commit!;
    // Host reads first: the branch's tip, then the merge of exactly the gated commit.
    const tip = await this.host.workspace.head(task.checkout_path!);
    const result =
      tip !== gated
        ? { status: "moved" as const, output: `The branch is at ${short(tip)}, past the gated commit ${short(gated)}: commits made after your submit have not been through the gate.` }
        : await this.host.workspace.merge({ repo: project.repo_path, commit: gated, into: task.base_branch!, message: `Merge ${key}: ${task.title}` });
    this.#atomic(() => {
      const now = this.#load(key);
      if (now.phase !== "merging" || now.submitted_commit !== gated) return;
      if (result.status !== "merged") {
        this.store.updateTask(key, { phase: "building" });
        this.#message(key, now.worker_thread_id, `The Factory did not merge ${key} into ${task.base_branch} (${result.status}):\n${result.output}\n\n${result.status === "moved" ? "Call factory_submit again so the gate checks your latest commit." : `Merge ${task.base_branch} into your branch, resolve it, commit, and call factory_submit again.`}`, "worker");
        this.#event(key, "merge_failed", "factory", `The local merge of ${short(gated)} into ${task.base_branch} did not happen (${result.status}).`);
        return;
      }
      this.store.updateTask(key, { phase: "done", merged_commit: result.commit });
      for (const link of this.store.taskThreads(key)) {
        this.store.retireThread(link.thread_id);
        this.store.revokeToken(link.thread_id);
      }
      this.store.supersedeRoleSwapsForTask(key, "task merged");
      this.store.insertEffect({ taskKey: key, kind: "cleanup" });
      this.#event(key, "merged", "factory", `Merged ${short(gated)} into ${task.base_branch} at ${short(result.commit)}.`);
    });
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

  cancel(key: string, by: Actor): TaskRow {
    this.#atomic(() => {
      const task = this.#load(key);
      this.refuseOwn(by, { task }, `Cancelling ${key}`);
      if (ENDED.includes(task.phase)) throw new FactoryError(`${key} is ${task.phase} already.`);
      if (task.phase === "merging") throw new FactoryError(`${key} is merging: wait for the merge to end.`);
      this.store.updateTask(key, { phase: "cancelled", slot_waiting: 0 });
      const run = this.store.runningRun(key);
      if (run !== null) this.store.updateRun(run.id, { status: "cancelled", ended_at: this.host.now(), waiting_thread_id: null, waiting_card_id: null });
      this.store.cancelCards(key);
      this.store.supersedeRoleSwapsForTask(key, "task cancelled");
      for (const link of this.store.taskThreads(key).filter((each) => each.retired === 0)) {
        this.store.retireThread(link.thread_id);
        this.store.revokeToken(link.thread_id);
        // A thread stopping its own task would abort the call it makes: only other threads are stopped.
        if (link.thread_id !== by?.threadId) this.store.insertEffect({ taskKey: key, kind: "stop_thread", threadId: link.thread_id });
      }
      this.#event(key, "cancelled", actorWords(by), `Cancelled; the worktree ${task.checkout_path ?? "(none)"} stays.`);
    });
    this.schedule();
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
        const stopsOk = await this.stops.reconcile(this.#brokenWorktrees);
        const swapsOk = await this.roles.reconcilePendingSwaps(this.#brokenWorktrees);
        degraded = !(wtOk && stopsOk && swapsOk);
      } catch (error) {
        degraded = true;
        this.#fail(error, "Unexpected failure during live repair");
      }
      this.#readiness = degraded ? "degraded" : "ready";
      this.#drain();
      for (const task of this.store.tasks()) {
        if (this.#brokenWorktrees.has(task.key)) continue;
        if (task.phase === "gating") {
          const gateRun = this.store.runningRun(task.key);
          if (gateRun !== null && !this.#activeGates.has(gateRun.id)) {
            this.#track(this.#runGate(gateRun.id), `Repairing ${task.key}`, task.key);
          }
        }
        if (task.phase === "merging" && !this.#activeMerges.has(task.key)) {
          this.#track(this.#merge(task.key), `Repairing ${task.key}`, task.key);
        }
      }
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
      for (const task of this.store.tasks()) {
        if (this.#brokenWorktrees.has(task.key)) continue;
        if (task.phase === "gating") {
          const run = this.store.runningRun(task.key);
          if (run !== null) this.#track(this.#runGate(run.id), `Recovering ${task.key}`, task.key);
        }
        if (task.phase === "merging") this.#track(this.#merge(task.key), `Recovering ${task.key}`, task.key);
      }
      this.host.threads.resume?.();
      this.schedule();
    })();
    this.#ready = recovery.catch(() => undefined);
    this.#track(recovery, "Recovering Factory state");
  }
}
