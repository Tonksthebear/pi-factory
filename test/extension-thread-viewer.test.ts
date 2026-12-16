// Deterministic tests for the interactive pi-tui Live Thread Viewer & Interactive Console (`src/extension/thread-viewer.ts`),
// `/factory thread <id>` interactive + headless fallback, and `/factory board` `t` thread jump shortcut.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripTerminalSequences, visibleWidth as piVisibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { DaemonClient } from "../src/daemon/client";
import type { Engine, TaskDetail, ThreadTranscriptSnapshot } from "../src/engine/engine";
import { createMessaging } from "../src/engine/messaging";
import { RetiredThreadError } from "../src/errors";
import {
  applyThreadUpdate,
  openTaskBoardOverlay,
  openTaskThreadViewer,
  openThreadViewer,
  registerFactoryExtension,
  resolveThreadSendRoute,
  type FactoryDataSource,
  type ThreadViewerDataSource,
} from "../src/extension/index";
import type { FactoryHost, ThreadTranscriptUpdate } from "../src/host/types";
import { OPERATIONS } from "../src/operations";
import type { TaskRow } from "../src/store/store";

const rootDir = fileURLToPath(new URL("..", import.meta.url));

function makeAnsiTheme() {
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

function makeSnapshot(overrides: Partial<ThreadTranscriptSnapshot> = {}): ThreadTranscriptSnapshot {
  return {
    threadId: "10",
    providerId: "anthropic",
    model: "claude-sonnet-4-6",
    reasoningLevel: "medium",
    permissionMode: "accept-edits",
    role: "worker",
    taskKey: "PIF-14",
    retired: false,
    hasEarlier: false,
    messages: [
      { id: "m1", role: "system", text: "You are the builder on PIF-14." },
      { id: "m2", role: "user", text: "Implement the live thread viewer." },
      {
        id: "m3",
        role: "assistant",
        text: "Reading the extension files now.",
        thinking: "Need to inspect tui.ts and daemon-transport.ts",
        toolCalls: [{ callId: "c1", name: "read_file", arguments: { path: "src/extension/tui.ts" }, status: "done" }],
      },
      { id: "m4", role: "toolResult", toolCallId: "c1", toolName: "read_file", text: "Read 1166 lines.", isError: false },
    ],
    live: {
      state: "active",
      queued: 0,
      turns: 2,
      activeTools: [],
      lastFailure: null,
    },
    usage: {
      totalTokens: 1250,
      cost: 0.015,
      byModel: { "anthropic/claude-sonnet-4-6": { totalTokens: 1250, cost: 0.015 } },
    },
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    key: "PIF-14",
    project_id: "pif",
    seq: 14,
    title: "Live Thread Viewer",
    brief: "Build live thread viewer",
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
    branch: "bb/pif-14",
    checkout_path: "/tmp/wt/pif-14",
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

function makeDetail(task: TaskRow, threads: TaskDetail["threads"] = []): TaskDetail {
  return {
    task,
    pipeline: { stages: [{ id: "build", label: "Build", role: "worker", gate: [] }] } as unknown as TaskDetail["pipeline"],
    stage: { id: "build", label: "Build", role: "worker", gate: [] } as unknown as TaskDetail["stage"],
    children: [],
    reworkLinks: [],
    regressions: [],
    runs: [],
    cards: [],
    effects: [],
    threads,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("resolveThreadSendRoute and applyThreadUpdate", () => {
  it("routes active worker to steer, active orchestrator to message, and all others to tell", () => {
    expect(resolveThreadSendRoute({ threadId: "10", role: "worker", taskKey: "PIF-14", retired: false })).toEqual({
      kind: "steer",
      key: "PIF-14",
    });
    expect(resolveThreadSendRoute({ threadId: "11", role: "orchestrator", taskKey: "PIF-14", retired: false })).toEqual({
      kind: "message",
      key: "PIF-14",
    });
    expect(resolveThreadSendRoute({ threadId: "12", role: "reviewer", taskKey: "PIF-14", retired: false })).toEqual({
      kind: "tell",
      thread: "12",
    });
    expect(resolveThreadSendRoute({ threadId: "13", role: "delegate", taskKey: null, retired: false })).toEqual({
      kind: "tell",
      thread: "13",
    });
    expect(resolveThreadSendRoute({ threadId: "14", role: "worker", taskKey: "PIF-14", retired: true })).toEqual({
      kind: "tell",
      thread: "14",
    });
    expect(resolveThreadSendRoute({ threadId: "15", role: null, taskKey: null, retired: false })).toEqual({
      kind: "tell",
      thread: "15",
    });
  });

  it("deduplicates appended message IDs, refreshes tool call statuses by callId, and updates live state and usage", () => {
    const base = makeSnapshot({
      messages: [
        {
          id: "m3",
          role: "assistant",
          text: "Running check",
          toolCalls: [{ callId: "c9", name: "bash", status: "running" }],
        },
      ],
      live: {
        state: "active",
        queued: 0,
        turns: 1,
        activeTools: [{ callId: "c9", name: "bash", status: "running" }],
        lastFailure: null,
      },
    });
    const updated = applyThreadUpdate(base, {
      threadId: "10",
      appendedMessages: [
        base.messages[0]!,
        { id: "m4", role: "toolResult", toolCallId: "c9", toolName: "bash", text: "ok", isError: false },
        { id: "m5", role: "assistant", text: "Done editing." },
      ],
      live: {
        state: "idle",
        queued: 0,
        turns: 3,
        activeTools: [],
        lastFailure: null,
      },
      usage: { totalTokens: 2000, cost: 0.02, byModel: {} },
    });
    expect(updated.messages.map((m) => m.id)).toEqual(["m3", "m4", "m5"]);
    expect(updated.messages[0]!.toolCalls![0]!.status).toBe("done");
    expect(updated.live.state).toBe("idle");
    expect(updated.usage?.totalTokens).toBe(2000);

    // Interrupted turn: transient running/waiting statuses are cleared when tool disappears from live.activeTools without a toolResult
    const interrupted = applyThreadUpdate(base, {
      threadId: "10",
      appendedMessages: [],
      live: {
        state: "idle",
        queued: 0,
        turns: 1,
        activeTools: [],
        lastFailure: "interrupted",
      },
      usage: null,
    });
    expect(interrupted.messages[0]!.toolCalls![0]!.status).toBeUndefined();
  });
});

describe("openThreadViewer modal framing, live streaming, scrolling, input routing, and cleanup", () => {
  it("renders centered theme.bg-backed frame with visibleWidth <= safeWidth at 80x24 and 140x40 and streams live updates", async () => {
    let pushUpdate: ((update: ThreadTranscriptUpdate) => void) | null = null;
    let unsubscribeCalls = 0;

    const dataSource: ThreadViewerDataSource = {
      readThreadTranscript: async () => makeSnapshot(),
      subscribeThread: async (_id, onUpdate) => {
        pushUpdate = onUpdate;
        return {
          subscribed: true,
          transcript: makeSnapshot(),
          unsubscribe: () => {
            unsubscribeCalls += 1;
          },
        };
      },
      steerTask: async () => "Steered",
      messageOrchestrator: async () => "Messaged",
      tellThread: async () => "Told",
    };

    let renderCount = 0;
    let capturedOverlayOptions: unknown = null;

    const ctx = {
      hasUI: true,
      ui: {
        notify: () => undefined,
        custom: async <T,>(
          factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: T) => void) => {
            render(width: number): string[];
            handleInput(data: string): void;
            dispose?(): void;
          },
          opts?: unknown,
        ): Promise<T> => {
          capturedOverlayOptions = opts;
          let resolved!: (val: T) => void;
          const promise = new Promise<T>((r) => {
            resolved = r;
          });
          const tui = {
            terminal: { rows: 24 },
            requestRender: () => {
              renderCount += 1;
            },
          };
          const component = factory(tui, makeAnsiTheme(), {}, (val) => resolved(val));

          // Check 80x24 layout
          const lines80 = component.render(80);
          expect(lines80.length).toBeLessThanOrEqual(22);
          for (const line of lines80) {
            expect(piVisibleWidth(line)).toBeLessThanOrEqual(80);
            expect(line).toContain("\x1b[48;5;236m");
          }
          const plain80 = lines80.map((l) => stripTerminalSequences(l)).join("\n");
          expect(plain80).toContain("╭─ Thread 10");
          expect(plain80).toContain("role: worker");
          expect(plain80).toContain("task: PIF-14");
          expect(plain80).toContain("anthropic/claude-sonnet-4-6");
          expect(plain80).toContain("1,250 tokens");
          expect(plain80).toContain("[user]");
          expect(plain80).toContain("[assistant]");
          expect(plain80).toContain("read_file");
          expect(plain80).toContain("[toolResult read_file]");

          // Push a live streaming update with LiveDoc streamingText and running activeTools
          const beforeRenderCount = renderCount;
          pushUpdate!({
            threadId: "10",
            appendedMessages: [{ id: "m5", role: "assistant", text: "Running typecheck now." }],
            live: {
              state: "active",
              queued: 1,
              turns: 3,
              streamingText: "Checking TypeScript compilation...",
              activeTools: [{ callId: "c2", name: "bash", status: "running" }],
              lastFailure: null,
            },
            usage: { totalTokens: 1800, cost: 0.02, byModel: {} },
          });
          expect(renderCount).toBeGreaterThan(beforeRenderCount);

          // Check 140x40 layout after live update
          tui.terminal.rows = 40;
          const lines140 = component.render(140);
          for (const line of lines140) {
            expect(piVisibleWidth(line)).toBeLessThanOrEqual(140);
          }
          const plain140 = lines140.map((l) => stripTerminalSequences(l)).join("\n");
          expect(plain140).toContain("Running typecheck now.");
          expect(plain140).toContain("Active tools: bash (running)");
          expect(plain140).toContain("Streaming: Checking TypeScript compilation...");
          expect(plain140).toContain("1,800 tokens");
          expect(plain140).toContain("1 queued");

          // Close with Esc and verify unsubscribe
          component.handleInput("\x1b");
          expect(unsubscribeCalls).toBe(1);

          // Late update after close must not trigger requestRender
          const afterCloseRenderCount = renderCount;
          pushUpdate!({
            threadId: "10",
            appendedMessages: [{ id: "m6", role: "assistant", text: "Late message" }],
            live: { state: "idle", queued: 0, turns: 4, activeTools: [], lastFailure: null },
            usage: null,
          });
          expect(renderCount).toBe(afterCloseRenderCount);

          return promise;
        },
      },
    };

    await openThreadViewer(ctx as never, dataSource, "10");
    expect(unsubscribeCalls).toBe(1);
    expect((capturedOverlayOptions as { overlay?: boolean; overlayOptions?: { anchor?: string } }).overlay).toBe(true);
    expect((capturedOverlayOptions as { overlayOptions?: { anchor?: string } }).overlayOptions?.anchor).toBe("center");
  });

  it("supports j/k, PageUp/PageDown scrolling and g/G auto-follow toggle", async () => {
    let pushUpdate: ((update: ThreadTranscriptUpdate) => void) | null = null;
    const manyMessages = Array.from({ length: 25 }, (_, i) => ({
      id: `m${i + 1}`,
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      text: `Line item ${i + 1}`,
    }));

    const dataSource: ThreadViewerDataSource = {
      readThreadTranscript: async () => makeSnapshot({ messages: manyMessages }),
      subscribeThread: async (_id, onUpdate) => {
        pushUpdate = onUpdate;
        return {
          subscribed: true,
          transcript: makeSnapshot({ messages: manyMessages }),
          unsubscribe: () => undefined,
        };
      },
      steerTask: async () => "ok",
      messageOrchestrator: async () => "ok",
      tellThread: async () => "ok",
    };

    const ctx = {
      hasUI: true,
      ui: {
        notify: () => undefined,
        custom: async <T,>(
          factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: T) => void) => {
            render(width: number): string[];
            handleInput(data: string): void;
          },
        ): Promise<T> => {
          let resolved!: (val: T) => void;
          const promise = new Promise<T>((r) => {
            resolved = r;
          });
          const component = factory({ terminal: { rows: 20 }, requestRender: () => undefined }, null, {}, resolved);

          // Initially auto-following at bottom: latest message visible, [FOLLOW] shown
          const initialPlain = component.render(80).join("\n");
          expect(initialPlain).toContain("Line item 25");
          expect(initialPlain).toContain("[FOLLOW]");

          // Press 'g' to jump to top and pause auto-follow
          component.handleInput("g");
          const topPlain = component.render(80).join("\n");
          expect(topPlain).toContain("Line item 1");
          expect(topPlain).not.toContain("[FOLLOW]");

          // New incoming message should NOT yank viewport while auto-follow is paused
          pushUpdate!({
            threadId: "10",
            appendedMessages: [{ id: "m26", role: "assistant", text: "Line item 26" }],
            live: { state: "active", queued: 0, turns: 10, activeTools: [], lastFailure: null },
            usage: null,
          });
          const stillTopPlain = component.render(80).join("\n");
          expect(stillTopPlain).toContain("Line item 1");
          expect(stillTopPlain).not.toContain("Line item 26");

          // PageDown and j move down; k and PageUp move up
          component.handleInput("\x1b[6~");
          const afterPageDown = component.render(80).join("\n");
          expect(afterPageDown).not.toContain("Line item 1\n");

          component.handleInput("\x1b[5~");
          const afterPageUp = component.render(80).join("\n");
          expect(afterPageUp).toContain("Line item 1");

          component.handleInput("j");
          component.handleInput("k");

          // Press 'G' to jump to bottom and re-enable auto-follow
          component.handleInput("G");
          const bottomPlain = component.render(80).join("\n");
          expect(bottomPlain).toContain("Line item 26");
          expect(bottomPlain).toContain("[FOLLOW]");

          // Next live message is automatically followed
          pushUpdate!({
            threadId: "10",
            appendedMessages: [{ id: "m27", role: "assistant", text: "Line item 27" }],
            live: { state: "idle", queued: 0, turns: 11, activeTools: [], lastFailure: null },
            usage: null,
          });
          const followedPlain = component.render(80).join("\n");
          expect(followedPlain).toContain("Line item 27");

          component.handleInput("q");
          return promise;
        },
      },
    };

    await openThreadViewer(ctx as never, dataSource, "10", { maxHeight: 18 });
  });

  it("routes interactive input submission via steer, message, and tell with inline feedback and error recovery", async () => {
    const cases: {
      name: string;
      snapshot: ThreadTranscriptSnapshot;
      expectedRoute: "steer" | "message" | "tell";
      expectedPrefix: string;
    }[] = [
      {
        name: "active worker -> steer",
        snapshot: makeSnapshot({ threadId: "10", role: "worker", taskKey: "PIF-14", retired: false }),
        expectedRoute: "steer",
        expectedPrefix: "steer PIF-14 > ",
      },
      {
        name: "orchestrator -> message",
        snapshot: makeSnapshot({ threadId: "11", role: "orchestrator", taskKey: "PIF-14", retired: false }),
        expectedRoute: "message",
        expectedPrefix: "message PIF-14 > ",
      },
      {
        name: "reviewer -> tell",
        snapshot: makeSnapshot({ threadId: "12", role: "reviewer", taskKey: "PIF-14", retired: false }),
        expectedRoute: "tell",
        expectedPrefix: "tell 12 > ",
      },
      {
        name: "delegate -> tell",
        snapshot: makeSnapshot({ threadId: "13", role: "delegate", taskKey: null, retired: false }),
        expectedRoute: "tell",
        expectedPrefix: "tell 13 > ",
      },
    ];

    for (const testCase of cases) {
      const steerCalls: { key: string; text: string; thread?: string }[] = [];
      const messageCalls: { key: string; text: string; thread?: string }[] = [];
      const tellCalls: { thread: string; text: string }[] = [];
      let failNext = false;

      const dataSource: ThreadViewerDataSource = {
        readThreadTranscript: async () => testCase.snapshot,
        subscribeThread: async () => ({
          subscribed: true,
          transcript: testCase.snapshot,
          unsubscribe: () => undefined,
        }),
        steerTask: async (input) => {
          if (failNext) throw new Error("Worker unavailable");
          steerCalls.push(input);
          return `Steered ${input.key}`;
        },
        messageOrchestrator: async (input) => {
          if (failNext) throw new Error("Orchestrator unavailable");
          messageCalls.push(input);
          return `Messaged ${input.key}`;
        },
        tellThread: async (input) => {
          if (failNext) throw new Error("Thread unavailable");
          tellCalls.push(input);
          return `Queued tell for thread ${input.thread}`;
        },
      };

      const ctx = {
        hasUI: true,
        ui: {
          notify: () => undefined,
          custom: async <T,>(
            factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: T) => void) => {
              render(width: number): string[];
              handleInput(data: string): void;
            },
          ): Promise<T> => {
            let resolved!: (val: T) => void;
            let closedCount = 0;
            const promise = new Promise<T>((r) => {
              resolved = (v) => {
                closedCount += 1;
                r(v);
              };
            });
            const component = factory({ terminal: { rows: 24 }, requestRender: () => undefined }, null, {}, resolved);

            // Enter input mode with 'i'
            component.handleInput("i");
            const inputRender = component.render(100).join("\n");
            expect(inputRender).toContain(testCase.expectedPrefix);

            // Type message with a typo and backspace
            for (const ch of "Hello wrx") component.handleInput(ch);
            component.handleInput("\x7f");
            component.handleInput("o");
            component.handleInput("l");
            component.handleInput("d");

            // Submit with Enter (also works with Kitty CSI-u Enter)
            component.handleInput("\r");
            await flushMicrotasks();

            // Viewer remains open and shows inline confirmation
            expect(closedCount).toBe(0);
            const afterSend = component.render(100).join("\n");
            if (testCase.expectedRoute === "steer") {
              expect(steerCalls).toEqual([{ key: "PIF-14", text: "Hello wrold", thread: "10" }]);
              expect(afterSend).toContain("Steered PIF-14");
            } else if (testCase.expectedRoute === "message") {
              expect(messageCalls).toEqual([{ key: "PIF-14", text: "Hello wrold", thread: "11" }]);
              expect(afterSend).toContain("Messaged PIF-14");
            } else {
              expect(tellCalls).toEqual([{ thread: testCase.snapshot.threadId, text: "Hello wrold" }]);
              expect(afterSend).toContain(`Queued tell for thread ${testCase.snapshot.threadId}`);
            }

            // Test error path: shows error status inline and restores draft without closing
            failNext = true;
            for (const ch of "Retry me") component.handleInput(ch);
            component.handleInput("\r");
            await flushMicrotasks();
            expect(closedCount).toBe(0);
            const afterError = component.render(100).join("\n");
            expect(afterError).toContain("unavailable");
            expect(afterError).toContain("Retry me");

            // Esc exits input mode without closing viewer; second Esc closes viewer
            component.handleInput("\x1b");
            expect(closedCount).toBe(0);
            component.handleInput("\x1b");
            expect(closedCount).toBe(1);

            return promise;
          },
        },
      };

      await openThreadViewer(ctx as never, dataSource, testCase.snapshot.threadId);
    }
  });

  it("supports Kitty protocol keys, Unicode grapheme deletion, bracketed paste, and refuses sending to retired threads", async () => {
    const steerCalls: { key: string; text: string; thread?: string }[] = [];
    const dataSource: ThreadViewerDataSource = {
      readThreadTranscript: async () => makeSnapshot({ threadId: "10", role: "worker", taskKey: "PIF-14", retired: false }),
      subscribeThread: async () => ({
        subscribed: true,
        transcript: makeSnapshot({ threadId: "10", role: "worker", taskKey: "PIF-14", retired: false }),
        unsubscribe: () => undefined,
      }),
      steerTask: async (input) => {
        steerCalls.push(input);
        return `Steered ${input.key}`;
      },
      messageOrchestrator: async () => "ok",
      tellThread: async () => "ok",
    };

    const ctx = {
      hasUI: true,
      mode: "tui" as const,
      ui: {
        notify: () => undefined,
        custom: async <T,>(
          factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: T) => void) => {
            render(width: number): string[];
            handleInput(data: string): void;
          },
        ): Promise<T> => {
          let resolved!: (val: T) => void;
          const promise = new Promise<T>((r) => {
            resolved = r;
          });
          const component = factory({ terminal: { rows: 24 }, requestRender: () => undefined }, null, {}, resolved);

          // Kitty CSI-u 'i' enters input mode
          component.handleInput("\x1b[105u");
          // Bracketed paste with ESC/C1 terminal controls + Unicode grapheme cluster: controls stripped, grapheme deletion preserved
          component.handleInput("\x1b[200~Hi \x1b[31mred\x1b[0m \x9b32m👋🏽\x1b[201~");
          const pastedRender = component.render(100).join("\n");
          expect(pastedRender).not.toContain("\x1b[31m");
          expect(pastedRender).not.toContain("\x9b");
          component.handleInput("\x7f");
          // Kitty CSI-u Enter submits
          component.handleInput("\x1b[13u");
          await flushMicrotasks();
          expect(steerCalls).toEqual([{ key: "PIF-14", text: "Hi red", thread: "10" }]);

          // Kitty CSI-u Esc exits input mode, second Kitty CSI-u Esc closes viewer
          component.handleInput("\x1b[27u");
          component.handleInput("\x1b[27u");
          return promise;
        },
      },
    };
    await openThreadViewer(ctx as never, dataSource, "10");

    // Retired thread refuses send inline with clear error
    let tellCalled = false;
    const retiredSource: ThreadViewerDataSource = {
      readThreadTranscript: async () => makeSnapshot({ threadId: "99", role: "worker", taskKey: "PIF-14", retired: true }),
      subscribeThread: async () => ({
        subscribed: true,
        transcript: makeSnapshot({ threadId: "99", role: "worker", taskKey: "PIF-14", retired: true }),
        unsubscribe: () => undefined,
      }),
      steerTask: async () => "ok",
      messageOrchestrator: async () => "ok",
      tellThread: async () => {
        tellCalled = true;
        return "ok";
      },
    };
    await openThreadViewer(
      {
        hasUI: true,
        mode: "tui",
        ui: {
          notify: () => undefined,
          custom: async <T,>(factory: any): Promise<T> => {
            let resolved!: (val: T) => void;
            const promise = new Promise<T>((r) => {
              resolved = r;
            });
            const component = factory({ terminal: { rows: 24 }, requestRender: () => undefined }, null, {}, resolved);
            component.handleInput("i");
            component.handleInput("hello");
            component.handleInput("\r");
            await flushMicrotasks();
            expect(tellCalled).toBe(false);
            expect(component.render(80).join("\n")).toContain("retired and cannot accept new messages");
            component.handleInput("\x1b");
            component.handleInput("\x1b");
            return promise;
          },
        },
      } as never,
      retiredSource,
      "99",
    );
  });

  it("buffers pre-baseline updates, surfaces stream disconnects, preserves token count with long model names, and sanitizes tool names", async () => {
    let triggerClose: ((reason: "server_closed" | "disconnected") => void) | undefined;
    const base = makeSnapshot({
      providerId: "very-long-enterprise-provider-name",
      model: "claude-opus-4-6-20260101-extended-thinking-preview",
      messages: [
        {
          id: "m1",
          role: "assistant",
          text: "Line one\n\x9b31mLine two\x85",
          toolCalls: [{ callId: "c1", name: "evil\x1b[31m\x9b34m_tool\nname", status: "running" }],
        },
        {
          id: "m2",
          role: "toolResult",
          toolCallId: "c1",
          toolName: "evil\x1b[31m\x9b34m_tool\nname",
          text: "done",
          isError: false,
        },
      ],
      live: {
        state: "active",
        queued: 0,
        turns: 1,
        streamingText: "Still streaming...",
        activeTools: [{ callId: "c2", name: "live\x1b[33m_tool", status: "running" }],
        lastFailure: null,
      },
    });

    const dataSource: ThreadViewerDataSource = {
      readThreadTranscript: async () => base,
      subscribeThread: async (_id, onUpdate, opts) => {
        triggerClose = opts?.onClose;
        // Emit an update BEFORE subscribeThread resolves (simulating microtask drain)
        onUpdate({
          threadId: "10",
          appendedMessages: [{ id: "m3", role: "assistant", text: "Pre-baseline update arrived!" }],
          live: base.live,
          usage: base.usage,
        });
        return {
          subscribed: true,
          transcript: base,
          unsubscribe: () => undefined,
        };
      },
      steerTask: async () => "ok",
      messageOrchestrator: async () => "ok",
      tellThread: async () => "ok",
    };

    await openThreadViewer(
      {
        hasUI: true,
        mode: "tui",
        ui: {
          notify: () => undefined,
          custom: async <T,>(factory: any): Promise<T> => {
            let resolved!: (val: T) => void;
            const promise = new Promise<T>((r) => {
              resolved = r;
            });
            const component = factory({ terminal: { rows: 24 }, requestRender: () => undefined }, null, {}, resolved);
            const lines = component.render(80);
            for (const line of lines) {
              expect(piVisibleWidth(line)).toBeLessThanOrEqual(80);
              expect(line).not.toContain("\x1b[31m");
              expect(line).not.toContain("\x1b[33m");
              expect(line).not.toContain("\x9b");
              expect(line).not.toContain("\x85");
            }
            const plain = lines.join("\n");
            // Transcript line breaks are preserved while C1 controls are stripped
            expect(plain).toContain("Line one");
            expect(plain).toContain("Line two");
            // Buffered pre-baseline update was applied
            expect(plain).toContain("Pre-baseline update arrived!");
            // Token count is preserved despite very long model name at 80 cols
            expect(plain).toContain("1,250 tokens");
            // Tool call status resolved to [done] from matching toolResult
            expect(plain).toContain("[done]");

            // Simulate daemon closing the stream
            triggerClose?.("server_closed");
            const disconnectedPlain = component.render(80).join("\n");
            expect(disconnectedPlain).toContain("[disconnected]");
            expect(disconnectedPlain).toContain("Live stream closed by daemon.");
            expect(disconnectedPlain).not.toContain("Still streaming...");
            expect(disconnectedPlain).not.toContain("Active tools:");

            component.handleInput("\x1b");
            return promise;
          },
        },
      } as never,
      dataSource,
      "10",
    );
  });

  it("applies disconnected state and clears transient tool statuses when stream closes before fallback snapshot", async () => {
    const activeSnapshot = makeSnapshot({
      messages: [
        {
          id: "m1",
          role: "assistant",
          text: "Running command",
          toolCalls: [{ callId: "c1", name: "bash", status: "running" }],
        },
      ],
      live: {
        state: "active",
        queued: 0,
        turns: 1,
        streamingText: "Stale streaming output",
        activeTools: [{ callId: "c1", name: "bash", status: "running" }],
        lastFailure: null,
      },
    });

    const dataSource: ThreadViewerDataSource = {
      readThreadTranscript: async () => activeSnapshot,
      subscribeThread: async (_id, _onUpdate, opts) => {
        // Server closes stream during setup before returning subscribed: false
        opts?.onClose?.("server_closed");
        return { subscribed: false, unsubscribe: () => undefined };
      },
      steerTask: async () => "ok",
      messageOrchestrator: async () => "ok",
      tellThread: async () => "ok",
    };

    await openThreadViewer(
      {
        hasUI: true,
        mode: "tui",
        ui: {
          notify: () => undefined,
          custom: async <T,>(factory: any): Promise<T> => {
            let resolved!: (val: T) => void;
            const promise = new Promise<T>((r) => {
              resolved = r;
            });
            const component = factory({ terminal: { rows: 24 }, requestRender: () => undefined }, null, {}, resolved);
            const plain = component.render(80).join("\n");
            expect(plain).toContain("[disconnected]");
            expect(plain).toContain("Live stream closed by daemon.");
            expect(plain).not.toContain("Stale streaming output");
            expect(plain).not.toContain("Active tools:");
            expect(plain).not.toContain("[running]");
            component.handleInput("\x1b");
            return promise;
          },
        },
      } as never,
      dataSource,
      "10",
    );
  });

  it("aborts cleanly without opening overlay when shutdown fires while subscribeThread is pending", async () => {
    let resolveSubscribe!: (val: any) => void;
    let unsubscribeCalls = 0;
    let customOpened = false;
    let externalDispose: (() => void) | null = null;

    const dataSource: ThreadViewerDataSource = {
      readThreadTranscript: async () => makeSnapshot(),
      subscribeThread: () =>
        new Promise((r) => {
          resolveSubscribe = r;
        }),
      steerTask: async () => "ok",
      messageOrchestrator: async () => "ok",
      tellThread: async () => "ok",
    };

    const viewerPromise = openThreadViewer(
      {
        hasUI: true,
        mode: "tui",
        ui: {
          notify: () => undefined,
          custom: async () => {
            customOpened = true;
            return undefined;
          },
        },
      } as never,
      dataSource,
      "10",
      {
        onRegisterDispose: (dispose) => {
          externalDispose = dispose;
          return () => undefined;
        },
      },
    );

    // Trigger shutdown BEFORE subscribeThread resolves
    expect(externalDispose).not.toBeNull();
    externalDispose!();

    // Now resolve the pending subscribeThread
    resolveSubscribe({
      subscribed: true,
      transcript: makeSnapshot(),
      unsubscribe: () => {
        unsubscribeCalls += 1;
      },
    });

    await viewerPromise;
    expect(customOpened).toBe(false);
    expect(unsubscribeCalls).toBe(1);
  });
});

describe("board t shortcut, /factory thread <id> interactive/headless wiring, and session_shutdown cleanup", () => {
  it("shows t: thread in /factory board help bar at 80 and 140 columns and returns view-thread action on t", async () => {
    const task = makeTask();
    const dataSource: FactoryDataSource = {
      listTasks: async () => [task],
      getTask: async () => makeDetail(task),
      listCards: async () => [],
      listProviders: async () => [],
      recentEvents: () => [],
      decideCard: async () => "ok",
      swapThread: async () => "ok",
    };

    const ctx = {
      hasUI: true,
      ui: {
        notify: () => undefined,
        custom: async <T,>(
          factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: T) => void) => {
            render(width: number): string[];
            handleInput(data: string): void;
          },
        ): Promise<T> => {
          let resolved!: (val: T) => void;
          const promise = new Promise<T>((r) => {
            resolved = r;
          });
          const component = factory({ terminal: { rows: 24 }, requestRender: () => undefined }, makeAnsiTheme(), {}, resolved);

          const lines80 = component.render(80);
          for (const line of lines80) expect(piVisibleWidth(line)).toBeLessThanOrEqual(80);
          expect(lines80.map((l) => stripTerminalSequences(l)).join("\n")).toContain("t: thread");

          const lines140 = component.render(140);
          for (const line of lines140) expect(piVisibleWidth(line)).toBeLessThanOrEqual(140);
          expect(lines140.map((l) => stripTerminalSequences(l)).join("\n")).toContain("t: thread");

          // Kitty CSI-u encoded 't' also triggers view-thread
          component.handleInput("\x1b[116u");
          return promise;
        },
      },
    };

    const action = await openTaskBoardOverlay(ctx as never, dataSource);
    expect(action).toEqual({ action: "view-thread", taskKey: "PIF-14" });
  });

  it("openTaskThreadViewer opens single active thread directly and prompts with ctx.ui.select when multiple threads exist", async () => {
    const task = makeTask({ worker_thread_id: "10", orchestrator_thread_id: null });
    const openedThreads: string[] = [];
    const selectPrompts: string[] = [];

    const makeCtx = (pickIndex = 1) => ({
      hasUI: true,
      ui: {
        notify: () => undefined,
        select: async (title: string, items: string[]) => {
          selectPrompts.push(title);
          return items[pickIndex];
        },
        custom: async <T,>(
          factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: T) => void) => {
            render(width: number): string[];
            handleInput(data: string): void;
          },
        ): Promise<T> => {
          let resolved!: (val: T) => void;
          const promise = new Promise<T>((r) => {
            resolved = r;
          });
          const component = factory({ terminal: { rows: 24 }, requestRender: () => undefined }, null, {}, resolved);
          component.handleInput("\x1b");
          return promise;
        },
      },
    });

    // Case 1: Single active worker thread opens directly without ctx.ui.select
    const singleSource = {
      getTask: async () =>
        makeDetail(task, [
          {
            thread_id: "10",
            task_key: "PIF-14",
            kind: "worker" as const,
            stage_index: 0,
            retired: 0,
            created_at: 1,
            status: { threadId: "10", state: "active" as const, queued: 0, activeTools: [], lastFailure: null },
            usage: null,
          },
        ]),
      readThreadTranscript: async (id: string) => {
        openedThreads.push(id);
        return makeSnapshot({ threadId: id });
      },
      subscribeThread: async (id: string) => {
        openedThreads.push(id);
        return { subscribed: true as const, transcript: makeSnapshot({ threadId: id }), unsubscribe: () => undefined };
      },
      steerTask: async () => "ok",
      messageOrchestrator: async () => "ok",
      tellThread: async () => "ok",
    };

    await openTaskThreadViewer(makeCtx() as never, singleSource, "PIF-14");
    expect(selectPrompts).toEqual([]);
    expect(openedThreads).toEqual(["10"]);

    // Case 2: Multiple active threads (worker + orchestrator) prompts via ctx.ui.select
    const multiSource = {
      ...singleSource,
      getTask: async () =>
        makeDetail(makeTask({ worker_thread_id: "10", orchestrator_thread_id: "11" }), [
          {
            thread_id: "10",
            task_key: "PIF-14",
            kind: "worker" as const,
            stage_index: 0,
            retired: 0,
            created_at: 1,
            status: { threadId: "10", state: "active" as const, queued: 0, activeTools: [], lastFailure: null },
            usage: null,
          },
          {
            thread_id: "11",
            task_key: "PIF-14",
            kind: "orchestrator" as const,
            stage_index: 0,
            retired: 0,
            created_at: 2,
            status: { threadId: "11", state: "idle" as const, queued: 0, activeTools: [], lastFailure: null },
            usage: null,
          },
        ]),
    };

    await openTaskThreadViewer(makeCtx(1) as never, multiSource, "PIF-14");
    expect(selectPrompts).toEqual(["Select a thread for PIF-14"]);
    expect(openedThreads).toEqual(["10", "11"]);

    // Case 3: Active replacement worker + retired previous worker still prompts so user can pick the retired worker
    const swappedSource = {
      ...singleSource,
      getTask: async () =>
        makeDetail(makeTask({ worker_thread_id: "20" }), [
          {
            thread_id: "10",
            task_key: "PIF-14",
            kind: "worker" as const,
            stage_index: 0,
            retired: 1,
            created_at: 1,
            status: { threadId: "10", state: "idle" as const, queued: 0, activeTools: [], lastFailure: null },
            usage: null,
          },
          {
            thread_id: "20",
            task_key: "PIF-14",
            kind: "worker" as const,
            stage_index: 0,
            retired: 0,
            created_at: 2,
            status: { threadId: "20", state: "active" as const, queued: 0, activeTools: [], lastFailure: null },
            usage: null,
          },
        ]),
    };

    await openTaskThreadViewer(makeCtx(1) as never, swappedSource, "PIF-14");
    expect(selectPrompts).toEqual(["Select a thread for PIF-14", "Select a thread for PIF-14"]);
    expect(openedThreads).toEqual(["10", "11", "10"]);
  });

  it("wires /factory thread <id> to live viewer in interactive mode, formatted output in headless mode, and unsubscribes on session_shutdown", async () => {
    let commandHandler: ((args: string, ctx: any) => Promise<void>) | null = null;
    const eventHandlers = new Map<string, (...args: any[]) => unknown>();
    let unsubscribeCalls = 0;

    const sentMessages: { content: string; customType?: string }[] = [];
    const appendedEntries: { customType: string; data: unknown }[] = [];
    const printOutputs: { text: string; isError: boolean }[] = [];
    const pi = {
      registerTool: () => undefined,
      registerCommand: (name: string, def: { handler: (args: string, ctx: any) => Promise<void> }) => {
        if (name === "factory") commandHandler = def.handler;
      },
      sendMessage: (msg: { content: string; customType?: string }) => {
        sentMessages.push(msg);
      },
      appendEntry: (customType: string, data?: unknown) => {
        appendedEntries.push({ customType, data });
      },
      on: (event: string, handler: (...args: any[]) => unknown) => {
        eventHandlers.set(event, handler);
        return () => eventHandlers.delete(event);
      },
    };

    const snapshot = makeSnapshot({
      threadId: "42",
      role: "worker",
      taskKey: "PIF-14",
      messages: [
        { id: "m1", role: "assistant", text: "Line A\n\x1b[31m\x9b32mLine B\x85" },
      ],
    });
    let lastSubscribeOpts: unknown = null;
    const fakeEngine = {
      tasks: () => [makeTask({ worker_thread_id: "42" })],
      cards: () => [],
      describe: () => makeDetail(makeTask({ worker_thread_id: "42" })),
      threadTranscript: async () => snapshot,
      subscribeThread: async (_id: string, _onUpdate: unknown, opts: unknown) => {
        lastSubscribeOpts = opts;
        return {
          transcript: snapshot,
          unsubscribe: () => {
            unsubscribeCalls += 1;
          },
        };
      },
      steer: () => ({ key: "PIF-14", threadId: "42", phase: "building" }),
    } as unknown as Engine;
    const fakeHost = {
      providers: { list: async () => [] },
    } as unknown as FactoryHost;

    registerFactoryExtension(pi as never, OPERATIONS, { engine: fakeEngine, host: fakeHost }, {
      writePrintOutput: (text, isError) => printOutputs.push({ text, isError }),
    });
    expect(commandHandler).not.toBeNull();

    // 1. Print mode (`hasUI: false, mode: "print"`, no-op notify) delivers sanitized formatted output without calling pi.sendMessage
    await commandHandler!("thread 42", {
      hasUI: false,
      mode: "print",
      ui: {
        notify: () => undefined,
        setStatus: () => undefined,
      },
    });
    expect(sentMessages).toEqual([]);
    expect(printOutputs.length).toBe(1);
    expect(printOutputs[0]!.isError).toBe(false);
    expect(printOutputs[0]!.text).toContain("Thread 42");
    expect(printOutputs[0]!.text).toContain("[worker · PIF-14");
    expect(printOutputs[0]!.text).toContain("Line A\nLine B");
    expect(printOutputs[0]!.text).not.toContain("\x1b[31m");
    expect(printOutputs[0]!.text).not.toContain("\x9b");
    expect(printOutputs[0]!.text).not.toContain("\x85");

    // 1b. JSON mode (`hasUI: false, mode: "json"`, no-op notify) emits custom entry via pi.appendEntry without polluting LLM context
    await commandHandler!("thread 42", {
      hasUI: false,
      mode: "json",
      ui: {
        notify: () => undefined,
        setStatus: () => undefined,
      },
    });
    expect(sentMessages).toEqual([]);
    expect(appendedEntries.length).toBe(1);
    expect(appendedEntries[0]!.customType).toBe("pi-factory-command");
    expect((appendedEntries[0]!.data as { ok: boolean; command: string; output: string }).ok).toBe(true);
    expect((appendedEntries[0]!.data as { output: string }).output).toContain("Thread 42");

    // 2. RPC mode (`hasUI: true, mode: "rpc"`) also falls back to formatted output instead of opening custom overlay
    const rpcNotices: { text: string; kind: string }[] = [];
    let rpcCustomCalled = false;
    await commandHandler!("thread 42", {
      hasUI: true,
      mode: "rpc",
      ui: {
        notify: (text: string, kind: string) => rpcNotices.push({ text, kind }),
        setStatus: () => undefined,
        custom: async () => {
          rpcCustomCalled = true;
          return undefined;
        },
      },
    });
    expect(rpcCustomCalled).toBe(false);
    expect(rpcNotices.length).toBe(1);
    expect(rpcNotices[0]!.text).toContain("Thread 42");

    // 3. Interactive TUI mode (`hasUI: true, mode: "tui"`) parses option-before-positional via registry and unsubscribes on session_shutdown
    let customOpened = false;
    const openPromise = commandHandler!("thread --limit 25 42", {
      hasUI: true,
      mode: "tui",
      ui: {
        notify: () => undefined,
        setStatus: () => undefined,
        custom: async <T,>(
          factory: (tui: unknown, theme: unknown, kb: unknown, done: (value: T) => void) => {
            render(width: number): string[];
            handleInput(data: string): void;
          },
        ): Promise<T> => {
          customOpened = true;
          let resolved!: (val: T) => void;
          const promise = new Promise<T>((r) => {
            resolved = r;
          });
          const component = factory({ terminal: { rows: 24 }, requestRender: () => undefined }, null, {}, resolved);
          expect(component.render(80).join("\n")).toContain("Thread 42");
          // Trigger session_shutdown while viewer is still open
          eventHandlers.get("session_shutdown")?.({}, { ui: { setStatus: () => undefined } });
          return promise;
        },
      },
    });

    await openPromise;
    expect(customOpened).toBe(true);
    expect(lastSubscribeOpts).toEqual({ limit: 25 });
    expect(unsubscribeCalls).toBe(1);
  });

  it("documents /factory thread <id> and the board t shortcut in README.md", () => {
    const readme = readFileSync(resolve(rootDir, "README.md"), "utf8");
    expect(readme).toContain("/factory thread <id>");
    expect(readme).toContain("`t`: Open the live thread viewer");
  });

  it("enforces expectedThreadId in steer/message and rejects tell to a retired thread atomically", async () => {
    const currentTask = makeTask({ key: "PIF-14", worker_thread_id: "20", orchestrator_thread_id: "30" });
    const messaging = createMessaging({
      store: {
        threadLink: (id: string) =>
          id === "10"
            ? { thread_id: "10", task_key: "PIF-14", kind: "worker", stage_index: 0, retired: 1, created_at: 1 }
            : null,
        pendingThreadDeliveries: () => [],
        insertThreadDelivery: () => 1,
        settleThreadDelivery: () => undefined,
        failThreadDelivery: () => "pending",
        requeueFailedThreadDeliveries: () => undefined,
        atomic: <T,>(fn: () => T) => fn(),
      } as never,
      host: {
        threads: {
          status: async () => ({ threadId: "10", state: "idle", queued: 0, activeTools: [], lastFailure: null }),
          send: async () => undefined,
        },
      } as never,
      loadTask: () => currentTask,
      effectiveOrchestrator: (t) => t.orchestrator_thread_id,
      atomic: <T,>(work: () => T) => work(),
      event: () => undefined,
      message: () => undefined,
      track: () => undefined,
      fail: () => undefined,
    });

    // Stale worker thread ID is rejected before queuing
    expect(() => messaging.steer("PIF-14", "hello", null, "10")).toThrow(/no longer PIF-14's active worker/);
    expect(messaging.steer("PIF-14", "hello", null, "20")).toEqual({ key: "PIF-14", threadId: "20", phase: "building" });

    // Stale orchestrator thread ID is rejected before queuing
    expect(() => messaging.message("PIF-14", "hello", null, "29")).toThrow(/no longer PIF-14's active orchestrator/);
    expect(messaging.message("PIF-14", "hello", null, "30")).toEqual({ key: "PIF-14", threadId: "30", phase: "building" });

    // Retired thread is rejected atomically by tell()
    await expect(messaging.tell("10", "hello", null)).rejects.toBeInstanceOf(RetiredThreadError);
  });

  it("notifies fresh DaemonClient.subscribeThread onClose listener on server thread_closed and socket disconnect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pif-14-sock-"));
    const socketPath = join(dir, "test.sock");
    const sockets: import("node:net").Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.setEncoding("utf8");
      let buf = "";
      socket.on("data", (chunk: string) => {
        buf += chunk;
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line) as { id: string; method: string; threadId?: string };
          if (req.method === "subscribe_thread") {
            const snap = makeSnapshot({ threadId: req.threadId ?? "10" });
            socket.write(`${JSON.stringify({ id: req.id, ok: true, result: { subscribed: true, transcript: snap } })}\n`);
          }
        }
      });
    });

    await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));
    try {
      const client = await DaemonClient.connect({ socketPath, token: "test-token" });
      try {
        // Case 1: Fresh stream receives server thread_closed frame
        const closedReasons: string[] = [];
        let resolveClosed!: () => void;
        const closedDone = new Promise<void>((r) => {
          resolveClosed = r;
        });
        const sub1 = await client.subscribeThread("10", () => undefined, {
          onClose: (reason) => {
            closedReasons.push(reason);
            resolveClosed();
          },
        });
        expect(sub1.subscribed).toBe(true);
        sockets[0]!.write(`${JSON.stringify({ type: "thread_closed", threadId: "10", reason: "unauthorized" })}\n`);
        await closedDone;
        expect(closedReasons).toEqual(["server_closed"]);

        // Case 2: Fresh stream receives disconnected on socket close
        const disconnectReasons: string[] = [];
        let resolveDisconnect!: () => void;
        const disconnectDone = new Promise<void>((r) => {
          resolveDisconnect = r;
        });
        const sub2 = await client.subscribeThread("11", () => undefined, {
          onClose: (reason) => {
            disconnectReasons.push(reason);
            resolveDisconnect();
          },
        });
        expect(sub2.subscribed).toBe(true);
        sockets[0]!.destroy();
        await disconnectDone;
        expect(disconnectReasons).toEqual(["disconnected"]);
      } finally {
        client.close();
      }
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
