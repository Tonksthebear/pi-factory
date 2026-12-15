// End to end against PiPluginHost: create → plan → build → check (fails, then passes) → cross-family review → the
// person's merge card → local merge, with fake models on pi-durable threads, real SQLite and a real git repository.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCommandLine } from "../src/operations/registry";
import { call, git, openHarness, removeDir, REVIEWER, say, textOf, WORKER, type Brain, type Harness, type Message } from "./helpers";

let harness: Harness | null = null;
afterEach(async () => {
  if (harness !== null) {
    await harness.close();
    removeDir(harness.root);
    harness = null;
  }
});

const PIPELINE = {
  stages: [
    { id: "plan", label: "Plan", role: { id: "planner", ...WORKER }, evidence: false, instructions: "Write PLAN.md.", gate: [] },
    {
      id: "build",
      label: "Build",
      role: { id: "builder", ...WORKER },
      gate: [
        { kind: "check", id: "tests", label: "Tests", check: "tests" },
        { kind: "question", id: "review", label: "Independent review", prompt: "Does this change meet the brief and every criterion?", askedOf: { kind: "agent", role: "reviewer", ...REVIEWER } },
        { kind: "question", id: "ready", label: "Ready to merge", prompt: "The checks and the review passed. Merge this change?", askedOf: { kind: "human" } },
      ],
    },
  ],
};

/** The worker: plans, then writes a wrong file first, fixes it after the failed check, and submits each time. */
const worker: Brain = (messages) => {
  const last = messages.at(-1)!;
  const stage = [...messages].reverse().find((message) => message.role === "user" && textOf(message).includes("Stage: "));
  const planning = textOf(stage).includes("Stage: Plan");
  if (last.role === "user") {
    const text = textOf(last);
    if (text.includes("Stage: Plan")) return call("write", { path: "PLAN.md", content: "1. Write hello.txt.\n" });
    if (text.includes("Stage: Build")) return call("write", { path: "hello.txt", content: "hullo\n" });
    if (text.includes('failed at "Tests"')) return call("write", { path: "hello.txt", content: "hello\n" });
    return say("Nothing to do.");
  }
  const result = last as Message;
  if (result.role === "toolResult" && result.toolName === "write") {
    return planning ? call("factory_submit", { summary: "Planned the change in PLAN.md." }) : call("factory_submit", { summary: "hello.txt says hello.", evidence: [{ criterion: 1, evidence: "hello.txt holds the line hello." }] });
  }
  return say("Submitted; ending my turn.");
};

/** The reviewer: passes once it is asked. */
const reviewer: Brain = (messages) => {
  const last = messages.at(-1)!;
  if (last.role === "user") return call("factory_review", { outcome: "pass", response: "The change meets the brief and the criterion." });
  return say("Reviewed.");
};

describe("a task end to end on PiPluginHost", () => {
  it("runs create → plan → build → check → cross-family review → decision card → local merge", async () => {
    harness = await openHarness();
    const { factory, repo, host } = harness;
    harness.setWorker(worker);
    harness.setReviewer(reviewer);
    const run = (line: string) => runCommandLine(factory.commands, line, null);

    factory.engine.addProject({ id: "demo", repoPath: repo, keyPrefix: "PIF" });
    expect(await run(`set-check demo tests --command "grep -qx hello hello.txt"`)).toEqual({ ok: true, text: "The check tests runs: grep -qx hello hello.txt" });
    const created = await run(`create-task demo "Say hello" --brief "Add hello.txt that says hello." --proof "hello.txt holds the line hello" --pipeline '${JSON.stringify(PIPELINE)}'`);
    expect(created).toEqual({ ok: true, text: "Created PIF-1: Say hello" });

    await factory.engine.settled();

    // The gate waits on the person: plan passed, the first build round failed its check, the second passed the
    // check and the independent review.
    const waiting = await factory.engine.describe("PIF-1");
    expect(waiting.task.phase).toBe("gating");
    expect(waiting.task.stage_index).toBe(1);
    expect(waiting.runs.map((each) => [each.stage_index, each.round, each.status])).toEqual([
      [0, 1, "passed"],
      [1, 2, "failed"],
      [1, 3, "running"],
    ]);
    expect(waiting.runs[1]!.results.map((result) => [result.item_id, result.outcome])).toEqual([["tests", "fail"]]);
    expect(waiting.runs[2]!.results.map((result) => [result.item_id, result.outcome, result.respondent.split(" (")[0]])).toEqual([
      ["tests", "pass", "command: grep -qx hello hello.txt"],
      ["review", "pass", "agent beta/beta-review-1"],
    ]);
    const card = waiting.cards.find((each) => each.status === "open")!;
    expect(card.kind).toBe("gate");
    expect(card.question).toContain("Ready to merge");

    // One worker thread for both stages (same model), one reviewer thread of another model family.
    const workers = waiting.threads.filter((thread) => thread.kind === "worker");
    const reviewers = waiting.threads.filter((thread) => thread.kind === "reviewer");
    expect(workers).toHaveLength(1);
    expect(reviewers).toHaveLength(1);
    for (const thread of waiting.threads) {
      expect(thread.status).toMatchObject({ state: "idle", queued: 0, activeTools: [], lastFailure: null });
      expect(thread.usage!.totalTokens).toBeGreaterThan(0);
    }
    expect(Object.keys(workers[0]!.usage!.byModel)).toEqual(["alpha/alpha-coder-2"]);
    expect(Object.keys(reviewers[0]!.usage!.byModel)).toEqual(["beta/beta-review-1"]);

    // The person answers the card through the registry's command; the Factory merges locally.
    expect(await run(`decide ${card.id} pass --note "Ship it"`)).toEqual({ ok: true, text: `Answered ${card.id}: pass` });
    await factory.engine.settled();

    const done = await factory.engine.describe("PIF-1");
    expect(done.task.phase).toBe("done");
    expect(done.runs.at(-1)!.status).toBe("passed");
    expect(done.task.merged_commit).toBe(git(repo, "rev-parse", "main"));
    expect(readFileSync(join(repo, "hello.txt"), "utf8")).toBe("hello\n");
    expect(readFileSync(join(repo, "PLAN.md"), "utf8")).toBe("1. Write hello.txt.\n");
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("Merge PIF-1: Say hello");
    expect(git(repo, "rev-list", "--count", "main")).toBe("5"); // init, plan, two build rounds, the merge
    // The task's worktree and merged branch are gone; the person's checkout is clean.
    expect(existsSync(done.task.checkout_path!)).toBe(false);
    expect(git(repo, "branch", "--list", "factory/pif-1")).toBe("");
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(done.threads.every((thread) => thread.retired === 1)).toBe(true);
    expect(factory.engine.store.events("PIF-1").map((event) => event.kind)).toEqual([
      "created",
      "started",
      "worker",
      "submitted",
      "stage_passed",
      "worker",
      "submitted",
      "gate_failed",
      "submitted",
      "check_passed",
      "review_asked",
      "review_passed",
      "card",
      "card_answered",
      "stage_passed",
      "merged",
      "cleanup",
    ]);
    expect(factory.engine.errors).toEqual([]);
    expect(host.events).toBeDefined();
  });
});
