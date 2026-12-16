// Deterministic tests for the full-viewport 3-pane BB-style Factory workspace (`src/extension/dashboard.ts`),
// first-class Live Thread Console (`src/extension/thread-console.ts`), and `tell-person` delegate status notes.
import { stripTerminalSequences, visibleWidth as piVisibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { AgentThreadSummary, TaskDetail, ThreadTranscriptSnapshot } from "../src/engine/engine";
import { Forbidden } from "../src/errors";
import { AgentSubscriptionManager } from "../src/extension/agent-subscriptions";
import {
  LiveThreadConsole,
  openFactoryDashboard,
  registerFactoryExtension,
  resolveDashboardLayout,
  ThreadComposer,
  type FactoryDataSource,
} from "../src/extension/index";
import type { ThreadTranscriptUpdate } from "../src/host/types";
import { OPERATIONS } from "../src/operations";
import { commands, runCommandLine } from "../src/operations/registry";
import type { CardRow, ProjectDelegateRow, ProjectPersonNoteRow, ProjectRow, TaskRow } from "../src/store/store";
import { call, openHarness, removeDir, say, WORKER } from "./helpers";

function makeDarkTheme() {
  const fgCodes: Record<string, string> = {
    accent: "36",
    text: "37",
    muted: "90",
    dim: "2",
    success: "32",
    warning: "33",
    error: "31",
    borderAccent: "34",
    borderMuted: "90",
  };
  const bgCodes: Record<string, string> = {
    toolPendingBg: "48;5;236",
    selectedBg: "48;5;238",
  };
  return {
    fg: (color: string, text: string) => `\x1b[${fgCodes[color] ?? "37"}m${text}\x1b[39m`,
    bg: (color: string, text: string) => `\x1b[${bgCodes[color] ?? "40"}m${text}\x1b[49m`,
    bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
  };
}

function makeLightTheme() {
  const fgCodes: Record<string, string> = {
    accent: "34",
    text: "30",
    muted: "90",
    dim: "2",
    success: "32",
    warning: "33",
    error: "31",
    borderAccent: "34",
    borderMuted: "37",
  };
  const bgCodes: Record<string, string> = {
    toolPendingBg: "48;5;254",
    selectedBg: "48;5;251",
  };
  return {
    fg: (color: string, text: string) => `\x1b[${fgCodes[color] ?? "30"}m${text}\x1b[39m`,
    bg: (color: string, text: string) => `\x1b[${bgCodes[color] ?? "47"}m${text}\x1b[49m`,
    bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
  };
}

function makeProject(id = "pif", keyPrefix = "PIF"): ProjectRow {
  return {
    id,
    repo_path: `/tmp/${id}`,
    key_prefix: keyPrefix,
    next_seq: 20,
    default_pipeline_json: null,
    default_pipeline_id: "default",
    base_branch: "main",
    max_workers: null,
    protected_paths_json: "[]",
    shared_paths_json: "[]",
    overlap_policy: "wait",
    created_at: 1_700_000_000_000,
  };
}

function makeTask(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    key: "PIF-12",
    project_id: "pif",
    seq: 12,
    title: "Build dashboard workspace",
    brief: "Build full-viewport 3-pane workspace",
    proofs_json: "[]",
    pipeline_json: JSON.stringify({ stages: [{ id: "build", label: "Build", role: "worker", gate: [] }] }),
    pipeline_id: "default",
    parent_key: null,
    slice_id: null,
    scope_json: "[]",
    exclusive: 0,
    protected_paths_json: "[]",
    depends_on_json: "[]",
    priority: 0,
    paused: 0,
    request: null,
    unblocks_json: "[]",
    regresses_json: "[]",
    shaping_review: 0,
    shaped_kind: null,
    proposal_json: null,
    target_pipeline_id: null,
    phase: "building",
    slot_waiting: 0,
    stage_index: 0,
    round: 1,
    worker_thread_id: "10",
    branch: "bb/pif-12",
    checkout_path: "/tmp/wt/pif-12",
    base_branch: "main",
    base_commit: "abc1234",
    submitted_commit: null,
    summary: null,
    evidence_json: null,
    merged_commit: null,
    orchestrator_thread_id: null,
    lead_thread_id: null,
    lead_gen: 0,
    created_at: 1_700_000_000_000,
    updated_at: 1_700_000_000_000,
    ...overrides,
  };
}

function makeCard(overrides: Partial<CardRow> = {}): CardRow {
  return {
    id: "card-99",
    task_key: "PIF-12",
    kind: "ask",
    thread_id: "10",
    run_id: null,
    item_id: null,
    question: "Ship full-viewport overlay by default?",
    options_json: JSON.stringify([
      { id: "yes", label: "Yes, ship it" },
      { id: "no", label: "Keep modal" },
    ]),
    status: "open",
    answer: null,
    note: null,
    answered_by: null,
    holder_kind: "human",
    holder_thread_id: null,
    hand_up_reason: null,
    stop_card: 0,
    person_only: 1,
    escalation_json: "[]",
    created_at: 1_700_000_000_000,
    answered_at: null,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<ThreadTranscriptSnapshot> = {}): ThreadTranscriptSnapshot {
  return {
    threadId: "10",
    providerId: "anthropic",
    model: "claude-sonnet-4-6",
    reasoningLevel: "medium",
    permissionMode: "accept-edits",
    role: "worker",
    taskKey: "PIF-12",
    retired: false,
    hasEarlier: false,
    messages: [
      { id: "m1", role: "user", text: "Build the 3-pane workspace." },
      {
        id: "m2",
        role: "assistant",
        text: "Running the test suite and editing tui.ts.",
        toolCalls: [
          { callId: "c1", name: "bash", arguments: { command: "npm test" }, status: "done" },
          { callId: "c2", name: "edit_file", arguments: { path: "src/tui.ts" }, status: "done" },
        ],
      },
      { id: "m3", role: "toolResult", toolCallId: "c1", toolName: "bash", text: "42 tests passed cleanly.", isError: false },
      { id: "m4", role: "toolResult", toolCallId: "c2", toolName: "edit_file", text: "Updated 12 lines in src/tui.ts.", isError: false },
    ],
    live: {
      state: "active",
      queued: 0,
      turns: 2,
      activeTools: [{ callId: "c3", name: "bash", status: "running" }],
      streamingText: "Line 1 of live reply\nLine 2 verifying responsive widths...",
      lastFailure: null,
    },
    usage: {
      totalTokens: 2450,
      cost: 0.02,
      byModel: { "anthropic/claude-sonnet-4-6": { totalTokens: 2450, cost: 0.02 } },
    },
    ...overrides,
  };
}

function makeDetail(task: TaskRow, cards: CardRow[] = []): TaskDetail {
  return {
    task,
    pipeline: { stages: [{ id: "build", label: "Build", role: "worker", gate: [] }] } as unknown as TaskDetail["pipeline"],
    stage: { id: "build", label: "Build", role: "worker", gate: [] } as unknown as TaskDetail["stage"],
    children: [],
    reworkLinks: [],
    regressions: [],
    runs: [
      {
        id: 1,
        task_key: task.key,
        stage_index: 0,
        round: 1,
        commit_sha: "abc1234567890",
        status: "passed",
        item_index: 0,
        waiting_thread_id: null,
        waiting_card_id: null,
        submitter_model_json: null,
        created_at: 1_700_000_000_000,
        ended_at: 1_700_000_001_000,
        results: [],
      },
    ],
    cards,
    effects: [],
    threads: [
      {
        task_key: task.key,
        thread_id: task.worker_thread_id ?? "10",
        kind: "worker",
        stage_index: 0,
        retired: 0,
        created_at: 1_700_000_000_000,
        status: { threadId: task.worker_thread_id ?? "10", state: "active", queued: 0, activeTools: [], lastFailure: null },
        usage: { totalTokens: 2450, cost: 0.02, byModel: {} },
      },
    ],
  };
}

describe("tell-person delegate status notes", () => {
  it("enforces current vouched delegate authorization (rejecting human, non-delegate, and unvouched writes) and replaces one note per project", async () => {
    const h = await openHarness();
    try {
      const engine = h.factory.engine;
      engine.addProject({ id: "pif", repoPath: h.repo, keyPrefix: "PIF" });
      engine.setShapingAgent("pif", "orchestrator", WORKER, null);
      engine.setProjectDelegate("pif", "del-1", null);

      const services = { engine, host: h.host };
      const all = commands(OPERATIONS, services);

      // Reading works for the human before any note exists.
      const emptyRead = await runCommandLine(all, "tell-person pif", null);
      expect(emptyRead).toEqual({ ok: true, text: "pif has no Today status note." });

      // Human write, non-delegate write, and unvouched delegate write all throw Forbidden.
      expect(() => engine.tellPerson("pif", "Human note", null)).toThrow(Forbidden);
      expect(() => engine.tellPerson("pif", "Unauthorized note", { threadId: "worker-9", vouched: true })).toThrow(Forbidden);
      expect(() => engine.tellPerson("pif", "Unvouched note", { threadId: "del-1", vouched: false })).toThrow(Forbidden);

      const humanCmdWrite = await runCommandLine(all, 'tell-person pif "Human write"', null);
      expect(humanCmdWrite.ok).toBe(false);

      // Current vouched delegate succeeds and replaces on subsequent write.
      const first = engine.tellPerson("pif", "Gate checks are green; waiting on review.", { threadId: "del-1", vouched: true });
      expect(first.changed).toBe(true);
      expect(first.note.project).toBe("pif");
      expect(first.note.author_thread_id).toBe("del-1");
      expect(first.note.author_label).toBe("delegate (del-1)");
      expect(first.note.body).toBe("Gate checks are green; waiting on review.");

      const readAfter = await runCommandLine(all, "tell-person pif", null);
      expect(readAfter.ok).toBe(true);
      expect(readAfter.text).toContain("Gate checks are green; waiting on review.");

      // Delegate update replaces the single stored note for this project.
      const second = engine.tellPerson("pif", "Merged PIF-12, starting PIF-15.", { threadId: "del-1", vouched: true });
      expect(second.note.body).toBe("Merged PIF-12, starting PIF-15.");
      expect(engine.listPersonNotes()).toHaveLength(1);
      expect(engine.personNote("pif")?.body).toBe("Merged PIF-12, starting PIF-15.");
    } finally {
      await h.close();
      removeDir(h.root);
    }
  });
});

describe("ThreadComposer", () => {
  it("supports grapheme-safe cursor movement and deletion (including emojis), multi-line Shift+Enter/Alt+Enter, and sent-message history", () => {
    const composer = new ThreadComposer();

    // Emoji / grapheme cluster handling: one Backspace deletes the whole emoji cleanly.
    composer.handleInput("hi 👍");
    expect(composer.value).toBe("hi 👍");
    composer.handleInput("\x7f"); // Backspace
    expect(composer.value).toBe("hi ");

    // Step left across a multi-code-point emoji and delete forward cleanly.
    composer.setValue("a👨‍👩‍👧‍👦b");
    composer.handleInput("\x1b[D"); // Left past 'b'
    composer.handleInput("\x1b[D"); // Left past entire family emoji
    composer.handleInput("\x1b[3~"); // Delete removes entire emoji grapheme
    expect(composer.value).toBe("ab");

    // Home / End / insert / Backspace
    composer.handleInput("\x1b[H");
    expect(composer.cursor).toBe(0);
    composer.handleInput("X");
    expect(composer.value).toBe("Xab");
    composer.handleInput("\x7f");
    expect(composer.value).toBe("ab");
    composer.handleInput("\x1b[F");
    expect(composer.cursor).toBe(2);

    // Multi-line via Shift+Enter and Alt+Enter
    composer.handleInput("\x1b[13;2u"); // Shift+Enter
    composer.handleInput("line 2");
    composer.handleInput("\x1b\r"); // Alt+Enter
    composer.handleInput("line 3");
    expect(composer.value).toBe("ab\nline 2\nline 3");

    const sub = composer.handleInput("\r");
    expect(sub).toEqual({ action: "submit", value: "ab\nline 2\nline 3" });
    composer.recordSent("first message");
    composer.recordSent("second message");
    expect(composer.value).toBe("");

    // Up/Down history navigation when composer is empty
    composer.handleInput("\x1b[A");
    expect(composer.value).toBe("second message");
    composer.handleInput("\x1b[A");
    expect(composer.value).toBe("first message");
    composer.handleInput("\x1b[B");
    expect(composer.value).toBe("second message");
    composer.handleInput("\x1b[B");
    expect(composer.value).toBe("");
  });
});

describe("LiveThreadConsole isolation and optimistic echo", () => {
  it("isolates drafts and in-flight sends across thread switches, and keeps duplicate-text optimistic echo until a new message arrives", async () => {
    let resolveSteer!: (val: string) => void;
    let onUpdate10!: (u: ThreadTranscriptUpdate) => void;
    const snap10 = makeSnapshot({
      threadId: "10",
      messages: [{ id: "m1", role: "user", text: "retry" }],
      live: { state: "idle", queued: 0, turns: 1, activeTools: [], lastFailure: null },
    });
    const snap11 = makeSnapshot({
      threadId: "11",
      role: "orchestrator",
      taskKey: "PIF-13",
      messages: [{ id: "u1", role: "user", text: "Shape PIF-13" }],
      live: { state: "idle", queued: 0, turns: 1, activeTools: [], lastFailure: null },
    });

    const consoleCtrl = new LiveThreadConsole(
      {
        readThreadTranscript: async (id) => (id === "10" ? snap10 : snap11),
        subscribeThread: async (id, onUpdate) => {
          if (id === "10") onUpdate10 = onUpdate;
          return {
            subscribed: true as const,
            transcript: id === "10" ? snap10 : snap11,
            unsubscribe: () => {},
          };
        },
        steerTask: () =>
          new Promise<string>((resolve) => {
            resolveSteer = resolve;
          }),
        messageOrchestrator: async () => "Messaged",
        tellThread: async () => "Told",
      },
      () => {},
    );

    await consoleCtrl.loadThread("10");
    // Send "retry" even though "retry" already exists in history: optimistic echo MUST remain!
    consoleCtrl.handleInput("i");
    consoleCtrl.handleInput("retry");
    consoleCtrl.handleInput("\r");
    const renderedPending = consoleCtrl
      .renderPane(60, 24, makeDarkTheme(), { focused: true, zoomed: false })
      .map((l) => stripTerminalSequences(l))
      .join("\n");
    expect(renderedPending).toContain("You (sending…)");

    // Switch to thread 11 while thread 10's send is still in flight; draft & send state must reset.
    consoleCtrl.composer.setValue("stale draft");
    await consoleCtrl.loadThread("11");
    expect(consoleCtrl.composer.value).toBe("");
    expect(consoleCtrl.inputMode).toBe(false);

    // Late resolution of thread 10's send must NOT overwrite thread 11's status.
    resolveSteer("Steered PIF-12");
    await Promise.resolve();
    expect(consoleCtrl.statusMessage).toBe("");

    // Switch back to thread 10, send duplicate "retry", confirm echo disappears ONLY when new user message arrives.
    await consoleCtrl.loadThread("10");
    consoleCtrl.handleInput("i");
    consoleCtrl.handleInput("retry");
    consoleCtrl.handleInput("\r");
    resolveSteer("Steered PIF-12");
    await Promise.resolve();
    const stillEchoed = consoleCtrl
      .renderPane(60, 24, makeDarkTheme(), { focused: true, zoomed: false })
      .map((l) => stripTerminalSequences(l))
      .join("\n");
    expect(stillEchoed).toContain("You (sent)");

    // Now the real new user message arrives via live update -> optimistic echo reconciles away.
    // Even if an older user message is evicted at the retention cap (keeping user count unchanged),
    // ID-based matching still reconciles the optimistic echo cleanly!
    onUpdate10({
      threadId: "10",
      appendedMessages: [{ id: "m2", role: "user", text: "retry" }],
      live: { state: "idle", queued: 0, turns: 2, activeTools: [], lastFailure: null },
      usage: null,
    });
    const reconciled = consoleCtrl
      .renderPane(60, 24, makeDarkTheme(), { focused: true, zoomed: false })
      .map((l) => stripTerminalSequences(l))
      .join("\n");
    expect(reconciled).not.toContain("You (sent)");

    // Tool-only run (no streamingText) animates spinner frames over time even with zero transcript updates!
    vi.useFakeTimers();
    try {
      onUpdate10({
        threadId: "10",
        appendedMessages: [],
        live: {
          state: "active",
          queued: 0,
          turns: 2,
          activeTools: [{ callId: "c9", name: "bash", status: "running" }],
          lastFailure: null,
        },
        usage: null,
      });
      const frame1 = consoleCtrl
        .renderPane(60, 24, makeDarkTheme(), { focused: true, zoomed: false })
        .map((l) => stripTerminalSequences(l))
        .find((l) => l.includes("Active tools: bash (running)"))!;
      expect(frame1).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Active tools: bash \(running\)/);

      vi.advanceTimersByTime(120);
      const frame2 = consoleCtrl
        .renderPane(60, 24, makeDarkTheme(), { focused: true, zoomed: false })
        .map((l) => stripTerminalSequences(l))
        .find((l) => l.includes("Active tools: bash (running)"))!;
      expect(frame2).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Active tools: bash \(running\)/);
      expect(frame2).not.toBe(frame1);
    } finally {
      vi.useRealTimers();
    }
    consoleCtrl.dispose();
  });

  it("reconciles optimistic echo at 500-message eviction cap and keeps claimed IDs across updates for duplicate sends", async () => {
    // 1. Real 500-message eviction cap: 500 user messages already present; appending u-500 evicts u-0 (count stays 500).
    let onUpdateCap!: (u: ThreadTranscriptUpdate) => void;
    const capMessages = Array.from({ length: 500 }, (_, i) => ({
      id: `u-${i}`,
      role: "user" as const,
      text: i === 0 ? "same text" : `msg ${i}`,
    }));
    const snapCap = makeSnapshot({
      threadId: "cap",
      messages: capMessages,
      live: { state: "idle", queued: 0, turns: 1, activeTools: [], lastFailure: null },
    });
    const capCtrl = new LiveThreadConsole(
      {
        readThreadTranscript: async () => snapCap,
        subscribeThread: async (_id, onUpdate) => {
          onUpdateCap = onUpdate;
          return { subscribed: true as const, transcript: snapCap, unsubscribe: () => {} };
        },
        steerTask: async () => "Steered",
        messageOrchestrator: async () => "Messaged",
        tellThread: async () => "Told",
      },
      () => {},
    );
    await capCtrl.loadThread("cap");
    capCtrl.handleInput("i");
    capCtrl.handleInput("same text");
    capCtrl.handleInput("\r");
    await Promise.resolve();
    // Simulate arrival of u-500 which triggers 500-message eviction of u-0 inside applyThreadTranscriptUpdate
    onUpdateCap({
      threadId: "cap",
      appendedMessages: [{ id: "u-500", role: "user", text: "same text" }],
      live: { state: "idle", queued: 0, turns: 2, activeTools: [], lastFailure: null },
      usage: null,
    });
    expect(capCtrl.snapshot!.messages.length).toBe(500);
    expect(capCtrl.snapshot!.messages.filter((m) => m.role === "user").length).toBe(500);
    const capRendered = capCtrl
      .renderPane(60, 24, makeDarkTheme(), { focused: true, zoomed: false })
      .map((l) => stripTerminalSequences(l))
      .join("\n");
    expect(capRendered).not.toContain("You (sent)");
    capCtrl.dispose();

    // 2. Two identical sends before either arrives: first arrival removes ONLY the first echo, and a subsequent
    // live update must NOT reuse that same message ID to remove the second echo!
    let onUpdateDup!: (u: ThreadTranscriptUpdate) => void;
    const snapDup = makeSnapshot({
      threadId: "dup",
      messages: [],
      live: { state: "idle", queued: 0, turns: 0, activeTools: [], lastFailure: null },
    });
    const dupCtrl = new LiveThreadConsole(
      {
        readThreadTranscript: async () => snapDup,
        subscribeThread: async (_id, onUpdate) => {
          onUpdateDup = onUpdate;
          return { subscribed: true as const, transcript: snapDup, unsubscribe: () => {} };
        },
        steerTask: async () => "Steered",
        messageOrchestrator: async () => "Messaged",
        tellThread: async () => "Told",
      },
      () => {},
    );
    await dupCtrl.loadThread("dup");
    // Send 1
    dupCtrl.handleInput("i");
    dupCtrl.handleInput("ping");
    dupCtrl.handleInput("\r");
    await Promise.resolve();
    // Send 2 (same text before send 1 arrives in transcript)
    dupCtrl.handleInput("ping");
    dupCtrl.handleInput("\r");
    await Promise.resolve();

    // Arrival 1 removes first echo; second echo must remain even after another live update
    onUpdateDup({
      threadId: "dup",
      appendedMessages: [{ id: "m-1", role: "user", text: "ping" }],
      live: { state: "active", queued: 1, turns: 1, activeTools: [], lastFailure: null },
      usage: null,
    });
    onUpdateDup({
      threadId: "dup",
      appendedMessages: [],
      live: { state: "active", queued: 1, turns: 1, activeTools: [], lastFailure: null },
      usage: null,
    });
    const afterOne = dupCtrl
      .renderPane(60, 24, makeDarkTheme(), { focused: true, zoomed: false })
      .map((l) => stripTerminalSequences(l))
      .join("\n");
    expect(afterOne).toContain("You (sent)");

    // Arrival 2 removes second echo
    onUpdateDup({
      threadId: "dup",
      appendedMessages: [{ id: "m-2", role: "user", text: "ping" }],
      live: { state: "idle", queued: 0, turns: 2, activeTools: [], lastFailure: null },
      usage: null,
    });
    const afterTwo = dupCtrl
      .renderPane(60, 24, makeDarkTheme(), { focused: true, zoomed: false })
      .map((l) => stripTerminalSequences(l))
      .join("\n");
    expect(afterTwo).not.toContain("You (sent)");
    dupCtrl.dispose();
  });
});

describe("full-viewport 3-pane BB-style Factory workspace", () => {
  const fixedNow = 1_700_000_300_000; // 5 minutes after 1_700_000_000_000

  function makeWorkspaceDataSource(overrides: Partial<FactoryDataSource> = {}) {
    const tasks: TaskRow[] = [
      makeTask({ key: "PIF-12", title: "Goal: Dashboard UX", phase: "building", worker_thread_id: "10" }),
      makeTask({
        key: "PIF-13",
        seq: 13,
        parent_key: "PIF-12",
        title: "Child: Thread console",
        phase: "shaping",
        pipeline_json: JSON.stringify({ stages: [{ id: "shape", label: "Shaping", role: "orchestrator", gate: [] }] }),
        worker_thread_id: null,
        orchestrator_thread_id: "11",
      }),
      makeTask({
        key: "PIF-14",
        seq: 14,
        title: "Paused build task",
        phase: "building",
        paused: 1,
        worker_thread_id: null,
      }),
    ];
    const cards: CardRow[] = [
      makeCard({ id: "card-99", task_key: "PIF-12", holder_kind: "human", person_only: 1 }),
      // Delegate-held card must NOT appear in "Needs you" or hero count!
      makeCard({
        id: "card-100",
        task_key: "PIF-13",
        holder_kind: "delegate",
        holder_thread_id: "del-1",
        person_only: 0,
        question: "Delegate-held internal question?",
      }),
    ];
    const projects: ProjectRow[] = [makeProject("pif", "PIF")];
    const delegates: ProjectDelegateRow[] = [
      {
        project_id: "pif",
        thread_id: "del-1",
        provider_id: "anthropic",
        model: "claude-sonnet-4-6",
        gen: 1,
        updated_at: 1_700_000_000_000,
      },
    ];
    const notes: ProjectPersonNoteRow[] = [
      {
        project: "pif",
        author_thread_id: "del-1",
        author_label: "delegate (del-1)",
        body: "PIF-12 is in flight and waiting on your card decision.",
        updated_at: 1_700_000_180_000,
      },
    ];
    const agentThreads: AgentThreadSummary[] = [
      {
        threadId: "del-1",
        role: "delegate",
        targetLabel: "pif",
        taskKey: null,
        projectId: "pif",
        retired: false,
        model: "anthropic/claude-sonnet-4-6",
        tokens: 900,
        state: "idle",
        activeTool: null,
      },
      {
        threadId: "10",
        role: "worker",
        targetLabel: "PIF-12",
        taskKey: "PIF-12",
        projectId: "pif",
        retired: false,
        model: "anthropic/claude-sonnet-4-6",
        tokens: 2450,
        state: "active",
        activeTool: "bash",
      },
      {
        threadId: "rev-1",
        role: "reviewer",
        targetLabel: "PIF-12",
        taskKey: "PIF-12",
        projectId: "pif",
        retired: false,
        model: "openai/gpt-5.4",
        tokens: 1100,
        state: "active",
        activeTool: "read_file",
      },
      {
        threadId: "11",
        role: "orchestrator",
        targetLabel: "PIF-13",
        taskKey: "PIF-13",
        projectId: "pif",
        retired: false,
        model: "anthropic/claude-sonnet-4-6",
        tokens: 500,
        state: "idle",
        activeTool: null,
      },
    ];

    const threadSnapshots = new Map<string, ThreadTranscriptSnapshot>([
      ["10", makeSnapshot({ threadId: "10", role: "worker", taskKey: "PIF-12" })],
      ["11", makeSnapshot({ threadId: "11", role: "orchestrator", taskKey: "PIF-13", messages: [{ id: "u1", role: "user", text: "Shape PIF-13" }], live: { state: "idle", queued: 0, turns: 1, activeTools: [], lastFailure: null } })],
      ["rev-1", makeSnapshot({ threadId: "rev-1", role: "reviewer", taskKey: "PIF-12", providerId: "openai", model: "gpt-5.4", messages: [{ id: "r1", role: "assistant", text: "Reviewing diff." }], live: { state: "active", queued: 0, turns: 1, activeTools: [], lastFailure: null } })],
      ["del-1", makeSnapshot({ threadId: "del-1", role: "delegate", taskKey: null, messages: [{ id: "d1", role: "assistant", text: "Watching pif." }], live: { state: "idle", queued: 0, turns: 1, activeTools: [], lastFailure: null } })],
    ]);

    const threadUnsubs: string[] = [];
    const threadListeners = new Map<string, (u: ThreadTranscriptUpdate) => void>();
    const eventUnsubs: number[] = [];
    const steered: unknown[] = [];
    const decided: unknown[] = [];
    const swapped: unknown[] = [];
    const paused: string[] = [];
    const resumed: string[] = [];
    let metaCalls = 0;

    const dataSource: FactoryDataSource = {
      listTasks: async () => tasks,
      getTask: async (key) => {
        const t = tasks.find((x) => x.key === key) ?? tasks[0]!;
        return makeDetail(t, cards.filter((c) => c.task_key === t.key));
      },
      listCards: async () => cards,
      listProviders: async () => [{ providerId: "anthropic", models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }] }],
      loadDashboardMeta: async () => {
        metaCalls += 1;
        return { projects, delegates, notes, threads: agentThreads };
      },
      recentEvents: () => [],
      subscribeEvents: () => {
        const id = eventUnsubs.length + 1;
        return () => {
          eventUnsubs.push(id);
        };
      },
      decideCard: async (input) => {
        decided.push(input);
        return `Answered ${input.card} with ${input.option}`;
      },
      swapThread: async (input) => {
        swapped.push(input);
        return `Swapped ${input.thread ?? input.task} to ${input.provider}/${input.model}`;
      },
      pauseTask: async (input) => {
        paused.push(input.key);
        return `Paused ${input.key}`;
      },
      resumeTask: async (input) => {
        resumed.push(input.key);
        return `Resumed ${input.key}`;
      },
      readThreadTranscript: async (threadId) => threadSnapshots.get(threadId) ?? makeSnapshot({ threadId }),
      subscribeThread: async (threadId, onUpdate) => {
        threadListeners.set(threadId, onUpdate);
        return {
          subscribed: true as const,
          transcript: threadSnapshots.get(threadId) ?? makeSnapshot({ threadId }),
          unsubscribe: () => {
            threadUnsubs.push(threadId);
            threadListeners.delete(threadId);
          },
        };
      },
      steerTask: async (input) => {
        steered.push(input);
        return `Steered ${input.key}`;
      },
      messageOrchestrator: async (input) => `Messaged ${input.key}`,
      tellThread: async (input) => `Told ${input.thread}`,
      ...overrides,
    };

    return {
      dataSource,
      tasks,
      cards,
      threadUnsubs,
      threadListeners,
      eventUnsubs,
      steered,
      decided,
      swapped,
      paused,
      resumed,
      getMetaCalls: () => metaCalls,
    };
  }

  it("renders 3 panes at 140x40, 2 panes at 110x30, and 1 switchable pane at 80x24 with human-only Needs you, unpaused Running now, multi-line streaming body, and light/dark theme.bg", async () => {
    expect(resolveDashboardLayout(140).mode).toBe("wide");
    expect(resolveDashboardLayout(110).mode).toBe("medium");
    expect(resolveDashboardLayout(80).mode).toBe("narrow");

    for (const [themeName, theme, expectedBg] of [
      ["dark", makeDarkTheme(), "\x1b[48;5;236m"],
      ["light", makeLightTheme(), "\x1b[48;5;254m"],
    ] as const) {
      const { dataSource, threadUnsubs, eventUnsubs, threadListeners, getMetaCalls } = makeWorkspaceDataSource();
      let capturedOverlayOpts: any;

      const ctx = {
        hasUI: true,
        ui: {
          notify: () => {},
          select: async () => undefined,
          input: async () => undefined,
          custom: async (factory: any, opts: any) => {
            capturedOverlayOpts = opts;
            let result: any;
            const comp = await factory(
              { terminal: { rows: 40 }, requestRender: () => {} },
              theme,
              {},
              (r: any) => (result = r),
            );

            // Single dashboardMeta load per open
            expect(getMetaCalls()).toBe(1);

            const wideLines: string[] = comp.render(140);
            expect(wideLines.length, `${themeName} wide height`).toBe(40);
            for (const line of wideLines) {
              expect(piVisibleWidth(line), `${themeName} wide width`).toBeLessThanOrEqual(140);
              expect(line, `${themeName} wide opaque bg`).toContain(expectedBg);
            }
            const widePlain = wideLines.map((l) => stripTerminalSequences(l)).join("\n");
            // Human-only Needs you (delegate-held card-100 excluded!)
            expect(widePlain).toContain("1 card needs you");
            expect(widePlain).toContain("Needs you (1)");
            expect(widePlain).not.toContain("Delegate-held internal question?");
            // Running now excludes paused PIF-14 and shows stage labels
            expect(widePlain).toContain("● 2 running");
            expect(widePlain).toContain("Running now (2)");
            expect(widePlain).toContain("[Build]");
            expect(widePlain).toContain("[Shaping]");
            expect(widePlain).not.toContain("Paused build task");
            // Multi-line live streaming response renders ALL lines in conversation body
            expect(widePlain).toContain("Line 1 of live reply");
            expect(widePlain).toContain("Line 2 verifying responsive widths...");

            // Push live streaming update through recorded subscribeThread listener!
            threadListeners.get("10")!({
              threadId: "10",
              appendedMessages: [],
              live: {
                state: "active",
                queued: 0,
                turns: 2,
                activeTools: [],
                streamingText: "Fresh line A\nFresh line B\nFresh line C",
                lastFailure: null,
              },
              usage: null,
            });
            const afterLive = comp.render(140).map((l: string) => stripTerminalSequences(l)).join("\n");
            expect(afterLive).toContain("Fresh line A");
            expect(afterLive).toContain("Fresh line B");
            expect(afterLive).toContain("Fresh line C");

            // Medium (110x30): 2 panes + zoom from Center restores Center focus on Esc
            const medLines: string[] = comp.render(110);
            for (const line of medLines) expect(piVisibleWidth(line)).toBeLessThanOrEqual(110);
            comp.handleInput("z"); // zoom from center
            expect(comp.render(110).map((l: string) => stripTerminalSequences(l)).join("\n")).toContain("ZOOM");
            comp.handleInput("\x1b"); // Esc exits zoom -> focus returns to center (not hidden console)
            comp.handleInput("2"); // still responds in center
            expect(comp.render(110).map((l: string) => stripTerminalSequences(l)).join("\n")).toContain("[2:Work]");

            // Narrow (80x24): 2-line compact help bar with zero truncation
            const narrowLines: string[] = comp.render(80);
            for (const line of narrowLines) {
              expect(piVisibleWidth(line), `${themeName} narrow width`).toBeLessThanOrEqual(80);
              expect(line).toContain(expectedBg);
            }
            expect(stripTerminalSequences(narrowLines.at(-2)!)).not.toContain("…");
            expect(stripTerminalSequences(narrowLines.at(-1)!)).not.toContain("…");

            comp.handleInput("q");
            return result;
          },
        },
      };

      await openFactoryDashboard(ctx as never, dataSource, { now: () => fixedNow });
      expect(capturedOverlayOpts).toMatchObject({
        overlay: true,
        overlayOptions: { width: "100%", height: "100%", maxHeight: "100%" },
      });
      expect(threadUnsubs).toContain("10");
      expect(eventUnsubs).toHaveLength(1);
    }
  });

  it("runs inline card answer (c) and model swap (s) in place without closing workspace, targets exact reviewer thread, and blocks c/p on delegate thread", async () => {
    const { dataSource, decided, swapped, paused, threadUnsubs } = makeWorkspaceDataSource();
    let customCalls = 0;
    const waitNextNotify = () =>
      new Promise<void>((resolve) => {
        notifyResolvers.push(resolve);
      });
    const notifyResolvers: Array<() => void> = [];
    const flushTicks = async (count = 20) => {
      for (let i = 0; i < count; i += 1) await Promise.resolve();
    };

    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {
          notifyResolvers.shift()?.();
        },
        select: async (_title: string, opts: string[]) => opts[0],
        input: async () => "Confirmed in place",
        custom: async (factory: any) => {
          customCalls += 1;
          let result: any;
          const comp = await factory(
            { terminal: { rows: 36 }, requestRender: () => {} },
            makeDarkTheme(),
            {},
            (r: any) => (result = r),
          );

          // 1. Fresh Agents tab immediately discovers reviewer (rev-1) with model, tokens, and live tool!
          comp.handleInput("3");
          const agentsPlain = comp.render(140).map((l: string) => stripTerminalSequences(l)).join("\n");
          expect(agentsPlain).toContain("[reviewer]");
          expect(agentsPlain).toContain("openai/gpt-5.4");
          expect(agentsPlain).toContain("1,100 tok");
          expect(agentsPlain).toContain("read_file");

          // 2. Open delegate (index 0, taskKey: null) in Thread Console -> pressing `c` or `p` must NOT act on PIF-12!
          comp.handleInput("\r");
          await flushTicks();
          comp.handleInput("c");
          comp.handleInput("p");
          await flushTicks();
          expect(decided).toEqual([]);
          expect(paused).toEqual([]);

          // 3. Open reviewer (index 2: rev-1) -> press `s` to swap exact reviewer thread IN PLACE without closing workspace!
          comp.handleInput("3");
          comp.handleInput("j"); // worker 10
          comp.handleInput("j"); // reviewer rev-1
          comp.handleInput("\r"); // focus reviewer in Thread Console
          await flushTicks();
          const revUnsubsBeforeSwap = threadUnsubs.filter((id) => id === "rev-1").length;
          const swapDone = waitNextNotify();
          comp.handleInput("s");
          await swapDone;
          await flushTicks();
          expect(swapped).toEqual([
            {
              thread: "rev-1",
              role: "respondent",
              project: "pif",
              provider: "anthropic",
              model: "claude-sonnet-4-6",
              reason: "Confirmed in place",
            },
          ]);
          // Workspace remained open (Thread Console subscription to rev-1 not disposed, custom called only once)!
          expect(customCalls).toBe(1);
          expect(threadUnsubs.filter((id) => id === "rev-1").length).toBe(revUnsubsBeforeSwap);

          // 4. Press `c` in reviewer console (taskKey: PIF-12) -> answers card IN PLACE without closing workspace!
          const cardDone = waitNextNotify();
          comp.handleInput("c");
          await cardDone;
          await flushTicks();
          expect(decided).toEqual([{ card: "card-99", option: "yes", note: "Confirmed in place" }]);
          expect(customCalls).toBe(1);

          comp.handleInput("q");
          return result;
        },
      },
    };

    await openFactoryDashboard(ctx as never, dataSource, { now: () => fixedNow });
    expect(threadUnsubs).toContain("rev-1");
  });

  it("scrolls long Work lists while keeping expanded details pinned, and syncs Sidebar selection (including clearing console on threadless task)", async () => {
    const manyTasks: TaskRow[] = Array.from({ length: 18 }, (_, i) =>
      makeTask({
        key: `PIF-${i + 1}`,
        seq: i + 1,
        title: `Task number ${i + 1}`,
        phase: "building",
        worker_thread_id: i === 17 ? null : String(100 + i),
      }),
    );
    const { dataSource } = makeWorkspaceDataSource({
      listTasks: async () => manyTasks,
      listCards: async () => [],
    });

    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        select: async () => undefined,
        input: async () => undefined,
        custom: async (factory: any) => {
          let result: any;
          const comp = await factory(
            { terminal: { rows: 24 }, requestRender: () => {} },
            makeDarkTheme(),
            {},
            (r: any) => (result = r),
          );

          // Open Work tab, move down to PIF-18 (beyond 24-row viewport), then open Ticket View (`Enter`)
          comp.handleInput("2");
          for (let i = 0; i < 17; i += 1) comp.handleInput("j");
          await Promise.resolve();
          await Promise.resolve();
          const workListPlain = comp.render(140).map((l: string) => stripTerminalSequences(l)).join("\n");
          expect(workListPlain).toContain("PIF-18");
          // Thread console cleared because PIF-18 has no thread!
          expect(workListPlain).toContain("Select a task or agent thread");

          // Enter opens full BB-style Ticket View for PIF-18
          comp.handleInput("\r");
          await Promise.resolve();
          await Promise.resolve();
          const ticketPlain = comp.render(140).map((l: string) => stripTerminalSequences(l)).join("\n");
          expect(ticketPlain).toContain("PIF-18 — Task number 18");
          expect(ticketPlain).toContain("← Back to Work");

          // Select PIF-2 from Sidebar -> syncs Ticket View to PIF-2
          comp.handleInput("h"); // focus sidebar
          comp.handleInput("j"); // PIF-1
          comp.handleInput("j"); // PIF-2
          await Promise.resolve();
          await Promise.resolve();
          const syncedPlain = comp.render(140).map((l: string) => stripTerminalSequences(l)).join("\n");
          expect(syncedPlain).toContain("PIF-2 — Task number 2");

          comp.handleInput("q");
          return result;
        },
      },
    };

    await openFactoryDashboard(ctx as never, dataSource, { now: () => fixedNow });
  });

  it("validates quick New Task (n) and New Ticket (N) through real registered operations and cleans up if shutdown fires during initial load", async () => {
    const h = await openHarness();
    try {
      const engine = h.factory.engine;
      engine.addProject({ id: "pif", repoPath: h.repo, keyPrefix: "PIF" });
      engine.setShapingAgent("pif", "orchestrator", WORKER, null);

      const handlers = new Map<string, (args: string, ctx: any) => Promise<void>>();
      registerFactoryExtension(
        {
          registerTool: () => {},
          registerCommand: (name, opts) => {
            handlers.set(name, opts.handler as any);
          },
        },
        OPERATIONS,
        { engine, host: h.host },
      );

      const factoryCmd = handlers.get("factory")!;
      const notices: [string, string][] = [];
      const notifyResolvers: Array<() => void> = [];
      const waitNextNotify = () =>
        new Promise<void>((resolve) => {
          notifyResolvers.push(resolve);
        });
      const flushTicks = async (count = 20) => {
        for (let i = 0; i < count; i += 1) await Promise.resolve();
      };
      const inputs = [
        "Ship keyboard docs",
        "Document every workspace shortcut",
        "Investigate startup latency in daemon",
      ];
      let inputIdx = 0;

      const ctx = {
        hasUI: true,
        ui: {
          setStatus: () => {},
          notify: (text: string, level: string) => {
            notices.push([level, text]);
            notifyResolvers.shift()?.();
          },
          select: async (_title: string, opts: string[]) => opts[0],
          input: async () => inputs[inputIdx++],
          custom: async (factory: any) => {
            let result: any;
            const comp = await factory({ terminal: { rows: 30 }, requestRender: () => {} }, makeDarkTheme(), {}, (r: any) => (result = r));
            // Create task in place and wait for completion notice
            const taskNotified = waitNextNotify();
            comp.handleInput("n");
            await taskNotified;
            await flushTicks();
            // Create ticket in place and wait for completion notice
            const ticketNotified = waitNextNotify();
            comp.handleInput("N");
            await ticketNotified;
            await flushTicks();
            comp.handleInput("q");
            return result;
          },
        },
      };

      await factoryCmd("dashboard", ctx);
      const created = engine.tasks();
      expect(created.some((t) => t.title === "Ship keyboard docs" && t.brief === "Document every workspace shortcut")).toBe(true);
      expect(created.some((t) => t.request === "Investigate startup latency in daemon")).toBe(true);

      // Shutdown during initial load must NOT register a leaked event listener
      let eventSubCount = 0;
      let externalDispose: (() => void) | null = null;
      let resolveInitTasks!: (rows: TaskRow[]) => void;
      const { dataSource } = makeWorkspaceDataSource({
        listTasks: () =>
          new Promise<TaskRow[]>((resolve) => {
            resolveInitTasks = resolve;
          }),
        subscribeEvents: () => {
          eventSubCount += 1;
          return () => {};
        },
      });
      const openPromise = openFactoryDashboard(ctx as never, dataSource, {
        onRegisterDispose: (fn) => {
          externalDispose = fn;
          return () => {
            externalDispose = null;
          };
        },
      });
      externalDispose!();
      resolveInitTasks([]);
      await openPromise;
      expect(eventSubCount).toBe(0);
    } finally {
      await h.close();
      removeDir(h.root);
    }
  });

  it("hides overlay during dialogs and restores focus, aborts pending dialogs on shutdown, streams non-selected Agents rows, follows swap adoption, preserves multi-binding threads, and uses stage activity start for elapsed time", async () => {
    // 1. Multi-project delegate + multi-role binding preservation in engine.agentThreads()
    const h = await openHarness();
    try {
      const engine = h.factory.engine;
      engine.addProject({ id: "pif", repoPath: h.repo, keyPrefix: "PIF" });
      engine.addProject({ id: "other", repoPath: h.repo, keyPrefix: "OTH" });
      engine.setProjectDelegate("pif", "del-shared", null);
      engine.setProjectDelegate("other", "del-shared", null);
      const t = engine.createTask({ projectId: "pif", title: "Lead task", brief: "Brief", proofs: [], start: false }, null);
      engine.setTaskLead(t.key, "del-shared", null);

      const summaries = await engine.agentThreads();
      expect(summaries.filter((s) => s.threadId === "del-shared" && s.role === "delegate").map((s) => s.projectId).sort()).toEqual([
        "other",
        "pif",
      ]);
      expect(summaries.some((s) => s.threadId === "del-shared" && s.role === "lead" && s.taskKey === t.key)).toBe(true);
    } finally {
      await h.close();
      removeDir(h.root);
    }

    // 2. Overlay hide/restore, live non-selected Agent updates, swap adoption follow, and activity-start elapsed time
    const flushTicks = async (count = 20) => {
      for (let i = 0; i < count; i += 1) await Promise.resolve();
    };
    const hiddenEvents: Array<{ kind: "hide" | "show" | "focus" | "select" }> = [];
    let currentWorkerId = "10";
    let retiredThreads = new Set<string>();

    const { dataSource, tasks, threadListeners, threadUnsubs } = makeWorkspaceDataSource({
      listTasks: async () =>
        tasks.map((t) =>
          t.key === "PIF-12"
            ? {
                ...t,
                worker_thread_id: currentWorkerId,
                // Simulate a priority edit bumping updated_at to 1 second ago while stage started 10m ago!
                updated_at: fixedNow - 1_000,
              }
            : t,
        ),
      loadDashboardMeta: async () => ({
        projects: [makeProject("pif", "PIF")],
        delegates: [],
        notes: [],
        threads: [
          {
            threadId: "10",
            role: "worker",
            targetLabel: "PIF-12",
            taskKey: "PIF-12",
            projectId: "pif",
            retired: retiredThreads.has("10"),
            model: "anthropic/claude-sonnet-4-6",
            tokens: 2450,
            state: retiredThreads.has("10") ? "retired" : "active",
            activeTool: null,
          },
          ...(currentWorkerId !== "10"
            ? [
                {
                  threadId: currentWorkerId,
                  role: "worker" as const,
                  targetLabel: "PIF-12",
                  taskKey: "PIF-12",
                  projectId: "pif",
                  retired: false,
                  model: "openai/gpt-5.4",
                  tokens: 100,
                  state: "active" as const,
                  activeTool: null,
                },
              ]
            : []),
          {
            threadId: "rev-1",
            role: "reviewer",
            targetLabel: "PIF-12",
            taskKey: "PIF-12",
            projectId: "pif",
            retired: false,
            model: "openai/gpt-5.4",
            tokens: 1100,
            state: "idle",
            activeTool: null,
          },
        ],
        taskActivityStarts: {
          "PIF-12": fixedNow - 600_000, // 10m ago
          "PIF-13": fixedNow - 300_000, // 5m ago
        },
      }),
      swapThread: async () => {
        // Simulate swap adopting replacement worker thread "10-next"
        retiredThreads.add("10");
        currentWorkerId = "10-next";
        return "Swapped PIF-12 to openai/gpt-5.4";
      },
      subscribeThread: async (threadId, onUpdate) => {
        threadListeners.set(threadId, onUpdate);
        return {
          subscribed: true as const,
          transcript: makeSnapshot({
            threadId,
            role: threadId === "rev-1" ? "reviewer" : "worker",
            taskKey: "PIF-12",
            messages: [{ id: `m-${threadId}`, role: "assistant", text: `Transcript of ${threadId}` }],
          }),
          unsubscribe: () => {
            threadUnsubs.push(threadId);
            threadListeners.delete(threadId);
          },
        };
      },
    });

    const notifyResolvers: Array<() => void> = [];
    const waitNextNotify = () =>
      new Promise<void>((resolve) => {
        notifyResolvers.push(resolve);
      });

    const ctx = {
      hasUI: true,
      ui: {
        notify: () => notifyResolvers.shift()?.(),
        select: async (_title: string, opts: string[]) => {
          hiddenEvents.push({ kind: "select" });
          return opts[0];
        },
        input: async () => "Upgrade model",
        custom: async (factory: any, opts: any) => {
          let result: any;
          const comp = await factory(
            { terminal: { rows: 36 }, requestRender: () => {} },
            makeDarkTheme(),
            {},
            (r: any) => (result = r),
          );
          opts?.onHandle?.({
            hide: () => {},
            setHidden: (hidden: boolean) => hiddenEvents.push({ kind: hidden ? "hide" : "show" }),
            isHidden: () => false,
            focus: () => hiddenEvents.push({ kind: "focus" }),
            unfocus: () => {},
            isFocused: () => true,
            getBounds: () => undefined,
          });

          // Activity start elapsed time shows 10m (NOT 1s from updated_at)
          const todayPlain = comp.render(140).map((l: string) => stripTerminalSequences(l)).join("\n");
          expect(todayPlain).toContain("PIF-12 [Build]");
          expect(todayPlain).toContain("10m");

          // Open Agents tab -> non-selected rev-1 gets live subscription and updates live!
          comp.handleInput("3");
          await flushTicks();
          expect(threadListeners.has("rev-1")).toBe(true);
          threadListeners.get("rev-1")!({
            threadId: "rev-1",
            appendedMessages: [],
            live: {
              state: "active",
              queued: 0,
              turns: 2,
              activeTools: [{ callId: "t1", name: "grep", status: "running" }],
              lastFailure: null,
            },
            usage: { totalTokens: 3333, cost: 0.03, byModel: {} },
          });
          const liveAgents = comp.render(140).map((l: string) => stripTerminalSequences(l)).join("\n");
          expect(liveAgents).toContain("3,333 tok");
          expect(liveAgents).toContain("grep");

          // Leaving Agents tab unsubscribes rev-1 cleanly
          comp.handleInput("1");
          expect(threadUnsubs).toContain("rev-1");

          // Trigger swap (`s`) -> overlay hides BEFORE select, restores & focuses AFTER, and console follows 10-next!
          const swapNotified = waitNextNotify();
          comp.handleInput("s");
          await swapNotified;
          await flushTicks();
          expect(hiddenEvents[0]).toEqual({ kind: "hide" });
          expect(hiddenEvents[1]).toEqual({ kind: "select" });
          expect(hiddenEvents).toContainEqual({ kind: "show" });
          expect(hiddenEvents).toContainEqual({ kind: "focus" });
          const afterSwap = comp.render(140).map((l: string) => stripTerminalSequences(l)).join("\n");
          expect(afterSwap).toContain("Transcript of 10-next");

          comp.handleInput("q");
          return result;
        },
      },
    };

    await openFactoryDashboard(ctx as never, dataSource, { now: () => fixedNow });

    // 3. Shutdown while dialog is pending aborts dialog signal and resolves immediately (never hangs)
    let dialogAborted = false;
    let externalDispose: (() => void) | null = null;
    let resolveSelectEntered!: () => void;
    const selectEntered = new Promise<void>((resolve) => {
      resolveSelectEntered = resolve;
    });
    const ctxHang = {
      hasUI: true,
      ui: {
        notify: () => {},
        select: (_title: string, _opts: string[], dialogOpts?: { signal?: AbortSignal }) =>
          new Promise<string | undefined>((resolve) => {
            resolveSelectEntered();
            dialogOpts?.signal?.addEventListener("abort", () => {
              dialogAborted = true;
              resolve(undefined);
            });
          }),
        input: async () => undefined,
        custom: async (factory: any) => {
          return new Promise((resolve) => {
            void Promise.resolve(
              factory({ terminal: { rows: 30 }, requestRender: () => {} }, makeDarkTheme(), {}, resolve),
            ).then(async (comp: any) => {
              comp.handleInput("s"); // opens hanging select dialog
              await selectEntered; // wait until ctx.ui.select is actually open
              externalDispose?.(); // session_shutdown fires while dialog is open!
            });
          });
        },
      },
    };
    await openFactoryDashboard(ctxHang as never, dataSource, {
      now: () => fixedNow,
      onRegisterDispose: (fn) => {
        externalDispose = fn;
        return () => {
          externalDispose = null;
        };
      },
    });
    expect(dialogAborted).toBe(true);
  });

  it("verifies per-registration AgentSubscriptionManager tokens, real swap-thread validation (thread-only), delegate adoption, and reused-worker stage start time", async () => {
    // 1. AgentSubscriptionManager per-registration token prevents stale subscribe/close from clobbering a re-added thread
    let resolveFirst!: (val: any) => void;
    let firstClose!: (reason: "server_closed" | "disconnected") => void;
    let secondUpdate!: (u: ThreadTranscriptUpdate) => void;
    let callCount = 0;
    const unsubCalls: string[] = [];
    const mgr = new AgentSubscriptionManager(
      async (_id, onUpdate, opts) => {
        callCount += 1;
        if (callCount === 1) {
          firstClose = opts!.onClose!;
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        secondUpdate = onUpdate;
        return {
          subscribed: true as const,
          transcript: makeSnapshot({ threadId: "t-1", usage: { totalTokens: 500, cost: 0, byModel: {} } }),
          unsubscribe: () => {
            unsubCalls.push("second");
          },
        };
      },
      () => {},
    );
    mgr.sync(new Set(["t-1"])); // starts 1st (pending)
    mgr.sync(new Set()); // removes t-1
    mgr.sync(new Set(["t-1"])); // adds 2nd registration with a NEW token!
    await Promise.resolve();
    await Promise.resolve();
    expect(mgr.get("t-1")?.tokens).toBe(500);
    // Stale 1st subscribe resolves and closes -> must be unsubscribed immediately and NOT remove 2nd registration!
    resolveFirst({
      subscribed: true as const,
      transcript: makeSnapshot({ threadId: "t-1", usage: { totalTokens: 999, cost: 0, byModel: {} } }),
      unsubscribe: () => {
        unsubCalls.push("first");
      },
    });
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    firstClose("server_closed");
    expect(unsubCalls).toContain("first");
    expect(mgr.get("t-1")?.tokens).toBe(500);
    secondUpdate({
      threadId: "t-1",
      appendedMessages: [],
      live: { state: "active", queued: 0, turns: 1, activeTools: [], lastFailure: null },
      usage: { totalTokens: 777, cost: 0, byModel: {} },
    });
    expect(mgr.get("t-1")?.tokens).toBe(777);
    mgr.dispose();

    // 2. Real registered swap-thread operation accepts console swap payload (no thread+task conflict!)
    //    AND engine.taskActivityStarts() tracks stage entry events rather than updated_at / thread creation.
    const h = await openHarness();
    try {
      const engine = h.factory.engine;
      engine.addProject({ id: "pif", repoPath: h.repo, keyPrefix: "PIF" });
      const task = engine.createTask({ projectId: "pif", title: "Real swap", brief: "Brief", proofs: [], start: true }, null);
      await engine.settled();

      const beforeStart = engine.taskActivityStarts()[task.key]!;
      expect(beforeStart).toBeGreaterThan(0);
      // Priority edit updates task.updated_at, must NOT change taskActivityStarts[task.key]
      engine.setPriority(task.key, 5, null);
      expect(engine.taskActivityStarts()[task.key]).toBe(beforeStart);

      // Register real extension and press `l` -> `s` in Thread Console -> must succeed through real swap-thread validation!
      const handlers = new Map<string, (args: string, ctx: any) => Promise<void>>();
      registerFactoryExtension(
        {
          registerTool: () => {},
          registerCommand: (name, opts) => {
            handlers.set(name, opts.handler as any);
          },
        },
        OPERATIONS,
        { engine, host: h.host },
      );
      const notices: [string, string][] = [];
      const notifyResolvers: Array<() => void> = [];
      const waitNextNotify = () => new Promise<void>((r) => notifyResolvers.push(r));
      const ctxReal = {
        hasUI: true,
        ui: {
          setStatus: () => {},
          notify: (text: string, level: string) => {
            notices.push([level, text]);
            notifyResolvers.shift()?.();
          },
          select: async (_title: string, opts: string[]) => opts.find((o) => o.includes("alpha-coder-3")) ?? opts[0],
          input: async () => "Upgrade coder",
          custom: async (factory: any) => {
            let result: any;
            const comp = await factory({ terminal: { rows: 30 }, requestRender: () => {} }, makeDarkTheme(), {}, (r: any) => (result = r));
            comp.handleInput("l"); // focus Thread Console
            const doneNotify = waitNextNotify();
            comp.handleInput("s"); // swap worker via real registered swap-thread!
            await doneNotify;
            for (let i = 0; i < 10; i += 1) await Promise.resolve();
            comp.handleInput("q");
            return result;
          },
        },
      };
      await handlers.get("factory")!("dashboard", ctxReal);
      expect(notices.some(([level, text]) => level === "info" && text.includes("alpha alpha-coder-3"))).toBe(true);
    } finally {
      await h.close();
      removeDir(h.root);
    }

    // 3. Delegate swap adoption follows replacement delegate for the selected project binding
    let activeDelegateId = "del-old";
    const { dataSource: delDs } = makeWorkspaceDataSource({
      listTasks: async () => [],
      listCards: async () => [],
      loadDashboardMeta: async () => ({
        projects: [makeProject("pif", "PIF"), makeProject("other", "OTH")],
        delegates: [
          { project_id: "pif", thread_id: activeDelegateId, provider_id: "anthropic", model: "claude-sonnet-4-6", gen: 1, updated_at: fixedNow },
          { project_id: "other", thread_id: "del-old", provider_id: "anthropic", model: "claude-sonnet-4-6", gen: 1, updated_at: fixedNow },
        ],
        notes: [],
        threads: [
          { threadId: activeDelegateId, role: "delegate", targetLabel: "pif", taskKey: null, projectId: "pif", retired: false, model: "anthropic/claude-sonnet-4-6", tokens: 100, state: "idle", activeTool: null },
          { threadId: "del-old", role: "delegate", targetLabel: "other", taskKey: null, projectId: "other", retired: false, model: "anthropic/claude-sonnet-4-6", tokens: 100, state: "idle", activeTool: null },
        ],
        taskActivityStarts: {},
      }),
      swapThread: async (input) => {
        expect(input.thread).toBe("del-old");
        expect(input.project).toBe("pif");
        expect(input.task).toBeUndefined();
        activeDelegateId = "del-new";
        return "Swapped delegate";
      },
      subscribeThread: async (threadId) => ({
        subscribed: true as const,
        transcript: makeSnapshot({
          threadId,
          role: "delegate",
          taskKey: null,
          messages: [{ id: `m-${threadId}`, role: "assistant", text: `Delegate body ${threadId}` }],
        }),
        unsubscribe: () => {},
      }),
    });
    const delNotifyResolvers: Array<() => void> = [];
    const ctxDel = {
      hasUI: true,
      ui: {
        notify: () => delNotifyResolvers.shift()?.(),
        select: async (_title: string, opts: string[]) => opts[0],
        input: async () => "Rotate delegate",
        custom: async (factory: any) => {
          let result: any;
          const comp = await factory({ terminal: { rows: 30 }, requestRender: () => {} }, makeDarkTheme(), {}, (r: any) => (result = r));
          // Open Agents tab -> select pif delegate (row 0) -> Enter -> console has selectedBinding(pif, delegate)
          comp.handleInput("3");
          comp.handleInput("\r");
          for (let i = 0; i < 10; i += 1) await Promise.resolve();
          const swappedDone = new Promise<void>((r) => delNotifyResolvers.push(r));
          comp.handleInput("s");
          await swappedDone;
          for (let i = 0; i < 15; i += 1) await Promise.resolve();
          const plain = comp.render(140).map((l: string) => stripTerminalSequences(l)).join("\n");
          // Console automatically followed del-new for project pif even though del-old is still active on project other!
          expect(plain).toContain("Delegate body del-new");
          comp.handleInput("q");
          return result;
        },
      },
    };
    await openFactoryDashboard(ctxDel as never, delDs, { now: () => fixedNow });
  });

  it("initializes selectedBinding on open, uses binding for console header/composer/lead task+role swap, buffers early AgentSubscriptionManager updates, stops spinner on clear/failure/dispose, and tracks reused-worker stage 2 start time", async () => {
    // 1. AgentSubscriptionManager preserves early updates arriving before baseline promise settles
    let resolveBaseline!: (val: any) => void;
    let earlyOnUpdate!: (u: ThreadTranscriptUpdate) => void;
    const mgr = new AgentSubscriptionManager(
      async (_id, onUpdate) => {
        earlyOnUpdate = onUpdate;
        return new Promise((resolve) => {
          resolveBaseline = resolve;
        });
      },
      () => {},
    );
    mgr.sync(new Set(["t-early"]));
    // Deliver update BEFORE baseline resolves!
    earlyOnUpdate({
      threadId: "t-early",
      appendedMessages: [],
      live: {
        state: "active",
        queued: 0,
        turns: 2,
        activeTools: [{ callId: "c1", name: "edit_file", status: "running" }],
        lastFailure: null,
      },
      usage: { totalTokens: 4200, cost: 0.04, byModel: {} },
    });
    resolveBaseline({
      subscribed: true as const,
      transcript: makeSnapshot({
        threadId: "t-early",
        live: { state: "idle", queued: 0, turns: 1, activeTools: [], lastFailure: null },
        usage: { totalTokens: 100, cost: 0, byModel: {} },
      }),
      unsubscribe: () => {},
    });
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    // Early update must win over stale baseline!
    expect(mgr.get("t-early")?.state).toBe("active");
    expect(mgr.get("t-early")?.activeTool).toBe("edit_file");
    expect(mgr.get("t-early")?.tokens).toBe(4200);
    mgr.dispose();

    // 2. LiveThreadConsole stops spinner timer on loadThread(null), load failure, and dispose()
    vi.useFakeTimers();
    try {
      let renderCount = 0;
      const spinCtrl = new LiveThreadConsole(
        {
          readThreadTranscript: async (id) => {
            if (id === "bad") throw new Error("boom");
            return makeSnapshot({
              threadId: id,
              live: {
                state: "active",
                queued: 0,
                turns: 1,
                activeTools: [{ callId: "c1", name: "bash", status: "running" }],
                lastFailure: null,
              },
            });
          },
          steerTask: async () => "ok",
          messageOrchestrator: async () => "ok",
          tellThread: async () => "ok",
        },
        () => {
          renderCount += 1;
        },
      );
      await spinCtrl.loadThread("active-1");
      const beforeTick = renderCount;
      vi.advanceTimersByTime(240);
      expect(renderCount).toBeGreaterThan(beforeTick);

      // Clearing thread stops spinner timer
      await spinCtrl.loadThread(null);
      const afterClear = renderCount;
      vi.advanceTimersByTime(360);
      expect(renderCount).toBe(afterClear);

      // Load failure stops spinner timer
      await spinCtrl.loadThread("active-1");
      await spinCtrl.loadThread("bad");
      const afterFail = renderCount;
      vi.advanceTimersByTime(360);
      expect(renderCount).toBe(afterFail);

      // dispose() stops spinner timer synchronously
      await spinCtrl.loadThread("active-1");
      spinCtrl.dispose();
      const afterDispose = renderCount;
      vi.advanceTimersByTime(360);
      expect(renderCount).toBe(afterDispose);
    } finally {
      vi.useRealTimers();
    }

    // 3. Initial delegate open sets selectedBinding with projectId, AND shared worker/lead binding uses
    //    lead's taskKey in header/composer (tell, not steer) and sends `{ task, role: "lead" }` on swap!
    const swapPayloads: unknown[] = [];
    const toldPayloads: unknown[] = [];
    const steeredPayloads: unknown[] = [];
    const { dataSource: sharedDs } = makeWorkspaceDataSource({
      listTasks: async () => [
        makeTask({ key: "PIF-1", seq: 1, title: "Worker task", worker_thread_id: "shared-1" }),
        makeTask({ key: "PIF-2", seq: 2, title: "Lead task", worker_thread_id: null, lead_thread_id: "shared-1" }),
      ],
      listCards: async () => [],
      loadDashboardMeta: async () => ({
        projects: [makeProject("pif", "PIF"), makeProject("other", "OTH")],
        delegates: [
          { project_id: "pif", thread_id: "del-1", provider_id: "anthropic", model: "claude-sonnet-4-6", gen: 1, updated_at: fixedNow },
          { project_id: "other", thread_id: "del-1", provider_id: "anthropic", model: "claude-sonnet-4-6", gen: 1, updated_at: fixedNow },
        ],
        notes: [],
        threads: [
          { threadId: "shared-1", role: "worker", targetLabel: "PIF-1", taskKey: "PIF-1", projectId: "pif", retired: false, model: "anthropic/claude-sonnet-4-6", tokens: 100, state: "active", activeTool: null },
          { threadId: "shared-1", role: "lead", targetLabel: "PIF-2", taskKey: "PIF-2", projectId: "pif", retired: false, model: "anthropic/claude-sonnet-4-6", tokens: 100, state: "active", activeTool: null },
        ],
        taskActivityStarts: {},
      }),
      swapThread: async (input) => {
        swapPayloads.push(input);
        return "Swapped";
      },
      steerTask: async (input) => {
        steeredPayloads.push(input);
        return "Steered";
      },
      tellThread: async (input) => {
        toldPayloads.push(input);
        return "Told";
      },
      subscribeThread: async (threadId) => ({
        subscribed: true as const,
        transcript: makeSnapshot({
          threadId,
          // Transcript reports worker on PIF-1, but opening the lead row for PIF-2 must override header/route/swap!
          role: "worker",
          taskKey: "PIF-1",
          live: { state: "idle", queued: 0, turns: 1, activeTools: [], lastFailure: null },
        }),
        unsubscribe: () => {},
      }),
    });
    const notifyQueue: Array<() => void> = [];
    const ctxShared = {
      hasUI: true,
      ui: {
        notify: () => notifyQueue.shift()?.(),
        select: async (_title: string, opts: string[]) => opts[0],
        input: async () => "Swap lead",
        custom: async (factory: any) => {
          let result: any;
          const comp = await factory({ terminal: { rows: 30 }, requestRender: () => {} }, makeDarkTheme(), {}, (r: any) => (result = r));
          // Open Agents tab -> select lead row for PIF-2 (row 1) -> Enter
          comp.handleInput("3");
          comp.handleInput("j");
          comp.handleInput("\r");
          for (let i = 0; i < 10; i += 1) await Promise.resolve();
          const leadView = comp.render(140).map((l: string) => stripTerminalSequences(l)).join("\n");
          expect(leadView).toContain("shared-1 · PIF-2");
          expect(leadView).toContain("tell shared-1 >");

          // Sending message from lead view routes via tell (NOT steer PIF-1!)
          comp.handleInput("i");
          comp.handleInput("Hello lead");
          comp.handleInput("\r");
          await Promise.resolve();
          expect(steeredPayloads).toEqual([]);
          expect(toldPayloads).toEqual([{ thread: "shared-1", text: "Hello lead" }]);
          comp.handleInput("\x1b"); // exit composer

          // Pressing `s` sends `{ task: "PIF-2", role: "lead" }` (no ambiguous thread)
          const doneSwap = new Promise<void>((r) => notifyQueue.push(r));
          comp.handleInput("s");
          await doneSwap;
          for (let i = 0; i < 10; i += 1) await Promise.resolve();
          expect(swapPayloads).toEqual([
            {
              task: "PIF-2",
              role: "lead",
              provider: "anthropic",
              model: "claude-sonnet-4-6",
              reason: "Swap lead",
            },
          ]);
          comp.handleInput("q");
          return result;
        },
      },
    };
    await openFactoryDashboard(ctxShared as never, sharedDs, { now: () => fixedNow });

    // 4. Reused-worker 2-stage pipeline with deterministic Date clock advances taskActivityStarts to stage 2!
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const h2 = await openHarness({
      worker: (messages) => {
        const last = messages[messages.length - 1];
        const text = typeof last?.content === "string" ? last.content : "";
        if (text.includes("Stage One")) {
          vi.setSystemTime(1_600_000); // Advance clock before stage 1 finishes & stage 2 begins on reused worker!
          return call("factory_submit", { summary: "Stage 1 done", evidence: [] });
        }
        return say("Working on stage 2.");
      },
    });
    try {
      const eng = h2.factory.engine;
      eng.addProject({ id: "pif", repoPath: h2.repo, keyPrefix: "PIF" });
      const twoStagePipeline = {
        stages: [
          { id: "s1", label: "Stage One", role: { id: "builder", ...WORKER }, evidence: false, gate: [] },
          { id: "s2", label: "Stage Two", role: { id: "builder", ...WORKER }, evidence: false, gate: [] },
        ],
      };
      const t2 = eng.createTask(
        { projectId: "pif", title: "Two stages", brief: "Reuse worker", proofs: [], pipeline: twoStagePipeline, start: true },
        null,
      );
      await eng.settled();
      const updatedTask = eng.tasks().find((x) => x.key === t2.key)!;
      expect(updatedTask.stage_index).toBe(1);
      // Stage 2 start time must be 1_600_000 (stage 2 entry), NOT stage 1's 1_000_000!
      expect(eng.taskActivityStarts()[t2.key]).toBe(1_600_000);
      // Priority edit at 1_900_000 must NOT reset stage 2 elapsed time!
      vi.setSystemTime(1_900_000);
      eng.setPriority(t2.key, 3, null);
      expect(eng.taskActivityStarts()[t2.key]).toBe(1_600_000);
    } finally {
      vi.useRealTimers();
      await h2.close();
      removeDir(h2.root);
    }
  });

  it("opens full scrollable BB-style Ticket View from Sidebar, Work, and Today Running now with all sections, link jumping, Esc/Backspace return, and responsive widths", async () => {
    const parentGoal = makeTask({
      key: "PIF-10",
      seq: 10,
      title: "Goal: Complete Factory TUI UX",
      brief: "Ship a cohesive BB-style TUI experience.",
      phase: "building",
      worker_thread_id: "100",
    });
    const depTask = makeTask({
      key: "PIF-11",
      seq: 11,
      title: "Stabilize framing helpers",
      brief: "Keep ANSI width truncation exact.",
      phase: "done",
      worker_thread_id: null,
    });
    const childTask = makeTask({
      key: "PIF-17",
      seq: 17,
      parent_key: "PIF-16",
      title: "Polish keyboard shortcuts",
      brief: "Audit all keyboard shortcuts across narrow and wide layouts.",
      phase: "queued",
      worker_thread_id: null,
    });
    const richTask = makeTask({
      key: "PIF-16",
      seq: 16,
      parent_key: "PIF-10",
      title: "UX pass: Ticket View and Needs-you jump",
      request: "Make Enter on tasks show a full BB-style ticket view with all sections.",
      brief:
        "Implement a scrollable Ticket View in the Center Pane that wraps long prose cleanly and keeps Sidebar and Thread Console live on wide terminals.",
      proofs_json: JSON.stringify([
        "Bare /factory opens the dashboard directly.",
        "Ticket View shows header, request, brief, proofs, gate runs, links, cards, threads, and events.",
      ]),
      evidence_json: JSON.stringify([
        { criterion: 1, evidence: "test/extension.test.ts passes cleanly" },
      ]),
      depends_on_json: JSON.stringify(["PIF-11"]),
      pipeline_id: "standard-review",
      pipeline_json: JSON.stringify({
        label: "Build, check, and cross-family review",
        stages: [
          { id: "shape", label: "Shape", role: "orchestrator", gate: [] },
          { id: "build", label: "Build", role: "worker", gate: [] },
          { id: "verify", label: "Verify", role: "reviewer", gate: [] },
        ],
      }),
      stage_index: 1,
      round: 2,
      priority: 5,
      paused: 1,
      phase: "building",
      branch: "bb/pif-16",
      base_branch: "main",
      worker_thread_id: "10",
    });
    const runningTask = makeTask({
      key: "PIF-18",
      seq: 18,
      title: "Active running task in Today",
      brief: "Verify Enter on Today Running now opens Ticket View.",
      phase: "building",
      paused: 0,
      worker_thread_id: "10",
    });

    const openCard = makeCard({
      id: "card-16",
      task_key: "PIF-16",
      question: "Approve Ticket View scroll keys?",
      holder_kind: "human",
      hand_up_reason: "Escalated from delegate for UX confirmation",
      person_only: 1,
    });

    const allTasks = [parentGoal, depTask, richTask, childTask, runningTask];
    const richDetail: TaskDetail = {
      ...makeDetail(richTask, [openCard]),
      pipeline: {
        id: "standard-review",
        label: "Build, check, and cross-family review",
        stages: [
          { id: "shape", label: "Shape", role: "orchestrator", gate: [] },
          { id: "build", label: "Build", role: "worker", gate: [] },
          { id: "verify", label: "Verify", role: "reviewer", gate: [] },
        ],
      } as unknown as TaskDetail["pipeline"],
      stage: { id: "build", label: "Build", role: "worker", gate: [] } as unknown as TaskDetail["stage"],
      children: [childTask],
      runs: [
        {
          id: 7,
          task_key: "PIF-16",
          stage_index: 1,
          round: 2,
          commit_sha: "deadbeef1234",
          status: "failed",
          item_index: 2,
          waiting_thread_id: null,
          waiting_card_id: null,
          submitter_model_json: null,
          created_at: 1_700_000_100_000,
          ended_at: 1_700_000_200_000,
          results: [
            {
              id: 1,
              run_id: 7,
              item_id: "checks-1",
              kind: "check",
              outcome: "pass",
              respondent: "host",
              output: "All 42 tests passed",
              created_at: 1_700_000_150_000,
            },
            {
              id: 2,
              run_id: 7,
              item_id: "review-1",
              kind: "question",
              outcome: "fail",
              respondent: "reviewer-gpt",
              output: "Needs wrapping on UUID threads",
              created_at: 1_700_000_190_000,
            },
          ],
        },
      ],
      threads: [
        {
          task_key: "PIF-16",
          thread_id: "10",
          kind: "worker",
          stage_index: 1,
          retired: 0,
          created_at: 1_700_000_000_000,
          status: { threadId: "10", state: "active", queued: 0, activeTools: [], lastFailure: null },
          usage: { totalTokens: 2450, cost: 0.02, byModel: {} },
        },
        {
          task_key: "PIF-16",
          thread_id: "0194f3a8-7b2c-7d1e-9a4b-1234567890ab",
          kind: "reviewer",
          stage_index: 1,
          retired: 0,
          created_at: 1_700_000_050_000,
          status: {
            threadId: "0194f3a8-7b2c-7d1e-9a4b-1234567890ab",
            state: "idle",
            queued: 0,
            activeTools: [],
            lastFailure: null,
          },
          usage: { totalTokens: 800, cost: 0.01, byModel: {} },
        },
      ],
    };

    const { dataSource, decided } = makeWorkspaceDataSource({
      listTasks: async () => allTasks,
      listCards: async () => [openCard],
      getTask: async (key) => (key === "PIF-16" ? richDetail : makeDetail(allTasks.find((t) => t.key === key) ?? richTask)),
      recentEvents: (taskKey) =>
        taskKey === "PIF-16"
          ? [
              {
                taskKey: "PIF-16",
                kind: "gate.passed",
                body: "Round 2 checks and review passed",
                at: fixedNow - 120_000,
              },
            ]
          : [],
    });

    const flushTicks = async (count = 10) => {
      for (let i = 0; i < count; i += 1) await Promise.resolve();
    };

    for (const [themeName, theme] of [
      ["dark", makeDarkTheme()],
      ["light", makeLightTheme()],
    ] as const) {
      let closedCount = 0;
      const notifyResolvers: Array<() => void> = [];
      const ctx = {
        hasUI: true,
        ui: {
          notify: () => notifyResolvers.shift()?.(),
          select: async (_title: string, opts: string[]) => opts[0],
          input: async () => "Approved",
          custom: async (factory: any) => {
            let result: any;
            const terminal = { rows: 38 };
            const comp = await factory(
              { terminal, requestRender: () => {} },
              theme,
              {},
              (r: any) => {
                closedCount += 1;
                result = r;
              },
            );

            // 1. Open Ticket View from Today -> Running now (`Enter` on PIF-18)
            // Today items: [0]=card-16, [1]=delegate note, [2]=PIF-10, [3]=PIF-18
            comp.handleInput("j"); // delegate note
            comp.handleInput("j"); // PIF-10
            comp.handleInput("j"); // PIF-18
            comp.handleInput("\r");
            await flushTicks();
            const fromToday = comp.render(144).map((l: string) => stripTerminalSequences(l)).join("\n");
            expect(fromToday).toContain("PIF-18 — Active running task in Today");
            expect(fromToday).toContain("← Back to Today");
            expect(closedCount).toBe(0);

            // Esc returns to Today WITHOUT closing the dashboard!
            comp.handleInput("\x1b");
            expect(closedCount).toBe(0);
            expect(comp.render(144).map((l: string) => stripTerminalSequences(l)).join("\n")).toContain("[1:Today]");

            // 2. Open Ticket View for PIF-16 from Work tab (`2`, move from PIF-18 (2) -> PIF-10 (0) -> PIF-16 (1), `Enter`)
            comp.handleInput("2");
            comp.handleInput("j"); // wrap from PIF-18 (2) to PIF-10 (0)
            comp.handleInput("j"); // PIF-16 (1)
            comp.handleInput("\r");
            await flushTicks();

            // Verify real viewport dimensions at 144x38, 110x30, and 80x24
            for (const [w, h] of [
              [144, 38],
              [110, 30],
              [80, 24],
            ] as const) {
              terminal.rows = h;
              const rendered: string[] = comp.render(w);
              expect(rendered.length, `${themeName} ticket height ${w}x${h}`).toBe(h);
              for (const line of rendered) {
                expect(piVisibleWidth(line), `${themeName} ticket ${w}x${h}`).toBeLessThanOrEqual(w);
              }
            }
            terminal.rows = 38;

            // Collect full Ticket View content by scrolling down with PageDown / G
            const topPlain = comp.render(144).map((l: string) => stripTerminalSequences(l)).join("\n");
            comp.handleInput("G"); // jump to bottom
            const bottomPlain = comp.render(144).map((l: string) => stripTerminalSequences(l)).join("\n");
            const combinedTicket = `${topPlain}\n${bottomPlain}`;

            // Header metadata (including pipeline.label!)
            expect(combinedTicket).toContain("PIF-16 — UX pass: Ticket View and Needs-you jump");
            expect(combinedTicket).toContain("Stage 2/3: Build (round 2)");
            expect(combinedTicket).toContain("Build, check, and cross-family review");
            expect(combinedTicket).toContain("standard-review");
            expect(combinedTicket).toContain("Priority: 5");
            expect(combinedTicket).toContain("[PAUSED]");
            expect(combinedTicket).toContain("Branch: bb/pif-16");
            // Request & Brief
            expect(combinedTicket).toContain("Make Enter on tasks show a full BB-style ticket view");
            expect(combinedTicket).toContain("Implement a scrollable Ticket View in the Center Pane");
            // Acceptance Criteria: failed gate run must NOT falsely stamp ✕ onto criterion 1; shows ● submitted + raw evidence
            expect(combinedTicket).toContain("Acceptance Criteria (2)");
            expect(combinedTicket).toContain("1. ● Bare /factory opens the dashboard directly.");
            expect(combinedTicket).not.toContain("1. ✕");
            expect(combinedTicket).toContain("test/extension.test.ts passes cleanly");
            // Pipeline & Gate Runs with check/review outcomes
            expect(combinedTicket).toContain("Pipeline & Gate Runs");
            expect(combinedTicket).toContain("Round 2 · failed · deadbee");
            expect(combinedTicket).toContain("[check] checks-1");
            expect(combinedTicket).toContain("[question] review-1");
            // Goal & Dependencies
            expect(combinedTicket).toContain("Goal & Dependencies (3)");
            expect(combinedTicket).toContain("Parent:");
            expect(combinedTicket).toContain("PIF-10");
            expect(combinedTicket).toContain("Depends on:");
            expect(combinedTicket).toContain("PIF-11");
            expect(combinedTicket).toContain("Child:");
            expect(combinedTicket).toContain("PIF-17");
            // Open Cards with holder & escalation
            expect(combinedTicket).toContain("Open Cards (1)");
            expect(combinedTicket).toContain("Approve Ticket View scroll keys?");
            expect(combinedTicket).toContain("Escalation: Escalated from delegate for UX confirmation");
            // Threads & Recent Events (UUID-length thread ID wraps so status & tokens remain visible!)
            expect(combinedTicket).toContain("Threads & Recent Events");
            expect(combinedTicket).toContain("[worker] #10 (active)");
            expect(combinedTicket).toContain("0194f3a8-7b2c-7d1e-9a4b-1234567890ab (idle)");
            expect(combinedTicket).toContain("800");
            expect(combinedTicket).toContain("tok");
            expect(combinedTicket).toContain("gate.passed: Round 2 checks and review passed");

            // Tab scrolls the selected Goal/Dependency link into view on a short 24-row viewport!
            terminal.rows = 24;
            comp.handleInput("g"); // scroll back to top (Goal & Dependencies is below row 24)
            const topAt24 = comp.render(144).map((l: string) => stripTerminalSequences(l)).join("\n");
            expect(topAt24).not.toContain("▸ Depends on:");
            comp.handleInput("\t"); // selects PIF-11 and scrolls it into view!
            const afterTab1 = comp.render(144).map((l: string) => stripTerminalSequences(l)).join("\n");
            expect(afterTab1).toContain("▸ Depends on:");
            expect(afterTab1).toContain("PIF-11");
            comp.handleInput("\t"); // selects PIF-17 and scrolls it into view!
            const afterTab2 = comp.render(144).map((l: string) => stripTerminalSequences(l)).join("\n");
            expect(afterTab2).toContain("▸ Child:");
            expect(afterTab2).toContain("PIF-17");
            terminal.rows = 38;
            comp.handleInput("\r"); // jump to PIF-17!
            await flushTicks();
            expect(comp.render(144).map((l: string) => stripTerminalSequences(l)).join("\n")).toContain(
              "PIF-17 — Polish keyboard shortcuts",
            );

            // Backspace returns to Work tab without closing dashboard!
            comp.handleInput("\x7f");
            expect(closedCount).toBe(0);
            expect(comp.render(144).map((l: string) => stripTerminalSequences(l)).join("\n")).toContain("[2:Work]");

            // 3. Open Ticket View from Left Sidebar (`h`, move to PIF-10, `Enter`)
            comp.handleInput("h");
            comp.handleInput("j"); // PIF-10
            comp.handleInput("\r");
            await flushTicks();
            expect(comp.render(144).map((l: string) => stripTerminalSequences(l)).join("\n")).toContain(
              "PIF-10 — Goal: Complete Factory TUI UX",
            );

            // Answer card inline with `c` on PIF-16 (only once in dark theme pass)
            if (themeName === "dark") {
              comp.handleInput("h");
              comp.handleInput("j"); // PIF-16
              comp.handleInput("\r");
              await flushTicks();
              const cardDone = new Promise<void>((r) => notifyResolvers.push(r));
              comp.handleInput("c");
              await cardDone;
              await flushTicks();
              expect(decided).toEqual([{ card: "card-16", option: "yes", note: "Approved" }]);
              expect(closedCount).toBe(0);
            }

            comp.handleInput("q");
            return result;
          },
        },
      };

      await openFactoryDashboard(ctx as never, dataSource, { now: () => fixedNow });
    }
  });

  it("renders a minimal, non-redundant context-aware footer without repeating tab labels or inline header actions", async () => {
    const { dataSource } = makeWorkspaceDataSource();
    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        select: async () => undefined,
        input: async () => undefined,
        custom: async (factory: any) => {
          let result: any;
          const comp = await factory(
            { terminal: { rows: 30 }, requestRender: () => {} },
            makeDarkTheme(),
            {},
            (r: any) => (result = r),
          );

          const checkFooter = (width: number, expectedLines: number) => {
            const lines: string[] = comp.render(width);
            for (const line of lines) expect(piVisibleWidth(line)).toBeLessThanOrEqual(width);
            const footer = lines
              .slice(-expectedLines)
              .map((l) => stripTerminalSequences(l))
              .join("\n");
            // Must never repeat tab labels or inline header actions already visible on screen!
            expect(footer).not.toContain("1:Today");
            expect(footer).not.toContain("2:Work");
            expect(footer).not.toContain("3:Agents");
            expect(footer).not.toContain("1/2/3");
            expect(footer).not.toContain("n/N:new");
            expect(footer).not.toContain("…");
            return footer;
          };

          // Center tab footer (wide / medium / narrow)
          expect(checkFooter(144, 1)).toContain("h/l pane");
          expect(checkFooter(110, 1)).toContain("t thread");
          expect(checkFooter(80, 2)).toContain("b sidebar");

          // Ticket View footer is context-aware (shows j/k scroll · Tab link and does NOT repeat Esc/Bksp!)
          comp.handleInput("2");
          comp.handleInput("\r");
          const ticketFooterWide = checkFooter(144, 1);
          expect(ticketFooterWide).toContain("j/k scroll");
          expect(ticketFooterWide).toContain("Tab link");
          expect(ticketFooterWide).not.toContain("Esc/Bksp");
          const ticketFooterNarrow = checkFooter(80, 2);
          expect(ticketFooterNarrow).toContain("j/k scroll");
          expect(ticketFooterNarrow).not.toContain("Esc/Bksp");

          // Thread Console footer is context-aware (shows i reply)
          comp.handleInput("l");
          expect(checkFooter(144, 1)).toContain("i reply");
          expect(checkFooter(80, 2)).toContain("i reply");

          comp.handleInput("q");
          return result;
        },
      },
    };
    await openFactoryDashboard(ctx as never, dataSource, { now: () => fixedNow });
  });

  it("opens and focuses the thread that needs the user when pressing Enter on Needs you without closing or hiding the dashboard, while c answers inline", async () => {
    const tasks: TaskRow[] = [
      makeTask({
        key: "PIF-20",
        seq: 20,
        title: "Worker task needing decision",
        phase: "building",
        worker_thread_id: "worker-20",
      }),
      makeTask({
        key: "PIF-21",
        seq: 21,
        title: "Shaping ticket needing clarification",
        phase: "shaping",
        worker_thread_id: null,
        orchestrator_thread_id: "orch-21",
      }),
    ];
    const cards: CardRow[] = [
      makeCard({
        id: "card-20",
        task_key: "PIF-20",
        thread_id: "worker-20",
        holder_kind: "human",
        person_only: 1,
        question: "Use SQLite WAL mode?",
      }),
      makeCard({
        id: "card-21a",
        task_key: "PIF-21",
        thread_id: "orch-21",
        holder_kind: "human",
        person_only: 1,
        question: "First question on PIF-21?",
      }),
      makeCard({
        id: "card-21b",
        task_key: "PIF-21",
        thread_id: "orch-21",
        holder_kind: "human",
        person_only: 1,
        question: "Split into two child tasks?",
      }),
    ];

    const loadedThreads: string[] = [];
    const { dataSource, decided } = makeWorkspaceDataSource({
      listTasks: async () => tasks,
      listCards: async (filter) =>
        cards.filter(
          (c) =>
            (!filter?.taskKey || c.task_key === filter.taskKey) &&
            (!filter?.status || c.status === filter.status),
        ),
      loadDashboardMeta: async () => ({
        projects: [makeProject("pif", "PIF")],
        delegates: [],
        notes: [],
        threads: [
          {
            threadId: "worker-20",
            role: "worker",
            targetLabel: "PIF-20",
            taskKey: "PIF-20",
            projectId: "pif",
            retired: false,
            model: "anthropic/claude-sonnet-4-6",
            tokens: 1200,
            state: "active",
            activeTool: null,
          },
          {
            threadId: "orch-21",
            role: "orchestrator",
            targetLabel: "PIF-21",
            taskKey: "PIF-21",
            projectId: "pif",
            retired: false,
            model: "anthropic/claude-sonnet-4-6",
            tokens: 600,
            state: "idle",
            activeTool: null,
          },
        ],
      }),
      subscribeThread: async (threadId) => {
        loadedThreads.push(threadId);
        return {
          subscribed: true as const,
          transcript: makeSnapshot({
            threadId,
            role: threadId === "orch-21" ? "orchestrator" : "worker",
            taskKey: threadId === "orch-21" ? "PIF-21" : "PIF-20",
            messages: [{ id: `m-${threadId}`, role: "assistant", text: `Waiting on human in ${threadId}` }],
            live: { state: "idle", queued: 0, turns: 1, activeTools: [], lastFailure: null },
          }),
          unsubscribe: () => {},
        };
      },
    });

    const flushTicks = async (count = 15) => {
      for (let i = 0; i < count; i += 1) await Promise.resolve();
    };
    const hiddenCalls: boolean[] = [];
    let customCalls = 0;
    let closedCount = 0;
    const notifyResolvers: Array<() => void> = [];

    const ctx = {
      hasUI: true,
      ui: {
        notify: () => notifyResolvers.shift()?.(),
        select: async (_title: string, opts: string[]) => opts[0],
        input: async () => "Confirmed via c",
        custom: async (factory: any, opts: any) => {
          customCalls += 1;
          let result: any;
          const comp = await factory(
            { terminal: { rows: 30 }, requestRender: () => {} },
            makeDarkTheme(),
            {},
            (r: any) => {
              closedCount += 1;
              result = r;
            },
          );
          opts?.onHandle?.({
            hide: () => {},
            setHidden: (hidden: boolean) => hiddenCalls.push(hidden),
            isHidden: () => false,
            focus: () => {},
            unfocus: () => {},
            isFocused: () => true,
            getBounds: () => undefined,
          });

          // 1. Move to card-21b (second card on PIF-21, orchestrator orch-21) in Today -> press Enter
          comp.handleInput("j"); // card-21a
          comp.handleInput("j"); // card-21b
          comp.handleInput("\r"); // Enter on Needs you card!
          await flushTicks();

          // Dashboard MUST stay open and MUST NOT hide the overlay (no exit to main Pi thread)!
          expect(closedCount).toBe(0);
          expect(hiddenCalls).toEqual([]);
          expect(loadedThreads).toContain("orch-21");

          // Wide (144): Thread Console is focused AND shows orch-21 + selected card question visible!
          const widePlain = comp.render(144).map((l: string) => stripTerminalSequences(l)).join("\n");
          expect(widePlain).toContain("Waiting on human in orch-21");
          expect(widePlain).toContain("Needs you (3)");
          expect(widePlain).toContain("Split into two child tasks?");
          expect(widePlain).toContain("i reply"); // footer reflects focused Thread Console

          // Medium (110) & Narrow (80): Thread Console replaces Today AND STILL keeps selected card question visible!
          const mediumPlain = comp.render(110).map((l: string) => stripTerminalSequences(l)).join("\n");
          expect(mediumPlain).toContain("Waiting on human in orch-21");
          expect(mediumPlain).toContain("Split into two child tasks?");
          expect(mediumPlain).not.toContain("(c: answer)");
          const narrowPlain = comp.render(80).map((l: string) => stripTerminalSequences(l)).join("\n");
          expect(narrowPlain).toContain("Waiting on human in orch-21");
          expect(narrowPlain).toContain("PIF-21");
          expect(narrowPlain).toContain("Split into two child tasks?");
          expect(narrowPlain).not.toContain("(c: answer)");

          // 2. Press `c` to answer the EXACT opened card (card-21b, NOT card-21a!) inline without closing dashboard!
          const answered = new Promise<void>((r) => notifyResolvers.push(r));
          comp.handleInput("c");
          await answered;
          await flushTicks();
          expect(decided).toEqual([{ card: "card-21b", option: "yes", note: "Confirmed via c" }]);
          expect(closedCount).toBe(0);
          expect(customCalls).toBe(1);
          expect(hiddenCalls).toEqual([true, false]);

          // 3. Resize from 144 -> 110 while Thread Console is focused, then press `t` ONCE -> returns immediately to Today!
          comp.render(110);
          comp.handleInput("t");
          const afterFirstToggle = comp.render(110).map((l: string) => stripTerminalSequences(l)).join("\n");
          expect(afterFirstToggle).toContain("[1:Today]");

          comp.handleInput("q");
          return result;
        },
      },
    };

    await openFactoryDashboard(ctx as never, dataSource, { now: () => fixedNow });
    expect(customCalls).toBe(1);

    // 4. Card banner and exact-card `c` answer work even while transcript is loading or when transcript load fails!
    let rejectLoad!: (err: Error) => void;
    const { dataSource: failDs, decided: failDecided } = makeWorkspaceDataSource({
      listTasks: async () => tasks,
      listCards: async (filter) =>
        cards.filter(
          (c) =>
            (!filter?.taskKey || c.task_key === filter.taskKey) &&
            (!filter?.status || c.status === filter.status),
        ),
      loadDashboardMeta: async () => ({
        projects: [makeProject("pif", "PIF")],
        delegates: [],
        notes: [],
        threads: [],
      }),
      subscribeThread: (threadId) => {
        if (threadId === "orch-21") {
          return new Promise((_, reject) => {
            rejectLoad = reject;
          });
        }
        return Promise.resolve({
          subscribed: true as const,
          transcript: makeSnapshot({ threadId }),
          unsubscribe: () => {},
        });
      },
      readThreadTranscript: async (threadId) => {
        if (threadId === "orch-21") throw new Error("Transcript unavailable");
        return makeSnapshot({ threadId });
      },
    });
    const failNotify: Array<() => void> = [];
    const ctxFail = {
      hasUI: true,
      ui: {
        notify: () => failNotify.shift()?.(),
        select: async (_title: string, opts: string[]) => opts[0],
        input: async () => "Answered despite transcript failure",
        custom: async (factory: any) => {
          let result: any;
          const comp = await factory(
            { terminal: { rows: 24 }, requestRender: () => {} },
            makeDarkTheme(),
            {},
            (r: any) => (result = r),
          );
          comp.handleInput("j"); // card-21a
          comp.handleInput("j"); // card-21b
          comp.handleInput("\r"); // opens orch-21 (pending load)

          // While loading, card question is STILL visible in the narrow 80x24 Thread Console!
          const whileLoading = comp.render(80).map((l: string) => stripTerminalSequences(l)).join("\n");
          expect(whileLoading).toContain("Split into two child tasks?");
          expect(whileLoading).toContain("Loading live thread transcript");

          // After transcript load fails, card question is STILL visible AND `c` answers card-21b directly!
          rejectLoad(new Error("Daemon stream closed"));
          await flushTicks();
          const afterFail = comp.render(80).map((l: string) => stripTerminalSequences(l)).join("\n");
          expect(afterFail).toContain("Split into two child tasks?");

          const doneAnswer = new Promise<void>((r) => failNotify.push(r));
          comp.handleInput("c");
          await doneAnswer;
          await flushTicks();
          expect(failDecided).toEqual([
            { card: "card-21b", option: "yes", note: "Answered despite transcript failure" },
          ]);

          comp.handleInput("q");
          return result;
        },
      },
    };
    await openFactoryDashboard(ctxFail as never, failDs, { now: () => fixedNow });
  });
});
