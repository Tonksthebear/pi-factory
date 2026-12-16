// Shared centered, theme.bg-backed rounded box framing helpers for interactive pi-tui modals.
// Keeps ANSI-safe width truncation and SGR background reset handling identical across `/factory board`
// and `/factory thread <id>`.
import type { ExtensionContext, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const C1_CSI_REGEX = /\x9b[0-?]*[ -/]*[@-~]/g;
const C1_STRING_SEQ_REGEX = /[\x90\x98\x9d\x9e\x9f][^\x9c\x07\x1b]*(?:\x9c|\x07|\x1b\\)?/g;
const C1_CONTROL_REGEX = /[\x80-\x9f]/g;

/** Strip ESC-based and 8-bit C1 terminal control sequences. */
export function stripAllTerminalControls(raw: string): string {
  return stripTerminalSequences(raw)
    .replace(C1_CSI_REGEX, "")
    .replace(C1_STRING_SEQ_REGEX, "")
    .replace(C1_CONTROL_REGEX, "");
}

/** Strip ESC/C1 terminal sequences and non-newline C0 control characters while preserving line breaks. */
export function sanitizeMultiline(raw: string): string {
  return stripAllTerminalControls(raw)
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

/** Strip ESC/C1 terminal sequences, newlines, and C0 control characters for single-line labels and pastes. */
export function sanitizeInline(raw: string): string {
  return stripAllTerminalControls(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "");
}

/**
 * Whether `ctx` is an interactive terminal TUI session capable of rendering `ctx.ui.custom()` overlays.
 * Pi RPC mode sets `hasUI: true` with `mode: "rpc"` where `ctx.ui.custom()` is a no-op.
 */
export function isInteractiveTui(ctx: { hasUI: boolean; mode?: ExtensionContext["mode"] }): boolean {
  if (!ctx.hasUI) return false;
  return ctx.mode === undefined || ctx.mode === "tui";
}

export const PANEL_BG: ThemeBg = "toolPendingBg";
export const SELECTED_BG: ThemeBg = "selectedBg";
const SGR_REGEX = /(\x1b\[[0-9;]*m)/;

function sgrResetsBackground(code: string): boolean {
  const body = code.slice(2, -1);
  if (body === "") return true;
  const params = body.split(";");
  for (let i = 0; i < params.length; i += 1) {
    const n = params[i] === "" ? 0 : Number(params[i]);
    if (n === 38 || n === 48) {
      const mode = Number(params[i + 1]);
      if (mode === 5) i += 2;
      else if (mode === 2) i += 4;
      continue;
    }
    if (n === 0 || n === 49) return true;
  }
  return false;
}

export function truncateLine(text: string, width: number): string {
  if (width <= 0) return "";
  const truncated = truncateToWidth(text, width, "…");
  return text.includes("\x1b") ? truncated : stripTerminalSequences(truncated);
}

export interface SafeTheme {
  readonly enabled: boolean;
  readonly hasBg: boolean;
  fg(color: ThemeColor, text: string): string;
  bg(color: ThemeBg, text: string): string;
  bold(text: string): string;
}

export function createSafeTheme(rawTheme: unknown): SafeTheme {
  const candidate = rawTheme as { fg?: unknown; bg?: unknown; bold?: unknown } | null | undefined;
  const fgFn =
    typeof candidate?.fg === "function"
      ? (candidate.fg as (color: ThemeColor, text: string) => string).bind(candidate)
      : null;
  const bgFn =
    typeof candidate?.bg === "function"
      ? (candidate.bg as (color: ThemeBg, text: string) => string).bind(candidate)
      : null;
  const boldFn =
    typeof candidate?.bold === "function"
      ? (candidate.bold as (text: string) => string).bind(candidate)
      : null;
  return {
    enabled: fgFn !== null || bgFn !== null || boldFn !== null,
    hasBg: bgFn !== null,
    fg(color: ThemeColor, text: string): string {
      if (!fgFn || text.length === 0) return text;
      try {
        return fgFn(color, text);
      } catch {
        return text;
      }
    },
    bg(color: ThemeBg, text: string): string {
      if (!bgFn || text.length === 0) return text;
      try {
        return bgFn(color, text);
      } catch {
        return text;
      }
    },
    bold(text: string): string {
      if (!boldFn || text.length === 0) return text;
      try {
        return boldFn(text);
      } catch {
        return text;
      }
    },
  };
}

export interface ModalFrame {
  readonly theme: SafeTheme;
  paintBg(bgColor: ThemeBg, text: string): string;
  buildTopBorder(safeWidth: number, titlePlain: string, rightBadge?: { plain: string; styled: string }): string;
  buildDivider(safeWidth: number, label?: string): string;
  buildBottomBorder(safeWidth: number): string;
  buildBoxRow(styledContent: string, safeWidth: number, rowBg?: ThemeBg): string;
}

export interface ModalFrameOptions {
  /** Whether this pane/modal is currently focused (defaults to true -> borderAccent; false -> borderMuted). */
  focused?: boolean;
}

export function createModalFrame(rawTheme: unknown, options: ModalFrameOptions = {}): ModalFrame {
  const theme = createSafeTheme(rawTheme);
  const focused = options.focused ?? true;
  const borderColor: ThemeColor = focused ? "borderAccent" : "borderMuted";
  const titleColor: ThemeColor = focused ? "accent" : "muted";

  const paintBg = (bgColor: ThemeBg, text: string): string => {
    if (!theme.hasBg || text.length === 0) return text;
    if (!text.includes("\x1b[")) {
      return theme.bg(bgColor, text);
    }
    const parts = text.split(SGR_REGEX);
    let out = "";
    let buffer = "";
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      if (part.length === 0) continue;
      if (i % 2 === 1 && sgrResetsBackground(part)) {
        if (buffer.length > 0) {
          out += theme.bg(bgColor, buffer);
          buffer = "";
        }
        out += part;
      } else {
        buffer += part;
      }
    }
    if (buffer.length > 0) {
      out += theme.bg(bgColor, buffer);
    }
    return out;
  };

  const buildTopBorder = (
    safeWidth: number,
    titlePlain: string,
    rightBadge?: { plain: string; styled: string },
  ): string => {
    if (safeWidth <= 1) return paintBg(PANEL_BG, theme.fg(borderColor, "─".repeat(safeWidth)));
    if (safeWidth === 2) return paintBg(PANEL_BG, theme.fg(borderColor, "╭╮"));
    if (safeWidth <= 6) return paintBg(PANEL_BG, theme.fg(borderColor, `╭${"─".repeat(safeWidth - 2)}╮`));

    const titleWidth = visibleWidth(titlePlain);
    const titleStyled = focused ? theme.bold(theme.fg(titleColor, titlePlain)) : theme.fg(titleColor, titlePlain);

    if (rightBadge !== undefined) {
      const badgeWidth = visibleWidth(rightBadge.plain);
      // ╭─ <title> ─── <badge> ─╮
      const minWithBadge = 2 + 1 + titleWidth + 1 + 1 + 1 + badgeWidth + 1 + 2;
      if (safeWidth >= minWithBadge) {
        const fillLen = safeWidth - (2 + 1 + titleWidth + 1 + 1 + badgeWidth + 1 + 2);
        return paintBg(
          PANEL_BG,
          theme.fg(borderColor, "╭─") +
            ` ${titleStyled} ` +
            theme.fg(borderColor, "─".repeat(fillLen)) +
            ` ${rightBadge.styled} ` +
            theme.fg(borderColor, "─╮"),
        );
      }
    }

    // ╭─ <title> ─╮ (5 fixed chars for "╭─ " + " " + "╮", plus at least 1 dash)
    const maxTitle = Math.max(1, safeWidth - 6);
    const clippedTitle = truncateLine(titlePlain, maxTitle);
    const fillLen = Math.max(0, safeWidth - (5 + visibleWidth(clippedTitle)));
    const clippedStyled = focused ? theme.bold(theme.fg(titleColor, clippedTitle)) : theme.fg(titleColor, clippedTitle);
    return paintBg(
      PANEL_BG,
      theme.fg(borderColor, "╭─") +
        ` ${clippedStyled} ` +
        theme.fg(borderColor, `${"─".repeat(fillLen)}╮`),
    );
  };

  const buildDivider = (safeWidth: number, label?: string): string => {
    if (safeWidth <= 1) return paintBg(PANEL_BG, theme.fg(borderColor, "─".repeat(safeWidth)));
    if (!label || safeWidth <= 6) {
      return paintBg(
        PANEL_BG,
        theme.fg(borderColor, "├") +
          theme.fg("borderMuted", "─".repeat(safeWidth - 2)) +
          theme.fg(borderColor, "┤"),
      );
    }
    // ├─ <label> ─┤
    const maxLabel = Math.max(1, safeWidth - 6);
    const clipped = truncateLine(label, maxLabel);
    const fillLen = Math.max(0, safeWidth - (5 + visibleWidth(clipped)));
    return paintBg(
      PANEL_BG,
      theme.fg(borderColor, "├─") +
        ` ${theme.fg("warning", clipped)} ` +
        theme.fg("borderMuted", "─".repeat(fillLen)) +
        theme.fg(borderColor, "┤"),
    );
  };

  const buildBottomBorder = (safeWidth: number): string => {
    if (safeWidth <= 1) return paintBg(PANEL_BG, theme.fg(borderColor, "─".repeat(safeWidth)));
    return paintBg(PANEL_BG, theme.fg(borderColor, `╰${"─".repeat(safeWidth - 2)}╯`));
  };

  const buildBoxRow = (styledContent: string, safeWidth: number, rowBg: ThemeBg = PANEL_BG): string => {
    const formatInner = (content: string, width: number): string => {
      const fitted = truncateToWidth(content, width, "…", true);
      return theme.enabled ? fitted : stripTerminalSequences(fitted);
    };
    if (safeWidth <= 2) return paintBg(rowBg, formatInner(styledContent, safeWidth));
    if (safeWidth <= 4) {
      const inner = safeWidth - 2;
      return (
        paintBg(PANEL_BG, theme.fg(borderColor, "│")) +
        paintBg(rowBg, formatInner(styledContent, inner)) +
        paintBg(PANEL_BG, theme.fg(borderColor, "│"))
      );
    }
    const innerWidth = safeWidth - 4;
    const innerFormatted = ` ${formatInner(styledContent, innerWidth)} `;
    if (rowBg === PANEL_BG) {
      return paintBg(
        PANEL_BG,
        theme.fg(borderColor, "│") + innerFormatted + theme.fg(borderColor, "│"),
      );
    }
    return (
      paintBg(PANEL_BG, theme.fg(borderColor, "│")) +
      paintBg(rowBg, innerFormatted) +
      paintBg(PANEL_BG, theme.fg(borderColor, "│"))
    );
  };

  return {
    theme,
    paintBg,
    buildTopBorder,
    buildDivider,
    buildBottomBorder,
    buildBoxRow,
  };
}

export function resolveModalViewportHeight(tui: unknown, maxHeight?: number): number {
  if (maxHeight !== undefined) return Math.max(1, Math.floor(maxHeight));
  const terminalRows = (tui as { terminal?: { rows?: number } }).terminal?.rows;
  if (typeof terminalRows === "number" && terminalRows > 0) {
    const availHeight = Math.max(1, terminalRows - 2);
    return Math.max(1, Math.min(Math.floor(terminalRows * 0.85), availHeight));
  }
  return 20;
}

export function resolveFullViewportHeight(tui: unknown, maxHeight?: number): number {
  if (maxHeight !== undefined) return Math.max(1, Math.floor(maxHeight));
  const terminalRows = (tui as { terminal?: { rows?: number } }).terminal?.rows;
  if (typeof terminalRows === "number" && terminalRows > 0) {
    return Math.max(1, Math.floor(terminalRows));
  }
  return 24;
}

export const DEFAULT_MODAL_OVERLAY_OPTIONS = {
  anchor: "center" as const,
  width: "90%" as const,
  minWidth: 80,
  maxHeight: "85%" as const,
  margin: { top: 1, bottom: 1 },
};

export const FULL_VIEWPORT_OVERLAY_OPTIONS = {
  anchor: "top-left" as const,
  width: "100%" as const,
  height: "100%" as const,
  maxHeight: "100%" as const,
  margin: 0,
};
