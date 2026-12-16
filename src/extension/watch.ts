// Watch notice delivery (`pi.sendMessage`) and lightweight UI state persistence (`pi.appendEntry`) for Pi sessions.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { cardHolderLabel } from "../engine/delegation.js";
import type { FactoryEvent } from "../host/types.js";
import type { CardRow } from "../store/store.js";

export const FACTORY_WATCH_MESSAGE_TYPE = "pi-factory:watch";
export const FACTORY_UI_STATE_ENTRY_TYPE = "pi-factory:ui-state";

export type TaskBoardFilter = "active" | "queued" | "done" | "all";

export interface CardOptionItem {
  id: string;
  label: string;
}

export interface FactoryUiState {
  filter: TaskBoardFilter;
  selectedTaskKey: string | null;
  detailOpen: boolean;
  announcedCardIds: string[];
  updatedAt: number;
}

export interface WatchNoticeDetails {
  kind: "event" | "card";
  taskKey: string | null;
  eventKind?: string;
  cardId?: string;
  question?: string;
  options?: CardOptionItem[];
  at: number;
}

export interface WatchDeliveryOptions {
  /** Whether watch messages should trigger a model turn in an active delegate session (default false). */
  triggerTurn?: boolean;
  /** How Pi queues watch messages when the session is busy (default "followUp"). */
  deliverAs?: "steer" | "followUp" | "nextTurn";
  /** Clock function for timestamps (default Date.now). */
  now?: () => number;
}

export function defaultUiState(now = Date.now()): FactoryUiState {
  return {
    filter: "active",
    selectedTaskKey: null,
    detailOpen: false,
    announcedCardIds: [],
    updatedAt: now,
  };
}

/** Read entries from the active session branch when supported, falling back to `getEntries()` only if absent. */
export function readActiveBranchEntries(
  sessionManager: { getBranch?: () => readonly unknown[]; getEntries?: () => readonly unknown[] } | undefined,
): readonly unknown[] {
  if (sessionManager === undefined) return [];
  if (typeof sessionManager.getBranch === "function") return sessionManager.getBranch();
  if (typeof sessionManager.getEntries === "function") return sessionManager.getEntries();
  return [];
}

/** Restore the latest persisted Factory UI state from active-branch Pi session entries, or return defaults. */
export function restoreUiState(entries: readonly unknown[]): FactoryUiState {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i] as { type?: string; customType?: string; data?: Partial<FactoryUiState> } | undefined;
    if (entry?.type === "custom" && entry.customType === FACTORY_UI_STATE_ENTRY_TYPE && entry.data && typeof entry.data === "object") {
      const filter = entry.data.filter;
      const validFilter: TaskBoardFilter =
        filter === "active" || filter === "queued" || filter === "done" || filter === "all" ? filter : "active";
      return {
        filter: validFilter,
        selectedTaskKey: typeof entry.data.selectedTaskKey === "string" ? entry.data.selectedTaskKey : null,
        detailOpen: entry.data.detailOpen === true,
        announcedCardIds: Array.isArray(entry.data.announcedCardIds)
          ? entry.data.announcedCardIds.filter((item): item is string => typeof item === "string")
          : [],
        updatedAt: typeof entry.data.updatedAt === "number" ? entry.data.updatedAt : Date.now(),
      };
    }
  }
  return defaultUiState();
}

/** Parse a card's `options_json` into validated `{ id, label }` items. */
export function parseCardOptions(optionsJson: string): CardOptionItem[] {
  try {
    const parsed = JSON.parse(optionsJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is CardOptionItem =>
        typeof item === "object" && item !== null && typeof item.id === "string" && typeof item.label === "string",
    );
  } catch {
    return [];
  }
}

/** Format a Factory event in plain human terms before raw identifiers. */
export function formatWatchEventNotice(event: FactoryEvent): string {
  const prefix = event.taskKey === null ? "[Factory]" : `[Factory ${event.taskKey}]`;
  return `${prefix} ${event.body} (${event.kind})`;
}

/** Format an open decision card for delivery into an active Pi session. */
export function formatOpenCardNotice(card: CardRow, parsedOptions?: readonly CardOptionItem[]): string {
  const options = parsedOptions ?? parseCardOptions(card.options_json);
  const optionList = options.map((opt) => `${opt.label} (${opt.id})`).join(", ");
  const holder = cardHolderLabel(card);
  return [
    `[Factory ${card.task_key}] Decision needed (${holder}): ${card.question}`,
    card.hand_up_reason ? `Escalated: ${card.hand_up_reason}` : "",
    optionList === "" ? "" : `Options: ${optionList}`,
    `Answer with /factory answer ${card.id} or /factory decide ${card.id} <option>.`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Coordinates watch notice delivery via `pi.sendMessage(...)` and lightweight UI state persistence via
 * `pi.appendEntry(...)`. Deduplicates events and open cards across repeated refreshes.
 */
export class WatchDeliveryController {
  readonly #seenEventKeys = new Set<string>();
  readonly #announcedCardIds = new Set<string>();
  readonly #triggerTurn: boolean;
  readonly #deliverAs: "steer" | "followUp" | "nextTurn";
  readonly #now: () => number;
  #uiState: FactoryUiState;
  #disposed = false;

  constructor(
    private readonly pi: Pick<Partial<ExtensionAPI>, "sendMessage" | "appendEntry">,
    options: WatchDeliveryOptions = {},
  ) {
    this.#triggerTurn = options.triggerTurn ?? false;
    this.#deliverAs = options.deliverAs ?? "followUp";
    this.#now = options.now ?? Date.now;
    this.#uiState = defaultUiState(this.#now());
  }

  /** Permanently prevent any further `pi.appendEntry` or `pi.sendMessage` calls after extension disposal. */
  dispose(): void {
    this.#disposed = true;
  }

  get uiState(): FactoryUiState {
    return {
      ...this.#uiState,
      announcedCardIds: [...this.#announcedCardIds],
    };
  }

  /** Restore persisted state from active-branch session entries so already-announced cards are not re-sent. */
  restoreFromEntries(entries: readonly unknown[]): FactoryUiState {
    if (this.#disposed) return this.uiState;
    const restored = restoreUiState(entries);
    this.#uiState = restored;
    this.#announcedCardIds.clear();
    for (const id of restored.announcedCardIds) this.#announcedCardIds.add(id);
    return this.uiState;
  }

  /** Persist lightweight UI state via `pi.appendEntry(...)`. */
  persistUiState(patch: Partial<Omit<FactoryUiState, "updatedAt">>): FactoryUiState {
    if (this.#disposed) return this.uiState;
    this.#uiState = {
      ...this.#uiState,
      ...patch,
      announcedCardIds: [...this.#announcedCardIds],
      updatedAt: this.#now(),
    };
    this.pi.appendEntry?.(FACTORY_UI_STATE_ENTRY_TYPE, this.#uiState);
    return this.uiState;
  }

  /** Whether `eventId` was already successfully delivered to Pi in this session. */
  wasEventDelivered(eventId: number): boolean {
    return this.#seenEventKeys.has(`id:${eventId}`);
  }

  /** Deliver one Factory event via `pi.sendMessage(...)`, deduplicated by exact `event.id` (or tuple when id is absent). */
  deliverEvent(event: FactoryEvent): boolean {
    if (this.#disposed) return false;
    if (typeof this.pi.sendMessage !== "function") return false;
    const dedupeKey = event.id !== undefined ? `id:${event.id}` : `${event.taskKey ?? ""}|${event.kind}|${event.at}|${event.body}`;
    if (this.#seenEventKeys.has(dedupeKey)) return false;

    const details: WatchNoticeDetails = {
      kind: "event",
      taskKey: event.taskKey,
      eventKind: event.kind,
      at: event.at,
    };
    this.pi.sendMessage(
      {
        customType: FACTORY_WATCH_MESSAGE_TYPE,
        content: formatWatchEventNotice(event),
        display: true,
        details,
      },
      {
        triggerTurn: this.#triggerTurn,
        deliverAs: event.deliverAs ?? this.#deliverAs,
      },
    );
    this.#seenEventKeys.add(dedupeKey);
    return true;
  }

  /** Deliver one open decision card via `pi.sendMessage(...)` if it has not been announced yet. */
  deliverOpenCard(card: CardRow): boolean {
    if (this.#disposed) return false;
    if (card.status !== "open") return false;
    if (this.#announcedCardIds.has(card.id)) return false;
    this.#announcedCardIds.add(card.id);

    if (typeof this.pi.sendMessage !== "function") return false;
    const options = parseCardOptions(card.options_json);
    const details: WatchNoticeDetails = {
      kind: "card",
      taskKey: card.task_key,
      cardId: card.id,
      question: card.question,
      options,
      at: card.created_at,
    };
    this.pi.sendMessage(
      {
        customType: FACTORY_WATCH_MESSAGE_TYPE,
        content: formatOpenCardNotice(card, options),
        display: true,
        details,
      },
      {
        triggerTurn: this.#triggerTurn,
        deliverAs: this.#deliverAs,
      },
    );
    this.persistUiState({});
    return true;
  }

  /** Sync a list of open cards: announce newly opened cards and forget cards that are no longer open. */
  syncOpenCards(openCards: readonly CardRow[]): number {
    if (this.#disposed) return 0;
    const activeIds = new Set(openCards.filter((card) => card.status === "open").map((card) => card.id));
    let removed = false;
    for (const id of [...this.#announcedCardIds]) {
      if (!activeIds.has(id)) {
        this.#announcedCardIds.delete(id);
        removed = true;
      }
    }
    let delivered = 0;
    for (const card of openCards) {
      if (this.deliverOpenCard(card)) delivered += 1;
    }
    if (removed && delivered === 0) {
      this.persistUiState({});
    }
    return delivered;
  }
}
