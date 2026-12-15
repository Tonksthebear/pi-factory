// The gate judges one commit. A commit the worker makes after its submit never reaches the base without its own gate
// run: the merge refuses a branch past the gated commit, and a review answered after HEAD moved counts as a fail.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { call, git, openHarness, removeDir, REVIEWER, say, textOf, WORKER, type Brain, type Harness } from "./helpers";

let harness: Harness | null = null;
afterEach(async () => {
  if (harness !== null) {
    await harness.close();
    removeDir(harness.root);
    harness = null;
  }
});

const REVIEW = { kind: "question", id: "review", label: "Independent review", prompt: "Does this meet the brief?", askedOf: { kind: "agent", role: "reviewer", ...REVIEWER } };
const READY = { kind: "question", id: "ready", label: "Ready to merge", prompt: "Merge this change?", askedOf: { kind: "human" } };
const pipeline = (gate: unknown[]) => ({ stages: [{ id: "build", label: "Build", role: { id: "builder", ...WORKER }, gate: [{ kind: "check", id: "tests", label: "Tests", command: "grep -qx hello hello.txt" }, ...gate] }] });

const SUBMIT = { summary: "hello.txt says hello.", evidence: [{ criterion: 1, evidence: "hello.txt holds hello." }] };
/** Writes hello.txt and submits; submits again whenever the Factory asks for it. */
const worker: Brain = (messages) => {
  const last = messages.at(-1)!;
  if (last.role === "user" && textOf(last).includes("Stage: Build")) return call("write", { path: "hello.txt", content: "hello\n" });
  if (last.role === "user" && /factory_submit again/i.test(textOf(last))) return call("factory_submit", SUBMIT);
  if (last.role === "toolResult" && last.toolName === "write") return call("factory_submit", SUBMIT);
  return say("Ending my turn.");
};
const passing: Brain = (messages) => (messages.at(-1)!.role === "user" ? call("factory_review", { outcome: "pass", response: "Meets the brief." }) : say("Reviewed."));

function setup(h: Harness, gate: unknown[]) {
  h.factory.engine.addProject({ id: "demo", repoPath: h.repo, keyPrefix: "PIF" });
  return h.factory.engine.createTask({ projectId: "demo", title: "Say hello", brief: "Add hello.txt.", proofs: ["hello.txt holds hello"], pipeline: pipeline(gate) }, null);
}

describe("the gated commit", () => {
  it("refuses to merge a branch that moved past the gated commit, and merges the new commit only after its own gate run", async () => {
    harness = await openHarness({ worker, reviewer: passing });
    const { engine } = harness.factory;
    setup(harness, [REVIEW, READY]);
    await engine.settled();
    const first = engine.task("PIF-1");
    expect(first.phase).toBe("gating");
    const gated = first.submitted_commit!;

    // While the person's card is open, the worker commits again (its bash tool could).
    writeFileSync(join(first.checkout_path!, "extra.txt"), "not gated\n");
    git(first.checkout_path!, "add", "extra.txt");
    git(first.checkout_path!, "commit", "-q", "-m", "after the submit");
    const late = git(first.checkout_path!, "rev-parse", "HEAD");

    const card = engine.cards({ taskKey: "PIF-1", status: "open" })[0]!;
    expect(card.question).toContain(`commit ${gated.slice(0, 12)}`);
    engine.decide(card.id, { option: "pass" }, null);
    await engine.settled();

    // Nothing reached main; the worker submitted again, and the new commit went through the whole gate.
    expect(git(harness.repo, "rev-list", "--count", "main")).toBe("1");
    expect(engine.store.events("PIF-1").some((event) => event.kind === "merge_failed" && event.body.includes(gated.slice(0, 12)))).toBe(true);
    const second = engine.task("PIF-1");
    expect(second.phase).toBe("gating");
    expect(second.submitted_commit).toBe(late);
    const runs = engine.store.runs("PIF-1");
    expect(runs.map((run) => [run.round, run.commit_sha, run.status])).toEqual([
      [1, gated, "passed"],
      [2, late, "running"],
    ]);
    expect(engine.store.results(runs[1]!.id).map((result) => [result.item_id, result.outcome])).toEqual([
      ["tests", "pass"],
      ["review", "pass"],
    ]);

    engine.decide(engine.cards({ taskKey: "PIF-1", status: "open" })[0]!.id, { option: "pass" }, null);
    await engine.settled();
    const done = engine.task("PIF-1");
    expect(done.phase).toBe("done");
    expect(git(harness.repo, "rev-parse", `${done.merged_commit}^2`)).toBe(late);
    expect(existsSync(join(harness.repo, "extra.txt"))).toBe(true);
    expect(engine.errors).toEqual([]);
  });

  it("counts a review answered after the checkout moved as a fail, and reviews the gated diff", async () => {
    const prompts: string[] = [];
    let moveOnce = true;
    const reviewer: Brain = (messages) => {
      const last = messages.at(-1)!;
      if (last.role !== "user") return say("Reviewed.");
      prompts.push(textOf(last));
      if (moveOnce) {
        moveOnce = false;
        // While the reviewer reads, the checkout moves to a commit the review never saw.
        const checkout = harness!.factory.engine.task("PIF-1").checkout_path!;
        writeFileSync(join(checkout, "sneaky.txt"), "unreviewed\n");
        git(checkout, "add", "sneaky.txt");
        git(checkout, "commit", "-q", "-m", "during the review");
      }
      return call("factory_review", { outcome: "pass", response: "Meets the brief." });
    };
    harness = await openHarness({ worker, reviewer });
    const { engine } = harness.factory;
    setup(harness, [REVIEW]);
    await engine.settled();

    const runs = engine.store.runs("PIF-1");
    expect(runs.map((run) => [run.round, run.status])).toEqual([
      [1, "failed"],
      [2, "passed"],
    ]);
    const firstReview = engine.store.results(runs[0]!.id).find((result) => result.item_id === "review")!;
    expect(firstReview.outcome).toBe("fail");
    expect(firstReview.output).toContain(`The checkout moved from the gated commit ${runs[0]!.commit_sha.slice(0, 12)}`);
    // Each review prompt holds the diff of its own run's commit.
    expect(prompts[0]).toContain("+hello");
    expect(prompts[0]).not.toContain("sneaky.txt");
    expect(prompts[1]).toContain("sneaky.txt");
    expect(engine.task("PIF-1").phase).toBe("done");
    expect(git(harness.repo, "rev-parse", `${engine.task("PIF-1").merged_commit}^2`)).toBe(runs[1]!.commit_sha);
  });
});
