// End-to-end and unit tests for Phase 6: free-text tickets, shaping orchestrator, optional shaping review,
// multi-task goals with child dependencies, plan-verify wakeup, cascading cancel, and task lifecycle controls.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dependencyCycle, pickReadyTasks } from "../src/engine/scheduler";
import { FactoryError, Forbidden } from "../src/errors";
import { call, openHarness, removeDir, REVIEWER, say, textOf, WORKER, type Brain, type Harness } from "./helpers";

let harness: Harness | null = null;
afterEach(async () => {
  if (harness !== null) {
    await harness.close();
    removeDir(harness.root);
    harness = null;
  }
});

const passReviewBrain: Brain = (messages) => {
  const last = messages.at(-1);
  if (last?.role === "toolResult") return say("Done.");
  return call("factory_review", { outcome: "pass", response: "Looks good." });
};

function configureShapingAndRoles(h: Harness, projectId: string): void {
  const { engine } = h.factory;
  engine.setRoleAgent(projectId, "builder", WORKER, null);
  engine.setRoleAgent(projectId, "planner", WORKER, null);
  engine.setRoleAgent(projectId, "reviewer", REVIEWER, null);
  engine.setShapingAgent(projectId, "orchestrator", WORKER, null);
  engine.setShapingAgent(projectId, "reviewer", REVIEWER, null);
}

describe("tickets, shaping orchestrator, multi-task goals, and lifecycle controls", () => {
  it("shapes a free-text ticket with clarifying card into a single structured task and runs it to done", async () => {
    let askedClarification = false;
    const brain: Brain = (messages) => {
      const last = messages.at(-1);
      if (last?.role === "toolResult") return say("Waiting.");
      const prompt = textOf(last);
      if (prompt.includes("Ticket PIF-1") && !askedClarification) {
        askedClarification = true;
        return call("factory_ask", {
          question: "Should the endpoint return JSON or plain text?",
          options: [
            { id: "json", label: "Return JSON" },
            { id: "text", label: "Return plain text" },
          ],
        });
      }
      if (prompt.includes("Return JSON")) {
        return call("factory_shape_task", {
          title: "Add JSON health endpoint",
          brief: "Add GET /health returning JSON status.",
          proofs: ["GET /health returns 200 with JSON body."],
          pipelineId: "local-auto",
          scope: ["src/health.ts"],
        });
      }
      if (prompt.includes("Add JSON health endpoint")) {
        return call("factory_submit", {
          summary: "Implemented JSON health endpoint",
          evidence: [{ criterion: 1, evidence: "GET /health returns 200 JSON" }],
        });
      }
      return say("Idle.");
    };

    harness = await openHarness({ codingTools: false, worker: brain, reviewer: passReviewBrain });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    configureShapingAndRoles(harness, "demo");

    // Verify shaping-agents read/set/clear works cleanly.
    expect(engine.shapingAgents("demo")).toEqual({
      projectId: "demo",
      orchestrator: WORKER,
      reviewer: REVIEWER,
    });

    const ticket = engine.createTicket(
      { projectId: "demo", request: "Add a health endpoint to the server" },
      null,
    );
    expect(ticket.phase).toBe("shaping");
    expect(ticket.request).toBe("Add a health endpoint to the server");

    await engine.settled();
    expect(engine.task(ticket.key).phase).toBe("shaping");
    expect(engine.task(ticket.key).orchestrator_thread_id).not.toBeNull();

    // Clarifying card opened by the shaping orchestrator.
    const cards = engine.cards({ taskKey: ticket.key, status: "open" });
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("JSON or plain text");

    // Answer the clarifying card -> orchestrator shapes the ticket -> task runs and merges to done.
    engine.decide(cards[0]!.id, { option: "json", note: "Include uptime field." }, null);
    await engine.settled();

    const finished = engine.task(ticket.key);
    expect(finished.phase).toBe("done");
    expect(finished.title).toBe("Add JSON health endpoint");
    expect(finished.shaped_kind).toBe("single");
    expect(finished.merged_commit).not.toBeNull();
  });

  it("runs optional cross-family shaping review with revision loop before queueing", async () => {
    let shapeRound = 0;
    let reviewRound = 0;

    const workerBrain: Brain = (messages) => {
      const last = messages.at(-1);
      if (last?.role === "toolResult") return say("Done.");
      const prompt = textOf(last);
      if (prompt.includes("Ticket PIF-1") || prompt.includes("requested changes")) {
        shapeRound += 1;
        return call("factory_shape_task", {
          title: shapeRound === 1 ? "Vague title" : "Add login rate limit",
          brief: shapeRound === 1 ? "Limit logins." : "Add 5 req/min rate limit to POST /login.",
          proofs: [shapeRound === 1 ? "Works" : "POST /login returns 429 after 5 requests per minute."],
          pipelineId: "local-auto",
        });
      }
      if (prompt.includes("Add login rate limit")) {
        return call("factory_submit", {
          summary: "Implemented rate limit",
          evidence: [{ criterion: 1, evidence: "Verified 429 after 5 requests" }],
        });
      }
      return say("Idle.");
    };

    const reviewerBrain: Brain = (messages) => {
      const last = messages.at(-1);
      if (last?.role === "toolResult") return say("Done.");
      const prompt = textOf(last);
      if (prompt.includes("Shaping review of ticket PIF-1")) {
        reviewRound += 1;
        if (reviewRound === 1) {
          return call("factory_review", {
            outcome: "fail",
            response: "Specify the exact rate limit threshold and status code.",
          });
        }
        return call("factory_review", {
          outcome: "pass",
          response: "Criteria are concrete and testable.",
        });
      }
      return call("factory_review", { outcome: "pass", response: "Implementation passes." });
    };

    harness = await openHarness({ codingTools: false, worker: workerBrain, reviewer: reviewerBrain });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    configureShapingAndRoles(harness, "demo");

    const ticket = engine.createTicket(
      { projectId: "demo", request: "Rate limit login requests", review: true },
      null,
    );
    await engine.settled();

    expect(shapeRound).toBe(2);
    expect(reviewRound).toBe(2);
    const done = engine.task(ticket.key);
    expect(done.phase).toBe("done");
    expect(done.title).toBe("Add login rate limit");
  });

  it("runs end-to-end: create-ticket -> multi-task goal with dependsOn -> child execution & merge -> goal verification -> done", async () => {
    const startedOrder: string[] = [];

    const brain: Brain = (messages) => {
      const last = messages.at(-1);
      if (last?.role === "toolResult") return say("Done.");
      const prompt = textOf(last);

      // Shaping orchestrator decomposes ticket into 2 dependent child tasks.
      if (prompt.includes("Ticket PIF-1")) {
        return call("factory_propose_tasks", {
          title: "Roll out user profiles",
          brief: "Add profile schema and profile API endpoint.",
          proofs: ["Both schema and API child tasks are merged and verified."],
          tasks: [
            {
              title: "Add profile schema",
              brief: "Create profiles table.",
              proofs: ["Profiles migration exists."],
              pipelineId: "local-auto",
              scope: ["src/schema.ts"],
            },
            {
              title: "Add profile API",
              brief: "Expose GET /profiles.",
              proofs: ["GET /profiles returns profiles."],
              dependsOn: [1],
              pipelineId: "local-auto",
              scope: ["src/api.ts"],
            },
          ],
        });
      }

      // Goal verifier stage (woken automatically after both children finish)
      if (prompt.includes("Verify goal") && prompt.includes("Completed child tasks")) {
        startedOrder.push("goal-verify");
        return call("factory_submit", {
          summary: "Verified full profile rollout",
          evidence: [{ criterion: 1, evidence: "Both child tasks merged cleanly into main." }],
        });
      }

      // Child 1 worker
      if (prompt.includes("Add profile schema")) {
        startedOrder.push("child-1");
        return call("factory_submit", {
          summary: "Added profile schema",
          evidence: [{ criterion: 1, evidence: "Migration created" }],
        });
      }

      // Child 2 worker (must only start after child 1 is done)
      if (prompt.includes("Add profile API")) {
        startedOrder.push("child-2");
        return call("factory_submit", {
          summary: "Added profile API",
          evidence: [{ criterion: 1, evidence: "Endpoint verified" }],
        });
      }

      return say("Idle.");
    };

    harness = await openHarness({ codingTools: false, worker: brain, reviewer: passReviewBrain });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    configureShapingAndRoles(harness, "demo");

    const ticket = engine.createTicket(
      { projectId: "demo", request: "Build user profiles with database schema and API" },
      null,
    );
    await engine.settled();

    // Verify strict execution order: child-1 -> child-2 -> goal-verify
    expect(startedOrder).toEqual(["child-1", "child-2", "goal-verify"]);

    // Verify both children are done and merged locally.
    const detail = await engine.describe(ticket.key);
    expect(detail.task.pipeline_id).toBe("plan-verify");
    expect(detail.task.shaped_kind).toBe("goal");
    expect(detail.children).toHaveLength(2);
    expect(detail.children[0]!.phase).toBe("done");
    expect(detail.children[0]!.merged_commit).not.toBeNull();
    expect(detail.children[1]!.phase).toBe("done");
    expect(detail.children[1]!.merged_commit).not.toBeNull();
    expect(JSON.parse(detail.children[1]!.depends_on_json)).toEqual([detail.children[0]!.key]);

    // Goal is now in gating awaiting human "Goal met" confirmation.
    expect(detail.task.phase).toBe("gating");
    const goalCards = engine.cards({ taskKey: ticket.key, status: "open" });
    expect(goalCards).toHaveLength(1);
    expect(goalCards[0]!.question).toContain("Goal met");

    engine.decide(goalCards[0]!.id, { option: "pass" }, null);
    await engine.settled();
    expect(engine.task(ticket.key).phase).toBe("done");
  });

  it("supports cascading cancel on goals, start-task, amend, pause/resume, and priority scheduling", async () => {
    const idleBrain: Brain = () => say("Standing by.");
    harness = await openHarness({ codingTools: false, worker: idleBrain, reviewer: passReviewBrain });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    configureShapingAndRoles(harness, "demo");
    engine.setProjectLimit("demo", 1, null);

    // 1. Drafting + start-task
    const draft = engine.createTask(
      { projectId: "demo", title: "Draft task", brief: "Initial brief", proofs: ["Initial criterion"], pipelineId: "local-auto", start: false },
      null,
    );
    expect(draft.phase).toBe("drafting");
    expect(() => engine.startTask(draft.key, null)).not.toThrow();
    await engine.settled();
    expect(engine.task(draft.key).phase).toBe("building");

    // 2. Amend updates brief/criteria on an active task without resetting stage or checkout, retires old worker,
    // bumps round so old worker cannot submit, and refuses self-amend.
    const activeWorker = engine.task(draft.key).worker_thread_id!;
    const checkoutBefore = engine.task(draft.key).checkout_path;
    const roundBefore = engine.task(draft.key).round;
    expect(() =>
      engine.amend(draft.key, { brief: "Self edit" }, { threadId: activeWorker, vouched: true }),
    ).toThrow(Forbidden);
    const amended = engine.amend(
      draft.key,
      { brief: "Updated brief", proofs: ["Updated criterion 1", "Updated criterion 2"] },
      null,
    );
    expect(amended.brief).toBe("Updated brief");
    expect(JSON.parse(amended.proofs_json)).toEqual(["Updated criterion 1", "Updated criterion 2"]);
    expect(amended.phase).toBe("building");
    expect(amended.checkout_path).toBe(checkoutBefore);
    expect(amended.round).toBe(roundBefore + 1);
    expect(engine.store.amendments(draft.key)).toHaveLength(1);
    await engine.settled();
    const freshWorker = engine.task(draft.key).worker_thread_id!;
    expect(freshWorker).not.toBe(activeWorker);
    await expect(
      engine.submit({ threadId: activeWorker, vouched: true }, { summary: "Stale submit", evidence: [] }),
    ).rejects.toThrow(Forbidden);
    expect(() => engine.pause(draft.key, { threadId: freshWorker, vouched: true })).toThrow(Forbidden);

    // 3. Priority scheduling + pause/resume
    const low = engine.createTask(
      { projectId: "demo", title: "Low priority", brief: "B", proofs: ["P"], pipelineId: "local-auto", priority: 1 },
      null,
    );
    const high = engine.createTask(
      { projectId: "demo", title: "High priority", brief: "B", proofs: ["P"], pipelineId: "local-auto", priority: 10 },
      null,
    );
    // Both queued behind `draft` (limit=1). Pause `high`, then cancel `draft`.
    engine.pause(high.key, null);
    expect(engine.task(high.key).paused).toBe(1);

    // Cancel `draft` -> `high` is paused so `low` starts instead!
    engine.cancel(draft.key, null);
    await engine.settled();
    expect(engine.task(low.key).phase).toBe("building");
    expect(engine.task(high.key).phase).toBe("queued");

    // Resume `high` and cancel `low` -> `high` starts!
    engine.resume(high.key, null);
    expect(engine.task(high.key).paused).toBe(0);
    engine.cancel(low.key, null);
    await engine.settled();
    expect(engine.task(high.key).phase).toBe("building");

    // Raise priority on a queued task and verify setPriority updates it.
    const bumped = engine.createTask(
      { projectId: "demo", title: "Will bump", brief: "B", proofs: ["P"], pipelineId: "local-auto" },
      null,
    );
    expect(engine.setPriority(bumped.key, 50, null).priority).toBe(50);

    // Cancel active tasks to free slot for goal cancel test.
    engine.cancel(high.key, null);
    engine.cancel(bumped.key, null);

    // 4. Cascading cancel on a goal cancels unfinished child tasks cleanly.
    const goal = engine.createTask(
      { projectId: "demo", title: "Parent goal", brief: "G", proofs: ["Done"], pipelineId: "plan-verify" },
      null,
    );
    await engine.settled();
    const c1 = engine.createTask(
      { projectId: "demo", title: "Child A", brief: "A", proofs: ["A"], pipelineId: "local-auto", parentKey: goal.key },
      null,
    );
    const c2 = engine.createTask(
      { projectId: "demo", title: "Child B", brief: "B", proofs: ["B"], pipelineId: "local-auto", parentKey: goal.key, dependsOn: [c1.key] },
      null,
    );
    // Dependency cycle check: creating a task depending on its own open parent goal is refused.
    expect(() =>
      engine.createTask(
        { projectId: "demo", title: "Cyclic child", brief: "C", proofs: ["C"], pipelineId: "local-auto", parentKey: goal.key, dependsOn: [goal.key] },
        null,
      ),
    ).toThrow(FactoryError);

    engine.cancel(goal.key, null);
    await engine.settled();
    expect(engine.task(goal.key).phase).toBe("cancelled");
    expect(engine.task(c1.key).phase).toBe("cancelled");
    expect(engine.task(c2.key).phase).toBe("cancelled");
  });

  it("enforces dependency, pause, priority, exclusive, and overlap rules in the pure scheduler", () => {
    const phases = new Map([
      ["A", "building" as const],
      ["B", "queued" as const],
      ["C", "queued" as const],
      ["D", "queued" as const],
      ["DONE", "done" as const],
    ]);

    const picked = pickReadyTasks({
      queued: [
        { key: "B", projectId: "p", seq: 2, priority: 100, dependsOn: ["A"], scope: [], base: "", exclusive: false },
        { key: "C", projectId: "p", seq: 3, priority: 5, dependsOn: ["DONE"], paused: true, scope: [], base: "", exclusive: false },
        { key: "D", projectId: "p", seq: 4, priority: 1, dependsOn: ["DONE"], scope: ["src/x.ts"], base: "", exclusive: false },
      ],
      inFlight: [],
      taskPhases: phases,
      globalLimit: 4,
      projectLimit: () => 4,
      sharedPaths: () => [],
      overlapPolicy: () => "run",
    });
    expect(picked.map((t) => t.key)).toEqual(["D"]);

    // Cycle detection across dependsOn and parent goal edges.
    expect(
      dependencyCycle(
        [
          { key: "G", dependsOn: [], phase: "building" },
          { key: "C1", dependsOn: ["G"], parentKey: "G", phase: "queued" },
        ],
        ["C1"],
      ),
    ).toEqual(["C1", "G", "C1"]);
  });

  it("wires unblocks dependencies/notices, persists regresses rework links, enforces orchestrator refuseOwn, and blocks children during shaping", async () => {
    const idleBrain: Brain = () => say("Standing by.");
    harness = await openHarness({ codingTools: false, worker: idleBrain, reviewer: idleBrain });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    configureShapingAndRoles(harness, "demo");
    engine.usePipeline("demo", "plan-verify", null);

    const prior = engine.createTask(
      { projectId: "demo", title: "Prior feature", brief: "Shipped", proofs: ["Works"], pipelineId: "local-auto" },
      null,
    );
    const blocked = engine.createTask(
      { projectId: "demo", title: "Blocked task", brief: "Waiting", proofs: ["Works"], pipelineId: "local-auto" },
      null,
    );
    await engine.settled();

    // Finding 8: unblocks permits the blocked task's own worker, lead, delegate, or person; refuses unrelated agent.
    const blockedWorker = engine.task(blocked.key).worker_thread_id!;
    expect(() =>
      engine.createTicket(
        { projectId: "demo", request: "Unrelated unblock", unblocks: [blocked.key] },
        { threadId: "unrelated-thread", vouched: true },
      ),
    ).toThrow(Forbidden);

    const ticket = engine.createTicket(
      { projectId: "demo", request: "Fix regression and unblock", unblocks: [blocked.key], regresses: [prior.key], review: true },
      { threadId: blockedWorker, vouched: true },
    );
    await engine.settled();

    // Finding 1: target gained dependency on ticket and received notice.
    expect(JSON.parse(engine.task(blocked.key).depends_on_json)).toContain(ticket.key);
    expect(engine.store.events(blocked.key).some((e) => e.kind === "unblocks_linked")).toBe(true);

    // Finding 2: named rework link persisted and exposed in describe().
    const ticketDetail = await engine.describe(ticket.key);
    const priorDetail = await engine.describe(prior.key);
    expect(ticketDetail.reworkLinks.map((r) => r.regresses_key)).toEqual([prior.key]);
    expect(priorDetail.regressions.map((r) => r.task_key)).toEqual([ticket.key]);

    // Finding 14: ticket with plan-verify project default cannot accept children while shaping.
    expect(() =>
      engine.createTask(
        { projectId: "demo", title: "Premature child", brief: "B", proofs: ["P"], pipelineId: "local-auto", parentKey: ticket.key },
        null,
      ),
    ).toThrow(FactoryError);

    // Finding 10: shaping orchestrator is treated as holder by refuseOwn/refuseLoosening.
    const orchThread = engine.task(ticket.key).orchestrator_thread_id!;
    expect(() => engine.setCheck("demo", "lint", "true", { threadId: orchThread, vouched: true })).toThrow(Forbidden);

    // Finding 10 (round 2): clarification card opened before orchestrator swap routes its answer to the replacement.
    const clarifyCard = engine.ask(
      { threadId: orchThread, vouched: true },
      { question: "Keep legacy format?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] },
    );

    // Finding 12: swapped shaping orchestrator keeps orchestrator role/link and can shape the ticket.
    const swap = await engine.swapThread(
      { task: ticket.key, role: "orchestrator", providerId: WORKER.providerId, model: "alpha-coder-3", reason: "Swap shaping orchestrator" },
      null,
    );
    await engine.settled();
    const swappedOrch = engine.task(ticket.key).orchestrator_thread_id!;
    expect(swappedOrch).not.toBe(orchThread);
    expect(swap.role).toBe("orchestrator");
    expect(engine.store.threadLink(swappedOrch)?.kind).toBe("orchestrator");
    // Replacement received the shaping request context in its handoff.
    const handoffEffect = engine.store.effects(ticket.key).find((e) => e.kind === "message" && e.thread_id === swappedOrch);
    expect(handoffEffect?.body).toContain("Fix regression and unblock");

    // Answering the pre-swap clarification card delivers to the replacement orchestrator thread.
    engine.decide(clarifyCard.id, { option: "yes" }, null);
    await engine.settled();
    expect(
      engine.store.effects(ticket.key).some((e) => e.kind === "message" && e.thread_id === swappedOrch && e.body?.includes("Keep legacy format?")),
    ).toBe(true);

    // Submit shaped ticket into shaping review -> Finding 3: amend must be refused during shaping review.
    const shaped = await engine.shapeTask(
      { threadId: swappedOrch, vouched: true },
      { title: "Concrete fix", brief: "Fix it", proofs: ["Fixed"], pipelineId: "local-auto" },
    );
    expect(shaped.review).toBe(true);
    expect(shaped.phase).toBe("gating");
    // Finding 9: shaping run recorded the submitter's actual model (alpha/alpha-coder-3).
    const shapingRun = engine.store.runningRun(ticket.key)!;
    expect(JSON.parse(shapingRun.submitter_model_json!)).toEqual({ providerId: WORKER.providerId, model: "alpha-coder-3" });
    expect(() => engine.amend(ticket.key, { brief: "Illegal amend" }, null)).toThrow(FactoryError);
    // Still cannot accept children during shaping review.
    expect(() =>
      engine.createTask(
        { projectId: "demo", title: "Premature child 2", brief: "B", proofs: ["P"], pipelineId: "local-auto", parentKey: ticket.key },
        null,
      ),
    ).toThrow(FactoryError);
  });

  it("enforces slot limit across pause/resume, wakes paused goal on resume, and cascades stop-card cancel", async () => {
    const idleBrain: Brain = () => say("Holding.");
    harness = await openHarness({ codingTools: false, worker: idleBrain, reviewer: passReviewBrain });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    configureShapingAndRoles(harness, "demo");
    engine.setProjectLimit("demo", 1, null);

    // Finding 6: pause frees slot so B starts; resume while B runs holds A in slot_waiting=1 until B ends.
    const a = engine.createTask({ projectId: "demo", title: "Task A", brief: "A", proofs: ["A"], pipelineId: "local-auto" }, null);
    const b = engine.createTask({ projectId: "demo", title: "Task B", brief: "B", proofs: ["B"], pipelineId: "local-auto" }, null);
    await engine.settled();
    expect(engine.task(a.key).phase).toBe("building");
    expect(engine.task(b.key).phase).toBe("queued");

    engine.pause(a.key, null);
    await engine.settled();
    expect(engine.task(b.key).phase).toBe("building");

    engine.resume(a.key, null);
    expect(engine.task(a.key).paused).toBe(0);
    expect(engine.task(a.key).slot_waiting).toBe(1);
    expect(harness.host.threads.isHeld(engine.task(a.key).worker_thread_id!)).toBe(true);

    // Finding 3 & 11 (round 2): amending a slot-waiting task preserves slot_waiting=1 and closes stale ask cards.
    const staleCard = engine.ask(
      { threadId: engine.task(b.key).worker_thread_id!, vouched: true },
      { question: "Old worker question?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] },
    );
    expect(staleCard.status).toBe("open");
    engine.amend(a.key, { brief: "Amended while slot waiting" }, null);
    expect(engine.task(a.key).slot_waiting).toBe(1);
    engine.amend(b.key, { brief: "Amended active worker" }, null);
    expect(engine.store.card(staleCard.id)!.status).toBe("cancelled");

    engine.cancel(b.key, null);
    await engine.settled();
    expect(engine.task(a.key).slot_waiting).toBe(0);
    expect(harness.host.threads.isHeld(engine.task(a.key).worker_thread_id!)).toBe(false);
    engine.cancel(a.key, null);

    // Finding 7 (round 2): cancelling a child under a paused parent releases its pause hold and settles stop_thread.
    engine.setProjectLimit("demo", 2, null);
    const pausedParent = engine.createTask({ projectId: "demo", title: "Paused goal", brief: "G", proofs: ["G"], pipelineId: "plan-verify" }, null);
    await engine.settled();
    const pausedChild = engine.createTask({ projectId: "demo", title: "Child under paused", brief: "C", proofs: ["C"], pipelineId: "local-auto", parentKey: pausedParent.key }, null);
    await engine.settled();
    const childWorker = engine.task(pausedChild.key).worker_thread_id!;
    expect(childWorker).not.toBeNull();
    engine.pause(pausedParent.key, null);
    expect(harness.host.threads.isHeld(childWorker)).toBe(true);
    engine.cancel(pausedChild.key, null);
    await engine.settled();
    expect(harness.host.threads.isHeld(childWorker)).toBe(false);
    expect(engine.store.effects(pausedChild.key).filter((e) => e.kind === "stop_thread" && e.status !== "done")).toHaveLength(0);
    engine.cancel(pausedParent.key, null);

    // Finding 13 (round 2): a shaped goal whose final child finishes while paused wakes verification on resume.
    harness.setWorker((messages) => {
      const last = messages.at(-1);
      if (last?.role === "toolResult") return say("Done.");
      const prompt = textOf(last);
      if (prompt.includes("Build single child goal")) {
        return call("factory_propose_tasks", {
          title: "Paused wakeup goal",
          brief: "Verify wakeup on resume.",
          proofs: ["Goal verified after resume."],
          tasks: [{ title: "Only child", brief: "Do it", proofs: ["Done"], pipelineId: "local-auto" }],
        });
      }
      if (prompt.includes("Verify goal") && prompt.includes("Completed child tasks")) {
        return call("factory_submit", { summary: "Verified after resume", evidence: [{ criterion: 1, evidence: "Child done" }] });
      }
      return say("Idle.");
    });
    const wakeTicket = engine.createTicket({ projectId: "demo", request: "Build single child goal" }, null);
    await engine.settled();
    const wakeChildren = engine.store.childTasks(wakeTicket.key);
    expect(wakeChildren).toHaveLength(1);
    const onlyChild = wakeChildren[0]!;
    // Pause goal, finish its only child, confirm goal stays at execute while paused, then resume -> wakes verify!
    engine.pause(wakeTicket.key, null);
    engine.store.updateTask(onlyChild.key, { phase: "gating" });
    engine.store.updateTask(onlyChild.key, { phase: "done" });
    expect(engine.task(wakeTicket.key).stage_index).toBe(1);
    engine.resume(wakeTicket.key, null);
    await engine.settled();
    expect(engine.task(wakeTicket.key).stage_index).toBe(2);
    expect(engine.task(wakeTicket.key).phase).toBe("gating");
    // Finding 5 (round 2): gate card cannot be answered while paused.
    const wakeGateCard = engine.cards({ taskKey: wakeTicket.key, status: "open" })[0]!;
    engine.pause(wakeTicket.key, null);
    expect(() => engine.decide(wakeGateCard.id, { option: "pass" }, null)).toThrow(FactoryError);
    engine.resume(wakeTicket.key, null);
    await engine.settled();
    engine.decide(wakeGateCard.id, { option: "pass" }, null);
    await engine.settled();
    expect(engine.task(wakeTicket.key).phase).toBe("done");

    // Finding 13 (round 1): stop-card cancel on a goal cascades to unfinished children.
    harness.setWorker(idleBrain);
    const goal = engine.createTask({ projectId: "demo", title: "Goal X", brief: "G", proofs: ["G"], pipelineId: "plan-verify" }, null);
    await engine.settled();
    const child = engine.createTask({ projectId: "demo", title: "Child X", brief: "C", proofs: ["C"], pipelineId: "local-auto", parentKey: goal.key }, null);
    const stopCard = engine.openStopCard(goal.key, { question: "Goal worker stopped." });
    engine.decide(stopCard.id, { option: "cancel" }, null);
    await engine.settled();
    expect(engine.task(goal.key).phase).toBe("cancelled");
    expect(engine.task(child.key).phase).toBe("cancelled");
  });

  it("enforces slot_waiting on gate cards, releases slot for unblocks prerequisite under limit=1, and restores all ancestor holds", async () => {
    let submittedGateTask = false;
    const brain: Brain = (messages) => {
      const last = messages.at(-1);
      if (last?.role === "toolResult") return say("Done.");
      const prompt = textOf(last);
      if (prompt.includes("Gate slot task") && !submittedGateTask) {
        submittedGateTask = true;
        return call("factory_submit", { summary: "Ready for merge", evidence: [{ criterion: 1, evidence: "Done" }] });
      }
      if (prompt.includes("Build prerequisite fix")) {
        return call("factory_shape_task", {
          title: "Prerequisite fix",
          brief: "Fix shared helper.",
          proofs: ["Helper fixed."],
          pipelineId: "local-auto",
        });
      }
      if (prompt.includes("Prerequisite fix")) {
        return call("factory_submit", { summary: "Fixed helper", evidence: [{ criterion: 1, evidence: "Helper fixed" }] });
      }
      return say("Standing by.");
    };

    harness = await openHarness({ codingTools: false, worker: brain, reviewer: passReviewBrain });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "PIF" });
    configureShapingAndRoles(harness, "demo");
    engine.setProjectLimit("demo", 1, null);

    // 1. Finding 1 (round 3): pause task at human merge gate card, let another task take slot, resume ->
    //    gate card answer MUST be refused while slot_waiting=1, then succeeds after slot frees.
    const gated = engine.createTask(
      { projectId: "demo", title: "Gate slot task", brief: "Build", proofs: ["Works"], pipelineId: "default" },
      null,
    );
    await engine.settled();
    expect(engine.task(gated.key).phase).toBe("gating");
    const mergeCard = engine.cards({ taskKey: gated.key, status: "open" })[0]!;

    const holder = engine.createTask(
      { projectId: "demo", title: "Slot taker", brief: "Hold", proofs: ["P"], pipelineId: "local-auto" },
      null,
    );
    engine.pause(gated.key, null);
    await engine.settled();
    expect(engine.task(holder.key).phase).toBe("building");

    engine.resume(gated.key, null);
    expect(engine.task(gated.key).slot_waiting).toBe(1);
    expect(() => engine.decide(mergeCard.id, { option: "pass" }, null)).toThrow(FactoryError);

    // Free slot -> gated task is admitted (slot_waiting=0) -> merge card now succeeds!
    engine.cancel(holder.key, null);
    await engine.settled();
    expect(engine.task(gated.key).slot_waiting).toBe(0);
    engine.decide(mergeCard.id, { option: "pass" }, null);
    await engine.settled();
    expect(engine.task(gated.key).phase).toBe("done");

    // 2. Finding 6 (round 3): blocked worker creates its own unblocks prerequisite under limit=1 ->
    //    target releases slot (slot_waiting=1) and cannot submit -> prerequisite runs & merges -> target re-admits!
    const blocked = engine.createTask(
      { projectId: "demo", title: "Blocked worker task", brief: "Wait", proofs: ["Done"], pipelineId: "local-auto" },
      null,
    );
    await engine.settled();
    const blockedWorker = engine.task(blocked.key).worker_thread_id!;
    const prereq = engine.createTicket(
      { projectId: "demo", request: "Build prerequisite fix", unblocks: [blocked.key] },
      { threadId: blockedWorker, vouched: true },
    );
    expect(engine.task(blocked.key).slot_waiting).toBe(1);
    await expect(
      engine.submit({ threadId: blockedWorker, vouched: true }, { summary: "Early submit", evidence: [{ criterion: 1, evidence: "Too early" }] }),
    ).rejects.toThrow(FactoryError);

    // Prerequisite shapes, runs, and merges under limit=1; blocked task then automatically re-admits!
    await engine.settled();
    expect(engine.task(prereq.key).phase).toBe("done");
    expect(engine.task(blocked.key).slot_waiting).toBe(0);
    expect(harness.host.threads.isHeld(blockedWorker)).toBe(false);

    // 2b. Finding 1 (extra round): cancelling an unblocks prerequisite removes the dependency and re-admits the target.
    harness.setWorker(() => say("Idle."));
    const cancelledPrereq = engine.createTicket(
      { projectId: "demo", request: "Aborted prerequisite", unblocks: [blocked.key] },
      { threadId: blockedWorker, vouched: true },
    );
    expect(engine.task(blocked.key).slot_waiting).toBe(1);
    expect(JSON.parse(engine.task(blocked.key).depends_on_json)).toContain(cancelledPrereq.key);
    engine.cancel(cancelledPrereq.key, null);
    await engine.settled();
    expect(JSON.parse(engine.task(blocked.key).depends_on_json)).not.toContain(cancelledPrereq.key);
    expect(engine.task(blocked.key).slot_waiting).toBe(0);
    expect(harness.host.threads.isHeld(blockedWorker)).toBe(false);
    engine.cancel(blocked.key, null);

    // 3. Finding 4 & 7: reopening on a FRESH host restores BOTH goal and child pause holds from SQLite.
    engine.setProjectLimit("demo", 2, null);
    const parentGoal = engine.createTask(
      { projectId: "demo", title: "Nested pause goal", brief: "G", proofs: ["G"], pipelineId: "plan-verify" },
      null,
    );
    await engine.settled();
    const nestedChild = engine.createTask(
      { projectId: "demo", title: "Nested pause child", brief: "C", proofs: ["C"], pipelineId: "local-auto", parentKey: parentGoal.key },
      null,
    );
    await engine.settled();
    const nestedWorker = engine.task(nestedChild.key).worker_thread_id!;
    engine.pause(parentGoal.key, null);
    engine.pause(nestedChild.key, null);

    // Close the original host and reopen a fresh host (empty in-memory holds) so recover() restores both holds.
    const savedRoot = harness.root;
    await harness.close();
    harness = await openHarness({ root: savedRoot, codingTools: false, worker: () => say("Standing by."), reviewer: passReviewBrain });
    const reopened = harness.factory.engine;
    await reopened.ready();
    expect(harness.host.threads.isHeld(nestedWorker)).toBe(true);
    // Resuming only the child releases paused:<child>, but paused:<parentGoal> STILL holds nestedWorker!
    reopened.resume(nestedChild.key, null);
    expect(harness.host.threads.isHeld(nestedWorker)).toBe(true);
    reopened.cancel(parentGoal.key, null);
  });

  it("accumulates failed checkouts across a scheduling wave and reprompts active reviewers on idle after admission", async () => {
    harness = await openHarness({ codingTools: false, worker: () => say("Standing by."), reviewer: passReviewBrain });
    const { engine } = harness.factory;
    engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "DM" });
    configureShapingAndRoles(harness, "demo");
    engine.setProjectLimit("demo", 1, null);

    // 1. Two failing checkouts (A, B) and one eligible task (C) under limit=1:
    // A fails -> B fails -> C starts and completes; A and B must NOT ping-pong each other.
    const a = engine.createTask({ projectId: "demo", title: "Fail A", brief: "A", proofs: ["A"], pipelineId: "local-auto", start: false }, null);
    const b = engine.createTask({ projectId: "demo", title: "Fail B", brief: "B", proofs: ["B"], pipelineId: "local-auto", start: false }, null);
    const c = engine.createTask({ projectId: "demo", title: "Good C", brief: "C", proofs: ["C"], pipelineId: "local-auto", start: false }, null);

    const origCreateWorktree = harness.host.environments.createWorktree.bind(harness.host.environments);
    const attempts = new Map<string, number>();
    harness.host.environments.createWorktree = async (spec) => {
      const key = spec.branch.replace(/^factory\//, "").toUpperCase();
      attempts.set(key, (attempts.get(key) ?? 0) + 1);
      if (key === a.key || key === b.key) {
        throw new Error(`simulated checkout failure for ${key}`);
      }
      return origCreateWorktree(spec);
    };

    let attemptsWhenCStarted: { a: number; b: number } | null = null;
    harness.setWorker((messages) => {
      const last = messages.at(-1);
      if (last?.role === "toolResult") return say("Submitted.");
      const target = engine.task(c.key);
      if (target.checkout_path && textOf(last).includes(c.key)) {
        attemptsWhenCStarted = { a: attempts.get(a.key) ?? 0, b: attempts.get(b.key) ?? 0 };
        writeFileSync(join(target.checkout_path, "good-c.txt"), "ok\n");
        return call("factory_submit", { summary: "Done C", evidence: [{ criterion: 1, evidence: "wrote good-c.txt" }] });
      }
      return say("Standing by.");
    });

    engine.startTask(a.key, null);
    engine.startTask(b.key, null);
    engine.startTask(c.key, null);
    await engine.settled();

    // First scheduling wave tried A once, B once, then started C without ping-ponging.
    expect(attemptsWhenCStarted).toEqual({ a: 1, b: 1 });
    // After C merged and cleaned up (which may overlap depending on host timing), A and B stayed bounded with zero ping-pong.
    expect(attempts.get(a.key)!).toBeGreaterThanOrEqual(1);
    expect(attempts.get(a.key)!).toBeLessThanOrEqual(3);
    expect(attempts.get(b.key)!).toBeGreaterThanOrEqual(1);
    expect(attempts.get(b.key)!).toBeLessThanOrEqual(3);
    expect(attempts.get(c.key)).toBe(1);
    expect(engine.task(c.key).phase).toBe("done");
    expect(engine.task(a.key).phase).toBe("queued");
    expect(engine.task(b.key).phase).toBe("queued");

    harness.host.environments.createWorktree = origCreateWorktree;
    engine.cancel(a.key, null);
    engine.cancel(b.key, null);

    // 2. Active reviewer hits slot-wait error during unblocks, prerequisite cancels while reviewer is still active
    // finishing turn 1, then reviewer transitions to idle -> #onThreadIdle delivers retry prompt -> turn 2 passes.
    let targetKey = "";
    let prereqKey = "";
    let reviewerSawSlotWaitError = false;
    let reviewerGotRetryPrompt = false;
    let firstPromptSeen = false;
    let notifySlotWaitHit: (() => void) | null = null;
    const slotWaitHit = new Promise<void>((resolve) => {
      notifySlotWaitHit = resolve;
    });

    const origAnswerReview = engine.answerReview.bind(engine);
    engine.answerReview = async (by, input) => {
      try {
        return await origAnswerReview(by, input);
      } catch (error) {
        if (error instanceof FactoryError && error.message.includes("waiting for a scheduler slot")) {
          notifySlotWaitHit?.();
        }
        throw error;
      }
    };

    const origHead = harness.host.workspace.head.bind(harness.host.workspace);
    let injectedUnblocks = false;
    harness.host.workspace.head = async (checkoutPath) => {
      const sha = await origHead(checkoutPath);
      if (!injectedUnblocks && targetKey && engine.task(targetKey).phase === "gating") {
        injectedUnblocks = true;
        // Inject `unblocks` mid-answerReview (after beforeTool, during the host head read) so answerReview hits
        // the slot-wait guard while the reviewer thread is active!
        const prereq = engine.createTicket(
          { projectId: "demo", request: "Prerequisite while gating", unblocks: [targetKey] },
          null,
        );
        prereqKey = prereq.key;
      }
      return sha;
    };

    harness.setWorker((messages) => {
      const last = messages.at(-1);
      if (last?.role === "toolResult") return say("Submitted.");
      if (targetKey && textOf(last).includes(targetKey)) {
        const target = engine.task(targetKey);
        if (target.checkout_path) {
          writeFileSync(join(target.checkout_path, "reviewed.txt"), "v1\n");
          return call("factory_submit", { summary: "Ready for review", evidence: [{ criterion: 1, evidence: "wrote reviewed.txt" }] });
        }
      }
      return say("Standing by.");
    });

    harness.setReviewer((messages) => {
      const last = messages.at(-1);
      const text = textOf(last);
      if (last?.role === "toolResult") {
        if (text.includes("waiting for a scheduler slot")) {
          reviewerSawSlotWaitError = true;
          return say("Ending turn after slot-wait error.");
        }
        return say("Done.");
      }
      if (!firstPromptSeen) {
        firstPromptSeen = true;
        return call("factory_review", { outcome: "pass", response: "Too early" });
      }
      if (text.includes("is ready for review")) {
        reviewerGotRetryPrompt = true;
        return call("factory_review", { outcome: "pass", response: "Passed after retry prompt." });
      }
      return say("Standing by.");
    });

    const reviewed = engine.createTask(
      { projectId: "demo", title: "Reviewed task", brief: "Needs review", proofs: ["Review passes"], pipelineId: "local-auto", start: false },
      null,
    );
    targetKey = reviewed.key;
    engine.startTask(reviewed.key, null);

    // Wait until the active reviewer's factory_review tool call hits the slot-wait error, then simulate a daemon
    // crash between slot admission and outbox delivery by failing the retry message send before cancelling prereq.
    await slotWaitHit;
    harness.host.workspace.head = origHead;
    const origSend = harness.host.threads.send.bind(harness.host.threads);
    harness.host.threads.send = async (threadId, text, options) => {
      if (text.includes("is ready for review")) {
        throw new Error("simulated crash before retry message delivery");
      }
      return origSend(threadId, text, options);
    };
    engine.cancel(prereqKey, null);
    await engine.settled();

    expect(reviewerSawSlotWaitError).toBe(true);
    expect(engine.task(reviewed.key).phase).toBe("gating");
    expect(engine.task(reviewed.key).slot_waiting).toBe(0);
    // The retry prompt is durably stored in SQLite effects even though delivery failed before restart.
    expect(
      engine.store
        .effects(reviewed.key)
        .some((e) => e.kind === "message" && e.status === "pending" && e.body?.includes("is ready for review")),
    ).toBe(true);

    // Reopen on a fresh host (wiping all in-memory state): recovery drains the durable retry prompt and finishes the task!
    const savedRoot = harness.root;
    await harness.close();
    harness = await openHarness({
      root: savedRoot,
      codingTools: false,
      worker: () => say("Standing by."),
      reviewer: (messages) => {
        const last = messages.at(-1);
        if (last?.role === "toolResult") return say("Done.");
        if (textOf(last).includes("is ready for review")) {
          reviewerGotRetryPrompt = true;
          return call("factory_review", { outcome: "pass", response: "Passed after durable retry prompt." });
        }
        return say("Standing by.");
      },
    });
    const reopened = harness.factory.engine;
    await reopened.ready();
    await reopened.settled();

    expect(reviewerGotRetryPrompt).toBe(true);
    expect(reopened.task(reviewed.key).phase).toBe("done");

    // 3. Obsolete respondent retry prompts for a closed review are skipped without calling host.threads.send,
    // and watch delivery runs after resume() / slot_admitted even when the resumed worker stays idle.
    const sentToClosedReviewer: string[] = [];
    const watchDeliveries: string[] = [];
    const origReopenedSend = harness.host.threads.send.bind(harness.host.threads);
    let watcherThread = "";
    harness.host.threads.send = async (threadId, text, options) => {
      if (text.includes("obsolete retry")) sentToClosedReviewer.push(threadId);
      if (watcherThread && threadId === watcherThread) watchDeliveries.push(text);
      return origReopenedSend(threadId, text, options);
    };
    const closedRevThread = reopened.store.taskThreads(reviewed.key).find((t) => t.kind === "reviewer")!.thread_id;
    const closedRunId = reopened.store.runs(reviewed.key).at(-1)!.id;
    reopened.store.insertEffect({
      taskKey: reviewed.key,
      kind: "message",
      threadId: closedRevThread,
      body: "obsolete retry prompt",
      role: "respondent",
      stageIndex: closedRunId,
    });

    const watched = reopened.createTask(
      { projectId: "demo", title: "Watched idle task", brief: "Idle", proofs: ["P"], pipelineId: "local-auto" },
      null,
    );
    await reopened.settled();
    reopened.pause(watched.key, null);
    watcherThread = await harness.host.threads.create({
      title: "Event watcher",
      role: "watcher",
      model: WORKER,
      cwd: harness.repo,
      instructions: "Watch events.",
    });
    const watch = reopened.watch(
      { task: watched.key, kinds: ["resumed", "slot_admitted"] },
      { threadId: watcherThread, vouched: true },
    );
    reopened.resume(watched.key, null);
    await reopened.settled();

    expect(sentToClosedReviewer).toEqual([]);
    expect(reopened.store.watch(watch.id)!.cursor).toBeGreaterThan(watch.cursor);
    expect(watchDeliveries.some((text) => text.includes("resumed") || text.includes("slot_admitted"))).toBe(true);
    reopened.cancel(watched.key, null);
  });
});
