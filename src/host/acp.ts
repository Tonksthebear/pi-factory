// Pure-MIT ACP (Agent Client Protocol) host adapter over JSON-RPC 2.0 NDJSON stdio and SQLite.
// Implements ThreadsHost, AgentsHost, and ProvidersHost with zero non-MIT dependencies so pi-factoryd
// can drive any ACP-speaking coding agent while keeping credentials and policies inside that binary.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { dirname } from "node:path";
import { resolveToolCallStatuses } from "../engine/transcript-state.js";
import { RetiredThreadError } from "../errors.js";
import {
  buildSandboxedCommand,
  canonicalOrResolve,
  resolveProtectedWriteSubpaths,
  sanitizedChildEnv,
  SandboxUnavailableError,
} from "./sandbox.js";
import { migrate, openDatabase } from "./storage.js";
import type {
  AgentTool,
  AgentsHost,
  ProtectedPathRuleSet,
  ProviderModels,
  ProvidersHost,
  ReadThreadTranscriptOptions,
  SqlDatabase,
  StopIfIdleResult,
  ThreadConfig,
  ThreadLiveState,
  ThreadMessage,
  ThreadSpec,
  ThreadStatus,
  ThreadsHost,
  ThreadSubscriptionHandle,
  ThreadToolCall,
  ThreadTranscript,
  ThreadTranscriptUpdate,
  ThreadUsage,
} from "./types.js";

const ACP_PROTOCOL_VERSION = 1;
const MCP_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_CANCEL_TIMEOUT_MS = 1500;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_STDERR_BYTES = 4096;
const MAX_MCP_BODY_BYTES = 1024 * 1024;
const MAX_RECOVERY_CONTEXT_MESSAGES = 20;
const MAX_RECOVERY_CONTEXT_CHARS = 16_000;
const GROUP_POLL_INTERVAL_MS = 20;

const STDIO_MCP_RELAY_SCRIPT = [
  'import { createInterface } from "node:readline";',
  "const url = process.env.PI_FACTORY_MCP_URL;",
  "const token = process.env.PI_FACTORY_MCP_TOKEN;",
  'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
  'rl.on("line", async (line) => {',
  "  const trimmed = line.trim();",
  "  if (!trimmed) return;",
  "  try {",
  "    const res = await fetch(url, {",
  '      method: "POST",',
  '      headers: { "content-type": "application/json", authorization: "Bearer " + token },',
  "      body: trimmed,",
  "    });",
  "    if (res.status === 202) return;",
  "    const text = await res.text();",
  '    if (text.trim()) process.stdout.write(text.trim() + "\\n");',
  "  } catch (err) {",
  "    try {",
  "      const req = JSON.parse(trimmed);",
  "      if (req && req.id !== undefined) {",
  '        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: String(err) } }) + "\\n");',
  "      }",
  "    } catch {}",
  "  }",
  "});",
].join("\n");

/** Append-only SQLite migrations for durable ACP thread state, queue, transcript, and usage. */
export const ACP_MIGRATIONS: readonly string[] = [
  `CREATE TABLE acp_threads (
    id TEXT PRIMARY KEY,
    creation_key TEXT UNIQUE,
    role TEXT NOT NULL,
    title TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model TEXT NOT NULL,
    reasoning_level TEXT,
    permission_mode TEXT,
    cwd TEXT NOT NULL,
    instructions TEXT NOT NULL,
    acp_session_id TEXT,
    retired INTEGER NOT NULL DEFAULT 0,
    turns INTEGER NOT NULL DEFAULT 0,
    last_failure TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE acp_queue (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL REFERENCES acp_threads(id) ON DELETE CASCADE,
    request_id TEXT,
    text TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'queue',
    created_at INTEGER NOT NULL,
    UNIQUE(thread_id, request_id)
  );

  CREATE TABLE acp_requests (
    thread_id TEXT NOT NULL REFERENCES acp_threads(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, request_id)
  );

  CREATE TABLE acp_messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL REFERENCES acp_threads(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    thinking TEXT,
    tool_calls_json TEXT,
    tool_call_id TEXT,
    tool_name TEXT,
    is_error INTEGER NOT NULL DEFAULT 0,
    stop_reason TEXT,
    timestamp INTEGER NOT NULL
  );

  CREATE INDEX idx_acp_messages_thread_seq ON acp_messages(thread_id, seq);

  CREATE TABLE acp_usage (
    thread_id TEXT NOT NULL REFERENCES acp_threads(id) ON DELETE CASCADE,
    model_key TEXT NOT NULL,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (thread_id, model_key)
  );`,
  `ALTER TABLE acp_threads ADD COLUMN streaming_text TEXT NOT NULL DEFAULT '';
  ALTER TABLE acp_threads ADD COLUMN streaming_thinking TEXT NOT NULL DEFAULT '';
  ALTER TABLE acp_threads ADD COLUMN active_tools_json TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE acp_queue ADD COLUMN state TEXT NOT NULL DEFAULT 'queued';
  ALTER TABLE acp_queue ADD COLUMN user_message_seq INTEGER;`,
  `ALTER TABLE acp_threads ADD COLUMN instructions_delivered INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE acp_threads ADD COLUMN session_usage_json TEXT NOT NULL DEFAULT '{}';`,
];

export interface AcpThreadsOptions {
  /** SQLite file path for durable ACP threads and transcripts (e.g. `<dataDir>/acp-threads.sqlite`). */
  path: string;
  /** Executable command for the ACP agent binary or script. */
  command: string;
  /** Optional command-line arguments passed to the ACP agent. */
  args?: readonly string[];
  /** Optional daemon data directory denied to ACP children by the OS sandbox (defaults to dirname(path)). */
  protectedDir?: string;
  /** Optional static environment variables merged after credential sanitization. */
  env?: Record<string, string>;
  /** Clock function (defaults to Date.now). */
  now?: () => number;
  /** Per-thread environment resolver (e.g. PI_FACTORY_TOKEN, PI_FACTORY_SOCKET). */
  threadEnv?: (threadId: string) => Record<string, string> | undefined;
  /** Resume queued turns on open (default true). Set false to register tools and env before resuming. */
  autoResume?: boolean;
  /** Grace period in ms after session/cancel before terminating the child process group (default 1500). */
  cancelTimeoutMs?: number;
  /** Grace period in ms after SIGTERM before SIGKILL (default 1500). */
  shutdownTimeoutMs?: number;
  /** Timeout in ms for control RPC requests such as initialize and session/new (default 30000). */
  requestTimeoutMs?: number;
  /** Non-fatal diagnostic reporter. */
  onReport?: (message: string) => void;
}

interface AcpThreadRow {
  id: string;
  creation_key: string | null;
  role: string;
  title: string;
  provider_id: string;
  model: string;
  reasoning_level: string | null;
  permission_mode: "accept-edits" | "auto" | "full" | null;
  cwd: string;
  instructions: string;
  acp_session_id: string | null;
  retired: number;
  turns: number;
  last_failure: string | null;
  streaming_text: string;
  streaming_thinking: string;
  active_tools_json: string;
  instructions_delivered: number;
  session_usage_json: string;
  created_at: number;
  updated_at: number;
}

interface AcpQueueRow {
  seq: number;
  thread_id: string;
  request_id: string | null;
  text: string;
  mode: string;
  state: string;
  user_message_seq: number | null;
  created_at: number;
}

interface AcpMessageRow {
  seq: number;
  thread_id: string;
  role: "user" | "assistant" | "toolResult" | "system";
  text: string;
  thinking: string | null;
  tool_calls_json: string | null;
  tool_call_id: string | null;
  tool_name: string | null;
  is_error: number;
  stop_reason: string | null;
  timestamp: number;
}

interface AcpUsageRow {
  model_key: string;
  total_tokens: number;
  cost: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface LiveToolEntry {
  callId: string;
  name: string;
  arguments?: Record<string, unknown>;
  status: NonNullable<ThreadToolCall["status"]>;
  outputParts: string[];
  isError?: boolean;
  persistedResult: boolean;
}

interface ActiveTurnState {
  streamingText: string;
  streamingThinking: string;
  tools: Map<string, LiveToolEntry>;
  abortController: AbortController;
  promptTokensRecorded: boolean;
  sessionCostRecorded: boolean;
  cancelled: boolean;
}

interface SessionUsageTracker {
  /** Last observed context window occupancy (`used`), tracked separately from consumed tokens. */
  lastContextUsed: number;
  /** Last observed context window capacity (`size`), if reported. */
  contextSize?: number;
  /** Cumulative session cost reported by ACP `usage_update` or `session/prompt` (`cost.amount`). */
  cumulativeCost: number;
}

export interface AcpThreadUsage extends ThreadUsage {
  /** Latest ACP context window occupancy (`used` and optional `size`), distinct from consumed `totalTokens`. */
  contextWindow?: { used: number; size?: number };
}

interface TrackedProcessGroup {
  readonly pgid: number;
  readonly threadId?: string;
  cleanupPromise: Promise<boolean> | null;
  state: "active" | "gone" | "failed";
}

interface ThreadRuntime {
  client: AcpRpcClient;
  sessionId: string | null;
  instructionsDelivered: boolean;
  mcpSecret: string | null;
  abortController: AbortController;
  sessionUsage: Map<string, SessionUsageTracker>;
}

interface ThreadSubscriber {
  onUpdate: (update: ThreadTranscriptUpdate) => void;
  lastLiveKey: string;
  lastUsageKey: string;
}

interface ParsedConfigOptionChoice {
  value: string;
  name: string;
  group?: string;
}

interface ParsedConfigOption {
  id: string;
  category?: string;
  currentValue?: string;
  choices: ParsedConfigOptionChoice[];
}

interface InitializeValidationResult {
  protocolVersion: number;
  defaultProvider: string;
  agentTitle: string;
  supportsHttpMcp: boolean;
  supportsLoadSession: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeToolStatus(raw: unknown): NonNullable<ThreadToolCall["status"]> {
  switch (raw) {
    case "pending":
      return "pending";
    case "in_progress":
    case "running":
      return "running";
    case "sleeping":
      return "sleeping";
    case "waiting":
      return "waiting";
    case "completed":
    case "done":
      return "done";
    case "failed":
    case "error":
      return "error";
    default:
      return "running";
  }
}

function formatDiffBlock(block: Record<string, unknown>): string {
  const filePath = typeof block.path === "string" && block.path.length > 0 ? block.path : "file";
  if (typeof block.diff === "string" && block.diff.length > 0) {
    return block.diff;
  }
  const lines: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];
  if (typeof block.oldText === "string" && block.oldText.length > 0) {
    for (const line of block.oldText.split("\n")) lines.push(`- ${line}`);
  }
  if (typeof block.newText === "string" && block.newText.length > 0) {
    for (const line of block.newText.split("\n")) lines.push(`+ ${line}`);
  }
  return lines.join("\n");
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      const piece = extractTextFromContent(item);
      if (piece.length > 0) parts.push(piece);
    }
    return parts.join("\n");
  }
  if (!isRecord(content)) return "";
  if (content.type === "text" && typeof content.text === "string") return content.text;
  if (content.type === "thinking") {
    if (typeof content.thinking === "string") return content.thinking;
    if (typeof content.text === "string") return content.text;
  }
  if (content.type === "diff") return formatDiffBlock(content);
  if (content.type === "content" && "content" in content) return extractTextFromContent(content.content);
  if (typeof content.text === "string") return content.text;
  if (typeof content.thinking === "string") return content.thinking;
  return "";
}

function extractRawOutputText(rawOutput: unknown): string {
  if (typeof rawOutput === "string") return rawOutput;
  if (rawOutput === undefined || rawOutput === null) return "";
  const text = extractTextFromContent(rawOutput);
  if (text.length > 0) return text;
  try {
    return JSON.stringify(rawOutput);
  } catch {
    return String(rawOutput);
  }
}

interface ParsedUsageUpdate {
  modelKey: string;
  /** Context window occupancy (`used`) when reported by ACP `usage_update`. */
  contextUsed: number | null;
  /** Context window capacity (`size`) when reported by ACP `usage_update`. */
  contextSize: number | null;
  /** Explicit token total (`totalTokens` / `inputTokens + outputTokens`) when reported. */
  explicitTokens: number | null;
  /** Cumulative session cost (`cost.amount` / `cost`) when reported. */
  cumulativeCost: number | null;
}

function parseUsageUpdatePayload(raw: unknown, fallbackModelKey: string): ParsedUsageUpdate | null {
  if (!isRecord(raw)) return null;
  const inputTokens =
    typeof raw.inputTokens === "number" ? raw.inputTokens : typeof raw.input_tokens === "number" ? raw.input_tokens : null;
  const outputTokens =
    typeof raw.outputTokens === "number" ? raw.outputTokens : typeof raw.output_tokens === "number" ? raw.output_tokens : null;
  const explicitTokens =
    typeof raw.totalTokens === "number"
      ? raw.totalTokens
      : typeof raw.total_tokens === "number"
        ? raw.total_tokens
        : inputTokens !== null || outputTokens !== null
          ? (inputTokens ?? 0) + (outputTokens ?? 0)
          : null;
  const contextUsed = typeof raw.used === "number" ? raw.used : null;
  const contextSize = typeof raw.size === "number" ? raw.size : null;
  let cumulativeCost: number | null = null;
  if (typeof raw.cost === "number") {
    cumulativeCost = raw.cost;
  } else if (isRecord(raw.cost)) {
    if (typeof raw.cost.amount === "number") cumulativeCost = raw.cost.amount;
    else if (typeof raw.cost.total === "number") cumulativeCost = raw.cost.total;
  }
  if (contextUsed === null && contextSize === null && explicitTokens === null && cumulativeCost === null) return null;
  const modelKey =
    typeof raw.model === "string" && raw.model.trim().length > 0
      ? raw.model.trim()
      : typeof raw.modelId === "string" && raw.modelId.trim().length > 0
        ? raw.modelId.trim()
        : fallbackModelKey;
  return { modelKey, contextUsed, contextSize, explicitTokens, cumulativeCost };
}

function normalizeModelList(rawModels: unknown): { id: string; name: string }[] {
  if (!Array.isArray(rawModels)) return [];
  const models: { id: string; name: string }[] = [];
  for (const item of rawModels) {
    if (typeof item === "string" && item.trim().length > 0) {
      models.push({ id: item.trim(), name: item.trim() });
    } else if (isRecord(item)) {
      const rawId = typeof item.id === "string" ? item.id : typeof item.modelId === "string" ? item.modelId : "";
      if (rawId.trim().length === 0) continue;
      const id = rawId.trim();
      const name = typeof item.name === "string" && item.name.trim().length > 0 ? item.name.trim() : id;
      models.push({ id, name });
    }
  }
  return models;
}

function splitProviderAndModel(rawValue: string, fallbackProvider: string): { providerId: string; id: string } {
  const trimmed = rawValue.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    return { providerId: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
  }
  return { providerId: fallbackProvider, id: trimmed };
}

function parseSessionConfigOptions(sessionResult: unknown): ParsedConfigOption[] {
  if (!isRecord(sessionResult) || !Array.isArray(sessionResult.configOptions)) return [];
  const parsed: ParsedConfigOption[] = [];
  for (const raw of sessionResult.configOptions) {
    if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.trim().length === 0) continue;
    const choices: ParsedConfigOptionChoice[] = [];
    if (Array.isArray(raw.options)) {
      for (const opt of raw.options) {
        if (!isRecord(opt)) continue;
        if (Array.isArray(opt.options)) {
          const groupName =
            typeof opt.group === "string" && opt.group.trim().length > 0
              ? opt.group.trim()
              : typeof opt.name === "string" && opt.name.trim().length > 0
                ? opt.name.trim()
                : undefined;
          for (const grouped of opt.options) {
            if (!isRecord(grouped) || typeof grouped.value !== "string" || grouped.value.trim().length === 0) continue;
            const value = grouped.value.trim();
            const name = typeof grouped.name === "string" && grouped.name.trim().length > 0 ? grouped.name.trim() : value;
            choices.push({ value, name, ...(groupName === undefined ? {} : { group: groupName }) });
          }
        } else if (typeof opt.value === "string" && opt.value.trim().length > 0) {
          const value = opt.value.trim();
          const name = typeof opt.name === "string" && opt.name.trim().length > 0 ? opt.name.trim() : value;
          choices.push({ value, name });
        }
      }
    }
    parsed.push({
      id: raw.id.trim(),
      ...(typeof raw.category === "string" ? { category: raw.category.trim() } : {}),
      ...(typeof raw.currentValue === "string" ? { currentValue: raw.currentValue.trim() } : {}),
      choices,
    });
  }
  return parsed;
}

/** Validate an ACP `initialize` result payload and extract agent capabilities. */
export function validateInitializeResult(result: unknown): InitializeValidationResult {
  if (!isRecord(result)) {
    throw new Error("ACP initialize response must be a JSON object.");
  }
  if (result.protocolVersion !== ACP_PROTOCOL_VERSION) {
    throw new Error(
      `Unsupported ACP protocolVersion: expected ${ACP_PROTOCOL_VERSION}, received ${JSON.stringify(result.protocolVersion)}.`,
    );
  }
  const defaultProvider =
    isRecord(result.agentInfo) && typeof result.agentInfo.name === "string" && result.agentInfo.name.trim().length > 0
      ? result.agentInfo.name.trim()
      : "acp";
  const agentTitle =
    isRecord(result.agentInfo) && typeof result.agentInfo.title === "string" && result.agentInfo.title.trim().length > 0
      ? result.agentInfo.title.trim()
      : defaultProvider;
  const agentCaps = isRecord(result.agentCapabilities) ? result.agentCapabilities : {};
  const mcpCaps = isRecord(agentCaps.mcpCapabilities) ? agentCaps.mcpCapabilities : {};
  return {
    protocolVersion: ACP_PROTOCOL_VERSION,
    defaultProvider,
    agentTitle,
    supportsHttpMcp: mcpCaps.http === true,
    supportsLoadSession: agentCaps.loadSession === true,
  };
}

/** Validate an ACP `session/new` result payload and return its non-empty sessionId. */
export function validateSessionNewResult(result: unknown): { sessionId: string } {
  if (!isRecord(result) || typeof result.sessionId !== "string" || result.sessionId.trim().length === 0) {
    throw new Error("ACP session/new response did not include a valid non-empty sessionId.");
  }
  return { sessionId: result.sessionId.trim() };
}

/** Extract ProviderModels[] from an ACP `initialize` result and/or standard `session/new` response. */
export function parseAcpProviders(initResult: unknown, sessionResult?: unknown): ProviderModels[] {
  const byProvider = new Map<string, Map<string, string>>();
  const addModel = (providerId: string, id: string, name: string): void => {
    const cleanProvider = providerId.trim();
    const cleanId = id.trim();
    if (!cleanProvider || !cleanId) return;
    let bucket = byProvider.get(cleanProvider);
    if (bucket === undefined) {
      bucket = new Map<string, string>();
      byProvider.set(cleanProvider, bucket);
    }
    bucket.set(cleanId, name.trim() || cleanId);
  };

  const defaultProvider =
    isRecord(initResult) &&
    isRecord(initResult.agentInfo) &&
    typeof initResult.agentInfo.name === "string" &&
    initResult.agentInfo.name.trim().length > 0
      ? initResult.agentInfo.name.trim()
      : "acp";

  const configOptions = parseSessionConfigOptions(sessionResult);
  const modelConfig =
    configOptions.find((opt) => opt.category === "model") ?? configOptions.find((opt) => opt.id === "model");
  if (modelConfig !== undefined) {
    for (const choice of modelConfig.choices) {
      const { providerId, id } = splitProviderAndModel(choice.value, choice.group ?? defaultProvider);
      addModel(providerId, id, choice.name);
    }
  }

  if (isRecord(sessionResult) && isRecord(sessionResult.models) && Array.isArray(sessionResult.models.availableModels)) {
    for (const model of normalizeModelList(sessionResult.models.availableModels)) {
      const { providerId, id } = splitProviderAndModel(model.id, defaultProvider);
      addModel(providerId, id, model.name);
    }
  }

  if (isRecord(initResult)) {
    const ingestProvidersArray = (arr: unknown): void => {
      if (!Array.isArray(arr)) return;
      for (const entry of arr) {
        if (!isRecord(entry)) continue;
        const providerId =
          typeof entry.providerId === "string"
            ? entry.providerId
            : typeof entry.id === "string"
              ? entry.id
              : typeof entry.name === "string"
                ? entry.name
                : "";
        if (!providerId) continue;
        for (const model of normalizeModelList(entry.models)) {
          addModel(providerId, model.id, model.name);
        }
      }
    };
    ingestProvidersArray(initResult.providers);
    if (isRecord(initResult.agentCapabilities)) ingestProvidersArray(initResult.agentCapabilities.providers);
    if (isRecord(initResult.capabilities)) ingestProvidersArray(initResult.capabilities.providers);

    if (Array.isArray(initResult.models)) {
      for (const entry of initResult.models) {
        if (typeof entry === "string") {
          const { providerId, id } = splitProviderAndModel(entry, defaultProvider);
          addModel(providerId, id, id);
        } else if (isRecord(entry) && typeof entry.id === "string") {
          const providerId =
            typeof entry.providerId === "string"
              ? entry.providerId
              : typeof entry.provider === "string"
                ? entry.provider
                : splitProviderAndModel(entry.id, defaultProvider).providerId;
          const id =
            typeof entry.providerId === "string" || typeof entry.provider === "string"
              ? entry.id
              : splitProviderAndModel(entry.id, defaultProvider).id;
          const name = typeof entry.name === "string" ? entry.name : id;
          addModel(providerId, id, name);
        }
      }
    }
  }

  return [...byProvider.entries()].map(([providerId, models]) => ({
    providerId,
    models: [...models.entries()].map(([id, name]) => ({ id, name })),
  }));
}

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ESRCH";
  }
}

function sendSignalToPgid(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") {
      // Best-effort signal delivery.
    }
  }
}

async function waitForPgidGone(pgid: number, timeoutMs: number, child?: ChildProcessWithoutNullStreams): Promise<boolean> {
  const isGone = (): boolean => {
    if (child !== undefined && child.exitCode === null && child.signalCode === null) return false;
    return !isProcessGroupAlive(pgid);
  };
  if (isGone()) return true;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (gone: boolean): void => {
      if (settled) return;
      settled = true;
      child?.off("exit", check);
      child?.off("close", check);
      if (pollTimer !== undefined) clearInterval(pollTimer);
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      resolve(gone);
    };

    const check = (): void => {
      if (isGone()) finish(true);
    };

    child?.on("exit", check);
    child?.on("close", check);
    pollTimer = setInterval(check, GROUP_POLL_INTERVAL_MS);
    pollTimer.unref?.();
    deadlineTimer = setTimeout(() => finish(isGone()), Math.max(10, timeoutMs));
    deadlineTimer.unref?.();
  });
}

async function terminateProcessGroupByPgid(
  pgid: number,
  timeoutMs: number,
  child?: ChildProcessWithoutNullStreams,
): Promise<boolean> {
  const leaderAlive = child !== undefined && child.exitCode === null && child.signalCode === null;
  if (!leaderAlive && !isProcessGroupAlive(pgid)) return true;
  sendSignalToPgid(pgid, "SIGTERM");
  const graceful = await waitForPgidGone(pgid, timeoutMs, child);
  if (graceful) return true;
  sendSignalToPgid(pgid, "SIGKILL");
  return waitForPgidGone(pgid, 1000, child);
}

async function terminateProcessGroup(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  const pgid = process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0 ? child.pid : null;
  if (pgid !== null) {
    return terminateProcessGroupByPgid(pgid, timeoutMs, child);
  }
  if (child.exitCode !== null || child.signalCode !== null) return true;
  try {
    child.kill("SIGTERM");
  } catch {
    return true;
  }
  const waitExit = (ms: number): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(true);
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (ok: boolean) => {
        child.off("exit", onExit);
        if (timer !== undefined) clearTimeout(timer);
        resolve(ok);
      };
      const onExit = () => done(true);
      child.once("exit", onExit);
      timer = setTimeout(() => done(child.exitCode !== null || child.signalCode !== null), Math.max(10, ms));
      timer.unref?.();
    });
  if (await waitExit(timeoutMs)) return true;
  try {
    child.kill("SIGKILL");
  } catch {
    return true;
  }
  return waitExit(1000);
}

function isAllowedLoopbackOrigin(originHeader: string | undefined): boolean {
  if (originHeader === undefined || originHeader.trim().length === 0) return true;
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1" || parsed.hostname === "[::1]";
  } catch {
    return false;
  }
}

/** NDJSON JSON-RPC 2.0 client over a sandboxed child process's stdio streams. */
class AcpRpcClient {
  readonly child: ChildProcessWithoutNullStreams;
  readonly pgid: number | null;
  readonly #pending = new Map<number, PendingRpc>();
  #nextId = 1;
  #stdoutBuffer = "";
  #stderrTail = "";
  #closed = false;

  constructor(
    argv: readonly string[],
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      onNotification?: (method: string, params: unknown) => void;
      onRequest?: (id: string | number, method: string, params: unknown) => unknown | Promise<unknown>;
      onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
      onReport?: (message: string) => void;
    },
  ) {
    const [executable, ...args] = argv;
    if (!executable) {
      throw new Error("AcpRpcClient requires a non-empty command.");
    }
    this.child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.pgid = process.platform !== "win32" && typeof this.child.pid === "number" && this.child.pid > 0 ? this.child.pid : null;

    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");

    this.child.stdout.on("data", (chunk: string) => {
      this.#stdoutBuffer += chunk;
      let newlineIdx = this.#stdoutBuffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = this.#stdoutBuffer.slice(0, newlineIdx).replace(/\r$/, "").trim();
        this.#stdoutBuffer = this.#stdoutBuffer.slice(newlineIdx + 1);
        newlineIdx = this.#stdoutBuffer.indexOf("\n");
        if (line.length === 0) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          options.onReport?.(`ACP non-JSON stdout line ignored: ${line.slice(0, 200)}`);
          continue;
        }
        if (!isRecord(parsed)) continue;
        const hasId = typeof parsed.id === "number" || typeof parsed.id === "string";
        const hasMethod = typeof parsed.method === "string";
        if (hasId && !hasMethod) {
          const pending = this.#pending.get(Number(parsed.id));
          if (pending === undefined) continue;
          this.#pending.delete(Number(parsed.id));
          if (pending.timer !== undefined) clearTimeout(pending.timer);
          if (isRecord(parsed.error)) {
            const msg = typeof parsed.error.message === "string" ? parsed.error.message : "ACP RPC error";
            const code = typeof parsed.error.code === "number" ? parsed.error.code : -32000;
            pending.reject(new Error(`ACP RPC error (${code}): ${msg}`));
          } else {
            pending.resolve(parsed.result);
          }
        } else if (hasId && hasMethod) {
          const id = parsed.id as string | number;
          const method = parsed.method as string;
          const params = parsed.params;
          Promise.resolve()
            .then(() =>
              options.onRequest !== undefined
                ? options.onRequest(id, method, params)
                : Promise.reject(new Error(`Method not found: ${method}`)),
            )
            .then(
              (result) => this.respond(id, result),
              (error: unknown) =>
                this.respondError(id, -32601, error instanceof Error ? error.message : String(error)),
            );
        } else if (hasMethod) {
          try {
            options.onNotification?.(parsed.method as string, parsed.params);
          } catch (error) {
            options.onReport?.(`ACP notification handler failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    });

    this.child.stderr.on("data", (chunk: string) => {
      this.#stderrTail += chunk;
      if (this.#stderrTail.length > MAX_STDERR_BYTES) {
        this.#stderrTail = this.#stderrTail.slice(this.#stderrTail.length - MAX_STDERR_BYTES);
      }
    });

    this.child.stdin.on("error", () => {
      // Handled by exit/error listeners.
    });

    const handleTermination = (reason: string, code: number | null, signal: NodeJS.Signals | null) => {
      if (this.#closed) return;
      this.#closed = true;
      const detail = this.#stderrTail.trim();
      const suffix = detail.length > 0 ? ` (stderr: ${detail})` : "";
      const err = new Error(`${reason}${suffix}`);
      for (const pending of this.#pending.values()) {
        if (pending.timer !== undefined) clearTimeout(pending.timer);
        pending.reject(err);
      }
      this.#pending.clear();
      options.onExit?.(code, signal);
    };

    this.child.on("error", (error) => {
      handleTermination(`ACP process failed to start: ${error.message}`, null, null);
    });

    this.child.on("exit", (code, signal) => {
      handleTermination(`ACP process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`, code, signal);
    });
  }

  get alive(): boolean {
    return !this.#closed && this.child.exitCode === null && this.child.signalCode === null;
  }

  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
    if (!this.alive) {
      return Promise.reject(new Error(`ACP process is not running (cannot call ${method}).`));
    }
    const id = this.#nextId++;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.#pending.delete(id);
          reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        timer.unref?.();
      }
      this.#pending.set(id, { resolve, reject, ...(timer === undefined ? {} : { timer }) });
      this.#writeLine(payload);
    });
  }

  notify(method: string, params?: unknown): void {
    if (!this.alive) return;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    this.#writeLine(payload);
  }

  respond(id: string | number, result: unknown): void {
    if (!this.alive) return;
    this.#writeLine({ jsonrpc: "2.0", id, result });
  }

  respondError(id: string | number, code: number, message: string): void {
    if (!this.alive) return;
    this.#writeLine({ jsonrpc: "2.0", id, error: { code, message } });
  }

  #writeLine(payload: Record<string, unknown>): void {
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Pipe error is handled by process exit/error listeners.
    }
  }

  /** Synchronously settle all pending RPC promises and close stdin independently of OS process cleanup. */
  abortPending(reason = "ACP process terminated."): void {
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.#pending.clear();
    try {
      this.child.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
  }

  async terminate(shutdownTimeoutMs: number): Promise<boolean> {
    this.abortPending("ACP process terminated.");
    return terminateProcessGroup(this.child, shutdownTimeoutMs);
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function readHttpBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("MCP request body exceeds limit."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function rowToThreadMessage(row: AcpMessageRow): ThreadMessage {
  let toolCalls: ThreadToolCall[] | undefined;
  if (row.tool_calls_json !== null) {
    try {
      const parsed = JSON.parse(row.tool_calls_json);
      if (Array.isArray(parsed) && parsed.length > 0) {
        toolCalls = parsed as ThreadToolCall[];
      }
    } catch {
      // Ignore malformed stored JSON.
    }
  }
  return {
    id: String(row.seq),
    role: row.role,
    text: row.text,
    ...(row.thinking !== null && row.thinking.length > 0 ? { thinking: row.thinking } : {}),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(row.tool_call_id !== null ? { toolCallId: row.tool_call_id } : {}),
    ...(row.tool_name !== null ? { toolName: row.tool_name } : {}),
    ...(row.role === "toolResult" ? { isError: row.is_error !== 0 } : {}),
    ...(row.stop_reason !== null ? { stopReason: row.stop_reason } : {}),
    timestamp: row.timestamp,
  };
}

function parseStoredActiveTools(raw: string): ThreadToolCall[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ThreadToolCall[]) : [];
  } catch {
    return [];
  }
}

function liveToolsToThreadToolCalls(tools: Map<string, LiveToolEntry>): ThreadToolCall[] {
  const active: ThreadToolCall[] = [];
  for (const tool of tools.values()) {
    if (tool.status === "done" || tool.status === "error") continue;
    const output = tool.outputParts.join("\n");
    active.push({
      callId: tool.callId,
      name: tool.name,
      ...(tool.arguments !== undefined ? { arguments: tool.arguments } : {}),
      status: tool.status,
      ...(output.length > 0 ? { output } : {}),
    });
  }
  return active;
}

export class AcpThreadsHost implements ThreadsHost, AgentsHost, ProvidersHost {
  readonly #db: SqlDatabase;
  readonly #command: string;
  readonly #args: readonly string[];
  readonly #protectedDir: string;
  readonly #staticEnv: Record<string, string>;
  readonly #now: () => number;
  readonly #cancelTimeoutMs: number;
  readonly #shutdownTimeoutMs: number;
  readonly #requestTimeoutMs: number;
  readonly #onReport: ((message: string) => void) | undefined;

  readonly #tools = new Map<string, AgentTool>();
  readonly #heldThreads = new Map<string, Set<string>>();
  readonly #idleListeners = new Set<(threadId: string) => void | Promise<void>>();
  readonly #pendingIdle = new Set<Promise<void>>();
  readonly #runtimes = new Map<string, ThreadRuntime>();
  readonly #liveClients = new Set<AcpRpcClient>();
  /** Per-spawn process group tracking deduplicated across leader exit, retirement, and shutdown to avoid PGID reuse. */
  readonly #trackedGroupsByThread = new Map<string, Set<TrackedProcessGroup>>();
  readonly #allTrackedGroups = new Set<TrackedProcessGroup>();
  readonly #clientGroups = new WeakMap<AcpRpcClient, TrackedProcessGroup>();
  readonly #activeTurns = new Map<string, ActiveTurnState>();
  readonly #drainPromises = new Map<string, Promise<void>>();
  readonly #subscribers = new Map<string, Set<ThreadSubscriber>>();
  readonly #threadSubscriptions = new Set<() => void>();

  #mcpServer: Server | null = null;
  #mcpPort: number | null = null;
  #mcpStartPromise: Promise<number> | null = null;
  readonly #mcpSockets = new Set<Socket>();
  #threadEnv: ((threadId: string) => Record<string, string> | undefined) | undefined;
  #threadProtectedPaths: ((threadId: string) => ProtectedPathRuleSet[] | undefined) | undefined;
  #cachedProviders: ProviderModels[] | null = null;
  #resumed: boolean;
  #closed = false;

  private constructor(db: SqlDatabase, options: AcpThreadsOptions) {
    this.#db = db;
    this.#command = options.command;
    this.#args = [...(options.args ?? [])];
    this.#protectedDir = canonicalOrResolve(options.protectedDir ?? dirname(options.path));
    this.#staticEnv = { ...(options.env ?? {}) };
    this.#now = options.now ?? Date.now;
    this.#threadEnv = options.threadEnv;
    this.#cancelTimeoutMs = options.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS;
    this.#shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#onReport = options.onReport;
    this.#resumed = options.autoResume ?? true;
  }

  static async open(options: AcpThreadsOptions): Promise<AcpThreadsHost> {
    if (!options.command || options.command.trim().length === 0) {
      throw new Error("AcpThreadsHost requires a non-empty ACP command.");
    }
    const db = openDatabase(options.path);
    migrate(db, ACP_MIGRATIONS);
    const host = new AcpThreadsHost(db, options);
    host.#recoverInterruptedState();
    if (host.#resumed) {
      host.resume();
    }
    return host;
  }

  /**
   * Recover durable state left by a previous daemon crash or shutdown:
   * 1. Flush any persisted streaming draft (text, thinking, in-progress tool calls) into acp_messages
   *    (`stopReason: "interrupted"`) so visible streamed output is preserved across restarts.
   * 2. Reset any in-flight `running` queue rows back to `queued` so admitted prompts replay on resume.
   */
  #recoverInterruptedState(): void {
    const now = this.#now();
    this.#db.transaction(() => {
      const drafts = this.#db
        .prepare(
          `SELECT id, streaming_text, streaming_thinking, active_tools_json
           FROM acp_threads
           WHERE streaming_text != '' OR streaming_thinking != '' OR active_tools_json != '[]'`,
        )
        .all() as { id: string; streaming_text: string; streaming_thinking: string; active_tools_json: string }[];
      for (const draft of drafts) {
        const tools = parseStoredActiveTools(draft.active_tools_json);
        if (draft.streaming_text.length > 0 || draft.streaming_thinking.length > 0 || tools.length > 0) {
          this.#insertMessage(draft.id, {
            role: "assistant",
            text: draft.streaming_text,
            ...(draft.streaming_thinking.length > 0 ? { thinking: draft.streaming_thinking } : {}),
            ...(tools.length > 0 ? { toolCalls: tools } : {}),
            stopReason: "interrupted",
            timestamp: now,
          });
        }
        this.#db
          .prepare(
            `UPDATE acp_threads
             SET streaming_text = '', streaming_thinking = '', active_tools_json = '[]', updated_at = ?
             WHERE id = ?`,
          )
          .run(now, draft.id);
      }
      this.#db.prepare("UPDATE acp_queue SET state = 'queued' WHERE state != 'queued'").run();
    })();
  }

  setThreadEnv(resolver: (threadId: string) => Record<string, string> | undefined): void {
    this.#threadEnv = resolver;
  }

  setThreadProtectedPaths(resolver: (threadId: string) => ProtectedPathRuleSet[] | undefined): void {
    this.#threadProtectedPaths = resolver;
  }

  resume(): void {
    if (this.#closed) return;
    this.#resumed = true;
    const rows = this.#db
      .prepare("SELECT DISTINCT thread_id FROM acp_queue ORDER BY seq ASC")
      .all() as { thread_id: string }[];
    for (const row of rows) {
      if (!this.#heldThreads.has(row.thread_id)) {
        this.#ensureDrain(row.thread_id);
      }
    }
  }

  hold(threadId: string, reason = "default"): void {
    let reasons = this.#heldThreads.get(threadId);
    if (reasons === undefined) {
      reasons = new Set<string>();
      this.#heldThreads.set(threadId, reasons);
    }
    reasons.add(reason);
  }

  isHeld(threadId: string): boolean {
    return this.#heldThreads.has(threadId);
  }

  unhold(threadId: string, reason = "default"): void {
    const reasons = this.#heldThreads.get(threadId);
    if (reasons === undefined) return;
    reasons.delete(reason);
    if (reasons.size > 0) return;
    this.#heldThreads.delete(threadId);
    if (this.#resumed && !this.#closed) {
      this.#ensureDrain(threadId);
    }
  }

  unholdReason(reason: string): void {
    for (const [threadId, reasons] of [...this.#heldThreads.entries()]) {
      if (!reasons.delete(reason)) continue;
      if (reasons.size === 0) {
        this.#heldThreads.delete(threadId);
        if (this.#resumed && !this.#closed) {
          this.#ensureDrain(threadId);
        }
      }
    }
  }

  // ── AgentsHost ────────────────────────────────────────────────────────────────────────────────────────────────

  registerTool(tool: AgentTool): void {
    if (this.#tools.has(tool.name)) throw new Error(`The tool ${tool.name} is registered twice.`);
    this.#tools.set(tool.name, tool);
  }

  toolsFor(role: string): string[] {
    return [...this.#tools.values()].filter((tool) => tool.roles.includes(role)).map((tool) => tool.name);
  }

  // ── ThreadsHost ───────────────────────────────────────────────────────────────────────────────────────────────

  async create(spec: ThreadSpec): Promise<string> {
    if (this.#closed) throw new Error("AcpThreadsHost is closed.");
    const now = this.#now();
    return this.#db.transaction(() => {
      if (spec.creationKey !== undefined) {
        const existing = this.#db
          .prepare("SELECT id FROM acp_threads WHERE creation_key = ?")
          .get(spec.creationKey) as { id: string } | undefined;
        if (existing !== undefined) return existing.id;
      }
      const id = `acp_${randomUUID()}`;
      this.#db
        .prepare(
          `INSERT INTO acp_threads (
            id, creation_key, role, title, provider_id, model, reasoning_level, permission_mode,
            cwd, instructions, acp_session_id, retired, turns, last_failure,
            streaming_text, streaming_thinking, active_tools_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, NULL, '', '', '[]', ?, ?)`,
        )
        .run(
          id,
          spec.creationKey ?? null,
          spec.role,
          spec.title,
          spec.model.providerId,
          spec.model.model,
          spec.reasoningLevel ?? null,
          spec.permissionMode ?? null,
          spec.cwd,
          spec.instructions,
          now,
          now,
        );
      return id;
    })();
  }

  onThreadIdle(listener: (threadId: string) => void | Promise<void>): () => void {
    this.#idleListeners.add(listener);
    return () => this.#idleListeners.delete(listener);
  }

  async send(threadId: string, text: string, options: { requestId?: string; mode?: "queue" | "steer" } = {}): Promise<void> {
    if (this.#closed) throw new Error("AcpThreadsHost is closed.");
    const now = this.#now();
    const admitted = this.#db.transaction((): boolean => {
      const thread = this.#getThreadRow(threadId);
      if (thread === null) throw new Error(`There is no thread ${threadId}.`);
      if (options.requestId !== undefined) {
        const seen = this.#db
          .prepare("SELECT 1 FROM acp_requests WHERE thread_id = ? AND request_id = ?")
          .get(threadId, options.requestId);
        if (seen !== undefined) return false;
      }
      if (thread.retired !== 0) {
        throw new RetiredThreadError(threadId);
      }
      if (options.requestId !== undefined) {
        this.#db
          .prepare("INSERT INTO acp_requests (thread_id, request_id, created_at) VALUES (?, ?, ?)")
          .run(threadId, options.requestId, now);
      }
      this.#db
        .prepare("INSERT INTO acp_queue (thread_id, request_id, text, mode, state, created_at) VALUES (?, ?, ?, ?, 'queued', ?)")
        .run(threadId, options.requestId ?? null, text, options.mode ?? "queue", now);
      this.#db.prepare("UPDATE acp_threads SET updated_at = ? WHERE id = ?").run(now, threadId);
      return true;
    })();
    if (!admitted) return;
    this.#notifyThread(threadId, []);
    if (this.#resumed && !this.#heldThreads.has(threadId)) {
      this.#ensureDrain(threadId);
    }
  }

  async status(threadId: string): Promise<ThreadStatus | null> {
    const row = this.#getThreadRow(threadId);
    if (row === null) return null;
    const live = this.#buildLiveState(threadId, row);
    return {
      threadId,
      state: live.state,
      queued: live.queued,
      activeTools: live.activeTools.filter((tool) => tool.status !== "done").map((tool) => tool.name),
      lastFailure: live.lastFailure,
    };
  }

  async config(threadId: string): Promise<ThreadConfig | null> {
    const row = this.#getThreadRow(threadId);
    if (row === null) return null;
    return {
      providerId: row.provider_id,
      model: row.model,
      reasoningLevel: row.reasoning_level,
      permissionMode: row.permission_mode,
    };
  }

  async usage(threadId: string): Promise<ThreadUsage | null> {
    const row = this.#getThreadRow(threadId);
    if (row === null) return null;
    return this.#readUsageSync(threadId);
  }

  async readThreadTranscript(threadId: string, options: ReadThreadTranscriptOptions = {}): Promise<ThreadTranscript | null> {
    return this.#readTranscriptSync(threadId, options);
  }

  async subscribeThread(
    threadId: string,
    onUpdate: (update: ThreadTranscriptUpdate) => void,
    options: ReadThreadTranscriptOptions = {},
  ): Promise<ThreadSubscriptionHandle | null> {
    if (this.#closed) return null;
    const snapshot = this.#readTranscriptSync(threadId, options);
    if (snapshot === null) return null;

    const subscriber: ThreadSubscriber = {
      onUpdate,
      lastLiveKey: JSON.stringify(snapshot.live),
      lastUsageKey: JSON.stringify(snapshot.usage),
    };
    let bucket = this.#subscribers.get(threadId);
    if (bucket === undefined) {
      bucket = new Set<ThreadSubscriber>();
      this.#subscribers.set(threadId, bucket);
    }
    bucket.add(subscriber);

    let active = true;
    const unsubscribe = (): void => {
      if (!active) return;
      active = false;
      this.#threadSubscriptions.delete(unsubscribe);
      const current = this.#subscribers.get(threadId);
      if (current !== undefined) {
        current.delete(subscriber);
        if (current.size === 0) this.#subscribers.delete(threadId);
      }
    };
    this.#threadSubscriptions.add(unsubscribe);
    return { snapshot, unsubscribe };
  }

  async stop(threadId: string): Promise<void> {
    const row = this.#getThreadRow(threadId);
    if (row === null) throw new Error(`There is no thread ${threadId}.`);
    // Withdraw all queued and in-flight prompts atomically.
    this.#db.prepare("DELETE FROM acp_queue WHERE thread_id = ?").run(threadId);
    const activeTurn = this.#activeTurns.get(threadId);
    const runtime = this.#runtimes.get(threadId);
    const drain = this.#drainPromises.get(threadId);

    if (activeTurn !== undefined) {
      activeTurn.cancelled = true;
    }

    let cleanupFailed = false;
    if (runtime !== undefined && runtime.client.alive && runtime.sessionId !== null && activeTurn !== undefined) {
      // Abort only this turn's signal so cooperative cancellation does not poison future turns on the same runtime.
      activeTurn.abortController.abort();
      runtime.client.notify("session/cancel", { sessionId: runtime.sessionId });
      if (drain !== undefined) {
        let cancelTimer: ReturnType<typeof setTimeout> | undefined;
        const settled = await Promise.race([
          drain.then(() => true),
          new Promise<boolean>((resolve) => {
            cancelTimer = setTimeout(() => resolve(false), Math.max(10, this.#cancelTimeoutMs));
            cancelTimer.unref?.();
          }),
        ]);
        if (cancelTimer !== undefined) clearTimeout(cancelTimer);
        if (!settled) {
          if (!(await this.#terminateThreadRuntime(threadId))) {
            cleanupFailed = true;
          }
        }
      }
    } else if (runtime !== undefined || this.#trackedGroupsByThread.has(threadId)) {
      // Child is idle, still in initialize/session/new setup, or leader exited leaving descendants.
      if (!(await this.#terminateThreadRuntime(threadId))) {
        cleanupFailed = true;
      }
    }

    const remainingDrain = this.#drainPromises.get(threadId);
    if (remainingDrain !== undefined) {
      await remainingDrain;
    }
    this.#notifyThread(threadId, []);
    if (cleanupFailed) {
      throw new Error(`Failed to terminate ACP process group for thread ${threadId} after SIGKILL.`);
    }
  }

  async stopIfIdle(threadId: string): Promise<StopIfIdleResult> {
    const result = this.#db.transaction((): StopIfIdleResult => {
      const row = this.#getThreadRow(threadId);
      if (row === null) return "gone";
      if (this.#activeTurns.has(threadId) || this.#drainPromises.has(threadId)) return "active";
      if (this.#totalQueueCount(threadId) > 0) return "active";
      this.#db.prepare("UPDATE acp_threads SET retired = 1, updated_at = ? WHERE id = ?").run(this.#now(), threadId);
      return "stopped";
    })();
    if (result === "stopped") {
      const cleaned = await this.#terminateThreadRuntime(threadId);
      if (!cleaned) {
        throw new Error(`Failed to terminate ACP process group for thread ${threadId} after SIGKILL.`);
      }
    }
    return result;
  }

  async waitForThreadIdle(threadId: string): Promise<void> {
    for (;;) {
      const drain = this.#drainPromises.get(threadId);
      if (drain !== undefined) {
        await drain;
        continue;
      }
      if (this.#closed || this.#heldThreads.has(threadId) || !this.#resumed) return;
      if (this.#totalQueueCount(threadId) === 0) return;
      this.#ensureDrain(threadId);
    }
  }

  async waitForIdle(): Promise<void> {
    for (;;) {
      const activeDrains = [...this.#drainPromises.entries()]
        .filter(([threadId]) => !this.#heldThreads.has(threadId))
        .map(([, promise]) => promise);
      if (activeDrains.length > 0) {
        await Promise.allSettled(activeDrains);
        continue;
      }
      if (!this.#closed && this.#resumed) {
        const queuedRows = this.#db
          .prepare("SELECT DISTINCT thread_id FROM acp_queue")
          .all() as { thread_id: string }[];
        const runnable = queuedRows.map((r) => r.thread_id).filter((id) => !this.#heldThreads.has(id));
        if (runnable.length > 0) {
          for (const id of runnable) this.#ensureDrain(id);
          continue;
        }
      }
      if (this.#pendingIdle.size > 0) {
        await Promise.allSettled([...this.#pendingIdle]);
        continue;
      }
      return;
    }
  }

  // ── ProvidersHost ─────────────────────────────────────────────────────────────────────────────────────────────

  async list(): Promise<ProviderModels[]> {
    if (this.#cachedProviders !== null) {
      return this.#cachedProviders;
    }
    if (this.#closed) return [];
    const env = sanitizedChildEnv(process.env, this.#staticEnv);
    const argv = this.#sandboxedCommand([]);
    const client = this.#spawnClient(argv, {
      cwd: process.cwd(),
      env,
    });
    try {
      const initResult = await client.request(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientInfo: { name: "pi-factory", version: "0.1.0" },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        },
        this.#requestTimeoutMs,
      );
      const { defaultProvider, agentTitle } = validateInitializeResult(initResult);
      let providers = parseAcpProviders(initResult);
      if (providers.length === 0 && !this.#closed) {
        const sessionResult = await client.request(
          "session/new",
          { cwd: process.cwd(), mcpServers: [] },
          this.#requestTimeoutMs,
        );
        validateSessionNewResult(sessionResult);
        providers = parseAcpProviders(initResult, sessionResult);
      }
      if (providers.length === 0) {
        providers = [{ providerId: defaultProvider, models: [{ id: "default", name: agentTitle }] }];
      }
      this.#cachedProviders = providers;
      return this.#cachedProviders;
    } finally {
      await this.#terminateClient(client);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const unsubscribe of [...this.#threadSubscriptions]) unsubscribe();
    this.#threadSubscriptions.clear();
    this.#subscribers.clear();
    this.#heldThreads.clear();

    for (const turn of this.#activeTurns.values()) {
      turn.abortController.abort();
    }
    for (const runtime of this.#runtimes.values()) {
      runtime.abortController.abort();
    }
    this.#runtimes.clear();

    // Terminate every tracked client AND every tracked process group (including descendants of self-exited leaders).
    let cleanupFailed = false;
    try {
      const clientResults = await Promise.allSettled([...this.#liveClients].map((client) => this.#terminateClient(client)));
      if (clientResults.some((r) => r.status === "rejected" || !r.value)) cleanupFailed = true;
      const groupResults = await Promise.allSettled([...this.#allTrackedGroups].map((group) => this.#cleanupTrackedGroup(group)));
      if (groupResults.some((r) => r.status === "rejected" || !r.value)) cleanupFailed = true;
      this.#trackedGroupsByThread.clear();

      await Promise.allSettled([...this.#drainPromises.values()]);
      await Promise.allSettled([...this.#pendingIdle]);
    } finally {
      await this.#closeMcpServer();
      this.#db.close();
    }
    if (cleanupFailed) {
      throw new Error("Failed to terminate one or more ACP process groups during shutdown.");
    }
  }

  // ── Loopback Streamable HTTP MCP tool bridge (role-scoped Factory tools) ─────────────────────────────────────

  async #ensureMcpServer(): Promise<number> {
    if (this.#mcpPort !== null) return this.#mcpPort;
    if (this.#mcpStartPromise !== null) return this.#mcpStartPromise;
    this.#mcpStartPromise = new Promise<number>((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.#handleMcpHttpRequest(req, res).catch((error) => {
          this.#onReport?.(`MCP bridge request failed: ${error instanceof Error ? error.message : String(error)}`);
          if (!res.headersSent) {
            res.statusCode = 500;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ error: "Internal server error" }));
          } else {
            res.end();
          }
        });
      });
      server.on("connection", (socket) => {
        this.#mcpSockets.add(socket);
        socket.once("close", () => this.#mcpSockets.delete(socket));
      });
      server.once("error", (error) => {
        this.#mcpStartPromise = null;
        reject(error);
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address() as AddressInfo;
        this.#mcpServer = server;
        this.#mcpPort = address.port;
        resolve(address.port);
      });
    });
    return this.#mcpStartPromise;
  }

  async #closeMcpServer(): Promise<void> {
    const server = this.#mcpServer;
    this.#mcpServer = null;
    this.#mcpPort = null;
    this.#mcpStartPromise = null;
    if (server === null) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(forceCloseTimer);
        clearTimeout(deadlineTimer);
        resolve();
      };
      server.close(() => finish());
      server.closeIdleConnections?.();
      const forceCloseTimer = setTimeout(() => {
        server.closeAllConnections?.();
        for (const socket of [...this.#mcpSockets]) {
          socket.destroy();
        }
      }, Math.min(250, Math.max(20, this.#shutdownTimeoutMs)));
      forceCloseTimer.unref?.();
      const deadlineTimer = setTimeout(() => finish(), Math.max(50, this.#shutdownTimeoutMs));
      deadlineTimer.unref?.();
    });
    this.#mcpSockets.clear();
  }

  #authorizeMcpRequest(
    threadId: string,
    authHeader: string,
  ): { ok: true; row: AcpThreadRow; runtime: ThreadRuntime } | { ok: false; status: number; error: string } {
    if (this.#closed) return { ok: false, status: 503, error: "Host closed" };
    const runtime = this.#runtimes.get(threadId);
    const providedSecret = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
    if (
      runtime === undefined ||
      runtime.mcpSecret === null ||
      providedSecret.length === 0 ||
      !constantTimeEquals(providedSecret, runtime.mcpSecret)
    ) {
      return { ok: false, status: 401, error: "Unauthorized" };
    }
    const row = this.#getThreadRow(threadId);
    if (row === null || row.retired !== 0) {
      return { ok: false, status: 403, error: "Thread unavailable or retired" };
    }
    return { ok: true, row, runtime };
  }

  async #handleMcpHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const writeJson = (status: number, body: unknown, extraHeaders?: Record<string, string>): void => {
      if (res.headersSent) return;
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      if (extraHeaders !== undefined) {
        for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
      }
      res.end(JSON.stringify(body));
    };

    if (!isAllowedLoopbackOrigin(req.headers.origin)) {
      writeJson(403, { error: "Forbidden origin" });
      return;
    }

    if (this.#closed) {
      writeJson(503, { error: "Host closed" });
      return;
    }

    const rawUrl = req.url ?? "";
    if (!rawUrl.startsWith("/mcp/")) {
      writeJson(404, { error: "Not found" });
      return;
    }

    let threadId: string;
    try {
      threadId = decodeURIComponent(rawUrl.slice("/mcp/".length).split("?")[0] ?? "");
    } catch {
      writeJson(400, { error: "Invalid request path" });
      return;
    }
    if (threadId.length === 0) {
      writeJson(404, { error: "Not found" });
      return;
    }

    if (req.method !== "POST") {
      // MCP Streamable HTTP: return 405 Method Not Allowed when GET SSE stream is not offered.
      writeJson(405, { error: "Method Not Allowed" }, { Allow: "POST" });
      return;
    }

    const authHeader = req.headers.authorization ?? "";
    const preAuth = this.#authorizeMcpRequest(threadId, authHeader);
    if (!preAuth.ok) {
      writeJson(preAuth.status, { error: preAuth.error });
      return;
    }
    // Bind incoming requests to the turn active on arrival so a request cannot cross into a later turn.
    const arrivedTurn = this.#activeTurns.get(threadId);

    let payload: unknown;
    try {
      const rawBody = await readHttpBody(req, MAX_MCP_BODY_BYTES);
      payload = JSON.parse(rawBody);
    } catch {
      writeJson(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (!isRecord(payload) || typeof payload.method !== "string") {
      writeJson(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }

    // Recheck ownership, closed state, token, and retirement synchronously AFTER awaiting body read.
    const auth = this.#authorizeMcpRequest(threadId, authHeader);
    if (!auth.ok) {
      writeJson(auth.status, { error: auth.error });
      return;
    }
    const { row, runtime } = auth;

    const id = typeof payload.id === "number" || typeof payload.id === "string" ? payload.id : null;
    const method = payload.method;
    const params = isRecord(payload.params) ? payload.params : {};

    if (method === "notifications/initialized" || id === null) {
      res.statusCode = 202;
      res.end();
      return;
    }

    if (method === "initialize") {
      writeJson(200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "pi-factory", version: "0.1.0" },
        },
      });
      return;
    }

    if (method === "tools/list") {
      const roleTools = [...this.#tools.values()]
        .filter((tool) => tool.roles.includes(row.role))
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.parameters,
        }));
      writeJson(200, { jsonrpc: "2.0", id, result: { tools: roleTools } });
      return;
    }

    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      const tool = this.#tools.get(toolName);
      if (tool === undefined || !tool.roles.includes(row.role)) {
        writeJson(200, {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Tool "${toolName}" is not available for role "${row.role}".` },
        });
        return;
      }
      const currentTurn = this.#activeTurns.get(threadId);
      if (
        arrivedTurn === undefined ||
        currentTurn !== arrivedTurn ||
        arrivedTurn.cancelled ||
        arrivedTurn.abortController.signal.aborted
      ) {
        writeJson(409, { error: "Turn ended or was cancelled before tool execution" });
        return;
      }
      try {
        const toolSignal = AbortSignal.any([runtime.abortController.signal, arrivedTurn.abortController.signal]);
        const result = await tool.execute(params.arguments ?? {}, {
          threadId,
          signal: toolSignal,
        });
        writeJson(200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: result.text }],
            isError: result.isError,
          },
        });
      } catch (error) {
        writeJson(200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
            isError: true,
          },
        });
      }
      return;
    }

    writeJson(200, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }

  // ── Internal turn runner & ACP session management ─────────────────────────────────────────────────────────────

  #sandboxedCommand(protectedRuleSets: readonly ProtectedPathRuleSet[]): readonly string[] {
    const protectedWritePaths: string[] = [];
    for (const set of protectedRuleSets) {
      const paths = set.paths.filter((p) => p.trim() !== "");
      if (paths.length === 0) continue;
      const resolved = resolveProtectedWriteSubpaths(set.root, paths);
      if (resolved === null) {
        throw new SandboxUnavailableError(
          "Blocked ACP execution: protected-paths contains a glob pattern that cannot be enforced by the OS shell sandbox.",
        );
      }
      protectedWritePaths.push(...resolved);
    }
    return buildSandboxedCommand([this.#command, ...this.#args], {
      protectedDirs: [this.#protectedDir],
      protectedWritePaths,
    });
  }

  #spawnClient(
    argv: readonly string[],
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      threadId?: string;
      onNotification?: (method: string, params: unknown) => void;
      onRequest?: (id: string | number, method: string, params: unknown) => unknown | Promise<unknown>;
      onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
    },
  ): AcpRpcClient {
    let trackedGroup: TrackedProcessGroup | undefined;
    const client = new AcpRpcClient(argv, {
      ...options,
      onExit: (code, signal) => {
        this.#liveClients.delete(client);
        // Check and clean up the process group immediately on leader exit so empty PGIDs are never retained for OS reuse.
        if (trackedGroup !== undefined) {
          void this.#cleanupTrackedGroup(trackedGroup);
        }
        options.onExit?.(code, signal);
      },
      onReport: this.#onReport,
    });
    this.#liveClients.add(client);
    if (client.pgid !== null) {
      trackedGroup = {
        pgid: client.pgid,
        ...(options.threadId === undefined ? {} : { threadId: options.threadId }),
        cleanupPromise: null,
        state: "active",
      };
      this.#clientGroups.set(client, trackedGroup);
      this.#allTrackedGroups.add(trackedGroup);
      if (options.threadId !== undefined) {
        let groups = this.#trackedGroupsByThread.get(options.threadId);
        if (groups === undefined) {
          groups = new Set<TrackedProcessGroup>();
          this.#trackedGroupsByThread.set(options.threadId, groups);
        }
        groups.add(trackedGroup);
      }
    }
    return client;
  }

  #untrackGroup(group: TrackedProcessGroup): void {
    this.#allTrackedGroups.delete(group);
    if (group.threadId !== undefined) {
      const groups = this.#trackedGroupsByThread.get(group.threadId);
      groups?.delete(group);
      if (groups !== undefined && groups.size === 0) this.#trackedGroupsByThread.delete(group.threadId);
    }
  }

  async #cleanupTrackedGroup(group: TrackedProcessGroup, child?: ChildProcessWithoutNullStreams): Promise<boolean> {
    if (group.state === "gone") return true;
    if (group.state === "failed") return false;
    if (group.cleanupPromise !== null) return group.cleanupPromise;
    group.cleanupPromise = (async () => {
      const gone = await terminateProcessGroupByPgid(group.pgid, this.#shutdownTimeoutMs, child);
      if (gone) {
        group.state = "gone";
        this.#untrackGroup(group);
      } else {
        // Mark permanently failed and untrack so no future call can signal an OS-reused PGID.
        group.state = "failed";
        this.#untrackGroup(group);
        this.#onReport?.(`ACP process group ${group.pgid} remained alive after SIGKILL.`);
      }
      return gone;
    })();
    return group.cleanupPromise;
  }

  async #terminateClient(client: AcpRpcClient): Promise<boolean> {
    this.#liveClients.delete(client);
    // Always reject pending RPC promises immediately, independent of OS process-group cleanup.
    client.abortPending("ACP process terminated.");
    const group = this.#clientGroups.get(client);
    if (group !== undefined) {
      return this.#cleanupTrackedGroup(group, client.child);
    }
    return client.terminate(this.#shutdownTimeoutMs);
  }

  #ensureDrain(threadId: string): void {
    if (this.#closed || !this.#resumed || this.#heldThreads.has(threadId)) return;
    if (this.#drainPromises.has(threadId)) return;
    let ranAtLeastOneTurn = false;
    const work = this.#drainThread(threadId, () => {
      ranAtLeastOneTurn = true;
    }).finally(() => {
      // Remove from #drainPromises BEFORE rechecking for queued work or invoking idle listeners.
      if (this.#drainPromises.get(threadId) === work) {
        this.#drainPromises.delete(threadId);
      }
      if (!this.#closed && this.#resumed && !this.#heldThreads.has(threadId) && this.#queuedCount(threadId) > 0) {
        this.#ensureDrain(threadId);
        return;
      }
      if (ranAtLeastOneTurn && !this.#closed && !this.#heldThreads.has(threadId) && this.#totalQueueCount(threadId) === 0) {
        this.#emitThreadIdle(threadId);
      }
    });
    this.#drainPromises.set(threadId, work);
  }

  async #drainThread(threadId: string, onTurnStarted: () => void): Promise<void> {
    while (!this.#closed && this.#resumed && !this.#heldThreads.has(threadId)) {
      const next = this.#claimNext(threadId);
      if (next === null) break;
      onTurnStarted();
      await this.#runTurn(threadId, next);
    }
  }

  #claimNext(threadId: string): AcpQueueRow | null {
    return this.#db.transaction((): AcpQueueRow | null => {
      const next = this.#db
        .prepare(
          `SELECT seq, thread_id, request_id, text, mode, state, user_message_seq, created_at
           FROM acp_queue
           WHERE thread_id = ? AND state = 'queued'
           ORDER BY seq ASC LIMIT 1`,
        )
        .get(threadId) as AcpQueueRow | undefined;
      if (next === undefined) return null;
      this.#db.prepare("UPDATE acp_queue SET state = 'running' WHERE seq = ?").run(next.seq);
      return { ...next, state: "running" };
    })();
  }

  async #buildMcpServersForThread(
    threadId: string,
    supportsHttpMcp: boolean,
  ): Promise<{ mcpServers: Record<string, unknown>[]; mcpSecret: string | null }> {
    if (this.#tools.size === 0) return { mcpServers: [], mcpSecret: null };
    const port = await this.#ensureMcpServer();
    const mcpSecret = randomBytes(24).toString("hex");
    const url = `http://127.0.0.1:${port}/mcp/${encodeURIComponent(threadId)}`;
    if (supportsHttpMcp) {
      return {
        mcpSecret,
        mcpServers: [
          {
            type: "http",
            name: "pi-factory",
            url,
            headers: [{ name: "Authorization", value: `Bearer ${mcpSecret}` }],
          },
        ],
      };
    }
    // Standard ACP guarantees stdio MCP transport for agents that do not advertise mcpCapabilities.http.
    return {
      mcpSecret,
      mcpServers: [
        {
          name: "pi-factory",
          command: process.execPath,
          args: ["--input-type=module", "-e", STDIO_MCP_RELAY_SCRIPT],
          env: [
            { name: "PI_FACTORY_MCP_URL", value: url },
            { name: "PI_FACTORY_MCP_TOKEN", value: mcpSecret },
          ],
        },
      ],
    };
  }

  async #ensureRuntime(threadId: string, row: AcpThreadRow, turnState: ActiveTurnState): Promise<ThreadRuntime> {
    const existing = this.#runtimes.get(threadId);
    if (existing !== undefined && existing.client.alive && existing.sessionId !== null) {
      return existing;
    }

    const dynamicEnv = this.#threadEnv?.(threadId) ?? {};
    const protectedRules = this.#threadProtectedPaths?.(threadId) ?? [];
    const mergedExtra: Record<string, string> = {
      ...this.#staticEnv,
      ...dynamicEnv,
      PI_FACTORY_ROLE: row.role,
    };
    const childEnv = sanitizedChildEnv(process.env, mergedExtra);
    const argv = this.#sandboxedCommand(protectedRules);

    const client = this.#spawnClient(argv, {
      cwd: row.cwd,
      env: childEnv,
      threadId,
      onNotification: (method, params) => this.#handleNotification(threadId, method, params),
      onRequest: (_id, method, params) => this.#handleAgentRequest(method, params),
      onExit: () => {
        const current = this.#runtimes.get(threadId);
        if (current?.client === client) {
          current.abortController.abort();
          this.#runtimes.delete(threadId);
        }
      },
    });

    // Track runtime immediately on spawn so stop() and close() can terminate it during initialize/session/new.
    const runtime: ThreadRuntime = {
      client,
      sessionId: null,
      instructionsDelivered: false,
      mcpSecret: null,
      abortController: new AbortController(),
      sessionUsage: new Map(),
    };
    this.#runtimes.set(threadId, runtime);

    try {
      const initResult = await client.request(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientInfo: { name: "pi-factory", version: "0.1.0" },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        },
        this.#requestTimeoutMs,
      );
      const initInfo = validateInitializeResult(initResult);

      if (this.#closed || turnState.cancelled) {
        throw new Error("ACP session setup cancelled.");
      }

      const { mcpServers, mcpSecret } = await this.#buildMcpServersForThread(threadId, initInfo.supportsHttpMcp);
      runtime.mcpSecret = mcpSecret;

      if (this.#closed || turnState.cancelled) {
        throw new Error("ACP session setup cancelled.");
      }

      let sessionResult: unknown = null;
      let loadedExistingSession = false;
      if (initInfo.supportsLoadSession && row.acp_session_id !== null) {
        try {
          sessionResult = await client.request(
            "session/load",
            {
              sessionId: row.acp_session_id,
              cwd: row.cwd,
              mcpServers,
            },
            this.#requestTimeoutMs,
          );
          runtime.sessionId = row.acp_session_id;
          // Restore durable instruction delivery and cumulative session cost baselines for this loaded session.
          runtime.instructionsDelivered = row.instructions_delivered !== 0;
          this.#hydrateSessionUsage(runtime, row.session_usage_json);
          loadedExistingSession = true;
        } catch (error) {
          this.#onReport?.(
            `ACP session/load failed for thread ${threadId}; falling back to session/new: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      if (!loadedExistingSession) {
        sessionResult = await client.request(
          "session/new",
          {
            cwd: row.cwd,
            mcpServers,
            _meta: {
              threadId,
              role: row.role,
              title: row.title,
              model: { providerId: row.provider_id, model: row.model },
              ...(row.reasoning_level === null ? {} : { reasoningLevel: row.reasoning_level }),
              ...(row.permission_mode === null ? {} : { permissionMode: row.permission_mode }),
            },
          },
          this.#requestTimeoutMs,
        );
        const { sessionId } = validateSessionNewResult(sessionResult);
        runtime.sessionId = sessionId;
        runtime.instructionsDelivered = false;
        runtime.sessionUsage.clear();
      }

      if (this.#cachedProviders === null) {
        const providers = parseAcpProviders(initResult, sessionResult);
        if (providers.length > 0) this.#cachedProviders = providers;
      }

      if (this.#closed || turnState.cancelled) {
        throw new Error("ACP session setup cancelled.");
      }

      await this.#applySessionConfigSelection(client, runtime.sessionId!, row, sessionResult);

      if (this.#closed || turnState.cancelled) {
        throw new Error("ACP session setup cancelled.");
      }

      if (!loadedExistingSession) {
        this.#db
          .prepare(
            `UPDATE acp_threads
             SET acp_session_id = ?, instructions_delivered = 0, session_usage_json = '{}', updated_at = ?
             WHERE id = ?`,
          )
          .run(runtime.sessionId, this.#now(), threadId);
      }

      return runtime;
    } catch (error) {
      if (this.#runtimes.get(threadId) === runtime) {
        this.#runtimes.delete(threadId);
      }
      runtime.abortController.abort();
      await this.#terminateClient(client);
      throw error;
    }
  }

  async #applySessionConfigSelection(
    client: AcpRpcClient,
    sessionId: string,
    row: AcpThreadRow,
    sessionResult: unknown,
  ): Promise<void> {
    let configOptions = parseSessionConfigOptions(sessionResult);
    const modelOption =
      configOptions.find((opt) => opt.category === "model") ?? configOptions.find((opt) => opt.id === "model");
    const qualifiedModel = `${row.provider_id}/${row.model}`;

    if (modelOption !== undefined && modelOption.choices.length > 0) {
      const match =
        modelOption.choices.find((c) => c.value === qualifiedModel) ??
        modelOption.choices.find((c) => c.value === row.model) ??
        modelOption.choices.find((c) => c.value.endsWith(`/${row.model}`));
      if (match === undefined) {
        const available = modelOption.choices.map((c) => c.value).join(", ");
        throw new Error(
          `Requested model "${qualifiedModel}" is not available in ACP session configOptions (available: ${available}).`,
        );
      }
      if (match.value !== modelOption.currentValue) {
        const setResp = await client.request(
          "session/set_config_option",
          { sessionId, configId: modelOption.id, value: match.value },
          this.#requestTimeoutMs,
        );
        const updatedOptions = parseSessionConfigOptions(setResp);
        const updatedModel =
          updatedOptions.find((opt) => opt.id === modelOption.id) ??
          updatedOptions.find((opt) => opt.category === "model");
        if (updatedModel === undefined || updatedModel.currentValue !== match.value) {
          throw new Error(
            `ACP agent did not confirm requested model "${match.value}" in session/set_config_option response (currentValue is ${JSON.stringify(updatedModel?.currentValue ?? null)}).`,
          );
        }
        configOptions = updatedOptions;
      }
    } else if (isRecord(sessionResult) && isRecord(sessionResult.models) && Array.isArray(sessionResult.models.availableModels)) {
      const available = normalizeModelList(sessionResult.models.availableModels);
      if (available.length > 0) {
        const match =
          available.find((m) => m.id === qualifiedModel) ??
          available.find((m) => m.id === row.model) ??
          available.find((m) => m.id.endsWith(`/${row.model}`));
        if (match === undefined) {
          throw new Error(
            `Requested model "${qualifiedModel}" is not available in ACP session models (available: ${available.map((m) => m.id).join(", ")}).`,
          );
        }
        const currentModelId = typeof sessionResult.models.currentModelId === "string" ? sessionResult.models.currentModelId : undefined;
        if (match.id !== currentModelId) {
          await client.request("session/set_model", { sessionId, modelId: match.id }, this.#requestTimeoutMs);
        }
      }
    }

    if (row.reasoning_level !== null) {
      const thoughtOption =
        configOptions.find((opt) => opt.category === "thought_level") ??
        configOptions.find((opt) => opt.id === "thought_level" || opt.id === "reasoning");
      if (thoughtOption !== undefined && thoughtOption.choices.length > 0) {
        const match = thoughtOption.choices.find((c) => c.value === row.reasoning_level);
        if (match === undefined) {
          throw new Error(
            `Requested reasoningLevel "${row.reasoning_level}" is not available in ACP session configOptions (available: ${thoughtOption.choices.map((c) => c.value).join(", ")}).`,
          );
        }
        if (match.value !== thoughtOption.currentValue) {
          const setResp = await client.request(
            "session/set_config_option",
            { sessionId, configId: thoughtOption.id, value: match.value },
            this.#requestTimeoutMs,
          );
          const updatedOptions = parseSessionConfigOptions(setResp);
          const updatedThought =
            updatedOptions.find((opt) => opt.id === thoughtOption.id) ??
            updatedOptions.find((opt) => opt.category === "thought_level");
          if (updatedThought === undefined || updatedThought.currentValue !== match.value) {
            throw new Error(
              `ACP agent did not confirm requested reasoningLevel "${match.value}" in session/set_config_option response (currentValue is ${JSON.stringify(updatedThought?.currentValue ?? null)}).`,
            );
          }
        }
      }
    }
  }

  #buildPriorContextSummary(threadId: string, beforeSeq: number | null): string | null {
    const rows = (
      beforeSeq === null
        ? this.#db
            .prepare(
              `SELECT seq, thread_id, role, text, thinking, tool_calls_json, tool_call_id, tool_name, is_error, stop_reason, timestamp
               FROM acp_messages
               WHERE thread_id = ?
               ORDER BY seq DESC
               LIMIT ?`,
            )
            .all(threadId, MAX_RECOVERY_CONTEXT_MESSAGES)
        : this.#db
            .prepare(
              `SELECT seq, thread_id, role, text, thinking, tool_calls_json, tool_call_id, tool_name, is_error, stop_reason, timestamp
               FROM acp_messages
               WHERE thread_id = ? AND seq < ?
               ORDER BY seq DESC
               LIMIT ?`,
            )
            .all(threadId, beforeSeq, MAX_RECOVERY_CONTEXT_MESSAGES)
    ) as AcpMessageRow[];
    if (rows.length === 0) return null;
    const header =
      "[Prior Conversation Context (restored into a new ACP session after restart; do not repeat already-completed side effects)]";
    // Fill from newest to oldest so an oversized older message never drops newer replies.
    const selectedNewestFirst: string[] = [];
    let totalChars = header.length;
    for (const msg of rows) {
      const label = msg.role === "toolResult" ? `toolResult(${msg.tool_name ?? "tool"})` : msg.role;
      const body = msg.text.trim();
      if (body.length === 0) continue;
      const prefix = `${label}: `;
      const remaining = MAX_RECOVERY_CONTEXT_CHARS - totalChars - 1;
      if (remaining <= prefix.length + 16) break;
      let line = `${prefix}${body}`;
      if (line.length > remaining) {
        line = `${line.slice(0, Math.max(prefix.length, remaining - 14))}...[truncated]`;
      }
      selectedNewestFirst.push(line);
      totalChars += line.length + 1;
    }
    if (selectedNewestFirst.length === 0) return null;
    return [header, ...selectedNewestFirst.reverse()].join("\n");
  }

  async #runTurn(threadId: string, item: AcpQueueRow): Promise<void> {
    const row = this.#getThreadRow(threadId);
    if (row === null) return;

    const turnState: ActiveTurnState = {
      streamingText: "",
      streamingThinking: "",
      tools: new Map<string, LiveToolEntry>(),
      abortController: new AbortController(),
      promptTokensRecorded: false,
      sessionCostRecorded: false,
      cancelled: false,
    };
    this.#activeTurns.set(threadId, turnState);

    let currentUserSeq = item.user_message_seq;
    const initialAppended: ThreadMessage[] = [];
    this.#db.transaction(() => {
      const now = this.#now();
      if (currentUserSeq === null) {
        const userMessage = this.#insertMessage(threadId, {
          role: "user",
          text: item.text,
          timestamp: now,
        });
        currentUserSeq = Number(userMessage.id);
        this.#db.prepare("UPDATE acp_queue SET user_message_seq = ? WHERE seq = ?").run(currentUserSeq, item.seq);
        this.#db
          .prepare("UPDATE acp_threads SET turns = turns + 1, last_failure = NULL, updated_at = ? WHERE id = ?")
          .run(now, threadId);
        initialAppended.push(userMessage);
      } else {
        this.#db.prepare("UPDATE acp_threads SET last_failure = NULL, updated_at = ? WHERE id = ?").run(now, threadId);
      }
    })();
    this.#notifyThread(threadId, initialAppended);

    try {
      const runtime = await this.#ensureRuntime(threadId, row, turnState);
      if (this.#closed || turnState.cancelled || runtime.sessionId === null) {
        throw new Error("ACP turn cancelled before prompt.");
      }

      const promptBlocks: { type: "text"; text: string }[] = [];
      let deliveredInstructionsThisTurn = false;
      if (!runtime.instructionsDelivered) {
        if (row.instructions.trim().length > 0 || row.title.trim().length > 0) {
          const header = `[Factory Role: ${row.role}]\n# ${row.title}\n\n${row.instructions}`.trim();
          promptBlocks.push({ type: "text", text: header });
        }
        const priorContext = this.#buildPriorContextSummary(threadId, currentUserSeq);
        if (priorContext !== null) {
          promptBlocks.push({ type: "text", text: priorContext });
        }
        deliveredInstructionsThisTurn = true;
      }
      promptBlocks.push({ type: "text", text: item.text });

      const promptResult = await runtime.client.request("session/prompt", {
        sessionId: runtime.sessionId,
        prompt: promptBlocks,
      });

      if (this.#closed) {
        this.#activeTurns.delete(threadId);
        return;
      }
      if (deliveredInstructionsThisTurn) {
        runtime.instructionsDelivered = true;
      }

      const stopReason =
        isRecord(promptResult) && typeof promptResult.stopReason === "string"
          ? promptResult.stopReason
          : turnState.cancelled
            ? "cancelled"
            : "end_turn";

      const appended = this.#db.transaction((): ThreadMessage[] => {
        if (deliveredInstructionsThisTurn) {
          this.#db
            .prepare("UPDATE acp_threads SET instructions_delivered = 1, updated_at = ? WHERE id = ?")
            .run(this.#now(), threadId);
        }
        if (isRecord(promptResult) && "usage" in promptResult) {
          const parsed = parseUsageUpdatePayload(promptResult.usage, `${row.provider_id}/${row.model}`);
          if (parsed !== null) {
            this.#applySessionUsageLocked(threadId, runtime, turnState, parsed);
          }
        }
        const flushed = this.#flushAssistantSegmentLocked(threadId, turnState, stopReason);
        this.#clearLiveDraftLocked(threadId);
        this.#db.prepare("DELETE FROM acp_queue WHERE seq = ?").run(item.seq);
        return flushed;
      })();

      this.#activeTurns.delete(threadId);
      this.#notifyThread(threadId, appended);
    } catch (error) {
      if (this.#closed) {
        // Leave acp_queue row and persisted streaming draft intact so restart recovers both.
        this.#activeTurns.delete(threadId);
        return;
      }
      const appended = this.#db.transaction((): ThreadMessage[] => {
        const flushed = this.#flushAssistantSegmentLocked(threadId, turnState, turnState.cancelled ? "cancelled" : "error");
        this.#clearLiveDraftLocked(threadId);
        if (!turnState.cancelled) {
          const reason = error instanceof Error ? error.message : String(error);
          this.#db
            .prepare("UPDATE acp_threads SET last_failure = ?, updated_at = ? WHERE id = ?")
            .run(reason, this.#now(), threadId);
        }
        this.#db.prepare("DELETE FROM acp_queue WHERE seq = ?").run(item.seq);
        return flushed;
      })();
      this.#activeTurns.delete(threadId);
      this.#notifyThread(threadId, appended);
    }
  }

  /**
   * Keep approval policy inside the configured ACP agent binary: the host never grants permission
   * approvals on behalf of the user.
   */
  #handleAgentRequest(method: string, _params: unknown): unknown {
    if (method === "session/request_permission") {
      return { outcome: { outcome: "cancelled" } };
    }
    throw new Error(`Method not found: ${method}`);
  }

  #handleNotification(threadId: string, method: string, params: unknown): void {
    if (this.#closed || method !== "session/update" || !isRecord(params)) return;
    const runtime = this.#runtimes.get(threadId);
    if (runtime === undefined || runtime.sessionId === null) return;
    if (typeof params.sessionId !== "string" || params.sessionId !== runtime.sessionId) {
      this.#onReport?.(`Ignored session/update with mismatched sessionId for thread ${threadId}.`);
      return;
    }

    const turnState = this.#activeTurns.get(threadId);
    if (turnState === undefined) return;
    const update = isRecord(params.update) ? params.update : params;
    const kind =
      typeof update.sessionUpdate === "string"
        ? update.sessionUpdate
        : typeof update.type === "string"
          ? update.type
          : "";

    if (kind === "agent_message_chunk" || kind === "assistant_message_chunk") {
      const chunk = extractTextFromContent(update.content ?? update.text);
      if (chunk.length > 0) {
        turnState.streamingText += chunk;
        this.#persistLiveDraft(threadId, turnState);
        this.#notifyThread(threadId, []);
      }
      return;
    }

    if (kind === "agent_thought_chunk" || kind === "thinking_chunk") {
      const chunk = extractTextFromContent(update.content ?? update.thinking ?? update.text);
      if (chunk.length > 0) {
        turnState.streamingThinking += chunk;
        this.#persistLiveDraft(threadId, turnState);
        this.#notifyThread(threadId, []);
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId =
        typeof update.toolCallId === "string" && update.toolCallId.length > 0
          ? update.toolCallId
          : typeof update.id === "string" && update.id.length > 0
            ? update.id
            : `tool_${randomUUID()}`;
      const existing = turnState.tools.get(callId);
      const name =
        typeof update.title === "string" && update.title.length > 0
          ? update.title
          : typeof update.name === "string" && update.name.length > 0
            ? update.name
            : existing?.name ?? (typeof update.kind === "string" ? update.kind : "tool");
      const rawArgs = isRecord(update.rawInput)
        ? update.rawInput
        : isRecord(update.arguments)
          ? update.arguments
          : existing?.arguments;
      const status = update.status !== undefined ? normalizeToolStatus(update.status) : existing?.status ?? "running";

      const outputParts = existing ? [...existing.outputParts] : [];
      const contentText = extractTextFromContent(update.content);
      const rawOutText = extractRawOutputText(update.rawOutput);
      const updatePiece = [contentText, rawOutText].filter((s) => s.length > 0).join("\n");
      if (updatePiece.length > 0 && outputParts.at(-1) !== updatePiece) {
        outputParts.push(updatePiece);
      }

      const entry: LiveToolEntry = {
        callId,
        name,
        ...(rawArgs !== undefined ? { arguments: rawArgs } : {}),
        status,
        outputParts,
        isError: status === "error",
        persistedResult: existing?.persistedResult ?? false,
      };
      turnState.tools.set(callId, entry);

      let appended: ThreadMessage[] = [];
      if ((status === "done" || status === "error") && !entry.persistedResult) {
        entry.persistedResult = true;
        const fullOutput = entry.outputParts.join("\n");
        const assistantToolCall: ThreadToolCall = {
          callId: entry.callId,
          name: entry.name,
          ...(entry.arguments !== undefined ? { arguments: entry.arguments } : {}),
          status: entry.status,
          ...(fullOutput.length > 0 ? { output: fullOutput } : {}),
          isError: entry.status === "error",
        };
        appended = this.#db.transaction((): ThreadMessage[] => {
          const now = this.#now();
          const assistantMsg = this.#insertMessage(threadId, {
            role: "assistant",
            text: turnState.streamingText,
            ...(turnState.streamingThinking.length > 0 ? { thinking: turnState.streamingThinking } : {}),
            toolCalls: [assistantToolCall],
            timestamp: now,
          });
          const resultMsg = this.#insertMessage(threadId, {
            role: "toolResult",
            text: fullOutput,
            toolCallId: entry.callId,
            toolName: entry.name,
            isError: entry.status === "error",
            timestamp: now,
          });
          turnState.streamingText = "";
          turnState.streamingThinking = "";
          this.#persistLiveDraftLocked(threadId, turnState);
          return [assistantMsg, resultMsg];
        })();
      } else {
        this.#persistLiveDraft(threadId, turnState);
      }

      this.#notifyThread(threadId, appended);
      return;
    }

    if (kind === "usage_update" || kind === "usage" || kind === "token_usage") {
      const row = this.#getThreadRow(threadId);
      if (row === null) return;
      const parsed = parseUsageUpdatePayload(update.usage ?? update, `${row.provider_id}/${row.model}`);
      if (parsed !== null) {
        this.#db.transaction(() => {
          this.#applySessionUsageLocked(threadId, runtime, turnState, parsed);
        })();
        this.#notifyThread(threadId, []);
      }
    }
  }

  #persistLiveDraft(threadId: string, turnState: ActiveTurnState): void {
    this.#db.transaction(() => {
      this.#persistLiveDraftLocked(threadId, turnState);
    })();
  }

  #persistLiveDraftLocked(threadId: string, turnState: ActiveTurnState): void {
    const activeTools = liveToolsToThreadToolCalls(turnState.tools);
    this.#db
      .prepare(
        `UPDATE acp_threads
         SET streaming_text = ?, streaming_thinking = ?, active_tools_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(turnState.streamingText, turnState.streamingThinking, JSON.stringify(activeTools), this.#now(), threadId);
  }

  #clearLiveDraftLocked(threadId: string): void {
    this.#db
      .prepare(
        `UPDATE acp_threads
         SET streaming_text = '', streaming_thinking = '', active_tools_json = '[]', updated_at = ?
         WHERE id = ?`,
      )
      .run(this.#now(), threadId);
  }

  #flushAssistantSegmentLocked(threadId: string, turnState: ActiveTurnState, stopReason?: string): ThreadMessage[] {
    const unpersistedTools: ThreadToolCall[] = [];
    for (const tool of turnState.tools.values()) {
      if (!tool.persistedResult) {
        const output = tool.outputParts.join("\n");
        unpersistedTools.push({
          callId: tool.callId,
          name: tool.name,
          ...(tool.arguments !== undefined ? { arguments: tool.arguments } : {}),
          status: tool.status,
          ...(output.length > 0 ? { output } : {}),
          ...(tool.isError !== undefined ? { isError: tool.isError } : {}),
        });
      }
    }
    if (
      turnState.streamingText.length === 0 &&
      turnState.streamingThinking.length === 0 &&
      unpersistedTools.length === 0
    ) {
      return [];
    }
    const msg = this.#insertMessage(threadId, {
      role: "assistant",
      text: turnState.streamingText,
      ...(turnState.streamingThinking.length > 0 ? { thinking: turnState.streamingThinking } : {}),
      ...(unpersistedTools.length > 0 ? { toolCalls: unpersistedTools } : {}),
      ...(stopReason !== undefined ? { stopReason } : {}),
      timestamp: this.#now(),
    });
    turnState.streamingText = "";
    turnState.streamingThinking = "";
    return [msg];
  }

  #insertMessage(
    threadId: string,
    msg: {
      role: "user" | "assistant" | "toolResult" | "system";
      text: string;
      thinking?: string;
      toolCalls?: ThreadToolCall[];
      toolCallId?: string;
      toolName?: string;
      isError?: boolean;
      stopReason?: string;
      timestamp: number;
    },
  ): ThreadMessage {
    const result = this.#db
      .prepare(
        `INSERT INTO acp_messages (
          thread_id, role, text, thinking, tool_calls_json, tool_call_id, tool_name, is_error, stop_reason, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        threadId,
        msg.role,
        msg.text,
        msg.thinking ?? null,
        msg.toolCalls !== undefined && msg.toolCalls.length > 0 ? JSON.stringify(msg.toolCalls) : null,
        msg.toolCallId ?? null,
        msg.toolName ?? null,
        msg.isError ? 1 : 0,
        msg.stopReason ?? null,
        msg.timestamp,
      );
    const id = String(result.lastInsertRowid);
    return {
      id,
      role: msg.role,
      text: msg.text,
      ...(msg.thinking !== undefined ? { thinking: msg.thinking } : {}),
      ...(msg.toolCalls !== undefined ? { toolCalls: msg.toolCalls } : {}),
      ...(msg.toolCallId !== undefined ? { toolCallId: msg.toolCallId } : {}),
      ...(msg.toolName !== undefined ? { toolName: msg.toolName } : {}),
      ...(msg.role === "toolResult" ? { isError: Boolean(msg.isError) } : {}),
      ...(msg.stopReason !== undefined ? { stopReason: msg.stopReason } : {}),
      timestamp: msg.timestamp,
    };
  }

  #applySessionUsageLocked(
    threadId: string,
    runtime: ThreadRuntime,
    turnState: ActiveTurnState,
    parsed: ParsedUsageUpdate,
  ): void {
    const tracker = runtime.sessionUsage.get(parsed.modelKey) ?? { lastContextUsed: 0, cumulativeCost: 0 };
    if (parsed.contextUsed !== null) {
      tracker.lastContextUsed = parsed.contextUsed;
    }
    if (parsed.contextSize !== null) {
      tracker.contextSize = parsed.contextSize;
    }
    let deltaTokens = 0;
    if (!turnState.promptTokensRecorded && parsed.explicitTokens !== null) {
      deltaTokens = Math.max(0, parsed.explicitTokens);
      turnState.promptTokensRecorded = true;
    }
    let deltaCost = 0;
    if (parsed.cumulativeCost !== null) {
      deltaCost = Math.max(0, parsed.cumulativeCost - tracker.cumulativeCost);
      tracker.cumulativeCost = Math.max(tracker.cumulativeCost, parsed.cumulativeCost);
      turnState.sessionCostRecorded = true;
    }
    runtime.sessionUsage.set(parsed.modelKey, tracker);
    if (deltaTokens > 0 || deltaCost > 0) {
      this.#recordUsageDelta(threadId, parsed.modelKey, deltaTokens, deltaCost);
    }
    this.#persistSessionUsageLocked(threadId, runtime);
  }

  #hydrateSessionUsage(runtime: ThreadRuntime, rawJson: string): void {
    runtime.sessionUsage.clear();
    try {
      const parsed = JSON.parse(rawJson);
      if (!isRecord(parsed)) return;
      for (const [modelKey, value] of Object.entries(parsed)) {
        if (!isRecord(value)) continue;
        const lastContextUsed = typeof value.lastContextUsed === "number" ? value.lastContextUsed : 0;
        const contextSize = typeof value.contextSize === "number" ? value.contextSize : undefined;
        const cumulativeCost = typeof value.cumulativeCost === "number" ? value.cumulativeCost : 0;
        runtime.sessionUsage.set(modelKey, {
          lastContextUsed,
          ...(contextSize === undefined ? {} : { contextSize }),
          cumulativeCost,
        });
      }
    } catch {
      // Ignore malformed persisted session usage baseline.
    }
  }

  #persistSessionUsageLocked(threadId: string, runtime: ThreadRuntime): void {
    const serialized: Record<string, SessionUsageTracker> = {};
    for (const [modelKey, tracker] of runtime.sessionUsage.entries()) {
      serialized[modelKey] = tracker;
    }
    this.#db
      .prepare("UPDATE acp_threads SET session_usage_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(serialized), this.#now(), threadId);
  }

  #recordUsageDelta(threadId: string, modelKey: string, deltaTokens: number, deltaCost: number): void {
    this.#db
      .prepare(
        `INSERT INTO acp_usage (thread_id, model_key, total_tokens, cost)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(thread_id, model_key) DO UPDATE SET
           total_tokens = total_tokens + excluded.total_tokens,
           cost = cost + excluded.cost`,
      )
      .run(threadId, modelKey, deltaTokens, deltaCost);
  }

  #getThreadRow(threadId: string): AcpThreadRow | null {
    const row = this.#db
      .prepare(
        `SELECT id, creation_key, role, title, provider_id, model, reasoning_level, permission_mode,
                cwd, instructions, acp_session_id, retired, turns, last_failure,
                streaming_text, streaming_thinking, active_tools_json,
                instructions_delivered, session_usage_json, created_at, updated_at
         FROM acp_threads WHERE id = ?`,
      )
      .get(threadId) as AcpThreadRow | undefined;
    return row ?? null;
  }

  #queuedCount(threadId: string): number {
    const row = this.#db
      .prepare("SELECT COUNT(*) AS count FROM acp_queue WHERE thread_id = ? AND state = 'queued'")
      .get(threadId) as { count: number };
    return row.count;
  }

  #totalQueueCount(threadId: string): number {
    const row = this.#db
      .prepare("SELECT COUNT(*) AS count FROM acp_queue WHERE thread_id = ?")
      .get(threadId) as { count: number };
    return row.count;
  }

  #buildLiveState(threadId: string, row: AcpThreadRow): ThreadLiveState {
    const turn = this.#activeTurns.get(threadId);
    const activeTools = turn !== undefined ? liveToolsToThreadToolCalls(turn.tools) : parseStoredActiveTools(row.active_tools_json);
    const streamingText = turn !== undefined ? turn.streamingText : row.streaming_text;
    const streamingThinking = turn !== undefined ? turn.streamingThinking : row.streaming_thinking;
    return {
      state: turn !== undefined ? "active" : "idle",
      queued: this.#queuedCount(threadId),
      turns: row.turns,
      ...(streamingText.length > 0 ? { streamingText } : {}),
      ...(streamingThinking.length > 0 ? { streamingThinking } : {}),
      activeTools,
      lastFailure: row.last_failure,
      retry: null,
    };
  }

  #readUsageSync(threadId: string): AcpThreadUsage | null {
    const rows = this.#db
      .prepare("SELECT model_key, total_tokens, cost FROM acp_usage WHERE thread_id = ? ORDER BY model_key ASC")
      .all(threadId) as AcpUsageRow[];
    const threadRow = this.#getThreadRow(threadId);
    let contextWindow: { used: number; size?: number } | undefined;
    if (threadRow !== null && threadRow.session_usage_json !== "{}") {
      try {
        const parsed = JSON.parse(threadRow.session_usage_json);
        if (isRecord(parsed)) {
          for (const value of Object.values(parsed)) {
            if (!isRecord(value)) continue;
            const used = typeof value.lastContextUsed === "number" ? value.lastContextUsed : 0;
            const size = typeof value.contextSize === "number" ? value.contextSize : undefined;
            if (used > 0 || size !== undefined) {
              contextWindow = { used, ...(size === undefined ? {} : { size }) };
            }
          }
        }
      } catch {
        // Ignore malformed persisted session usage.
      }
    }
    if (rows.length === 0 && contextWindow === undefined) return null;
    const byModel: ThreadUsage["byModel"] = {};
    let totalTokens = 0;
    let cost = 0;
    for (const row of rows) {
      byModel[row.model_key] = { totalTokens: row.total_tokens, cost: row.cost };
      totalTokens += row.total_tokens;
      cost += row.cost;
    }
    return {
      totalTokens,
      cost,
      byModel,
      ...(contextWindow === undefined ? {} : { contextWindow }),
    };
  }

  #readTranscriptSync(threadId: string, options: ReadThreadTranscriptOptions = {}): ThreadTranscript | null {
    const row = this.#getThreadRow(threadId);
    if (row === null) return null;
    const limit = Math.max(1, Math.min(options.limit ?? 50, 500));
    const rows = this.#db
      .prepare(
        `SELECT seq, thread_id, role, text, thinking, tool_calls_json, tool_call_id, tool_name, is_error, stop_reason, timestamp
         FROM acp_messages
         WHERE thread_id = ?
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(threadId, limit + 1) as AcpMessageRow[];
    const hasEarlier = rows.length > limit;
    const pageRows = (hasEarlier ? rows.slice(0, limit) : rows).reverse();
    const live = this.#buildLiveState(threadId, row);
    const messages = resolveToolCallStatuses(pageRows.map(rowToThreadMessage), live);
    return {
      threadId,
      providerId: row.provider_id,
      model: row.model,
      reasoningLevel: row.reasoning_level,
      permissionMode: row.permission_mode,
      messages,
      hasEarlier,
      live,
      usage: this.#readUsageSync(threadId),
    };
  }

  #notifyThread(threadId: string, appendedMessages: ThreadMessage[]): void {
    if (this.#closed) return;
    const bucket = this.#subscribers.get(threadId);
    if (bucket === undefined || bucket.size === 0) return;
    const row = this.#getThreadRow(threadId);
    if (row === null) return;
    const live = this.#buildLiveState(threadId, row);
    const usage = this.#readUsageSync(threadId);
    const resolvedAppended = resolveToolCallStatuses(appendedMessages, live);
    const liveKey = JSON.stringify(live);
    const usageKey = JSON.stringify(usage);
    for (const subscriber of [...bucket]) {
      if (this.#closed) return;
      if (resolvedAppended.length === 0 && liveKey === subscriber.lastLiveKey && usageKey === subscriber.lastUsageKey) {
        continue;
      }
      subscriber.lastLiveKey = liveKey;
      subscriber.lastUsageKey = usageKey;
      try {
        subscriber.onUpdate({
          threadId,
          appendedMessages: resolvedAppended,
          live,
          usage,
        });
      } catch {
        // Ignore subscriber callback errors.
      }
    }
  }

  #emitThreadIdle(threadId: string): void {
    if (this.#closed || this.#idleListeners.size === 0) return;
    const work = (async () => {
      for (const listener of [...this.#idleListeners]) {
        if (this.#closed) return;
        try {
          await listener(threadId);
        } catch {
          // Ignore listener errors.
        }
      }
    })();
    this.#pendingIdle.add(work);
    void work.finally(() => this.#pendingIdle.delete(work));
  }

  async #terminateThreadRuntime(threadId: string): Promise<boolean> {
    let allGone = true;
    const runtime = this.#runtimes.get(threadId);
    if (runtime !== undefined) {
      this.#runtimes.delete(threadId);
      runtime.abortController.abort();
      if (!(await this.#terminateClient(runtime.client))) {
        allGone = false;
      }
    }
    const remainingGroups = this.#trackedGroupsByThread.get(threadId);
    if (remainingGroups !== undefined && remainingGroups.size > 0) {
      const results = await Promise.all([...remainingGroups].map((group) => this.#cleanupTrackedGroup(group)));
      if (results.some((gone) => !gone)) {
        allGone = false;
      }
    }
    return allGone;
  }
}
