// A crash after a state change and before its side effect: the effect stays pending in the outbox, and a reopened
// Factory delivers it. The "crash" stops the process's work at a host call that never returns; the test then closes
// the host and opens a new one over the same files.
import { afterEach, describe, expect, it } from "vitest";
import { EFFECT_ATTEMPTS } from "../src/engine/engine";
import type { PiDurableThreads } from "../src/host/pi-durable";
import { call, git, openHarness, removeDir, REVIEWER, say, textOf, WORKER, WORKER_NEXT, type Brain, type Harness } from "./helpers";

let harness: Harness | null = null;
let root: string | null = null;
afterEach(async () => {
  if (harness !== null) await harness.close();
  if (root !== null) removeDir(root);
  harness = null;
  root = null;
});

const PIPELINE = {
  stages: [
    { id: "plan", label: "Plan", role: { id: "planner", ...WORKER }, evidence: false, gate: [] },
    {
      id: "build",
      label: "Build",
      role: { id: "builder", ...WORKER_NEXT },
      gate: [
        { kind: "check", id: "tests", label: "Tests", command: "grep -qx hello hello.txt" },
        { kind: "question", id: "review", label: "Review", prompt: "Good?", askedOf: { kind: "agent", role: "reviewer", ...REVIEWER } },
      ],
    },
  ],
};

const worker: Brain = (messages) => {
  const last = messages.at(-1)!;
  if (last.role === "user" && textOf(last).includes("Stage: Plan")) return call("write", { path: "PLAN.md", content: "plan\n" });
  if (last.role === "user" && textOf(last).includes("Stage: Build")) return call("write", { path: "hello.txt", content: "hello\n" });
  if (last.role === "toolResult" && last.toolName === "write") {
    const building = messages.some((message) => message.role === "user" && textOf(message).includes("Stage: Build"));
    return call("factory_submit", building ? { summary: "hello", evidence: [{ criterion: 1, evidence: "hello.txt holds hello." }] } : { summary: "planned" });
  }
  return say("Ending my turn.");
};
const reviewer: Brain = (messages) => (messages.at(-1)!.role === "user" ? call("factory_review", { outcome: "pass", response: "Good." }) : say("Reviewed."));

describe("recovery from the outbox", () => {
  it("starts the next stage's worker after a crash between the stage's state change and the worker's start", async () => {
    const first = await openHarness({ worker, reviewer });
    root = first.root;
    const durable = first.host.threads as PiDurableThreads;
    const create = durable.create.bind(durable);
    let crashed!: () => void;
    const atCrash = new Promise<void>((resolve) => (crashed = resolve));
    // The process dies as it starts the Build stage's new worker (another model, so a new thread).
    durable.create = (spec) => (spec.title.includes(" Build: ") ? (crashed(), new Promise<string>(() => undefined)) : create(spec));
    const { engine } = first.factory;
    engine.addProject({ id: "demo", repoPath: first.repo, keyPrefix: "PIF" });
    engine.createTask({ projectId: "demo", title: "Say hello", brief: "Add hello.txt.", proofs: ["hello.txt holds hello"], pipeline: PIPELINE }, null);
    await atCrash;
    await first.host.threads.waitForIdle();

    const stalled = engine.task("PIF-1");
    expect([stalled.phase, stalled.stage_index]).toEqual(["building", 1]);
    const planner = stalled.worker_thread_id;
    expect(engine.store.pendingEffects().map((effect) => [effect.kind, effect.stage_index, effect.thread_id])).toEqual([["start_worker", 1, planner]]);
    await first.host.close();

    // A new process over the same files: recover() delivers the pending start, and the task runs to its merge.
    harness = await openHarness({ root: root, worker, reviewer });
    await harness.factory.engine.settled();
    const done = await harness.factory.engine.describe("PIF-1");
    expect(done.task.phase).toBe("done");
    const workers = done.threads.filter((thread) => thread.kind === "worker");
    expect(workers.map((thread) => thread.stage_index)).toEqual([0, 1]);
    expect(Object.keys(workers[1]!.usage!.byModel)).toEqual(["alpha/alpha-coder-3"]);
    expect(harness.factory.engine.store.pendingEffects()).toEqual([]);
    expect(git(harness.repo, "log", "-1", "--format=%s", "main")).toBe("Merge PIF-1: Say hello");
    expect(harness.factory.engine.errors).toEqual([]);
  });

  it("delivers a findings message a crash left pending, exactly once", async () => {
    let failOnce = true;
    const flaky: Brain = (messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user" && textOf(last).includes("Stage: Build")) return call("write", { path: "hello.txt", content: failOnce ? "hullo\n" : "hello\n" });
      if (last.role === "user" && textOf(last).includes('failed at "Tests"')) return call("write", { path: "hello.txt", content: "hello\n" });
      if (last.role === "toolResult" && last.toolName === "write") return call("factory_submit", { summary: "hello", evidence: [{ criterion: 1, evidence: "hello.txt" }] });
      return say("Ending my turn.");
    };
    const first = await openHarness({ worker: flaky, reviewer });
    root = first.root;
    const durable = first.host.threads as PiDurableThreads;
    const send = durable.send.bind(durable);
    let crashed!: () => void;
    const atCrash = new Promise<void>((resolve) => (crashed = resolve));
    // The process dies as it delivers the failed check's findings to the worker.
    durable.send = (threadId, text, options) => (text.includes('failed at "Tests"') ? (crashed(), new Promise<void>(() => undefined)) : send(threadId, text, options));
    const { engine } = first.factory;
    engine.addProject({ id: "demo", repoPath: first.repo, keyPrefix: "PIF" });
    const single = { stages: [PIPELINE.stages[1]!] };
    engine.createTask({ projectId: "demo", title: "Say hello", brief: "Add hello.txt.", proofs: ["hello.txt holds hello"], pipeline: { ...single, stages: [{ ...single.stages[0]!, role: { id: "builder", ...WORKER } }] } }, null);
    await atCrash;
    failOnce = false;
    await first.host.threads.waitForIdle();
    expect(engine.task("PIF-1").phase).toBe("building");
    expect(engine.store.pendingEffects().map((effect) => effect.kind)).toEqual(["message"]);
    await first.host.close();

    harness = await openHarness({ root: root, worker: flaky, reviewer });
    await harness.factory.engine.settled();
    const done = await harness.factory.engine.describe("PIF-1");
    expect(done.task.phase).toBe("done");
    expect(done.runs.map((run) => [run.round, run.status])).toEqual([
      [1, "failed"],
      [2, "passed"],
    ]);
    const messages = harness.factory.engine.store.effects("PIF-1").filter((effect) => effect.kind === "message" && effect.body!.includes('failed at "Tests"'));
    expect(messages.map((effect) => effect.status)).toEqual(["done"]);
  });

  it("retries a worker start that throws, shows the failure on the task, gives up after its attempts, and retries after a restart", async () => {
    harness = await openHarness({ worker, reviewer });
    root = harness.root;
    const durable = harness.host.threads as PiDurableThreads;
    const create = durable.create.bind(durable);
    let failing = true;
    durable.create = (spec) => (failing && spec.title.includes(" Build: ") ? Promise.reject(new Error("the provider is unreachable")) : create(spec));
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    engine.createTask({ projectId: "demo", title: "Say hello", brief: "Add hello.txt.", proofs: ["hello.txt holds hello"], pipeline: PIPELINE }, null);
    await engine.settled();

    // One failed attempt: still pending, and the task says so.
    let detail = await engine.describe("PIF-1");
    expect(detail.effects.map((effect) => [effect.kind, effect.status, effect.attempts, effect.error])).toEqual([["start_worker", "pending", 1, "the provider is unreachable"]]);
    expect(engine.store.events("PIF-1").filter((event) => event.kind === "effect_retry")).toHaveLength(1);

    // Each later pass tries again; after the last attempt the effect fails.
    for (let attempt = 2; attempt <= EFFECT_ATTEMPTS; attempt += 1) {
      engine.recover();
      await engine.settled();
    }
    detail = await engine.describe("PIF-1");
    expect(detail.effects.map((effect) => [effect.status, effect.attempts])).toEqual([["failed", EFFECT_ATTEMPTS]]);
    expect(engine.store.events("PIF-1").at(-1)!.kind).toBe("effect_failed");
    expect(detail.task.stage_index).toBe(1);

    // The provider is back; a restart's recover() puts the effect back in the queue, and the task runs to its merge.
    failing = false;
    engine.recover();
    await engine.settled();
    const done = await engine.describe("PIF-1");
    expect(done.task.phase).toBe("done");
    expect(done.effects).toEqual([]);
    expect(engine.store.events("PIF-1").some((event) => event.kind === "effect_requeued")).toBe(true);
  });

  it("never sends a reused worker its stage brief twice when the stage's start is replayed after a crash", async () => {
    const same = { stages: [PIPELINE.stages[0]!, { ...PIPELINE.stages[1]!, role: { id: "builder", ...WORKER } }] };
    let briefsSeen = 0;
    const counting: Brain = (messages) => {
      briefsSeen = Math.max(briefsSeen, messages.filter((message) => message.role === "user" && textOf(message).includes("Stage: Build")).length);
      return worker(messages);
    };
    const first = await openHarness({ worker: counting, reviewer });
    root = first.root;
    const durable = first.host.threads as PiDurableThreads;
    const send = durable.send.bind(durable);
    let crashed!: () => void;
    const atCrash = new Promise<void>((resolve) => (crashed = resolve));
    // The process dies as it delivers the Build stage's brief to the reused worker.
    durable.send = (threadId, text, options) => (text.includes("Stage: Build") ? (crashed(), new Promise<void>(() => undefined)) : send(threadId, text, options));
    const { engine } = first.factory;
    engine.addProject({ id: "demo", repoPath: first.repo, keyPrefix: "PIF" });
    engine.createTask({ projectId: "demo", title: "Say hello", brief: "Add hello.txt.", proofs: ["hello.txt holds hello"], pipeline: same }, null);
    await atCrash;
    await first.host.threads.waitForIdle();
    // The stage's start settled with its writes; only the brief is pending.
    expect(engine.store.effects("PIF-1").map((effect) => [effect.kind, effect.status])).toEqual([
      ["start_worker", "done"],
      ["message", "done"],
      ["start_worker", "done"],
      ["message", "pending"],
    ]);
    await first.host.close();

    harness = await openHarness({ root: root, worker: counting, reviewer });
    await harness.factory.engine.settled();
    expect(harness.factory.engine.task("PIF-1").phase).toBe("done");
    const effects = harness.factory.engine.store.effects("PIF-1");
    expect(effects.filter((effect) => effect.kind === "start_worker").map((effect) => effect.status)).toEqual(["done", "done"]);
    expect(effects.filter((effect) => effect.kind === "message" && effect.body!.includes("Stage: Build"))).toHaveLength(1);
    expect(briefsSeen).toBe(1);
    expect(harness.factory.engine.store.taskThreads("PIF-1").filter((link) => link.kind === "worker")).toHaveLength(1);
  });
});
