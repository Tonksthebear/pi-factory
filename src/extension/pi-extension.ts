// The Pi coding agent extension: generates `pi.registerTool(...)` tools and `/factory` slash commands from the single
// operations registry, enforces in-harness `tool_call` sandboxing, delivers live watch notices via `pi.sendMessage(...)`,
// persists lightweight UI state via `pi.appendEntry(...)`, and provides interactive pi-tui views.
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parsePipeline } from "../engine/pipeline.js";
import { FactoryError } from "../errors.js";
import type { FactoryEvent } from "../host/types.js";
import {
  commands,
  parametersOf,
  parseOperationInput,
  runCommandLine,
  seenBy,
  splitWords,
  toolName,
  type AnyOperation,
  type Role,
  type Services,
} from "../operations/registry.js";
import { registerToolCallSandbox, type SandboxOptions, type SessionRole } from "./sandbox.js";
import {
  clearFactoryStatus,
  openCardAnswerModal,
  openSwapThreadPicker,
  openTaskBoardOverlay,
  updateFactoryStatus,
  type FactoryDataSource,
} from "./tui.js";
import { readActiveBranchEntries, WatchDeliveryController, type WatchDeliveryOptions } from "./watch.js";

export { registerDaemonFactoryExtension } from "./daemon-transport.js";

export type PiExtensionApi = Pick<ExtensionAPI, "registerTool" | "registerCommand"> &
  Partial<Pick<ExtensionAPI, "on" | "sendMessage" | "appendEntry">>;

export interface FactoryExtensionOptions {
  /** Tool visibility role ("any", "worker", or "reviewer"). Defaults to the sandbox role or "any". */
  role?: Role;
  /** In-harness `tool_call` sandbox policy/options. */
  sandbox?: SandboxOptions;
  /** Watch notice delivery options (`pi.sendMessage` / `pi.appendEntry`). */
  watch?: WatchDeliveryOptions;
  /** Maximum recent events retained in memory for the task board detail pane (default 50). */
  maxRecentEvents?: number;
  /** Base delay in ms before an idle session retries connecting to an externally started daemon (default 500). */
  reconnectDelayMs?: number;
}

export interface FactoryExtensionHandle {
  /** Watch delivery and UI state controller. */
  watch: WatchDeliveryController;
  /** Refresh the persistent status footer and open-card notices. */
  refresh(ctx?: Pick<ExtensionContext, "ui">): Promise<void>;
  /** Dispose event subscriptions, reconnect timers, and daemon connection. */
  disconnect(): void;
}

export interface ExtensionTransport {
  callOperation(op: AnyOperation, input: unknown): Promise<string>;
  runCommand(args: string): Promise<{ ok: boolean; text: string }>;
  dataSource: FactoryDataSource;
  /** Optional lifecycle hook invoked on `session_start` to connect event streams and verify vouched identity. */
  onSessionStart?(ctx: Pick<ExtensionContext, "ui">): Promise<void>;
  /** Optional readiness predicate: when false, background `session_start` skips `refresh()` to avoid spawning a stopped daemon. */
  isConnected?(): boolean;
}

interface InteractiveCommandSpec {
  name: string;
  usage: string;
  summary: string;
}

const INTERACTIVE_COMMANDS: readonly InteractiveCommandSpec[] = [
  {
    name: "board",
    usage: "/factory board",
    summary: "Open the interactive Factory task board overlay (filter, inspect details, cards, events).",
  },
  {
    name: "answer",
    usage: "/factory answer [card-id]",
    summary: "Select and answer an open decision card.",
  },
  {
    name: "swap",
    usage: "/factory swap [task-key]",
    summary: "Pick an active task and replacement model for swap-thread.",
  },
];

const INTERACTIVE_HELP_BLOCK = [
  "",
  "Interactive TUI views:",
  ...INTERACTIVE_COMMANDS.map((cmd) => `${cmd.usage}\n    ${cmd.summary}`),
].join("\n");

export function toToolRole(role: Role | SessionRole | undefined): Role {
  if (role === "worker" || role === "reviewer") return role;
  return "any";
}

export function toSessionRole(role: Role | SessionRole | undefined): SessionRole {
  if (role === "worker" || role === "reviewer" || role === "delegate" || role === "human") return role;
  return "human";
}

export function findOp(operations: readonly AnyOperation[], name: string): AnyOperation {
  const op = operations.find((candidate) => candidate.name === name);
  if (op === undefined) throw new Error(`Operation "${name}" is not registered.`);
  return op;
}

export function registerWithTransport(
  pi: PiExtensionApi,
  operations: readonly AnyOperation[],
  transport: ExtensionTransport,
  options: FactoryExtensionOptions = {},
  onDispose?: () => void,
): FactoryExtensionHandle {
  const watch = new WatchDeliveryController(pi, options.watch);
  const unsubscribers: (() => void)[] = [];
  let activeUi: Pick<ExtensionContext, "ui">["ui"] | null = null;
  let disposed = false;
  let refreshSeq = 0;

  const initialSandboxRole =
    typeof options.sandbox?.policy === "object" ? options.sandbox.policy.role : undefined;
  const toolRole = toToolRole(options.role ?? initialSandboxRole);

  // 1. Register every operation on the tool surface visible to `toolRole`.
  for (const op of operations) {
    if (op.surfaces.tool !== true || !seenBy(op, toolRole)) continue;
    pi.registerTool({
      name: toolName(op),
      label: op.summary,
      description: op.description,
      parameters: parametersOf(op) as never,
      async execute(_toolCallId, params) {
        try {
          return { content: [{ type: "text", text: await transport.callOperation(op, params ?? {}) }], details: undefined };
        } catch (error) {
          // pi-coding-agent reports a tool's throw to the model as an error result.
          if (error instanceof FactoryError) throw new Error(error.message);
          throw error;
        }
      },
    });
  }

  // Helper to refresh status footer and announce newly opened cards, discarding stale or post-disposal results.
  const refresh = async (ctx?: Pick<ExtensionContext, "ui">): Promise<void> => {
    if (disposed) return;
    const seq = ++refreshSeq;
    const targetUi = ctx?.ui ?? activeUi;
    try {
      const [tasks, openCards] = await Promise.all([
        transport.dataSource.listTasks(),
        transport.dataSource.listCards({ status: "open" }),
      ]);
      if (disposed || seq !== refreshSeq) return;
      watch.syncOpenCards(openCards);
      const currentUi = ctx?.ui ?? activeUi;
      if (targetUi && targetUi === currentUi && typeof targetUi.setStatus === "function") {
        updateFactoryStatus(targetUi, tasks, openCards);
      }
    } catch {
      // Do not interrupt the user session if the daemon is temporarily unreachable during a background refresh.
    }
  };

  // 2. Register `/factory` command from the same operations registry plus interactive TUI views.
  const commandNames = operations.filter((op) => op.surfaces.command === true).map((op) => op.name);
  const interactiveNames = INTERACTIVE_COMMANDS.map((cmd) => cmd.name);

  pi.registerCommand("factory", {
    description: "Factory tasks, gates, cards and interactive board: /factory help",
    getArgumentCompletions: (prefix) =>
      [...commandNames, ...interactiveNames, "help"]
        .filter((name) => name.startsWith(prefix.trim()))
        .map((name) => ({ value: name, label: name })),
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      if (disposed) return;
      activeUi = ctx.ui;
      const [subcommand, firstArg] = splitWords(args);

      if (subcommand === "board" || subcommand === "ui" || subcommand === "dashboard") {
        const action = await openTaskBoardOverlay(ctx, transport.dataSource, {
          initialState: watch.uiState,
          onStateChange: (patch) => {
            if (!disposed) watch.persistUiState(patch);
          },
        });
        if (disposed) return;
        if (action.action === "answer-card") {
          await openCardAnswerModal(ctx, transport.dataSource, action.taskKey ? { taskKey: action.taskKey } : {});
        } else if (action.action === "swap-thread") {
          await openSwapThreadPicker(ctx, transport.dataSource, action.taskKey ? { taskKey: action.taskKey } : {});
        }
        await refresh(ctx);
        return;
      }

      if (subcommand === "answer") {
        await openCardAnswerModal(ctx, transport.dataSource, firstArg ? { cardId: firstArg } : {});
        await refresh(ctx);
        return;
      }

      if (subcommand === "swap") {
        await openSwapThreadPicker(ctx, transport.dataSource, firstArg ? { taskKey: firstArg } : {});
        await refresh(ctx);
        return;
      }

      const result = await transport.runCommand(args);
      if (disposed) return;
      const output = subcommand === undefined || subcommand === "help" ? `${result.text}${INTERACTIVE_HELP_BLOCK}` : result.text;
      ctx.ui.notify(output, result.ok ? "info" : "error");
      if (subcommand !== undefined && subcommand !== "help") {
        await refresh(ctx);
      }
    },
  });

  const disposeAll = () => {
    if (disposed) return;
    disposed = true;
    watch.dispose();
    refreshSeq += 1;
    activeUi = null;
    for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
    onDispose?.();
  };

  // 3. Wire `tool_call` sandboxing and session lifecycle hooks when the host provides `pi.on`.
  if (typeof pi.on === "function") {
    unsubscribers.push(registerToolCallSandbox({ on: pi.on.bind(pi) }, options.sandbox));

    unsubscribers.push(
      pi.on("session_start", async (_event, ctx) => {
        if (disposed) return;
        activeUi = ctx.ui;
        watch.restoreFromEntries(readActiveBranchEntries(ctx.sessionManager));
        if (transport.onSessionStart) {
          try {
            await transport.onSessionStart(ctx);
          } catch {
            // Startup connect is best-effort; retry timer or next command will connect.
          }
        }
        if (!transport.isConnected || transport.isConnected()) {
          await refresh(ctx);
        }
      }),
    );

    unsubscribers.push(
      pi.on("session_tree", async (_event, ctx) => {
        if (disposed) return;
        activeUi = ctx.ui;
        watch.restoreFromEntries(readActiveBranchEntries(ctx.sessionManager));
        if (!transport.isConnected || transport.isConnected()) {
          await refresh(ctx);
        }
      }),
    );

    unsubscribers.push(
      pi.on("session_shutdown", (_event, ctx) => {
        if (ctx?.ui && typeof ctx.ui.setStatus === "function") {
          clearFactoryStatus(ctx.ui);
        }
        disposeAll();
      }),
    );
  }

  return {
    watch,
    refresh,
    disconnect: disposeAll,
  };
}

export function registerFactoryExtension(
  pi: PiExtensionApi,
  operations: readonly AnyOperation[],
  services: Services,
  options: FactoryExtensionOptions = {},
): FactoryExtensionHandle {
  const all = commands(operations, services);
  const maxEvents = options.maxRecentEvents ?? 50;
  const eventLog: FactoryEvent[] = [];

  const callOperation = async (op: AnyOperation, input: unknown): Promise<string> => {
    const parsed = parseOperationInput(op, input);
    if (!parsed.ok) throw new Error(parsed.error);
    return op.format(await op.execute(parsed.data as never, null, services));
  };

  const dataSource: FactoryDataSource = {
    listTasks: async () => services.engine.tasks(),
    getTask: async (key) => services.engine.describe(key),
    listCards: async (filter) =>
      services.engine.cards({
        ...(filter?.taskKey === undefined ? {} : { taskKey: filter.taskKey }),
        ...(filter?.status === undefined ? {} : { status: filter.status }),
      }),
    listProviders: async () => services.host.providers.list(),
    recentEvents: (taskKey) => (taskKey === undefined ? [...eventLog] : eventLog.filter((ev) => ev.taskKey === taskKey)),
    decideCard: (input) => callOperation(findOp(operations, "decide"), input),
    swapThread: (input) => callOperation(findOp(operations, "swap-thread"), input),
  };

  const sandboxOptions: SandboxOptions = {
    ...options.sandbox,
    policy: () => {
      const base = typeof options.sandbox?.policy === "function" ? options.sandbox.policy() : (options.sandbox?.policy ?? {});
      return {
        resolveCardTaskKey: (cardId: string) => {
          try {
            return services.engine.cards().find((card) => card.id === cardId)?.task_key;
          } catch {
            return undefined;
          }
        },
        resolveTaskPipeline: (taskKey: string) => {
          try {
            const task = services.engine.tasks().find((item) => item.key === taskKey);
            return task ? parsePipeline(JSON.parse(task.pipeline_json)) : undefined;
          } catch {
            return undefined;
          }
        },
        resolveProtectedPathRules: (cwd: string) => {
          try {
            return services.engine.protectedPathRulesFor({ cwd });
          } catch {
            return [];
          }
        },
        ...base,
      };
    },
  };

  let unsubscribeEvents: (() => void) | null = null;
  const handle = registerWithTransport(
    pi,
    operations,
    {
      callOperation,
      runCommand: (args) => runCommandLine(all, args, null),
      dataSource,
    },
    { ...options, sandbox: sandboxOptions },
    () => {
      unsubscribeEvents?.();
      unsubscribeEvents = null;
    },
  );

  if (services.host?.events && typeof services.host.events.subscribe === "function") {
    unsubscribeEvents = services.host.events.subscribe((event) => {
      eventLog.push(event);
      if (eventLog.length > maxEvents) eventLog.splice(0, eventLog.length - maxEvents);
      handle.watch.deliverEvent(event);
      void handle.refresh();
    });
  }

  return handle;
}
