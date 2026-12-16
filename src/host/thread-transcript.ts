// Adapter translating @earendil-works/pi-durable conversation entries and built-in documents
// (AgentDoc, LiveDoc, InboxDoc, UsageDoc) into Pi-agnostic ThreadTranscript snapshots and live updates.
import type { Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  InboxDoc,
  LiveDoc,
  UsageDoc,
  type AgentState,
  type ConversationId,
  type ConversationView,
  type EntryRecord,
  type Harness,
  type InboxState,
  type LiveState,
  type UsageState,
} from "@earendil-works/pi-durable";
import type {
  ReadThreadTranscriptOptions,
  ThreadLiveState,
  ThreadMessage,
  ThreadSubscriptionHandle,
  ThreadToolCall,
  ThreadTranscript,
  ThreadTranscriptUpdate,
  ThreadUsage,
} from "./types.js";
import { resolveToolCallStatuses } from "../engine/transcript-state.js";

export { resolveToolCallStatuses };

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!isJsonRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string") {
      parts.push(part.text);
    } else if (part.type === "image") {
      const mime = typeof part.mimeType === "string" ? part.mimeType : "unknown";
      parts.push(`[image: ${mime}]`);
    }
  }
  return parts.join("");
}

function extractAssistantParts(content: unknown): {
  text: string;
  thinking?: string;
  toolCalls?: ThreadToolCall[];
} {
  if (typeof content === "string") return { text: content };
  if (!Array.isArray(content)) return { text: "" };
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: ThreadToolCall[] = [];
  for (const part of content) {
    if (!isJsonRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string") {
      textParts.push(part.text);
    } else if (part.type === "thinking") {
      if (part.redacted === true) {
        thinkingParts.push("[redacted]");
      } else if (typeof part.thinking === "string" && part.thinking.length > 0) {
        thinkingParts.push(part.thinking);
      }
    } else if (part.type === "toolCall") {
      // Omit status here; resolveToolCallStatuses fills it from LiveDoc or recorded tool results.
      toolCalls.push({
        callId: typeof part.id === "string" ? part.id : "",
        name: typeof part.name === "string" ? part.name : "",
        ...(isJsonRecord(part.arguments) ? { arguments: part.arguments } : {}),
      });
    }
  }
  return {
    text: textParts.join(""),
    ...(thinkingParts.length > 0 ? { thinking: thinkingParts.join("\n") } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
  };
}

export function entryToMessages(entry: EntryRecord): ThreadMessage[] {
  if (!Array.isArray(entry.model) || entry.model.length === 0) return [];
  const messages: ThreadMessage[] = [];
  for (let idx = 0; idx < entry.model.length; idx++) {
    const msg = entry.model[idx]!;
    const id = entry.model.length === 1 ? String(entry.id) : `${entry.id}:${idx}`;
    if (msg.role === "user") {
      messages.push({
        id,
        role: "user",
        text: extractTextContent(msg.content),
        ...(typeof msg.timestamp === "number" ? { timestamp: msg.timestamp } : {}),
      });
    } else if (msg.role === "assistant") {
      const parts = extractAssistantParts(msg.content);
      messages.push({
        id,
        role: "assistant",
        text: parts.text,
        ...(parts.thinking !== undefined ? { thinking: parts.thinking } : {}),
        ...(parts.toolCalls !== undefined ? { toolCalls: parts.toolCalls } : {}),
        ...(typeof msg.stopReason === "string" ? { stopReason: msg.stopReason } : {}),
        ...(typeof msg.timestamp === "number" ? { timestamp: msg.timestamp } : {}),
      });
    } else if (msg.role === "toolResult") {
      messages.push({
        id,
        role: "toolResult",
        text: extractTextContent(msg.content),
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        isError: Boolean(msg.isError),
        ...(typeof msg.timestamp === "number" ? { timestamp: msg.timestamp } : {}),
      });
    } else if (msg.role === "system") {
      const text = extractTextContent(msg.content);
      if (text !== "") {
        messages.push({
          id,
          role: "system",
          text,
          ...(typeof msg.timestamp === "number" ? { timestamp: msg.timestamp } : {}),
        });
      }
    }
  }
  return messages;
}

export function toThreadLiveState(live: LiveState | undefined, inbox: InboxState | undefined): ThreadLiveState {
  const streaming = live?.generation?.message ? extractAssistantParts(live.generation.message.content) : null;
  const activeTools: ThreadToolCall[] = (live?.tools ?? []).map((slot) => ({
    callId: slot.callId,
    name: slot.name,
    status: slot.status,
    ...(slot.output !== undefined ? { output: slot.output } : {}),
  }));
  const lastFailure = live?.runFailure
    ? live.runFailure.detail
      ? `${live.runFailure.reason}: ${live.runFailure.detail}`
      : live.runFailure.reason
    : null;
  return {
    state: live?.run === undefined ? "idle" : "active",
    queued: inbox?.items.length ?? 0,
    turns: live?.run?.turns ?? 0,
    ...(streaming?.text ? { streamingText: streaming.text } : {}),
    ...(streaming?.thinking ? { streamingThinking: streaming.thinking } : {}),
    activeTools,
    lastFailure,
    retry: live?.generation?.retry ?? null,
  };
}

export function toThreadUsage(usage: UsageState | undefined): ThreadUsage | null {
  if (usage === undefined) return null;
  const byModel: ThreadUsage["byModel"] = {};
  let totalTokens = 0;
  let cost = 0;
  for (const [model, entry] of Object.entries(usage.models)) {
    byModel[model] = { totalTokens: entry.totalTokens, cost: entry.cost.total };
    totalTokens += entry.totalTokens;
    cost += entry.cost.total;
  }
  for (const entry of Object.values(usage.tools)) {
    totalTokens += entry.totalTokens;
    cost += entry.cost.total;
  }
  return { totalTokens, cost, byModel };
}

export async function readDurableThreadTranscript(
  harness: Harness,
  context: Context,
  threadId: string,
  conversationId: ConversationId,
  readPermissionMode: (id: ConversationId) => Promise<"accept-edits" | "auto" | "full" | null>,
  options: ReadThreadTranscriptOptions = {},
): Promise<ThreadTranscript | null> {
  const conversation = await harness.conversation(conversationId, context);
  if (conversation === undefined) return null;
  const limit = Math.max(1, Math.min(options.limit ?? 50, 500));
  const [page, agent, permissionMode, liveDoc, inboxDoc, usageDoc] = await Promise.all([
    conversation.entries({ order: "descending" }, limit, undefined, context),
    harness.snapshot(AgentDoc, conversationId, context),
    readPermissionMode(conversationId),
    harness.snapshot(LiveDoc, conversationId, context),
    harness.snapshot(InboxDoc, conversationId, context),
    harness.snapshot(UsageDoc, conversationId, context),
  ]);
  const live = toThreadLiveState(liveDoc, inboxDoc);
  const messages = resolveToolCallStatuses([...page.items].reverse().flatMap(entryToMessages), live);
  return {
    threadId,
    providerId: agent?.model?.provider ?? null,
    model: agent?.model?.modelId ?? null,
    reasoningLevel: agent?.thinkingLevel ?? null,
    permissionMode,
    messages,
    hasEarlier: page.next !== undefined,
    live,
    usage: toThreadUsage(usageDoc),
  };
}

export async function subscribeDurableThread(
  harness: Harness,
  context: Context,
  threadId: string,
  conversationId: ConversationId,
  readPermissionMode: (id: ConversationId) => Promise<"accept-edits" | "auto" | "full" | null>,
  onUpdate: (update: ThreadTranscriptUpdate) => void,
  options: ReadThreadTranscriptOptions,
  isClosed: () => boolean,
  trackSubscription: (unsubscribe: () => void) => void,
  untrackSubscription: (unsubscribe: () => void) => void,
): Promise<ThreadSubscriptionHandle | null> {
  if (isClosed()) return null;
  if ((await harness.conversation(conversationId, context)) === undefined) return null;
  const permissionMode = await readPermissionMode(conversationId);
  if (isClosed()) return null;

  const limit = Math.max(1, Math.min(options.limit ?? 50, 500));
  let active = true;
  let hydrated = false;
  let lastEntryId = 0;
  let lastLiveKey = "";
  let lastUsageKey = "";
  const pendingViews: ConversationView[] = [];
  let drainScheduled = false;
  let detachObservation: (() => void) | undefined;

  const unsubscribe = (): void => {
    if (!active) return;
    active = false;
    pendingViews.length = 0;
    untrackSubscription(unsubscribe);
    detachObservation?.();
  };

  const processView = (view: ConversationView): void => {
    if (!active || isClosed()) return;
    const appended: EntryRecord[] = [];
    for (const entry of view.entries) {
      const entryNum = Number(entry.id);
      if (entryNum > lastEntryId) {
        lastEntryId = entryNum;
        appended.push(entry);
      }
    }
    const live = toThreadLiveState(
      view.docs[LiveDoc.definition.kind] as LiveState | undefined,
      view.docs[InboxDoc.definition.kind] as InboxState | undefined,
    );
    const appendedMessages = resolveToolCallStatuses(appended.flatMap(entryToMessages), live);
    const usage = toThreadUsage(view.docs[UsageDoc.definition.kind] as UsageState | undefined);
    const liveKey = JSON.stringify(live);
    const usageKey = JSON.stringify(usage);
    if (appendedMessages.length === 0 && liveKey === lastLiveKey && usageKey === lastUsageKey) return;
    lastLiveKey = liveKey;
    lastUsageKey = usageKey;
    try {
      onUpdate({ threadId, appendedMessages, live, usage });
    } catch {
      // Ignore subscriber callback errors.
    }
  };

  const scheduleDrain = (): void => {
    if (drainScheduled || !active || !hydrated || isClosed()) return;
    drainScheduled = true;
    queueMicrotask(() => {
      drainScheduled = false;
      while (active && !isClosed() && pendingViews.length > 0) {
        processView(pendingViews.shift()!);
      }
    });
  };

  const observation = await harness.observeConversation(
    conversationId,
    {
      advance: (call) => {
        if (!active || isClosed() || call.kind !== "value") return;
        pendingViews.push(call.value);
        if (hydrated) scheduleDrain();
      },
      end: () => {
        active = false;
        pendingViews.length = 0;
        untrackSubscription(unsubscribe);
      },
    },
    context,
    { min: limit, max: Math.max(limit * 2, 100) },
  );

  if (isClosed()) {
    observation.detach();
    return null;
  }

  detachObservation = () => observation.detach();
  const initialView = observation.value;
  for (const entry of initialView.entries) {
    const entryNum = Number(entry.id);
    if (entryNum > lastEntryId) lastEntryId = entryNum;
  }
  const initialAgent = initialView.docs[AgentDoc.definition.kind] as AgentState | undefined;
  const initialLive = toThreadLiveState(
    initialView.docs[LiveDoc.definition.kind] as LiveState | undefined,
    initialView.docs[InboxDoc.definition.kind] as InboxState | undefined,
  );
  const initialUsage = toThreadUsage(initialView.docs[UsageDoc.definition.kind] as UsageState | undefined);
  const initialMessages = resolveToolCallStatuses(initialView.entries.flatMap(entryToMessages), initialLive);

  const snapshot: ThreadTranscript = {
    threadId,
    providerId: initialAgent?.model?.provider ?? null,
    model: initialAgent?.model?.modelId ?? null,
    reasoningLevel: initialAgent?.thinkingLevel ?? null,
    permissionMode,
    messages: initialMessages,
    hasEarlier: initialView.before !== undefined,
    live: initialLive,
    usage: initialUsage,
  };

  lastLiveKey = JSON.stringify(initialLive);
  lastUsageKey = JSON.stringify(initialUsage);
  hydrated = true;
  trackSubscription(unsubscribe);
  if (pendingViews.length > 0) scheduleDrain();
  return { snapshot, unsubscribe };
}
