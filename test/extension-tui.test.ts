// Tests for interactive pi-tui views: persistent status footer, ctx.ui.custom() task board overlay
// (including viewport scrolling and stale-request cancellation), ctx.ui.select() open-card answer modal
// (including Esc cancellation on optional note), and quick swap-thread model picker.
import { stripTerminalSequences, visibleWidth as piVisibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { Engine, TaskDetail } from "../src/engine/engine";
import {
  clearFactoryStatus,
  FACTORY_STATUS_KEY,
  FACTORY_UI_STATE_ENTRY_TYPE,
  formatStatusFooter,
  openCardAnswerModal,
  openSwapThreadPicker,
  openTaskBoardOverlay,
  registerFactoryExtension,
  updateFactoryStatus,
  type FactoryDataSource,
} from "../src/extension/index";
import type { FactoryEvent, FactoryHost, ProviderModels } from "../src/host/types";
import { OPERATIONS } from "../src/operations";
import type { CardRow, TaskRow } from "../src/store/store";

function makeTask(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    key: "PIF-1",
    project_id: "pif",
    seq: 1,
    title: "Build extension",
    brief: "Build Pi extension",
    proofs_json: "[]",
    pipeline_json: JSON.stringify({ stages: [{ id: "build", label: "Build", role: "worker", gate: [] }] }),
    pipeline_id: null,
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
    branch: "bb/pif-1",
    checkout_path: "/tmp/wt/pif-1",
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
    id: "card-42",
    task_key: "PIF-1",
    kind: "ask",
    thread_id: "10",
    run_id: null,
    item_id: null,
    question: "Approve schema change?",
    options_json: JSON.stringify([
      { id: "approve", label: "Approve change" },
      { id: "reject", label: "Reject change" },
    ]),
    status: "open",
    answer: null,
    note: null,
    answered_by: null,
    holder_kind: "human",
    holder_thread_id: null,
    hand_up_reason: null,
    stop_card: 0,
    person_only: 0,
    escalation_json: "[]",
    created_at: 1_700_000_000_000,
    answered_at: null,
    ...overrides,
  };
}

function makeDetail(task: TaskRow, cards: CardRow[], stageLabel = "Build", children: TaskRow[] = []): TaskDetail {
  return {
    task,
    pipeline: { stages: [{ id: "build", label: stageLabel, role: "worker", gate: [] }] } as unknown as TaskDetail["pipeline"],
    stage: { id: "build", label: stageLabel, role: "worker", gate: [] } as unknown as TaskDetail["stage"],
    children,
    reworkLinks: [],
    regressions: [],
    runs: [
      {
        id: 1,
        task_key: task.key,
        stage_index: 0,
        round: 1,
        commit_sha: "deadbeef12345678",
        status: "failed",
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
    threads: [],
  };
}

function makeDataSource(options: {
  tasks?: TaskRow[];
  cards?: CardRow[];
  providers?: ProviderModels[];
  events?: FactoryEvent[];
  decideCalls?: any[];
  swapCalls?: any[];
  getTask?: (key: string) => Promise<TaskDetail>;
} = {}): FactoryDataSource {
  const tasks = options.tasks ?? [
    makeTask({ key: "PIF-1", phase: "building", title: "Build extension" }),
    makeTask({ key: "PIF-2", phase: "queued", title: "Queued cleanup", worker_thread_id: null }),
    makeTask({ key: "PIF-3", phase: "done", title: "Finished setup", worker_thread_id: null }),
  ];
  const cards = options.cards ?? [makeCard({ id: "card-42", task_key: "PIF-1" })];
  const providers = options.providers ?? [
    {
      providerId: "openai",
      models: [
        { id: "gpt-5.4", name: "GPT-5.4" },
        { id: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
      ],
    },
  ];
  const events = options.events ?? [
    { taskKey: "PIF-1", kind: "gate.failed", body: "Typecheck failed", at: 1_700_000_000_200 },
  ];

  return {
    listTasks: async () => tasks,
    getTask:
      options.getTask ??
      (async (key) => {
        const found = tasks.find((task) => task.key === key);
        if (!found) throw new Error(`Unknown task ${key}`);
        return makeDetail(found, cards.filter((card) => card.task_key === key));
      }),
    listCards: async (filter) =>
      cards.filter((card) => {
        if (filter?.taskKey && card.task_key !== filter.taskKey) return false;
        if (filter?.status && card.status !== filter.status) return false;
        return true;
      }),
    listProviders: async () => providers,
    recentEvents: (taskKey) => (taskKey === undefined ? events : events.filter((ev) => ev.taskKey === taskKey)),
    decideCard: async (input) => {
      options.decideCalls?.push(input);
      return `Answered ${input.card}: ${input.option}`;
    },
    swapThread: async (input) => {
      options.swapCalls?.push(input);
      return `Swapped ${input.task} to ${input.provider}/${input.model}`;
    },
  };
}

describe("persistent status footer", () => {
  it("formats and updates status text with open cards first, then active and queued tasks", () => {
    const statuses: [string, string | undefined][] = [];
    const ui = { setStatus: (key: string, text: string | undefined) => statuses.push([key, text]) };

    expect(
      updateFactoryStatus(
        ui,
        [makeTask({ key: "PIF-1", phase: "building" }), makeTask({ key: "PIF-2", phase: "queued" })],
        [makeCard({ id: "c1" })],
      ),
    ).toBe("Factory: 1 card waiting · 1 active · 1 queued");
    expect(statuses.at(-1)).toEqual([FACTORY_STATUS_KEY, "Factory: 1 card waiting · 1 active · 1 queued"]);

    expect(formatStatusFooter([makeTask({ key: "PIF-3", phase: "done" })], [])).toBe("Factory: idle");
    clearFactoryStatus(ui);
    expect(statuses.at(-1)).toEqual([FACTORY_STATUS_KEY, undefined]);
  });
});

describe("ctx.ui.custom() interactive task board overlay", () => {
  it("filters tasks, toggles details (stage, gate runs, cards, events), persists UI state, and triggers actions", async () => {
    const dataSource = makeDataSource();
    const stateChanges: any[] = [];
    const renders: string[][] = [];

    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          let resolved: any;
          const done = (result: any) => {
            resolved = result;
          };
          const component = await factory({ requestRender: () => renders.push(component.render(100)) }, {}, {}, done);
          renders.push(component.render(100));
          expect(renders[0]!.join("\n")).toContain("[ACTIVE]");
          expect(renders[0]!.join("\n")).toContain("PIF-1 [building] Build extension");
          expect(renders[0]!.join("\n")).not.toContain("PIF-2");

          component.handleInput("2");
          expect(renders.at(-1)!.join("\n")).toContain("[QUEUED]");
          expect(renders.at(-1)!.join("\n")).toContain("PIF-2 [queued] Queued cleanup");

          component.handleInput("3");
          expect(renders.at(-1)!.join("\n")).toContain("[DONE]");
          expect(renders.at(-1)!.join("\n")).toContain("PIF-3 [done] Finished setup");

          component.handleInput("1");
          component.handleInput("\r");
          await Promise.resolve();
          await Promise.resolve();
          const detailView = renders.at(-1)!.join("\n");
          expect(detailView).toContain("Stage 1/1: Build (round 1)");
          expect(detailView).toContain("Approve schema change?");
          expect(detailView).toContain("Round 1 (deadbeef): failed");
          expect(detailView).toContain("[gate.failed] Typecheck failed");

          component.handleInput("c");
          return resolved;
        },
      },
    } as any;

    const action = await openTaskBoardOverlay(ctx, dataSource, {
      onStateChange: (patch) => stateChanges.push(patch),
      maxHeight: 24,
    });
    expect(action).toEqual({ action: "answer-card", taskKey: "PIF-1" });
    expect(stateChanges.some((patch) => patch.filter === "queued")).toBe(true);
    expect(stateChanges.some((patch) => patch.detailOpen === true)).toBe(true);
  });

  it("ignores stale out-of-order detail responses when selection changes while a previous request is pending", async () => {
    const t1 = makeTask({ key: "PIF-1", phase: "building", title: "First task" });
    const t2 = makeTask({ key: "PIF-2", phase: "building", title: "Second task" });
    let resolveFirst!: (detail: TaskDetail) => void;
    let resolveSecond!: (detail: TaskDetail) => void;

    const dataSource = makeDataSource({
      tasks: [t1, t2],
      getTask: (key) =>
        new Promise<TaskDetail>((resolve) => {
          if (key === "PIF-1") resolveFirst = resolve;
          else resolveSecond = resolve;
        }),
    });

    const renders: string[][] = [];
    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          let resolved: any;
          const comp = await factory({ requestRender: () => renders.push(comp.render(100)) }, {}, {}, (r: any) => (resolved = r));
          // Open details on PIF-1 (starts slow request 1).
          comp.handleInput("\r");
          // Immediately move to PIF-2 (starts faster request 2).
          comp.handleInput("j");
          // Request 2 resolves first.
          resolveSecond(makeDetail(t2, [], "Second Stage"));
          await Promise.resolve();
          await Promise.resolve();
          expect(renders.at(-1)!.join("\n")).toContain("Second Stage");

          // Now stale request 1 resolves late — must NOT overwrite or hide PIF-2's details.
          resolveFirst(makeDetail(t1, [], "Stale First Stage"));
          await Promise.resolve();
          await Promise.resolve();
          const finalView = comp.render(100).join("\n");
          expect(finalView).toContain("Second Stage");
          expect(finalView).not.toContain("Stale First Stage");

          comp.handleInput("q");
          return resolved;
        },
      },
    } as any;

    expect(await openTaskBoardOverlay(ctx, dataSource, { maxHeight: 20 })).toEqual({ action: "close" });
  });

  it("bounds rendered height to the viewport and scrolls to keep the selected task and controls visible", async () => {
    const manyTasks = Array.from({ length: 25 }, (_, i) =>
      makeTask({ key: `PIF-${i + 1}`, seq: i + 1, phase: "building", title: `Task number ${i + 1}` }),
    );
    const dataSource = makeDataSource({ tasks: manyTasks, cards: [] });

    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          let resolved: any;
          const comp = await factory({ requestRender: () => {} }, {}, {}, (r: any) => (resolved = r));
          // Move down 15 times to PIF-16.
          for (let i = 0; i < 15; i += 1) comp.handleInput("j");
          const lines = comp.render(80);
          expect(lines.length).toBeLessThanOrEqual(10);
          const joined = lines.join("\n");
          expect(joined).toContain("> PIF-16 [building] Task number 16");
          expect(joined).toContain("of 25 tasks");
          expect(joined).toContain("j/k: select");

          comp.handleInput("q");
          return resolved;
        },
      },
    } as any;

    expect(await openTaskBoardOverlay(ctx, dataSource, { maxHeight: 10 })).toEqual({ action: "close" });
  });

  it("scrolls through all detail sections (cards, gate runs, recent events) with J/K when details exceed the viewport", async () => {
    const task = makeTask({ key: "PIF-1", phase: "building", title: "Detailed task" });
    const dataSource = makeDataSource({
      tasks: [task],
      cards: [makeCard({ id: "card-1", task_key: "PIF-1", question: "First question?" }), makeCard({ id: "card-2", task_key: "PIF-1", question: "Second question?" })],
      events: [
        { taskKey: "PIF-1", kind: "gate.failed", body: "Bottom event line", at: 1_700_000_000_500 },
      ],
    });

    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          let resolved: any;
          const comp = await factory({ requestRender: () => {} }, {}, {}, (r: any) => (resolved = r));
          comp.handleInput("\r");
          await Promise.resolve();
          await Promise.resolve();

          const initial = comp.render(90).join("\n");
          expect(initial).toContain("Details 1–");
          expect(initial).not.toContain("Bottom event line");

          // Scroll detail pane down until the recent events section is visible.
          for (let i = 0; i < 10; i += 1) comp.handleInput("J");
          const scrolled = comp.render(90).join("\n");
          expect(scrolled).toContain("Bottom event line");

          // Scroll back up to the top of details.
          for (let i = 0; i < 10; i += 1) comp.handleInput("K");
          expect(comp.render(90).join("\n")).toContain("Task PIF-1: Detailed task");

          comp.handleInput("q");
          return resolved;
        },
      },
    } as any;

    expect(await openTaskBoardOverlay(ctx, dataSource, { maxHeight: 12 })).toEqual({ action: "close" });
  });

  it("falls back gracefully when hasUI is false", async () => {
    const dataSource = makeDataSource();
    const notices: [string, string][] = [];
    const noUiResult = await openTaskBoardOverlay(
      { hasUI: false, ui: { notify: (msg: string, level: string) => notices.push([level, msg]) } } as any,
      dataSource,
    );
    expect(noUiResult).toEqual({ action: "close" });
    expect(notices[0]![0]).toBe("warning");
  });
});

describe("ctx.ui.select() open-card answer modal and quick swap-thread picker", () => {
  it("answers an open card through ctx.ui.select() and ctx.ui.input(), and cancels when Esc is pressed on note", async () => {
    const decideCalls: any[] = [];
    const dataSource = makeDataSource({ decideCalls });
    const notices: [string, string][] = [];

    // Pressing Escape on the optional note prompt returns undefined -> cancels without answering.
    const cancelCtx = {
      hasUI: true,
      ui: {
        select: async (_title: string, options: string[]) => options[0],
        input: async () => undefined,
        notify: (msg: string, level: string) => notices.push([level, msg]),
      },
    } as any;

    expect(await openCardAnswerModal(cancelCtx, dataSource)).toBeNull();
    expect(decideCalls).toEqual([]);

    // Submitting a blank note ("") answers with no note.
    const blankNoteCtx = {
      hasUI: true,
      ui: {
        select: async (_title: string, options: string[]) => options[0],
        input: async () => "",
        notify: (msg: string, level: string) => notices.push([level, msg]),
      },
    } as any;

    expect(await openCardAnswerModal(blankNoteCtx, dataSource)).toBe("Answered card-42: approve");
    expect(decideCalls).toEqual([{ card: "card-42", option: "approve" }]);

    // Submitting a note includes it.
    const withNoteCtx = {
      hasUI: true,
      ui: {
        select: async (_title: string, options: string[]) => options[0],
        input: async () => "Looks safe to merge",
        notify: (msg: string, level: string) => notices.push([level, msg]),
      },
    } as any;

    expect(await openCardAnswerModal(withNoteCtx, dataSource)).toBe("Answered card-42: approve");
    expect(decideCalls[1]).toEqual({ card: "card-42", option: "approve", note: "Looks safe to merge" });
  });

  it("triggers swap-thread through ctx.ui.select() model picker", async () => {
    const swapCalls: any[] = [];
    const dataSource = makeDataSource({ swapCalls });
    const notices: [string, string][] = [];
    const selectCalls: { title: string; options: string[] }[] = [];

    const ctx = {
      hasUI: true,
      ui: {
        select: async (title: string, options: string[]) => {
          selectCalls.push({ title, options });
          return options[1]; // openai/gpt-5.4-mini
        },
        input: async () => "Try faster model",
        notify: (msg: string, level: string) => notices.push([level, msg]),
      },
    } as any;

    const result = await openSwapThreadPicker(ctx, dataSource);
    expect(result).toBe("Swapped PIF-1 to openai/gpt-5.4-mini");
    expect(selectCalls[0]!.options).toEqual(["openai/gpt-5.4 (GPT-5.4)", "openai/gpt-5.4-mini (GPT-5.4 Mini)"]);
    expect(swapCalls).toEqual([
      { task: "PIF-1", provider: "openai", model: "gpt-5.4-mini", reason: "Try faster model" },
    ]);
    expect(notices).toEqual([["info", "Swapped PIF-1 to openai/gpt-5.4-mini"]]);
  });

  it("wires /factory board -> s -> swap-thread through registry validation and persists UI state", async () => {
    const appended: { customType: string; data: unknown }[] = [];
    const statuses: [string, string | undefined][] = [];
    const swapCalls: any[] = [];
    const tasks = [makeTask({ key: "PIF-1", phase: "building" })];
    let commandHandler: ((args: string, ctx: any) => Promise<void>) | undefined;

    const services = {
      engine: {
        tasks: () => tasks,
        cards: () => [],
        describe: () => makeDetail(tasks[0]!, []),
        swapThread: async (input: any) => {
          swapCalls.push(input);
          return {
            status: "adopted",
            swapId: "sw-1",
            role: "worker",
            target: {
              threadId: "10",
              taskKey: "PIF-1",
              projectId: "pif",
              stageId: "build",
              stageLabel: "Build",
              roleLabel: "worker",
            },
            agent: {
              providerId: input.providerId,
              model: input.model,
            },
            watches: {
              selected: [],
              retained: [],
            },
            adoptedThreadId: "11",
            nextStep: "Replacement worker started.",
          };
        },
      } as unknown as Engine,
      host: {
        providers: {
          list: async () => [{ providerId: "anthropic", models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }] }],
        },
        events: { emit: () => {}, subscribe: () => () => {} },
      } as unknown as FactoryHost,
    };

    registerFactoryExtension(
      {
        registerTool: () => {},
        registerCommand: (_name, opts) => {
          commandHandler = opts.handler as typeof commandHandler;
        },
        appendEntry: (customType, data) => appended.push({ customType, data }),
      },
      OPERATIONS,
      services,
    );

    const notices: [string, string][] = [];
    const ctx = {
      hasUI: true,
      ui: {
        setStatus: (key: string, text: string | undefined) => statuses.push([key, text]),
        notify: (text: string, level: string) => notices.push([level, text]),
        custom: async (factory: any) => {
          let result: any;
          const comp = await factory({ requestRender: () => {} }, {}, {}, (r: any) => (result = r));
          comp.handleInput("1");
          comp.handleInput("s");
          return result;
        },
        select: async (_title: string, options: string[]) => options[0],
        input: async () => "Switch to Claude",
      },
    };

    await commandHandler!("board", ctx);
    expect(swapCalls).toHaveLength(1);
    expect(swapCalls[0]).toMatchObject({ task: "PIF-1", providerId: "anthropic", model: "claude-sonnet-4-6", reason: "Switch to Claude" });
    expect(appended.some((entry) => entry.customType === FACTORY_UI_STATE_ENTRY_TYPE)).toBe(true);
    expect(statuses.at(-1)).toEqual([FACTORY_STATUS_KEY, "Factory: 1 active"]);
    expect(notices[0]![0]).toBe("info");
  });

  it("renders shaping tickets, goal trees with child statuses, paused badges, and pipeline names", async () => {
    const ticket = makeTask({
      key: "PIF-10",
      seq: 10,
      title: "Shape search feature",
      phase: "shaping",
      request: "Add full-text search across notes",
      pipeline_id: "default",
    });
    const goal = makeTask({
      key: "PIF-11",
      seq: 11,
      title: "Auth rollout",
      phase: "building",
      pipeline_id: "plan-verify",
      shaped_kind: "goal",
    });
    const childDone = makeTask({
      key: "PIF-12",
      seq: 12,
      title: "Add token table",
      phase: "done",
      parent_key: "PIF-11",
      pipeline_id: "local-auto",
    });
    const childBuilding = makeTask({
      key: "PIF-13",
      seq: 13,
      title: "Wire auth middleware",
      phase: "building",
      paused: 1,
      parent_key: "PIF-11",
      pipeline_id: "local-auto",
      depends_on_json: JSON.stringify(["PIF-12"]),
    });

    expect(formatStatusFooter([ticket, goal, childDone, childBuilding], [])).toBe("Factory: 1 shaping · 2 active");

    const tasks = [ticket, goal, childDone, childBuilding];
    const dataSource = makeDataSource({
      tasks,
      cards: [],
      getTask: async (key) => {
        if (key === "PIF-11") return makeDetail(goal, [], "Execute goal children", [childDone, childBuilding]);
        return makeDetail(tasks.find((t) => t.key === key)!, []);
      },
    });

    let rendered: string[] = [];
    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          let result: any;
          const comp = await factory({ requestRender: () => {} }, {}, {}, (r: any) => (result = r));
          comp.handleInput("4"); // all filter so done child is visible too
          comp.handleInput("j"); // select PIF-11 (goal)
          comp.handleInput("\r"); // open details
          await Promise.resolve();
          await Promise.resolve();
          rendered = comp.render(120);
          comp.handleInput("q");
          return result;
        },
      },
    };

    await openTaskBoardOverlay(ctx as any, dataSource, { maxHeight: 30 });
    const joined = rendered.join("\n");
    expect(joined).toContain("PIF-10 [shaping] Shape search feature · default");
    expect(joined).toContain("PIF-11 [building] Auth rollout · plan-verify · goal 1/2 done");
    expect(joined).toContain("└─ PIF-12 [done] Add token table · local-auto");
    expect(joined).toContain("└─ PIF-13 [building] Wire auth middleware · paused · local-auto");
    expect(joined).toContain("pipeline: plan-verify");
    expect(joined).toContain("Goal children (1/2 done):");
  });

  it("falls back from empty active filter to all even when initialState.filter is active", async () => {
    const tasks = [
      makeTask({ key: "PIF-2", seq: 2, phase: "queued", title: "Queued work", worker_thread_id: null }),
      makeTask({ key: "PIF-3", seq: 3, phase: "done", title: "Done work", worker_thread_id: null }),
    ];
    const dataSource = makeDataSource({ tasks, cards: [] });

    let rendered: string[] = [];
    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          let result: any;
          const comp = await factory({ requestRender: () => {} }, {}, {}, (r: any) => (result = r));
          rendered = comp.render(80);
          comp.handleInput("q");
          return result;
        },
      },
    } as any;

    await openTaskBoardOverlay(ctx, dataSource, {
      initialState: { filter: "active", selectedTaskKey: null, detailOpen: false },
      maxHeight: 20,
    });
    const joined = rendered.join("\n");
    expect(joined).toContain("[ALL]");
    expect(joined).toContain("PIF-2 [queued] Queued work");
    expect(joined).toContain("PIF-3 [done] Done work");
    expect(joined).not.toContain("No active tasks.");
  });

function expectActiveBackgroundAcrossLine(
  line: string,
  expectedInteriorBg: string,
  expectedBorderBg: string = expectedInteriorBg,
): void {
  const sgrPattern = /\x1b\[([0-9;]*)m/g;
  let activeBg: string | null = null;
  let cursor = 0;
  let visibleChars = 0;
  const plain = stripTerminalSequences(line);
  const totalVisible = plain.length;

  const checkChunk = (chunk: string) => {
    for (const ch of chunk) {
      const isBorderEdge =
        (visibleChars === 0 && (ch === "│" || ch === "╭" || ch === "├" || ch === "╰")) ||
        (visibleChars === totalVisible - 1 && (ch === "│" || ch === "╮" || ch === "┤" || ch === "╯"));
      const expected = isBorderEdge ? expectedBorderBg : expectedInteriorBg;
      expect(activeBg).toBe(expected);
      visibleChars += 1;
    }
  };

  for (const match of line.matchAll(sgrPattern)) {
    const start = match.index!;
    if (start > cursor) {
      checkChunk(line.slice(cursor, start));
    }
    const rawParams = match[1]!;
    if (rawParams === "") {
      activeBg = null;
    } else {
      const params = rawParams.split(";").map((p) => (p === "" ? 0 : Number(p)));
      for (let i = 0; i < params.length; i += 1) {
        const n = params[i]!;
        if (n === 0 || n === 49) {
          activeBg = null;
        } else if (n === 48) {
          const mode = params[i + 1];
          if (mode === 5) {
            activeBg = `48;5;${params[i + 2]}`;
            i += 2;
          } else if (mode === 2) {
            activeBg = `48;2;${params[i + 2]};${params[i + 3]};${params[i + 4]}`;
            i += 4;
          }
        } else if (n === 38) {
          const mode = params[i + 1];
          if (mode === 5) i += 2;
          else if (mode === 2) i += 4;
        } else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) {
          activeBg = String(n);
        }
      }
    }
    cursor = start + match[0].length;
  }
  if (cursor < line.length) {
    checkChunk(line.slice(cursor));
  }
  expect(visibleChars).toBe(totalVisible);
  expect(activeBg).toBeNull();
}

  it("renders centered modal frames via Pi overlayOptions with theme.bg opaque panel at 80 and 140 cols, hierarchy, and ANSI-safe widths", async () => {
    const mockTheme = {
      fg: (color: string, text: string) => {
        const codes: Record<string, string> = {
          accent: "36",
          borderAccent: "34",
          borderMuted: "90",
          success: "32",
          warning: "33",
          error: "31",
          muted: "90",
          dim: "2",
          text: "37",
        };
        return `\x1b[${codes[color] ?? "37"}m${text}\x1b[39m`;
      },
      bg: (color: string, text: string) => {
        const codes: Record<string, string> = {
          toolPendingBg: "48;5;236",
          selectedBg: "48;5;24",
        };
        return `\x1b[${codes[color] ?? "48;5;236"}m${text}\x1b[49m`;
      },
      bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
    };

    const tasks = [
      makeTask({ key: "PIF-1", seq: 1, phase: "building", title: "Active task", pipeline_id: "default" }),
      makeTask({ key: "PIF-2", seq: 2, phase: "done", title: "Completed task", worker_thread_id: null }),
      makeTask({ key: "PIF-3", seq: 3, phase: "cancelled", title: "Cancelled task", paused: 1, worker_thread_id: null }),
      // Include an ANSI reset inside the title to verify paintBg re-applies background across content and trailing padding.
      makeTask({
        key: "PIF-4",
        seq: 4,
        phase: "queued",
        title: "Reset\x1b[0m test title with trailing padding",
        worker_thread_id: null,
      }),
    ];
    const dataSource = makeDataSource({
      tasks,
      cards: [makeCard({ id: "card-1", task_key: "PIF-1" })],
    });

    let capturedOptions: any;
    let lines80: string[] = [];
    let lines140: string[] = [];
    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: async (factory: any, customOptions: any) => {
          capturedOptions = customOptions;
          let result: any;
          const comp = await factory({ requestRender: () => {} }, mockTheme, {}, (r: any) => (result = r));
          comp.handleInput("4"); // all filter so building, done, cancelled, and queued rows are all rendered
          lines80 = comp.render(80);
          lines140 = comp.render(140);
          comp.handleInput("q");
          return result;
        },
      },
    } as any;

    await openTaskBoardOverlay(ctx, dataSource, { maxHeight: 24 });
    expect(capturedOptions?.overlay).toBe(true);
    expect(capturedOptions?.overlayOptions).toEqual({
      anchor: "center",
      width: "90%",
      minWidth: 80,
      maxHeight: "85%",
      margin: { top: 1, bottom: 1 },
    });

    for (const [width, rendered] of [
      [80, lines80],
      [140, lines140],
    ] as const) {
      expect(rendered.length).toBeGreaterThanOrEqual(16); // top + at least 14 interior rows + bottom
      const stripped = rendered.map(stripTerminalSequences);
      expect(stripped[0]!.startsWith("╭─")).toBe(true);
      expect(stripped[0]!.endsWith("─╮")).toBe(true);
      expect(stripped.at(-1)!.startsWith("╰")).toBe(true);
      expect(stripped.at(-1)!.endsWith("╯")).toBe(true);
      expect(stripped.some((line) => line.startsWith("├") && line.endsWith("┤"))).toBe(true);
      for (const line of rendered) {
        expect(piVisibleWidth(line)).toBe(width);
        const plain = stripTerminalSequences(line);
        if (plain.includes("> PIF-1 [building]")) {
          // Selected task row paints interior with selectedBg and borders with toolPendingBg.
          expectActiveBackgroundAcrossLine(line, "48;5;24", "48;5;236");
        } else {
          // Every other row (including borders, content, padding, and post-reset cells) stays on toolPendingBg.
          expectActiveBackgroundAcrossLine(line, "48;5;236");
        }
      }
      // Verify theme ANSI styling is actually applied for borders, active tab, phase badges, and cards.
      const rawJoined = rendered.join("\n");
      expect(rawJoined).toContain("\x1b[34m"); // borderAccent
      expect(rawJoined).toContain("\x1b[36m"); // accent (title / active tab / active phase)
      expect(rawJoined).toContain("\x1b[32m"); // success (done phase)
      expect(rawJoined).toContain("\x1b[31m"); // error (cancelled phase)
      expect(rawJoined).toContain("\x1b[33m"); // warning (paused / open cards)
      expect(rawJoined).toContain("\x1b[37m"); // text
      expect(rawJoined).toContain("\x1b[1m"); // bold
    }
  });

  it("enforces minimum interior height on empty tabs, fits within Pi's height limit on ultra-short terminals (80x9, 80x8), and safely falls back when theme.bg is unavailable", async () => {
    const lightTheme = {
      fg: (color: string, text: string) => {
        const codes: Record<string, string> = {
          accent: "38;5;91",
          borderAccent: "38;5;98",
          borderMuted: "38;5;247",
          success: "38;5;29",
          warning: "38;5;136",
          error: "38;5;160",
          muted: "38;5;242",
          dim: "38;5;245",
          text: "38;5;236",
        };
        return `\x1b[${codes[color] ?? "38;5;236"}m${text}\x1b[39m`;
      },
      bg: (color: string, text: string) => {
        const codes: Record<string, string> = {
          toolPendingBg: "48;5;254",
          selectedBg: "48;5;153",
        };
        return `\x1b[${codes[color] ?? "48;5;254"}m${text}\x1b[49m`;
      },
      bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
    };
    const fgOnlyTheme = {
      fg: (color: string, text: string) => `\x1b[36m${text}\x1b[39m`,
      bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
    };

    const emptyDataSource = makeDataSource({ tasks: [], cards: [] });
    const singleTaskDataSource = makeDataSource({
      tasks: [makeTask({ key: "PIF-1", phase: "building", title: "Visible on short terminal" })],
      cards: [],
    });

    const runBoard = async (
      dataSource: FactoryDataSource,
      rows: number,
      width: number,
      theme: unknown,
    ): Promise<string[]> => {
      let out: string[] = [];
      const ctx = {
        hasUI: true,
        ui: {
          notify: () => {},
          custom: async (factory: any) => {
            let result: any;
            const comp = await factory({ requestRender: () => {}, terminal: { rows } }, theme, {}, (r: any) => (result = r));
            out = comp.render(width);
            comp.handleInput("q");
            return result;
          },
        },
      } as any;
      await openTaskBoardOverlay(ctx, dataSource);
      return out;
    };

    const empty80x24 = await runBoard(emptyDataSource, 24, 80, lightTheme);
    const empty140x40 = await runBoard(emptyDataSource, 40, 140, lightTheme);
    const emptyShort12 = await runBoard(emptyDataSource, 12, 80, undefined);
    const short80x9 = await runBoard(singleTaskDataSource, 9, 80, lightTheme);
    const short80x8 = await runBoard(singleTaskDataSource, 8, 80, lightTheme);
    const short80x4 = await runBoard(singleTaskDataSource, 4, 80, lightTheme);
    const fgOnlyLines = await runBoard(emptyDataSource, 24, 80, fgOnlyTheme);

    // At 80x24 and 140x40, empty tab pads interior rows to at least 14 interior lines (16 total with borders).
    for (const [width, lines] of [
      [80, empty80x24],
      [140, empty140x40],
    ] as const) {
      expect(lines.length).toBeGreaterThanOrEqual(16);
      const interior = lines.slice(1, -1);
      expect(interior.length).toBeGreaterThanOrEqual(14);
      const stripped = lines.map(stripTerminalSequences);
      expect(stripped.join("\n")).toContain("No active tasks.");
      // Blank padded rows exist inside the │ ... │ frame.
      const blankPadded = stripped.filter((line) => /^│\s+│$/.test(line));
      expect(blankPadded.length).toBeGreaterThanOrEqual(7);
      for (const line of lines) {
        expect(piVisibleWidth(line)).toBe(width);
        expectActiveBackgroundAcrossLine(line, "48;5;254");
      }
    }

    // On a 12-row terminal, height scales down within Pi's 10-row limit without clipping frame.
    expect(emptyShort12.length).toBeLessThanOrEqual(10);
    expect(emptyShort12[0]!.startsWith("╭─")).toBe(true);
    expect(emptyShort12.at(-1)!.startsWith("╰")).toBe(true);
    expect(emptyShort12.join("\n")).toContain("No active tasks.");
    for (const line of emptyShort12) {
      expect(piVisibleWidth(line)).toBe(80);
      expect(line).not.toContain("\x1b");
    }

    // At 80x9 (Pi allows 7 rows) and 80x8 (Pi allows 6 rows), bottom border, task row, and help stay visible.
    for (const [piLimit, lines] of [
      [7, short80x9],
      [6, short80x8],
    ] as const) {
      expect(lines.length).toBeLessThanOrEqual(piLimit);
      const stripped = lines.map(stripTerminalSequences);
      expect(stripped[0]!.startsWith("╭─")).toBe(true);
      expect(stripped.at(-1)!.startsWith("╰")).toBe(true);
      expect(stripped.at(-1)!.endsWith("╯")).toBe(true);
      expect(stripped.join("\n")).toContain("> PIF-1 [building] Visible on short terminal");
      expect(stripped.join("\n")).toContain("q: close");
      for (const line of lines) {
        expect(piVisibleWidth(line)).toBe(80);
        const plain = stripTerminalSequences(line);
        if (plain.includes("> PIF-1 [building]")) {
          expectActiveBackgroundAcrossLine(line, "48;5;153", "48;5;254");
        } else {
          expectActiveBackgroundAcrossLine(line, "48;5;254");
        }
      }
    }

    // At 80x4 (Pi allows 2 rows), top and bottom borders stay visible without overflowing.
    expect(short80x4).toHaveLength(2);
    expect(stripTerminalSequences(short80x4[0]!).startsWith("╭─")).toBe(true);
    expect(stripTerminalSequences(short80x4[1]!).startsWith("╰")).toBe(true);
    for (const line of short80x4) {
      expect(piVisibleWidth(line)).toBe(80);
      expectActiveBackgroundAcrossLine(line, "48;5;254");
    }

    // When theme provides fg/bold but no bg, it renders cleanly without throwing or emitting bg codes.
    expect(fgOnlyLines.length).toBeGreaterThanOrEqual(16);
    for (const line of fgOnlyLines) {
      expect(piVisibleWidth(line)).toBe(80);
      expect(line).not.toContain("\x1b[49m");
    }
  });

  it("keeps every help-bar shortcut visible at 80 columns without truncation (closed and detail-open) and single-line at 140 columns", async () => {
    const dataSource = makeDataSource();
    let closed80: string[] = [];
    let open80: string[] = [];
    let closed140: string[] = [];
    let open140: string[] = [];

    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          let result: any;
          const comp = await factory({ requestRender: () => {} }, {}, {}, (r: any) => (result = r));
          closed80 = comp.render(80);
          closed140 = comp.render(140);
          comp.handleInput("\r"); // open details
          await Promise.resolve();
          await Promise.resolve();
          open80 = comp.render(80);
          open140 = comp.render(140);
          comp.handleInput("q");
          return result;
        },
      },
    } as any;

    await openTaskBoardOverlay(ctx, dataSource, { maxHeight: 24 });

    // At 80 cols (innerWidth = 76 < 92), help bar wraps onto 2 lines between the last divider and bottom border.
    const extractHelp = (lines: string[]) => {
      const lastDivider = lines.findLastIndex((line) => line.startsWith("├"));
      return lines.slice(lastDivider + 1, -1);
    };

    const helpClosed80 = extractHelp(closed80);
    expect(helpClosed80).toHaveLength(2);
    const helpClosed80Text = helpClosed80.join(" ");
    expect(helpClosed80Text).not.toContain("…");
    for (const shortcut of ["j/k: select", "1-4/Tab: filter", "Enter: details", "c: card", "s: swap", "r: refresh", "q/Esc: close"]) {
      expect(helpClosed80Text).toContain(shortcut);
    }

    const helpOpen80 = extractHelp(open80);
    expect(helpOpen80).toHaveLength(2);
    const helpOpen80Text = helpOpen80.join(" ");
    expect(helpOpen80Text).not.toContain("…");
    for (const shortcut of [
      "j/k: select",
      "J/K,[/]: scroll",
      "1-4/Tab: filter",
      "Enter: details",
      "c: card",
      "s: swap",
      "r: refresh",
      "q/Esc: close",
    ]) {
      expect(helpOpen80Text).toContain(shortcut);
    }

    // At 140 cols (innerWidth = 136 >= 92), help bar fits on 1 compact line without truncation.
    const helpClosed140 = extractHelp(closed140);
    expect(helpClosed140).toHaveLength(1);
    expect(helpClosed140[0]).not.toContain("…");

    const helpOpen140 = extractHelp(open140);
    expect(helpOpen140).toHaveLength(1);
    expect(helpOpen140[0]).not.toContain("…");
    expect(helpOpen140[0]).toContain("J/K,[/]: scroll");
  });

  it("preserves paused, pipeline, goal progress, and card badges on 120-char task titles at 80 columns", async () => {
    const longTitle = "A".repeat(120);
    const goal = makeTask({
      key: "PIF-99",
      seq: 99,
      phase: "building",
      title: longTitle,
      paused: 1,
      pipeline_id: "plan-verify",
    });
    const childDone = makeTask({ key: "PIF-100", seq: 100, phase: "done", title: "Child 1", parent_key: "PIF-99" });
    const childOpen = makeTask({ key: "PIF-101", seq: 101, phase: "building", title: "Child 2", parent_key: "PIF-99" });
    const dataSource = makeDataSource({
      tasks: [goal, childDone, childOpen],
      cards: [makeCard({ id: "card-99", task_key: "PIF-99" })],
    });

    let rendered: string[] = [];
    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          let result: any;
          const comp = await factory({ requestRender: () => {} }, {}, {}, (r: any) => (result = r));
          rendered = comp.render(80);
          comp.handleInput("q");
          return result;
        },
      },
    } as any;

    await openTaskBoardOverlay(ctx, dataSource, { maxHeight: 20 });

    const goalLine = rendered.find((line) => line.includes("PIF-99 [building]"));
    expect(goalLine).toBeDefined();
    expect(piVisibleWidth(goalLine!)).toBe(80);
    expect(goalLine).toContain("…");
    expect(goalLine).toContain("paused");
    expect(goalLine).toContain("plan-verify");
    expect(goalLine).toContain("goal 1/2 done");
    expect(goalLine).toContain("1 card");
  });

  it("keeps wide CJK titles and 40-char pipeline IDs within 80 terminal columns while preserving full badges and plain-text fallback without ANSI", async () => {
    const cjkGoal = makeTask({
      key: "PIF-201",
      seq: 201,
      phase: "building",
      title: "任".repeat(120),
      paused: 1,
      pipeline_id: "plan-verify",
    });
    const longPipelineId = "very-long-custom-verification-pipeline-40";
    const longPipelineGoal = makeTask({
      key: "PIF-202",
      seq: 202,
      phase: "building",
      title: "Long pipeline task title that must not push badges off the row",
      paused: 1,
      pipeline_id: longPipelineId,
    });
    const cjkChildDone = makeTask({ key: "PIF-203", seq: 203, phase: "done", title: "Done child", parent_key: "PIF-201" });
    const cjkChildOpen = makeTask({ key: "PIF-204", seq: 204, phase: "building", title: "Open child", parent_key: "PIF-201" });
    const pipeChildDone = makeTask({ key: "PIF-205", seq: 205, phase: "done", title: "Done child", parent_key: "PIF-202" });
    const pipeChildOpen = makeTask({ key: "PIF-206", seq: 206, phase: "building", title: "Open child", parent_key: "PIF-202" });
    const dataSource = makeDataSource({
      tasks: [cjkGoal, cjkChildDone, cjkChildOpen, longPipelineGoal, pipeChildDone, pipeChildOpen],
      cards: [
        makeCard({ id: "card-201", task_key: "PIF-201" }),
        makeCard({ id: "card-202", task_key: "PIF-202" }),
      ],
    });

    let rendered: string[] = [];
    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          let result: any;
          // Pass undefined theme to verify plain-text fallback emits zero ANSI escape sequences even on clipped rows.
          const comp = await factory({ requestRender: () => {} }, undefined, {}, (r: any) => (result = r));
          rendered = comp.render(80);
          comp.handleInput("q");
          return result;
        },
      },
    } as any;

    await openTaskBoardOverlay(ctx, dataSource, { maxHeight: 20 });

    for (const line of rendered) {
      expect(piVisibleWidth(line)).toBe(80);
      expect(line).not.toContain("\x1b");
    }

    const cjkLine = rendered.find((line) => line.includes("PIF-201 [building]"));
    expect(cjkLine).toBeDefined();
    expect(cjkLine!.endsWith("│")).toBe(true);
    expect(cjkLine).toContain("paused");
    expect(cjkLine).toContain("plan-verify");
    expect(cjkLine).toContain("goal 1/2 done");
    expect(cjkLine).toContain("1 card");

    // Full 40-char pipeline ID and all badges are preserved (via continuation rows when one row cannot fit them).
    const longPipeIndex = rendered.findIndex((line) => line.includes("PIF-202 [building]"));
    expect(longPipeIndex).toBeGreaterThanOrEqual(0);
    const longPipeBlock = rendered.slice(longPipeIndex, longPipeIndex + 3).join("\n");
    expect(longPipeBlock).toContain(longPipelineId);
    expect(longPipeBlock).toContain("paused");
    expect(longPipeBlock).toContain("goal 1/2 done");
    expect(longPipeBlock).toContain("1 card");
  });

  it("never exceeds Pi's supplied width on narrow terminals (< 20 columns) and keeps the selected task visible at 80x12 terminal rows with a detail load error", async () => {
    const tenTasks = Array.from({ length: 10 }, (_, i) =>
      makeTask({ key: `PIF-${i + 1}`, seq: i + 1, phase: "building", title: `Task ${i + 1}` }),
    );
    const dataSource = makeDataSource({
      tasks: tenTasks,
      cards: [],
      getTask: async () => {
        throw new Error("Detail load failed");
      },
    });

    const narrowRenders = new Map<number, string[]>();
    let terminal12Render: string[] = [];
    let maxHeight8Render: string[] = [];

    const ctx = {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          let result: any;
          // Supply tui.terminal.rows = 12 without maxHeight to test production viewport height calculation.
          const comp = await factory({ requestRender: () => {}, terminal: { rows: 12 } }, undefined, {}, (r: any) => (result = r));
          for (const w of [19, 10, 4, 2, 1]) {
            narrowRenders.set(w, comp.render(w));
          }
          comp.handleInput("\r"); // open details -> triggers detail load error
          await Promise.resolve();
          await Promise.resolve();
          terminal12Render = comp.render(80);
          comp.handleInput("q");
          return result;
        },
      },
    } as any;

    await openTaskBoardOverlay(ctx, dataSource);

    for (const [w, lines] of narrowRenders.entries()) {
      for (const line of lines) {
        expect(piVisibleWidth(line)).toBeLessThanOrEqual(w);
        expect(line).not.toContain("\x1b");
      }
      if (w >= 2) {
        expect(lines[0]!.startsWith("╭")).toBe(true);
        expect(lines[0]!.endsWith("╮")).toBe(true);
        expect(lines.at(-1)!.startsWith("╰")).toBe(true);
        expect(lines.at(-1)!.endsWith("╯")).toBe(true);
      }
    }

    expect(terminal12Render.length).toBeLessThanOrEqual(12);
    for (const line of terminal12Render) {
      expect(piVisibleWidth(line)).toBe(80);
      expect(line).not.toContain("\x1b");
    }
    const joined12 = terminal12Render.join("\n");
    expect(joined12).toContain("> PIF-1 [building] Task 1");
    expect(joined12).toContain("Detail load failed");
    expect(joined12).toContain("q/Esc: close");
    expect(terminal12Render[0]!.startsWith("╭─")).toBe(true);
    expect(terminal12Render.at(-1)!.startsWith("╰")).toBe(true);

    // Also verify ultra-tight maxHeight: 8 still keeps the selected task, error status, and help bar visible.
    const ctxTight = {
      hasUI: true,
      ui: {
        notify: () => {},
        custom: async (factory: any) => {
          let result: any;
          const comp = await factory({ requestRender: () => {} }, undefined, {}, (r: any) => (result = r));
          comp.handleInput("\r");
          await Promise.resolve();
          await Promise.resolve();
          maxHeight8Render = comp.render(80);
          comp.handleInput("q");
          return result;
        },
      },
    } as any;
    await openTaskBoardOverlay(ctxTight, dataSource, { maxHeight: 8 });
    expect(maxHeight8Render.length).toBeLessThanOrEqual(8);
    const joined8 = maxHeight8Render.join("\n");
    expect(joined8).toContain("> PIF-1 [building] Task 1");
    expect(joined8).toContain("Detail load failed");
    expect(joined8).toContain("q/Esc: close");
  });
});
