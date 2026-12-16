// Deterministic Vitest tests for Phase 5 (PIF-8):
// - Agent-to-agent messaging (steer, message, tell) via pi-durable pi.inbox without resetting task state
// - Persisted event watches (watch, unwatch, watches) and cursor-based event reads (events)
// - Watch notice delivery to durable agent threads (pi.inbox) and active Pi sessions (pi.sendMessage)
// - Full delegation hierarchy (delegate, lead, slice) and multi-hop card escalation (orchestrator -> lead -> slice -> delegate -> human)
// - handUp and askPerson in decide, with refuseOwn and human-only gate enforcement
// - Project protected-paths enforcement in the extension tool_call guard and pi-tui holder/escalation visibility
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonClient } from "../src/daemon/client";
import { DaemonServer } from "../src/daemon/server";
import { parseEscalationHistory } from "../src/engine/delegation";
import { Forbidden } from "../src/errors";
import { registerDaemonFactoryExtension, registerFactoryExtension } from "../src/extension/pi-extension";
import { openCardAnswerModal, openTaskBoardOverlay } from "../src/extension/tui";
import { resolveProtectedWriteSubpaths } from "../src/host/sandbox";
import { OPERATIONS } from "../src/operations";
import { runCommandLine } from "../src/operations/registry";
import { call, openHarness, removeDir, REVIEWER, say, textOf, WORKER, WORKER_NEXT, type Harness } from "./helpers";

const PIPELINE_HUMAN_GATE = {
  stages: [
    {
      id: "build",
      label: "Build",
      role: { id: "builder", ...WORKER },
      evidence: false,
      gate: [{ id: "ok", kind: "question", label: "Ship it?", prompt: "Approve?", askedOf: { kind: "human" } }],
    },
  ],
};

function createFakePiApi() {
  const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>();
  const sentMessages: { message: unknown; options?: unknown }[] = [];
  const appendedEntries: { customType: string; data: unknown }[] = [];
  const api = {
    registerTool: () => undefined,
    registerCommand: () => undefined,
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        const idx = current.indexOf(handler);
        if (idx >= 0) current.splice(idx, 1);
      };
    },
    sendMessage: (message: unknown, options?: unknown) => {
      sentMessages.push({ message, options });
    },
    appendEntry: (customType: string, data: unknown) => {
      appendedEntries.push({ customType, data });
    },
  };
  return { api, handlers, sentMessages, appendedEntries };
}

describe("PIF-8: agent-to-agent messaging, event watches, delegation routing, and protected-paths guard", () => {
  const dirs: string[] = [];
  const harnesses: Harness[] = [];
  const daemons: DaemonServer[] = [];

  afterEach(async () => {
    for (const daemon of daemons.splice(0)) await daemon.close();
    for (const harness of harnesses.splice(0)) await harness.close();
    for (const dir of dirs.splice(0)) removeDir(dir);
  });

  async function setup(options?: Parameters<typeof openHarness>[0]): Promise<Harness> {
    const h = await openHarness({ codingTools: false, ...options });
    dirs.push(h.root);
    harnesses.push(h);
    return h;
  }

  it("delivers steer, message, and tell via pi.inbox without resetting task or gate state and enforces vouched identity", async () => {
    const receivedByWorker: string[] = [];
    const h = await setup({
      worker: (messages) => {
        const lastMsg = messages.at(-1);
        const last = textOf(lastMsg);
        receivedByWorker.push(last);
        if (lastMsg?.role === "user" && last.includes("Stage: Build")) {
          return call("factory_submit", { summary: "Initial work", evidence: [] });
        }
        return say("Acknowledged.");
      },
    });
    const { engine, commands } = h.factory;
    engine.addProject({ id: "demo", repoPath: h.repo, keyPrefix: "DM", pipeline: PIPELINE_HUMAN_GATE });

    // Create a durable orchestrator thread and a peer thread in the same daemon.
    const orchThread = await h.host.threads.create({
      role: "any",
      title: "Orchestrator",
      model: WORKER,
      cwd: h.repo,
      instructions: "Orchestrate.",
    });
    const peerThread = await h.host.threads.create({
      role: "any",
      title: "Peer",
      model: WORKER,
      cwd: h.repo,
      instructions: "Peer.",
    });

    // Create task via the registered /factory create-task command with --orchestrator and --labels.
    const createRes = await runCommandLine(
      commands,
      `create-task demo "Add feature" --brief "Implement feature." --orchestrator ${orchThread} --labels backend`,
      null,
    );
    expect(createRes.ok).toBe(true);
    const task = engine.tasks({ projectId: "demo" })[0]!;
    expect(task.orchestrator_thread_id).toBe(orchThread);
    await engine.settled();

    // Task is now in gating, waiting on the human gate card.
    const before = engine.task(task.key);
    expect(before.phase).toBe("gating");
    const runBefore = engine.store.runningRun(task.key)!;
    expect(runBefore).not.toBeNull();
    expect(runBefore.status).toBe("running");

    // Unvouched caller is refused on steer, message, and tell.
    expect(() => engine.steer(task.key, "Nope", { threadId: peerThread, vouched: false })).toThrow(Forbidden);
    expect(() => engine.message(task.key, "Nope", { threadId: peerThread, vouched: false })).toThrow(Forbidden);
    await expect(engine.tell(peerThread, "Nope", { threadId: orchThread, vouched: false })).rejects.toThrow(Forbidden);

    // Steer the worker while gating: delivers durably without resetting phase, round, or gate run.
    const steerRes = await runCommandLine(commands, `steer ${task.key} "Keep an eye on edge cases"`, { threadId: peerThread, vouched: true });
    expect(steerRes.ok).toBe(true);
    await engine.settled();

    const afterSteer = engine.task(task.key);
    expect(afterSteer.phase).toBe("gating");
    expect(afterSteer.round).toBe(before.round);
    expect(engine.store.runningRun(task.key)!.id).toBe(runBefore.id);
    expect(receivedByWorker.some((m) => m.includes("[Factory steer from thread") && m.includes("Keep an eye on edge cases"))).toBe(true);

    // Message the orchestrator thread without resetting task state.
    const msgRes = await runCommandLine(commands, `message ${task.key} "Ready for next step"`, null);
    expect(msgRes.ok).toBe(true);
    await engine.settled();
    expect(engine.task(task.key).phase).toBe("gating");

    // Direct thread-to-thread tell with sender attribution persisted atomically in thread_deliveries + events.
    await expect(engine.tell(peerThread, "Self", { threadId: peerThread, vouched: true })).rejects.toThrow(/cannot tell itself/);
    const tellRes = await engine.tell(peerThread, "Syncing status", { threadId: orchThread, vouched: true });
    expect(tellRes).toEqual({ threadId: peerThread, from: `thread ${orchThread}`, taskKey: null });
    await engine.settled();

    // All three messages are recorded in the Factory event log and thread_deliveries settled cleanly.
    const taskEvents = engine.store.events(task.key);
    expect(taskEvents.some((e) => e.kind === "steered" && e.body.includes("Keep an eye on edge cases"))).toBe(true);
    expect(taskEvents.some((e) => e.kind === "message" && e.body.includes("Ready for next step"))).toBe(true);
    const allEvents = engine.events({});
    expect(allEvents.events.some((e) => e.kind === "tell" && e.actor === `thread ${orchThread}` && e.body.includes("Syncing status"))).toBe(true);
    expect(engine.store.pendingThreadDeliveries()).toEqual([]);
  });

  it("persists watches, delivers watch notices to durable agent threads and active Pi sessions, and supports cursor-based events", async () => {
    const watcherInbox: string[] = [];
    const h = await setup({
      worker: (messages) => {
        const last = textOf(messages.at(-1));
        if (last.includes("[Factory watch")) {
          watcherInbox.push(last);
        }
        return say("Noted.");
      },
    });
    const { engine, commands } = h.factory;
    engine.addProject({ id: "demo", repoPath: h.repo, keyPrefix: "DM", pipeline: PIPELINE_HUMAN_GATE });

    const watcherThread = await h.host.threads.create({
      role: "any",
      title: "Watcher",
      model: WORKER,
      cwd: h.repo,
      instructions: "Watch.",
    });

    // Attach an active in-process Pi extension session to verify pi.sendMessage() delivery.
    const fakePi = createFakePiApi();
    const ext = registerFactoryExtension(fakePi.api as never, OPERATIONS, h.factory);

    const task = engine.createTask({ projectId: "demo", title: "Watched task", brief: "Do work.", proofs: [] }, null);
    await engine.settled();

    // Subscribe durable watcher thread to task events (with until: task-end AND kinds filter excluding cancel).
    const w = engine.watch({ task: task.key, kinds: ["steered"], until: "task-end" }, { threadId: watcherThread, vouched: true });
    expect(w.scopeKind).toBe("task");
    expect(w.scope).toBe(task.key);
    expect(engine.watches({ thread: watcherThread }, null).map((item) => item.id)).toContain(w.id);

    // Subscribe to project + pipeline watches too.
    const projWatch = engine.watch({ project: "demo", kinds: ["steered"] }, { threadId: watcherThread, vouched: true });
    expect(projWatch.scopeKind).toBe("project");
    const pipeWatch = engine.watch({ pipeline: "default", project: "demo" }, { threadId: watcherThread, vouched: true });
    expect(pipeWatch.scopeKind).toBe("pipeline");

    // Read cursor before triggering a steer event.
    const beforeFeed = engine.events({ task: task.key }, { threadId: watcherThread, vouched: true });
    const cursorBefore = beforeFeed.cursor;

    // Trigger an event on the watched task.
    engine.steer(task.key, "Focus on tests", null);
    await engine.settled();

    // Durable agent thread received the watch notice via pi.inbox.
    expect(watcherInbox.some((msg) => msg.includes(`[Factory watch ${w.id}`) && msg.includes("Focus on tests"))).toBe(true);
    // Active Pi session received the live watch notice via pi.sendMessage().
    expect(fakePi.sentMessages.some((entry) => String((entry.message as { content?: string }).content ?? "").includes("Focus on tests"))).toBe(true);

    // Cursor-based events read returns only events after cursorBefore and advances even across invisible rows.
    const afterFeed = engine.events({ since: cursorBefore, task: task.key }, { threadId: watcherThread, vouched: true });
    expect(afterFeed.events.some((ev) => ev.kind === "steered" && ev.body === "Focus on tests")).toBe(true);
    expect(afterFeed.cursor).toBeGreaterThan(cursorBefore);

    const otherTask = engine.createTask({ projectId: "demo", title: "Other", brief: "Other", proofs: [] }, null);
    await engine.settled();
    const emptyVisible = engine.events({ since: afterFeed.cursor, limit: 1 }, { threadId: "thr_unrelated", vouched: true });
    expect(emptyVisible.events).toEqual([]);
    expect(emptyVisible.cursor).toBeGreaterThan(afterFeed.cursor);

    // Unwatch removes the project and pipeline watches; now watcherThread watches ONLY task.key.
    const removed = await runCommandLine(commands, `unwatch ${projWatch.id}`, { threadId: watcherThread, vouched: true });
    expect(removed.ok).toBe(true);
    engine.unwatch({ id: pipeWatch.id }, { threadId: watcherThread, vouched: true });

    // Default (no-since) events() applies scope in SQL before LIMIT, finding older visible events past newer invisible rows.
    for (let i = 0; i < 10; i += 1) {
      engine.store.insertEvent({ taskKey: otherTask.key, kind: "note", actor: "person", body: `invisible-${i}` });
    }
    const scopedLatest = engine.events({ limit: 2 }, { threadId: watcherThread, vouched: true });
    expect(scopedLatest.events.length).toBeGreaterThan(0);
    expect(scopedLatest.events.every((ev) => ev.task_key === task.key)).toBe(true);
    engine.cancel(otherTask.key, null);

    // Cancelling the task auto-removes the kinds-filtered task-end watch.
    engine.cancel(task.key, null);
    await engine.settled();
    expect(engine.watches({ thread: watcherThread }, null).some((item) => item.id === w.id)).toBe(false);
    ext.disconnect();
  });

  it("routes open cards through orchestrator -> task lead -> slice lead -> project delegate -> human and supports handUp, askPerson, and refuseOwn", async () => {
    const inboxByRole: string[] = [];
    const h = await setup({
      worker: (messages) => {
        const lastMsg = messages.at(-1);
        const last = textOf(lastMsg);
        inboxByRole.push(last);
        if (lastMsg?.role === "user" && last.includes("Stage: Build")) {
          return call("factory_ask", {
            question: "Should we enable strict mode?",
            options: [
              { id: "yes", label: "Yes, enable" },
              { id: "no", label: "No, keep lax" },
            ],
          });
        }
        return say("Waiting.");
      },
    });
    const { engine } = h.factory;
    engine.addProject({ id: "demo", repoPath: h.repo, keyPrefix: "DM", pipeline: PIPELINE_HUMAN_GATE });

    // Register interactive holder thread IDs for manual step-by-step handUp verification
    // (missing unconnected holders and durable holder turn completions auto-escalate as tested below).
    const orchThread = "thr_orch_manual";
    const leadThread = "thr_lead_manual";
    const sliceThread = "thr_slice_manual";
    const delegateThread = "thr_delegate_manual";
    const unregHolders = [orchThread, leadThread, sliceThread, delegateThread].map((id) =>
      engine.registerInteractiveSubscriber(id),
    );

    // Configure project delegate and standing label-only slice matching "billing".
    engine.setProjectDelegate("demo", delegateThread, null);
    const slice = engine.createSlice("demo", { name: "Billing", leadThreadId: sliceThread, labels: ["billing"] }, null);
    expect(slice.name).toBe("Billing");

    // Delegate role watch cannot be manually unwatched.
    const delWatch = engine.watches({ thread: delegateThread }, null).find((w) => w.role === "delegate")!;
    expect(delWatch).toBeDefined();
    expect(() => engine.unwatch({ id: delWatch.id }, { threadId: delegateThread, vouched: true })).toThrow(/delegate's role watch/);

    // Create task matching the label-only Billing slice via the registered create-task operation.
    const createdCmd = await runCommandLine(
      h.factory.commands,
      `create-task demo "Update billing" --brief "Update billing logic." --orchestrator ${orchThread} --labels billing`,
      null,
    );
    expect(createdCmd.ok).toBe(true);
    const task = engine.tasks({ projectId: "demo" })[0]!;
    engine.setTaskLead(task.key, leadThread, null);
    expect(task.slice_id).toBe(slice.id);
    await engine.settled();

    const workerThread = engine.task(task.key).worker_thread_id!;
    const [card] = engine.cards({ taskKey: task.key, status: "open" });
    expect(card).toBeDefined();

    // 1. Initial holder is the task orchestrator.
    expect(card!.holder_kind).toBe("orchestrator");
    expect(card!.holder_thread_id).toBe(orchThread);

    // Worker cannot answer or hand up its own task's card (refuseOwn), nor alter lead/delegate/slice.
    expect(() => engine.decide(card!.id, { option: "yes" }, { threadId: workerThread, vouched: true })).toThrow(Forbidden);
    expect(() => engine.decide(card!.id, { handUp: "Trying to escalate" }, { threadId: workerThread, vouched: true })).toThrow(Forbidden);
    expect(() => engine.setTaskLead(task.key, null, { threadId: workerThread, vouched: true })).toThrow(Forbidden);
    expect(() => engine.setProjectDelegate("demo", null, { threadId: workerThread, vouched: true })).toThrow(Forbidden);
    expect(() => engine.handOverSlice("demo", "Billing", null, { threadId: workerThread, vouched: true })).toThrow(Forbidden);

    // Non-holder cannot hand up.
    expect(() => engine.decide(card!.id, { handUp: "Not my card" }, { threadId: delegateThread, vouched: true })).toThrow(Forbidden);

    // 2. Orchestrator hands up -> task lead.
    const atLead = engine.decide(card!.id, { handUp: "Needs task lead domain call" }, { threadId: orchThread, vouched: true });
    expect(atLead.holder_kind).toBe("lead");
    expect(atLead.holder_thread_id).toBe(leadThread);
    expect(atLead.hand_up_reason).toBe("Needs task lead domain call");

    // 3. Task lead hands up -> slice lead.
    const atSlice = engine.decide(card!.id, { handUp: "Affects billing slice contract" }, { threadId: leadThread, vouched: true });
    expect(atSlice.holder_kind).toBe("slice");
    expect(atSlice.holder_thread_id).toBe(sliceThread);

    // 4. Slice lead hands up -> project delegate.
    const atDelegate = engine.decide(card!.id, { handUp: "Cross-slice policy decision" }, { threadId: sliceThread, vouched: true });
    expect(atDelegate.holder_kind).toBe("delegate");
    expect(atDelegate.holder_thread_id).toBe(delegateThread);

    // 5. Project delegate hands up -> human.
    const atHuman = engine.decide(card!.id, { handUp: "Requires human product approval" }, { threadId: delegateThread, vouched: true });
    expect(atHuman.holder_kind).toBe("human");
    expect(atHuman.holder_thread_id).toBeNull();
    expect(parseEscalationHistory(atHuman.escalation_json)).toHaveLength(4);

    // Human answers the escalated card -> answer reaches worker.
    const answered = engine.decide(card!.id, { option: "yes", note: "Approved" }, null);
    expect(answered.status).toBe("answered");
    await engine.settled();
    expect(inboxByRole.some((m) => m.includes("Yes, enable") && m.includes("Approved"))).toBe(true);

    // Stop card: refuses handUp, supports askPerson to create a human-facing choice card.
    const stopCard = engine.openStopCard(task.key, { question: "The builder stopped before handing in DM-1." });
    expect(stopCard.stop_card).toBe(1);
    expect(stopCard.holder_kind).toBe("orchestrator");
    expect(stopCard.holder_thread_id).toBe(orchThread);
    expect(() => engine.decide(stopCard.id, { handUp: "Please handle" }, { threadId: orchThread, vouched: true })).toThrow(/stop card and cannot be handed up/);

    const personCard = engine.decide(
      stopCard.id,
      {
        askPerson: {
          question: "Which payment gateway sandbox key should the builder use?",
          options: [
            { id: "stripe", label: "Stripe test key" },
            { id: "mock", label: "Local mock server" },
          ],
        },
      },
      { threadId: orchThread, vouched: true },
    );
    expect(engine.store.card(stopCard.id)!.status).toBe("answered");
    expect(personCard.status).toBe("open");
    expect(personCard.holder_kind).toBe("human");
    expect(personCard.holder_thread_id).toBeNull();
    expect(personCard.person_only).toBe(1);
    expect(personCard.question).toContain("payment gateway");
    // Another agent cannot answer or hand up a person-only askPerson card.
    expect(() => engine.decide(personCard.id, { option: "stripe" }, { threadId: delegateThread, vouched: true })).toThrow(Forbidden);
    expect(() => engine.decide(personCard.id, { handUp: "Nope" }, { threadId: delegateThread, vouched: true })).toThrow(Forbidden);
    // Human answers the person-only card cleanly.
    expect(engine.decide(personCard.id, { option: "stripe" }, null).status).toBe("answered");

    // Forwarded askPerson card also closes automatically if the builder calls ask/submit before the human answers.
    const stopCard2 = engine.openStopCard(task.key, { question: "Stopped again." });
    const personCard2 = engine.decide(
      stopCard2.id,
      { askPerson: { question: "Pick mode?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] } },
      { threadId: orchThread, vouched: true },
    );
    expect(engine.store.card(personCard2.id)!.status).toBe("open");
    engine.ask({ threadId: workerThread, vouched: true }, { question: "New worker Q?", options: [{ id: "x", label: "X" }, { id: "y", label: "Y" }] });
    expect(engine.store.card(personCard2.id)!.status).toBe("cancelled");

    // Unconnected missing nonnumeric holder thread ID auto-escalates to human.
    for (const unreg of unregHolders) unreg();
    engine.setProjectDelegate("demo", "thr_missing_offline", null);
    const offlineTask = engine.createTask({ projectId: "demo", title: "Offline holder", brief: "Test.", proofs: [] }, null);
    await engine.settled();
    const [offlineCard] = engine.cards({ taskKey: offlineTask.key, status: "open" });
    expect(offlineCard?.holder_kind).toBe("human");
  });

  it("auto-opens stop cards on builder exit, executes resume/cancel, auto-escalates unanswered turns, transfers cards on swap/child handover, and enforces lineage refuseOwn", async () => {
    const h = await setup({
      worker: (messages) => {
        const last = textOf(messages.at(-1));
        if (last.includes("Resume working")) {
          return call("factory_submit", { summary: "Resumed and submitted", evidence: [] });
        }
        return say("Stopping without submitting.");
      },
    });
    const { engine } = h.factory;
    const goalPipeline = {
      stages: [
        {
          id: "plan",
          label: "Plan",
          role: { id: "planner", ...WORKER },
          evidence: false,
          gate: [{ id: "kids", kind: "children-done", label: "Children done" }],
        },
      ],
      merge: "none" as const,
    };
    engine.addProject({ id: "demo", repoPath: h.repo, keyPrefix: "DM", pipeline: PIPELINE_HUMAN_GATE });

    // Create a durable orchestrator that ends its turn without answering -> should auto-escalate to human.
    const durableOrch = await h.host.threads.create({
      role: "any",
      title: "Durable Orch",
      model: WORKER,
      cwd: h.repo,
      instructions: "Orch",
    });

    const task = engine.createTask(
      { projectId: "demo", title: "Auto stop task", brief: "Build it.", proofs: [], orchestratorThreadId: durableOrch },
      null,
    );
    await engine.settled();

    // Builder stopped without submitting -> stop card auto-opened, routed to durableOrch, durableOrch finished without answering -> auto-escalated to human!
    const openCards = engine.cards({ taskKey: task.key, status: "open" });
    expect(openCards).toHaveLength(1);
    expect(openCards[0]!.stop_card).toBe(1);
    expect(openCards[0]!.holder_kind).toBe("human");
    expect(parseEscalationHistory(openCards[0]!.escalation_json).length).toBeGreaterThanOrEqual(1);

    // Answering stop card with "resume" resumes the worker and lets it submit into gating.
    engine.decide(openCards[0]!.id, { option: "resume", note: "Please submit now" }, null);
    await engine.settled();
    expect(engine.task(task.key).phase).toBe("gating");

    // Second task: answering stop card with "cancel" cancels the task.
    const task2 = engine.createTask({ projectId: "demo", title: "Cancel stop task", brief: "Cancel me.", proofs: [] }, null);
    await engine.settled();
    const [stop2] = engine.cards({ taskKey: task2.key, status: "open" });
    expect(stop2?.stop_card).toBe(1);
    engine.decide(stop2!.id, { option: "cancel" }, null);
    expect(engine.task(task2.key).phase).toBe("cancelled");

    // Goal + child task: lineage refuseOwn + goal lead handover reroutes child card + role swap transfers card.
    const goalLead = await h.host.threads.create({ role: "any", title: "Goal Lead", model: WORKER, cwd: h.repo, instructions: "Lead" });
    const goal = engine.createTask({ projectId: "demo", title: "Goal", brief: "Goal", proofs: [], pipeline: goalPipeline, leadThreadId: goalLead }, null);
    await engine.settled();
    const child = engine.createTask({ projectId: "demo", title: "Child", brief: "Child", proofs: [], parentKey: goal.key }, null);
    await engine.settled();

    const goalWorker = engine.task(goal.key).worker_thread_id!;
    const childWorker = engine.task(child.key).worker_thread_id!;
    const childCard = engine.ask(
      { threadId: childWorker, vouched: true },
      { question: "Child Q?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] },
    );
    // Goal worker cannot answer its child's card (lineage refuseOwn).
    expect(() => engine.decide(childCard.id, { option: "a" }, { threadId: goalWorker, vouched: true })).toThrow(Forbidden);

    // Handing over the goal's lead reroutes the child card held by the old lead to the new lead.
    const unregNewLead = engine.registerInteractiveSubscriber("thr_new_lead");
    const unregChildLead = engine.registerInteractiveSubscriber("thr_child_explicit_lead");
    engine.store.updateCardHolder(childCard.id, { holderKind: "lead", holderThreadId: goalLead });
    engine.setTaskLead(goal.key, "thr_new_lead", null);
    expect(engine.store.card(childCard.id)!.holder_thread_id).toBe("thr_new_lead");
    // Inherited holder directly assigned to the child card can always list it via cardsForActor.
    expect(
      engine.cardsForActor({ status: "open" }, { threadId: "thr_new_lead", vouched: true }).some((c) => c.id === childCard.id),
    ).toBe(true);

    // Assigning an explicit lead to a child that previously inherited its lead transfers the child's open card.
    engine.setTaskLead(child.key, "thr_child_explicit_lead", null);
    expect(engine.store.card(childCard.id)!.holder_thread_id).toBe("thr_child_explicit_lead");
    unregNewLead();
    unregChildLead();

    // Role swap on project delegate transfers open delegate-held cards to the adopted replacement thread.
    const oldDel = await h.host.threads.create({ role: "any", title: "Old Del", model: WORKER, cwd: h.repo, instructions: "Del" });
    engine.setProjectDelegate("demo", oldDel, null);
    engine.store.updateCardHolder(childCard.id, { holderKind: "delegate", holderThreadId: oldDel });
    const swapRes = await engine.swapThread(
      { threadId: oldDel, role: "delegate", projectId: "demo", providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Upgrade delegate" },
      null,
    );
    await engine.settled();
    const adopted = engine.store.roleSwap(swapRes.swapId)!;
    expect(adopted.status).toBe("adopted");
    const afterSwapCard = engine.store.card(childCard.id)!;
    // Card was transferred to the adopted replacement delegate (and then escalated to human after its unanswered turn).
    expect(parseEscalationHistory(afterSwapCard.escalation_json).some((hop) => hop.toThreadId === adopted.to_thread_id)).toBe(true);
    expect(afterSwapCard.holder_kind).toBe("human");

    // 7. Recovery reconciles open agent-held cards whose holder finished/disconnected before restart.
    const idleHolder = await h.host.threads.create({ role: "any", title: "Idle holder", model: WORKER, cwd: h.repo, instructions: "Idle holder" });
    await h.host.threads.waitForIdle();
    engine.store.updateCardHolder(childCard.id, { holderKind: "lead", holderThreadId: idleHolder });
    engine.recover();
    await engine.settled();
    expect(engine.store.card(childCard.id)!.holder_kind).toBe("human");
  });

  it("delivers watch notices to an interactive daemon-backed delegate honoring kinds and mode, and blocks protected-paths in subdirectories and durable worker harness", async () => {
    const writeResults: string[] = [];
    const h = await setup({
      codingTools: true,
      worker: (messages) => {
        const lastMsg = messages.at(-1);
        const last = textOf(lastMsg);
        if (lastMsg?.role === "user" && last.includes("Stage: Build")) {
          return call("write", { path: ".github/workflows/ci.yml", content: "hacked\n" });
        }
        if (lastMsg?.role === "toolResult") {
          writeResults.push(`${lastMsg.isError ? "ERROR" : "OK"}:${last}`);
          return call("factory_submit", { summary: "Done", evidence: [] });
        }
        return say("Done.");
      },
    });
    const { engine } = h.factory;
    engine.addProject({ id: "demo", repoPath: h.repo, keyPrefix: "DM", pipeline: PIPELINE_HUMAN_GATE });
    engine.setProtectedPaths("demo", { add: [".github/**", "config/secrets.yml"] }, null);

    // 1. Durable worker coding tool (`write`) is blocked on protected-paths (including globs with commas/braces) inside pi-durable's createIsolatedEnv!
    engine.setProtectedPaths("demo", { add: ["src/{a,b}.ts"] }, null);
    expect(resolveProtectedWriteSubpaths(h.repo, ["src/{a,b}.ts"])).toBeNull();
    expect(resolveProtectedWriteSubpaths(h.repo, ["src/[ab].ts"])).toBeNull();
    const task = engine.createTask({ projectId: "demo", title: "Protected write", brief: "Try writing.", proofs: [] }, null);
    await engine.settled();
    expect(writeResults.some((r) => r.startsWith("ERROR:") && r.includes(".github/**"))).toBe(true);

    // 2. Subdirectory session enforces repository-root protected-paths via shared matchedProtectedPaths matcher.
    const subDir = join(h.repo, "packages", "web");
    mkdirSync(subDir, { recursive: true });
    const fakePi = createFakePiApi();
    const ext = registerFactoryExtension(fakePi.api as never, OPERATIONS, h.factory);
    const toolCall = fakePi.handlers.get("tool_call")?.[0]!;
    const blockedSub = await toolCall({ toolName: "write", input: { path: "../../.github/workflows/ci.yml" } }, { cwd: subDir });
    expect(blockedSub).toMatchObject({ block: true });
    expect((blockedSub as { reason: string }).reason).toContain(".github/**");
    ext.disconnect();

    // 3. Interactive daemon-backed delegate session honors watch kinds, mode: "steer", cursor advancement, and task-end cleanup via pi.sendMessage().
    const delThread = "thr_interactive_del";
    engine.setProjectDelegate("demo", delThread, null);
    // Replace default delegate watch with a kinds-filtered steer watch + task-end watch for this interactive delegate.
    engine.store.removeWatchesByRole("demo", "delegate");
    const steerWatch = engine.watch({ project: "demo", kinds: ["steered"], mode: "steer", thread: delThread }, null);
    const taskEndWatch = engine.watch({ task: task.key, kinds: ["steered"], until: "task-end", thread: delThread }, null);
    const cursorBeforePush = steerWatch.cursor;
    const delToken = engine.tokenForThread(delThread)!;

    const daemon = await DaemonServer.start({ dataDir: join(h.root, "daemon"), factory: h.factory, closeHostOnShutdown: false });
    daemons.push(daemon);
    const daemonPi = createFakePiApi();
    const daemonExt = registerDaemonFactoryExtension(
      daemonPi.api as never,
      OPERATIONS,
      { dataDir: daemon.paths.dataDir, socketPath: daemon.socketPath, token: delToken },
      { role: "any", sandbox: { policy: { role: "delegate" } } },
    );
    const sessionStart = daemonPi.handlers.get("session_start")?.[0];
    await sessionStart?.({}, { ui: { setStatus: () => undefined, notify: () => undefined }, sessionManager: { getBranch: () => [] } });

    engine.steer(task.key, "Urgent delegate watch notice", null);
    await engine.settled();
    // Wait a tick for Unix socket push delivery.
    for (let i = 0; i < 50 && !daemonPi.sentMessages.some((m) => String((m.message as { content?: string }).content ?? "").includes("Urgent delegate watch notice")); i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const matchedPush = daemonPi.sentMessages.find((m) =>
      String((m.message as { content?: string }).content ?? "").includes("Urgent delegate watch notice"),
    );
    expect(matchedPush).toBeDefined();
    expect((matchedPush?.options as { deliverAs?: string } | undefined)?.deliverAs).toBe("steer");
    const steerEvent = engine.store.events(task.key).find((ev) => ev.kind === "steered" && ev.body === "Urgent delegate watch notice")!;
    expect(steerEvent).toBeDefined();
    // Wait for client ack_event round-trip to commit interactive_cursor.
    for (let i = 0; i < 50 && engine.store.watch(steerWatch.id)!.interactive_cursor < steerEvent.id; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(engine.store.watch(steerWatch.id)!.interactive_cursor).toBeGreaterThanOrEqual(steerEvent.id);
    expect(engine.store.watch(steerWatch.id)!.cursor).toBeLessThan(steerEvent.id);
    expect(engine.store.watch(steerWatch.id)!.interactive_cursor).toBeGreaterThan(cursorBeforePush);

    // Disconnect and emit >128 events + a steer event: multi-page replay drains all pages before live delivery.
    daemonExt.disconnect();
    for (let i = 0; i < 135; i += 1) {
      engine.store.insertEvent({ taskKey: task.key, kind: "note", actor: "person", body: `backlog-${i}` });
    }
    engine.steer(task.key, "Replay after reconnect notice", null);
    await engine.settled();
    const replayEvent = engine.store.events(task.key).find((ev) => ev.kind === "steered" && ev.body === "Replay after reconnect notice")!;
    expect(replayEvent).toBeDefined();
    expect(engine.store.watch(steerWatch.id)!.interactive_cursor).toBeLessThan(replayEvent.id);

    const daemonPi2 = createFakePiApi();
    const daemonExt2 = registerDaemonFactoryExtension(
      daemonPi2.api as never,
      OPERATIONS,
      { dataDir: daemon.paths.dataDir, socketPath: daemon.socketPath, token: delToken },
      { role: "any", sandbox: { policy: { role: "delegate" } } },
    );
    const sessionStart2 = daemonPi2.handlers.get("session_start")?.[0];
    await sessionStart2?.({}, { ui: { setStatus: () => undefined, notify: () => undefined }, sessionManager: { getBranch: () => [] } });
    for (let i = 0; i < 50 && engine.store.watch(steerWatch.id)!.interactive_cursor < replayEvent.id; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(
      daemonPi2.sentMessages.some((m) => String((m.message as { content?: string }).content ?? "").includes("Replay after reconnect notice")),
    ).toBe(true);
    expect(engine.store.watch(steerWatch.id)!.interactive_cursor).toBeGreaterThanOrEqual(replayEvent.id);
    daemonExt2.disconnect();

    // Deterministic >200 matching-notice replay + out-of-order ack + live delivery ordering + independent card bypass.
    const cursorBefore210 = engine.store.watch(steerWatch.id)!.interactive_cursor;
    const inserted210Ids: number[] = [];
    for (let i = 0; i < 210; i += 1) {
      const row = engine.store.insertEvent({ taskKey: task.key, kind: "steered", actor: "person", body: `match-${i}` });
      inserted210Ids.push(row.id);
    }
    const client = await DaemonClient.connect({ socketPath: daemon.socketPath, token: delToken });
    expect(client).not.toBeNull();
    const pushedEvents: Array<{ id?: number; kind: string; body: string }> = [];
    const rawSub = await client!.subscribeEvents((ev) => {
      pushedEvents.push({ id: ev.id, kind: ev.kind, body: ev.body });
    });
    // Page 1 is strictly bounded to 128 matching events in ascending ID order.
    expect(rawSub.replay.length).toBe(128);
    expect(rawSub.replay.map((ev) => ev.id)).toEqual(inserted210Ids.slice(0, 128));

    // Live steered event #211 emitted while backlog is paused is NOT delivered ahead of replay.
    engine.steer(task.key, "Live-211-during-replay", null);
    await engine.settled();
    const live211 = engine.store.events(task.key).find((ev) => ev.kind === "steered" && ev.body === "Live-211-during-replay")!;
    expect(live211).toBeDefined();
    expect(pushedEvents.some((ev) => ev.body === "Live-211-during-replay")).toBe(false);

    // Out-of-order ack: acking entries 1..127 BEFORE entry 0 does NOT advance interactive_cursor past entry 0.
    for (let i = 1; i < rawSub.replay.length; i += 1) {
      await client!.ackEvent(rawSub.replay[i]!.id!);
    }
    expect(engine.store.watch(steerWatch.id)!.interactive_cursor).toBe(cursorBefore210);

    // Acking entry 0 commits the entire contiguous 128-event prefix AND pumps page 2 (remaining 82 + Live-211) in order.
    await client!.ackEvent(rawSub.replay[0]!.id!);
    const expectedPage2Ids = [...inserted210Ids.slice(128), live211.id];
    for (let i = 0; i < 100 && pushedEvents.filter((ev) => ev.kind === "steered").length < expectedPage2Ids.length; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const page2Steered = pushedEvents.filter((ev) => ev.kind === "steered");
    expect(page2Steered.map((ev) => ev.id)).toEqual(expectedPage2Ids);
    for (const ev of page2Steered) {
      await client!.ackEvent(ev.id!);
    }
    expect(engine.store.watch(steerWatch.id)!.interactive_cursor).toBeGreaterThanOrEqual(live211.id);

    // Once caught up, a subsequent live steered event #212 delivers immediately.
    engine.steer(task.key, "Live-212-after-catchup", null);
    await engine.settled();
    for (let i = 0; i < 50 && !pushedEvents.some((ev) => ev.body === "Live-212-after-catchup"); i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const live212 = pushedEvents.find((ev) => ev.body === "Live-212-after-catchup");
    expect(live212).toBeDefined();
    await client!.ackEvent(live212!.id!);
    expect(engine.store.watch(steerWatch.id)!.interactive_cursor).toBeGreaterThanOrEqual(live212!.id!);
    rawSub.unsubscribe();
    client!.close();

    // Reconnect daemonExt2 for the task-end cancellation check below.
    const daemonPi3 = createFakePiApi();
    const daemonExt3 = registerDaemonFactoryExtension(
      daemonPi3.api as never,
      OPERATIONS,
      { dataDir: daemon.paths.dataDir, socketPath: daemon.socketPath, token: delToken },
      { role: "any", sandbox: { policy: { role: "delegate" } } },
    );
    const sessionStart3 = daemonPi3.handlers.get("session_start")?.[0];
    await sessionStart3?.({}, { ui: { setStatus: () => undefined, notify: () => undefined }, sessionManager: { getBranch: () => [] } });

    // Reserved watch does not leak events via fallback scope when all watches for a thread are reserved.
    const reservedWatcher = "thr_reserved_only";
    const rw = engine.watch({ task: task.key, kinds: ["steered"] }, { threadId: reservedWatcher, vouched: true });
    engine.store.addRoleSwap({
      id: "swap_res_test",
      taskKey: task.key,
      projectId: "demo",
      stageId: null,
      round: null,
      role: "worker",
      fromThreadId: reservedWatcher,
      providerId: WORKER.providerId,
      model: WORKER.model,
      reason: "test",
      actorKind: "human",
      actorThreadId: null,
      reservedWatchIds: [rw.id],
      retainedWatches: [],
    });
    expect(engine.canReceiveEvent(reservedWatcher, task.key)).toBe(false);
    expect(
      engine.matchEventForThread(reservedWatcher, {
        id: 999999,
        taskKey: task.key,
        kind: "steered",
        actor: "person",
        body: "Should not leak",
        at: Date.now(),
      }).allow,
    ).toBe(false);
    engine.store.supersedeRoleSwap("swap_res_test", "cleanup");

    // Ref-counted interactive subscriber: 2 sockets keep card held when 1 disconnects; disconnecting the last escalates.
    const refThread = "thr_ref_holder";
    const unregA = engine.registerInteractiveSubscriber(refThread);
    const unregB = engine.registerInteractiveSubscriber(refThread);
    engine.setTaskLead(task.key, refThread, null);
    const refWorker = engine.task(task.key).worker_thread_id!;
    const refCard = engine.ask(
      { threadId: refWorker, vouched: true },
      { question: "Ref count check?", options: [{ id: "ok", label: "OK" }] },
    );
    await engine.settled();
    expect(engine.store.card(refCard.id)!.holder_thread_id).toBe(refThread);
    unregA();
    await engine.settled();
    expect(engine.store.card(refCard.id)!.holder_thread_id).toBe(refThread);
    unregB();
    await engine.settled();
    expect(engine.store.card(refCard.id)!.holder_thread_id).not.toBe(refThread);
    engine.setTaskLead(task.key, null, null);

    // Cancelling the watched task removes the interactive delegate's task-end watch even though `kinds` excluded `cancelled`.
    engine.cancel(task.key, null);
    await engine.settled();
    for (let i = 0; i < 50 && engine.store.watch(taskEndWatch.id) !== null; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(engine.store.watch(taskEndWatch.id)).toBeNull();
    daemonExt3.disconnect();
  });

  it("enforces project protected-paths from PIF-7 in extension tool_call guard and displays card holders/escalations in pi-tui", async () => {
    const h = await setup();
    const { engine } = h.factory;
    engine.addProject({ id: "demo", repoPath: h.repo, keyPrefix: "DM", pipeline: PIPELINE_HUMAN_GATE });
    engine.setProtectedPaths("demo", { add: [".github/**", "config/secrets.yml", "..secret"] }, null);

    // 1. In-process extension tool_call guard enforces project protected-paths dynamically.
    const fakePi = createFakePiApi();
    const ext = registerFactoryExtension(fakePi.api as never, OPERATIONS, h.factory);
    const toolCallHandlers = fakePi.handlers.get("tool_call") ?? [];
    expect(toolCallHandlers.length).toBeGreaterThan(0);

    const blockedWrite = await toolCallHandlers[0]!(
      { toolName: "write", input: { path: ".github/workflows/ci.yml" } },
      { cwd: h.repo },
    );
    expect(blockedWrite).toMatchObject({ block: true });
    expect((blockedWrite as { reason: string }).reason).toContain(".github/**");

    // Filenames starting with `..` inside the repo root are NOT treated as outside the root.
    const blockedDotDotFile = await toolCallHandlers[0]!(
      { toolName: "write", input: { path: "..secret" } },
      { cwd: h.repo },
    );
    expect(blockedDotDotFile).toMatchObject({ block: true });
    expect((blockedDotDotFile as { reason: string }).reason).toContain("..secret");

    const allowedWrite = await toolCallHandlers[0]!(
      { toolName: "write", input: { path: "src/app.ts" } },
      { cwd: h.repo },
    );
    expect(allowedWrite).toBeUndefined();
    ext.disconnect();

    // 2. Daemon-backed extension also enforces project protected-paths via protected_paths RPC.
    const daemon = await DaemonServer.start({ dataDir: join(h.root, "daemon"), factory: h.factory, closeHostOnShutdown: false });
    daemons.push(daemon);
    const daemonPi = createFakePiApi();
    const daemonExt = registerDaemonFactoryExtension(
      daemonPi.api as never,
      OPERATIONS,
      { dataDir: daemon.paths.dataDir, socketPath: daemon.socketPath, token: daemon.humanToken },
    );
    const sessionStart = daemonPi.handlers.get("session_start")?.[0];
    await sessionStart?.({}, { ui: { setStatus: () => undefined, notify: () => undefined }, sessionManager: { getBranch: () => [] } });
    const daemonToolCall = daemonPi.handlers.get("tool_call")?.[0]!;
    const daemonBlocked = await daemonToolCall(
      { toolName: "edit", input: { path: "config/secrets.yml" } },
      { cwd: h.repo },
    );
    expect(daemonBlocked).toMatchObject({ block: true });
    expect((daemonBlocked as { reason: string }).reason).toContain("config/secrets.yml");
    daemonExt.disconnect();

    // 3. pi-tui displays card holder and escalation reason in task board details and card answer modal.
    const unregTuiLead = engine.registerInteractiveSubscriber("thr_lead");
    const unregTuiDel = engine.registerInteractiveSubscriber("thr_del");
    engine.setProjectDelegate("demo", "thr_del", null);
    const task = engine.createTask({ projectId: "demo", title: "TUI card visibility", brief: "Check TUI.", proofs: [], leadThreadId: "thr_lead" }, null);
    await engine.settled();

    // Escalate a normal ask card to delegate so hand_up_reason is set.
    const workerId = engine.task(task.key).worker_thread_id!;
    const askCard = engine.ask(
      { threadId: workerId, vouched: true },
      {
        question: "Need schema decision?",
        options: [
          { id: "a", label: "Option A" },
          { id: "b", label: "Option B" },
        ],
      },
    );
    engine.decide(askCard.id, { handUp: "Needs delegate sign-off" }, { threadId: "thr_lead", vouched: true });
    // Also open a second card so openCardAnswerModal displays the selection list with holder/escalation labels.
    engine.ask(
      { threadId: workerId, vouched: true },
      {
        question: "Second question?",
        options: [
          { id: "x", label: "X" },
          { id: "y", label: "Y" },
        ],
      },
    );

    let renderedLines: string[] = [];
    await openTaskBoardOverlay(
      {
        hasUI: true,
        ui: {
          notify: () => undefined,
          custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => { render: (w: number) => string[]; handleInput: (d: string) => void }) => {
            let result: unknown;
            const comp = factory({}, {}, {}, (v) => {
              result = v;
            });
            renderedLines = comp.render(120);
            comp.handleInput("q");
            return result;
          },
        } as never,
      },
      {
        listTasks: async () => engine.tasks(),
        getTask: async (k) => engine.describe(k),
        listCards: async (f) => engine.cards(f),
        listProviders: async () => h.host.providers.list(),
        recentEvents: () => [],
        decideCard: async () => "ok",
        swapThread: async () => "ok",
      },
      { initialState: { filter: "all", selectedTaskKey: task.key, detailOpen: true } },
    );
    const joined = renderedLines.join("\n");
    expect(joined).toContain("holder: delegate (thr_del)");
    expect(joined).toContain("Escalated: Needs delegate sign-off");

    const selectLabels: string[][] = [];
    await openCardAnswerModal(
      {
        hasUI: true,
        ui: {
          notify: () => undefined,
          select: async (_title: string, items: string[]) => {
            selectLabels.push(items);
            return undefined;
          },
          input: async () => undefined,
        } as never,
      },
      {
        listTasks: async () => engine.tasks(),
        getTask: async (k) => engine.describe(k),
        listCards: async (f) => engine.cards(f),
        listProviders: async () => h.host.providers.list(),
        recentEvents: () => [],
        decideCard: async () => "ok",
        swapThread: async () => "ok",
      },
      { taskKey: task.key },
    );
    expect(selectLabels[0]?.some((label) => label.includes("delegate (thr_del)") && label.includes("Needs delegate sign-off"))).toBe(true);
    unregTuiLead();
    unregTuiDel();
  });
});
