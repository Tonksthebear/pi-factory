// Pi-agnostic transcript state helpers shared across host, daemon client, and extension thread viewer:
// - Tool call status resolution by callId against recorded tool results and live active tool slots
// - Incremental ThreadTranscriptUpdate application with message ID deduplication and bounded retention
import type { ThreadLiveState, ThreadMessage, ThreadToolCall, ThreadTranscript, ThreadTranscriptUpdate } from "../host/types.js";

export const MAX_TRANSCRIPT_MESSAGES = 500;

const TRANSIENT_TOOL_STATUSES = new Set<ThreadToolCall["status"]>(["pending", "running", "sleeping", "waiting"]);

/**
 * Refresh `toolCalls` status on assistant messages using recorded `toolResult` messages (by `toolCallId`)
 * and current `live.activeTools` slots (by `callId`). Clears stale transient statuses when neither a
 * recorded result nor a current live tool slot supports them.
 */
export function resolveToolCallStatuses(messages: ThreadMessage[], live: ThreadLiveState): ThreadMessage[] {
  const resultsByCallId = new Map<string, { isError: boolean }>();
  for (const msg of messages) {
    if (msg.role === "toolResult" && msg.toolCallId !== undefined) {
      resultsByCallId.set(msg.toolCallId, { isError: Boolean(msg.isError) });
    }
  }
  const liveByCallId = new Map<string, ThreadToolCall>();
  for (const slot of live.activeTools) {
    liveByCallId.set(slot.callId, slot);
  }
  return messages.map((msg) => {
    if (msg.role !== "assistant" || msg.toolCalls === undefined) return msg;
    const resolved = msg.toolCalls.map((call): ThreadToolCall => {
      const result = resultsByCallId.get(call.callId);
      if (result !== undefined) {
        return { ...call, status: result.isError ? "error" : "done", isError: result.isError };
      }
      const liveSlot = liveByCallId.get(call.callId);
      if (liveSlot !== undefined) {
        return {
          ...call,
          ...(liveSlot.status === undefined ? {} : { status: liveSlot.status }),
          ...(liveSlot.output === undefined ? {} : { output: liveSlot.output }),
        };
      }
      if (call.status !== undefined && TRANSIENT_TOOL_STATUSES.has(call.status)) {
        const { status: _cleared, ...rest } = call;
        return rest;
      }
      return call;
    });
    return { ...msg, toolCalls: resolved };
  });
}

/**
 * Apply an incremental `ThreadTranscriptUpdate` to a transcript snapshot:
 * deduplicates appended messages by ID, bounds retention to `MAX_TRANSCRIPT_MESSAGES`,
 * updates live state and token usage, and refreshes assistant tool call statuses.
 */
export function applyThreadTranscriptUpdate<T extends ThreadTranscript>(
  snapshot: T,
  update: ThreadTranscriptUpdate,
): T {
  let messages = snapshot.messages;
  let hasEarlier = snapshot.hasEarlier;
  if (update.appendedMessages.length > 0) {
    const existingIds = new Set(messages.map((m) => m.id));
    const additions = update.appendedMessages.filter((m) => !existingIds.has(m.id));
    if (additions.length > 0) {
      messages = [...messages, ...additions];
      if (messages.length > MAX_TRANSCRIPT_MESSAGES) {
        messages = messages.slice(messages.length - MAX_TRANSCRIPT_MESSAGES);
        hasEarlier = true;
      }
    }
  }
  const resolvedMessages = resolveToolCallStatuses(messages, update.live);
  return {
    ...snapshot,
    messages: resolvedMessages,
    hasEarlier,
    live: update.live,
    usage: update.usage,
  };
}
