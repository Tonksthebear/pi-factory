// Formatter for the read-only `thread` operation (`factory_thread` / `/factory thread <id>`).
import type { ThreadTranscriptSnapshot } from "../engine/engine.js";

export function formatThreadTranscript(snapshot: ThreadTranscriptSnapshot): string {
  const meta: string[] = [];
  if (snapshot.role !== null) meta.push(snapshot.role);
  if (snapshot.taskKey !== null) meta.push(snapshot.taskKey);
  if (snapshot.retired) meta.push("retired");
  const model = snapshot.providerId && snapshot.model ? `${snapshot.providerId}/${snapshot.model}` : snapshot.model;
  if (model) meta.push(model);
  const tokens = snapshot.usage?.totalTokens ?? 0;
  const header = `Thread ${snapshot.threadId}${meta.length > 0 ? ` [${meta.join(" · ")}]` : ""}: ${snapshot.live.state}, ${snapshot.live.queued} queued, ${tokens} tokens`;
  const lines: string[] = [header];
  if (snapshot.live.activeTools.length > 0) {
    const tools = snapshot.live.activeTools.map((t) => `${t.name} (${t.status ?? "unknown"})`).join(", ");
    lines.push(`Active tools: ${tools}`);
  }
  if (snapshot.live.streamingText) {
    lines.push(`Streaming: ${snapshot.live.streamingText}`);
  }
  if (snapshot.live.lastFailure !== null) {
    lines.push(`Last failure: ${snapshot.live.lastFailure}`);
  }
  if (snapshot.messages.length === 0) {
    lines.push("No messages.");
  } else {
    if (snapshot.hasEarlier) lines.push("... (earlier messages omitted)");
    for (const msg of snapshot.messages) {
      if (msg.role === "toolResult") {
        const flag = msg.isError ? " error" : "";
        lines.push(`[toolResult ${msg.toolName ?? "?"}${flag}] ${msg.text}`);
      } else if (msg.role === "assistant") {
        const calls = (msg.toolCalls ?? []).map((c) => `${c.name}(${c.arguments ? JSON.stringify(c.arguments) : ""})`).join(", ");
        const body = [msg.text, calls ? `tools: ${calls}` : ""].filter(Boolean).join(" | ");
        lines.push(`[assistant] ${body || "(empty)"}`);
      } else {
        lines.push(`[${msg.role}] ${msg.text}`);
      }
    }
  }
  return lines.join("\n");
}
