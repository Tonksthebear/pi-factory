// Durable threads on @earendil-works/pi-durable: one Harness over one SQLite file, one conversation per thread. Every
// turn, queued message and running tool call is committed before it shows (pi.agent, pi.inbox, pi.live, pi.usage), so
// the Factory reads a thread's exact active/idle state from storage, also after a restart. This is the only module
// that imports the durable runtime; the engine sees ThreadsHost, AgentsHost and ProvidersHost.
import { dirname, relative } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  createRegistry,
  defineDoc,
  defineExtension,
  defineSignal,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  InboxDoc,
  LiveDoc,
  ToolTask,
  UsageDoc,
  type ConversationId,
  type Extension,
  type HarnessSettings,
  type Registry,
  type SetTimer,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { ExecutionError, FileError, err, type ExecutionEnv, type ShellExecOptions } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { matchedProtectedPaths } from "../engine/settings.js";
import { RetiredThreadError } from "../errors.js";
import {
  buildSandboxedCommand,
  canonicalOrResolve,
  canonicalOrResolveWithParent,
  isInsideProtectedDir,
  isOutsideRelative,
  resolveProtectedWriteSubpaths,
  SandboxUnavailableError,
} from "./sandbox.js";
import { readDurableThreadTranscript, subscribeDurableThread, toThreadUsage } from "./thread-transcript.js";
import type {
  AgentTool,
  AgentsHost,
  ProtectedPathRuleSet,
  ProviderModels,
  ProvidersHost,
  ReadThreadTranscriptOptions,
  StopIfIdleResult,
  ThreadConfig,
  ThreadSpec,
  ThreadStatus,
  ThreadsHost,
  ThreadSubscriptionHandle,
  ThreadTranscript,
  ThreadTranscriptUpdate,
  ThreadUsage,
} from "./types.js";

/** The extension that carries the Factory's agent tools; reinstalled under this name when a tool is registered. */
const FACTORY_EXTENSION = "pi-factory";

/** Session-scoped creation key index persisted atomically with conversation creation to prevent duplicate spawns. */
const CreationIndexDoc = defineDoc<{ byKey: Record<string, string> }>({
  kind: "pi-factory.creations",
  version: 1,
  scope: "session",
  initial: () => ({ byKey: {} }),
  checkpointWhen: () => true,
});

/** Conversation-scoped retirement seal set atomically by stopIfIdle so no new turn can start after retirement. */
const RetiredDoc = defineDoc<{ retired: boolean }>({
  kind: "pi-factory.retired",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ retired: false }),
  checkpointWhen: () => true,
});

/** Conversation-scoped role-agent runtime settings persisted alongside pi-durable's AgentDoc. */
const ThreadConfigDoc = defineDoc<{ permissionMode: "accept-edits" | "auto" | "full" | null; reasoningLevel: string | null }>({
  kind: "pi-factory.thread_config",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ permissionMode: null, reasoningLevel: null }),
  checkpointWhen: () => true,
});

const THINKING_LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
function toThinkingLevel(level: string | undefined): ModelThinkingLevel | undefined {
  if (level === undefined) return undefined;
  return (THINKING_LEVELS as readonly string[]).includes(level) ? (level as ModelThinkingLevel) : undefined;
}

/**
 * Filter coding tools according to permissionMode:
 * - "accept-edits": allows file read/write/edit only; excludes bash (shell execution refused).
 * - "auto" / "full" / unset: allows all coding tools (bash runs inside the execution env).
 */
function codingToolsForMode(allCoding: readonly ToolRegistration[], permissionMode: ThreadSpec["permissionMode"]): ToolRegistration[] {
  if (permissionMode === "accept-edits") {
    return allCoding.filter((tool) => tool.name !== "bash");
  }
  return [...allCoding];
}

export interface PiDurableOptions {
  /** The SQLite file of the threads' durable state. */
  path: string;
  /** pi-ai models: the catalog and credentials the threads run with. */
  models: Models;
  /** Give threads pi-durable's read, write, edit and bash tools in their checkout (default true). */
  codingTools?: boolean;
  settings?: HarnessSettings;
  now?: () => number;
  setTimer?: SetTimer;
  /** Per-thread environment variables injected into NodeExecutionEnv's shellEnv (never into prompts). */
  threadEnv?: (threadId: string) => Record<string, string> | undefined;
  /** Resume unfinished durable runs on open (default true). Set false to register tools and env before resuming. */
  autoResume?: boolean;
  /** Failures that do not fail a call (a faulted task, a throwing tool), for the host's log. */
  onReport?: (message: string) => void;
}

const toConversationId = (threadId: string): ConversationId | null => {
  const id = Number(threadId);
  return Number.isSafeInteger(id) && id > 0 ? (id as unknown as ConversationId) : null;
};

/**
 * Wraps NodeExecutionEnv so worker coding tools and shell subprocesses cannot read or modify files inside the
 * Factory daemon's dataDir (human token, SQLite stores), cannot modify project protected-paths (structured rule sets,
 * preserving globs with commas or braces), and so bash commands always override PI_FACTORY_HUMAN_TOKEN to empty string.
 * Fails closed if the platform lacks a supported OS shell sandbox or if a glob cannot be expressed in Seatbelt.
 */
function createIsolatedEnv(
  inner: NodeExecutionEnv,
  protectedDir: string,
  extraEnv: Record<string, string>,
  protectedRuleSets: readonly ProtectedPathRuleSet[],
): ExecutionEnv {
  const protectedRoot = canonicalOrResolve(protectedDir);
  const normalizedSets = protectedRuleSets
    .map((set) => ({ root: canonicalOrResolve(set.root), paths: set.paths.filter((p) => p.trim() !== "") }))
    .filter((set) => set.paths.length > 0);

  const isProtected = (targetPath: string): boolean => isInsideProtectedDir(targetPath, inner.cwd, protectedRoot);
  const matchProtectedWrite = (targetPath: string): string | null => {
    if (normalizedSets.length === 0) return null;
    const resolved = canonicalOrResolveWithParent(targetPath, inner.cwd);
    for (const set of normalizedSets) {
      const rel = relative(set.root, resolved).replace(/\\/g, "/");
      if (rel === "" || isOutsideRelative(rel)) continue;
      const hit = matchedProtectedPaths([rel], set.paths)[0]?.glob ?? null;
      if (hit !== null) return hit;
    }
    return null;
  };
  const denied = <T = never>(targetPath: string) => Promise.resolve(err<T, FileError>(new FileError("permission_denied", `Access to Factory daemon directory is denied: ${targetPath}`, targetPath)));
  const deniedWrite = <T = never>(targetPath: string, glob: string) =>
    Promise.resolve(err<T, FileError>(new FileError("permission_denied", `Write to protected path "${targetPath}" (matches "${glob}") is denied.`, targetPath)));
  const guardWrite = <T>(targetPath: string, work: () => Promise<T>): Promise<T> => {
    if (isProtected(targetPath)) return denied(targetPath) as unknown as Promise<T>;
    const hit = matchProtectedWrite(targetPath);
    if (hit !== null) return deniedWrite(targetPath, hit) as unknown as Promise<T>;
    return work();
  };

  return {
    get id() {
      return inner.id;
    },
    get cwd() {
      return inner.cwd;
    },
    watch: (targets, onChange, ctx) => inner.watch(targets, onChange, ctx),
    absolutePath: (p, ctx) => inner.absolutePath(p, ctx),
    joinPath: (parts, ctx) => inner.joinPath(parts, ctx),
    exec: (command, options: ShellExecOptions | undefined, ctx) => {
      let wrappedCommand: readonly string[];
      try {
        const protectedWritePaths: string[] = [];
        for (const set of normalizedSets) {
          const resolved = resolveProtectedWriteSubpaths(set.root, set.paths);
          if (resolved === null) {
            return Promise.resolve(
              err(
                new ExecutionError(
                  "shell_unavailable",
                  "Blocked shell execution: protected-paths contains a glob pattern that cannot be enforced by the OS shell sandbox.",
                ),
              ),
            );
          }
          protectedWritePaths.push(...resolved);
        }
        wrappedCommand = buildSandboxedCommand(command, {
          protectedDirs: [protectedRoot],
          protectedWritePaths,
        });
      } catch (error) {
        if (error instanceof SandboxUnavailableError) {
          return Promise.resolve(err(new ExecutionError("shell_unavailable", error.message, error)));
        }
        throw error;
      }
      return inner.exec(
        wrappedCommand,
        {
          ...options,
          env: {
            ...extraEnv,
            ...(options?.env ?? {}),
            // Explicitly override process.env.PI_FACTORY_HUMAN_TOKEN in getShellEnv's extraEnv layer.
            PI_FACTORY_HUMAN_TOKEN: "",
          },
        },
        ctx,
      );
    },
    openTextLineReader: (p, ctx) => (isProtected(p) ? denied(p) : inner.openTextLineReader(p, ctx)),
    readTextFile: (p, ctx) => (isProtected(p) ? denied(p) : inner.readTextFile(p, ctx)),
    readTextLines: (p, opts, ctx) => (isProtected(p) ? denied(p) : inner.readTextLines(p, opts, ctx)),
    readBinaryFile: (p, ctx) => (isProtected(p) ? denied(p) : inner.readBinaryFile(p, ctx)),
    openBinaryReader: (p, opts, ctx) => (isProtected(p) ? denied(p) : inner.openBinaryReader(p, opts, ctx)),
    writeFile: (p, content, ctx) => guardWrite(p, () => inner.writeFile(p, content, ctx)),
    appendFile: (p, content, ctx) => guardWrite(p, () => inner.appendFile(p, content, ctx)),
    truncateFile: (p, size, ctx) => guardWrite(p, () => inner.truncateFile(p, size, ctx)),
    flushFile: (p, ctx) => (isProtected(p) ? denied(p) : inner.flushFile(p, ctx)),
    flushDir: (p, ctx) => (isProtected(p) ? denied(p) : inner.flushDir(p, ctx)),
    renameFile: (src, dst, ctx) => {
      if (isProtected(src) || isProtected(dst)) return denied(src);
      const hitSrc = matchProtectedWrite(src);
      if (hitSrc !== null) return deniedWrite(src, hitSrc);
      const hitDst = matchProtectedWrite(dst);
      if (hitDst !== null) return deniedWrite(dst, hitDst);
      return inner.renameFile(src, dst, ctx);
    },
    fileInfo: (p, ctx) => (isProtected(p) ? denied(p) : inner.fileInfo(p, ctx)),
    listDir: (p, ctx) => (isProtected(p) ? denied(p) : inner.listDir(p, ctx)),
    openDirReader: (p, ctx) => (isProtected(p) ? denied(p) : inner.openDirReader(p, ctx)),
    canonicalPath: (p, ctx) => (isProtected(p) ? denied(p) : inner.canonicalPath(p, ctx)),
    exists: (p, ctx) => (isProtected(p) ? denied(p) : inner.exists(p, ctx)),
    createDir: (p, opts, ctx) => guardWrite(p, () => inner.createDir(p, opts, ctx)),
    remove: (p, opts, ctx) => guardWrite(p, () => inner.remove(p, opts, ctx)),
    createTempDir: (prefix, ctx) => inner.createTempDir(prefix, ctx),
    createTempFile: (opts, ctx) => inner.createTempFile(opts, ctx),
    cleanup: (ctx) => inner.cleanup(ctx),
  };
}

/** Signal key used to durably park a held conversation's tool calls until unhold() wakes them via registry update. */
const HoldReleaseSignal = defineSignal({
  name: "pi-factory.hold-release",
  version: 1,
  schema: { type: "object", properties: {} },
});

interface HoldGate {
  readonly promise: Promise<void>;
  readonly release: () => void;
}

interface HoldEntry {
  readonly gate: HoldGate;
  readonly reasons: Set<string>;
}

function createHoldGate(): HoldGate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return new Promise(() => undefined);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

export class PiDurableThreads implements ThreadsHost, AgentsHost, ProvidersHost {
  readonly #tools = new Map<string, AgentTool>();
  readonly #registrations = new Map<string, ToolRegistration>();
  readonly #creating = new Map<string, Promise<string>>();
  readonly #heldThreads = new Map<string, HoldEntry>();
  readonly #idleListeners = new Set<(threadId: string) => void | Promise<void>>();
  readonly #pendingIdle = new Set<Promise<void>>();
  readonly #threadSubscriptions = new Set<() => void>();
  readonly #context: Context = BACKGROUND_CONTEXT;
  #closed = false;
  #threadEnv: ((threadId: string) => Record<string, string> | undefined) | undefined;
  #threadProtectedPaths: ((threadId: string) => ProtectedPathRuleSet[] | undefined) | undefined;

  private constructor(
    readonly harness: Harness,
    private readonly registry: Registry,
    private readonly models: Models,
    private readonly codingTools: boolean,
    threadEnv?: (threadId: string) => Record<string, string> | undefined,
  ) {
    this.#threadEnv = threadEnv;
    this.#installFactoryExtension();
  }

  static async open(options: PiDurableOptions): Promise<PiDurableThreads> {
    const registry = createRegistry();
    const codingTools = options.codingTools ?? true;
    if (codingTools) registry.install(CodingTools);
    registry.install(defineExtension({ name: FACTORY_EXTENSION, tools: [] }));
    const storage = await openNodeSqliteStorage(options.path);
    let resolveEnv: ((threadId: string) => Record<string, string> | undefined) | undefined = options.threadEnv;
    let resolveProtected: ((threadId: string) => ProtectedPathRuleSet[] | undefined) | undefined;
    const protectedDir = dirname(options.path);
    const harness = await Harness.open(
      storage,
      {
        models: options.models,
        registry,
        ...(options.settings === undefined ? {} : { settings: options.settings }),
        env: ({ conversationId, cwd }) => {
          const id = String(conversationId);
          const extra = resolveEnv?.(id) ?? {};
          const rules = resolveProtected?.(id) ?? [];
          const inner = new NodeExecutionEnv({
            cwd: cwd ?? process.cwd(),
            shellEnv: { ...extra, PI_FACTORY_HUMAN_TOKEN: "" },
          });
          return createIsolatedEnv(inner, protectedDir, extra, rules);
        },
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.setTimer === undefined ? {} : { setTimer: options.setTimer }),
        onReport: (report) => options.onReport?.(`${report.kind}: ${report.error instanceof Error ? report.error.message : String(report.error)}`),
      },
      BACKGROUND_CONTEXT,
    );
    const threads = new PiDurableThreads(harness, registry, options.models, codingTools, options.threadEnv);
    resolveEnv = (threadId) => threads.#threadEnv?.(threadId);
    resolveProtected = (threadId) => threads.#threadProtectedPaths?.(threadId);
    // Continue any run the last process left unfinished: the threads' turns survive a restart.
    if (options.autoResume ?? true) harness.resume();
    return threads;
  }

  setThreadEnv(resolver: (threadId: string) => Record<string, string> | undefined): void {
    this.#threadEnv = resolver;
  }

  setThreadProtectedPaths(resolver: (threadId: string) => ProtectedPathRuleSet[] | undefined): void {
    this.#threadProtectedPaths = resolver;
  }

  #installFactoryExtension(): void {
    const generationHold = hook(GenerationTask, {
      beforeRequest: async (_request, api, ctx) => {
        const entry = this.#heldThreads.get(String(api.conversationId));
        if (entry === undefined) return undefined;
        await Promise.race([entry.gate.promise, waitForAbort(ctx.abortSignal)]);
        return undefined;
      },
      afterRun: (_run, api) => {
        const threadId = String(api.conversationId);
        if (!this.#closed && this.#idleListeners.size > 0) {
          const work = this.waitForThreadIdle(threadId).then(async () => {
            if (this.#closed) return;
            for (const listener of [...this.#idleListeners]) {
              if (this.#closed) return;
              try {
                await listener(threadId);
              } catch {
                // Ignore listener errors.
              }
            }
          });
          this.#pendingIdle.add(work);
          void work.finally(() => this.#pendingIdle.delete(work));
        }
        return undefined;
      },
    });
    const toolHold = hook(ToolTask, {
      beforeTool: (_call, api) => {
        if (this.#heldThreads.has(String(api.conversationId))) {
          return { sleep: { signals: [HoldReleaseSignal.key("release")] } };
        }
        return undefined;
      },
    });
    this.registry.install(
      defineExtension({
        name: FACTORY_EXTENSION,
        tools: [...this.#registrations.values()],
        hooks: [generationHold, toolHold],
      }),
    );
  }

  resume(): void {
    this.harness.resume();
  }

  hold(threadId: string, reason = "default"): void {
    const existing = this.#heldThreads.get(threadId);
    if (existing !== undefined) {
      existing.reasons.add(reason);
      return;
    }
    this.#heldThreads.set(threadId, { gate: createHoldGate(), reasons: new Set([reason]) });
  }

  isHeld(threadId: string): boolean {
    return this.#heldThreads.has(threadId);
  }

  unhold(threadId: string, reason = "default"): void {
    const entry = this.#heldThreads.get(threadId);
    if (entry === undefined) return;
    entry.reasons.delete(reason);
    if (entry.reasons.size > 0) return;
    this.#heldThreads.delete(threadId);
    entry.gate.release();
    // Publishing the extension wakes any ToolTask parked in beforeTool's sleep gate immediately.
    this.#installFactoryExtension();
    this.harness.resume();
  }

  unholdReason(reason: string): void {
    let releasedAny = false;
    for (const [threadId, entry] of [...this.#heldThreads.entries()]) {
      if (!entry.reasons.delete(reason)) continue;
      if (entry.reasons.size === 0) {
        this.#heldThreads.delete(threadId);
        entry.gate.release();
        releasedAny = true;
      }
    }
    if (releasedAny) {
      this.#installFactoryExtension();
      this.harness.resume();
    }
  }

  // ── AgentsHost ────────────────────────────────────────────────────────────────────────────────────────────────

  registerTool(tool: AgentTool): void {
    if (this.#tools.has(tool.name)) throw new Error(`The tool ${tool.name} is registered twice.`);
    this.#tools.set(tool.name, tool);
    this.#registrations.set(
      tool.name,
      defineTool({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters as { type: "object" },
        // A Factory write that a crash cut off is never run again on recovery: the agent reads the state and retries.
        replay: "unsafe",
        execute: async (args: unknown, api, context) => {
          const result = await tool.execute(args, { threadId: String(api.conversationId), signal: context.abortSignal });
          return { output: [{ type: "text", text: result.text }], isError: result.isError };
        },
      }) as unknown as ToolRegistration,
    );
    // The same name replaces the installed extension in one step; new calls use the new tools and hold hooks.
    this.#installFactoryExtension();
  }

  /** The tool names a thread of `role` gets. */
  toolsFor(role: string): string[] {
    return [...this.#tools.values()].filter((tool) => tool.roles.includes(role)).map((tool) => tool.name);
  }

  // ── ThreadsHost ───────────────────────────────────────────────────────────────────────────────────────────────

  async create(spec: ThreadSpec): Promise<string> {
    if (spec.creationKey !== undefined) {
      const inflight = this.#creating.get(spec.creationKey);
      if (inflight !== undefined) return inflight;
      const promise = this.#createWithKey(spec, spec.creationKey).finally(() => this.#creating.delete(spec.creationKey!));
      this.#creating.set(spec.creationKey, promise);
      return promise;
    }
    return this.#createConversation(spec);
  }

  async #createWithKey(spec: ThreadSpec, creationKey: string): Promise<string> {
    const existing = await this.harness.snapshot(CreationIndexDoc, this.#context);
    const found = existing?.byKey[creationKey];
    if (found !== undefined) return found;
    return this.#createConversation(spec, creationKey);
  }

  async #createConversation(spec: ThreadSpec, creationKey?: string): Promise<string> {
    const factoryTools = this.toolsFor(spec.role).map((name) => this.#registrations.get(name)!);
    const allCoding = this.codingTools ? ((CodingTools as Extension).tools ?? []) : [];
    const coding = codingToolsForMode(allCoding, spec.permissionMode);
    const thinkingLevel = toThinkingLevel(spec.reasoningLevel);
    const conversation = await this.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: spec.model.providerId, modelId: spec.model.model },
          ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
          instructions: `${spec.title}\n\n${spec.instructions}`,
          cwd: spec.cwd,
          tools: [...coding, ...factoryTools],
        },
        ...(creationKey === undefined && spec.permissionMode === undefined
          ? {}
          : {
              init: async (tx, conversationId) => {
                if (creationKey !== undefined) {
                  const index = await tx.doc(CreationIndexDoc);
                  index.byKey[creationKey] = String(conversationId);
                }
                if (spec.permissionMode !== undefined) {
                  const cfg = await tx.doc(ThreadConfigDoc, conversationId);
                  cfg.permissionMode = spec.permissionMode;
                }
              },
            }),
      },
      this.#context,
    );
    return String(conversation.id);
  }

  onThreadIdle(listener: (threadId: string) => void | Promise<void>): () => void {
    this.#idleListeners.add(listener);
    return () => this.#idleListeners.delete(listener);
  }

  async send(threadId: string, text: string, options: { requestId?: string; mode?: "queue" | "steer" } = {}): Promise<void> {
    const conversation = await this.#conversation(threadId);
    // Atomically settle already-admitted replays first, then refuse never-admitted messages to a retired thread.
    let admittedNow = false;
    await this.harness.commit(async (tx) => {
      if (options.requestId !== undefined) {
        const existing = await tx.submissionByRequest(conversation.id, options.requestId);
        if (existing !== undefined) return;
      }
      const retired = await tx.doc(RetiredDoc, conversation.id);
      if (retired.retired) throw new RetiredThreadError(threadId);
      await conversation.admit(tx, {
        type: "input",
        content: text,
        whenBusy: options.mode === "steer" ? "steer" : "followUp",
        ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
      });
      admittedNow = true;
    }, this.#context);
    if (admittedNow && !this.#heldThreads.has(threadId)) this.harness.resume();
  }

  async status(threadId: string): Promise<ThreadStatus | null> {
    const id = toConversationId(threadId);
    if (id === null || (await this.harness.conversation(id, this.#context)) === undefined) return null;
    const live = await this.harness.snapshot(LiveDoc, id, this.#context);
    const inbox = await this.harness.snapshot(InboxDoc, id, this.#context);
    return {
      threadId,
      state: live?.run === undefined ? "idle" : "active",
      queued: inbox?.items.length ?? 0,
      activeTools: (live?.tools ?? []).filter((slot) => slot.status !== "done").map((slot) => slot.name),
      lastFailure: live?.runFailure?.reason ?? null,
    };
  }

  async config(threadId: string): Promise<ThreadConfig | null> {
    const id = toConversationId(threadId);
    if (id === null || (await this.harness.conversation(id, this.#context)) === undefined) return null;
    const agent = await this.harness.snapshot(AgentDoc, id, this.#context);
    const cfg = await this.harness.snapshot(ThreadConfigDoc, id, this.#context);
    return {
      providerId: agent?.model?.provider ?? null,
      model: agent?.model?.modelId ?? null,
      reasoningLevel: agent?.thinkingLevel ?? null,
      permissionMode: cfg?.permissionMode ?? null,
    };
  }

  async usage(threadId: string): Promise<ThreadUsage | null> {
    const id = toConversationId(threadId);
    if (id === null) return null;
    const usage = await this.harness.snapshot(UsageDoc, id, this.#context);
    return toThreadUsage(usage);
  }

  async readThreadTranscript(threadId: string, options: ReadThreadTranscriptOptions = {}): Promise<ThreadTranscript | null> {
    const id = toConversationId(threadId);
    if (id === null) return null;
    return readDurableThreadTranscript(
      this.harness,
      this.#context,
      threadId,
      id,
      async (cid) => (await this.harness.snapshot(ThreadConfigDoc, cid, this.#context))?.permissionMode ?? null,
      options,
    );
  }

  async subscribeThread(
    threadId: string,
    onUpdate: (update: ThreadTranscriptUpdate) => void,
    options: ReadThreadTranscriptOptions = {},
  ): Promise<ThreadSubscriptionHandle | null> {
    const id = toConversationId(threadId);
    if (id === null) return null;
    return subscribeDurableThread(
      this.harness,
      this.#context,
      threadId,
      id,
      async (cid) => (await this.harness.snapshot(ThreadConfigDoc, cid, this.#context))?.permissionMode ?? null,
      onUpdate,
      options,
      () => this.#closed,
      (unsub) => this.#threadSubscriptions.add(unsub),
      (unsub) => this.#threadSubscriptions.delete(unsub),
    );
  }

  async stop(threadId: string): Promise<void> {
    const conversation = await this.#conversation(threadId);
    await conversation.abort(this.#context);
  }

  async stopIfIdle(threadId: string): Promise<StopIfIdleResult> {
    const id = toConversationId(threadId);
    if (id === null) return "gone";
    return this.harness.commit<StopIfIdleResult>(async (tx) => {
      const conversation = await tx.conversation(id);
      if (conversation === undefined) return "gone";
      const live = await tx.doc(LiveDoc, id);
      if (live.run !== undefined) return "active";
      const inbox = await tx.doc(InboxDoc, id);
      if (inbox.items.some((item) => item.mode !== "write")) return "active";
      const retired = await tx.doc(RetiredDoc, id);
      retired.retired = true;
      return "stopped";
    }, this.#context);
  }

  async waitForThreadIdle(threadId: string): Promise<void> {
    const id = toConversationId(threadId);
    if (id === null) return;
    const conversation = await this.harness.conversation(id, this.#context);
    if (conversation === undefined) return;
    await conversation.waitForIdle(this.#context);
  }

  async waitForIdle(): Promise<void> {
    for (;;) {
      if (this.#heldThreads.size === 0) {
        await this.harness.waitForIdle(this.#context);
      } else {
        // When some conversations are held, wait for all non-held conversations to become idle without blocking on held ones.
        for (;;) {
          const inspection = await this.harness.inspect(this.#context);
          const activeUnheld = new Set<ConversationId>();
          for (const task of inspection.tasks) {
            if (!this.#heldThreads.has(String(task.record.conversationId))) {
              activeUnheld.add(task.record.conversationId);
            }
          }
          if (activeUnheld.size === 0) break;
          for (const conversationId of activeUnheld) {
            const conv = await this.harness.conversation(conversationId, this.#context);
            if (conv !== undefined) await conv.waitForIdle(this.#context);
          }
        }
      }
      if (this.#pendingIdle.size === 0) return;
      await Promise.allSettled([...this.#pendingIdle]);
    }
  }

  // ── ProvidersHost ─────────────────────────────────────────────────────────────────────────────────────────────

  async list(): Promise<ProviderModels[]> {
    return this.models.getProviders().map((provider) => ({
      providerId: provider.id,
      models: this.models.getModels(provider.id).map((model) => ({ id: model.id, name: model.name })),
    }));
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const unsubscribe of [...this.#threadSubscriptions]) unsubscribe();
    this.#threadSubscriptions.clear();
    for (const entry of this.#heldThreads.values()) entry.gate.release();
    this.#heldThreads.clear();
    await this.harness.close(this.#context);
  }

  async #conversation(threadId: string) {
    const id = toConversationId(threadId);
    const conversation = id === null ? undefined : await this.harness.conversation(id, this.#context);
    if (conversation === undefined) throw new Error(`There is no thread ${threadId}.`);
    return conversation;
  }
}
