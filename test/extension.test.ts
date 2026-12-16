// Unit and integration tests for the Pi ExtensionAPI entry point, role-based tool parity,
// OS-enforced tool_call sandboxing, vouched restricted identity, live daemon event delivery,
// active-branch UI state restoration, and disposal race safety.
import { createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { connectExistingDaemon, DaemonClient, DaemonServer } from "../src/daemon/index";
import type { Engine } from "../src/engine/engine";
import { parsePipeline } from "../src/engine/pipeline";
import piFactoryExtension, {
  evaluateToolCall,
  evaluateToolCallAsync,
  FACTORY_STATUS_KEY,
  FACTORY_UI_STATE_ENTRY_TYPE,
  FACTORY_WATCH_MESSAGE_TYPE,
  normalizePiToolPath,
  registerDaemonFactoryExtension,
  registerFactoryExtension,
  registerToolCallSandbox,
  resolveSandboxPolicy,
  WatchDeliveryController,
} from "../src/extension/index";
import type { FactoryEvent, FactoryHost } from "../src/host/types";
import { OPERATIONS } from "../src/operations";
import { commands, registrationGaps } from "../src/operations/registry";
import type { CardRow } from "../src/store/store";
import { openHarness, tempRepo, WORKER } from "./helpers";

interface MockPi {
  tools: Map<string, { name: string; label: string; description: string; parameters: unknown; execute: (...args: any[]) => Promise<any> }>;
  commands: Map<string, { description?: string; getArgumentCompletions?: (prefix: string) => any; handler: (args: string, ctx: any) => Promise<void> }>;
  handlers: Map<string, ((event: any, ctx: any) => any)[]>;
  sentMessages: { message: any; options: any }[];
  appendedEntries: { customType: string; data: unknown }[];
  api: any;
}

function createMockPi(): MockPi {
  const tools = new Map<string, any>();
  const commandsMap = new Map<string, any>();
  const handlers = new Map<string, ((event: any, ctx: any) => any)[]>();
  const sentMessages: { message: any; options: any }[] = [];
  const appendedEntries: { customType: string; data: unknown }[] = [];

  const api = {
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, options: any) {
      commandsMap.set(name, options);
    },
    on(event: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event);
        if (!current) return;
        const idx = current.indexOf(handler);
        if (idx >= 0) current.splice(idx, 1);
      };
    },
    sendMessage(message: any, options?: any) {
      sentMessages.push({ message, options });
    },
    appendEntry(customType: string, data?: unknown) {
      appendedEntries.push({ customType, data });
    },
  };

  return { tools, commands: commandsMap, handlers, sentMessages, appendedEntries, api };
}

function sampleCard(overrides: Partial<CardRow> = {}): CardRow {
  return {
    id: "card-1",
    task_key: "PIF-3",
    kind: "ask",
    thread_id: "10",
    run_id: null,
    item_id: null,
    question: "Should we use SQLite WAL mode?",
    options_json: JSON.stringify([
      { id: "yes", label: "Enable WAL" },
      { id: "no", label: "Keep default" },
    ]),
    status: "open",
    answer: null,
    note: null,
    answered_by: null,
    holder_kind: "human",
    holder_thread_id: null,
    hand_up_reason: null,
    stop_card: 0,
    person_only: 0,
    escalation_json: "[]",
    created_at: 1_700_000_000_000,
    answered_at: null,
    ...overrides,
  };
}

async function waitForCondition(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const tempDirs: string[] = [];
const activeDaemons: DaemonServer[] = [];

afterEach(async () => {
  for (const daemon of activeDaemons.splice(0)) {
    await daemon.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  delete process.env.PI_FACTORY_DATA_DIR;
  delete process.env.PI_FACTORY_SOCKET;
  delete process.env.PI_FACTORY_ROLE;
  delete process.env.PI_FACTORY_TOKEN;
  delete process.env.PI_FACTORY_WATCH_TRIGGER_TURN;
});

describe("src/extension/index.ts Pi ExtensionAPI entry point and role parity", () => {
  it("registers the exact role-scoped tools for any, worker, and reviewer and matches /factory completions", () => {
    const allCommands = commands(OPERATIONS, { engine: {} as Engine, host: {} as FactoryHost });

    for (const [envRole, expectedRole] of [
      ["human", "any"],
      ["worker", "worker"],
      ["reviewer", "reviewer"],
    ] as const) {
      process.env.PI_FACTORY_ROLE = envRole;
      const mock = createMockPi();
      piFactoryExtension(mock.api);

      expect([...mock.commands.keys()]).toEqual(["factory"]);
      const factoryCmd = mock.commands.get("factory")!;
      const completionValues = (factoryCmd.getArgumentCompletions!("") as { value: string }[]).map((item) => item.value);
      const registryCommandCompletions = completionValues.filter((name) => !["dashboard", "board", "ui", "answer", "swap", "help"].includes(name));

      const gaps = registrationGaps(
        OPERATIONS,
        {
          tools: [...mock.tools.keys()],
          commands: registryCommandCompletions,
        },
        expectedRole,
      );
      expect(gaps).toEqual({
        tool: { missing: [], extra: [] },
        command: { missing: [], extra: [] },
      });

      if (expectedRole === "worker") {
        expect(mock.tools.has("factory_submit")).toBe(true);
        expect(mock.tools.has("factory_ask")).toBe(true);
        expect(mock.tools.has("factory_review")).toBe(false);
      } else if (expectedRole === "reviewer") {
        expect([...mock.tools.keys()].sort()).toEqual(["factory_get_task", "factory_review"]);
      } else {
        expect(mock.tools.has("factory_submit")).toBe(false);
        expect(mock.tools.has("factory_review")).toBe(false);
        expect(mock.tools.has("factory_create_task")).toBe(true);
      }

      // Hooks are wired for sandboxing and session lifecycle.
      expect(mock.handlers.get("tool_call")?.length).toBe(1);
      expect(mock.handlers.get("session_start")?.length).toBe(1);
      expect(mock.handlers.get("session_tree")?.length).toBe(1);
      expect(mock.handlers.get("session_shutdown")?.length).toBe(1);
    }
  });

  it("delivers live daemon events and updates footer while Pi is idle through the installed entry point", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pif-ext-live-"));
    tempDirs.push(dir);
    const harness = await openHarness({ dataDir: dir });
    const factory = harness.factory;
    const daemon = await DaemonServer.start({ dataDir: dir, factory, closeHostOnShutdown: true });
    activeDaemons.push(daemon);

    process.env.PI_FACTORY_DATA_DIR = dir;
    process.env.PI_FACTORY_SOCKET = daemon.socketPath;
    process.env.PI_FACTORY_WATCH_TRIGGER_TURN = "1";

    const mock = createMockPi();
    piFactoryExtension(mock.api);

    const statuses: [string, string | undefined][] = [];
    const sessionStart = mock.handlers.get("session_start")![0]!;
    await sessionStart(
      { type: "session_start" },
      {
        ui: { setStatus: (key: string, text: string | undefined) => statuses.push([key, text]) },
        sessionManager: { getBranch: () => [], getEntries: () => [] },
      },
    );

    expect(statuses.at(-1)).toEqual([FACTORY_STATUS_KEY, "Factory: idle"]);

    // Simulate another session emitting a live event on the daemon while Pi is idle.
    const liveEvent: FactoryEvent = {
      taskKey: "PIF-99",
      kind: "gate.failed",
      body: "Independent review requested changes",
      at: 1_700_000_001_000,
    };
    factory.host.events.emit(liveEvent);

    await waitForCondition(() => mock.sentMessages.length >= 1);
    expect(mock.sentMessages[0]).toEqual({
      message: {
        customType: FACTORY_WATCH_MESSAGE_TYPE,
        content: "[Factory PIF-99] Independent review requested changes (gate.failed)",
        display: true,
        details: { kind: "event", taskKey: "PIF-99", eventKind: "gate.failed", at: 1_700_000_001_000 },
      },
      options: { triggerTurn: true, deliverAs: "followUp" },
    });

    // Clean shutdown clears footer and disconnects daemon subscription.
    const sessionShutdown = mock.handlers.get("session_shutdown")![0]!;
    sessionShutdown({ type: "session_shutdown" }, { ui: { setStatus: (k: string, t: string | undefined) => statuses.push([k, t]) } });
    expect(statuses.at(-1)).toEqual([FACTORY_STATUS_KEY, undefined]);
  });

  it("refuses restricted worker/reviewer sessions without a vouched thread token instead of falling back to factoryd.token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pif-ext-unvouched-"));
    tempDirs.push(dir);
    const harness = await openHarness({ dataDir: dir });
    const daemon = await DaemonServer.start({ dataDir: dir, factory: harness.factory, closeHostOnShutdown: true });
    activeDaemons.push(daemon);

    process.env.PI_FACTORY_DATA_DIR = dir;
    process.env.PI_FACTORY_SOCKET = daemon.socketPath;
    process.env.PI_FACTORY_ROLE = "worker";
    delete process.env.PI_FACTORY_TOKEN;

    const mock = createMockPi();
    piFactoryExtension(mock.api);

    // 1. In-harness tool_call blocks unvouched worker Factory tool calls.
    const toolCall = mock.handlers.get("tool_call")![0]!;
    expect(await toolCall({ type: "tool_call", toolCallId: "1", toolName: "factory_list_tasks", input: {} }, { cwd: dir })).toMatchObject({
      block: true,
    });

    // 2. Even if invoked directly, the daemon client passes token: null and is rejected with Forbidden (never falls back to factoryd.token).
    const listTool = mock.tools.get("factory_list_tasks")!;
    await expect(listTool.execute("1", {})).rejects.toThrow(/Authentication required/);

    const sessionShutdown = mock.handlers.get("session_shutdown")![0]!;
    sessionShutdown({ type: "session_shutdown" }, { ui: {} });
  });

  it("rejects mismatched vouched identity (human token in restricted worker session) and clears identity on disconnect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pif-ext-mismatch-"));
    tempDirs.push(dir);
    const harness = await openHarness({ dataDir: dir });
    const daemon = await DaemonServer.start({ dataDir: dir, factory: harness.factory, closeHostOnShutdown: true });
    activeDaemons.push(daemon);

    const mock = createMockPi();
    const handle = registerDaemonFactoryExtension(
      mock.api,
      OPERATIONS,
      // Supply humanToken to a session configured as restricted worker -> mismatch must NOT vouch!
      { dataDir: dir, socketPath: daemon.socketPath, token: daemon.humanToken },
      { role: "worker", sandbox: { policy: { role: "worker", vouched: false } } },
    );

    const toolCall = mock.handlers.get("tool_call")![0]!;
    expect(await toolCall({ type: "tool_call", toolCallId: "1", toolName: "factory_list_tasks", input: {} }, { cwd: dir })).toMatchObject({
      block: true,
    });
    handle.disconnect();
  });

  it("delivers only bound-project events and cards (startup and live) to an authenticated delegate, and surfaces reauth after token rotation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pif-ext-delegate-"));
    tempDirs.push(dir);
    const harness = await openHarness({ dataDir: dir });
    const { factory } = harness;
    const defaultPipeline = { stages: [{ id: "build", label: "Build", role: { id: "worker", ...WORKER }, gate: [] }] };
    factory.engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "DM", pipeline: defaultPipeline });
    const otherRepo = tempRepo(join(harness.root, "other-root"));
    factory.engine.addProject({ id: "other", repoPath: otherRepo, keyPrefix: "OT", pipeline: defaultPipeline });

    factory.engine.store.setProjectDelegate("demo", "delegate-1");
    const delegateToken = factory.engine.issueToken("delegate-1", "delegate");
    const daemon1 = await DaemonServer.start({ dataDir: dir, factory, closeHostOnShutdown: true });

    // Create an open card on the UNRELATED project ("other") BEFORE delegate session_start.
    const otherTask = factory.engine.createTask(
      { projectId: "other", title: "Other project task", brief: "Unrelated project", proofs: ["ok"] },
      null,
    );
    await factory.engine.settled();
    const otherWorker = factory.engine.store.task(otherTask.key)!.worker_thread_id!;
    const otherCard = factory.engine.ask(
      { threadId: otherWorker, vouched: true },
      { question: "Unrelated question?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] },
    );

    process.env.PI_FACTORY_DATA_DIR = dir;
    process.env.PI_FACTORY_SOCKET = daemon1.socketPath;
    process.env.PI_FACTORY_ROLE = "delegate";
    process.env.PI_FACTORY_TOKEN = delegateToken;
    process.env.PI_FACTORY_WATCH_TRIGGER_TURN = "1";

    const mock = createMockPi();
    const handle = registerDaemonFactoryExtension(
      mock.api,
      OPERATIONS,
      { dataDir: dir, socketPath: daemon1.socketPath, token: delegateToken },
      { role: "any", sandbox: { policy: { role: "delegate" } }, watch: { triggerTurn: true }, reconnectDelayMs: 20 },
    );

    const statuses: [string, string | undefined][] = [];
    const warnings: [string, string][] = [];
    const sessionStart = mock.handlers.get("session_start")![0]!;
    await sessionStart(
      { type: "session_start" },
      {
        ui: {
          setStatus: (key: string, text: string | undefined) => statuses.push([key, text]),
          notify: (msg: string, level: string) => warnings.push([level, msg]),
        },
        sessionManager: { getBranch: () => [], getEntries: () => [] },
      },
    );

    // Startup refresh must NOT deliver the unrelated project's open card.
    expect(mock.sentMessages.some((m) => m.message.details?.cardId === otherCard.id)).toBe(false);

    // Create a task and open a real worker decision card on the BOUND project ("demo").
    const task = factory.engine.createTask(
      {
        projectId: "demo",
        title: "Delegate watch test",
        brief: "Open a card so the delegate receives it.",
        proofs: ["Card is delivered"],
      },
      null,
    );
    await factory.engine.settled();
    const workerThreadId = factory.engine.store.task(task.key)!.worker_thread_id!;
    const card = factory.engine.ask(
      { threadId: workerThreadId, vouched: true },
      {
        question: "Ship with strict mode?",
        options: [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
      },
    );

    await waitForCondition(() => mock.sentMessages.some((m) => m.message.details?.kind === "card" && m.message.details?.cardId === card.id), 3_000);
    expect(mock.sentMessages.some((m) => m.message.details?.kind === "event" && m.message.details?.taskKey === task.key)).toBe(true);
    expect(mock.sentMessages.some((m) => m.message.details?.cardId === otherCard.id)).toBe(false);
    expect(statuses.some(([, text]) => typeof text === "string" && text.includes("1 card waiting"))).toBe(true);

    // Change project bindings and watches WITHOUT reconnecting: remove "demo" binding, add watch on otherTask.
    factory.engine.store.setProjectDelegate("demo", "delegate-2");
    factory.engine.store.addWatch({
      id: "watch-ot-1",
      threadId: "delegate-1",
      projectId: "other",
      scopeKind: "task",
      scope: otherTask.key,
      role: "delegate",
    });

    // Live daemon card query AND /factory cards slash command immediately reflect updated permissions without reconnecting.
    const cardsTool = mock.tools.get("factory_cards")!;
    const liveCardsText = (await cardsTool.execute("c1", {})).content[0].text as string;
    expect(liveCardsText).toContain(otherCard.id);
    expect(liveCardsText).not.toContain(card.id);

    const cmdNotes: [string, string][] = [];
    const factoryCmd = mock.commands.get("factory")!;
    await factoryCmd.handler("cards", {
      ui: {
        notify: (text: string, level: string) => cmdNotes.push([level, text]),
        setStatus: () => {},
      },
    });
    expect(cmdNotes[0]![0]).toBe("info");
    expect(cmdNotes[0]![1]).toContain(otherCard.id);
    expect(cmdNotes[0]![1]).not.toContain(card.id);

    // Emit an event on the newly watched task -> live refresh delivers otherCard!
    factory.host.events.emit({ taskKey: otherTask.key, kind: "card.opened", body: "Watched task update", at: 1_700_000_002_000 });
    await waitForCondition(() => mock.sentMessages.some((m) => m.message.details?.kind === "card" && m.message.details?.cardId === otherCard.id), 3_000);

    // Simulate daemon restart with rotated delegate credentials (old token is revoked, new token issued).
    await daemon1.close();
    const harness2 = await openHarness({ dataDir: dir });
    harness2.factory.engine.revokeToken("delegate-1");
    harness2.factory.engine.issueToken("delegate-1", "delegate");
    const daemon2 = await DaemonServer.start({ dataDir: dir, socketPath: daemon1.socketPath, factory: harness2.factory, closeHostOnShutdown: true });
    activeDaemons.push(daemon2);

    // Idle reconnect must NOT adopt the rejected socket or fall back to factoryd.token, and must surface reauth warning.
    await waitForCondition(() => warnings.some(([level, msg]) => level === "warning" && msg.includes("PI_FACTORY_TOKEN")), 3_000);

    handle.disconnect();
  });

  it("rejects mismatched role tokens in delegate sessions before adopting or enabling tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pif-ext-del-role-"));
    tempDirs.push(dir);
    const harness = await openHarness({ dataDir: dir });
    const workerToken = harness.factory.engine.issueToken("worker-9", "worker");
    const daemon = await DaemonServer.start({ dataDir: dir, factory: harness.factory, closeHostOnShutdown: true });
    activeDaemons.push(daemon);

    const mock = createMockPi();
    const handle = registerDaemonFactoryExtension(
      mock.api,
      OPERATIONS,
      { dataDir: dir, socketPath: daemon.socketPath, token: workerToken },
      { role: "any", sandbox: { policy: { role: "delegate", vouched: false } } },
    );

    const toolCall = mock.handlers.get("tool_call")![0]!;
    expect(await toolCall({ type: "tool_call", toolCallId: "1", toolName: "factory_list_tasks", input: {} }, { cwd: dir })).toMatchObject({
      block: true,
    });
    const listTool = mock.tools.get("factory_list_tasks")!;
    await expect(listTool.execute("1", {})).rejects.toThrow(/vouched "delegate" thread credential/);
    handle.disconnect();
  });

  it("keeps automatic worker card notices and footer scoped while allowing sandbox ownership lookup on unrelated cards", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pif-ext-worker-card-"));
    tempDirs.push(dir);
    const harness = await openHarness({ dataDir: dir });
    const { factory } = harness;
    const defaultPipeline = { stages: [{ id: "build", label: "Build", role: { id: "worker", ...WORKER }, gate: [] }] };
    factory.engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "DM", pipeline: defaultPipeline });
    const daemon = await DaemonServer.start({ dataDir: dir, factory, closeHostOnShutdown: true });
    activeDaemons.push(daemon);

    const task1 = factory.engine.createTask({ projectId: "demo", title: "Worker own task", brief: "Own", proofs: ["ok"] }, null);
    const task2 = factory.engine.createTask({ projectId: "demo", title: "Unrelated task", brief: "Other", proofs: ["ok"] }, null);
    await factory.engine.settled();

    const worker1 = factory.engine.store.task(task1.key)!.worker_thread_id!;
    const worker2 = factory.engine.store.task(task2.key)!.worker_thread_id!;
    const ownCard = factory.engine.ask(
      { threadId: worker1, vouched: true },
      { question: "Own card?", options: [{ id: "y", label: "Yes" }, { id: "n", label: "No" }] },
    );
    const otherCard = factory.engine.ask(
      { threadId: worker2, vouched: true },
      { question: "Other card?", options: [{ id: "y", label: "Yes" }, { id: "n", label: "No" }] },
    );

    const worker1Token = factory.engine.tokenForThread(worker1)!;
    const mock = createMockPi();
    const handle = registerDaemonFactoryExtension(
      mock.api,
      OPERATIONS,
      { dataDir: dir, socketPath: daemon.socketPath, token: worker1Token },
      { role: "worker", sandbox: { policy: { role: "worker", vouched: false } } },
    );

    // 1. On session_start / refresh, automatic notices and footer stay scoped to worker1's own task (never otherCard).
    const statuses: [string, string | undefined][] = [];
    const sessionStart = mock.handlers.get("session_start")![0]!;
    await sessionStart(
      { type: "session_start" },
      {
        ui: { setStatus: (k: string, t: string | undefined) => statuses.push([k, t]), notify: () => {} },
        sessionManager: { getBranch: () => [], getEntries: () => [] },
      },
    );
    expect(mock.sentMessages.some((m) => m.message.details?.cardId === ownCard.id)).toBe(true);
    expect(mock.sentMessages.some((m) => m.message.details?.cardId === otherCard.id)).toBe(false);
    expect(statuses.at(-1)?.[1]).toContain("1 card waiting");

    // 2. In the same worker session, tool_call ownership lookup still resolves both cards via card_owner:
    // blocks ownCard, allows otherCard.
    const toolCall = mock.handlers.get("tool_call")![0]!;
    expect(await toolCall({ type: "tool_call", toolCallId: "1", toolName: "factory_decide", input: { card: ownCard.id, option: "y" } }, { cwd: dir })).toMatchObject({
      block: true,
    });
    expect(await toolCall({ type: "tool_call", toolCallId: "2", toolName: "factory_decide", input: { card: otherCard.id, option: "y" } }, { cwd: dir })).toBeUndefined();

    handle.disconnect();
  });

  it("buffers pre-adoption push events, delivers only the winning candidate's events after adoption, and closes losing sockets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pif-ext-compete-"));
    tempDirs.push(dir);
    const socketPath = join(dir, "compete.sock");

    let openSockets = 0;
    let totalClosed = 0;
    let connSeq = 0;
    const pendingSubReplies: (() => void)[] = [];
    const server = createServer((socket) => {
      const connId = ++connSeq;
      openSockets += 1;
      socket.setEncoding("utf8");
      socket.on("close", () => {
        openSockets -= 1;
        totalClosed += 1;
      });
      let buf = "";
      socket.on("data", (chunk: string) => {
        buf += chunk;
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line) as { id: string; method: string };
          if (req.method === "ping") {
            socket.write(`${JSON.stringify({ id: req.id, ok: true, result: { pong: true, pid: process.pid } })}\n`);
          } else if (req.method === "whoami") {
            socket.write(
              `${JSON.stringify({ id: req.id, ok: true, result: { kind: "human", role: "human", ownTaskKeys: [], ownProjectIds: [] } })}\n`,
            );
          } else if (req.method === "subscribe_events") {
            // Emit a unique push event BEFORE replying to subscribe_events (while handshake is still in flight).
            socket.write(
              `${JSON.stringify({
                type: "event",
                event: { taskKey: `PIF-PRE-${connId}`, kind: "gate.failed", body: `pre-adoption-${connId}`, at: connId },
              })}\n`,
            );
            pendingSubReplies.push(() => {
              if (!socket.destroyed) {
                socket.write(`${JSON.stringify({ id: req.id, ok: true, result: { subscribed: true, recent: [] } })}\n`);
              }
            });
          } else if (req.method === "op") {
            socket.write(`${JSON.stringify({ id: req.id, ok: true, result: [], text: "No tasks." })}\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const mock = createMockPi();
    const handle = registerDaemonFactoryExtension(mock.api, OPERATIONS, {
      dataDir: dir,
      socketPath,
      token: "human-test-token",
    });

    const sessionStart = mock.handlers.get("session_start")![0]!;
    const listTool = mock.tools.get("factory_list_tasks")!;

    // Start candidate 1 (idle probe) and wait until it reaches subscribe_events and buffers PIF-PRE-1.
    const idlePromise = sessionStart(
      { type: "session_start" },
      {
        ui: { setStatus: () => {}, notify: () => {} },
        sessionManager: { getBranch: () => [], getEntries: () => [] },
      },
    );
    await waitForCondition(() => pendingSubReplies.length === 1, 1_000);

    // Now start candidate 2 (explicit tool call) concurrently and wait until it also reaches subscribe_events and buffers PIF-PRE-2.
    const explicitPromise = listTool.execute("t1", {});
    await waitForCondition(() => pendingSubReplies.length === 2, 1_000);
    await new Promise((resolve) => setImmediate(resolve));

    // Before either candidate completes adoption, NO pre-adoption event may be delivered.
    expect(mock.sentMessages).toHaveLength(0);

    // Deterministically let candidate 2 win adoption first, then release losing candidate 1.
    const [releaseCandidate1, releaseCandidate2] = pendingSubReplies.splice(0);
    releaseCandidate2!();
    await waitForCondition(() => mock.sentMessages.length === 1, 1_000);
    releaseCandidate1!();
    await Promise.all([idlePromise, explicitPromise]);

    // ONLY winning candidate 2's buffered event (PIF-PRE-2) was flushed; losing candidate 1's (PIF-PRE-1) was discarded.
    expect(mock.sentMessages).toHaveLength(1);
    expect(mock.sentMessages[0]!.message.details.taskKey).toBe("PIF-PRE-2");

    // Losing socket was closed; at most 1 adopted socket remains open.
    await waitForCondition(() => openSockets === 1, 1_000);
    expect(openSockets).toBe(1);

    // Disposal closes the winning connection cleanly -> 0 sockets remain.
    handle.disconnect();
    await waitForCondition(() => openSockets === 0, 1_000);
    expect(totalClosed).toBeGreaterThanOrEqual(1);
    await expect(listTool.execute("t2", {})).rejects.toThrow(/disposed/i);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("reconnects an idle session after external daemon restart without resurrecting an intentionally stopped daemon", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pif-ext-reconnect-"));
    tempDirs.push(dir);
    const harness1 = await openHarness({ dataDir: dir });
    const daemon1 = await DaemonServer.start({ dataDir: dir, factory: harness1.factory, closeHostOnShutdown: true });

    let spawnAttempts = 0;
    const mock = createMockPi();
    const handle = registerDaemonFactoryExtension(
      mock.api,
      OPERATIONS,
      {
        dataDir: dir,
        socketPath: daemon1.socketPath,
        startDaemon: async () => {
          spawnAttempts += 1;
        },
      },
      { reconnectDelayMs: 20 },
    );

    const sessionStart = mock.handlers.get("session_start")![0]!;
    await sessionStart(
      { type: "session_start" },
      {
        ui: { setStatus: () => {}, notify: () => {} },
        sessionManager: { getBranch: () => [], getEntries: () => [] },
      },
    );

    // Intentionally stop daemon 1 while Pi stays idle -> must NOT resurrect/spawn a new daemon!
    await daemon1.close();
    expect(await connectExistingDaemon({ dataDir: dir, socketPath: daemon1.socketPath })).toBeNull();
    expect(spawnAttempts).toBe(0);

    // Externally start daemon 2 on the same socket -> idle session reconnects automatically and receives live events.
    const harness2 = await openHarness({ dataDir: dir });
    const daemon2 = await DaemonServer.start({ dataDir: dir, factory: harness2.factory, closeHostOnShutdown: true });
    activeDaemons.push(daemon2);

    await waitForCondition(() => {
      harness2.factory.host.events.emit({
        taskKey: "PIF-RECON",
        kind: "gate.passed",
        body: "Recovered after daemon restart",
        at: 1_700_000_005_000,
      });
      return mock.sentMessages.some((m) => m.message.details?.taskKey === "PIF-RECON");
    }, 3_000);

    expect(spawnAttempts).toBe(0);
    expect(mock.sentMessages.some((m) => m.message.content.includes("Recovered after daemon restart"))).toBe(true);
    handle.disconnect();
  });

  it("schedules retry after a failed startup connection and delivers events once the daemon first becomes available", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pif-ext-startup-retry-"));
    tempDirs.push(dir);
    const socketPath = join(dir, "factoryd.sock");

    const mock = createMockPi();
    const handle = registerDaemonFactoryExtension(
      mock.api,
      OPERATIONS,
      { dataDir: dir, socketPath },
      { reconnectDelayMs: 20 },
    );

    // Fire session_start BEFORE any daemon is listening.
    const sessionStart = mock.handlers.get("session_start")![0]!;
    await sessionStart(
      { type: "session_start" },
      {
        ui: { setStatus: () => {}, notify: () => {} },
        sessionManager: { getBranch: () => [], getEntries: () => [] },
      },
    );

    // Now start the daemon externally while Pi remains idle.
    const harness = await openHarness({ dataDir: dir });
    const daemon = await DaemonServer.start({ dataDir: dir, socketPath, factory: harness.factory, closeHostOnShutdown: true });
    activeDaemons.push(daemon);

    await waitForCondition(() => {
      harness.factory.host.events.emit({
        taskKey: "PIF-LATE",
        kind: "gate.passed",
        body: "Connected after delayed startup",
        at: 1_700_000_006_000,
      });
      return mock.sentMessages.some((m) => m.message.details?.taskKey === "PIF-LATE");
    }, 3_000);

    expect(mock.sentMessages.some((m) => m.message.content.includes("Connected after delayed startup"))).toBe(true);
    handle.disconnect();
  });

  it("bounds startup whoami/subscribe against an older daemon without hanging, closes failed probe sockets, and notifies how to recover", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pif-ext-legacy-"));
    tempDirs.push(dir);
    const socketPath = join(dir, "legacy.sock");

    // Legacy server replies to ping, but never responds to whoami or subscribe_events.
    const legacyServer = createServer((socket) => {
      socket.setEncoding("utf8");
      let buf = "";
      socket.on("data", (chunk: string) => {
        buf += chunk;
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line) as { id: string; method: string };
          if (req.method === "ping") {
            socket.write(`${JSON.stringify({ id: req.id, ok: true, result: { pong: true, pid: process.pid } })}\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve) => legacyServer.listen(socketPath, resolve));

    const mock = createMockPi();
    const handle = registerDaemonFactoryExtension(
      mock.api,
      OPERATIONS,
      {
        dataDir: dir,
        socketPath,
        handshakeTimeoutMs: 60,
      },
      { reconnectDelayMs: 20 },
    );

    const warnings: [string, string][] = [];
    const sessionStart = mock.handlers.get("session_start")![0]!;
    await sessionStart(
      { type: "session_start" },
      {
        ui: {
          setStatus: () => {},
          notify: (msg: string, level: string) => warnings.push([level, msg]),
        },
        sessionManager: { getBranch: () => [], getEntries: () => [] },
      },
    );

    expect(warnings.some(([level, msg]) => level === "warning" && msg.includes("pi-factory stop"))).toBe(true);
    await new Promise<void>((resolve) => legacyServer.close(() => resolve()));

    // Replacing the legacy daemon with a compatible DaemonServer externally allows the idle session to recover.
    const harness = await openHarness({ dataDir: dir });
    const compatibleDaemon = await DaemonServer.start({ dataDir: dir, socketPath, factory: harness.factory, closeHostOnShutdown: true });
    activeDaemons.push(compatibleDaemon);

    await waitForCondition(() => {
      harness.factory.host.events.emit({
        taskKey: "PIF-UPGRADED",
        kind: "gate.passed",
        body: "Recovered after upgrading legacy daemon",
        at: 1_700_000_009_000,
      });
      return mock.sentMessages.some((m) => m.message.details?.taskKey === "PIF-UPGRADED");
    }, 3_000);

    handle.disconnect();

    // Also verify connectExistingDaemon closes the socket when ping times out on a hanging server.
    const hangSocket = join(dir, "hang.sock");
    let serverSocketClosed = false;
    const hangServer = createServer((socket) => {
      socket.resume();
      socket.on("close", () => {
        serverSocketClosed = true;
      });
    });
    await new Promise<void>((resolve) => hangServer.listen(hangSocket, resolve));
    const probed = await connectExistingDaemon({ dataDir: dir, socketPath: hangSocket, handshakeTimeoutMs: 40 });
    expect(probed).toBeNull();
    await waitForCondition(() => serverSocketClosed, 1_000);
    await new Promise<void>((resolve) => hangServer.close(() => resolve()));
  });

  it("scopes daemon event subscriptions to owned tasks and stops delivery immediately when a thread token is revoked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pif-ext-scope-"));
    tempDirs.push(dir);
    const harness = await openHarness({ dataDir: dir });
    const daemon = await DaemonServer.start({ dataDir: dir, factory: harness.factory, closeHostOnShutdown: true });
    activeDaemons.push(daemon);

    const threadToken = harness.factory.engine.issueToken("77", "worker");
    const client = await DaemonClient.connect({ socketPath: daemon.socketPath, token: threadToken });
    const received: FactoryEvent[] = [];
    const sub = await client.subscribeEvents((ev) => received.push(ev));

    // Thread 77 holds no tasks -> unrelated task event is NOT delivered.
    harness.factory.host.events.emit({ taskKey: "PIF-OTHER", kind: "gate.failed", body: "secret", at: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toEqual([]);

    // Revoke token -> future events are dropped and subscriber removed.
    harness.factory.engine.revokeToken("77");
    harness.factory.host.events.emit({ taskKey: "PIF-OTHER", kind: "gate.passed", body: "after revoke", at: 2 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toEqual([]);

    sub.unsubscribe();
    client.close();
  });
});

describe("pi.on('tool_call') sandboxing", () => {
  it("enforces OS read-only reviewer sandboxing on bash and fails closed when unavailable", async () => {
    const mock = createMockPi();
    registerToolCallSandbox(mock.api, {
      policy: {
        role: "reviewer",
        vouched: true,
        cwd: "/repo",
        protectedDirs: ["/var/pi-factory-data"],
        sandboxCommandOptions: { platform: "darwin", hasBinary: () => true },
      },
    });
    const handler = mock.handlers.get("tool_call")![0]!;

    // Blocked for reviewers: write, edit, powershell, non-reviewer factory tools.
    expect(await handler({ type: "tool_call", toolCallId: "1", toolName: "write", input: { path: "src/a.ts", content: "x" } }, { cwd: "/repo" })).toMatchObject({ block: true });
    expect(await handler({ type: "tool_call", toolCallId: "2", toolName: "edit", input: { path: "src/a.ts" } }, { cwd: "/repo" })).toMatchObject({ block: true });
    expect(await handler({ type: "tool_call", toolCallId: "3", toolName: "powershell", input: { command: "Get-ChildItem" } }, { cwd: "/repo" })).toMatchObject({ block: true });
    expect(await handler({ type: "tool_call", toolCallId: "4", toolName: "factory_submit", input: { summary: "done" } }, { cwd: "/repo" })).toMatchObject({ block: true });

    // Allowed bash calls are wrapped in OS kernel read-only sandbox (denying ALL file writes, including scripts/python/node).
    const bashEvent = { type: "tool_call", toolCallId: "5", toolName: "bash", input: { command: "python3 -c 'open(\"x\",\"w\")'" } };
    expect(await handler(bashEvent, { cwd: "/repo" })).toBeUndefined();
    expect(bashEvent.input.command).toContain("/usr/bin/sandbox-exec");
    expect(bashEvent.input.command).toContain("(deny file-write*)");
    expect(bashEvent.input.command).toContain("(deny file-read-data file-write* (subpath");

    // Fails closed when OS sandbox is unavailable.
    const unavailablePolicy = resolveSandboxPolicy({
      role: "reviewer",
      vouched: true,
      cwd: "/repo",
      sandboxCommandOptions: { platform: "linux", hasBinary: () => false },
    });
    expect(evaluateToolCall({ toolName: "bash", input: { command: "git diff" } }, unavailablePolicy)).toMatchObject({ block: true });

    // Allowed read-only tools and reviewer factory tools.
    expect(await handler({ type: "tool_call", toolCallId: "6", toolName: "read", input: { path: "src/a.ts" } }, { cwd: "/repo" })).toBeUndefined();
    expect(await handler({ type: "tool_call", toolCallId: "7", toolName: "factory_get_task", input: { key: "PIF-3" } }, { cwd: "/repo" })).toBeUndefined();
    expect(await handler({ type: "tool_call", toolCallId: "8", toolName: "factory_review", input: { outcome: "pass", response: "Looks good" } }, { cwd: "/repo" })).toBeUndefined();
  });

  it("matches Pi's own path normalization (@, ~, file://, unicode spaces) and blocks real Pi file tools", async () => {
    const repo = mkdtempSync(join(tmpdir(), "pif-pi-tools-"));
    const dataDir = mkdtempSync(join(tmpdir(), "pif-pi-data-"));
    tempDirs.push(repo, dataDir);
    mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
    const ciPath = join(repo, ".github", "workflows", "ci.yml");
    writeFileSync(ciPath, "name: ci\n");
    const tokenPath = join(dataDir, "factoryd.token");
    writeFileSync(tokenPath, "secret-token\n");

    const policy = resolveSandboxPolicy({
      role: "worker",
      vouched: true,
      cwd: repo,
      protectedDirs: [dataDir],
      protectedPaths: [".github/**"],
    });

    // Verify Pi's real read/write/edit tools accept @-prefixed paths, and our guard blocks those exact inputs.
    const readTool = createReadTool(repo);
    const writeTool = createWriteTool(repo);
    const editTool = createEditTool(repo);

    // Confirm real Pi read tool opens @-prefixed path and curly-quote fallback symlink when unguarded.
    symlinkSync(dataDir, join(repo, "alias\u2019dir"));
    const unguardedRead = await readTool.execute("r0", { path: `@${tokenPath}` });
    expect((unguardedRead.content[0] as { text: string }).text).toContain("secret-token");
    const curlyFallbackRead = await readTool.execute("r1", { path: "alias'dir/factoryd.token" });
    expect((curlyFallbackRead.content[0] as { text: string }).text).toContain("secret-token");

    // Our guard blocks @-prefixed, file://, AND Pi's resolveReadPath curly-quote fallback path targeting protectedDir.
    expect(evaluateToolCall({ toolName: "read", input: { path: `@${tokenPath}` } }, policy)).toMatchObject({ block: true });
    expect(evaluateToolCall({ toolName: "read", input: { path: pathToFileURL(tokenPath).href } }, policy)).toMatchObject({ block: true });
    expect(evaluateToolCall({ toolName: "read", input: { path: "alias'dir/factoryd.token" } }, policy)).toMatchObject({ block: true });
    expect(evaluateToolCall({ toolName: "write", input: { path: "@.github/workflows/ci.yml", content: "hacked" } }, policy)).toMatchObject({ block: true });
    expect(evaluateToolCall({ toolName: "edit", input: { path: "@.github/workflows/ci.yml" } }, policy)).toMatchObject({ block: true });
    expect(normalizePiToolPath("~/demo", repo, "/Users/tester")).toBe("/Users/tester/demo");

    // Allowed non-protected path works end-to-end through real Pi write + edit + read tools after passing guard.
    const allowedPath = "@notes.txt";
    expect(evaluateToolCall({ toolName: "write", input: { path: allowedPath, content: "hello\n" } }, policy)).toBeUndefined();
    await writeTool.execute("w1", { path: allowedPath, content: "hello\n" });
    expect(evaluateToolCall({ toolName: "edit", input: { path: allowedPath } }, policy)).toBeUndefined();
    await editTool.execute("e1", { path: allowedPath, edits: [{ oldText: "hello", newText: "world" }] });
    expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("world\n");
    expect(relative(repo, ciPath)).toBe(".github/workflows/ci.yml");
  });

  it("evaluates live ownership and live pipeline dynamically in evaluateToolCallAsync", async () => {
    let owned = ["PIF-3"];
    let currentPipeline = parsePipeline({
      stages: [
        {
          id: "build",
          label: "Build",
          role: { id: "worker", providerId: "anthropic", model: "claude-sonnet-4-6" },
          gate: [{ kind: "check", id: "tests", label: "Tests", command: "npm test" }],
        },
      ],
    });
    const policy = resolveSandboxPolicy({
      role: "worker",
      vouched: false,
      cwd: "/repo",
      resolveLiveOwnership: async () => ({ vouched: true, ownTaskKeys: owned, ownProjectIds: ["pif"] }),
      resolveTaskPipeline: async () => currentPipeline,
    });

    // Owned task -> loosening is blocked.
    expect(
      await evaluateToolCallAsync(
        {
          toolName: "factory_set_pipeline",
          input: {
            key: "PIF-3",
            pipeline: {
              stages: [{ id: "build", label: "Build", role: { id: "worker", providerId: "anthropic", model: "claude-sonnet-4-6" }, gate: [] }],
            },
          },
        },
        policy,
      ),
    ).toMatchObject({ block: true });

    // Once ownership transfers away, live check allows the call without reconnecting.
    owned = [];
    expect(
      await evaluateToolCallAsync(
        {
          toolName: "factory_set_pipeline",
          input: {
            key: "PIF-3",
            pipeline: {
              stages: [{ id: "build", label: "Build", role: { id: "worker", providerId: "anthropic", model: "claude-sonnet-4-6" }, gate: [] }],
            },
          },
        },
        policy,
      ),
    ).toBeUndefined();
  });

  it("enforces protected paths on symlink-resolved targets and wraps bash in OS kernel sandbox", () => {
    const repo = mkdtempSync(join(tmpdir(), "pif-sandbox-sym-"));
    tempDirs.push(repo);
    mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
    writeFileSync(join(repo, ".github", "workflows", "ci.yml"), "name: ci\n");
    symlinkSync(join(repo, ".github"), join(repo, "alias-gh"));

    const policy = resolveSandboxPolicy({
      role: "worker",
      vouched: true,
      cwd: repo,
      protectedDirs: ["/var/pi-factory-data"],
      protectedPaths: [".github/**"],
      sandboxCommandOptions: { platform: "darwin", hasBinary: () => true },
    });

    // Symlink pointing into protected directory is resolved and blocked for both existing and new files.
    expect(evaluateToolCall({ toolName: "edit", input: { path: "alias-gh/workflows/ci.yml" } }, policy)).toMatchObject({ block: true });
    expect(evaluateToolCall({ toolName: "write", input: { path: "alias-gh/workflows/new.yml" } }, policy)).toMatchObject({ block: true });

    // Daemon dataDir reads and writes are blocked.
    expect(evaluateToolCall({ toolName: "read", input: { path: "/var/pi-factory-data/factoryd.token" } }, policy)).toMatchObject({ block: true });

    // Bash is wrapped in OS kernel Seatbelt profile denying writes to resolved .github and reads/writes to dataDir.
    const bashEvent = { toolName: "bash" as const, input: { command: "npm run typecheck" } };
    expect(evaluateToolCall(bashEvent, policy)).toBeUndefined();
    expect(bashEvent.input.command).toContain("/usr/bin/sandbox-exec");
    expect(bashEvent.input.command).toContain(".github");

    // Fails closed for bash when OS sandbox is unavailable.
    const noSandboxPolicy = resolveSandboxPolicy({
      ...policy,
      sandboxCommandOptions: { platform: "linux", hasBinary: () => false },
    });
    expect(evaluateToolCall({ toolName: "bash", input: { command: "npm run typecheck" } }, noSandboxPolicy)).toMatchObject({ block: true });

    // Reading protected project paths or editing non-protected paths stays allowed.
    expect(evaluateToolCall({ toolName: "read", input: { path: ".github/workflows/ci.yml" } }, policy)).toBeUndefined();
    expect(evaluateToolCall({ toolName: "edit", input: { path: "src/extension/tui.ts" } }, policy)).toBeUndefined();
  });

  it("applies exact card ownership and Engine loosens() gate rules for worker self-judging checks", () => {
    const currentPipeline = parsePipeline({
      stages: [
        {
          id: "build",
          label: "Build",
          role: { id: "worker", providerId: "anthropic", model: "claude-sonnet-4-6" },
          gate: [{ kind: "check", id: "tests", label: "Tests", command: "npm test" }],
        },
      ],
    });
    const tightenedPipeline = {
      stages: [
        {
          id: "build",
          label: "Build",
          role: { id: "worker", providerId: "anthropic", model: "claude-sonnet-4-6" },
          gate: [
            { kind: "check", id: "tests", label: "Tests", command: "npm test" },
            { kind: "check", id: "types", label: "Types", command: "npm run typecheck" },
          ],
        },
      ],
    };
    const loosenedPipeline = {
      stages: [
        {
          id: "build",
          label: "Build",
          role: { id: "worker", providerId: "anthropic", model: "claude-sonnet-4-6" },
          gate: [],
        },
      ],
    };

    const policy = resolveSandboxPolicy({
      role: "worker",
      vouched: true,
      cwd: "/repo",
      ownTaskKeys: ["PIF-3"],
      ownProjectIds: ["pif"],
      resolveCardTaskKey: (cardId) => (cardId === "card-own" ? "PIF-3" : cardId === "card-other" ? "PIF-9" : undefined),
      resolveTaskPipeline: (taskKey) => (taskKey === "PIF-3" ? currentPipeline : undefined),
    });

    // Self-judging blocked on own task/project.
    expect(evaluateToolCall({ toolName: "factory_review", input: { outcome: "pass", response: "self" } }, policy)).toMatchObject({ block: true });
    expect(evaluateToolCall({ toolName: "factory_decide", input: { card: "card-own", option: "yes" } }, policy)).toMatchObject({ block: true });
    expect(evaluateToolCall({ toolName: "factory_decide", input: { card: "card-unknown", option: "yes" } }, policy)).toMatchObject({ block: true });
    expect(evaluateToolCall({ toolName: "factory_cancel", input: { key: "PIF-3" } }, policy)).toMatchObject({ block: true });
    expect(evaluateToolCall({ toolName: "factory_set_check", input: { project: "pif", name: "tests" } }, policy)).toMatchObject({ block: true });
    expect(evaluateToolCall({ toolName: "factory_set_pipeline", input: { key: "PIF-3", pipeline: loosenedPipeline } }, policy)).toMatchObject({ block: true });

    // Unrelated cards and non-loosening pipeline updates are allowed (matching Engine.refuseOwn / refuseLoosening).
    expect(evaluateToolCall({ toolName: "factory_decide", input: { card: "card-other", option: "yes" } }, policy)).toBeUndefined();
    expect(evaluateToolCall({ toolName: "factory_set_pipeline", input: { key: "PIF-3", pipeline: tightenedPipeline } }, policy)).toBeUndefined();
    expect(evaluateToolCall({ toolName: "factory_cancel", input: { key: "PIF-9" } }, policy)).toBeUndefined();
  });
});

describe("active-branch UI state restore and disposal race safety", () => {
  it("restores UI state from sessionManager.getBranch() rather than unrelated branches in getEntries()", async () => {
    const mock = createMockPi();
    const services = {
      engine: {
        tasks: () => [],
        cards: () => [sampleCard({ id: "card-branch-b" })],
      } as unknown as Engine,
      host: {
        events: { emit: () => {}, subscribe: () => () => {} },
        providers: { list: async () => [] },
      } as unknown as FactoryHost,
    };

    const handle = registerFactoryExtension(mock.api, OPERATIONS, services);
    const sessionStart = mock.handlers.get("session_start")![0]!;

    await sessionStart(
      { type: "session_start" },
      {
        ui: { setStatus: () => {} },
        sessionManager: {
          // Active branch has filter "queued" and has NOT announced card-branch-b.
          getBranch: () => [
            {
              type: "custom",
              customType: FACTORY_UI_STATE_ENTRY_TYPE,
              data: { filter: "queued", selectedTaskKey: "PIF-2", detailOpen: false, announcedCardIds: [], updatedAt: 10 },
            },
          ],
          // Another branch in the full session tree had filter "done" and announced card-branch-b.
          getEntries: () => [
            {
              type: "custom",
              customType: FACTORY_UI_STATE_ENTRY_TYPE,
              data: { filter: "done", selectedTaskKey: "PIF-9", detailOpen: true, announcedCardIds: ["card-branch-b"], updatedAt: 20 },
            },
          ],
        },
      },
    );

    expect(handle.watch.uiState.filter).toBe("queued");
    expect(handle.watch.uiState.selectedTaskKey).toBe("PIF-2");
    // Because active branch had not announced card-branch-b, it IS delivered here.
    expect(mock.sentMessages).toHaveLength(1);
    expect(mock.sentMessages[0]!.message.details.cardId).toBe("card-branch-b");

    handle.disconnect();
  });

  it("closes late daemon clients and discards stale refreshes when disposed while connecting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pif-dispose-race-"));
    tempDirs.push(dir);
    const harness = await openHarness({ dataDir: dir });
    const daemon = await DaemonServer.start({ dataDir: dir, factory: harness.factory, closeHostOnShutdown: true });
    activeDaemons.push(daemon);

    const mock = createMockPi();
    const handle = registerDaemonFactoryExtension(mock.api, OPERATIONS, {
      dataDir: dir,
      socketPath: daemon.socketPath,
    });

    const statuses: [string, string | undefined][] = [];
    const pendingRefresh = handle.refresh({
      ui: { setStatus: (k: string, t: string | undefined) => statuses.push([k, t]) } as any,
    });

    // Dispose immediately while ensureDaemon / refresh is still in flight.
    handle.disconnect();
    await pendingRefresh;

    // Disposed extension must not write status to the old session.
    expect(statuses).toEqual([]);

    // Subsequent calls reject instead of re-opening a client after disposal.
    const listTool = mock.tools.get("factory_list_tasks")!;
    await expect(listTool.execute("1", {})).rejects.toThrow(/disposed/i);
  });

  it("deduplicates events, avoids re-announcing restored cards, and blocks UI state writes after dispose()", () => {
    const mock = createMockPi();
    const controller = new WatchDeliveryController(mock.api);
    const card = sampleCard({ id: "card-dedupe" });

    expect(controller.syncOpenCards([card])).toBe(1);
    expect(controller.syncOpenCards([card])).toBe(0);
    expect(mock.sentMessages).toHaveLength(1);
    const entriesBeforeDispose = mock.appendedEntries.length;

    controller.dispose();
    controller.persistUiState({ filter: "done" });
    expect(controller.deliverEvent({ taskKey: "PIF-1", kind: "gate.passed", body: "late", at: 99 })).toBe(false);
    expect(mock.appendedEntries).toHaveLength(entriesBeforeDispose);

    const mock2 = createMockPi();
    const restored = new WatchDeliveryController(mock2.api);
    restored.restoreFromEntries(
      mock.appendedEntries.map((entry) => ({ type: "custom", customType: entry.customType, data: entry.data })),
    );
    expect(restored.syncOpenCards([card])).toBe(0);
    expect(mock2.sentMessages).toHaveLength(0);
  });

  it("opens the Factory dashboard on bare /factory in interactive TUI sessions while keeping /factory help and non-UI fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pif-bare-factory-"));
    tempDirs.push(dir);
    const harness = await openHarness({ dataDir: dir });
    try {
      const mock = createMockPi();
      const handle = registerFactoryExtension(mock.api, OPERATIONS, { engine: harness.factory.engine, host: harness.host });
      const factoryCmd = mock.commands.get("factory")!;

      // 1. Interactive TUI session (hasUI: true, mode undefined or "tui"): bare `/factory` opens the dashboard overlay directly.
      let customCalls = 0;
      const interactiveNotices: [string, string][] = [];
      await factoryCmd.handler("", {
        hasUI: true,
        mode: "tui",
        ui: {
          setStatus: () => {},
          notify: (text: string, level: string) => interactiveNotices.push([level, text]),
          select: async () => undefined,
          input: async () => undefined,
          custom: async (factory: any) => {
            customCalls += 1;
            let result: any;
            const comp = await factory(
              { terminal: { rows: 30 }, requestRender: () => {} },
              {
                fg: (_c: string, t: string) => t,
                bg: (_c: string, t: string) => t,
                bold: (t: string) => t,
              },
              {},
              (r: any) => (result = r),
            );
            const rendered = comp.render(140).join("\n");
            expect(rendered).toContain("Nothing needs you");
            comp.handleInput("q");
            return result;
          },
        },
      });
      expect(customCalls).toBe(1);
      expect(interactiveNotices).toEqual([]);

      // 2. `/factory help` still prints command usage even when `hasUI: true`.
      const helpNotices: [string, string][] = [];
      await factoryCmd.handler("help", {
        hasUI: true,
        mode: "tui",
        ui: {
          setStatus: () => {},
          notify: (text: string, level: string) => helpNotices.push([level, text]),
          custom: async () => {
            throw new Error("help must not open dashboard");
          },
        },
      });
      expect(helpNotices).toHaveLength(1);
      expect(helpNotices[0]![0]).toBe("info");
      expect(helpNotices[0]![1]).toContain("/factory list-tasks");
      expect(helpNotices[0]![1]).toContain("Interactive TUI views:");

      // 3. Headless/non-UI mode (`hasUI: false`) and RPC mode (`mode: "rpc"`) fall back to printing help.
      for (const nonUiCtx of [
        { hasUI: false },
        { hasUI: true, mode: "rpc" as const },
      ]) {
        const notes: [string, string][] = [];
        await factoryCmd.handler("", {
          ...nonUiCtx,
          ui: {
            setStatus: () => {},
            notify: (text: string, level: string) => notes.push([level, text]),
            custom: async () => {
              throw new Error("non-UI bare /factory must not open dashboard");
            },
          },
        });
        expect(notes).toHaveLength(1);
        expect(notes[0]![0]).toBe("info");
        expect(notes[0]![1]).toContain("/factory list-tasks");
        expect(notes[0]![1]).toContain("Interactive TUI views:");
      }

      handle.disconnect();
    } finally {
      await harness.close();
    }
  });
});
