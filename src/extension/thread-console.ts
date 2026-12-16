// Reusable docked / full-screen Live Thread Console (`LiveThreadConsole`) and multi-line grapheme-safe
// `ThreadComposer` for the BB-style Factory workspace.
// Shares transcript formatting, route resolution, and live-footer helpers with `thread-viewer.ts`.
import { isKeyRelease, Key, matchesKey, visibleWidth } from "@earendil-works/pi-tui";
import type { ThreadTranscriptSnapshot } from "../engine/engine.js";
import { applyThreadTranscriptUpdate, resolveToolCallStatuses } from "../engine/transcript-state.js";
import type {
  ReadThreadTranscriptOptions,
  ThreadLiveState,
  ThreadMessage,
  ThreadToolCall,
  ThreadTranscriptUpdate,
} from "../host/types.js";
import type { SwapRole } from "../store/store.js";
import {
  buildLiveFooterLines,
  formatRoutePrefix,
  formatStatusLabel,
  formatTokenUsage,
  formatToolArgs,
  resolveThreadSendRoute,
  wrapPlainLines,
  type ThreadViewerDataSource,
} from "./thread-viewer.js";
import {
  createModalFrame,
  PANEL_BG,
  sanitizeInline,
  sanitizeMultiline,
  SELECTED_BG,
  truncateLine,
  type ModalFrame,
  type SafeTheme,
} from "./tui-frame.js";

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

function splitGraphemes(text: string): string[] {
  const out: string[] = [];
  for (const seg of GRAPHEME_SEGMENTER.segment(text)) {
    out.push(seg.segment);
  }
  return out;
}

function prevGraphemeOffset(text: string, offset: number): number {
  if (offset <= 0) return 0;
  let last = 0;
  for (const seg of GRAPHEME_SEGMENTER.segment(text)) {
    if (seg.index >= offset) break;
    last = seg.index;
  }
  return last;
}

function nextGraphemeOffset(text: string, offset: number): number {
  if (offset >= text.length) return text.length;
  for (const seg of GRAPHEME_SEGMENTER.segment(text)) {
    const end = seg.index + seg.segment.length;
    if (end > offset) return end;
  }
  return text.length;
}

export type ComposerInputResult =
  | { action: "none" }
  | { action: "submit"; value: string }
  | { action: "escape" };

/**
 * Full-featured multi-line bottom composer with grapheme-safe cursor movement (Left/Right/Home/End),
 * backspace/delete, multi-line Shift+Enter / Alt+Enter, and sent-message history (Up/Down).
 */
export class ThreadComposer {
  #value = "";
  #cursor = 0;
  #history: string[] = [];
  #historyIndex = -1;
  #draftBeforeHistory = "";

  get value(): string {
    return this.#value;
  }

  get cursor(): number {
    return this.#cursor;
  }

  get history(): readonly string[] {
    return this.#history;
  }

  setValue(next: string): void {
    this.#value = next;
    this.#cursor = next.length;
    this.#historyIndex = -1;
  }

  /** Clear the active draft without discarding sent-message history. */
  clearDraft(): void {
    this.#value = "";
    this.#cursor = 0;
    this.#historyIndex = -1;
    this.#draftBeforeHistory = "";
  }

  recordSent(text: string): void {
    const trimmed = text.trim();
    if (trimmed !== "" && this.#history[this.#history.length - 1] !== trimmed) {
      this.#history.push(trimmed);
      if (this.#history.length > 50) this.#history.shift();
    }
    this.clearDraft();
  }

  #insertText(text: string): void {
    if (text.length === 0) return;
    this.#value = this.#value.slice(0, this.#cursor) + text + this.#value.slice(this.#cursor);
    this.#cursor += text.length;
    this.#historyIndex = -1;
  }

  #moveCursorVertical(delta: -1 | 1): void {
    const lines = this.#value.split("\n");
    let offset = 0;
    let lineIdx = 0;
    let colGraphemes = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const len = lines[i]!.length;
      if (this.#cursor <= offset + len) {
        lineIdx = i;
        colGraphemes = splitGraphemes(lines[i]!.slice(0, this.#cursor - offset)).length;
        break;
      }
      offset += len + 1;
    }
    const targetLine = lineIdx + delta;
    if (targetLine < 0 || targetLine >= lines.length) return;
    let targetOffset = 0;
    for (let i = 0; i < targetLine; i += 1) {
      targetOffset += lines[i]!.length + 1;
    }
    const targetGraphemes = splitGraphemes(lines[targetLine]!);
    const clampedPrefix = targetGraphemes.slice(0, Math.min(colGraphemes, targetGraphemes.length)).join("");
    this.#cursor = targetOffset + clampedPrefix.length;
  }

  handleInput(data: string): ComposerInputResult {
    // Bracketed paste: preserve multi-line content while stripping ESC/C1 control sequences.
    if (data.includes("\x1b[200~")) {
      const cleaned = data.replace(
        /\x1b\[200~([\s\S]*?)\x1b\[201~/g,
        (_match, payload: string) => sanitizeMultiline(payload),
      );
      this.#insertText(sanitizeMultiline(cleaned));
      return { action: "none" };
    }

    if (matchesKey(data, Key.escape)) {
      return { action: "escape" };
    }

    // Shift+Enter or Alt+Enter inserts a newline for multi-line messages.
    if (
      matchesKey(data, Key.shift("enter")) ||
      matchesKey(data, Key.alt("enter")) ||
      data === "\x1b[13;2u" ||
      data === "\x1b[27;2;13~" ||
      data === "\x1b\r" ||
      data === "\x1b\n"
    ) {
      this.#insertText("\n");
      return { action: "none" };
    }

    if (matchesKey(data, Key.enter) || data === "\r" || data === "\n") {
      return { action: "submit", value: this.#value };
    }

    if (matchesKey(data, Key.left)) {
      this.#cursor = prevGraphemeOffset(this.#value, this.#cursor);
      return { action: "none" };
    }

    if (matchesKey(data, Key.right)) {
      this.#cursor = nextGraphemeOffset(this.#value, this.#cursor);
      return { action: "none" };
    }

    if (matchesKey(data, Key.home) || matchesKey(data, Key.ctrl("a"))) {
      const prevNewline = this.#value.lastIndexOf("\n", Math.max(0, this.#cursor - 1));
      this.#cursor = prevNewline === -1 ? 0 : prevNewline + 1;
      return { action: "none" };
    }

    if (matchesKey(data, Key.end) || matchesKey(data, Key.ctrl("e"))) {
      const nextNewline = this.#value.indexOf("\n", this.#cursor);
      this.#cursor = nextNewline === -1 ? this.#value.length : nextNewline;
      return { action: "none" };
    }

    if (matchesKey(data, Key.backspace) || data === "\x7f" || data === "\b") {
      if (this.#cursor > 0) {
        const start = prevGraphemeOffset(this.#value, this.#cursor);
        this.#value = this.#value.slice(0, start) + this.#value.slice(this.#cursor);
        this.#cursor = start;
        this.#historyIndex = -1;
      }
      return { action: "none" };
    }

    if (matchesKey(data, Key.delete)) {
      if (this.#cursor < this.#value.length) {
        const end = nextGraphemeOffset(this.#value, this.#cursor);
        this.#value = this.#value.slice(0, this.#cursor) + this.#value.slice(end);
        this.#historyIndex = -1;
      }
      return { action: "none" };
    }

    if (matchesKey(data, Key.up)) {
      if (this.#value === "" || this.#historyIndex !== -1) {
        if (this.#history.length === 0) return { action: "none" };
        if (this.#historyIndex === -1) {
          this.#draftBeforeHistory = this.#value;
          this.#historyIndex = this.#history.length - 1;
        } else if (this.#historyIndex > 0) {
          this.#historyIndex -= 1;
        }
        this.#value = this.#history[this.#historyIndex]!;
        this.#cursor = this.#value.length;
        return { action: "none" };
      }
      if (this.#value.includes("\n")) {
        this.#moveCursorVertical(-1);
      }
      return { action: "none" };
    }

    if (matchesKey(data, Key.down)) {
      if (this.#historyIndex !== -1) {
        if (this.#historyIndex < this.#history.length - 1) {
          this.#historyIndex += 1;
          this.#value = this.#history[this.#historyIndex]!;
        } else {
          this.#historyIndex = -1;
          this.#value = this.#draftBeforeHistory;
        }
        this.#cursor = this.#value.length;
        return { action: "none" };
      }
      if (this.#value.includes("\n")) {
        this.#moveCursorVertical(1);
      }
      return { action: "none" };
    }

    // Ignore unrecognized ESC/control sequences; insert printable text.
    if (data.startsWith("\x1b") || data.startsWith("\x9b")) {
      return { action: "none" };
    }
    const printable = sanitizeMultiline(data);
    if (printable.length > 0) {
      this.#insertText(printable);
    }
    return { action: "none" };
  }

  renderLines(
    innerWidth: number,
    focused: boolean,
    prefix: string,
    placeholder: string,
    theme: SafeTheme,
    maxLines = 4,
  ): string[] {
    const safeWidth = Math.max(1, innerWidth);
    const prefixWidth = visibleWidth(prefix);
    const textCols = Math.max(1, safeWidth - prefixWidth);
    const contIndent = " ".repeat(Math.min(prefixWidth, Math.max(0, safeWidth - 1)));

    if (!focused) {
      if (this.#value.length === 0) {
        return [theme.fg("muted", prefix) + theme.fg("dim", truncateLine(placeholder, textCols))];
      }
      const firstLine = sanitizeInline(this.#value.split("\n")[0] ?? "");
      const extraLines = this.#value.split("\n").length - 1;
      const suffix = extraLines > 0 ? ` (+${extraLines}L)` : "";
      return [theme.fg("muted", prefix) + theme.fg("text", truncateLine(`${firstLine}${suffix}`, textCols))];
    }

    const rawLines = this.#value.split("\n");
    let offset = 0;
    let cursorLine = rawLines.length - 1;
    let cursorColOffset = rawLines[cursorLine]!.length;
    for (let i = 0; i < rawLines.length; i += 1) {
      const len = rawLines[i]!.length;
      if (this.#cursor <= offset + len) {
        cursorLine = i;
        cursorColOffset = this.#cursor - offset;
        break;
      }
      offset += len + 1;
    }

    const windowSize = Math.max(1, Math.min(maxLines, rawLines.length));
    const startLine = Math.max(0, Math.min(cursorLine - windowSize + 1, rawLines.length - windowSize));
    const visibleRaw = rawLines.slice(startLine, startLine + windowSize);
    const out: string[] = [];

    for (let i = 0; i < visibleRaw.length; i += 1) {
      const absoluteIdx = startLine + i;
      const lineText = visibleRaw[i]!;
      const linePrefix = i === 0 ? theme.bold(theme.fg("accent", prefix)) : theme.fg("muted", contIndent);

      if (absoluteIdx === cursorLine) {
        const graphemes = splitGraphemes(lineText);
        const beforeGraphemes = splitGraphemes(lineText.slice(0, cursorColOffset));
        const cursorGIdx = beforeGraphemes.length;
        const scrollStart = Math.max(0, cursorGIdx - Math.max(1, textCols - 2));
        const visibleGraphemes = graphemes.slice(scrollStart);
        const relIdx = cursorGIdx - scrollStart;
        const before = visibleGraphemes.slice(0, relIdx).join("");
        const atCursor = visibleGraphemes[relIdx] ?? " ";
        const after = visibleGraphemes.slice(relIdx + 1).join("");
        const cursorGlyph = theme.enabled ? `\x1b[7m${atCursor}\x1b[27m` : atCursor;
        const remaining = Math.max(0, textCols - visibleWidth(before) - visibleWidth(atCursor));
        const rendered =
          theme.fg("text", truncateLine(before, textCols)) +
          cursorGlyph +
          theme.fg("text", truncateLine(after, remaining));
        out.push(linePrefix + rendered);
      } else {
        out.push(linePrefix + theme.fg("text", truncateLine(lineText, textCols)));
      }
    }

    return out;
  }
}

/** Format a compact Pi main-thread-style summary for a tool call (e.g. `Ran npm test`, `Edited src/tui.ts`). */
export function formatCompactToolSummary(call: ThreadToolCall): string {
  const safeName = sanitizeInline(call.name);
  const args = call.arguments ?? {};
  const strArg = (keys: readonly string[]): string | null => {
    for (const key of keys) {
      const val = args[key];
      if (typeof val === "string" && val.trim().length > 0) return sanitizeInline(val.trim());
    }
    return null;
  };
  const lower = safeName.toLowerCase();
  if (lower === "bash" || lower === "run_command" || lower === "shell" || lower === "exec") {
    const cmd = strArg(["command", "cmd", "CommandLine"]);
    return cmd ? `Ran ${cmd}` : `Ran ${safeName}`;
  }
  if (lower === "read" || lower === "read_file" || lower === "view_file") {
    const path = strArg(["path", "file", "file_path", "Path"]);
    return path ? `Read ${path}` : `Read file`;
  }
  if (lower === "edit" || lower === "edit_file" || lower === "replace_file_content") {
    const path = strArg(["path", "file", "file_path", "Path", "TargetFile"]);
    return path ? `Edited ${path}` : `Edited file`;
  }
  if (lower === "write" || lower === "write_file" || lower === "write_to_file") {
    const path = strArg(["path", "file", "file_path", "Path", "TargetFile"]);
    return path ? `Wrote ${path}` : `Wrote file`;
  }
  if (lower === "grep" || lower === "grep_search" || lower === "find" || lower === "search") {
    const query = strArg(["pattern", "query", "Query"]);
    return query ? `Searched ${query}` : `Searched`;
  }
  const argSummary = formatToolArgs(args);
  return argSummary ? `${safeName}(${argSummary})` : safeName;
}

function toolStatusGlyph(call: ThreadToolCall): string {
  if (call.status === "error" || call.isError) return "✖";
  if (call.status === "done") return "✓";
  return "⋯";
}

export function toSwapRole(role: string | null): SwapRole | undefined {
  if (role === "worker" || role === "orchestrator" || role === "delegate" || role === "lead") return role;
  if (role === "reviewer" || role === "respondent") return "respondent";
  return undefined;
}

export interface ThreadConsoleBinding {
  role: "worker" | "reviewer" | "orchestrator" | "delegate" | "lead";
  taskKey: string | null;
  projectId: string | null;
}

export type LiveThreadConsoleAction =
  | { type: "none" }
  | { type: "toggle-zoom" }
  | { type: "answer-card"; taskKey: string | null }
  | { type: "swap-thread"; threadId: string; taskKey: string | null; projectId: string | null; role: SwapRole | undefined }
  | { type: "toggle-pause"; taskKey: string | null };

interface OptimisticEcho {
  id: string;
  text: string;
  status: "sending" | "sent";
  /** IDs of `user` messages already present in the snapshot when this send started. */
  seenUserMessageIds: ReadonlySet<string>;
}

export interface ActiveCardBanner {
  taskKey: string;
  question: string;
  options: string[];
}

export interface LiveThreadConsoleRenderOptions {
  focused: boolean;
  zoomed: boolean;
  taskPaused?: boolean;
  openCardCount?: number;
  activeCard?: ActiveCardBanner | null;
}

/**
 * Reusable docked / full-screen Live Thread Console controller.
 * Provides full multi-line streaming transcript rendering, compact/expandable tool-call blocks (`o`),
 * optimistic echo matched against post-send arrivals, grapheme-safe multi-line composer isolated per thread,
 * and inline thread actions (`c`, `s`, `p`, `z`).
 */
export class LiveThreadConsole {
  readonly composer = new ThreadComposer();

  #threadId: string | null = null;
  #binding: ThreadConsoleBinding | null = null;
  #snapshot: ThreadTranscriptSnapshot | null = null;
  #loading = false;
  #loadSeq = 0;
  #streamDisconnected = false;
  #closed = false;
  #unsubscribe: (() => void | Promise<void>) | null = null;

  #toolsExpanded = false;
  #inputMode = false;
  #autoFollow = true;
  #scrollOffset = 0;
  #maxScroll = 0;
  #lastBodyHeight = 10;
  #spinnerTick = 0;
  #spinnerTimer: ReturnType<typeof setInterval> | null = null;

  #sending = false;
  #statusMessage = "";
  #statusKind: "info" | "success" | "error" = "info";
  #optimistic: OptimisticEcho[] = [];
  readonly #claimedUserMessageIds = new Set<string>();

  constructor(
    private readonly dataSource: ThreadViewerDataSource,
    private readonly onRenderRequest: () => void,
    private readonly limit = 50,
  ) {}

  get threadId(): string | null {
    return this.#threadId;
  }

  get snapshot(): ThreadTranscriptSnapshot | null {
    return this.#snapshot;
  }

  get loading(): boolean {
    return this.#loading;
  }

  get streamDisconnected(): boolean {
    return this.#streamDisconnected;
  }

  get toolsExpanded(): boolean {
    return this.#toolsExpanded;
  }

  get inputMode(): boolean {
    return this.#inputMode;
  }

  get statusMessage(): string {
    return this.#statusMessage;
  }

  setStatus(message: string, kind: "info" | "success" | "error" = "info"): void {
    this.#statusMessage = message;
    this.#statusKind = kind;
    this.onRenderRequest();
  }

  exitInputMode(): void {
    this.#inputMode = false;
    this.onRenderRequest();
  }

  /** Mark the currently loaded thread snapshot as retired (read-only), e.g. after a role swap. */
  markRetired(reason?: string): void {
    if (this.#snapshot !== null && !this.#snapshot.retired) {
      this.#snapshot = { ...this.#snapshot, retired: true };
      this.#inputMode = false;
      this.#syncSpinnerTimer();
      if (reason) {
        this.#statusKind = "info";
        this.#statusMessage = reason;
      }
      this.onRenderRequest();
    }
  }

  #syncSpinnerTimer(): void {
    const shouldSpin =
      !this.#closed &&
      !this.#streamDisconnected &&
      this.#snapshot !== null &&
      !this.#snapshot.retired &&
      (this.#snapshot.live.activeTools.length > 0 ||
        (this.#snapshot.live.streamingText !== undefined && this.#snapshot.live.streamingText.trim().length > 0));
    if (shouldSpin && this.#spinnerTimer === null) {
      this.#spinnerTimer = setInterval(() => {
        if (this.#closed || this.#snapshot === null || this.#streamDisconnected) {
          this.#stopSpinnerTimer();
          return;
        }
        this.#spinnerTick = (this.#spinnerTick + 1) % SPINNER_FRAMES.length;
        this.onRenderRequest();
      }, 120);
      this.#spinnerTimer.unref?.();
    } else if (!shouldSpin && this.#spinnerTimer !== null) {
      this.#stopSpinnerTimer();
    }
  }

  #stopSpinnerTimer(): void {
    if (this.#spinnerTimer !== null) {
      clearInterval(this.#spinnerTimer);
      this.#spinnerTimer = null;
    }
  }

  #detach(): void {
    this.#stopSpinnerTimer();
    const unsub = this.#unsubscribe;
    this.#unsubscribe = null;
    if (unsub !== null) {
      try {
        void Promise.resolve(unsub()).catch(() => undefined);
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  #effectiveMeta(snap: ThreadTranscriptSnapshot): {
    threadId: string;
    role: string | null;
    taskKey: string | null;
    projectId: string | null;
    retired: boolean;
  } {
    if (this.#binding !== null) {
      return {
        threadId: snap.threadId,
        role: this.#binding.role,
        taskKey: this.#binding.taskKey,
        projectId: this.#binding.projectId,
        retired: snap.retired,
      };
    }
    return {
      threadId: snap.threadId,
      role: snap.role,
      taskKey: snap.taskKey,
      projectId: null,
      retired: snap.retired,
    };
  }

  async loadThread(threadId: string | null, binding: ThreadConsoleBinding | null = null): Promise<void> {
    if (this.#closed) return;
    if (threadId === this.#threadId && (this.#snapshot !== null || this.#loading || threadId === null)) {
      // Same thread, but binding context (e.g. shared lead/delegate row) may have changed!
      this.#binding = binding;
      this.onRenderRequest();
      return;
    }

    this.#detach();
    this.#stopSpinnerTimer();
    const seq = ++this.#loadSeq;
    this.#threadId = threadId;
    this.#binding = binding;
    this.#snapshot = null;
    this.#streamDisconnected = false;
    this.#optimistic = [];
    this.#claimedUserMessageIds.clear();
    this.#sending = false;
    this.#inputMode = false;
    this.composer.clearDraft();
    this.#scrollOffset = 0;
    this.#autoFollow = true;
    this.#statusMessage = "";

    if (threadId === null) {
      this.#loading = false;
      this.#stopSpinnerTimer();
      this.onRenderRequest();
      return;
    }

    this.#loading = true;
    this.onRenderRequest();

    const pendingUpdates: ThreadTranscriptUpdate[] = [];
    const readOptions: ReadThreadTranscriptOptions = { limit: this.limit };

    const handleClose = (reason: "server_closed" | "disconnected") => {
      if (this.#closed || seq !== this.#loadSeq) return;
      this.#streamDisconnected = true;
      if (this.#snapshot !== null) {
        const idleLive: ThreadLiveState = {
          ...this.#snapshot.live,
          state: "idle",
          streamingText: undefined,
          streamingThinking: undefined,
          activeTools: [],
        };
        this.#snapshot = {
          ...this.#snapshot,
          live: idleLive,
          messages: resolveToolCallStatuses(this.#snapshot.messages, idleLive),
        };
      }
      this.#statusKind = "error";
      this.#statusMessage =
        reason === "server_closed" ? "Live stream closed by daemon." : "Live stream disconnected.";
      this.#syncSpinnerTimer();
      this.onRenderRequest();
    };

    try {
      if (typeof this.dataSource.subscribeThread === "function") {
        const sub = await this.dataSource.subscribeThread(
          threadId,
          (update) => {
            if (this.#closed || seq !== this.#loadSeq) return;
            this.#spinnerTick = (this.#spinnerTick + 1) % SPINNER_FRAMES.length;
            if (this.#snapshot === null) {
              pendingUpdates.push(update);
              return;
            }
            this.#snapshot = applyThreadTranscriptUpdate(this.#snapshot, update);
            this.#reconcileOptimistic();
            this.#syncSpinnerTimer();
            this.onRenderRequest();
          },
          { ...readOptions, onClose: handleClose },
        );
        if (this.#closed || seq !== this.#loadSeq) {
          void Promise.resolve(sub.unsubscribe()).catch(() => undefined);
          return;
        }
        if (sub.subscribed) {
          let baseline = sub.transcript;
          for (const buffered of pendingUpdates.splice(0)) {
            baseline = applyThreadTranscriptUpdate(baseline, buffered);
          }
          this.#snapshot = baseline;
          this.#unsubscribe = sub.unsubscribe;
          this.#loading = false;
          this.#reconcileOptimistic();
          this.#syncSpinnerTimer();
          this.onRenderRequest();
          return;
        }
      }
      const fallback = await this.dataSource.readThreadTranscript(threadId, readOptions);
      if (this.#closed || seq !== this.#loadSeq) return;
      this.#snapshot = fallback;
      this.#loading = false;
      this.#reconcileOptimistic();
      this.#syncSpinnerTimer();
      this.onRenderRequest();
    } catch (error) {
      if (this.#closed || seq !== this.#loadSeq) return;
      this.#loading = false;
      this.#stopSpinnerTimer();
      this.#statusKind = "error";
      this.#statusMessage = error instanceof Error ? error.message : String(error);
      this.onRenderRequest();
    }
  }

  #reconcileOptimistic(): void {
    if (this.#snapshot === null || this.#optimistic.length === 0) return;
    const userMessages = this.#snapshot.messages.filter((m) => m.role === "user");
    // Match optimistic entries against NEW user messages by identity (ID not present when send started
    // and not already claimed by an earlier optimistic echo), persisting claims across updates.
    this.#optimistic = this.#optimistic.filter((entry) => {
      for (const msg of userMessages) {
        if (entry.seenUserMessageIds.has(msg.id) || this.#claimedUserMessageIds.has(msg.id)) continue;
        if (msg.text.trim() === entry.text.trim()) {
          this.#claimedUserMessageIds.add(msg.id);
          return false;
        }
      }
      return true;
    });
  }

  #submitComposer(rawValue: string): void {
    if (this.#closed || this.#sending || this.#snapshot === null) return;
    const text = rawValue.trim();
    if (text === "") return;

    if (this.#snapshot.retired) {
      this.#statusKind = "error";
      this.#statusMessage = `Thread ${sanitizeInline(this.#snapshot.threadId)} is retired (read-only).`;
      this.onRenderRequest();
      return;
    }

    const sendSeq = this.#loadSeq;
    const route = resolveThreadSendRoute(this.#effectiveMeta(this.#snapshot));
    const savedDraft = rawValue;
    const seenUserMessageIds = new Set(
      this.#snapshot.messages.filter((m) => m.role === "user").map((m) => m.id),
    );
    const echoId = `opt-${sendSeq}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this.composer.recordSent(text);
    this.#optimistic.push({ id: echoId, text, status: "sending", seenUserMessageIds });
    this.#autoFollow = true;
    this.#sending = true;
    this.#statusKind = "info";
    this.#statusMessage = `Sending via ${route.kind}...`;
    this.onRenderRequest();

    const sendPromise =
      route.kind === "steer"
        ? this.dataSource.steerTask({ key: route.key, text, thread: this.#snapshot.threadId })
        : route.kind === "message"
          ? this.dataSource.messageOrchestrator({ key: route.key, text, thread: this.#snapshot.threadId })
          : this.dataSource.tellThread({ thread: route.thread, text });

    void sendPromise
      .then((confirmation) => {
        if (this.#closed || sendSeq !== this.#loadSeq) return;
        this.#sending = false;
        const echo = this.#optimistic.find((e) => e.id === echoId);
        if (echo) echo.status = "sent";
        this.#reconcileOptimistic();
        this.#statusKind = "success";
        this.#statusMessage = confirmation || `Delivered via ${route.kind}.`;
        this.onRenderRequest();
      })
      .catch((error) => {
        if (this.#closed || sendSeq !== this.#loadSeq) return;
        this.#sending = false;
        this.#optimistic = this.#optimistic.filter((e) => e.id !== echoId);
        this.#statusKind = "error";
        this.#statusMessage = error instanceof Error ? error.message : String(error);
        if (this.composer.value === "") {
          this.composer.setValue(savedDraft);
        }
        this.onRenderRequest();
      });
  }

  handleInput(data: string): LiveThreadConsoleAction {
    if (this.#closed || isKeyRelease(data)) return { type: "none" };
    const pageStep = Math.max(1, this.#lastBodyHeight - 1);

    if (this.#inputMode) {
      if (matchesKey(data, Key.pageUp)) {
        this.#autoFollow = false;
        this.#scrollOffset = Math.max(0, this.#scrollOffset - pageStep);
        this.onRenderRequest();
        return { type: "none" };
      }
      if (matchesKey(data, Key.pageDown)) {
        this.#scrollOffset = Math.min(this.#maxScroll, this.#scrollOffset + pageStep);
        this.onRenderRequest();
        return { type: "none" };
      }
      const res = this.composer.handleInput(data);
      if (res.action === "escape") {
        this.#inputMode = false;
        this.onRenderRequest();
        return { type: "none" };
      }
      if (res.action === "submit") {
        this.#submitComposer(res.value);
        return { type: "none" };
      }
      this.onRenderRequest();
      return { type: "none" };
    }

    // Browse mode
    if (matchesKey(data, "i") || matchesKey(data, Key.enter) || data === "\n") {
      if (this.#snapshot !== null) {
        this.#inputMode = true;
        this.onRenderRequest();
      }
      return { type: "none" };
    }
    if (matchesKey(data, "o")) {
      this.#toolsExpanded = !this.#toolsExpanded;
      this.onRenderRequest();
      return { type: "none" };
    }
    if (matchesKey(data, "z")) {
      return { type: "toggle-zoom" };
    }
    if (matchesKey(data, "c")) {
      const taskKey =
        this.#snapshot !== null ? this.#effectiveMeta(this.#snapshot).taskKey : (this.#binding?.taskKey ?? null);
      if (taskKey === null && this.#loading) {
        this.setStatus("Wait for thread to finish loading.", "info");
        return { type: "none" };
      }
      return { type: "answer-card", taskKey };
    }
    if (matchesKey(data, "s")) {
      if (this.#loading || this.#snapshot === null) {
        this.setStatus("Wait for thread to finish loading.", "info");
        return { type: "none" };
      }
      const meta = this.#effectiveMeta(this.#snapshot);
      return {
        type: "swap-thread",
        threadId: meta.threadId,
        taskKey: meta.taskKey,
        projectId: meta.projectId,
        role: toSwapRole(meta.role),
      };
    }
    if (matchesKey(data, "p")) {
      const taskKey =
        this.#snapshot !== null ? this.#effectiveMeta(this.#snapshot).taskKey : (this.#binding?.taskKey ?? null);
      if (taskKey === null && this.#loading) {
        this.setStatus("Wait for thread to finish loading.", "info");
        return { type: "none" };
      }
      return { type: "toggle-pause", taskKey };
    }
    if (matchesKey(data, "j") || matchesKey(data, Key.down)) {
      this.#scrollOffset = Math.min(this.#maxScroll, this.#scrollOffset + 1);
      this.onRenderRequest();
      return { type: "none" };
    }
    if (matchesKey(data, "k") || matchesKey(data, Key.up)) {
      this.#autoFollow = false;
      this.#scrollOffset = Math.max(0, this.#scrollOffset - 1);
      this.onRenderRequest();
      return { type: "none" };
    }
    if (matchesKey(data, Key.pageUp)) {
      this.#autoFollow = false;
      this.#scrollOffset = Math.max(0, this.#scrollOffset - pageStep);
      this.onRenderRequest();
      return { type: "none" };
    }
    if (matchesKey(data, Key.pageDown)) {
      this.#scrollOffset = Math.min(this.#maxScroll, this.#scrollOffset + pageStep);
      this.onRenderRequest();
      return { type: "none" };
    }
    if (matchesKey(data, "g")) {
      this.#autoFollow = false;
      this.#scrollOffset = 0;
      this.onRenderRequest();
      return { type: "none" };
    }
    if (matchesKey(data, Key.shift("g"))) {
      this.#autoFollow = true;
      this.#scrollOffset = this.#maxScroll;
      this.onRenderRequest();
      return { type: "none" };
    }
    return { type: "none" };
  }

  #buildRichTranscriptLines(snapshot: ThreadTranscriptSnapshot, innerWidth: number, frame: ModalFrame): string[] {
    const { theme } = frame;
    const lines: string[] = [];

    if (snapshot.hasEarlier) {
      lines.push(theme.fg("muted", truncateLine("… earlier messages omitted", innerWidth)));
    }

    const resolvedMessages = resolveToolCallStatuses(snapshot.messages, snapshot.live);

    const resultsByCallId = new Map<string, ThreadMessage>();
    const consumedResultIds = new Set<string>();
    for (const msg of resolvedMessages) {
      if (msg.role === "toolResult" && msg.toolCallId) {
        resultsByCallId.set(msg.toolCallId, msg);
      }
    }
    for (const msg of resolvedMessages) {
      if (msg.role === "assistant" && msg.toolCalls) {
        for (const call of msg.toolCalls) {
          const linked = resultsByCallId.get(call.callId);
          if (linked) consumedResultIds.add(linked.id);
        }
      }
    }

    let renderedCount = 0;
    for (const msg of resolvedMessages) {
      if (msg.role === "toolResult" && consumedResultIds.has(msg.id)) continue;
      if (renderedCount > 0) lines.push("");
      renderedCount += 1;

      if (msg.role === "user") {
        lines.push(theme.bold(theme.fg("accent", "You")));
        for (const line of wrapPlainLines(msg.text, innerWidth, "  ")) {
          lines.push(theme.fg("text", line));
        }
        continue;
      }

      if (msg.role === "system") {
        lines.push(theme.fg("muted", "System"));
        const firstLine = sanitizeMultiline(msg.text).split("\n")[0] ?? "";
        lines.push(theme.fg("dim", truncateLine(`  ${firstLine}`, innerWidth)));
        continue;
      }

      if (msg.role === "toolResult") {
        const arrow = this.#toolsExpanded ? "▾" : "▸";
        const safeTool = sanitizeInline(msg.toolName ?? "tool");
        const glyph = msg.isError ? "✖" : "✓";
        lines.push(
          theme.fg(
            msg.isError ? "error" : "muted",
            truncateLine(`${arrow} ${safeTool} ${glyph}`, innerWidth),
          ),
        );
        if (this.#toolsExpanded && msg.text.trim().length > 0) {
          for (const line of wrapPlainLines(msg.text, innerWidth, "  ")) {
            lines.push(theme.fg(msg.isError ? "error" : "dim", line));
          }
        }
        continue;
      }

      // assistant
      lines.push(theme.bold(theme.fg("success", "Assistant")));
      if (msg.thinking && msg.thinking.trim().length > 0) {
        const firstThinking = sanitizeMultiline(msg.thinking).split("\n").find((l) => l.trim().length > 0) ?? "";
        if (firstThinking.length > 0) {
          lines.push(theme.fg("dim", truncateLine(`  thinking: ${firstThinking}`, innerWidth)));
        }
      }
      if (msg.text.trim().length > 0) {
        for (const line of wrapPlainLines(msg.text, innerWidth, "  ")) {
          lines.push(theme.fg("text", line));
        }
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const call of msg.toolCalls) {
          const arrow = this.#toolsExpanded ? "▾" : "▸";
          const summary = formatCompactToolSummary(call);
          const glyph = toolStatusGlyph(call);
          const callColor = call.status === "error" || call.isError ? "error" : call.status === "done" ? "muted" : "warning";
          lines.push(theme.fg(callColor, truncateLine(`  ${arrow} ${summary} ${glyph}`, innerWidth)));

          if (this.#toolsExpanded) {
            if (call.arguments && Object.keys(call.arguments).length > 0) {
              const argsJson = JSON.stringify(call.arguments, null, 2);
              for (const argLine of wrapPlainLines(`args: ${argsJson}`, innerWidth, "    ")) {
                lines.push(theme.fg("dim", argLine));
              }
            }
            const linkedResult = resultsByCallId.get(call.callId);
            const outputText = call.output ?? linkedResult?.text ?? "";
            if (outputText.trim().length > 0) {
              const outColor = call.isError || linkedResult?.isError ? "error" : "dim";
              for (const outLine of wrapPlainLines(outputText, innerWidth, "    ")) {
                lines.push(theme.fg(outColor, outLine));
              }
            }
          }
        }
      }
    }

    // Render full multi-line live streaming response directly in the conversation body
    if (snapshot.live.streamingText && snapshot.live.streamingText.trim().length > 0) {
      if (renderedCount > 0) lines.push("");
      renderedCount += 1;
      const spinner = SPINNER_FRAMES[this.#spinnerTick]!;
      lines.push(theme.bold(theme.fg("accent", `${spinner} Assistant (streaming…)`)));
      for (const line of wrapPlainLines(snapshot.live.streamingText, innerWidth, "  ")) {
        lines.push(theme.fg("text", line));
      }
    }

    for (const echo of this.#optimistic) {
      if (renderedCount > 0) lines.push("");
      renderedCount += 1;
      const tag = echo.status === "sending" ? " (sending…)" : " (sent)";
      lines.push(theme.bold(theme.fg("accent", `You${tag}`)));
      for (const line of wrapPlainLines(echo.text, innerWidth, "  ")) {
        lines.push(theme.fg("text", line));
      }
    }

    if (renderedCount === 0) {
      lines.push(theme.fg("muted", truncateLine("No messages yet.", innerWidth)));
    }

    return lines;
  }

  renderPane(width: number, height: number, rawTheme: unknown, options: LiveThreadConsoleRenderOptions): string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const safeHeight = Math.max(1, Math.floor(height));
    const innerWidth = safeWidth >= 5 ? safeWidth - 4 : Math.max(1, safeWidth - 2);
    const frame = createModalFrame(rawTheme, { focused: options.focused });
    const { theme } = frame;

    const current = this.#snapshot;
    const effective = current !== null ? this.#effectiveMeta(current) : null;
    const titleSuffix = effective?.taskKey
      ? ` · ${sanitizeInline(effective.taskKey)}`
      : effective?.projectId
        ? ` · ${sanitizeInline(effective.projectId)}`
        : "";
    const titlePlain =
      current !== null
        ? `${options.zoomed ? "Thread " : ""}${sanitizeInline(current.threadId)}${titleSuffix}`
        : this.#threadId
          ? `Thread ${sanitizeInline(this.#threadId)}`
          : "Thread Console";

    const statusLabel =
      current !== null
        ? formatStatusLabel(current, this.#streamDisconnected)
        : this.#loading
          ? "loading"
          : "empty";
    const statusColor = this.#streamDisconnected
      ? "error"
      : current?.retired
        ? "warning"
        : current?.live.state === "active"
          ? "accent"
          : "muted";
    const badgePlain = options.zoomed ? `[${statusLabel} · ZOOM]` : `[${statusLabel}]`;
    const badge = {
      plain: badgePlain,
      styled:
        current?.live.state === "active" && !current.retired && !this.#streamDisconnected
          ? theme.bold(theme.fg(statusColor, badgePlain))
          : theme.fg(statusColor, badgePlain),
    };

    if (safeHeight === 1) return [frame.buildTopBorder(safeWidth, titlePlain, badge)];
    if (safeHeight === 2) return [frame.buildTopBorder(safeWidth, titlePlain, badge), frame.buildBottomBorder(safeWidth)];

    const headerLines: string[] = [frame.buildTopBorder(safeWidth, titlePlain, badge)];

    const pushActiveCardBanner = () => {
      if (!options.activeCard || safeHeight < 6) return;
      const cardHeader = `! Needs you (${sanitizeInline(options.activeCard.taskKey)}): ${sanitizeInline(options.activeCard.question)}`;
      const wrappedCard = wrapPlainLines(cardHeader, innerWidth, "");
      for (const cLine of wrappedCard.slice(0, 2)) {
        headerLines.push(frame.buildBoxRow(theme.bold(theme.fg("warning", cLine)), safeWidth, SELECTED_BG));
      }
      if (options.activeCard.options.length > 0 && safeHeight >= 10) {
        const optLine = options.activeCard.options.map((o) => `[${sanitizeInline(o)}]`).join(" ");
        headerLines.push(frame.buildBoxRow(theme.fg("accent", truncateLine(`  ${optLine}`, innerWidth)), safeWidth, SELECTED_BG));
      }
    };

    if (current === null) {
      pushActiveCardBanner();
      if (options.activeCard && safeHeight >= 7) {
        headerLines.push(frame.buildDivider(safeWidth));
      }
      const msg = this.#loading
        ? "Loading live thread transcript..."
        : this.#statusMessage !== ""
          ? sanitizeInline(this.#statusMessage)
          : "Select a task or agent thread to inspect live output.";
      headerLines.push(frame.buildBoxRow(theme.fg(this.#statusKind === "error" ? "error" : "muted", truncateLine(msg, innerWidth)), safeWidth));
      while (headerLines.length < safeHeight - 1) {
        headerLines.push(frame.buildBoxRow("", safeWidth));
      }
      headerLines.push(frame.buildBottomBorder(safeWidth));
      return headerLines.slice(0, safeHeight);
    }

    if (safeHeight >= 5) {
      const model =
        current.providerId && current.model
          ? `${sanitizeInline(current.providerId)}/${sanitizeInline(current.model)}`
          : current.model
            ? sanitizeInline(current.model)
            : null;
      const metaParts: string[] = [];
      if (effective?.role) metaParts.push(sanitizeInline(effective.role));
      if (model) metaParts.push(model);
      metaParts.push(formatTokenUsage(current));
      if (options.taskPaused) metaParts.push("PAUSED");
      if (options.openCardCount && options.openCardCount > 0) {
        metaParts.push(`${options.openCardCount} ${options.openCardCount === 1 ? "card" : "cards"}`);
      }
      headerLines.push(frame.buildBoxRow(theme.fg("muted", truncateLine(metaParts.join(" · "), innerWidth)), safeWidth));
    }
    pushActiveCardBanner();
    if (safeHeight >= 7) {
      headerLines.push(frame.buildDivider(safeWidth));
    }

    const footerLines: string[] = [];
    if (safeHeight >= 9) {
      const spinner = SPINNER_FRAMES[this.#spinnerTick]!;
      const liveLines = buildLiveFooterLines(current.live, innerWidth, frame, {
        toolPrefix: spinner,
        includeStreamingText: false,
      });
      for (const liveLine of liveLines) {
        footerLines.push(frame.buildBoxRow(liveLine, safeWidth));
      }
    }

    if (safeHeight >= 6) {
      footerLines.push(frame.buildDivider(safeWidth));
    }

    if (this.#statusMessage !== "" && safeHeight >= 8) {
      const color = this.#statusKind === "error" ? "error" : this.#statusKind === "success" ? "success" : "muted";
      footerLines.push(
        frame.buildBoxRow(theme.fg(color, truncateLine(sanitizeInline(this.#statusMessage), innerWidth)), safeWidth),
      );
    }

    const route = resolveThreadSendRoute(effective!);
    const prefix = formatRoutePrefix(route);
    const placeholder = current.retired
      ? "Retired (read-only)"
      : "Press i/Enter to message (Shift+Enter newline)";
    const composerLines = this.composer.renderLines(
      innerWidth,
      this.#inputMode && options.focused,
      prefix,
      placeholder,
      theme,
      safeHeight >= 14 ? 3 : 1,
    );
    const composerBg = this.#inputMode && options.focused ? SELECTED_BG : PANEL_BG;
    for (const cLine of composerLines) {
      footerLines.push(frame.buildBoxRow(cLine, safeWidth, composerBg));
    }

    if (safeHeight >= 6) {
      const toolsState = this.#toolsExpanded ? "hide" : "expand";
      const hint = this.#inputMode
        ? "Enter:send  Shift/Alt+Enter:newline  ↑/↓:hist  Esc:browse"
        : `i:msg  o:${toolsState} tools  z:${options.zoomed ? "unzoom" : "zoom"}  c:card  s:swap  p:pause`;
      footerLines.push(frame.buildBoxRow(theme.fg("muted", truncateLine(hint, innerWidth)), safeWidth));
    }
    footerLines.push(frame.buildBottomBorder(safeWidth));

    const bodyBudget = Math.max(0, safeHeight - headerLines.length - footerLines.length);
    this.#lastBodyHeight = Math.max(1, bodyBudget);
    const allBodyLines = this.#buildRichTranscriptLines(current, innerWidth, frame);
    this.#maxScroll = Math.max(0, allBodyLines.length - bodyBudget);
    if (this.#autoFollow) {
      this.#scrollOffset = this.#maxScroll;
    } else {
      this.#scrollOffset = Math.max(0, Math.min(this.#maxScroll, this.#scrollOffset));
    }

    const visibleSlice = bodyBudget > 0 ? allBodyLines.slice(this.#scrollOffset, this.#scrollOffset + bodyBudget) : [];
    const lines = [...headerLines];
    for (const bodyLine of visibleSlice) {
      lines.push(frame.buildBoxRow(bodyLine, safeWidth));
    }
    while (lines.length + footerLines.length < safeHeight) {
      lines.push(frame.buildBoxRow("", safeWidth));
    }
    lines.push(...footerLines);
    return lines.slice(0, safeHeight);
  }

  dispose(): void {
    this.#closed = true;
    this.#loadSeq += 1;
    this.#stopSpinnerTimer();
    this.#detach();
  }
}
