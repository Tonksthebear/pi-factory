// The Factory's host boundary: the minimal surface the engine needs from its runtime, modeled on bb-plugin-factory's
// BbPluginApi subset (storage, threads, environments, workspace, providers, events). Nothing here imports a Pi
// runtime type: the engine, store and operations depend on these interfaces only, and src/host/ adapts them to
// @earendil-works/pi-durable (threads, providers) and to local git (environments, workspace).

// ── storage ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface SqlRunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface SqlStatement {
  run(...params: unknown[]): SqlRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

/** A synchronous SQLite connection: every read and guarded write of the engine runs with no await between them. */
export interface SqlDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): SqlStatement;
  transaction<F extends (...args: never[]) => unknown>(fn: F): F;
  close(): unknown;
}

export interface StorageHost {
  /** The Factory's own database (tasks, gates, cards, events). */
  database(): SqlDatabase;
  /**
   * Apply the migrations not applied yet, in order, each in its own transaction. Append-only: a migration already
   * applied whose text differs from the one given now is refused, so an edit or a reorder fails loudly.
   */
  migrate(db: SqlDatabase, migrations: readonly string[]): void;
}

// ── threads (durable agent conversations) ─────────────────────────────────────────────────────────────────────────

/** A provider and a model, as a pipeline's role or respondent names them. */
export interface ModelChoice {
  providerId: string;
  model: string;
}

export interface ThreadSpec {
  /** Which agent tools the thread gets (AgentTool.roles). */
  role: string;
  title: string;
  model: ModelChoice;
  /** Optional reasoning / thinking level override (e.g., "low", "medium", "high"). */
  reasoningLevel?: string;
  /** Optional permission mode override ("accept-edits", "auto", "full"). */
  permissionMode?: "accept-edits" | "auto" | "full";
  /** The thread's working directory: the task's checkout. */
  cwd: string;
  instructions: string;
  /** Stable idempotency key persisted atomically with conversation creation to prevent duplicate spawns across crashes. */
  creationKey?: string;
}

export interface ThreadConfig {
  providerId: string | null;
  model: string | null;
  reasoningLevel: string | null;
  permissionMode: "accept-edits" | "auto" | "full" | null;
}

/** A thread's turn state, read from durable state: exact, also after a restart. */
export interface ThreadStatus {
  threadId: string;
  /** active: a run is working (a model turn or a tool call); idle: nothing runs. */
  state: "active" | "idle";
  /** Messages queued behind the running work. */
  queued: number;
  /** The tool calls of the current round, by tool name. */
  activeTools: string[];
  /** Why the last run ended without an answer, until the next run starts. */
  lastFailure: string | null;
}

export interface ThreadUsage {
  totalTokens: number;
  cost: number;
  byModel: Record<string, { totalTokens: number; cost: number }>;
}

/** A tool call emitted by an assistant turn or currently executing in a thread's live state. */
export interface ThreadToolCall {
  callId: string;
  name: string;
  arguments?: Record<string, unknown>;
  /** Reported from live tool state or recorded tool result; omitted when only the request is recorded. */
  status?: "pending" | "running" | "sleeping" | "waiting" | "done" | "error";
  output?: string;
  isError?: boolean;
  durationMs?: number;
}

/** A single message in a durable thread's transcript (Pi-agnostic). */
export interface ThreadMessage {
  id: string;
  role: "user" | "assistant" | "toolResult" | "system";
  text: string;
  thinking?: string;
  toolCalls?: ThreadToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  stopReason?: string;
  timestamp?: number;
}

/** Live execution state of a thread read from durable LiveDoc + InboxDoc state. */
export interface ThreadLiveState {
  state: "active" | "idle";
  queued: number;
  turns: number;
  streamingText?: string;
  streamingThinking?: string;
  activeTools: ThreadToolCall[];
  lastFailure: string | null;
  retry?: { from: number; at: number; error: string } | null;
}

/** Read-only snapshot of a durable thread's configuration, transcript messages, live state, and usage. */
export interface ThreadTranscript {
  threadId: string;
  providerId: string | null;
  model: string | null;
  reasoningLevel: string | null;
  permissionMode: "accept-edits" | "auto" | "full" | null;
  messages: ThreadMessage[];
  hasEarlier: boolean;
  live: ThreadLiveState;
  usage: ThreadUsage | null;
}

export interface ReadThreadTranscriptOptions {
  /** Maximum number of recent entries to include (default 50, max 500). */
  limit?: number;
}

/** Incremental live update emitted when a subscribed thread appends entries or changes live state. */
export interface ThreadTranscriptUpdate {
  threadId: string;
  appendedMessages: ThreadMessage[];
  live: ThreadLiveState;
  usage: ThreadUsage | null;
}

/** Subscription handle returned by ThreadsHost.subscribeThread with an atomic baseline snapshot. */
export interface ThreadSubscriptionHandle {
  snapshot: ThreadTranscript;
  unsubscribe: () => void;
}

export type StopIfIdleResult = "stopped" | "active" | "gone";

/** Root-anchored protected path rule set shared across host, engine, daemon, and extension. */
export interface ProtectedPathRuleSet {
  root: string;
  paths: readonly string[];
}

export interface ThreadsHost {
  /** Create a thread durably (its agent, model, tools and working directory) and return its id. */
  create(spec: ThreadSpec): Promise<string>;
  /**
   * Durably admit a message: it starts a run when the thread is idle, else it queues (or steers when mode is "steer")
   * behind the running work. A second send with the same `requestId` admits nothing new.
   */
  send(threadId: string, text: string, options?: { requestId?: string; mode?: "queue" | "steer" }): Promise<void>;
  /** Subscribe to durable thread run completions (used for stop-card opening and unanswered card escalation). */
  onThreadIdle?(listener: (threadId: string) => void): () => void;
  status(threadId: string): Promise<ThreadStatus | null>;
  config?(threadId: string): Promise<ThreadConfig | null>;
  usage(threadId: string): Promise<ThreadUsage | null>;
  /** Read a thread's durable transcript snapshot (messages, tool calls, live state, and usage). */
  readThreadTranscript?(threadId: string, options?: ReadThreadTranscriptOptions): Promise<ThreadTranscript | null>;
  /** Subscribe to incremental transcript and live-state updates from an atomic snapshot baseline. Returns null if absent. */
  subscribeThread?(
    threadId: string,
    onUpdate: (update: ThreadTranscriptUpdate) => void,
    options?: ReadThreadTranscriptOptions,
  ): Promise<ThreadSubscriptionHandle | null>;
  /** Abort the thread's running work and withdraw its queued messages. */
  stop(threadId: string): Promise<void>;
  /**
   * Atomically confirm the thread is idle (no live run) and withdraw any queued inputs without interrupting an active
   * turn. Returns "active" if a run is live, "gone" if the thread does not exist, or "stopped" when confirmed idle.
   */
  stopIfIdle(threadId: string): Promise<StopIfIdleResult>;
  /** Supply per-thread environment variables (such as vouched bearer tokens) to a thread's execution environment. */
  setThreadEnv?(resolver: (threadId: string) => Record<string, string> | undefined): void;
  /** Supply structured root-anchored protected path rules to a durable thread's execution environment. */
  setThreadProtectedPaths?(resolver: (threadId: string) => ProtectedPathRuleSet[] | undefined): void;
  /** Enable durable task scheduling after tools and env resolvers are registered. */
  resume?(): void;
  /**
   * Hold a thread under a specific `reason` before scheduler resume (e.g., `worktree:PIF-1`): pauses its model/tool
   * execution without aborting any in-flight run or withdrawing queued `pi.inbox` messages, while healthy threads
   * continue. Multiple reasons can hold the same thread; it only releases once all reasons are cleared via `unhold`.
   */
  hold?(threadId: string, reason?: string): void | Promise<void>;
  /** Whether a thread is currently held under any hold reason. */
  isHeld?(threadId: string): boolean;
  /** Release one hold `reason` for a thread; resumes its preserved run and `pi.inbox` once no reasons remain. */
  unhold?(threadId: string, reason?: string): void;
  /** Release `reason` from every thread currently holding it (even if task bindings changed while held). */
  unholdReason?(reason: string): void;
  /** Resolve once a specific thread has no active turn or queued work. */
  waitForThreadIdle?(threadId: string): Promise<void>;
  /** Resolve once no thread has live work. */
  waitForIdle(): Promise<void>;
}

// ── agent tools ───────────────────────────────────────────────────────────────────────────────────────────────────

export interface AgentToolCall {
  /** The thread the host vouches made the call. */
  threadId: string;
  signal: AbortSignal | undefined;
}

export interface AgentToolResult {
  text: string;
  isError: boolean;
}

export interface AgentTool {
  name: string;
  description: string;
  /** A JSON Schema object. */
  parameters: Record<string, unknown>;
  /** The thread roles that get the tool. */
  roles: readonly string[];
  execute(args: unknown, call: AgentToolCall): Promise<AgentToolResult>;
}

export interface AgentsHost {
  /** Register tools for threads; a thread created later gets the tools of its role. */
  registerTool(tool: AgentTool): void;
}

// ── environments and workspace (local git) ────────────────────────────────────────────────────────────────────────

export interface Checkout {
  path: string;
  branch: string;
  /** The base commit the branch was made from (or its current merge base when the worktree was reused). */
  baseCommit: string;
}

export interface EnvironmentsHost {
  defaultBranch(repo: string): Promise<string>;
  /** Create the branch's worktree from `base`, or reuse the worktree that already has the branch. */
  createWorktree(input: { repo: string; branch: string; base: string; path: string }): Promise<Checkout>;
  /** Remove the worktree (forced only when it is clean). */
  removeWorktree(input: { repo: string; path: string }): Promise<{ removed: boolean; output: string }>;
}

export interface CommandResult {
  exitCode: number | null;
  timedOut: boolean;
  output: string;
}

export type MergeResult =
  | { status: "merged"; commit: string }
  | { status: "conflict"; output: string }
  | { status: "refused"; output: string };

export interface WorkspaceHost {
  head(cwd: string): Promise<string>;
  /** Paths with uncommitted changes (tracked or untracked). */
  dirty(cwd: string): Promise<string[]>;
  /** Stage and commit everything; `committed` is false when there was nothing to commit. */
  commitAll(cwd: string, message: string): Promise<{ commit: string; committed: boolean }>;
  /** The diff from `base` to `commit` (`base...commit`): what that commit changes, whatever the checkout's HEAD is now. */
  diff(cwd: string, base: string, commit: string, maxBytes?: number): Promise<string>;
  /** Complete, machine-readable list of repository-relative paths changed between `base` and `commit`. */
  changedFiles(cwd: string, base: string, commit: string): Promise<string[]>;
  /** Run a project check command in the checkout, in its own process group. */
  run(cwd: string, command: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<CommandResult>;
  /** Merge exactly `commit` into the branch `into` locally with a merge commit; a conflict leaves the base as it was. */
  merge(input: { repo: string; commit: string; into: string; message: string }): Promise<MergeResult>;
  /** Delete the branch only when its commit is in `mergedInto`. */
  deleteBranch(input: { repo: string; branch: string; mergedInto: string }): Promise<boolean>;
}

// ── providers and events ──────────────────────────────────────────────────────────────────────────────────────────

export interface ProviderModels {
  providerId: string;
  models: { id: string; name: string }[];
}

export interface ProvidersHost {
  list(): Promise<ProviderModels[]>;
}

export interface FactoryEvent {
  id?: number;
  taskKey: string | null;
  kind: string;
  actor?: string;
  body: string;
  at: number;
  /** Optional card ID for card lifecycle events (`card`, `card_routed`, `card_escalated`). */
  cardId?: string;
  /** Optional delivery mode hint for interactive Pi watch notices (`pi.sendMessage`). */
  deliverAs?: "steer" | "followUp" | "nextTurn";
}

export interface EventsHost {
  emit(event: FactoryEvent): void;
  subscribe(listener: (event: FactoryEvent) => void): () => void;
}

/** Everything the engine reaches its runtime through. */
export interface FactoryHost {
  storage: StorageHost;
  threads: ThreadsHost;
  agents: AgentsHost;
  environments: EnvironmentsHost;
  workspace: WorkspaceHost;
  providers: ProvidersHost;
  events: EventsHost;
  now(): number;
  close(): Promise<void>;
}
