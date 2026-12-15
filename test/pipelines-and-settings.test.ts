// Phase 4: saved pipeline library, built-in presets, and per-project settings (deterministic, no real-time sleeps).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_PIPELINE_IDS, builtinPipeline, builtinPipelines, PROTECTED_PATHS_RESULT_ID } from "../src/engine/pipeline";
import { FactoryError, Forbidden } from "../src/errors";
import { agentTools, commands, runCommandLine } from "../src/operations/registry";
import { call, git, openHarness, removeDir, REVIEWER, say, textOf, WORKER, WORKER_NEXT, type Brain, type Harness } from "./helpers";

let harness: Harness | null = null;
afterEach(async () => {
  if (harness !== null) {
    await harness.close();
    removeDir(harness.root);
    harness = null;
  }
});

const CUSTOM_PIPELINE = {
  id: "custom-fast",
  label: "Custom fast pipeline",
  merge: "local" as const,
  stages: [
    {
      id: "build",
      label: "Build",
      role: { id: "builder", ...WORKER },
      evidence: true,
      gate: [{ kind: "question" as const, id: "review", label: "Review", prompt: "Good?", askedOf: { kind: "agent" as const, role: "reviewer", ...REVIEWER } }],
    },
  ],
};

/** Scripted worker brain that submits once per stage with evidence for criterion 1. */
function submitOnceBrain(summary = "Done"): Brain {
  return (messages) => {
    const last = messages.at(-1);
    if (last?.role === "toolResult") return say("Submitted.");
    return call("factory_submit", { summary, evidence: [{ criterion: 1, evidence: "Verified." }] });
  };
}

/** Scripted reviewer brain that passes every review. */
const passReviewBrain: Brain = (messages) => {
  const last = messages.at(-1);
  if (last?.role === "toolResult") return say("Done.");
  return call("factory_review", { outcome: "pass", response: "Looks good." });
};

/** Configure project role agents so built-in presets use the test harness's faux providers (alpha / beta). */
function configureHarnessRoles(h: Harness, projectId: string): void {
  const { engine } = h.factory;
  engine.setRoleAgent(projectId, "builder", WORKER, null);
  engine.setRoleAgent(projectId, "planner", WORKER, null);
  engine.setRoleAgent(projectId, "researcher", WORKER, null);
  engine.setRoleAgent(projectId, "reviewer", REVIEWER, null);
  engine.setRoleAgent(projectId, "plan-reviewer", REVIEWER, null);
}

describe("saved pipeline library and built-in presets", () => {
  it("ships presets whose default provider/model pairs exist in pi-ai's built-in catalog", () => {
    const catalog = builtinModels();
    for (const preset of builtinPipelines()) {
      for (const stage of preset.stages) {
        const provider = catalog.getProvider(stage.role.providerId);
        expect(provider, `preset ${preset.id} stage ${stage.id} provider ${stage.role.providerId}`).toBeDefined();
        expect(
          provider!.getModels().some((model) => model.id === stage.role.model),
          `preset ${preset.id} stage ${stage.id} model ${stage.role.model}`,
        ).toBe(true);
        for (const item of stage.gate) {
          if (item.kind !== "question" || item.askedOf.kind !== "agent") continue;
          const respondent = item.askedOf;
          const revProvider = catalog.getProvider(respondent.providerId);
          expect(revProvider, `preset ${preset.id} reviewer provider ${respondent.providerId}`).toBeDefined();
          expect(
            revProvider!.getModels().some((model) => model.id === respondent.model),
            `preset ${preset.id} reviewer model ${respondent.model}`,
          ).toBe(true);
        }
      }
    }
  });

  it("ships the 5 built-in presets and supports SQLite CRUD + project default assignment without breaking overrides or running snapshots", async () => {
    harness = await openHarness({ codingTools: false });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    configureHarnessRoles(harness, "demo");

    // 1. Built-in presets are listed first in order.
    const listed = engine.pipelines();
    expect(listed.slice(0, 5).map((entry) => entry.pipeline.id)).toEqual([...BUILTIN_PIPELINE_IDS]);
    expect(listed.slice(0, 5).every((entry) => entry.builtin)).toBe(true);
    expect(listed.find((entry) => entry.pipeline.id === "default")!.defaultFor).toEqual(["demo"]);

    // 2. Built-in IDs are reserved: cannot save over or remove them.
    expect(() => engine.savePipeline({ ...CUSTOM_PIPELINE, id: "default" }, null)).toThrow(FactoryError);
    expect(() => engine.removePipeline("spike", null)).toThrow(FactoryError);

    // 3. Save a custom pipeline and assign it as project default.
    const saved = engine.savePipeline(CUSTOM_PIPELINE, null);
    expect(saved.id).toBe("custom-fast");
    expect(engine.pipelineById("custom-fast")?.label).toBe("Custom fast pipeline");

    engine.usePipeline("demo", "custom-fast", null);
    expect(engine.pipelineFor("demo").id).toBe("custom-fast");
    expect(engine.pipelines().find((entry) => entry.pipeline.id === "custom-fast")!.defaultFor).toEqual(["demo"]);

    // 4. Create a running task on the project default, then update and remove the saved pipeline: running task keeps its snapshot.
    const running = engine.createTask({ projectId: "demo", title: "Running task", brief: "Keep snapshot", proofs: ["P"] }, null);
    await engine.settled();
    expect(running.pipeline_id).toBe("custom-fast");
    const runningSnapshotBefore = engine.task(running.key).pipeline_json;

    engine.savePipeline({ ...CUSTOM_PIPELINE, label: "Updated custom pipeline" }, null);
    expect(engine.pipelineById("custom-fast")?.label).toBe("Updated custom pipeline");
    expect(engine.task(running.key).pipeline_json).toBe(runningSnapshotBefore);

    // 5. Per-task pipelineId and inline pipeline overrides still work when project has a default.
    const byId = engine.createTask({ projectId: "demo", title: "Spike task", brief: "Explore", proofs: ["P"], pipelineId: "spike" }, null);
    expect(byId.pipeline_id).toBe("spike");
    expect(engine.pipelineOf(byId).merge).toBe("none");

    const inline = engine.createTask(
      {
        projectId: "demo",
        title: "Inline task",
        brief: "Inline",
        proofs: ["P"],
        pipeline: { stages: [{ id: "work", label: "Work", role: { id: "builder", ...WORKER }, gate: [] }] },
      },
      null,
    );
    expect(inline.pipeline_id).toBeNull();
    expect(engine.pipelineOf(inline).stages[0]!.id).toBe("work");

    // 6. Removing the saved pipeline resets project default back to "default" while running task keeps its snapshot.
    const removed = engine.removePipeline("custom-fast", null);
    expect(removed).toEqual({ id: "custom-fast", resetProjects: 1 });
    expect(engine.pipelineById("custom-fast")).toBeNull();
    expect(engine.pipelineFor("demo").id).toBe("default");
    expect(engine.task(running.key).pipeline_json).toBe(runningSnapshotBefore);
  });

  it("executes default (requiring human ready-to-merge card) and local-auto (no card) presets end to end", async () => {
    harness = await openHarness({ codingTools: false, worker: submitOnceBrain("Built feature"), reviewer: passReviewBrain });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    configureHarnessRoles(harness, "demo");
    engine.setCheck("demo", "smoke", "true", null);

    // Default preset: checks -> review -> human ready-to-merge card -> local merge.
    const t1 = engine.createTask({ projectId: "demo", title: "Default task", brief: "Build", proofs: ["Works"], pipelineId: "default" }, null);
    await engine.settled();
    expect(engine.task(t1.key).phase).toBe("gating");
    const openCards = engine.cards({ taskKey: t1.key, status: "open" });
    expect(openCards).toHaveLength(1);
    expect(openCards[0]!.question).toContain("Ready to merge");

    // A worker thread on another task cannot answer a human gate card.
    expect(() => engine.decide(openCards[0]!.id, { option: "pass" }, { threadId: "other-worker-thread" })).toThrow(Forbidden);
    expect(engine.store.card(openCards[0]!.id)!.status).toBe("open");

    // Only the person (by === null) can answer the human gate card.
    engine.decide(openCards[0]!.id, { option: "pass" }, null);
    await engine.settled();
    const t1Done = engine.task(t1.key);
    expect(t1Done.phase).toBe("done");
    expect(t1Done.merged_commit).not.toBeNull();

    // local-auto preset: checks -> review -> auto-merge with NO ready-to-merge card.
    const t2 = engine.createTask({ projectId: "demo", title: "Auto task", brief: "Build", proofs: ["Works"], pipelineId: "local-auto" }, null);
    await engine.settled();
    const t2Done = engine.task(t2.key);
    expect(t2Done.phase).toBe("done");
    expect(t2Done.merged_commit).not.toBeNull();
    expect(engine.cards({ taskKey: t2.key })).toHaveLength(0);
  });

  it("executes plan and spike presets with no merge", async () => {
    harness = await openHarness({ codingTools: false, worker: submitOnceBrain("Report"), reviewer: passReviewBrain });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    configureHarnessRoles(harness, "demo");

    // plan: plan -> plan review -> done (no merge). Non-goal parents refuse child links.
    const planTask = engine.createTask({ projectId: "demo", title: "Plan goal", brief: "Plan it", proofs: ["Plan ready"], pipelineId: "plan" }, null);
    expect(() => engine.createTask({ projectId: "demo", title: "Bad child", brief: "B", proofs: ["P"], pipelineId: "local-auto", parentKey: planTask.key }, null)).toThrow(FactoryError);
    await engine.settled();
    expect(engine.task(planTask.key).phase).toBe("done");
    expect(engine.task(planTask.key).merged_commit).toBeNull();

    // spike: explore -> independent finding review -> human acceptance card -> done (no merge).
    const spikeTask = engine.createTask({ projectId: "demo", title: "Spike question", brief: "Explore it", proofs: ["Answered"], pipelineId: "spike" }, null);
    await engine.settled();
    expect(engine.task(spikeTask.key).phase).toBe("gating");
    const spikeCards = engine.cards({ taskKey: spikeTask.key, status: "open" });
    expect(spikeCards).toHaveLength(1);
    expect(spikeCards[0]!.question).toContain("Finding accepted");
    expect(() => engine.decide(spikeCards[0]!.id, { option: "pass" }, { threadId: "other-thread" })).toThrow(Forbidden);
    engine.decide(spikeCards[0]!.id, { option: "pass" }, null);
    await engine.settled();
    expect(engine.task(spikeTask.key).phase).toBe("done");
    expect(engine.task(spikeTask.key).merged_commit).toBeNull();
  });

  it("enforces child task creation and completion in plan-verify under limit=1 and blocks late children", async () => {
    let executeAttempts = 0;
    const goalWorker: Brain = (messages) => {
      const last = messages.at(-1);
      if (last?.role === "toolResult") return say("Submitted.");
      const prompt = textOf(last);
      if (prompt.includes("Execute goal children")) {
        executeAttempts += 1;
        return call("factory_submit", { summary: "Execute attempt 1", evidence: [{ criterion: 1, evidence: "Checked" }] });
      }
      if (prompt.includes("No child tasks exist")) {
        return say("Waiting to create child tasks.");
      }
      return call("factory_submit", { summary: "Stage done", evidence: [{ criterion: 1, evidence: "Verified" }] });
    };

    harness = await openHarness({ codingTools: false, worker: goalWorker, reviewer: passReviewBrain });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    configureHarnessRoles(harness, "demo");
    // Limit=1 proves the goal releases its scheduler slot while waiting for children (no deadlock).
    engine.setProjectLimit("demo", 1, null);

    const pvTask = engine.createTask({ projectId: "demo", title: "Goal with verify", brief: "Goal", proofs: ["Goal met"], pipelineId: "plan-verify" }, null);
    await engine.settled();

    // Stage 0 (plan) passed, Stage 1 (execute) failed children-done because zero child tasks existed.
    expect(executeAttempts).toBe(1);
    const afterEmpty = engine.task(pvTask.key);
    expect(afterEmpty.phase).toBe("building");
    expect(afterEmpty.stage_index).toBe(1);

    // Create a child task linked via parentKey: must start and finish even with project limit=1!
    harness.setWorker(submitOnceBrain("Child done"));
    const child = engine.createTask({ projectId: "demo", title: "Child 1", brief: "Do part 1", proofs: ["Part 1"], pipelineId: "local-auto", parentKey: pvTask.key }, null);
    await engine.settled();
    expect(engine.task(child.key).phase).toBe("done");

    // Start another unrelated task that occupies the single slot while the goal is still in execute.
    harness.setWorker(() => say("Holding slot."));
    const blocker = engine.createTask({ projectId: "demo", title: "Slot holder", brief: "Hold slot", proofs: ["P"], pipelineId: "local-auto" }, null);
    await engine.settled();
    expect(engine.task(blocker.key).phase).toBe("building");

    // Now submit execute while blocker holds the slot: goal moves to stage 2 with slot_waiting=1 and waits for admission.
    harness.setWorker(submitOnceBrain("Verify done"));
    await engine.submit({ threadId: afterEmpty.worker_thread_id! }, { summary: "Children done", evidence: [{ criterion: 1, evidence: `${child.key} done` }] });
    await engine.settled();
    expect(engine.task(pvTask.key).phase).toBe("building");
    expect(engine.task(pvTask.key).stage_index).toBe(2);
    expect(engine.task(pvTask.key).slot_waiting).toBe(1);
    expect(engine.cards({ taskKey: pvTask.key, status: "open" })).toHaveLength(0);

    // While slot_waiting=1, the previous worker cannot submit, ask, or be swapped onto verification early.
    await expect(
      engine.submit({ threadId: afterEmpty.worker_thread_id! }, { summary: "Premature verify", evidence: [{ criterion: 1, evidence: "Too early" }] }),
    ).rejects.toThrow(FactoryError);
    expect(() =>
      engine.ask({ threadId: afterEmpty.worker_thread_id! }, { question: "Early?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }),
    ).toThrow(FactoryError);
    await expect(
      engine.swapThread({ task: pvTask.key, providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "early swap" }, null),
    ).rejects.toThrow(FactoryError);
    expect(engine.task(pvTask.key).phase).toBe("building");
    expect(engine.task(pvTask.key).slot_waiting).toBe(1);
    expect(engine.cards({ taskKey: pvTask.key, status: "open" })).toHaveLength(0);

    // A broken worktree on a slot_waiting task is excluded from admission so healthy tasks can use the slot.
    const origCreate = harness.factory.host.environments.createWorktree.bind(harness.factory.host.environments);
    const brokenCheckout = engine.task(pvTask.key).checkout_path!;
    removeDir(brokenCheckout);
    harness.factory.host.environments.createWorktree = async (args) => {
      if (args.path === brokenCheckout) throw new Error("simulated broken worktree");
      return origCreate(args);
    };
    const repairBroken = await engine.repair();
    expect(repairBroken.brokenWorktrees).toContain(pvTask.key);
    const healthyQueued = engine.createTask({ projectId: "demo", title: "Healthy queued", brief: "B", proofs: ["P"], pipelineId: "local-auto" }, null);
    engine.cancel(blocker.key, null);
    await engine.settled();
    // Broken goal stayed slot_waiting=1 while healthyQueued got the slot and finished.
    expect(engine.task(pvTask.key).slot_waiting).toBe(1);
    expect(engine.task(healthyQueued.key).phase).toBe("done");

    // Restoring worktree repair unholds the goal and lets schedule() admit verification and open Goal met.
    harness.factory.host.environments.createWorktree = origCreate;
    await engine.repair();
    await engine.settled();
    expect(engine.task(pvTask.key).slot_waiting).toBe(0);
    expect(engine.task(pvTask.key).phase).toBe("gating");
    expect(engine.task(pvTask.key).stage_index).toBe(2);

    // Late child creation is refused once the goal has passed its execute stage.
    expect(() =>
      engine.createTask({ projectId: "demo", title: "Late child", brief: "Too late", proofs: ["P"], pipelineId: "local-auto", parentKey: pvTask.key }, null),
    ).toThrow(FactoryError);

    const goalCards = engine.cards({ taskKey: pvTask.key, status: "open" });
    expect(goalCards).toHaveLength(1);
    expect(goalCards[0]!.question).toContain("Goal met");
    engine.decide(goalCards[0]!.id, { option: "pass" }, null);
    await engine.settled();
    expect(engine.task(pvTask.key).phase).toBe("done");
    expect(engine.task(pvTask.key).merged_commit).toBeNull();

    // Attaching a child to a completed goal is also refused.
    expect(() =>
      engine.createTask({ projectId: "demo", title: "Post-done child", brief: "Too late", proofs: ["P"], pipelineId: "local-auto", parentKey: pvTask.key }, null),
    ).toThrow(FactoryError);
  });

  it("enforces the 10-check limit, refuses multiple project-checks items per stage, and preserves legacy >20 check projects", async () => {
    harness = await openHarness({ codingTools: false });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    configureHarnessRoles(harness, "demo");

    // Refuses a pipeline whose final stage has children-done with merge: "local".
    expect(() =>
      engine.savePipeline(
        {
          id: "bad-goal-merge",
          label: "Bad goal merge",
          merge: "local",
          stages: [
            {
              id: "execute",
              label: "Execute",
              role: { id: "planner", ...WORKER },
              gate: [{ kind: "children-done", id: "children", label: "Children" }],
            },
          ],
        },
        null,
      ),
    ).toThrow(FactoryError);

    // Refuses a stage with more than one project-checks item.
    expect(() =>
      engine.savePipeline(
        {
          id: "dup-checks",
          label: "Dup project checks",
          merge: "local",
          stages: [
            {
              id: "build",
              label: "Build",
              role: { id: "builder", ...WORKER },
              gate: [
                { kind: "project-checks", id: "checks_a", label: "A" },
                { kind: "project-checks", id: "checks_b", label: "B" },
              ],
            },
          ],
        },
        null,
      ),
    ).toThrow(FactoryError);

    const longName = "a".repeat(40);
    engine.setCheck("demo", longName, "true", null);
    for (let i = 1; i <= 9; i += 1) {
      engine.setCheck("demo", `check_${i}`, "true", null);
    }
    // Updating an existing check succeeds, but adding an 11th distinct check is refused.
    engine.setCheck("demo", "check_1", "echo ok", null);
    expect(() => engine.setCheck("demo", "check_11", "true", null)).toThrow(FactoryError);
    expect(engine.store.check("demo", "check_11")).toBeNull();

    const task = engine.createTask({ projectId: "demo", title: "Many checks", brief: "B", proofs: ["P"], pipelineId: "default" }, null);
    const gate = engine.pipelineOf(task).stages[0]!.gate;
    expect(gate.length).toBe(12); // 10 checks + review + ready
    for (const item of gate) {
      expect(item.id.length).toBeLessThanOrEqual(40);
    }
    expect(gate.some((item) => item.kind === "check" && item.check === longName)).toBe(true);

    // Legacy upgrade compatibility: a project that already has 25 stored checks still expands default without failing.
    for (let i = 10; i <= 24; i += 1) {
      engine.store.setCheck("demo", `legacy_check_${i}`, "true");
    }
    const legacyTask = engine.createTask({ projectId: "demo", title: "Legacy checks", brief: "B", proofs: ["P"], pipelineId: "default" }, null);
    expect(engine.pipelineOf(legacyTask).stages[0]!.gate.length).toBe(27); // 25 checks + review + ready
  });
});

describe("project settings and scheduling controls", () => {
  it("enforces base-branch, per-prefix key sequences across handoffs, and live worker/reviewer role-agent config", async () => {
    harness = await openHarness({ codingTools: false, worker: submitOnceBrain("Built"), reviewer: passReviewBrain });
    const { engine, host } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    engine.addProject({ id: "other", repoPath: harness.repo, keyPrefix: "OTH" });

    // Create a release branch in the test repo.
    git(harness.repo, "branch", "release");
    expect(engine.baseBranch("demo")).toBeNull();
    expect(() => engine.setBaseBranch("demo", "origin/release", null)).toThrow(FactoryError);
    expect(() => engine.setBaseBranch("demo", "refs/heads/release", null)).toThrow(FactoryError);
    engine.setBaseBranch("demo", "release", null);
    expect(engine.baseBranch("demo")).toBe("release");

    // key-prefix validation, uniqueness, and per-prefix sequence preservation across handoff.
    expect(() => engine.setKeyPrefix("demo", "X", null)).toThrow(FactoryError);
    expect(() => engine.setKeyPrefix("demo", "TOOLONG", null)).toThrow(FactoryError);
    expect(() => engine.setKeyPrefix("demo", "OTH", null)).toThrow(FactoryError);
    expect(engine.setKeyPrefix("demo", "abc", null)).toMatchObject({ keyPrefix: "ABC", nextKey: "ABC-1" });

    // role-agents override built-in presets (including "max" thinking level) and enforce cross-family review after override.
    engine.setRoleAgent("demo", "builder", { ...WORKER, permissionMode: "auto", reasoningLevel: "max" }, null);
    engine.setRoleAgent("demo", "reviewer", { providerId: WORKER.providerId, model: WORKER_NEXT.model }, null);
    expect(() => engine.createTask({ projectId: "demo", title: "Same family", brief: "B", proofs: ["P"], pipelineId: "local-auto" }, null)).toThrow(/one model family/);

    engine.setRoleAgent("demo", "reviewer", { ...REVIEWER, permissionMode: "accept-edits", reasoningLevel: "medium" }, null);
    const task = engine.createTask({ projectId: "demo", title: "On release", brief: "B", proofs: ["P"], pipelineId: "local-auto" }, null);
    await engine.settled();
    const done = engine.task(task.key);
    expect(done.key).toBe("ABC-1");
    expect(done.base_branch).toBe("release");
    expect(done.phase).toBe("done");

    // Verify BOTH worker and reviewer threads started with the effective AgentDoc thinkingLevel (including "max") and permissionMode.
    const links = engine.store.taskThreads(done.key);
    const workerLink = links.find((link) => link.kind === "worker")!;
    const reviewerLink = links.find((link) => link.kind === "reviewer")!;
    expect(await host.threads.config!(workerLink.thread_id)).toEqual({
      providerId: WORKER.providerId,
      model: WORKER.model,
      reasoningLevel: "max",
      permissionMode: "auto",
    });
    expect(await host.threads.config!(reviewerLink.thread_id)).toEqual({
      providerId: REVIEWER.providerId,
      model: REVIEWER.model,
      reasoningLevel: "medium",
      permissionMode: "accept-edits",
    });

    // Prefix handoff: demo switches ABC -> NEWP (gets NEWP-1), other claims ABC (gets ABC-2, zero collision).
    engine.setBaseBranch("demo", null, null);
    engine.setKeyPrefix("demo", "NEWP", null);
    const second = engine.createTask({ projectId: "demo", title: "On main", brief: "B", proofs: ["P"], pipelineId: "local-auto" }, null);
    expect(second.key).toBe("NEWP-1");
    expect(engine.setKeyPrefix("other", "ABC", null)).toMatchObject({ keyPrefix: "ABC", nextSeq: 2, nextKey: "ABC-2" });
    configureHarnessRoles(harness, "other");
    const handedOff = engine.createTask({ projectId: "other", title: "Reclaimed prefix", brief: "B", proofs: ["P"], pipelineId: "local-auto" }, null);
    expect(handedOff.key).toBe("ABC-2");
    await engine.settled();
    expect(engine.task(second.key).base_branch).toBe("main");
  });

  it("enforces permissionMode at runtime (accept-edits blocks bash while auto allows bash) and preserves overrides across swap-thread", async () => {
    const bashOutcomes: { mode: string; isError: boolean }[] = [];
    let currentMode = "accept-edits";
    const bashProbeBrain: Brain = (messages) => {
      const last = messages.at(-1);
      if (last?.role === "toolResult" && last.toolName === "bash") {
        bashOutcomes.push({ mode: currentMode, isError: last.isError === true });
        return say("Observed bash result.");
      }
      return call("bash", { command: "echo hi" });
    };

    harness = await openHarness({ codingTools: true, worker: bashProbeBrain });
    const { engine, host } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    engine.setRoleAgent("demo", "reviewer", REVIEWER, null);

    // accept-edits + max reasoning: bash is excluded from coding tools, so calling bash fails with an error toolResult.
    engine.setRoleAgent("demo", "builder", { ...WORKER, permissionMode: "accept-edits", reasoningLevel: "max" }, null);
    const t1 = engine.createTask({ projectId: "demo", title: "Accept edits", brief: "B", proofs: ["P"], pipelineId: "local-auto" }, null);
    await engine.settled();

    // Swapping the worker onto WORKER_NEXT preserves permissionMode="accept-edits" (still blocks bash) and reasoningLevel="max".
    const oldWorker = engine.task(t1.key).worker_thread_id!;
    currentMode = "accept-edits-swapped";
    await engine.swapThread({ task: t1.key, providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "test preserve" }, null);
    await engine.settled();
    const newWorker = engine.task(t1.key).worker_thread_id!;
    expect(newWorker).not.toBe(oldWorker);
    expect(await host.threads.config!(newWorker)).toEqual({
      providerId: WORKER_NEXT.providerId,
      model: WORKER_NEXT.model,
      reasoningLevel: "max",
      permissionMode: "accept-edits",
    });

    engine.cancel(t1.key, null);
    await engine.settled();

    // auto: bash is enabled and succeeds.
    currentMode = "auto";
    engine.setRoleAgent("demo", "builder", { ...WORKER, permissionMode: "auto" }, null);
    const t2 = engine.createTask({ projectId: "demo", title: "Auto", brief: "B", proofs: ["P"], pipelineId: "local-auto" }, null);
    await engine.settled();
    engine.cancel(t2.key, null);
    await engine.settled();

    expect(bashOutcomes).toEqual([
      { mode: "accept-edits", isError: true },
      { mode: "accept-edits-swapped", isError: true },
      { mode: "auto", isError: false },
    ]);
  });

  it("refuses role-agent changes by a worker holding a project task", async () => {
    harness = await openHarness({ codingTools: false });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF", pipeline: CUSTOM_PIPELINE });
    const task = engine.createTask({ projectId: "demo", title: "Active", brief: "B", proofs: ["P"] }, null);
    await engine.settled();
    const worker = engine.task(task.key).worker_thread_id!;
    expect(() => engine.setRoleAgent("demo", "reviewer", null, { threadId: worker })).toThrow(Forbidden);
  });

  it("enforces per-project concurrency limit", async () => {
    harness = await openHarness({ codingTools: false });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF", pipeline: CUSTOM_PIPELINE });

    engine.setProjectLimit("demo", 1, null);
    expect(engine.projectLimit("demo")).toBe(1);

    const t1 = engine.createTask({ projectId: "demo", title: "First", brief: "B", proofs: ["P"] }, null);
    const t2 = engine.createTask({ projectId: "demo", title: "Second", brief: "B", proofs: ["P"] }, null);
    await engine.settled();
    expect(engine.task(t1.key).phase).toBe("building");
    expect(engine.task(t2.key).phase).toBe("queued");

    // Cancelling the first task frees the slot and starts the second.
    engine.cancel(t1.key, null);
    await engine.settled();
    expect(engine.task(t2.key).phase).toBe("building");

    // Raising the limit starts a third task alongside the second.
    const t3 = engine.createTask({ projectId: "demo", title: "Third", brief: "B", proofs: ["P"] }, null);
    await engine.settled();
    expect(engine.task(t3.key).phase).toBe("queued");

    engine.setProjectLimit("demo", null, null);
    await engine.settled();
    expect(engine.task(t3.key).phase).toBe("building");
  });

  it("enforces overlap-policy (wait vs run), shared-paths exemptions, base-branch rescheduling, and starting-base reservation", async () => {
    harness = await openHarness({ codingTools: false });
    const { engine, host } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF", pipeline: CUSTOM_PIPELINE });
    git(harness.repo, "branch", "release");

    // Under "wait", overlapping scopes serialize on the same base branch.
    engine.setOverlapPolicy("demo", "wait", null);
    engine.setBaseBranch("demo", "main", null);
    const t1 = engine.createTask({ projectId: "demo", title: "A", brief: "B", proofs: ["P"], scope: ["src/index.ts"] }, null);
    const t2 = engine.createTask({ projectId: "demo", title: "B", brief: "B", proofs: ["P"], scope: ["src/index.ts"] }, null);
    const t3 = engine.createTask({ projectId: "demo", title: "C", brief: "B", proofs: ["P"], scope: ["docs/**"] }, null);
    await engine.settled();
    expect(engine.task(t1.key).phase).toBe("building");
    expect(engine.task(t2.key).phase).toBe("queued");
    expect(engine.task(t3.key).phase).toBe("building");

    // Changing base-branch to "release" immediately reschedules and starts t2 on "release" (different base than t1 on "main").
    engine.setBaseBranch("demo", "release", null);
    await engine.settled();
    expect(engine.task(t2.key).phase).toBe("building");
    expect(engine.task(t2.key).base_branch).toBe("release");

    // Exempting via shared-paths immediately lets overlapping tasks on the same base run together.
    const t4 = engine.createTask({ projectId: "demo", title: "D", brief: "B", proofs: ["P"], scope: ["src/index.ts"] }, null);
    await engine.settled();
    expect(engine.task(t4.key).phase).toBe("queued");
    engine.setSharedPaths("demo", ["src/index.ts"], null);
    await engine.settled();
    expect(engine.task(t4.key).phase).toBe("building");

    // Under "run", non-exclusive overlapping tasks run together, while exclusive tasks wait.
    for (const key of [t1.key, t2.key, t3.key, t4.key]) engine.cancel(key, null);
    await engine.settled();

    engine.setSharedPaths("demo", [], null);
    engine.setOverlapPolicy("demo", "run", null);
    const r1 = engine.createTask({ projectId: "demo", title: "R1", brief: "B", proofs: ["P"], scope: ["src/app.ts"] }, null);
    const r2 = engine.createTask({ projectId: "demo", title: "R2", brief: "B", proofs: ["P"], scope: ["src/app.ts"] }, null);
    const ex = engine.createTask({ projectId: "demo", title: "Exclusive", brief: "B", proofs: ["P"], scope: ["src/app.ts"], exclusive: true }, null);
    await engine.settled();
    expect(engine.task(r1.key).phase).toBe("building");
    expect(engine.task(r2.key).phase).toBe("building");
    expect(engine.task(ex.key).phase).toBe("queued");

    // Starting-base reservation: while a task's worktree creation is in flight on "main", changing base-branch to "release"
    // and then back to "main" does not let a second overlapping task start on "main" while the first is still starting.
    for (const key of [r1.key, r2.key, ex.key]) engine.cancel(key, null);
    await engine.settled();

    engine.setOverlapPolicy("demo", "wait", null);
    engine.setBaseBranch("demo", "main", null);
    let releaseFirstWorktree!: () => void;
    const origCreate = host.environments.createWorktree.bind(host.environments);
    let intercepted = false;
    host.environments.createWorktree = async (args) => {
      if (!intercepted) {
        intercepted = true;
        await new Promise<void>((resolve) => {
          releaseFirstWorktree = resolve;
        });
      }
      return origCreate(args);
    };

    const s1 = engine.createTask({ projectId: "demo", title: "Starting 1", brief: "B", proofs: ["P"], scope: ["src/lock.ts"] }, null);
    // Change project base while s1 is still creating its worktree on "main", then queue s2 on "main".
    engine.setBaseBranch("demo", "release", null);
    engine.setBaseBranch("demo", "main", null);
    const s2 = engine.createTask({ projectId: "demo", title: "Starting 2", brief: "B", proofs: ["P"], scope: ["src/lock.ts"] }, null);
    expect(engine.task(s2.key).phase).toBe("queued");
    releaseFirstWorktree();
    await engine.settled();
    expect(engine.task(s1.key).phase).toBe("building");
    expect(engine.task(s1.key).base_branch).toBe("main");
    expect(engine.task(s2.key).phase).toBe("queued");

    // Releasing a #starting reservation after cancellation wakes the scheduler so the next queued task starts immediately.
    engine.cancel(s1.key, null);
    engine.cancel(s2.key, null);
    await engine.settled();

    engine.setProjectLimit("demo", 1, null);
    let releaseCancelledWorktree!: () => void;
    let interceptCancel = true;
    host.environments.createWorktree = async (args) => {
      if (interceptCancel) {
        interceptCancel = false;
        await new Promise<void>((resolve) => {
          releaseCancelledWorktree = resolve;
        });
      }
      return origCreate(args);
    };

    const c1 = engine.createTask({ projectId: "demo", title: "Cancel while starting", brief: "B", proofs: ["P"] }, null);
    const c2 = engine.createTask({ projectId: "demo", title: "Waiting behind c1", brief: "B", proofs: ["P"] }, null);
    engine.cancel(c1.key, null);
    expect(engine.task(c1.key).phase).toBe("cancelled");
    expect(engine.task(c2.key).phase).toBe("queued");
    releaseCancelledWorktree();
    await engine.settled();
    expect(engine.task(c2.key).phase).toBe("building");
  });

  it("enforces protected-paths on large diffs and multibyte UTF-8 filenames, avoids gate ID collision, and refuses worker weakening", async () => {
    let checkoutPath = "";
    let attempt = 0;
    const workerBrain: Brain = (messages) => {
      const last = messages.at(-1);
      if (last?.role === "toolResult") return say("Submitted.");
      if (attempt === 0) {
        attempt += 1;
        // Write > 300 KiB to an unprotected file AND touch a protected file with spaces + multibyte UTF-8 characters.
        writeFileSync(join(checkoutPath, "big.txt"), "x".repeat(300 * 1024));
        writeFileSync(join(checkoutPath, "héllo secrets.env"), "TOKEN=1\n");
        return call("factory_submit", { summary: "Attempt 1", evidence: [{ criterion: 1, evidence: "Done" }] });
      }
      const lastText = textOf(last);
      expect(lastText).toContain("héllo secrets.env");
      return say("Acknowledged protected path failure.");
    };

    harness = await openHarness({ codingTools: false, worker: workerBrain, reviewer: passReviewBrain });
    checkoutPath = join(harness.root, "worktrees", "PIF-1");
    const { engine } = harness.factory;
    // Pipeline intentionally has a user gate item with id "protected-paths" to verify no result-ID collision.
    const collidingPipeline = {
      stages: [
        {
          id: "build",
          label: "Build",
          role: { id: "builder", ...WORKER },
          gate: [{ kind: "check" as const, id: "protected-paths", label: "Custom check", command: "true" }],
        },
      ],
    };
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF", pipeline: collidingPipeline });
    engine.setProtectedPaths("demo", { add: ["*.env", "migrations/**"] }, null);
    expect(engine.protectedPaths("demo")).toEqual(["*.env", "migrations/**"]);

    const task = engine.createTask({ projectId: "demo", title: "Touch protected", brief: "B", proofs: ["P"] }, null);
    await engine.settled();
    const now = engine.task(task.key);
    expect(now.phase).toBe("building");
    const runs = engine.store.runs(task.key);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("failed");
    const results = engine.store.results(runs[0]!.id);
    expect(results[0]).toMatchObject({ item_id: PROTECTED_PATHS_RESULT_ID, outcome: "fail" });
    expect(results[0]!.output).toContain("héllo secrets.env");

    // Clean run without touching protected files must pass BOTH __protected_paths__ AND the user gate item "protected-paths".
    harness.setWorker(submitOnceBrain("Clean commit"));
    const cleanTask = engine.createTask({ projectId: "demo", title: "Clean", brief: "B", proofs: ["P"] }, null);
    await engine.settled();
    expect(engine.task(cleanTask.key).phase).toBe("done");
    const cleanRun = engine.store.runs(cleanTask.key)[0]!;
    const cleanIds = engine.store.results(cleanRun.id).map((r) => r.item_id);
    expect(cleanIds).toEqual([PROTECTED_PATHS_RESULT_ID, "protected-paths"]);

    // Worker holding a task cannot remove or clear protected paths, though it can add one.
    expect(() => engine.setProtectedPaths("demo", { remove: ["*.env"] }, { threadId: now.worker_thread_id! })).toThrow(Forbidden);
    expect(() => engine.setProtectedPaths("demo", { clear: true }, { threadId: now.worker_thread_id! })).toThrow(Forbidden);
    expect(engine.setProtectedPaths("demo", { add: ["infra/**"] }, { threadId: now.worker_thread_id! }).protectedPaths).toEqual(["*.env", "migrations/**", "infra/**"]);
  });

  it("exposes all 12 new operations on both command and tool surfaces, including worker/builder role normalization", async () => {
    harness = await openHarness({ codingTools: false });
    const { engine, operations, host } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });

    const cmds = commands(operations, { engine, host });
    const tools = new Map(agentTools(operations, { engine, host }).map((tool) => [tool.name, tool]));

    const expectedOps = [
      "pipelines",
      "pipeline",
      "save-pipeline",
      "remove-pipeline",
      "use-pipeline",
      "base-branch",
      "limit",
      "role-agents",
      "key-prefix",
      "protected-paths",
      "shared-paths",
      "overlap-policy",
    ];
    for (const name of expectedOps) {
      expect(cmds.has(name)).toBe(true);
      expect(tools.has(`factory_${name.replace(/-/g, "_")}`)).toBe(true);
    }

    // Exercise command-line parsing (including union coercion for limit, JSON for save-pipeline, and worker->builder read normalization).
    expect((await runCommandLine(cmds, "pipelines", null)).ok).toBe(true);
    expect((await runCommandLine(cmds, "pipeline default", null)).text).toContain("default");
    expect((await runCommandLine(cmds, `save-pipeline '${JSON.stringify(CUSTOM_PIPELINE)}'`, null)).ok).toBe(true);
    expect((await runCommandLine(cmds, "use-pipeline demo custom-fast", null)).text).toContain("custom-fast");
    expect((await runCommandLine(cmds, "remove-pipeline custom-fast", null)).text).toContain("Removed custom-fast");
    expect((await runCommandLine(cmds, "limit demo 2", null)).text).toContain("at most 2");
    expect((await runCommandLine(cmds, "limit demo none", null)).text).toContain("no limit");
    expect((await runCommandLine(cmds, "overlap-policy demo wait", null)).text).toContain("(wait)");
    expect((await runCommandLine(cmds, "shared-paths demo --globs src/a.ts", null)).text).toContain("src/a.ts");
    expect((await runCommandLine(cmds, "protected-paths demo --add migrations/**", null)).text).toContain("migrations/**");
    expect((await runCommandLine(cmds, "role-agents demo worker --provider alpha --model alpha-coder-2 --permission auto", null)).text).toContain("builder: alpha alpha-coder-2 (auto permissions)");
    expect((await runCommandLine(cmds, "role-agents demo worker", null)).text).toContain("builder: alpha alpha-coder-2 (auto permissions)");
    expect((await runCommandLine(cmds, "role-agents demo builder", null)).text).toContain("builder: alpha alpha-coder-2 (auto permissions)");
    expect((await runCommandLine(cmds, "key-prefix demo TST", null)).text).toContain("TST-1");
    expect((await runCommandLine(cmds, "base-branch demo main", null)).text).toContain("main");

    // Exercise tool surface too.
    const toolRes = await tools.get("factory_pipeline")!.execute({ id: "local-auto", full: true }, { threadId: "human", signal: undefined });
    expect(toolRes.isError).toBe(false);
    expect(JSON.parse(toolRes.text).id).toBe(builtinPipeline("local-auto")!.id);
  });
});
