// The self-judging rules (refuseOwn, refuseLoosening) and cross-family review separation, against PiPluginHost.
import { afterEach, describe, expect, it } from "vitest";
import { modelFamily, parsePipeline } from "../src/engine/pipeline";
import { FactoryError, Forbidden } from "../src/errors";
import { toolName, toolsFor } from "../src/operations/registry";
import { openHarness, removeDir, REVIEWER, WORKER, type Harness } from "./helpers";

let harness: Harness | null = null;
afterEach(async () => {
  if (harness !== null) {
    await harness.close();
    removeDir(harness.root);
    harness = null;
  }
});

const review = { kind: "question", id: "review", label: "Review", prompt: "Good?", askedOf: { kind: "agent", role: "reviewer", ...REVIEWER } };
const pipeline = (gate: unknown[] = [review]) => ({ stages: [{ id: "build", label: "Build", role: { id: "builder", ...WORKER }, gate }] });

/** A project with one building task; returns its worker thread. */
async function building(h: Harness): Promise<{ key: string; worker: string }> {
  h.factory.engine.addProject({ id: "demo", repoPath: h.repo, keyPrefix: "PIF" });
  const task = h.factory.engine.createTask({ projectId: "demo", title: "T", brief: "B", proofs: ["P"], pipeline: pipeline() }, null);
  await h.factory.engine.settled();
  const now = h.factory.engine.task(task.key);
  expect(now.phase).toBe("building");
  return { key: task.key, worker: now.worker_thread_id! };
}

describe("modelFamily", () => {
  it("drops version and date segments and keeps the provider", () => {
    expect(modelFamily({ providerId: "claude-code", model: "claude-opus-5-5" })).toBe("claude-code/claude-opus");
    expect(modelFamily({ providerId: "codex", model: "gpt-6.2-sol" })).toBe("codex/gpt-sol");
    expect(modelFamily(WORKER)).toBe("alpha/alpha-coder");
    expect(modelFamily({ providerId: "x", model: "" })).toBeNull();
  });

  it("refuses a pipeline whose reviewer shares the worker's model family", () => {
    expect(() => parsePipeline({ stages: [{ id: "build", label: "Build", role: { id: "builder", ...WORKER }, gate: [{ ...review, askedOf: { kind: "agent", role: "reviewer", providerId: "alpha", model: "alpha-coder-3" } }] }] })).toThrow(/one model family, alpha\/alpha-coder/);
    expect(parsePipeline(pipeline()).stages[0]!.gate).toHaveLength(1);
  });
});

describe("the self-judging rules", () => {
  it("refuseOwn: a worker never answers its task's cards, cancels it, or reviews it", async () => {
    harness = await openHarness({ codingTools: false });
    const { engine } = harness.factory;
    const { key, worker } = await building(harness);
    const by = { threadId: worker };

    const card = engine.ask(by, { question: "Which name?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] });
    expect(() => engine.decide(card.id, { option: "a" }, by)).toThrow(Forbidden);
    expect(() => engine.decide(card.id, { option: "a" }, by)).toThrow(/a thread never does that to a task it holds/);
    expect(() => engine.cancel(key, by)).toThrow(Forbidden);
    await expect(engine.answerReview(by, { outcome: "pass", response: "mine" })).rejects.toThrow(/No gate waits on a review by this thread/);
    // The worker's own tool call gets the refusal as a tool error it can act on.
    const decide = harness.factory.host.agents as unknown as { toolsFor(role: string): string[] };
    expect(decide.toolsFor("worker")).toContain("factory_decide");
    expect(engine.store.card(card.id)!.status).toBe("open");

    // Another thread and the person may.
    expect(engine.decide(card.id, { option: "b", note: "B reads better" }, { threadId: "another" }).answer).toBe("b");
    await engine.settled();
    expect(engine.cancel(key, null).phase).toBe("cancelled");
  });

  it("refuseLoosening: a worker never loosens its gate or the project's checks; tightening and the person are fine", async () => {
    harness = await openHarness({ codingTools: false });
    const { engine } = harness.factory;
    const { key, worker } = await building(harness);
    const by = { threadId: worker };

    expect(() => engine.setPipeline(key, pipeline([]), by)).toThrow(/would loosen the gate of PIF-1/);
    expect(() => engine.setCheck("demo", "tests", "true", by)).toThrow(Forbidden);
    // Adding an item only makes the gate stricter.
    const stricter = pipeline([{ kind: "check", id: "lint", label: "Lint", command: "true" }, review]);
    expect(JSON.parse(engine.setPipeline(key, stricter, by).pipeline_json).stages[0].gate).toHaveLength(2);
    // The person may loosen.
    engine.setCheck("demo", "tests", "true", null);
    expect(JSON.parse(engine.setPipeline(key, pipeline([]), null).pipeline_json).stages[0].gate).toEqual([]);
  });

  it("the worker's tool calls carry the refusal; a reviewer sees only its own tools", async () => {
    harness = await openHarness({ codingTools: false });
    const { engine, operations, host } = harness.factory;
    const { worker } = await building(harness);
    const card = engine.ask({ threadId: worker }, { question: "Q?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] });
    // The durable tool as the host runs it for the worker's thread.
    const registered = new Map<string, Parameters<typeof host.agents.registerTool>[0]>();
    const { agentTools } = await import("../src/operations/registry");
    for (const tool of agentTools(operations, { engine, host })) registered.set(tool.name, tool);
    const result = await registered.get("factory_decide")!.execute({ card: card.id, option: "a" }, { threadId: worker, signal: undefined });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/this thread works on PIF-1/);
    expect(toolsFor(operations, "reviewer")).toEqual(["factory_get_task", "factory_review"]);
    expect(toolsFor(operations, "worker")).toContain(toolName(operations.find((op) => op.name === "submit")!));
    expect(toolsFor(operations, "any")).not.toContain("factory_submit");
  });

  it("refuses a task whose reviewer shares the worker's model family, and a check the project lacks", async () => {
    harness = await openHarness({ codingTools: false });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    const sameFamily = pipeline([{ ...review, askedOf: { kind: "agent", role: "reviewer", providerId: "alpha", model: "alpha-coder-9" } }]);
    expect(() => engine.createTask({ projectId: "demo", title: "T", brief: "B", proofs: [], pipeline: sameFamily }, null)).toThrow(FactoryError);
    expect(() => engine.createTask({ projectId: "demo", title: "T", brief: "B", proofs: [], pipeline: pipeline([{ kind: "check", id: "tests", label: "Tests", check: "tests" }]) }, null)).toThrow(/does not define/);
    expect(engine.tasks()).toEqual([]);
  });
});
