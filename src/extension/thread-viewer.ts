// Interactive pi-tui Live Thread Viewer & Interactive Console modal (`/factory thread <id>` and board `t` shortcut).
// Subscribes to live thread updates via `subscribe_thread`, renders conversation messages, tool calls/results,
// and LiveDoc streaming/active-tool status inside the shared centered `theme.bg`-backed modal frame, and provides
// an inline pi-tui `Input` prompt that routes submissions via `steer`, `message`, or `tell`.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  Input,
  isKeyRelease,
  Key,
  matchesKey,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { TaskDetail, ThreadTranscriptSnapshot } from "../engine/engine.js";
import { applyThreadTranscriptUpdate, resolveToolCallStatuses } from "../engine/transcript-state.js";
import type {
  ReadThreadTranscriptOptions,
  ThreadLiveState,
  ThreadMessage,
  ThreadToolCall,
  ThreadTranscriptUpdate,
} from "../host/types.js";
import {
  createModalFrame,
  DEFAULT_MODAL_OVERLAY_OPTIONS,
  isInteractiveTui,
  PANEL_BG,
  resolveModalViewportHeight,
  sanitizeInline,
  sanitizeMultiline,
  SELECTED_BG,
  truncateLine,
  type ModalFrame,
} from "./tui-frame.js";

const MIN_VIEWER_HEIGHT = 16;

export type ThreadSendRoute =
  | { kind: "steer"; key: string }
  | { kind: "message"; key: string }
  | { kind: "tell"; thread: string };

export interface ThreadViewerSubscribeOptions extends ReadThreadTranscriptOptions {
  /** Called when the daemon closes the thread stream or the connection drops unexpectedly. */
  onClose?: (reason: "server_closed" | "disconnected") => void;
}

export interface ThreadViewerSubscriptionResult {
  subscribed: true;
  transcript: ThreadTranscriptSnapshot;
  unsubscribe: () => void | Promise<void>;
}

export interface ThreadViewerSubscriptionFailed {
  subscribed: false;
  transcript?: undefined;
  unsubscribe: () => void | Promise<void>;
}

export interface ThreadViewerDataSource {
  getTask?(key: string): Promise<TaskDetail>;
  readThreadTranscript(threadId: string, options?: ReadThreadTranscriptOptions): Promise<ThreadTranscriptSnapshot>;
  subscribeThread?(
    threadId: string,
    onUpdate: (update: ThreadTranscriptUpdate) => void,
    options?: ThreadViewerSubscribeOptions,
  ): Promise<ThreadViewerSubscriptionResult | ThreadViewerSubscriptionFailed>;
  steerTask(input: { key: string; text: string; thread?: string }): Promise<string>;
  messageOrchestrator(input: { key: string; text: string; thread?: string }): Promise<string>;
  tellThread(input: { thread: string; text: string }): Promise<string>;
}

export interface ThreadViewerOptions {
  /** Maximum recent messages requested for the initial snapshot (default 50). */
  limit?: number;
  /** Optional maximum overlay height in terminal rows (defaults to terminal rows or 20). */
  maxHeight?: number;
  /** Optional hook to register a disposer for session_shutdown cleanup. Returns an unregister callback. */
  onRegisterDispose?: (dispose: () => void) => () => void;
}

/**
 * Determine which Factory messaging operation to use when sending from the Live Thread Viewer:
 * - `steer` when the thread is a task's active (non-retired) worker,
 * - `message` when the thread is a task or goal's active (non-retired) orchestrator,
 * - `tell` for any other thread (reviewer, delegate, retired, or unbound).
 */
export function resolveThreadSendRoute(
  snapshot: Pick<ThreadTranscriptSnapshot, "threadId" | "role" | "taskKey" | "retired">,
): ThreadSendRoute {
  if (!snapshot.retired && snapshot.taskKey !== null) {
    if (snapshot.role === "worker") {
      return { kind: "steer", key: snapshot.taskKey };
    }
    if (snapshot.role === "orchestrator") {
      return { kind: "message", key: snapshot.taskKey };
    }
  }
  return { kind: "tell", thread: snapshot.threadId };
}

/** Apply an incremental `ThreadTranscriptUpdate` to a `ThreadTranscriptSnapshot` (shared Pi-agnostic logic). */
export { applyThreadTranscriptUpdate as applyThreadUpdate } from "../engine/transcript-state.js";

export function wrapPlainLines(text: string, width: number, indent = ""): string[] {
  const safeWidth = Math.max(1, width);
  const indentWidth = visibleWidth(indent);
  const contentWidth = Math.max(1, safeWidth - indentWidth);
  const cleaned = sanitizeMultiline(text);
  const rawLines = cleaned.split("\n");
  const out: string[] = [];
  for (const rawLine of rawLines) {
    if (rawLine === "") {
      out.push(indent);
      continue;
    }
    const wrapped = wrapTextWithAnsi(rawLine, contentWidth);
    if (wrapped.length === 0) {
      out.push(indent);
    } else {
      for (const piece of wrapped) {
        out.push(`${indent}${truncateLine(piece, contentWidth)}`);
      }
    }
  }
  return out;
}

export function formatToolArgs(args: Record<string, unknown> | undefined): string {
  if (!args) return "";
  try {
    const serialized = sanitizeInline(JSON.stringify(args));
    if (serialized.length <= 120) return serialized;
    return `${serialized.slice(0, 117)}...`;
  } catch {
    return "";
  }
}

function formatToolCallLine(call: ThreadToolCall): string {
  const safeName = sanitizeInline(call.name);
  const args = formatToolArgs(call.arguments);
  const statusTag = call.status ? ` [${sanitizeInline(call.status)}]` : "";
  return `  ⚙ ${safeName}(${args})${statusTag}`;
}

export function formatTokenUsage(snapshot: ThreadTranscriptSnapshot): string {
  const tokens = snapshot.usage?.totalTokens ?? 0;
  const formattedTokens = tokens.toLocaleString("en-US");
  const cost = snapshot.usage?.cost ?? 0;
  if (cost > 0) {
    return `${formattedTokens} tokens ($${cost.toFixed(cost < 0.01 ? 4 : 2)})`;
  }
  return `${formattedTokens} tokens`;
}

export function formatStatusLabel(snapshot: ThreadTranscriptSnapshot, streamDisconnected: boolean): string {
  if (streamDisconnected) return "disconnected";
  if (snapshot.retired) return "retired";
  const queued = snapshot.live.queued > 0 ? ` · ${snapshot.live.queued} queued` : "";
  return `${snapshot.live.state}${queued}`;
}

function buildTranscriptLines(snapshot: ThreadTranscriptSnapshot, innerWidth: number, frame: ModalFrame): string[] {
  const { theme } = frame;
  const lines: string[] = [];

  if (snapshot.hasEarlier) {
    lines.push(theme.fg("muted", truncateLine("… earlier messages omitted", innerWidth)));
  }

  if (snapshot.messages.length === 0) {
    lines.push(theme.fg("muted", truncateLine("No messages yet.", innerWidth)));
    return lines;
  }

  const resolvedMessages = resolveToolCallStatuses(snapshot.messages, snapshot.live);
  for (let i = 0; i < resolvedMessages.length; i += 1) {
    const msg = resolvedMessages[i]!;
    if (i > 0) lines.push("");
    renderMessage(msg, innerWidth, frame, lines);
  }

  return lines;
}

function renderMessage(msg: ThreadMessage, innerWidth: number, frame: ModalFrame, out: string[]): void {
  const { theme } = frame;

  if (msg.role === "user") {
    out.push(theme.bold(theme.fg("accent", "[user]")));
    if (msg.text.trim().length > 0) {
      for (const line of wrapPlainLines(msg.text, innerWidth, "  ")) {
        out.push(theme.fg("text", line));
      }
    }
    return;
  }

  if (msg.role === "system") {
    out.push(theme.bold(theme.fg("muted", "[system]")));
    if (msg.text.trim().length > 0) {
      for (const line of wrapPlainLines(msg.text, innerWidth, "  ")) {
        out.push(theme.fg("muted", line));
      }
    }
    return;
  }

  if (msg.role === "toolResult") {
    const safeToolName = sanitizeInline(msg.toolName ?? "?");
    const label = `[toolResult ${safeToolName}${msg.isError ? " error" : ""}]`;
    out.push(msg.isError ? theme.bold(theme.fg("error", label)) : theme.fg("muted", label));
    if (msg.text.trim().length > 0) {
      const color = msg.isError ? "error" : "dim";
      for (const line of wrapPlainLines(msg.text, innerWidth, "  ")) {
        out.push(theme.fg(color, line));
      }
    }
    return;
  }

  // assistant
  out.push(theme.bold(theme.fg("success", "[assistant]")));
  if (msg.thinking && msg.thinking.trim().length > 0) {
    const firstThinking = sanitizeMultiline(msg.thinking).split("\n").find((l) => l.trim().length > 0) ?? "";
    if (firstThinking.length > 0) {
      out.push(theme.fg("dim", truncateLine(`  [thinking] ${firstThinking}`, innerWidth)));
    }
  }
  if (msg.text.trim().length > 0) {
    for (const line of wrapPlainLines(msg.text, innerWidth, "  ")) {
      out.push(theme.fg("text", line));
    }
  }
  if (msg.toolCalls && msg.toolCalls.length > 0) {
    for (const call of msg.toolCalls) {
      const callColor = call.status === "error" || call.isError ? "error" : call.status === "done" ? "muted" : "warning";
      out.push(theme.fg(callColor, truncateLine(formatToolCallLine(call), innerWidth)));
      if (call.output && call.output.trim().length > 0) {
        const outputFirst = sanitizeMultiline(call.output).split("\n").find((l) => l.trim().length > 0) ?? "";
        if (outputFirst.length > 0) {
          out.push(theme.fg(call.isError ? "error" : "dim", truncateLine(`    → ${outputFirst}`, innerWidth)));
        }
      }
    }
  }
  if (msg.text.trim().length === 0 && (!msg.toolCalls || msg.toolCalls.length === 0)) {
    out.push(theme.fg("muted", "  (empty)"));
  }
}

export function buildLiveFooterLines(
  live: ThreadLiveState,
  innerWidth: number,
  frame: ModalFrame,
  options: { toolPrefix?: string; includeStreamingText?: boolean } = {},
): string[] {
  const { theme } = frame;
  const lines: string[] = [];
  const toolPrefix = options.toolPrefix ?? "⚙";
  const includeStreamingText = options.includeStreamingText ?? true;

  if (live.activeTools.length > 0) {
    const summary = live.activeTools
      .map((t) => `${sanitizeInline(t.name)} (${sanitizeInline(t.status ?? "running")})`)
      .join(", ");
    lines.push(theme.fg("warning", truncateLine(`${toolPrefix} Active tools: ${summary}`, innerWidth)));
  }

  if (includeStreamingText && live.streamingText && live.streamingText.trim().length > 0) {
    const cleaned = sanitizeMultiline(live.streamingText)
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const tail = cleaned[cleaned.length - 1] ?? "";
    if (tail.length > 0) {
      lines.push(theme.fg("accent", truncateLine(`▸ Streaming: ${tail}`, innerWidth)));
    }
  } else if (live.streamingThinking && live.streamingThinking.trim().length > 0) {
    const cleaned = sanitizeMultiline(live.streamingThinking)
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const tail = cleaned[cleaned.length - 1] ?? "";
    if (tail.length > 0) {
      lines.push(theme.fg("muted", truncateLine(`▸ Thinking: ${tail}`, innerWidth)));
    }
  }

  if (live.retry !== undefined && live.retry !== null) {
    lines.push(theme.fg("warning", truncateLine(`↻ Retrying: ${sanitizeInline(live.retry.error)}`, innerWidth)));
  }

  if (live.lastFailure !== null && live.lastFailure.trim().length > 0) {
    lines.push(theme.fg("error", truncateLine(`✖ Last failure: ${sanitizeInline(live.lastFailure)}`, innerWidth)));
  }

  return lines;
}

export function formatRoutePrefix(route: ThreadSendRoute): string {
  if (route.kind === "steer") return `steer ${sanitizeInline(route.key)} > `;
  if (route.kind === "message") return `message ${sanitizeInline(route.key)} > `;
  return `tell ${sanitizeInline(route.thread)} > `;
}

function buildRuntimeHeaderLine(model: string | null, tokensText: string, innerWidth: number): string {
  if (!model) return truncateLine(tokensText, innerWidth);
  const safeModel = sanitizeInline(model);
  const full = `${safeModel} · ${tokensText}`;
  if (visibleWidth(full) <= innerWidth) return full;
  const tokensWidth = visibleWidth(tokensText);
  const sepWidth = 3; // " · "
  const modelBudget = innerWidth - sepWidth - tokensWidth;
  if (modelBudget >= 4) {
    return `${truncateLine(safeModel, modelBudget)} · ${tokensText}`;
  }
  return truncateLine(tokensText, innerWidth);
}

function buildHelpLine(
  inputMode: boolean,
  route: ThreadSendRoute,
  autoFollow: boolean,
  scrollOffset: number,
  windowEnd: number,
  totalLines: number,
  innerWidth: number,
): string {
  if (inputMode) {
    const routeLabel = route.kind === "tell" ? `tell ${sanitizeInline(route.thread)}` : `${route.kind} ${sanitizeInline(route.key)}`;
    return truncateLine(`Enter: send (${routeLabel})  Esc: browse  PgUp/PgDn: scroll`, innerWidth);
  }
  const followBadge =
    totalLines === 0
      ? "[EMPTY]"
      : autoFollow
        ? "[FOLLOW]"
        : `[${scrollOffset + 1}-${windowEnd}/${totalLines}]`;
  const wide = `j/k,↑/↓: scroll  PgUp/PgDn: page  g/G: top/follow  i/Enter: input  Esc/q: close  ${followBadge}`;
  if (visibleWidth(wide) <= innerWidth) return wide;
  const compact = `j/k,PgUp/Dn: scroll  g/G: top/follow  i/Enter: input  Esc/q: close ${followBadge}`;
  if (visibleWidth(compact) <= innerWidth) return compact;
  return truncateLine(`j/k: scroll  g/G: follow  i: input  Esc: close ${followBadge}`, innerWidth);
}

/**
 * Open the interactive pi-tui Live Thread Viewer modal for `threadId`.
 * Subscribes to live updates via `subscribe_thread` while open and unsubscribes cleanly on close or disposal.
 */
export async function openThreadViewer(
  ctx: Pick<ExtensionContext, "ui" | "hasUI"> & { mode?: ExtensionContext["mode"] },
  dataSource: ThreadViewerDataSource,
  threadId: string,
  options: ThreadViewerOptions = {},
): Promise<void> {
  if (!isInteractiveTui(ctx)) {
    ctx.ui.notify("Interactive thread viewer requires an interactive Pi TUI session.", "warning");
    return;
  }

  let closed = false;
  let streamDisconnected = false;
  let unsubscribeFn: (() => void | Promise<void>) | null = null;
  let requestRenderRef: (() => void) | null = null;
  let doneRef: ((value: undefined) => void) | null = null;

  let snapshot: ThreadTranscriptSnapshot | null = null;
  const pendingUpdates: ThreadTranscriptUpdate[] = [];
  const readOptions: ReadThreadTranscriptOptions = options.limit === undefined ? {} : { limit: options.limit };

  let autoFollow = true;
  let scrollOffset = 0;
  let maxScroll = 0;
  let lastBodyViewportHeight = 10;

  let inputMode = false;
  let sending = false;
  let statusMessage = "";
  let statusKind: "info" | "success" | "error" = "info";

  const detachSubscription = () => {
    const unsub = unsubscribeFn;
    unsubscribeFn = null;
    if (unsub !== null) {
      try {
        void Promise.resolve(unsub()).catch(() => undefined);
      } catch {
        // Ignore unsubscribe errors during teardown.
      }
    }
  };

  const closeViewer = () => {
    if (closed) return;
    closed = true;
    detachSubscription();
    const done = doneRef;
    doneRef = null;
    requestRenderRef = null;
    done?.(undefined);
  };

  // Register for session_shutdown BEFORE awaiting subscription setup so shutdown during setup aborts cleanly.
  const unregisterExternalDispose = options.onRegisterDispose?.(() => {
    closeViewer();
  });

  const applyDisconnectedState = (snap: ThreadTranscriptSnapshot): ThreadTranscriptSnapshot => {
    const idleLive: ThreadLiveState = {
      ...snap.live,
      state: "idle",
      streamingText: undefined,
      streamingThinking: undefined,
      activeTools: [],
    };
    return {
      ...snap,
      live: idleLive,
      messages: resolveToolCallStatuses(snap.messages, idleLive),
    };
  };

  const handleStreamClosed = (reason: "server_closed" | "disconnected") => {
    if (closed) return;
    streamDisconnected = true;
    if (snapshot !== null) {
      snapshot = applyDisconnectedState(snapshot);
    }
    statusKind = "error";
    statusMessage =
      reason === "server_closed"
        ? "Live stream closed by daemon."
        : "Live stream disconnected from daemon.";
    requestRenderRef?.();
  };

  try {
    try {
      if (typeof dataSource.subscribeThread === "function") {
        const sub = await dataSource.subscribeThread(
          threadId,
          (update) => {
            if (closed) return;
            if (snapshot === null) {
              pendingUpdates.push(update);
              return;
            }
            snapshot = applyThreadTranscriptUpdate(snapshot, update);
            requestRenderRef?.();
          },
          { ...readOptions, onClose: handleStreamClosed },
        );
        if (closed) {
          void Promise.resolve(sub.unsubscribe()).catch(() => undefined);
          return;
        }
        if (sub.subscribed) {
          let baseline = sub.transcript;
          for (const buffered of pendingUpdates.splice(0)) {
            baseline = applyThreadTranscriptUpdate(baseline, buffered);
          }
          snapshot = streamDisconnected ? applyDisconnectedState(baseline) : baseline;
          unsubscribeFn = sub.unsubscribe;
        } else {
          const fallback = await dataSource.readThreadTranscript(threadId, readOptions);
          snapshot = streamDisconnected ? applyDisconnectedState(fallback) : fallback;
        }
      } else {
        const fallback = await dataSource.readThreadTranscript(threadId, readOptions);
        snapshot = streamDisconnected ? applyDisconnectedState(fallback) : fallback;
      }
    } catch (error) {
      detachSubscription();
      if (!closed) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(message, "error");
      }
      return;
    }

    if (closed || snapshot === null) {
      detachSubscription();
      return;
    }

    const input = new Input({ prompt: "" });

    const submitMessage = (rawValue: string) => {
      if (closed || sending || snapshot === null) return;
      const text = rawValue.trim();
      if (text === "") return;

      if (snapshot.retired) {
        statusKind = "error";
        statusMessage = `Thread ${sanitizeInline(snapshot.threadId)} is retired and cannot accept new messages.`;
        requestRenderRef?.();
        return;
      }

      const route = resolveThreadSendRoute(snapshot);
      const savedDraft = rawValue;
      input.setValue("");
      sending = true;
      statusKind = "info";
      statusMessage = `Queueing via ${route.kind}...`;
      requestRenderRef?.();

      const sendPromise =
        route.kind === "steer"
          ? dataSource.steerTask({ key: route.key, text, thread: snapshot.threadId })
          : route.kind === "message"
            ? dataSource.messageOrchestrator({ key: route.key, text, thread: snapshot.threadId })
            : dataSource.tellThread({ thread: route.thread, text });

      void sendPromise
        .then((confirmation) => {
          if (closed) return;
          sending = false;
          statusKind = "success";
          statusMessage = confirmation || `Queued via ${route.kind}.`;
          requestRenderRef?.();
        })
        .catch((error) => {
          if (closed) return;
          sending = false;
          statusKind = "error";
          statusMessage = error instanceof Error ? error.message : String(error);
          if (input.getValue() === "") {
            input.setValue(savedDraft);
          }
          requestRenderRef?.();
        });
    };

    input.onSubmit = (value) => submitMessage(value);
    input.onEscape = () => {
      inputMode = false;
      input.focused = false;
      requestRenderRef?.();
    };

    await ctx.ui.custom<undefined>(
      (tui, rawTheme, _keybindings, done) => {
        const frame = createModalFrame(rawTheme);
        const { theme } = frame;
        doneRef = done;
        if (closed) {
          done(undefined);
        }
        requestRenderRef = () => {
          if (!closed && typeof (tui as { requestRender?: () => void }).requestRender === "function") {
            (tui as { requestRender: () => void }).requestRender();
          }
        };

        return {
          render(width: number): string[] {
            const current = snapshot!;
            const safeWidth = Math.max(1, Math.floor(width));
            const innerWidth = safeWidth >= 5 ? safeWidth - 4 : Math.max(1, safeWidth - 2);
            const viewportHeight = resolveModalViewportHeight(tui, options.maxHeight);

            const statusLabel = formatStatusLabel(current, streamDisconnected);
            const statusColor = streamDisconnected
              ? "error"
              : current.retired
                ? "warning"
                : current.live.state === "active"
                  ? "accent"
                  : "muted";
            const statusBadge = {
              plain: `[${statusLabel}]`,
              styled:
                current.live.state === "active" && !current.retired && !streamDisconnected
                  ? theme.bold(theme.fg(statusColor, `[${statusLabel}]`))
                  : theme.fg(statusColor, `[${statusLabel}]`),
            };

            const titlePlain = `Thread ${sanitizeInline(current.threadId)}`;
            if (viewportHeight === 1) {
              return [frame.buildTopBorder(safeWidth, titlePlain, statusBadge)];
            }
            if (viewportHeight === 2) {
              return [frame.buildTopBorder(safeWidth, titlePlain, statusBadge), frame.buildBottomBorder(safeWidth)];
            }

            const lines: string[] = [];
            lines.push(frame.buildTopBorder(safeWidth, titlePlain, statusBadge));

            // Header metadata row(s): role, taskKey, status, model, and reserved token usage.
            if (viewportHeight >= 5) {
              const identityParts: string[] = [];
              if (current.role !== null) identityParts.push(`role: ${sanitizeInline(current.role)}`);
              if (current.taskKey !== null) identityParts.push(`task: ${sanitizeInline(current.taskKey)}`);
              identityParts.push(statusLabel);

              const model =
                current.providerId && current.model
                  ? `${sanitizeInline(current.providerId)}/${sanitizeInline(current.model)}`
                  : current.model
                    ? sanitizeInline(current.model)
                    : null;
              const tokensText = formatTokenUsage(current);
              const identityLine = identityParts.join(" · ");
              const runtimeLine = buildRuntimeHeaderLine(model, tokensText, innerWidth);
              const combined = `${identityLine} · ${model ? `${model} · ` : ""}${tokensText}`;

              if (visibleWidth(combined) <= innerWidth) {
                lines.push(frame.buildBoxRow(theme.fg("muted", combined), safeWidth));
              } else if (viewportHeight >= 9) {
                lines.push(frame.buildBoxRow(theme.fg("muted", truncateLine(identityLine, innerWidth)), safeWidth));
                lines.push(frame.buildBoxRow(theme.fg("muted", runtimeLine), safeWidth));
              } else {
                lines.push(frame.buildBoxRow(theme.fg("muted", buildRuntimeHeaderLine(identityLine, tokensText, innerWidth)), safeWidth));
              }
            }
            if (viewportHeight >= 7) {
              lines.push(frame.buildDivider(safeWidth));
            }

            // Build footer (live indicator + input bar + optional status + help bar + bottom border).
            const route = resolveThreadSendRoute(current);
            const liveLines = viewportHeight >= 8 ? buildLiveFooterLines(current.live, innerWidth, frame) : [];

            const footerLines: string[] = [];
            for (const liveLine of liveLines) {
              footerLines.push(frame.buildBoxRow(liveLine, safeWidth));
            }

            if (viewportHeight >= 6) {
              const showDedicatedStatus =
                statusMessage !== "" &&
                lines.length + footerLines.length + 5 <= viewportHeight;
              if (statusMessage !== "" && !showDedicatedStatus) {
                footerLines.push(frame.buildDivider(safeWidth, sanitizeInline(statusMessage)));
              } else {
                footerLines.push(frame.buildDivider(safeWidth));
              }
              if (showDedicatedStatus) {
                const statusRowColor =
                  statusKind === "error" ? "error" : statusKind === "success" ? "success" : "muted";
                footerLines.push(
                  frame.buildBoxRow(theme.fg(statusRowColor, truncateLine(sanitizeInline(statusMessage), innerWidth)), safeWidth),
                );
              }
            }

            // Input bar row (delegated to pi-tui Input in input mode for Unicode grapheme safety + bracketed paste)
            if (viewportHeight >= 4) {
              const prefix = formatRoutePrefix(route);
              const prefixWidth = visibleWidth(prefix);
              const textCols = Math.max(1, innerWidth - prefixWidth);
              if (inputMode) {
                input.focused = true;
                const renderedInput = input.render(textCols)[0] ?? "";
                const content = theme.bold(theme.fg("accent", prefix)) + renderedInput;
                footerLines.push(frame.buildBoxRow(content, safeWidth, SELECTED_BG));
              } else {
                input.focused = false;
                const draft = input.getValue();
                const placeholder =
                  draft.length > 0
                    ? truncateLine(sanitizeInline(draft), textCols)
                    : current.retired
                      ? truncateLine("Thread is retired (read-only).", textCols)
                      : truncateLine("Press i or Enter to type a message...", textCols);
                const content = theme.fg("muted", prefix) + theme.fg(draft.length > 0 ? "text" : "dim", placeholder);
                footerLines.push(frame.buildBoxRow(content, safeWidth, PANEL_BG));
              }
            }

            // Transcript body lines
            const allBodyLines = buildTranscriptLines(current, innerWidth, frame);
            const includeHelp = viewportHeight >= 5;
            const reservedBottom = footerLines.length + (includeHelp ? 1 : 0) + 1; // +1 for bottom border
            const bodyBudget = Math.max(0, viewportHeight - lines.length - reservedBottom);
            lastBodyViewportHeight = Math.max(1, bodyBudget);

            maxScroll = Math.max(0, allBodyLines.length - bodyBudget);
            if (autoFollow) {
              scrollOffset = maxScroll;
            } else {
              scrollOffset = Math.max(0, Math.min(maxScroll, scrollOffset));
            }

            const visibleSlice = bodyBudget > 0 ? allBodyLines.slice(scrollOffset, scrollOffset + bodyBudget) : [];
            for (const bodyLine of visibleSlice) {
              lines.push(frame.buildBoxRow(bodyLine, safeWidth));
            }

            const windowEnd = Math.min(allBodyLines.length, scrollOffset + visibleSlice.length);
            if (includeHelp) {
              const helpText = buildHelpLine(
                inputMode,
                route,
                autoFollow,
                scrollOffset,
                windowEnd,
                allBodyLines.length,
                innerWidth,
              );
              footerLines.push(frame.buildBoxRow(theme.fg("muted", helpText), safeWidth));
            }
            footerLines.push(frame.buildBottomBorder(safeWidth));

            const minHeight = Math.min(viewportHeight, MIN_VIEWER_HEIGHT);
            const padRows = Math.max(0, minHeight - lines.length - footerLines.length);
            for (let i = 0; i < padRows; i += 1) {
              lines.push(frame.buildBoxRow("", safeWidth));
            }

            lines.push(...footerLines);
            return lines;
          },

          handleInput(data: string): void {
            if (closed || isKeyRelease(data)) return;
            const pageStep = Math.max(1, lastBodyViewportHeight - 1);

            if (inputMode) {
              if (matchesKey(data, Key.pageUp)) {
                autoFollow = false;
                scrollOffset = Math.max(0, scrollOffset - pageStep);
                requestRenderRef?.();
                return;
              }
              if (matchesKey(data, Key.pageDown)) {
                scrollOffset = Math.min(maxScroll, scrollOffset + pageStep);
                requestRenderRef?.();
                return;
              }
              const sanitizedData = data.replace(
                /\x1b\[200~([\s\S]*?)\x1b\[201~/g,
                (_match, payload: string) => `\x1b[200~${sanitizeInline(payload)}\x1b[201~`,
              );
              input.handleInput(sanitizedData);
              requestRenderRef?.();
              return;
            }

            // Browse mode (supports both legacy sequences and Kitty keyboard protocol)
            if (matchesKey(data, Key.escape) || matchesKey(data, "q")) {
              closeViewer();
              return;
            }
            if (matchesKey(data, "i") || matchesKey(data, Key.enter) || data === "\n") {
              inputMode = true;
              input.focused = true;
              requestRenderRef?.();
              return;
            }
            if (matchesKey(data, "j") || matchesKey(data, Key.down)) {
              scrollOffset = Math.min(maxScroll, scrollOffset + 1);
              requestRenderRef?.();
              return;
            }
            if (matchesKey(data, "k") || matchesKey(data, Key.up)) {
              autoFollow = false;
              scrollOffset = Math.max(0, scrollOffset - 1);
              requestRenderRef?.();
              return;
            }
            if (matchesKey(data, Key.pageUp)) {
              autoFollow = false;
              scrollOffset = Math.max(0, scrollOffset - pageStep);
              requestRenderRef?.();
              return;
            }
            if (matchesKey(data, Key.pageDown)) {
              scrollOffset = Math.min(maxScroll, scrollOffset + pageStep);
              requestRenderRef?.();
              return;
            }
            if (matchesKey(data, "g")) {
              autoFollow = false;
              scrollOffset = 0;
              requestRenderRef?.();
              return;
            }
            if (matchesKey(data, Key.shift("g"))) {
              autoFollow = true;
              scrollOffset = maxScroll;
              requestRenderRef?.();
              return;
            }
          },

          invalidate(): void {
            input.invalidate();
          },

          dispose(): void {
            closed = true;
            detachSubscription();
            doneRef = null;
            requestRenderRef = null;
          },
        };
      },
      {
        overlay: true,
        overlayOptions: DEFAULT_MODAL_OVERLAY_OPTIONS,
        blocked: { kind: "question", message: `Factory thread ${sanitizeInline(threadId)}` },
      },
    );
  } finally {
    closed = true;
    detachSubscription();
    unregisterExternalDispose?.();
  }
}

interface TaskThreadCandidate {
  threadId: string;
  role: string;
  retired: boolean;
  state: string;
}

/**
 * Resolve a task's threads and open the Live Thread Viewer for the selected thread.
 * Opens directly when the task has a single thread, or prompts with `ctx.ui.select()`
 * when the task has multiple threads (listing active threads first, then retired threads).
 */
export async function openTaskThreadViewer(
  ctx: Pick<ExtensionContext, "ui" | "hasUI"> & { mode?: ExtensionContext["mode"] },
  dataSource: ThreadViewerDataSource & { getTask(key: string): Promise<TaskDetail> },
  taskKey: string | null,
  options: ThreadViewerOptions = {},
): Promise<void> {
  if (!isInteractiveTui(ctx)) {
    ctx.ui.notify("Interactive thread viewer requires an interactive Pi TUI session.", "warning");
    return;
  }
  if (!taskKey) {
    ctx.ui.notify("No task selected.", "info");
    return;
  }

  let detail: TaskDetail;
  try {
    detail = await dataSource.getTask(taskKey);
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    return;
  }

  const byId = new Map<string, TaskThreadCandidate>();
  for (const link of detail.threads) {
    byId.set(link.thread_id, {
      threadId: link.thread_id,
      role: link.kind,
      retired: link.retired === 1,
      state: link.retired === 1 ? "retired" : (link.status?.state ?? "idle"),
    });
  }
  if (detail.task.worker_thread_id && !byId.has(detail.task.worker_thread_id)) {
    byId.set(detail.task.worker_thread_id, {
      threadId: detail.task.worker_thread_id,
      role: "worker",
      retired: false,
      state: "active",
    });
  }
  if (detail.task.orchestrator_thread_id && !byId.has(detail.task.orchestrator_thread_id)) {
    byId.set(detail.task.orchestrator_thread_id, {
      threadId: detail.task.orchestrator_thread_id,
      role: "orchestrator",
      retired: false,
      state: "active",
    });
  }

  // Keep all threads selectable (active first, then retired) when a task has multiple threads.
  const candidates = [...byId.values()].sort((a, b) => Number(a.retired) - Number(b.retired));
  if (candidates.length === 0) {
    ctx.ui.notify(`No threads found for ${taskKey}.`, "info");
    return;
  }

  let chosenId: string | undefined;
  if (candidates.length === 1) {
    chosenId = candidates[0]!.threadId;
  } else {
    const labels = candidates.map((c) => `${c.role} · thread ${c.threadId} (${c.state})`);
    const picked = await ctx.ui.select(`Select a thread for ${taskKey}`, labels);
    if (picked === undefined) return;
    const index = labels.indexOf(picked);
    chosenId = index >= 0 ? candidates[index]!.threadId : undefined;
  }

  if (chosenId === undefined) return;
  await openThreadViewer(ctx, dataSource, chosenId, options);
}

