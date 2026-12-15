// Tests for interactive pi-tui views: persistent status footer, ctx.ui.custom() task board overlay
// (including viewport scrolling and stale-request cancellation), ctx.ui.select() open-card answer modal
// (including Esc cancellation on optional note), and quick swap-thread model picker.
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
    scope_json: "[]",
    exclusive: 0,
    protected_paths_json: "[]",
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
    created_at: 1_700_000_000_000,
    answered_at: null,
    ...overrides,
  };
}

function makeDetail(task: TaskRow, cards: CardRow[], stageLabel = "Build"): TaskDetail {
  return {
    task,
    pipeline: { stages: [{ id: "build", label: stageLabel, role: "worker", gate: [] }] } as unknown as TaskDetail["pipeline"],
    stage: { id: "build", label: stageLabel, role: "worker", gate: [] } as unknown as TaskDetail["stage"],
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
});
