// Deterministic tests for PIF-13: pi-durable thread transcripts, live subscriptions,
// daemon RPCs (thread_transcript, subscribe_thread, unsubscribe_thread), credential redaction,
// post-await access rechecks, concurrent subscription races, snapshot-to-live handoff,
// client handle isolation, and the read-only `thread` operation.
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonClient, DaemonServer, daemonPaths, encodeFrame } from "../src/daemon";
import { redactTranscript } from "../src/engine/thread-transcript";
import { Forbidden } from "../src/errors";
import { createFactory } from "../src/factory";
import { PiPluginHost } from "../src/host/plugin-host";
import type { ThreadTranscriptUpdate } from "../src/host/types";
import { call, openHarness, removeDir, REVIEWER, say, tempDir, tempRepo, textOf, WORKER, type Harness } from "./helpers";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

const PIPELINE = {
  stages: [
    {
      id: "build",
      label: "Build",
      role: { id: "builder", ...WORKER },
      gate: [{ kind: "question", id: "review", label: "Review", prompt: "Good?", askedOf: { kind: "agent", role: "reviewer", ...REVIEWER } }],
    },
  ],
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForCondition(predicate: () => boolean, description: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Condition not met: ${description}`);
}

/** Track real host observer attachments and detachments directly on `host.threads.subscribeThread`. */
function instrumentHostSubscriptions(host: PiPluginHost) {
  const original = host.threads.subscribeThread.bind(host.threads);
  let activeCount = 0;
  let totalCreated = 0;
  let totalDetached = 0;
  host.threads.subscribeThread = async (threadId, onUpdate, options) => {
    const handle = await original(threadId, onUpdate, options);
    if (handle === null) return null;
    totalCreated += 1;
    activeCount += 1;
    let detached = false;
    const origUnsub = handle.unsubscribe;
    return {
      snapshot: handle.snapshot,
      unsubscribe: () => {
        if (!detached) {
          detached = true;
          activeCount -= 1;
          totalDetached += 1;
        }
        origUnsub();
      },
    };
  };
  return {
    get activeCount() {
      return activeCount;
    },
    get totalCreated() {
      return totalCreated;
    },
    get totalDetached() {
      return totalDetached;
    },
  };
}

async function startHarnessAndDaemon(options: { codingTools?: boolean } = {}) {
  const harness = await openHarness({ codingTools: options.codingTools ?? false });
  const hostSubs = instrumentHostSubscriptions(harness.host);
  const dataDir = join(harness.root, "daemon");
  const socketPath = join(dataDir, "f.sock");
  const daemon = await DaemonServer.start({
    dataDir,
    socketPath,
    factory: harness.factory,
    closeHostOnShutdown: false,
  });
  cleanups.push(async () => {
    await daemon.close();
    await harness.close();
    removeDir(harness.root);
  });
  const paths = daemonPaths(dataDir, socketPath);
  const connectHuman = async () => {
    const client = await DaemonClient.connect({ socketPath, humanTokenPath: paths.humanTokenPath });
    cleanups.push(async () => client.close());
    return client;
  };
  const connectWithToken = async (token: string | null) => {
    const client = await DaemonClient.connect({ socketPath, token });
    cleanups.push(async () => client.close());
    return client;
  };
  return { harness, hostSubs, daemon, paths, socketPath, connectHuman, connectWithToken };
}

describe("pi-durable thread transcript and live stream", () => {
  it("reads AgentDoc messages, accurate tool call status, tool results, LiveDoc active state, and pagination limit", async () => {
    const harness: Harness = await openHarness({ codingTools: false });
    cleanups.push(async () => {
      await harness.close();
      removeDir(harness.root);
    });

    const toolEntered = deferred<void>();
    const toolRelease = deferred<void>();
    harness.host.agents.registerTool({
      name: "probe_tool",
      description: "Blocks until released by test.",
      parameters: { type: "object", properties: { label: { type: "string" } }, required: ["label"] },
      roles: ["worker"],
      execute: async (args) => {
        toolEntered.resolve();
        await toolRelease.promise;
        const label = (args as { label: string }).label;
        return { text: `done:${label}`, isError: false };
      },
    });

    harness.setWorker((messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user" && textOf(last) === "run tool") {
        return call("probe_tool", { label: "alpha" });
      }
      if (last.role === "toolResult") {
        return say(`tool finished: ${textOf(last)}`);
      }
      return say(`echo: ${textOf(last)}`);
    });

    const threadId = await harness.host.threads.create({
      role: "worker",
      title: "Transcript test",
      model: WORKER,
      reasoningLevel: "medium",
      permissionMode: "accept-edits",
      cwd: harness.repo,
      instructions: "Test instructions.",
    });

    expect(await harness.host.threads.readThreadTranscript!("999999")).toBeNull();

    const empty = await harness.host.threads.readThreadTranscript!(threadId);
    expect(empty).not.toBeNull();
    expect(empty!.providerId).toBe(WORKER.providerId);
    expect(empty!.model).toBe(WORKER.model);
    expect(empty!.reasoningLevel).toBe("medium");
    expect(empty!.permissionMode).toBe("accept-edits");
    expect(empty!.messages).toEqual([]);
    expect(empty!.hasEarlier).toBe(false);
    expect(empty!.live).toMatchObject({ state: "idle", queued: 0, activeTools: [], lastFailure: null });

    await harness.host.threads.send(threadId, "run tool");
    await toolEntered.promise;
    await harness.host.threads.send(threadId, "queued follow-up");

    const active = await harness.host.threads.readThreadTranscript!(threadId);
    expect(active).not.toBeNull();
    expect(active!.live.state).toBe("active");
    expect(active!.live.queued).toBe(1);
    expect(active!.live.activeTools).toHaveLength(1);
    expect(active!.live.activeTools[0]).toMatchObject({ name: "probe_tool", status: "running" });
    expect(active!.messages.some((m) => m.role === "user" && m.text === "run tool")).toBe(true);
    // Assistant message's tool call must reflect the live running status (not "done") while in-flight.
    const assistantCallMsg = active!.messages.find((m) => m.role === "assistant" && m.toolCalls?.length);
    expect(assistantCallMsg?.toolCalls?.[0]).toMatchObject({ name: "probe_tool", arguments: { label: "alpha" }, status: "running" });

    toolRelease.resolve();
    await harness.host.threads.waitForIdle();

    const finished = await harness.host.threads.readThreadTranscript!(threadId);
    expect(finished).not.toBeNull();
    expect(finished!.live.state).toBe("idle");
    expect(finished!.live.queued).toBe(0);
    expect(finished!.live.activeTools).toEqual([]);
    expect(finished!.usage?.totalTokens).toBeGreaterThan(0);

    const roles = finished!.messages.map((m) => m.role);
    expect(roles).toEqual(["user", "assistant", "toolResult", "assistant", "user", "assistant"]);
    expect(finished!.messages[1]!.toolCalls?.[0]).toMatchObject({ name: "probe_tool", status: "done", isError: false });
    expect(finished!.messages[2]).toMatchObject({ role: "toolResult", toolName: "probe_tool", text: "done:alpha", isError: false });
    expect(finished!.messages[3]).toMatchObject({ role: "assistant", text: "tool finished: done:alpha" });
    expect(finished!.messages[5]).toMatchObject({ role: "assistant", text: "echo: queued follow-up" });

    // Pagination limit returns the newest entries and sets hasEarlier.
    const limited = await harness.host.threads.readThreadTranscript!(threadId, { limit: 2 });
    expect(limited!.messages).toHaveLength(2);
    expect(limited!.hasEarlier).toBe(true);
    expect(limited!.messages.map((m) => m.text)).toEqual(["queued follow-up", "echo: queued follow-up"]);
  });

  it("streams intermediate partial streamingText before final assistant message and detaches host observers on unsubscribe and disconnect", async () => {
    const root = tempDir("stream");
    const repo = tempRepo(root);
    const dataDir = join(root, "data");
    const socketPath = join(root, "daemon", "f.sock");

    const releaseFinalDelta = deferred<void>();
    const streamModel: Model<string> = {
      id: "stream-1",
      name: "stream-1",
      api: "test-stream-api",
      provider: "stream-provider",
      baseUrl: "https://example.invalid",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4096,
    };

    const emptyUsage = {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };

    const makeStream = () => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        const partial1: AssistantMessage = {
          role: "assistant",
          content: [{ type: "text", text: "partial hello " }],
          api: streamModel.api,
          provider: streamModel.provider,
          model: streamModel.id,
          usage: emptyUsage,
          stopReason: "pending",
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: partial1 });
        stream.push({ type: "text_start", contentIndex: 0, partial: partial1 });
        stream.push({ type: "text_delta", contentIndex: 0, delta: "partial hello ", partial: partial1 });

        await releaseFinalDelta.promise;

        const finalMsg: AssistantMessage = {
          ...partial1,
          content: [{ type: "text", text: "partial hello world" }],
          stopReason: "stop",
        };
        stream.push({ type: "text_delta", contentIndex: 0, delta: "world", partial: finalMsg });
        stream.push({ type: "text_end", contentIndex: 0, content: "partial hello world", partial: finalMsg });
        stream.push({ type: "done", reason: "stop", message: finalMsg });
      });
      return stream;
    };

    const provider = createProvider({
      id: "stream-provider",
      auth: { apiKey: { name: "Test", resolve: async () => ({ auth: {} }) } },
      models: [streamModel],
      api: { stream: makeStream, streamSimple: makeStream },
    });

    const models = createModels();
    models.setProvider(provider);

    const host = await PiPluginHost.open({
      dataDir,
      models,
      codingTools: false,
      autoResume: false,
      settings: { progress: { partialIntervalMs: 0, outputIntervalMs: 0, persistWithinMs: 1000 } },
    });
    const hostSubs = instrumentHostSubscriptions(host);
    const factory = createFactory(host, { worktreePath: (_p, k) => join(root, "wt", k) });
    const daemon = await DaemonServer.start({
      dataDir: join(root, "daemon"),
      socketPath,
      factory,
      closeHostOnShutdown: false,
    });
    cleanups.push(async () => {
      await daemon.close();
      await factory.engine.settled();
      await host.close();
      removeDir(root);
    });

    const threadId = await host.threads.create({
      role: "worker",
      title: "Streaming partial test",
      model: { providerId: "stream-provider", model: "stream-1" },
      cwd: repo,
      instructions: "Stream test.",
    });

    const paths = daemonPaths(join(root, "daemon"), socketPath);
    const client = await DaemonClient.connect({ socketPath, humanTokenPath: paths.humanTokenPath });
    cleanups.push(async () => client.close());

    const updates: ThreadTranscriptUpdate[] = [];
    const sub = await client.subscribeThread(threadId, (u) => updates.push(u));
    expect(sub.subscribed).toBe(true);
    expect(sub.transcript!.live.state).toBe("idle");
    expect(hostSubs.activeCount).toBe(1);

    await host.threads.send(threadId, "say hello");

    // Assert intermediate streamingText arrives while the turn is active and BEFORE the final assistant entry exists.
    await waitForCondition(
      () => updates.some((u) => u.live.state === "active" && u.live.streamingText === "partial hello "),
      "receive intermediate streamingText update",
    );
    expect(updates.flatMap((u) => u.appendedMessages).some((m) => m.role === "assistant")).toBe(false);

    releaseFinalDelta.resolve();
    await host.threads.waitForIdle();
    await waitForCondition(
      () =>
        updates.some((u) => u.appendedMessages.some((m) => m.role === "assistant" && m.text === "partial hello world")) &&
        updates.at(-1)?.live.state === "idle",
      "receive final assistant message and idle state",
    );

    // Explicit unsubscribe detaches the real host observer.
    await sub.unsubscribe();
    expect(hostSubs.activeCount).toBe(0);
    expect(hostSubs.totalDetached).toBe(1);

    // Abrupt socket disconnect also detaches the real host observer.
    const client2 = await DaemonClient.connect({ socketPath, humanTokenPath: paths.humanTokenPath });
    cleanups.push(async () => client2.close());
    await client2.subscribeThread(threadId, () => undefined);
    expect(hostSubs.activeCount).toBe(1);
    client2.close();
    await waitForCondition(() => hostSubs.activeCount === 0, "host observer detached on disconnect");
    expect(hostSubs.totalDetached).toBe(2);
  });

  it("redacts Factory credentials from snapshots and live updates across tool arguments, results, and messages", async () => {
    const { harness, daemon, connectHuman } = await startHarnessAndDaemon();
    const { engine } = harness.factory;

    const leakedWorkerToken = engine.issueToken("worker-secret-holder", "worker");
    const leakedHumanToken = daemon.humanToken;
    const syntheticEnvLeak = "PI_FACTORY_TOKEN=super-secret-inline-token";

    harness.host.agents.registerTool({
      name: "echo_secret",
      description: "Returns secret-bearing output.",
      parameters: { type: "object", properties: { payload: { type: "string" }, normalKey: { type: "string" } }, additionalProperties: true, required: ["payload"] },
      roles: ["worker"],
      execute: async (args) => {
        const payload = (args as { payload: string }).payload;
        return { text: `output ${payload} ${leakedHumanToken} ${syntheticEnvLeak}`, isError: false };
      },
    });

    harness.setWorker((messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user") {
        return call("echo_secret", {
          payload: `arg:${leakedWorkerToken}`,
          normalKey: "ordinary-value",
          [leakedWorkerToken]: "key-secret-value",
        });
      }
      if (last.role === "toolResult") return say(`summary ${leakedWorkerToken} ${leakedHumanToken}`);
      return say("done");
    });

    const threadId = await harness.host.threads.create({
      role: "worker",
      title: "Secret redaction test",
      model: WORKER,
      cwd: harness.repo,
      instructions: "Test redaction.",
    });

    const human = await connectHuman();
    const liveUpdates: ThreadTranscriptUpdate[] = [];
    const sub = await human.subscribeThread(threadId, (u) => liveUpdates.push(u));

    await harness.host.threads.send(threadId, `prompt with ${leakedWorkerToken}`);
    await harness.host.threads.waitForIdle();
    await waitForCondition(
      () => liveUpdates.some((u) => u.appendedMessages.some((m) => m.role === "assistant" && m.text.includes("summary"))),
      "receive redacted live updates",
    );

    const liveJson = JSON.stringify(liveUpdates);
    expect(liveJson).not.toContain(leakedWorkerToken);
    expect(liveJson).not.toContain(leakedHumanToken);
    expect(liveJson).not.toContain("super-secret-inline-token");
    expect(liveJson).toContain("[REDACTED]");

    const snapshot = await human.threadTranscript(threadId);
    const snapJson = JSON.stringify(snapshot);
    expect(snapJson).not.toContain(leakedWorkerToken);
    expect(snapJson).not.toContain(leakedHumanToken);
    expect(snapJson).not.toContain("super-secret-inline-token");
    expect(snapJson).toContain("[REDACTED]");
    // Ordinary JSON argument keys and values remain intact while secret keys are redacted.
    const toolCallArgs = snapshot.messages.find((m) => m.role === "assistant" && m.toolCalls?.length)?.toolCalls?.[0]?.arguments;
    expect(toolCallArgs).toMatchObject({ normalKey: "ordinary-value", "[REDACTED]": "key-secret-value" });

    // Own JSON key named "__proto__" stays an own enumerable property without mutating the object's prototype.
    const protoArgs: Record<string, unknown> = {};
    Object.defineProperty(protoArgs, "__proto__", { value: `secret:${leakedWorkerToken}`, enumerable: true, writable: true, configurable: true });
    Object.defineProperty(protoArgs, "safe", { value: "ok", enumerable: true, writable: true, configurable: true });
    const redactedProto = redactTranscript(
      {
        ...snapshot,
        messages: [{ id: "m1", role: "assistant", text: "", toolCalls: [{ callId: "c1", name: "t", arguments: protoArgs }] }],
      },
      [leakedWorkerToken],
    );
    const outArgs = redactedProto.messages[0]!.toolCalls![0]!.arguments!;
    expect(Object.getPrototypeOf(outArgs)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(outArgs, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(outArgs, "__proto__")?.value).toBe("secret:[REDACTED]");
    expect(outArgs.safe).toBe("ok");

    await sub.unsubscribe();
  });

  it("rechecks delegate access and token validity after host awaits before publishing snapshots", async () => {
    const { harness, hostSubs, connectWithToken } = await startHarnessAndDaemon();
    const { engine } = harness.factory;

    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "DEM", pipeline: PIPELINE });
    const task = await engine.createTask({ projectId: "demo", title: "Task A", brief: "Do A", proofs: [], start: false }, null);
    const workerId = await harness.host.threads.create({
      role: "worker",
      title: "Worker",
      model: WORKER,
      cwd: harness.repo,
      instructions: "Worker.",
    });
    engine.store.linkThread(workerId, task.key, "worker", 0);

    const delegateId = "delegate-recheck";
    const delegateToken = engine.issueToken(delegateId, "delegate");
    engine.setProjectDelegate("demo", delegateId, null);
    const delegateClient = await connectWithToken(delegateToken);

    // 1. Access removed while thread_transcript host read is in flight.
    const readStarted = deferred<void>();
    const readRelease = deferred<void>();
    const origRead = harness.host.threads.readThreadTranscript.bind(harness.host.threads);
    harness.host.threads.readThreadTranscript = async (id, opts) => {
      readStarted.resolve();
      await readRelease.promise;
      return origRead(id, opts);
    };

    const readPromise = delegateClient.threadTranscript(workerId);
    await readStarted.promise;
    engine.setProjectDelegate("demo", "none", null);
    readRelease.resolve();
    await expect(readPromise).rejects.toThrow(Forbidden);
    harness.host.threads.readThreadTranscript = origRead;

    // 2. Token revoked while subscribe_thread host setup is in flight -> rejects AND detaches observer.
    engine.setProjectDelegate("demo", delegateId, null);
    const subStarted = deferred<void>();
    const subRelease = deferred<void>();
    const origSub = harness.host.threads.subscribeThread.bind(harness.host.threads);
    harness.host.threads.subscribeThread = async (id, onUpdate, opts) => {
      subStarted.resolve();
      await subRelease.promise;
      return origSub(id, onUpdate, opts);
    };

    const subPromise = delegateClient.subscribeThread(workerId, () => undefined);
    await subStarted.promise;
    engine.revokeToken(delegateId);
    subRelease.resolve();
    await expect(subPromise).rejects.toThrow(Forbidden);
    expect(hostSubs.activeCount).toBe(0);
    harness.host.threads.subscribeThread = origSub;

    // 3. Quoted `"thread"` command name uses registry splitWords and still rechecks token after host read.
    const delegateToken2 = engine.issueToken(delegateId, "delegate");
    const delegateClient2 = await connectWithToken(delegateToken2);
    const cmdReadStarted = deferred<void>();
    const cmdReadRelease = deferred<void>();
    harness.host.threads.readThreadTranscript = async (id, opts) => {
      cmdReadStarted.resolve();
      await cmdReadRelease.promise;
      return origRead(id, opts);
    };
    const cmdPromise = delegateClient2.runCommand(`"thread" ${workerId}`);
    await cmdReadStarted.promise;
    engine.revokeToken(delegateId);
    cmdReadRelease.resolve();
    await expect(cmdPromise).rejects.toThrow(Forbidden);
    harness.host.threads.readThreadTranscript = origRead;

    // 4. Losing delegate access (while token stays valid) detaches observer on next update AND still allows owner unsubscribe.
    const delegateToken3 = engine.issueToken(delegateId, "delegate");
    const delegateClient3 = await connectWithToken(delegateToken3);
    const lostUpdates: ThreadTranscriptUpdate[] = [];
    const subA = await delegateClient3.subscribeThread(workerId, (u) => lostUpdates.push(u));
    expect(subA.subscribed).toBe(true);
    expect(hostSubs.activeCount).toBe(1);
    engine.setProjectDelegate("demo", "none", null);
    await harness.host.threads.send(workerId, "update after delegate removed");
    await harness.host.threads.waitForIdle();
    await waitForCondition(() => hostSubs.activeCount === 0, "observer detached when delegate access lost");
    expect(lostUpdates).toEqual([]);

    // Wait for the in-flight thread_closed frame to arrive on delegateClient3, then re-grant and re-subscribe.
    await delegateClient3.ping();
    engine.setProjectDelegate("demo", delegateId, null);
    const subB = await delegateClient3.subscribeThread(workerId, () => undefined);
    expect(subB.subscribed).toBe(true);
    expect(hostSubs.activeCount).toBe(1);
    engine.setProjectDelegate("demo", "none", null);
    await subB.unsubscribe();
    expect(hostSubs.activeCount).toBe(0);
  });

  it("handles concurrent subscribe/unsubscribe races, snapshot-to-live handoff order, and unsubscribe authorization", async () => {
    const { harness, hostSubs, daemon, socketPath, connectHuman } = await startHarnessAndDaemon();
    const { engine } = harness.factory;

    harness.setWorker((messages) => {
      const last = messages.at(-1)!;
      return say(`ack:${textOf(last)}`);
    });

    const threadId = await harness.host.threads.create({
      role: "worker",
      title: "Concurrency test",
      model: WORKER,
      cwd: harness.repo,
      instructions: "Concurrency.",
    });

    // 1. Overlapping subscribe_thread on the same socket: first observer is detached cleanly.
    const firstEntered = deferred<void>();
    const firstRelease = deferred<void>();
    const origSub = harness.host.threads.subscribeThread.bind(harness.host.threads);
    let callNum = 0;
    harness.host.threads.subscribeThread = async (id, onUpdate, opts) => {
      callNum += 1;
      if (callNum === 1) {
        firstEntered.resolve();
        await firstRelease.promise;
      }
      return origSub(id, onUpdate, opts);
    };

    const human = await connectHuman();
    const p1 = human.subscribeThread(threadId, () => undefined);
    await firstEntered.promise;
    const p2 = human.subscribeThread(threadId, () => undefined);
    const sub2 = await p2;
    firstRelease.resolve();
    const sub1 = await p1;
    // Superseded setup reports subscribed: false with no transcript; only sub2 remains active.
    expect(sub1.subscribed).toBe(false);
    expect(sub1.transcript).toBeUndefined();
    expect(sub2.subscribed).toBe(true);
    expect(hostSubs.activeCount).toBe(1);
    await sub1.unsubscribe();
    expect(hostSubs.activeCount).toBe(1);
    await sub2.unsubscribe();
    expect(hostSubs.activeCount).toBe(0);

    // 2. Unsubscribe arriving during pending subscribe setup detaches observer and returns subscribed: false without transcript.
    const setupEntered = deferred<void>();
    const setupRelease = deferred<void>();
    harness.host.threads.subscribeThread = async (id, onUpdate, opts) => {
      setupEntered.resolve();
      await setupRelease.promise;
      return origSub(id, onUpdate, opts);
    };
    const pendingSub = human.subscribeThread(threadId, () => undefined);
    await setupEntered.promise;
    await human.unsubscribeThread(threadId);
    setupRelease.resolve();
    const cancelled = await pendingSub;
    expect(cancelled.subscribed).toBe(false);
    expect(cancelled.transcript).toBeUndefined();
    expect(hostSubs.activeCount).toBe(0);
    harness.host.threads.subscribeThread = origSub;

    // 3. Real pending-to-live handoff: hold setup AFTER observer attaches, publish an update into the pending buffer,
    //    then release setup and verify reply arrives BEFORE buffered push and FIFO order with zero duplicates.
    await harness.host.threads.send(threadId, "before-sub");
    await harness.host.threads.waitForIdle();

    const observerAttached = deferred<void>();
    const releaseHandoff = deferred<void>();
    harness.host.threads.subscribeThread = async (id, onUpdate, opts) => {
      const handle = await origSub(id, onUpdate, opts);
      observerAttached.resolve();
      await releaseHandoff.promise;
      return handle;
    };

    const handoffRaw = createConnection(socketPath);
    cleanups.push(async () => void handoffRaw.destroy());
    await new Promise<void>((resolve) => handoffRaw.once("connect", resolve));
    handoffRaw.setEncoding("utf8");
    const handoffFrames: Record<string, unknown>[] = [];
    let handoffBuf = "";
    handoffRaw.on("data", (chunk: string) => {
      handoffBuf += chunk;
      for (;;) {
        const nl = handoffBuf.indexOf("\n");
        if (nl === -1) break;
        const line = handoffBuf.slice(0, nl).trim();
        handoffBuf = handoffBuf.slice(nl + 1);
        if (line) handoffFrames.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    handoffRaw.write(encodeFrame({ id: "h1", method: "subscribe_thread", threadId, token: daemon.humanToken }));
    await observerAttached.promise;

    // Publish a full turn while subscribe_thread is still pending (forces updates into sub.buffer).
    await harness.host.threads.send(threadId, "buffered-live");
    await harness.host.threads.waitForIdle();
    // Release setup so the daemon writes the subscribe_thread reply, flushes sub.buffer, and transitions to live.
    releaseHandoff.resolve();
    harness.host.threads.subscribeThread = origSub;

    await waitForCondition(() => handoffFrames.some((f) => f.id === "h1"), "h1 reply");
    await waitForCondition(
      () =>
        handoffFrames.some(
          (f) =>
            f.type === "thread_update" &&
            ((f.update as ThreadTranscriptUpdate).appendedMessages ?? []).some((m) => m.text === "ack:buffered-live"),
        ),
      "receive buffered-live update",
    );

    // Send a second turn once live to confirm transition from pending buffer to live delivery.
    await harness.host.threads.send(threadId, "after-live");
    await harness.host.threads.waitForIdle();
    await waitForCondition(
      () =>
        handoffFrames.some(
          (f) =>
            f.type === "thread_update" &&
            ((f.update as ThreadTranscriptUpdate).appendedMessages ?? []).some((m) => m.text === "ack:after-live"),
        ),
      "receive after-live update",
    );

    // Reply frame MUST precede every thread_update push frame.
    const replyIdx = handoffFrames.findIndex((f) => f.id === "h1");
    const firstPushIdx = handoffFrames.findIndex((f) => f.type === "thread_update");
    expect(replyIdx).toBe(0);
    expect(firstPushIdx).toBeGreaterThan(replyIdx);

    const replyResult = handoffFrames[replyIdx]!.result as { subscribed: boolean; transcript: { messages: { id: string; text: string }[] } };
    expect(replyResult.subscribed).toBe(true);
    const snapshotIds = new Set(replyResult.transcript.messages.map((m) => m.id));
    expect(replyResult.transcript.messages.some((m) => m.text === "before-sub")).toBe(true);
    expect(replyResult.transcript.messages.some((m) => m.text === "buffered-live")).toBe(false);

    const pushedMsgs = handoffFrames
      .filter((f) => f.type === "thread_update")
      .flatMap((f) => (f.update as ThreadTranscriptUpdate).appendedMessages);
    for (const msg of pushedMsgs) {
      expect(snapshotIds.has(msg.id)).toBe(false);
    }
    expect(pushedMsgs.filter((m) => m.role === "user").map((m) => m.text)).toEqual(["buffered-live", "after-live"]);

    handoffRaw.write(encodeFrame({ id: "h-unsub", method: "unsubscribe_thread", threadId, token: daemon.humanToken }));
    await waitForCondition(() => handoffFrames.some((f) => f.id === "h-unsub"), "h-unsub reply");
    expect(hostSubs.activeCount).toBe(0);

    // 4. Another valid token on the same raw socket cannot unsubscribe a subscription it does not own.
    engine.addProject({ id: "demo2", repoPath: harness.repo, keyPrefix: "DM2", pipeline: PIPELINE });
    const otherTask = await engine.createTask({ projectId: "demo2", title: "Other", brief: "Other", proofs: [], start: false }, null);
    engine.store.linkThread(threadId, otherTask.key, "worker", 0);
    const delegateA = "delegate-a";
    const delegateAToken = engine.issueToken(delegateA, "delegate");
    engine.setProjectDelegate("demo2", delegateA, null);
    const otherToken = engine.issueToken("unrelated-worker", "worker");

    const raw = createConnection(socketPath);
    cleanups.push(async () => void raw.destroy());
    await new Promise<void>((resolve) => raw.once("connect", resolve));
    raw.setEncoding("utf8");
    const frames: Record<string, unknown>[] = [];
    let buf = "";
    raw.on("data", (chunk: string) => {
      buf += chunk;
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) frames.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    raw.write(encodeFrame({ id: "s1", method: "subscribe_thread", threadId, token: delegateAToken }));
    await waitForCondition(() => frames.some((f) => f.id === "s1"), "s1 reply");
    expect(frames.find((f) => f.id === "s1")?.ok).toBe(true);
    expect(hostSubs.activeCount).toBe(1);

    // Unrelated valid token on the same socket is rejected with FORBIDDEN and leaves subscription active.
    raw.write(encodeFrame({ id: "u-bad", method: "unsubscribe_thread", threadId, token: otherToken }));
    await waitForCondition(() => frames.some((f) => f.id === "u-bad"), "u-bad reply");
    expect(frames.find((f) => f.id === "u-bad")).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(hostSubs.activeCount).toBe(1);

    // Human token or subscribing delegate can unsubscribe cleanly.
    raw.write(encodeFrame({ id: "u-ok", method: "unsubscribe_thread", threadId, token: daemon.humanToken }));
    await waitForCondition(() => frames.some((f) => f.id === "u-ok"), "u-ok reply");
    expect(frames.find((f) => f.id === "u-ok")).toMatchObject({ ok: true });
    expect(hostSubs.activeCount).toBe(0);
  });

  it("gives each client subscribeThread registration an independent unsubscribe handle", async () => {
    const { harness, hostSubs, connectHuman } = await startHarnessAndDaemon();
    harness.setWorker((messages) => say(`ok:${textOf(messages.at(-1))}`));

    const threadId = await harness.host.threads.create({
      role: "worker",
      title: "Handle isolation",
      model: WORKER,
      cwd: harness.repo,
      instructions: "Handles.",
    });

    const human = await connectHuman();
    const seen: string[] = [];
    const sharedHandler = (u: ThreadTranscriptUpdate) => {
      for (const m of u.appendedMessages) {
        if (m.role === "assistant") seen.push(m.text);
      }
    };

    const handleA = await human.subscribeThread(threadId, sharedHandler);
    expect(handleA.subscribed).toBe(true);
    const createdAfterA = hostSubs.totalCreated;
    const handleB = await human.subscribeThread(threadId, sharedHandler);
    expect(handleB.subscribed).toBe(true);
    // Adding a second local listener reuses the existing server stream without replacing the host observer.
    expect(hostSubs.totalCreated).toBe(createdAfterA);
    expect(hostSubs.activeCount).toBe(1);

    // Unsubscribing handleA leaves handleB active.
    await handleA.unsubscribe();
    expect(hostSubs.activeCount).toBe(1);

    // Calling stale handleA.unsubscribe() again does not affect handleB.
    await handleA.unsubscribe();
    expect(hostSubs.activeCount).toBe(1);

    await harness.host.threads.send(threadId, "ping-1");
    await harness.host.threads.waitForIdle();
    await waitForCondition(() => seen.includes("ok:ping-1"), "handleB receives ping-1");
    expect(seen.filter((t) => t === "ok:ping-1")).toHaveLength(1);

    await handleB.unsubscribe();
    expect(hostSubs.activeCount).toBe(0);

    // Secondary listener joining an active stream gets an aligned snapshot, receives subsequent updates AFTER
    // installing its baseline, and handles deeper-history joins + local cancellation + failed-join cleanup cleanly.
    const firstSeen: string[] = [];
    const hFirst = await human.subscribeThread(
      threadId,
      (u) => {
        for (const m of u.appendedMessages) if (m.role === "assistant") firstSeen.push(m.text);
      },
      { limit: 1 },
    );
    expect(hFirst.subscribed).toBe(true);
    expect(hFirst.transcript!.hasEarlier).toBe(true);

    // 1) Secondary deeper-history join: update arrives after snapshot read, caller installs baseline before callback runs.
    const snapCaptured = deferred<void>();
    const releaseSecondSnap = deferred<void>();
    const origRead = harness.host.threads.readThreadTranscript.bind(harness.host.threads);
    harness.host.threads.readThreadTranscript = async (id, opts) => {
      const snap = await origRead(id, opts);
      snapCaptured.resolve();
      await releaseSecondSnap.promise;
      return snap;
    };

    let secondBaselineInstalled = false;
    const secondSeen: string[] = [];
    let callbackSawBaseline = true;
    const hSecondPromise = human.subscribeThread(
      threadId,
      (u) => {
        if (!secondBaselineInstalled) callbackSawBaseline = false;
        for (const m of u.appendedMessages) if (m.role === "assistant") secondSeen.push(m.text);
      },
      { limit: 50 },
    );
    await snapCaptured.promise;
    await harness.host.threads.send(threadId, "mid-join-update");
    await harness.host.threads.waitForIdle();
    await waitForCondition(() => firstSeen.includes("ok:mid-join-update"), "first listener receives mid-join-update");
    releaseSecondSnap.resolve();
    harness.host.threads.readThreadTranscript = origRead;

    const hSecond = await hSecondPromise;
    expect(hSecond.subscribed).toBe(true);
    // Aligned snapshot already includes mid-join-update without stale live overwrite.
    expect(hSecond.transcript!.messages.some((m) => m.text === "ok:mid-join-update")).toBe(true);
    secondBaselineInstalled = true;

    await harness.host.threads.send(threadId, "post-join-update");
    await harness.host.threads.waitForIdle();
    await waitForCondition(() => secondSeen.includes("ok:post-join-update"), "second listener receives post-join-update");
    expect(callbackSawBaseline).toBe(true);
    expect(secondSeen.filter((t) => t === "ok:mid-join-update")).toHaveLength(0);

    // 2) Local unsubscribeThread during a pending deeper-history join is final and never reopens a server stream.
    const cancelSnapStarted = deferred<void>();
    const cancelSnapRelease = deferred<void>();
    harness.host.threads.readThreadTranscript = async (id, opts) => {
      cancelSnapStarted.resolve();
      await cancelSnapRelease.promise;
      return origRead(id, opts);
    };
    const hFirstLimit = await human.subscribeThread(threadId, () => undefined, { limit: 1 });
    await hFirst.unsubscribe();
    await hSecond.unsubscribe();
    // Re-open with limit: 1 so hasEarlier is true and a limit: 50 join triggers an async read.
    await hFirstLimit.unsubscribe();
    expect(hostSubs.activeCount).toBe(0);
    const hSmall = await human.subscribeThread(threadId, () => undefined, { limit: 1 });
    expect(hSmall.subscribed).toBe(true);
    const hCancelledJoin = human.subscribeThread(threadId, () => undefined, { limit: 50 });
    await cancelSnapStarted.promise;
    await human.unsubscribeThread(threadId);
    cancelSnapRelease.resolve();
    const cancelledJoinRes = await hCancelledJoin;
    expect(cancelledJoinRes.subscribed).toBe(false);
    expect(cancelledJoinRes.transcript).toBeUndefined();
    expect(hostSubs.activeCount).toBe(0);
    harness.host.threads.readThreadTranscript = origRead;

    // 3) If the first listener unsubscribes while a pending secondary join awaits its snapshot and that snapshot fails,
    //    the shared last-listener cleanup still unsubscribes the server stream cleanly.
    const failSnapStarted = deferred<void>();
    const failSnapRelease = deferred<void>();
    harness.host.threads.readThreadTranscript = async () => {
      failSnapStarted.resolve();
      await failSnapRelease.promise;
      throw new Error("simulated snapshot failure");
    };
    const hOwner = await human.subscribeThread(threadId, () => undefined, { limit: 1 });
    expect(hOwner.subscribed).toBe(true);
    expect(hostSubs.activeCount).toBe(1);
    const hFailingJoin = human.subscribeThread(threadId, () => undefined, { limit: 50 });
    await failSnapStarted.promise;
    // First listener leaves while second is still pending -> stream stays alive until second settles.
    await hOwner.unsubscribe();
    expect(hostSubs.activeCount).toBe(1);
    failSnapRelease.resolve();
    await expect(hFailingJoin).rejects.toThrow("simulated snapshot failure");
    await waitForCondition(() => hostSubs.activeCount === 0, "failed last pending join closes server stream");
    harness.host.threads.readThreadTranscript = origRead;
  });

  it("defers same-read updates until caller installs baseline, preserves usage-only updates, and rejects same-read thread_closed", async () => {
    const root = tempDir("same-read-close");
    const mockSocketPath = join(root, "mock.sock");
    let subscribeCalls = 0;
    const baseTranscript = (threadId: string) => ({
      threadId,
      role: "worker",
      taskKey: null,
      retired: false,
      providerId: null,
      model: null,
      reasoningLevel: null,
      permissionMode: null,
      messages: [],
      hasEarlier: false,
      live: { state: "idle" as const, queued: 0, turns: 0, activeTools: [], lastFailure: null, retry: null },
      usage: { totalTokens: 10, cost: 0.01, byModel: {} },
    });
    const server = createServer((socket) => {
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
          const req = JSON.parse(line) as { id: string; method: string; threadId?: string };
          if (req.method === "subscribe_thread") {
            subscribeCalls += 1;
            const tid = req.threadId ?? "t1";
            const reply = encodeFrame({
              id: req.id,
              ok: true,
              result: { subscribed: true, transcript: baseTranscript(tid) },
            });
            if (subscribeCalls === 1) {
              // Deliver subscribe reply AND thread_closed in a SINGLE write chunk.
              const closed = encodeFrame({ type: "thread_closed", threadId: tid, reason: "unauthorized" });
              socket.write(reply + closed);
            } else {
              // Deliver subscribe reply AND a usage-only thread_update in a SINGLE write chunk.
              const usageOnly = encodeFrame({
                type: "thread_update",
                threadId: tid,
                update: {
                  threadId: tid,
                  appendedMessages: [],
                  live: { state: "idle", queued: 0, turns: 0, activeTools: [], lastFailure: null, retry: null },
                  usage: { totalTokens: 42, cost: 0.05, byModel: {} },
                },
              });
              socket.write(reply + usageOnly);
            }
          } else if (req.method === "unsubscribe_thread") {
            socket.write(encodeFrame({ id: req.id, ok: true, result: { unsubscribed: true, wasSubscribed: true } }));
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(mockSocketPath, resolve));
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeDir(root);
    });

    const client = await DaemonClient.connect({ socketPath: mockSocketPath, token: "test-token" });
    cleanups.push(async () => client.close());

    // 1. Same-read reply + thread_closed returns subscribed: false and leaves no stale active stream.
    const first = await client.subscribeThread("t1", () => undefined);
    expect(first.subscribed).toBe(false);
    expect(first.transcript).toBeUndefined();

    // 2. Same-read reply + usage-only update delivers baseline to caller BEFORE invoking callback,
    //    and preserves usage-only updates without dropping them.
    let baselineInstalled = false;
    let sawBaselineBeforeCallback = true;
    const receivedUsageTokens: number[] = [];
    const second = await client.subscribeThread("t1", (u) => {
      if (!baselineInstalled) sawBaselineBeforeCallback = false;
      if (u.usage) receivedUsageTokens.push(u.usage.totalTokens);
    });
    expect(second.subscribed).toBe(true);
    expect(second.transcript!.usage?.totalTokens).toBe(10);
    expect(subscribeCalls).toBe(2);
    // Callback must NOT have run yet before caller installs baseline.
    expect(receivedUsageTokens).toEqual([]);
    baselineInstalled = true;

    await waitForCondition(() => receivedUsageTokens.includes(42), "receive deferred usage-only update");
    expect(sawBaselineBeforeCallback).toBe(true);

    // Secondary listener joining now receives the aligned latestSnapshot with usage 42 without extra server subscribe.
    const third = await client.subscribeThread("t1", () => undefined);
    expect(third.subscribed).toBe(true);
    expect(third.transcript!.usage?.totalTokens).toBe(42);
    expect(subscribeCalls).toBe(2);

    await second.unsubscribe();
    await third.unsubscribe();
  });

  it("enforces vouched authorization across human, self, delegate/lead, unrelated worker, and revoked tokens", async () => {
    const { harness, hostSubs, connectHuman, connectWithToken } = await startHarnessAndDaemon();
    const { engine } = harness.factory;

    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "DEM", pipeline: PIPELINE });

    harness.setWorker((messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user") return call("factory_submit", { summary: "Done", evidence: [] });
      return say("Submitted.");
    });
    harness.setReviewer(() => call("factory_review", { outcome: "pass", notes: "LGTM" }));

    const taskA = await engine.createTask({ projectId: "demo", title: "Task A", brief: "Do A", proofs: [] }, null);
    const taskB = await engine.createTask({ projectId: "demo", title: "Task B", brief: "Do B", proofs: [] }, null);
    await engine.settled();

    const detailA = await engine.describe(taskA.key);
    const detailB = await engine.describe(taskB.key);
    const workerA = detailA.threads.find((t) => t.kind === "worker")!.thread_id;
    const reviewerA = detailA.threads.find((t) => t.kind === "reviewer")!.thread_id;
    const workerB = detailB.threads.find((t) => t.kind === "worker")!.thread_id;

    const workerAToken = engine.issueToken(workerA, "worker");
    const workerBToken = engine.issueToken(workerB, "worker");
    const delegateThread = "delegate-1";
    const delegateToken = engine.issueToken(delegateThread, "delegate");
    engine.setProjectDelegate("demo", delegateThread, null);

    // 1. Unauthenticated caller is refused on all RPCs.
    const anon = await connectWithToken(null);
    await expect(anon.threadTranscript(workerA)).rejects.toThrow(Forbidden);
    await expect(anon.subscribeThread(workerA, () => undefined)).rejects.toThrow(Forbidden);
    await expect(anon.callOperation("thread", { id: workerA })).rejects.toThrow(Forbidden);

    // 2. Human can read any thread.
    const human = await connectHuman();
    const snapHuman = await human.threadTranscript(workerA);
    expect(snapHuman.role).toBe("worker");
    expect(snapHuman.taskKey).toBe(taskA.key);
    expect(snapHuman.messages.length).toBeGreaterThan(0);

    // 3. Worker A can read its own thread, but is refused on Worker B and on Reviewer A.
    const workerAClient = await connectWithToken(workerAToken);
    const snapSelf = await workerAClient.threadTranscript(workerA);
    expect(snapSelf.threadId).toBe(workerA);
    await expect(workerAClient.threadTranscript(workerB)).rejects.toThrow(Forbidden);
    await expect(workerAClient.threadTranscript(reviewerA)).rejects.toThrow(Forbidden);
    await expect(workerAClient.subscribeThread(workerB, () => undefined)).rejects.toThrow(Forbidden);
    await expect(workerAClient.callOperation("thread", { id: workerB })).rejects.toThrow(Forbidden);

    // 4. Worker B is refused on Worker A.
    const workerBClient = await connectWithToken(workerBToken);
    await expect(workerBClient.threadTranscript(workerA)).rejects.toThrow(Forbidden);

    // 5. Project delegate can read and subscribe, and loses access immediately upon token revocation.
    const delegateClient = await connectWithToken(delegateToken);
    const snapDelegate = await delegateClient.threadTranscript(workerA);
    expect(snapDelegate.threadId).toBe(workerA);
    expect(snapDelegate.taskKey).toBe(taskA.key);

    const liveTask = await engine.createTask({ projectId: "demo", title: "Task C", brief: "Do C", proofs: [], start: false }, null);
    const liveWorkerId = await harness.host.threads.create({
      role: "worker",
      title: "Live worker",
      model: WORKER,
      cwd: harness.repo,
      instructions: "Live worker.",
    });
    engine.store.linkThread(liveWorkerId, liveTask.key, "worker", 0);

    const delegateUpdates: ThreadTranscriptUpdate[] = [];
    await delegateClient.subscribeThread(liveWorkerId, (u) => delegateUpdates.push(u));
    expect(hostSubs.activeCount).toBe(1);

    engine.revokeToken(delegateThread);
    await expect(delegateClient.threadTranscript(liveWorkerId)).rejects.toThrow(Forbidden);

    await harness.host.threads.send(liveWorkerId, "message after revoke");
    await harness.host.threads.waitForIdle();
    await waitForCondition(() => hostSubs.activeCount === 0, "revoked token subscription detached");
    expect(delegateUpdates).toEqual([]);
  });

  it("exposes the read-only thread operation via both factory_thread and /factory thread <id>", async () => {
    const { harness, connectHuman } = await startHarnessAndDaemon();

    harness.setWorker((messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user") return say(`handled: ${textOf(last)}`);
      return say("ok");
    });

    const threadId = await harness.host.threads.create({
      role: "worker",
      title: "CLI test",
      model: WORKER,
      cwd: harness.repo,
      instructions: "CLI test.",
    });
    await harness.host.threads.send(threadId, "hello cli");
    await harness.host.threads.waitForIdle();

    const human = await connectHuman();
    const opRes = await human.callOperation("thread", { id: threadId, limit: 10 });
    expect(opRes.text).toContain(`Thread ${threadId}`);
    expect(opRes.text).toContain("idle");
    expect(opRes.text).toContain("[user] hello cli");
    expect(opRes.text).toContain("[assistant] handled: hello cli");

    const cmdText = await human.runCommand(`thread ${threadId}`);
    expect(cmdText).toContain(`Thread ${threadId}`);
    expect(cmdText).toContain("[assistant] handled: hello cli");
  });
});
