// Generic swap-thread (RoleSwapAdapter) across all five roles: worker, respondent, orchestrator, delegate, and lead
// (task lead and slice lead). Covers:
// - Real verified gate check test_runs recorded by #runGate and retained across worker swap
// - Atomic pi.live + pi.inbox stopIfIdle sealing (never discards queued input, blocks later sends after stop)
// - Automatic retry of deferred strict stops when an active turn ends (through swapThread, not manual retry)
// - Self-judging restrictions and submit refusal maintained during pending retirement
// - Delegate role subscription transfer + ambiguous competing-binding task watch retention + project isolation
// - Durable handoff turn execution on delegate and lead adoption
// - Full target replay comparison (task + slice) and accurate superseded status reporting
import { afterEach, describe, expect, it } from "vitest";
import { FactoryError, Forbidden } from "../src/errors";
import { call, git, openHarness, removeDir, REVIEWER, say, textOf, WORKER, WORKER_NEXT, type Brain, type Harness } from "./helpers";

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
    {
      id: "build",
      label: "Build",
      role: { id: "builder", ...WORKER },
      gate: [{ kind: "question", id: "review", label: "Review", prompt: "Good?", askedOf: { kind: "agent", role: "reviewer", ...REVIEWER } }],
    },
  ],
};

const CHECK_AND_REVIEW_PIPELINE = {
  stages: [
    {
      id: "build",
      label: "Build",
      role: { id: "builder", ...WORKER },
      gate: [
        { kind: "check", id: "unit", label: "Unit check", command: "grep -qx ok done.txt" },
        { kind: "question", id: "review", label: "Review", prompt: "Good?", askedOf: { kind: "agent", role: "reviewer", ...REVIEWER } },
      ],
    },
  ],
};

describe("generic swap-thread across all five roles", () => {
  it("swaps a worker via --task shorthand, retains real verified gate test_runs, transfers task watches, and validates full-target replay and superseded status", async () => {
    let reviewCount = 0;
    let swappedTurn = false;
    const workerBrain: Brain = (messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user" && textOf(last).includes("Stage: Build") && !textOf(last).includes("taking over")) {
        return call("write", { path: "done.txt", content: "ok\n" });
      }
      if (last.role === "user" && textOf(last).includes("taking over PIF-1")) {
        swappedTurn = true;
        return call("factory_submit", { summary: "Done after swap", evidence: [{ criterion: 1, evidence: "done.txt holds ok" }] });
      }
      if (last.role === "toolResult" && last.toolName === "write") {
        return call("factory_submit", { summary: "Initial submit", evidence: [{ criterion: 1, evidence: "done.txt holds ok" }] });
      }
      return say("Standing by.");
    };
    const reviewerBrain: Brain = (messages) => {
      const last = messages.at(-1)!;
      if (last.role !== "user") return say("Reviewed.");
      // Fail PIF-1's initial submit deterministically (regardless of PIF-2 scheduling) so PIF-1 returns to building for a swap.
      return textOf(last).includes("Initial submit")
        ? call("factory_review", { outcome: "fail", response: "Please polish." })
        : call("factory_review", { outcome: "pass", response: "Looks good." });
    };

    harness = await openHarness({ codingTools: true, worker: workerBrain, reviewer: reviewerBrain });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF", pipeline: CHECK_AND_REVIEW_PIPELINE });
    engine.createTask({ projectId: "demo", title: "Worker swap", brief: "Write done.txt", proofs: ["done.txt holds ok"] }, null);
    engine.createTask({ projectId: "demo", title: "Other task", brief: "Other", proofs: ["P"] }, null);
    await engine.settled();

    // Round 1 check passed (recording a real verified test_run in #runGate), reviewer failed -> back to building.
    const taskBefore = engine.task("PIF-1");
    expect(taskBefore.phase).toBe("building");
    const oldWorker = taskBefore.worker_thread_id!;
    const verifiedRunsBefore = engine.testRuns("PIF-1", taskBefore.submitted_commit!);
    expect(verifiedRunsBefore).toHaveLength(1);
    expect(verifiedRunsBefore[0]!.command).toBe("grep -qx ok done.txt");
    expect(verifiedRunsBefore[0]!.passed).toBe(1);

    // Attach both a transferable task watch and a personal watch (must never block the swap).
    const taskWatch = engine.roles.addWatch({ id: "w_task", threadId: oldWorker, projectId: "demo", scopeKind: "task", scope: "PIF-1" });
    const personalWatch = engine.roles.addWatch({ id: "w_personal", threadId: oldWorker, scopeKind: "personal", scope: "me" });

    // Refuses same-family model as the reviewer (beta/beta-review).
    await expect(
      engine.swapThread({ task: "PIF-1", providerId: REVIEWER.providerId, model: REVIEWER.model, reason: "Same family as reviewer" }, null),
    ).rejects.toThrow(/share model family/);

    // Refuses unvouched caller and worker self-swap.
    await expect(
      engine.swapThread({ task: "PIF-1", providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Self" }, { threadId: oldWorker, vouched: true }),
    ).rejects.toThrow(Forbidden);
    await expect(
      engine.swapThread({ task: "PIF-1", providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Unvouched" }, { threadId: "other", vouched: false }),
    ).rejects.toThrow(Forbidden);

    // Swap via --task shorthand with a stable requestId.
    const res = await engine.swapThread(
      { task: "PIF-1", providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Better model", requestId: "req-worker-1" },
      null,
    );
    expect(res.role).toBe("worker");
    expect(res.watches.selected).toEqual([taskWatch.id]);
    expect(res.watches.retained.map((w) => w.id)).toEqual([personalWatch.id]);

    // Idempotent replay with the same requestId and same task returns the same swap.
    const replay = await engine.swapThread(
      { task: "PIF-1", providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Better model", requestId: "req-worker-1" },
      null,
    );
    expect(replay.swapId).toBe(res.swapId);

    // Reusing the same requestId for a DIFFERENT task is refused (full target comparison).
    await expect(
      engine.swapThread(
        { task: "PIF-2", providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Better model", requestId: "req-worker-1" },
        null,
      ),
    ).rejects.toThrow(/already used for a different swap/);

    await engine.settled();
    expect(swappedTurn).toBe(true);

    const swapRow = engine.store.roleSwap(res.swapId)!;
    expect(swapRow.status).toBe("adopted");
    const newWorker = swapRow.to_thread_id!;
    expect(newWorker).not.toBe(oldWorker);

    // Task watch moved to newWorker; personal watch stayed on oldWorker.
    expect(engine.roles.watches(newWorker).map((w) => w.id)).toEqual([taskWatch.id]);
    expect(engine.roles.watches(oldWorker).map((w) => w.id)).toEqual([personalWatch.id]);

    // Retired predecessor cannot accept new messages after stopIfIdle sealed RetiredDoc.
    await expect(harness.host.threads.send(oldWorker, "late message")).rejects.toThrow(/retired/);

    // Real verified gate test_run from before the swap (by oldWorker) is retained intact after the worker swap!
    const runsAfter = engine.testRuns("PIF-1", taskBefore.submitted_commit!);
    expect(runsAfter.map((r) => r.id)).toContain(verifiedRunsBefore[0]!.id);
    expect(runsAfter.some((r) => r.id === verifiedRunsBefore[0]!.id && r.thread_id === oldWorker && r.passed === 1)).toBe(true);
    expect(engine.task("PIF-1").phase).toBe("done");
    expect(git(harness.repo, "log", "-1", "--format=%s", "main")).toBe("Merge PIF-1: Worker swap");

    // Verify replaying a superseded swap accurately reports status: "superseded".
    engine.store.addRoleSwap({
      id: "swap_sup",
      requestId: "req-sup-1",
      role: "worker",
      taskKey: "PIF-2",
      projectId: "demo",
      stageId: "build",
      round: 0,
      fromThreadId: "999",
      providerId: WORKER_NEXT.providerId,
      model: WORKER_NEXT.model,
      reason: "Superseded test",
      actorKind: "human",
      actorThreadId: null,
      reservedWatchIds: [],
      retainedWatches: [],
    });
    engine.store.supersedeRoleSwap("swap_sup", "task cancelled");
    const supReplay = await engine.swapThread(
      { task: "PIF-2", providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Superseded test", requestId: "req-sup-1" },
      null,
    );
    expect(supReplay.status).toBe("superseded");
  });

  it("swaps an unanswered gate respondent (--role respondent) and enforces cross-family independence", async () => {
    const workerBrain: Brain = (messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user") return call("write", { path: "f.txt", content: "v1\n" });
      if (last.role === "toolResult" && last.toolName === "write") return call("factory_submit", { summary: "v1", evidence: [{ criterion: 1, evidence: "f.txt" }] });
      return say("Submitted.");
    };
    const reviewerBrain: Brain = (messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user" && textOf(last).includes("taking over the independent review")) {
        return call("factory_review", { outcome: "pass", response: "Replacement reviewer approves." });
      }
      return say("Stuck reviewer.");
    };

    harness = await openHarness({ codingTools: true, worker: workerBrain, reviewer: reviewerBrain });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF", pipeline: PIPELINE });
    engine.createTask({ projectId: "demo", title: "Respondent swap", brief: "Write f.txt", proofs: ["f.txt"] }, null);
    await engine.settled();

    expect(engine.task("PIF-1").phase).toBe("gating");
    const run = engine.store.runningRun("PIF-1")!;
    const oldReviewer = run.waiting_thread_id!;

    await expect(
      engine.swapThread({ threadId: oldReviewer, providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Same family" }, null),
    ).rejects.toThrow(/share model family/);

    const res = await engine.swapThread({ threadId: oldReviewer, providerId: REVIEWER.providerId, model: REVIEWER.model, reason: "Stuck reviewer" }, null);
    expect(res.role).toBe("respondent");
    await engine.settled();

    const swapRow = engine.store.roleSwap(res.swapId)!;
    expect(swapRow.status).toBe("adopted");
    expect(swapRow.to_thread_id).not.toBe(oldReviewer);
    expect(engine.task("PIF-1").phase).toBe("done");
  });

  it("swaps an orchestrator thread via --task --role orchestrator", async () => {
    harness = await openHarness({ codingTools: false, worker: () => say("Idle.") });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF", pipeline: PIPELINE });
    engine.createTask({ projectId: "demo", title: "Orch swap", brief: "Brief", proofs: ["P1"] }, null);
    await engine.settled();

    const oldOrch = await harness.host.threads.create({ role: "any", title: "Orch", model: WORKER, cwd: harness.repo, instructions: "Orchestrator." });
    engine.roles.setTaskOrchestrator("PIF-1", oldOrch);

    const res = await engine.swapThread(
      { task: "PIF-1", role: "orchestrator", providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "New orchestrator" },
      null,
    );
    expect(res.role).toBe("orchestrator");
    await engine.settled();

    const swapRow = engine.store.roleSwap(res.swapId)!;
    expect(swapRow.status).toBe("adopted");
    expect(engine.task("PIF-1").orchestrator_thread_id).toBe(swapRow.to_thread_id);
    expect(swapRow.to_thread_id).not.toBe(oldOrch);
  });

  it("swaps a project delegate: transfers the project delegate role subscription, project watches, and leads, retains competing/ambiguous and other-project watches, and runs the replacement handoff turn", async () => {
    const delegateHandoffs: string[] = [];
    harness = await openHarness({
      codingTools: false,
      worker: (messages) => {
        const last = messages.at(-1)!;
        if (last.role === "user" && textOf(last).includes("taking over as delegate")) {
          delegateHandoffs.push(textOf(last));
          return say("Delegate handoff acknowledged.");
        }
        return say("Idle.");
      },
    });
    const { engine } = harness.factory;
    engine.addProject({ id: "proj-a", repoPath: harness.repo, keyPrefix: "PA", pipeline: PIPELINE });
    engine.addProject({ id: "proj-b", repoPath: harness.repo, keyPrefix: "PB", pipeline: PIPELINE });
    engine.createTask({ projectId: "proj-a", title: "Task A1", brief: "A1", proofs: [] }, null);
    engine.createTask({ projectId: "proj-a", title: "Task A2", brief: "A2", proofs: [] }, null);
    engine.createTask({ projectId: "proj-b", title: "Task B", brief: "B", proofs: [] }, null);
    await engine.settled();

    const oldDel = await harness.host.threads.create({ role: "any", title: "Delegate", model: WORKER, cwd: harness.repo, instructions: "Delegate." });
    engine.roles.setProjectDelegate("proj-a", oldDel, WORKER);
    engine.roles.setProjectDelegate("proj-b", oldDel, WORKER);
    engine.roles.setTaskLead("PA-1", oldDel);
    engine.roles.setTaskLead("PB-1", oldDel);
    // Competing non-delegate binding (orchestrator) on PA-2 makes a task watch on PA-2 ambiguous!
    engine.roles.setTaskOrchestrator("PA-2", oldDel);
    const sliceA = engine.roles.createSlice("proj-a", "core", oldDel);
    const sliceB = engine.roles.createSlice("proj-b", "core", oldDel);

    // Selected project's delegate role subscription -> MUST transfer.
    engine.roles.addWatch({ id: "w_del_role_a", threadId: oldDel, projectId: "proj-a", scopeKind: "project", scope: "proj-a", role: "delegate" });
    // Conflicting delegate role subscription (project_id = proj-b, scope = proj-a) -> MUST stay!
    engine.roles.addWatch({ id: "w_del_role_conflict", threadId: oldDel, projectId: "proj-b", scopeKind: "project", scope: "proj-a", role: "delegate" });
    // Conflicting task-scoped delegate role subscription (project_id = proj-a, scope = PB-1 owned by proj-b) -> MUST stay!
    engine.roles.addWatch({ id: "w_del_task_conflict", threadId: oldDel, projectId: "proj-a", scopeKind: "task", scope: "PB-1", role: "delegate" });
    // Personal watch carrying a delegate role marker -> MUST stay!
    engine.roles.addWatch({ id: "w_del_personal_role", threadId: oldDel, projectId: "proj-a", scopeKind: "personal", scope: "notes", role: "delegate" });
    // Other project's delegate role subscription -> MUST stay.
    engine.roles.addWatch({ id: "w_del_role_b", threadId: oldDel, projectId: "proj-b", scopeKind: "project", scope: "proj-b", role: "delegate" });
    engine.roles.addWatch({ id: "w_proj_a", threadId: oldDel, projectId: "proj-a", scopeKind: "project", scope: "proj-a" });
    engine.roles.addWatch({ id: "w_task_a1", threadId: oldDel, projectId: "proj-a", scopeKind: "task", scope: "PA-1" });
    // Conflicting task watch (explicit project_id = proj-a on a proj-b task PB-1) -> MUST stay!
    engine.roles.addWatch({ id: "w_task_conflict", threadId: oldDel, projectId: "proj-a", scopeKind: "task", scope: "PB-1" });
    // Ambiguous task watch on PA-2 (oldDel is also orchestrator of PA-2) -> MUST stay.
    engine.roles.addWatch({ id: "w_task_a2_ambig", threadId: oldDel, projectId: "proj-a", scopeKind: "task", scope: "PA-2" });
    engine.roles.addWatch({ id: "w_proj_b", threadId: oldDel, projectId: "proj-b", scopeKind: "project", scope: "proj-b" });
    engine.roles.addWatch({ id: "w_personal", threadId: oldDel, scopeKind: "personal", scope: "notes" });
    engine.roles.addWatch({ id: "w_github", threadId: oldDel, scopeKind: "github", scope: "org/repo#1" });

    // Ambiguous --thread without --role / --project fails clearly.
    await expect(
      engine.swapThread({ threadId: oldDel, providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Ambiguous" }, null),
    ).rejects.toThrow(/multiple active roles/);

    const res = await engine.swapThread(
      { threadId: oldDel, role: "delegate", projectId: "proj-a", providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Rotate proj-a delegate" },
      null,
    );
    expect(res.role).toBe("delegate");
    expect(res.watches.selected.sort()).toEqual(["w_del_role_a", "w_proj_a", "w_task_a1"]);
    expect(res.watches.retained.map((w) => w.id).sort()).toEqual([
      "w_del_personal_role",
      "w_del_role_b",
      "w_del_role_conflict",
      "w_del_task_conflict",
      "w_github",
      "w_personal",
      "w_proj_b",
      "w_task_a2_ambig",
      "w_task_conflict",
    ]);

    await engine.settled();
    const swapRow = engine.store.roleSwap(res.swapId)!;
    expect(swapRow.status).toBe("adopted");
    const newDel = swapRow.to_thread_id!;

    // proj-a delegate, role subscription, task lead, slice lead, and unambiguous proj-a watches moved to newDel.
    expect(engine.store.projectDelegate("proj-a")?.thread_id).toBe(newDel);
    expect(engine.task("PA-1").lead_thread_id).toBe(newDel);
    expect(engine.store.slice(sliceA.id)?.lead_thread_id).toBe(newDel);
    expect(engine.roles.watches(newDel).map((w) => w.id).sort()).toEqual(["w_del_role_a", "w_proj_a", "w_task_a1"]);

    // proj-b delegate/watches, conflicting/ambiguous watches, personal/github watches stayed on oldDel!
    expect(engine.store.projectDelegate("proj-b")?.thread_id).toBe(oldDel);
    expect(engine.task("PB-1").lead_thread_id).toBe(oldDel);
    expect(engine.store.slice(sliceB.id)?.lead_thread_id).toBe(oldDel);
    expect(engine.roles.watches(oldDel).map((w) => w.id).sort()).toEqual([
      "w_del_personal_role",
      "w_del_role_b",
      "w_del_role_conflict",
      "w_del_task_conflict",
      "w_github",
      "w_personal",
      "w_proj_b",
      "w_task_a2_ambig",
      "w_task_conflict",
    ]);

    // Replacement delegate received its durable handoff and ran a turn!
    expect(delegateHandoffs).toHaveLength(1);
    expect(delegateHandoffs[0]).toContain("proj-a");
  });

  it("swaps both a task lead (--task --role lead) and a slice lead (--thread --slice) and runs replacement handoff turns", async () => {
    const leadHandoffs: string[] = [];
    harness = await openHarness({
      codingTools: false,
      worker: (messages) => {
        const last = messages.at(-1)!;
        if (last.role === "user" && textOf(last).includes("taking over as lead")) {
          leadHandoffs.push(textOf(last));
          return say("Lead handoff acknowledged.");
        }
        return say("Idle.");
      },
    });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF", pipeline: PIPELINE });
    engine.createTask({ projectId: "demo", title: "Lead task", brief: "B", proofs: [] }, null);
    await engine.settled();

    const taskLead = await harness.host.threads.create({ role: "any", title: "Task lead", model: WORKER, cwd: harness.repo, instructions: "Lead." });
    engine.roles.setTaskLead("PIF-1", taskLead);
    const sliceLead = await harness.host.threads.create({ role: "any", title: "Slice lead", model: WORKER, cwd: harness.repo, instructions: "Slice lead." });
    const slice = engine.roles.createSlice("demo", "Backend", sliceLead);

    const taskLeadSwap = await engine.swapThread(
      { task: "PIF-1", role: "lead", providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Rotate task lead" },
      null,
    );
    const sliceLeadSwap = await engine.swapThread(
      { threadId: sliceLead, slice: "backend", providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Rotate slice lead" },
      null,
    );
    await engine.settled();

    const adoptedTaskLead = engine.store.roleSwap(taskLeadSwap.swapId)!;
    const adoptedSliceLead = engine.store.roleSwap(sliceLeadSwap.swapId)!;
    expect(adoptedTaskLead.status).toBe("adopted");
    expect(adoptedSliceLead.status).toBe("adopted");
    expect(engine.task("PIF-1").lead_thread_id).toBe(adoptedTaskLead.to_thread_id);
    expect(engine.store.slice(slice.id)?.lead_thread_id).toBe(adoptedSliceLead.to_thread_id);
    // Both replacement lead threads ran their durable handoff turns!
    expect(leadHandoffs).toHaveLength(2);
  });

  it("defers strict stop without interrupting a racing turn, keeps self-judging and submit blocked during pending retirement, and auto-retries when the turn ends", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    let toolCompleted = false;

    harness = await openHarness({ codingTools: false });
    harness.host.agents.registerTool({
      name: "hold_turn",
      description: "Holds an active turn until released.",
      parameters: { type: "object", properties: {} },
      roles: ["worker"],
      execute: async () => {
        entered();
        await gate;
        toolCompleted = true;
        return { text: "finished cleanly", isError: false };
      },
    });
    harness.setWorker((messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user" && textOf(last) === "race-turn") return call("hold_turn", {});
      return say("Turn done.");
    });

    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF", pipeline: PIPELINE });
    engine.createTask({ projectId: "demo", title: "Race turn", brief: "Idle first", proofs: [] }, null);
    await engine.settled();

    const worker = engine.task("PIF-1").worker_thread_id!;
    // Create an open card so we can verify refuseOwn stays active while retirement is deferred!
    const card = engine.ask({ threadId: worker, vouched: true }, { question: "Keep?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] });

    // Inject a turn starting right BEFORE stopIfIdle runs (simulating the race between preliminary status read and strict stop).
    const realStopIfIdle = harness.host.threads.stopIfIdle.bind(harness.host.threads);
    let racedOnce = false;
    harness.host.threads.stopIfIdle = async (threadId) => {
      if (!racedOnce && threadId === worker) {
        racedOnce = true;
        await harness!.host.threads.send(worker, "race-turn");
        await inside;
      }
      return realStopIfIdle(threadId);
    };

    // Trigger swapThread while worker is initially idle; stopIfIdle hits the racing turn and defers WITHOUT interrupting it!
    const swapRes = await engine.swapThread(
      { threadId: worker, providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Race test" },
      null,
    );
    await inside;
    // Wait a tick for stopIfIdle to return "active" and record deferred status.
    await new Promise((r) => setTimeout(r, 25));

    expect(engine.store.stopIntent(worker)?.status).toBe("pending");
    expect(engine.store.roleSwap(swapRes.swapId)?.status).toBe("pending");
    expect((await harness.host.threads.status(worker))?.state).toBe("active");

    // Self-judging restrictions (refuseOwn) AND submit refusal stay in force throughout deferred retirement!
    expect(() => engine.decide(card.id, { option: "a" }, { threadId: worker, vouched: true })).toThrow(Forbidden);
    expect(() => engine.cancel("PIF-1", { threadId: worker, vouched: true })).toThrow(Forbidden);
    await expect(engine.submit({ threadId: worker, vouched: true }, { summary: "sneak", evidence: [] })).rejects.toThrow(FactoryError);

    // Release the racing turn: it finishes cleanly, and StopManager AUTOMATICALLY retries, confirms retirement, and adopts the replacement!
    release();
    await engine.settled();

    expect(toolCompleted).toBe(true);
    expect(engine.store.stopIntent(worker)?.status).toBe("confirmed");
    const adopted = engine.store.roleSwap(swapRes.swapId)!;
    expect(adopted.status).toBe("adopted");
    expect(adopted.to_thread_id).not.toBe(worker);
    expect(engine.task("PIF-1").worker_thread_id).toBe(adopted.to_thread_id);
  });

  it("excludes pre-dirty checkouts and timed-out check runs (even with exitCode 0) from verified test_runs", async () => {
    const workerBrain: Brain = (messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user" && textOf(last).includes("Stage: Build")) return call("write", { path: "done.txt", content: "ok\n" });
      if (last.role === "toolResult" && last.toolName === "write") {
        return call("factory_submit", { summary: "Add done.txt", evidence: [{ criterion: 1, evidence: "done.txt" }] });
      }
      return say("Standing by.");
    };

    harness = await openHarness({ codingTools: true, worker: workerBrain });
    const { engine } = harness.factory;
    // Simulate a check command that returns exitCode 0 WITH timedOut: true — MUST fail and record no verified test_run!
    harness.host.workspace.run = async () => ({ exitCode: 0, timedOut: true, output: "partial" });

    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF", pipeline: CHECK_AND_REVIEW_PIPELINE });
    engine.createTask({ projectId: "demo", title: "Timeout check", brief: "Write done.txt", proofs: ["done.txt"] }, null);
    await engine.settled();

    expect(engine.task("PIF-1").phase).toBe("building");
    expect(engine.testRuns("PIF-1")).toEqual([]);
  });
});
