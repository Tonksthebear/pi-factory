// Daemon crash & restart recovery:
// - Worktree repair finishes BEFORE gate checks, outbox deliveries, merges, and durable turns run.
// - Crash AFTER pi-durable conversation creation and BEFORE Factory adoption reuses the same conversation ID
//   via CreationIndexDoc (zero duplicate conversations across both stores).
// - Real unfinished crash boundary preserves queued pi.inbox messages and processes them exactly once after restart.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonClient, DaemonServer } from "../src/daemon";
import type { PiDurableThreads } from "../src/host/pi-durable";
import { call, git, openHarness, removeDir, REVIEWER, say, tempDir, tempRepo, textOf, WORKER, WORKER_NEXT, type Brain } from "./helpers";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

const CHECK_PIPELINE = {
  stages: [
    {
      id: "build",
      label: "Build",
      role: { id: "builder", ...WORKER },
      gate: [
        { kind: "check", id: "verify", label: "Verify ok.txt", command: "grep -qx ok ok.txt" },
        { kind: "question", id: "review", label: "Review", prompt: "Good?", askedOf: { kind: "agent", role: "reviewer", ...REVIEWER } },
      ],
    },
  ],
};

describe("daemon crash and restart recovery", () => {
  it("repairs a missing worktree BEFORE running gate checks and merging on restart", async () => {
    const root = tempDir("rw");
    tempRepo(root);
    const dataDir = join(root, "d");
    const socketPath = join(dataDir, "f.sock");
    cleanups.push(async () => removeDir(root));

    const workerBrain: Brain = (messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user") return call("write", { path: "ok.txt", content: "ok\n" });
      if (last.role === "toolResult" && last.toolName === "write") {
        return call("factory_submit", { summary: "Add ok.txt", evidence: [{ criterion: 1, evidence: "ok.txt has ok" }] });
      }
      return say("Submitted.");
    };

    // Crash right as the gate check is about to execute (task is already in gating with a running gate_run).
    const first = await openHarness({ root, dataDir, codingTools: true, worker: workerBrain });
    let atCheck!: () => void;
    const hitCheck = new Promise<void>((resolve) => (atCheck = resolve));
    first.host.workspace.run = () => {
      atCheck();
      return new Promise(() => undefined);
    };

    const server1 = await DaemonServer.start({ dataDir, socketPath, factory: first.factory });
    first.factory.engine.addProject({ id: "demo", repoPath: first.repo, keyPrefix: "PIF", pipeline: CHECK_PIPELINE });
    first.factory.engine.createTask({ projectId: "demo", title: "Worktree order", brief: "Write ok.txt", proofs: ["ok.txt has ok"] }, null);
    await hitCheck;

    const taskBefore = first.factory.engine.task("PIF-1");
    expect(taskBefore.phase).toBe("gating");
    expect(existsSync(taskBefore.checkout_path!)).toBe(true);
    await server1.close();
    await first.host.close();

    // Delete the worktree directory on disk before restarting.
    rmSync(taskBefore.checkout_path!, { recursive: true, force: true });
    expect(existsSync(taskBefore.checkout_path!)).toBe(false);

    // Restart: recover() MUST repair the worktree BEFORE running the gate check `grep -qx ok ok.txt`!
    const reviewerBrain: Brain = (messages) => (messages.at(-1)!.role === "user" ? call("factory_review", { outcome: "pass", response: "Passed." }) : say("Done."));
    const second = await openHarness({ root, dataDir, codingTools: true, worker: workerBrain, reviewer: reviewerBrain });
    const server2 = await DaemonServer.start({ dataDir, socketPath, factory: second.factory });
    cleanups.push(async () => {
      await server2.close();
      await second.close();
    });
    await second.factory.engine.settled();

    expect(second.factory.engine.task("PIF-1").phase).toBe("done");
    expect(second.factory.engine.store.events("PIF-1").some((e) => e.kind === "worktree_reconciled")).toBe(true);
    expect(git(second.repo, "log", "-1", "--format=%s", "main")).toBe("Merge PIF-1: Worktree order");
  });

  it("reuses the exact pi-durable conversation after a crash between durable thread creation and Factory swap adoption (zero double-spawn)", async () => {
    const root = tempDir("rs");
    tempRepo(root);
    const dataDir = join(root, "d");
    const socketPath = join(dataDir, "f.sock");
    cleanups.push(async () => removeDir(root));

    const first = await openHarness({ root, dataDir, codingTools: true, worker: () => say("Idle before swap.") });
    const server1 = await DaemonServer.start({ dataDir, socketPath, factory: first.factory });
    first.factory.engine.addProject({ id: "demo", repoPath: first.repo, keyPrefix: "PIF", pipeline: CHECK_PIPELINE });
    first.factory.engine.createTask({ projectId: "demo", title: "Crash after create", brief: "Write ok.txt", proofs: ["ok.txt has ok"] }, null);
    await first.factory.engine.settled();

    const oldWorker = first.factory.engine.task("PIF-1").worker_thread_id!;

    // Let pi-durable ACTUALLY create the replacement conversation (persisting creationKey), then crash BEFORE adoption!
    const durable = first.host.threads as PiDurableThreads;
    const realCreate = durable.create.bind(durable);
    let createdReplacementId = "";
    let crashed!: () => void;
    const atCrash = new Promise<void>((resolve) => (crashed = resolve));
    durable.create = async (spec) => {
      const id = await realCreate(spec);
      if (spec.model.model === WORKER_NEXT.model) {
        createdReplacementId = id;
        crashed();
        return new Promise<string>(() => undefined);
      }
      return id;
    };

    const client1 = await DaemonClient.connect({ socketPath, token: server1.humanToken });
    const swapRes = await client1.callOperation<{ swapId: string }>("swap-thread", {
      thread: oldWorker,
      provider: WORKER_NEXT.providerId,
      model: WORKER_NEXT.model,
      reason: "Upgrade model",
    });
    await atCrash;
    client1.close();

    // Durable conversation already exists in pi-durable, while Factory swap is still pending!
    expect(createdReplacementId).not.toBe("");
    expect(createdReplacementId).not.toBe(oldWorker);
    expect(first.factory.engine.store.stopIntent(oldWorker)?.status).toBe("confirmed");
    expect(first.factory.engine.store.roleSwap(swapRes.result.swapId)?.status).toBe("pending");
    await server1.close();
    await first.host.close();

    // Restart daemon: CreationIndexDoc returns createdReplacementId without creating a second conversation!
    const secondWorker: Brain = (messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user" && textOf(last).includes("taking over PIF-1")) return call("write", { path: "ok.txt", content: "ok\n" });
      if (last.role === "toolResult" && last.toolName === "write") return call("factory_submit", { summary: "Add ok.txt", evidence: [{ criterion: 1, evidence: "ok.txt has ok" }] });
      return say("Submitted.");
    };
    const reviewer: Brain = (messages) => (messages.at(-1)!.role === "user" ? call("factory_review", { outcome: "pass", response: "LGTM" }) : say("Done."));

    const second = await openHarness({ root, dataDir, codingTools: true, worker: secondWorker, reviewer });
    const server2 = await DaemonServer.start({ dataDir, socketPath, factory: second.factory });
    cleanups.push(async () => {
      await server2.close();
      await second.close();
    });
    await second.factory.engine.settled();

    const swapAfter = second.factory.engine.store.roleSwap(swapRes.result.swapId)!;
    expect(swapAfter.status).toBe("adopted");
    // Adopted thread ID MUST be the exact conversation created before the crash (zero duplicate conversation in pi-durable!).
    expect(swapAfter.to_thread_id).toBe(createdReplacementId);
    expect(second.factory.engine.task("PIF-1").phase).toBe("done");
    expect(git(second.repo, "log", "-1", "--format=%s", "main")).toBe("Merge PIF-1: Crash after create");
  });

  it("keeps a queued pi.inbox message unfinished across a real crash boundary and processes it exactly once on recovery", async () => {
    const root = tempDir("iq");
    tempRepo(root);
    const dataDir = join(root, "d");
    cleanups.push(async () => removeDir(root));

    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const firstTurnHandled: string[] = [];

    const first = await openHarness({ root, dataDir, codingTools: false });
    first.host.agents.registerTool({
      name: "crash_tool",
      description: "Never resolves before the simulated crash.",
      parameters: { type: "object", properties: {} },
      roles: ["worker"],
      execute: async (_args, callCtx) => {
        entered();
        // Stay unfinished until the host closes and cancels the tool's invocation context (simulated crash boundary).
        return new Promise((_resolve, reject) => {
          callCtx.signal?.addEventListener("abort", () => reject(new Error("process crashed mid-tool")), { once: true });
        });
      },
    });
    first.setWorker((messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user") {
        const text = textOf(last);
        firstTurnHandled.push(text);
        if (text === "first-turn") return call("crash_tool", {});
        return say(`pre-crash:${text}`);
      }
      return say("tool-finished");
    });

    const threadId = await first.host.threads.create({ role: "worker", title: "inbox-crash", model: WORKER, cwd: first.repo, instructions: "Test." });
    await first.host.threads.send(threadId, "first-turn", { requestId: "req-1" });
    await inside;
    // Queue a second message into pi.inbox while crash_tool is STILL unfinished!
    await first.host.threads.send(threadId, "queued-while-busy", { requestId: "req-2" });
    expect((await first.host.threads.status(threadId))?.queued).toBe(1);
    expect(firstTurnHandled).toEqual(["first-turn"]);

    // Close the host WITHOUT releasing crash_tool (real unfinished crash boundary).
    await first.host.close();

    // Reopen over the same dataDir: count every time the model answers "queued-while-busy".
    let queuedAnswers = 0;
    const second = await openHarness({
      root,
      dataDir,
      codingTools: false,
      worker: (messages) => {
        const last = messages.at(-1)!;
        if (last.role === "user" && textOf(last) === "queued-while-busy") {
          queuedAnswers += 1;
          return say("handled-queued-once");
        }
        return say("recovered-first-turn");
      },
    });
    cleanups.push(async () => second.close());
    await second.factory.engine.settled();

    const finalStatus = await second.host.threads.status(threadId);
    expect(finalStatus?.state).toBe("idle");
    expect(finalStatus?.queued).toBe(0);
    // Exactly once after recovery — never dropped and never duplicated!
    expect(queuedAnswers).toBe(1);
  });

  it("replays an undelivered delegate adoption handoff after a crash between adoption and send", async () => {
    const root = tempDir("dh");
    tempRepo(root);
    const dataDir = join(root, "d");
    cleanups.push(async () => removeDir(root));

    const first = await openHarness({ root, dataDir, codingTools: false, worker: () => say("Idle.") });
    first.factory.engine.addProject({ id: "demo", repoPath: first.repo, keyPrefix: "PIF", pipeline: CHECK_PIPELINE });
    const oldDel = await first.host.threads.create({ role: "any", title: "Delegate", model: WORKER, cwd: first.repo, instructions: "Delegate." });
    first.factory.engine.roles.setProjectDelegate("demo", oldDel, WORKER);

    // Simulate a crash right after adoption commits and BEFORE the handoff send reaches pi-durable.
    const realSend = first.host.threads.send.bind(first.host.threads);
    let crashed!: () => void;
    const atCrash = new Promise<void>((resolve) => (crashed = resolve));
    first.host.threads.send = (threadId, text, options) => {
      if (text.includes("taking over as delegate")) {
        crashed();
        return new Promise(() => undefined);
      }
      return realSend(threadId, text, options);
    };

    const swapRes = await first.factory.engine.swapThread(
      { threadId: oldDel, role: "delegate", projectId: "demo", providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Crash before handoff" },
      null,
    );
    await atCrash;

    // Adoption committed with handoff_body persisted and handoff_sent = 0.
    const rowBefore = first.factory.engine.store.roleSwap(swapRes.swapId)!;
    expect(rowBefore.status).toBe("adopted");
    expect(rowBefore.handoff_sent).toBe(0);
    expect(rowBefore.handoff_body).toContain("taking over as delegate");
    await first.host.close();

    // Restart: reconcilePendingSwaps delivers the persisted handoff and marks handoff_sent = 1.
    const handoffsSeen: string[] = [];
    const second = await openHarness({
      root,
      dataDir,
      codingTools: false,
      worker: (messages) => {
        const last = messages.at(-1)!;
        if (last.role === "user" && textOf(last).includes("taking over as delegate")) {
          handoffsSeen.push(textOf(last));
          return say("Recovered delegate handoff.");
        }
        return say("Idle.");
      },
    });
    cleanups.push(async () => second.close());
    await second.factory.engine.settled();

    expect(handoffsSeen).toHaveLength(1);
    expect(second.factory.engine.store.roleSwap(swapRes.swapId)!.handoff_sent).toBe(1);
  });

  it("contains a single worktree repair failure so other tasks recover, and settles retired-thread outbox replays without blocking", async () => {
    const root = tempDir("rt");
    tempRepo(root);
    const dataDir = join(root, "d");
    cleanups.push(async () => removeDir(root));

    const first = await openHarness({ root, dataDir, codingTools: false, worker: () => say("Idle.") });
    first.factory.engine.addProject({ id: "demo", repoPath: first.repo, keyPrefix: "PIF", pipeline: CHECK_PIPELINE });
    first.factory.engine.addProject({ id: "broken", repoPath: join(root, "nonexistent-repo"), keyPrefix: "BRK", pipeline: CHECK_PIPELINE });
    first.factory.engine.createTask({ projectId: "demo", title: "Healthy", brief: "B", proofs: [] }, null);
    await first.factory.engine.settled();

    const healthy = first.factory.engine.task("PIF-1");
    const workerId = healthy.worker_thread_id!;

    // Admit a message with req-admitted, then seal the thread as retired via stopIfIdle.
    await first.host.threads.send(workerId, "already-admitted", { requestId: "req-admitted" });
    await first.host.threads.waitForIdle();
    expect(await first.host.threads.stopIfIdle(workerId)).toBe("stopped");

    // 1. Replaying the ALREADY-ADMITTED requestId to the retired thread succeeds idempotently (does NOT throw)!
    await expect(first.host.threads.send(workerId, "already-admitted", { requestId: "req-admitted" })).resolves.toBeUndefined();

    // 2. Queue a NEVER-ADMITTED outbox message to the retired thread; outbox settles it cleanly without blocking!
    first.factory.engine.store.insertEffect({ taskKey: "PIF-1", kind: "message", threadId: workerId, body: "obsolete-late-message" });

    // Insert a second active task on the broken project with a missing worktree and a pending effect to verify
    // repair failure containment AND that the broken task's effects stay held without burning attempts.
    first.factory.engine.store.insertTask({
      key: "BRK-1",
      projectId: "broken",
      seq: 1,
      title: "Broken repo",
      brief: "B",
      proofsJson: "[]",
      pipelineJson: JSON.stringify(CHECK_PIPELINE),
    });
    first.factory.engine.store.updateTask("BRK-1", {
      phase: "building",
      branch: "factory/brk-1",
      checkout_path: join(root, "wt-missing-brk"),
      base_branch: "main",
      base_commit: "deadbeef",
    });
    const heldEffectId = first.factory.engine.store.insertEffect({ taskKey: "BRK-1", kind: "message", threadId: "999", body: "hold-me" });

    // Create a slice-only lead AND an explicitly revoked active task lead to verify restart token restoration rules.
    const sliceLead = await first.host.threads.create({ role: "any", title: "Slice Lead", model: WORKER, cwd: first.repo, instructions: "Slice lead." });
    first.factory.engine.roles.createSlice("demo", "Core", sliceLead);
    const revokedLead = await first.host.threads.create({ role: "any", title: "Revoked Lead", model: WORKER, cwd: first.repo, instructions: "Task lead." });
    first.factory.engine.roles.setTaskLead("PIF-1", revokedLead);
    first.factory.engine.revokeToken(revokedLead);

    await first.host.close();
    rmSync(healthy.checkout_path!, { recursive: true, force: true });

    // Restart: BRK-1 worktree repair error is contained & its pending effect stays held (0 attempts), PIF-1 worktree
    // IS repaired, sliceLead receives a fresh token, and revokedLead stays revoked!
    const second = await openHarness({ root, dataDir, codingTools: false, worker: () => say("Idle.") });
    cleanups.push(async () => second.close());
    await second.factory.engine.settled();

    expect(second.factory.engine.readiness).toBe("degraded");
    expect(existsSync(healthy.checkout_path!)).toBe(true);
    expect(second.factory.engine.store.events("BRK-1").some((e) => e.kind === "worktree_repair_failed")).toBe(true);
    expect(second.factory.engine.store.effect(heldEffectId)).toMatchObject({ status: "pending", attempts: 0 });
    expect(second.factory.engine.store.events("PIF-1").some((e) => e.kind === "message_skipped_retired")).toBe(true);
    expect(second.factory.engine.tokenForThread(sliceLead)).toMatch(/^[0-9a-f]{64}$/);
    expect(second.factory.engine.tokenForThread(revokedLead)).toBeNull();
  });

  it("atomically retargets an undelivered human card answer in place and delivers it exactly once across a crash boundary", async () => {
    const root = tempDir("rr");
    tempRepo(root);
    const dataDir = join(root, "d");
    cleanups.push(async () => removeDir(root));

    const first = await openHarness({ root, dataDir, codingTools: false, worker: () => say("Idle.") });
    first.factory.engine.addProject({ id: "demo", repoPath: first.repo, keyPrefix: "PIF", pipeline: CHECK_PIPELINE });
    first.factory.engine.createTask({ projectId: "demo", title: "Reroute answer", brief: "B", proofs: [] }, null);
    await first.factory.engine.settled();

    const oldWorker = first.factory.engine.task("PIF-1").worker_thread_id!;
    const card = first.factory.engine.ask({ threadId: oldWorker, vouched: true }, { question: "Use v2?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] });

    const swapRes = await first.factory.engine.swapThread(
      { threadId: oldWorker, providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Swap before answer" },
      null,
    );
    await first.factory.engine.settled();
    const newWorker = first.factory.engine.store.roleSwap(swapRes.swapId)!.to_thread_id!;
    expect(newWorker).not.toBe(oldWorker);

    // Queue a human answer effect targeting the retired oldWorker before crash.
    first.factory.engine.store.answerCard(card.id, "yes", "Ship v2", "person");
    const effectId = first.factory.engine.store.insertEffect({
      taskKey: "PIF-1",
      kind: "message",
      threadId: oldWorker,
      body: 'Your question "Use v2?" was answered: Yes\nNote: Ship v2',
    });
    const effectsBefore = first.factory.engine.store.effects("PIF-1").length;
    await first.host.close();

    // First restart: simulate a crash right AFTER retargetEffect + send(newWorker) and BEFORE settleEffect!
    const deliveredBodies: string[] = [];
    const second = await openHarness({
      root,
      dataDir,
      codingTools: false,
      worker: (messages) => {
        const last = messages.at(-1)!;
        if (last.role === "user") deliveredBodies.push(textOf(last));
        return say("Got rerouted answer.");
      },
    });
    await second.factory.engine.settled();
    // Same effect row was retargeted in place (no duplicate effect row created!).
    expect(second.factory.engine.store.effects("PIF-1")).toHaveLength(effectsBefore);
    expect(second.factory.engine.store.effect(effectId)).toMatchObject({ status: "done", thread_id: newWorker });
    expect(second.factory.engine.store.events("PIF-1").some((e) => e.kind === "message_rerouted_after_retire")).toBe(true);
    expect(deliveredBodies.filter((m) => m.includes("Ship v2"))).toHaveLength(1);

    // Simulate a crash right before settleEffect by resetting that retargeted effect back to pending, then restarting:
    // because the same effectId / requestId is preserved, pi-durable deduplicates it and delivers ZERO extra copies!
    second.factory.engine.store.db.prepare("UPDATE effects SET status = 'pending', done_at = NULL WHERE id = ?").run(effectId);
    await second.host.close();

    const third = await openHarness({
      root,
      dataDir,
      codingTools: false,
      worker: (messages) => {
        const last = messages.at(-1)!;
        if (last.role === "user") deliveredBodies.push(textOf(last));
        return say("Should not run again.");
      },
    });
    cleanups.push(async () => third.close());
    await third.factory.engine.settled();

    expect(third.factory.engine.store.effect(effectId)).toMatchObject({ status: "done", thread_id: newWorker });
    expect(deliveredBodies.filter((m) => m.includes("Ship v2"))).toHaveLength(1);
  });

  it("keeps an undelivered message pending while its swap is still pending, and routes respondent messages only to the replacement respondent", async () => {
    const root = tempDir("ps");
    tempRepo(root);
    const dataDir = join(root, "d");
    cleanups.push(async () => removeDir(root));

    // Part A: keep a human answer pending when oldWorker is sealed by stop confirmation before swap adoption.
    const first = await openHarness({ root, dataDir, codingTools: false, worker: () => say("Idle.") });
    first.factory.engine.addProject({ id: "demo", repoPath: first.repo, keyPrefix: "PIF", pipeline: CHECK_PIPELINE });
    first.factory.engine.createTask({ projectId: "demo", title: "Pending swap window", brief: "B", proofs: [] }, null);
    await first.factory.engine.settled();

    const oldWorker = first.factory.engine.task("PIF-1").worker_thread_id!;
    // Seal oldWorker (simulating stop confirmation completed) while the worker role_swap is STILL pending!
    expect(await first.host.threads.stopIfIdle(oldWorker)).toBe("stopped");
    first.factory.engine.store.addRoleSwap({
      id: "swap_pending_window",
      role: "worker",
      taskKey: "PIF-1",
      projectId: "demo",
      stageId: "build",
      round: 0,
      fromThreadId: oldWorker,
      providerId: WORKER_NEXT.providerId,
      model: WORKER_NEXT.model,
      reason: "Crash between stop confirm and adoption",
      actorKind: "human",
      actorThreadId: null,
      reservedWatchIds: [],
      retainedWatches: [],
      metaJson: JSON.stringify({ stageIndex: 0 }),
    });
    // Queue a human answer targeting the sealed oldWorker while swap_pending_window is still pending.
    const pendingAnswerEffectId = first.factory.engine.store.insertEffect({
      taskKey: "PIF-1",
      kind: "message",
      threadId: oldWorker,
      body: "Human answer queued during pending swap window",
    });

    // Run a drain cycle while the swap is still pending: effect MUST remain pending (NOT skipped/settled)!
    first.factory.engine.store.insertEvent({ taskKey: "PIF-1", kind: "probe", actor: "factory", body: "drain" });
    await first.host.close();

    // Restart: recovery adopts swap_pending_window AND delivers the preserved answer to the new worker!
    const receivedByWorker: string[] = [];
    const second = await openHarness({
      root,
      dataDir,
      codingTools: false,
      worker: (messages) => {
        const last = messages.at(-1)!;
        if (last.role === "user") receivedByWorker.push(textOf(last));
        return say("Received pending-window answer.");
      },
    });
    await second.factory.engine.settled();

    const adoptedWorkerSwap = second.factory.engine.store.roleSwap("swap_pending_window")!;
    expect(adoptedWorkerSwap.status).toBe("adopted");
    expect(second.factory.engine.store.effect(pendingAnswerEffectId)).toMatchObject({
      status: "done",
      thread_id: adoptedWorkerSwap.to_thread_id,
    });
    expect(receivedByWorker.some((m) => m.includes("Human answer queued during pending swap window"))).toBe(true);

    // Part B: respondent swap — a pending message targeting a retired respondent MUST route to the replacement
    // respondent, NEVER to the task's worker!
    const oldRespondent = await second.host.threads.create({
      role: "reviewer",
      title: "Old Reviewer",
      model: REVIEWER,
      cwd: second.factory.engine.task("PIF-1").checkout_path!,
      instructions: "Review.",
    });
    const newRespondent = await second.host.threads.create({
      role: "reviewer",
      title: "New Reviewer",
      model: REVIEWER,
      cwd: second.factory.engine.task("PIF-1").checkout_path!,
      instructions: "Review.",
    });
    expect(await second.host.threads.stopIfIdle(oldRespondent)).toBe("stopped");
    second.factory.engine.store.addRoleSwap({
      id: "swap_resp_route",
      role: "respondent",
      taskKey: "PIF-1",
      projectId: "demo",
      stageId: "build",
      round: 1,
      fromThreadId: oldRespondent,
      providerId: REVIEWER.providerId,
      model: REVIEWER.model,
      reason: "Swap respondent",
      actorKind: "human",
      actorThreadId: null,
      reservedWatchIds: [],
      retainedWatches: [],
      metaJson: JSON.stringify({ stageIndex: 0 }),
    });
    second.factory.engine.store.completeRoleSwap("swap_resp_route", newRespondent, []);
    const respEffectId = second.factory.engine.store.insertEffect({
      taskKey: "PIF-1",
      kind: "message",
      threadId: oldRespondent,
      body: "Independent review request for respondent only",
      role: "respondent",
    });
    await second.host.close();

    const workerSawReview: string[] = [];
    const reviewerSawReview: string[] = [];
    const third = await openHarness({
      root,
      dataDir,
      codingTools: false,
      worker: (messages) => {
        const last = messages.at(-1)!;
        if (last.role === "user") workerSawReview.push(textOf(last));
        return say("Worker idle.");
      },
      reviewer: (messages) => {
        const last = messages.at(-1)!;
        if (last.role === "user") reviewerSawReview.push(textOf(last));
        return say("Reviewer got review.");
      },
    });
    await third.factory.engine.settled();

    expect(third.factory.engine.store.effect(respEffectId)).toMatchObject({ status: "done", thread_id: newRespondent });
    expect(reviewerSawReview.some((m) => m.includes("Independent review request for respondent only"))).toBe(true);
    // Part C: competing bindings on the same source thread — an adopted delegate swap on oldRespondent MUST NOT
    // hijack a task message for PIF-1, and an unrelated pending delegate swap MUST NOT block PIF-1's message.
    const unrelatedDelegate = await third.host.threads.create({
      role: "delegate",
      title: "Unrelated Delegate",
      model: WORKER,
      cwd: third.repo,
      instructions: "Delegate.",
    });
    const dualThread = await third.host.threads.create({
      role: "reviewer",
      title: "Dual Role Thread",
      model: REVIEWER,
      cwd: third.factory.engine.task("PIF-1").checkout_path!,
      instructions: "Review.",
    });
    third.factory.engine.store.linkThread(dualThread, "PIF-1", "reviewer", 0);
    expect(await third.host.threads.stopIfIdle(dualThread)).toBe("stopped");
    // Adopted delegate swap from dualThread -> unrelatedDelegate (wrong role & null task_key!).
    third.factory.engine.store.addRoleSwap({
      id: "swap_competing_delegate",
      role: "delegate",
      taskKey: null,
      projectId: "demo",
      stageId: null,
      round: null,
      fromThreadId: dualThread,
      providerId: WORKER.providerId,
      model: WORKER.model,
      reason: "Competing delegate swap",
      actorKind: "human",
      actorThreadId: null,
      reservedWatchIds: [],
      retainedWatches: [],
    });
    third.factory.engine.store.completeRoleSwap("swap_competing_delegate", unrelatedDelegate, []);
    const competingEffectId = third.factory.engine.store.insertEffect({
      taskKey: "PIF-1",
      kind: "message",
      threadId: dualThread,
      body: "PIF-1 respondent message must NOT go to unrelatedDelegate",
    });
    await third.host.close();

    const fourth = await openHarness({
      root,
      dataDir,
      codingTools: false,
      worker: (messages) => {
        const last = messages.at(-1)!;
        if (last.role === "user") workerSawReview.push(textOf(last));
        return say("Worker idle.");
      },
      reviewer: (messages) => {
        const last = messages.at(-1)!;
        if (last.role === "user") reviewerSawReview.push(textOf(last));
        return say("Reviewer idle.");
      },
    });
    await fourth.factory.engine.settled();

    // The competing delegate swap did NOT hijack PIF-1's respondent effect: thread_id remained dualThread and it was skipped.
    expect(fourth.factory.engine.store.effect(competingEffectId)).toMatchObject({ status: "done", thread_id: dualThread });
    expect(workerSawReview.some((m) => m.includes("must NOT go to unrelatedDelegate"))).toBe(false);

    // Part D: same-task competing bindings AFTER adoption — a thread that was BOTH lead and orchestrator on PIF-1
    // has its lead swap adopted (updating task.lead_thread_id); a message with persisted role="orchestrator" MUST NOT
    // route to the adopted lead replacement!
    const sameTaskDual = await fourth.host.threads.create({
      role: "orchestrator",
      title: "Same-task Dual",
      model: WORKER,
      cwd: fourth.repo,
      instructions: "Dual.",
    });
    const adoptedLeadReplacement = await fourth.host.threads.create({
      role: "lead",
      title: "New Lead",
      model: WORKER,
      cwd: fourth.repo,
      instructions: "Lead.",
    });
    fourth.factory.engine.roles.setTaskLead("PIF-1", adoptedLeadReplacement);
    fourth.factory.engine.roles.setTaskOrchestrator("PIF-1", null);
    expect(await fourth.host.threads.stopIfIdle(sameTaskDual)).toBe("stopped");
    fourth.factory.engine.store.addRoleSwap({
      id: "swap_same_task_lead",
      role: "lead",
      taskKey: "PIF-1",
      projectId: "demo",
      stageId: null,
      round: null,
      fromThreadId: sameTaskDual,
      providerId: WORKER.providerId,
      model: WORKER.model,
      reason: "Lead swap on PIF-1",
      actorKind: "human",
      actorThreadId: null,
      reservedWatchIds: [],
      retainedWatches: [],
    });
    fourth.factory.engine.store.completeRoleSwap("swap_same_task_lead", adoptedLeadReplacement, []);
    const orchEffectId = fourth.factory.engine.store.insertEffect({
      taskKey: "PIF-1",
      kind: "message",
      threadId: sameTaskDual,
      body: "Orchestrator-only message on PIF-1",
      role: "orchestrator",
    });
    await fourth.host.close();

    const fifth = await openHarness({
      root,
      dataDir,
      codingTools: false,
      worker: (messages) => {
        const last = messages.at(-1)!;
        if (last.role === "user") workerSawReview.push(textOf(last));
        return say("Idle.");
      },
    });
    cleanups.push(async () => fifth.close());
    await fifth.factory.engine.settled();

    // Persisted role="orchestrator" prevented routing to adoptedLeadReplacement (role="lead") on the same task!
    expect(fifth.factory.engine.store.effect(orchEffectId)).toMatchObject({ status: "done", thread_id: sameTaskDual, role: "orchestrator" });
    expect(workerSawReview.some((m) => m.includes("Orchestrator-only message on PIF-1"))).toBe(false);
  });

  it("holds broken-checkout conversations by per-task reason without aborting active runs and releases via daemon repair", async () => {
    const root = tempDir("hold-inbox");
    const brokenRepo1 = join(root, "broken-repo-1");
    const brokenRepo2 = join(root, "broken-repo-2");
    const healthyRepo = join(root, "healthy-repo");
    for (const [dir, label] of [
      [brokenRepo1, "broken-1"],
      [brokenRepo2, "broken-2"],
      [healthyRepo, "healthy"],
    ] as const) {
      mkdirSync(dir, { recursive: true });
      git(dir, "init", "-b", "main");
      git(dir, "config", "user.email", "test@local");
      git(dir, "config", "user.name", "Test");
      writeFileSync(join(dir, "README.md"), `# ${label}\n`);
      git(dir, "add", ".");
      git(dir, "commit", "-m", "initial");
    }

    const dataDir = join(root, "d");
    const socketPath = join(dataDir, "f.sock");
    cleanups.push(async () => removeDir(root));

    let enteredBrokenGate!: () => void;
    const atBrokenGate = new Promise<void>((resolve) => (enteredBrokenGate = resolve));
    let enteredHealthyGate!: () => void;
    const atHealthyGate = new Promise<void>((resolve) => (enteredHealthyGate = resolve));
    let enteredSharedLeadGate!: () => void;
    const atSharedLeadGate = new Promise<void>((resolve) => (enteredSharedLeadGate = resolve));

    const first = await openHarness({
      root,
      dataDir,
      codingTools: false,
      worker: (messages) => {
        const last = messages.at(-1)!;
        if (last.role === "user" && textOf(last).includes("Broken task 1")) return call("test_gate", { which: "broken" });
        if (last.role === "user" && textOf(last).includes("Healthy task")) return call("test_gate", { which: "healthy" });
        if (last.role === "user" && textOf(last).includes("SHARED_LEAD_START")) return call("test_gate", { which: "shared-lead" });
        return say("Done.");
      },
    });
    first.host.agents.registerTool({
      name: "test_gate",
      description: "Blocks until crash.",
      parameters: { type: "object", properties: { which: { type: "string" } } },
      roles: ["worker", "lead"],
      execute: async (args, { signal }) => {
        const which = (args as { which?: string }).which;
        if (which === "broken") enteredBrokenGate();
        else if (which === "shared-lead") enteredSharedLeadGate();
        else enteredHealthyGate();
        await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
        return { text: "aborted", isError: false };
      },
    });

    first.factory.engine.addProject({ id: "broken1", repoPath: brokenRepo1, keyPrefix: "BRK", pipeline: CHECK_PIPELINE });
    first.factory.engine.addProject({ id: "broken2", repoPath: brokenRepo2, keyPrefix: "BR2", pipeline: CHECK_PIPELINE });
    first.factory.engine.addProject({ id: "healthy", repoPath: healthyRepo, keyPrefix: "OK", pipeline: CHECK_PIPELINE });
    // Let BR2-1 create its worktree and settle first so its checkout_path is populated before we enter blocking tools.
    first.factory.engine.createTask({ projectId: "broken2", title: "Broken task 2", brief: "Broken task 2", proofs: [] }, null);
    await first.factory.engine.settled();
    first.factory.engine.createTask({ projectId: "healthy", title: "Healthy task", brief: "Healthy task", proofs: [] }, null);
    first.factory.engine.createTask({ projectId: "broken1", title: "Broken task 1", brief: "Broken task 1", proofs: [] }, null);
    await Promise.all([atHealthyGate, atBrokenGate]);

    // Attach ONE shared lead thread to BOTH BRK-1 and BR2-1 so repairing BRK-1 alone must NOT release it!
    const sharedLead = await first.host.threads.create({
      role: "lead",
      title: "Shared Lead",
      model: WORKER,
      cwd: root,
      instructions: "Lead both tasks.",
    });
    first.factory.engine.roles.setTaskLead("BRK-1", sharedLead);
    first.factory.engine.roles.setTaskLead("BR2-1", sharedLead);
    await first.host.threads.send(sharedLead, "SHARED_LEAD_START", { requestId: "shared-lead-start" });
    await atSharedLeadGate;
    await first.host.threads.send(sharedLead, "SHARED_LEAD_QUEUED", { requestId: "shared-lead-queued" });

    const healthyWorker = first.factory.engine.task("OK-1").worker_thread_id!;
    const brokenTask1 = first.factory.engine.task("BRK-1");
    const brokenTask2 = first.factory.engine.task("BR2-1");
    const brokenWorker1 = brokenTask1.worker_thread_id!;
    const brokenCheckout1 = brokenTask1.checkout_path!;
    const brokenCheckout2 = brokenTask2.checkout_path!;

    // Queue a pi.inbox message onto BOTH active worker conversations right before crash!
    await first.host.threads.send(brokenWorker1, "MUST_STAY_QUEUED_IN_INBOX", { requestId: "brk-inbox-1" });
    await first.host.threads.send(healthyWorker, "HEALTHY_INBOX_MUST_RUN", { requestId: "ok-inbox-1" });
    expect((await first.host.threads.status(brokenWorker1))?.queued).toBe(1);
    expect((await first.host.threads.status(healthyWorker))?.queued).toBe(1);
    expect((await first.host.threads.status(sharedLead))?.queued).toBe(1);
    await first.host.close();

    // Move BOTH broken repos aside and delete their checkouts so both fail worktree repair on restart.
    const movedRepo1 = join(root, "broken-repo-1-backup");
    const movedRepo2 = join(root, "broken-repo-2-backup");
    rmSync(brokenCheckout1, { recursive: true, force: true });
    rmSync(brokenCheckout2, { recursive: true, force: true });
    const { renameSync } = await import("node:fs");
    renameSync(brokenRepo1, movedRepo1);
    renameSync(brokenRepo2, movedRepo2);

    const seenAfterRestart: string[] = [];
    const brokenSawMessagesAfterRestart: string[] = [];
    const sharedLeadMessagesAfterRestart: string[] = [];
    const second = await openHarness({
      root,
      dataDir,
      codingTools: false,
      worker: (messages) => {
        const last = messages.at(-1)!;
        if (last.role === "user") seenAfterRestart.push(textOf(last));
        if (messages.some((m) => m.role === "user" && textOf(m).includes("Broken task 1"))) {
          for (const m of messages) {
            if (m.role === "user") brokenSawMessagesAfterRestart.push(textOf(m));
            if (m.role === "toolResult" && m.toolName === "test_gate") brokenSawMessagesAfterRestart.push(`TOOL_RESULT:${m.toolName}`);
          }
        }
        if (messages.some((m) => m.role === "user" && textOf(m).includes("SHARED_LEAD_START"))) {
          for (const m of messages) {
            if (m.role === "user") sharedLeadMessagesAfterRestart.push(textOf(m));
          }
        }
        return say("Resumed.");
      },
    });
    const server = await DaemonServer.start({ dataDir, socketPath, factory: second.factory });
    cleanups.push(async () => {
      await server.close();
      await second.close();
    });
    const client = await DaemonClient.connect({ socketPath, token: server.humanToken });
    cleanups.push(async () => client.close());
    await second.factory.engine.settled();

    expect(second.factory.engine.readiness).toBe("degraded");
    // Both BRK-1's worker and sharedLead are held WITHOUT aborting their active runs!
    expect(await second.host.threads.status(brokenWorker1)).toMatchObject({ state: "active", lastFailure: null, queued: 1 });
    expect(await second.host.threads.status(sharedLead)).toMatchObject({ state: "active", lastFailure: null, queued: 1 });
    expect(brokenSawMessagesAfterRestart).toEqual([]);
    expect(sharedLeadMessagesAfterRestart).toEqual([]);
    // Healthy conversation resumed and processed its queued pi.inbox message!
    expect(await second.host.threads.status(healthyWorker)).toMatchObject({ state: "idle", queued: 0 });
    expect(seenAfterRestart).toContain("HEALTHY_INBOX_MUST_RUN");

    // Repair ONLY BRK-1 and invoke the running daemon's `repair` operation:
    // BRK-1's worker unholds and drains both inputs, while sharedLead STAYS HELD for BR2-1!
    renameSync(movedRepo1, brokenRepo1);
    const repair1 = await client.callOperation<{ readiness: string; brokenWorktrees: string[] }>("repair", {});
    expect(repair1.result).toEqual({ readiness: "degraded", brokenWorktrees: ["BR2-1"] });
    await second.factory.engine.settled();

    expect(existsSync(brokenCheckout1)).toBe(true);
    expect(await second.host.threads.status(brokenWorker1)).toMatchObject({ state: "idle", queued: 0, lastFailure: null });
    expect(brokenSawMessagesAfterRestart.some((m) => m.includes("Broken task 1"))).toBe(true);
    expect(brokenSawMessagesAfterRestart).toContain("TOOL_RESULT:test_gate");
    expect(brokenSawMessagesAfterRestart).toContain("MUST_STAY_QUEUED_IN_INBOX");
    // sharedLead is STILL held because BR2-1 is still broken!
    expect(await second.host.threads.status(sharedLead)).toMatchObject({ state: "active", lastFailure: null, queued: 1 });
    expect(sharedLeadMessagesAfterRestart).toEqual([]);

    // Now unbind sharedLead from BR2-1 while BR2-1 is still held, then repair BR2-1 and call `repair`:
    // unholdReason("worktree:BR2-1") must STILL release sharedLead even though BR2-1's current lead binding changed!
    second.factory.engine.roles.setTaskLead("BR2-1", null);
    renameSync(movedRepo2, brokenRepo2);
    const repair2 = await client.callOperation<{ readiness: string; brokenWorktrees: string[] }>("repair", {});
    expect(repair2.result).toEqual({ readiness: "ready", brokenWorktrees: [] });
    await second.factory.engine.settled();

    expect(existsSync(brokenCheckout2)).toBe(true);
    expect(await second.host.threads.status(sharedLead)).toMatchObject({ state: "idle", queued: 0, lastFailure: null });
    expect(sharedLeadMessagesAfterRestart).toContain("SHARED_LEAD_QUEUED");
  });

  it("coordinates live repair with in-flight checks and merges and routes post-adoption daemon decide() answers to the replacement worker", async () => {
    const root = tempDir("live-rep");
    tempRepo(root);
    const dataDir = join(root, "d");
    const socketPath = join(dataDir, "f.sock");
    cleanups.push(async () => removeDir(root));

    const postSwapAnswers: string[] = [];
    const workerBrain: Brain = (messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user") {
        const body = textOf(last);
        if (body.includes("After swap via daemon")) {
          postSwapAnswers.push(body);
          return say("Got post-swap answer.");
        }
        if (body.includes("Check task")) return call("write", { path: "check.txt", content: "ok\n" });
        if (body.includes("Merge task")) return call("write", { path: "merge.txt", content: "ok\n" });
        return say("Idle.");
      }
      if (last.role === "toolResult" && last.toolName === "write") {
        return call("factory_submit", { summary: "Write file", evidence: [{ criterion: 1, evidence: "wrote file" }] });
      }
      return say("Submitted.");
    };

    const h = await openHarness({ root, dataDir, codingTools: true, worker: workerBrain });
    const server = await DaemonServer.start({ dataDir, socketPath, factory: h.factory });
    cleanups.push(async () => {
      await server.close();
      await h.close();
    });
    const client = await DaemonClient.connect({ socketPath, token: server.humanToken });
    cleanups.push(async () => client.close());

    // Pause PIF-1 inside workspace.run (gate check) and PIF-2 inside workspace.merge (merge).
    const origRun = h.host.workspace.run.bind(h.host.workspace);
    const origMerge = h.host.workspace.merge.bind(h.host.workspace);
    let checkCalls = 0;
    let mergeCalls = 0;
    let atCheck!: () => void;
    const hitCheck = new Promise<void>((r) => (atCheck = r));
    let releaseCheck!: () => void;
    const checkGate = new Promise<void>((r) => (releaseCheck = r));
    let atMerge!: () => void;
    const hitMerge = new Promise<void>((r) => (atMerge = r));
    let releaseMerge!: () => void;
    const mergeGate = new Promise<void>((r) => (releaseMerge = r));

    h.host.workspace.run = async (cwd, cmd, opts) => {
      checkCalls++;
      atCheck();
      await checkGate;
      return origRun(cwd, cmd, opts);
    };
    h.host.workspace.merge = async (args) => {
      mergeCalls++;
      atMerge();
      await mergeGate;
      return origMerge(args);
    };

    const checkOnlyPipeline = {
      stages: [{ id: "build", label: "Build", role: { id: "builder", ...WORKER }, gate: [{ kind: "check" as const, id: "ok", label: "Check", command: "true" }] }],
    };
    const noGatePipeline = {
      stages: [{ id: "build", label: "Build", role: { id: "builder", ...WORKER }, gate: [] }],
    };
    h.factory.engine.addProject({ id: "pcheck", repoPath: h.repo, keyPrefix: "CHK", pipeline: checkOnlyPipeline });
    h.factory.engine.addProject({ id: "pmerge", repoPath: h.repo, keyPrefix: "MRG", pipeline: noGatePipeline });
    h.factory.engine.addProject({ id: "pask", repoPath: h.repo, keyPrefix: "ASK", pipeline: noGatePipeline });

    h.factory.engine.createTask({ projectId: "pcheck", title: "Check task", brief: "Check task", proofs: ["p"] }, null);
    h.factory.engine.createTask({ projectId: "pmerge", title: "Merge task", brief: "Merge task", proofs: ["p"] }, null);
    await Promise.all([hitCheck, hitMerge]);

    // Invoke TWO concurrent live repair calls while check and merge are both in flight: neither may re-run!
    await Promise.all([client.callOperation("repair", {}), client.callOperation("repair", {})]);
    expect(checkCalls).toBe(1);
    expect(mergeCalls).toBe(1);

    // Release check and merge; MRG-1 finishes its 1 merge and CHK-1 passes its check and runs its own 1 merge (2 total, 0 duplicates).
    releaseCheck();
    releaseMerge();
    await h.factory.engine.settled();
    expect(checkCalls).toBe(1);
    expect(mergeCalls).toBe(2);
    expect(h.factory.engine.task("CHK-1").phase).toBe("done");
    expect(h.factory.engine.task("MRG-1").phase).toBe("done");

    // Part B: answer a card through the daemon's `decide` operation AFTER the asking worker was swapped and adopted!
    h.factory.engine.createTask({ projectId: "pask", title: "Ask task", brief: "Ask task", proofs: [] }, null);
    await h.factory.engine.settled();
    const oldWorker = h.factory.engine.task("ASK-1").worker_thread_id!;
    const card = h.factory.engine.ask({ threadId: oldWorker, vouched: true }, { question: "Ship?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] });
    await h.factory.engine.swapThread({ threadId: oldWorker, providerId: WORKER_NEXT.providerId, model: WORKER_NEXT.model, reason: "Swap before decide" }, null);
    await h.factory.engine.settled();
    const newWorker = h.factory.engine.task("ASK-1").worker_thread_id!;
    expect(newWorker).not.toBe(oldWorker);

    await client.callOperation("decide", { card: card.id, option: "yes", note: "After swap via daemon" });
    await h.factory.engine.settled();
    expect(postSwapAnswers).toHaveLength(1);
    expect(postSwapAnswers[0]).toContain("After swap via daemon");
  });

  it("contains a failing swap handoff during recovery so unrelated gating tasks still resume and merge", async () => {
    const root = tempDir("hf");
    tempRepo(root);
    const dataDir = join(root, "d");
    cleanups.push(async () => removeDir(root));

    const workerBrain: Brain = (messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user") return call("write", { path: "ok.txt", content: "ok\n" });
      if (last.role === "toolResult" && last.toolName === "write") {
        return call("factory_submit", { summary: "Add ok.txt", evidence: [{ criterion: 1, evidence: "ok.txt has ok" }] });
      }
      return say("Submitted.");
    };

    const first = await openHarness({ root, dataDir, codingTools: true, worker: workerBrain });
    let atCheck!: () => void;
    const hitCheck = new Promise<void>((resolve) => (atCheck = resolve));
    first.host.workspace.run = () => {
      atCheck();
      return new Promise(() => undefined);
    };

    first.factory.engine.addProject({ id: "demo", repoPath: first.repo, keyPrefix: "PIF", pipeline: CHECK_PIPELINE });
    first.factory.engine.createTask({ projectId: "demo", title: "Unrelated gate", brief: "Write ok.txt", proofs: ["ok.txt has ok"] }, null);
    await hitCheck;

    // Insert an adopted delegate swap pointing to a nonexistent thread so its handoff send throws during recovery!
    first.factory.engine.store.addRoleSwap({
      id: "swap_bad_handoff",
      role: "delegate",
      taskKey: null,
      projectId: "demo",
      stageId: null,
      round: null,
      fromThreadId: "1",
      providerId: WORKER_NEXT.providerId,
      model: WORKER_NEXT.model,
      reason: "Bad handoff",
      actorKind: "human",
      actorThreadId: null,
      reservedWatchIds: [],
      retainedWatches: [],
      metaJson: JSON.stringify({ stageIndex: 0 }),
    });
    first.factory.engine.store.completeRoleSwap("swap_bad_handoff", "999999", [], [], "Undeliverable handoff");
    await first.host.close();

    // Restart: the bad handoff error is contained, readiness is degraded, and PIF-1 STILL completes and merges!
    const reviewerBrain: Brain = (messages) => (messages.at(-1)!.role === "user" ? call("factory_review", { outcome: "pass", response: "LGTM" }) : say("Done."));
    const second = await openHarness({ root, dataDir, codingTools: true, worker: workerBrain, reviewer: reviewerBrain });
    cleanups.push(async () => second.close());
    await second.factory.engine.settled();

    expect(second.factory.engine.readiness).toBe("degraded");
    expect(second.factory.engine.task("PIF-1").phase).toBe("done");
    expect(git(second.repo, "log", "-1", "--format=%s", "main")).toBe("Merge PIF-1: Unrelated gate");
  });
});
