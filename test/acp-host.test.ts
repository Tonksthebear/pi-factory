// Deterministic Vitest suite for the pure-MIT ACP host adapter (src/host/acp.ts) and daemon/plugin host selection
// (src/host/daemon-host.ts, src/host/plugin-host.ts). Covers OS credential sandbox enforcement, standard ACP
// protocol validation, session configOptions discovery & dynamic post-switch updates, unavailable model rejection,
// role/task instruction delivery, HTTP & stdio MCP tool bridges (Streamable HTTP 2025-06-18, Origin, 405, 400),
// non-approving permission handling, sessionId filtering, append-only migration 0->1 upgrade, durable streaming &
// prompt recovery with session/load and prior-context fallback, diff preservation, post-compaction usage_update
// accounting, idle-listener re-enqueueing, setup-time stop/close, PGID cleanup after leader self-exit,
// env-driven PiPluginHost.open, strict argument parsing, and TypeScript AST isolation boundary verification.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { RetiredThreadError } from "../src/errors";
import { ACP_MIGRATIONS, AcpThreadsHost, type AcpThreadUsage } from "../src/host/acp";
import { tempRepo } from "./helpers";
import {
  openDaemonFactory,
  parseAcpArgs,
  PI_FACTORY_ACP_ARGS_ENV,
  PI_FACTORY_ACP_COMMAND_ENV,
  PI_FACTORY_HOST_MODE_ENV,
  resolveDaemonHostMode,
} from "../src/host/daemon-host";
import { PiPluginHost } from "../src/host/plugin-host";
import { migrate, openDatabase } from "../src/host/storage";
import type { ThreadTranscriptUpdate } from "../src/host/types";

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `pi-factory-acp-${prefix}-`));
  tempRoots.push(dir);
  return dir;
}

/**
 * Write a self-contained Node.js mock ACP JSON-RPC 2.0 stdio server script into `dir` (outside `dataDir`
 * so the OS Seatbelt sandbox denying `dataDir` still allows Node to load the mock script).
 */
function writeMockAcpScript(dir: string): string {
  const scriptPath = join(dir, "mock-acp-agent.mjs");
  const source = `
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logFile = process.env.MOCK_ACP_LOG || "";
const modeArgs = process.argv.slice(2);
const badProtocol = modeArgs.includes("--bad-protocol");
const missingSessionId = modeArgs.includes("--missing-session-id");
const hangInitialize = modeArgs.includes("--hang-initialize");
const completeInterruptPrompt = modeArgs.includes("--complete-interrupt");
const supportHttpMcp = modeArgs.includes("--http-mcp");
const supportLoadSession = modeArgs.includes("--load-session");
const rejectModelSwitch = modeArgs.includes("--reject-model-switch");
const emptySetConfig = modeArgs.includes("--empty-set-config");
const singleFamily = modeArgs.includes("--single-family");

function logEvent(event) {
  if (!logFile) return;
  appendFileSync(logFile, JSON.stringify({ ...event, pid: process.pid }) + "\\n", "utf8");
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

let sessionCounter = 0;
let pendingCancel = null;
let selectedModel = "anthropic/claude-sonnet-4-6";
let selectedThought = "low";
let sessionMcpServers = [];
const pendingClientRequests = new Map();
let clientReqId = 1000;

function requestClient(method, params) {
  const id = clientReqId++;
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

async function callHttpMcp(server, method, params, extraHeaders = {}) {
  const headers = { "content-type": "application/json", ...extraHeaders };
  for (const h of server.headers || []) {
    headers[h.name] = h.value;
  }
  const resp = await fetch(server.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: resp.status, body: await resp.json() };
}

function callStdioMcp(server, requests) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const e of server.env || []) env[e.name] = e.value;
    const child = spawn(server.command, server.args || [], { env, stdio: ["pipe", "pipe", "pipe"] });
    const responses = [];
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      responses.push(JSON.parse(line));
      if (responses.length >= requests.length) {
        child.kill("SIGTERM");
        resolve(responses);
      }
    });
    child.on("error", reject);
    for (const req of requests) {
      child.stdin.write(JSON.stringify(req) + "\\n");
    }
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.id !== undefined && msg.method === undefined) {
    const pending = pendingClientRequests.get(msg.id);
    if (pending) {
      pendingClientRequests.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message));
      else pending.resolve(msg.result);
    }
    return;
  }

  const { id, method, params } = msg;

  if (method === "initialize") {
    logEvent({ method: "initialize", args: modeArgs });
    if (hangInitialize) return;
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: badProtocol ? 2 : 1,
        agentInfo: { name: "mock-acp", title: "Mock ACP Agent", version: "1.0.0" },
        agentCapabilities: {
          loadSession: supportLoadSession,
          mcpCapabilities: { http: supportHttpMcp },
        },
      },
    });
    return;
  }

  if (method === "session/load") {
    sessionMcpServers = Array.isArray(params?.mcpServers) ? params.mcpServers : [];
    logEvent({ method: "session/load", sessionId: params?.sessionId ?? null });
    send({
      jsonrpc: "2.0",
      id,
      result: {
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: selectedModel,
            options: singleFamily
              ? [{ value: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" }]
              : [
                  { value: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
                  { value: "openai/gpt-5.4", name: "GPT-5.4" },
                ],
          },
        ],
      },
    });
    return;
  }

  if (method === "session/new") {
    sessionCounter += 1;
    const sessionId = "mock-sess-" + sessionCounter;
    sessionMcpServers = Array.isArray(params?.mcpServers) ? params.mcpServers : [];
    logEvent({
      method: "session/new",
      sessionId,
      cwd: process.cwd(),
      paramCwd: params?.cwd ?? null,
      mcpServers: sessionMcpServers.map((s) => ({ name: s.name, type: s.type ?? "stdio" })),
    });
    if (missingSessionId) {
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId,
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: selectedModel,
            options: singleFamily
              ? [{ value: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" }]
              : [
                  { value: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
                  { value: "openai/gpt-5.4", name: "GPT-5.4" },
                ],
          },
        ],
      },
    });
    return;
  }

  if (method === "session/set_config_option") {
    if (params?.configId === "model" && typeof params?.value === "string" && !rejectModelSwitch) {
      selectedModel = params.value;
    }
    if (params?.configId === "thought_level" && typeof params?.value === "string") {
      selectedThought = params.value;
    }
    logEvent({
      method: "session/set_config_option",
      sessionId: params?.sessionId ?? null,
      configId: params?.configId ?? null,
      value: params?.value ?? null,
    });
    // Switching to openai/gpt-5.4 exposes a new thought_level configOption in the response.
    const nextConfigOptions = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: selectedModel,
        options: [
          { value: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
          { value: "openai/gpt-5.4", name: "GPT-5.4" },
        ],
      },
      ...(selectedModel === "openai/gpt-5.4"
        ? [
            {
              id: "thought_level",
              name: "Reasoning",
              category: "thought_level",
              type: "select",
              currentValue: selectedThought,
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
          ]
        : []),
    ];
    if (emptySetConfig) {
      send({ jsonrpc: "2.0", id, result: { configOptions: [] } });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { configOptions: nextConfigOptions } });
    return;
  }

  if (method === "session/cancel") {
    logEvent({ method: "session/cancel", sessionId: params?.sessionId ?? null });
    if (pendingCancel !== null) {
      const resolveCancel = pendingCancel;
      pendingCancel = null;
      resolveCancel();
    }
    return;
  }

  if (method === "session/prompt") {
    const sessionId = params?.sessionId ?? "";
    const blocks = Array.isArray(params?.prompt)
      ? params.prompt.map((p) => (typeof p?.text === "string" ? p.text : ""))
      : [];
    const lastText = blocks.at(-1) ?? "";
    logEvent({ method: "session/prompt", sessionId, blocks, selectedModel, selectedThought });

    if (lastText.startsWith("sandbox-check:")) {
      const targetDir = lastText.slice("sandbox-check:".length);
      let readErr = null;
      let writeErr = null;
      try {
        readFileSync(targetDir + "/factoryd.token", "utf8");
      } catch (err) {
        readErr = err.code || String(err);
      }
      try {
        writeFileSync(targetDir + "/pwned.txt", "nope", "utf8");
      } catch (err) {
        writeErr = err.code || String(err);
      }
      const payload = JSON.stringify({
        cwd: process.cwd(),
        selectedModel,
        selectedThought,
        blocks,
        token: process.env.PI_FACTORY_TOKEN ?? "",
        role: process.env.PI_FACTORY_ROLE ?? "",
        socket: process.env.PI_FACTORY_SOCKET ?? "",
        humanToken: process.env.PI_FACTORY_HUMAN_TOKEN ?? "",
        readErr,
        writeErr,
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: payload } } },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (lastText === "mcp-http-check") {
      const server = sessionMcpServers[0];
      const initResp = await callHttpMcp(server, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "mock-acp", version: "1.0.0" },
      });
      const getResp = await fetch(server.url, { method: "GET" });
      const badOriginResp = await callHttpMcp(server, "tools/list", {}, { origin: "https://evil.example" });
      const baseOrigin = new URL(server.url).origin;
      const badEncodingResp = await fetch(baseOrigin + "/mcp/%E0%A4%A", { method: "POST" });
      const listed = await callHttpMcp(server, "tools/list", {});
      const allowedCall = await callHttpMcp(server, "tools/call", {
        name: "worker_only_tool",
        arguments: { note: "hello-http-mcp" },
      });
      const deniedCall = await callHttpMcp(server, "tools/call", {
        name: "reviewer_only_tool",
        arguments: {},
      });
      const permResponse = await requestClient("session/request_permission", {
        sessionId,
        toolCall: { toolCallId: "perm-1", title: "edit_file", kind: "edit" },
        options: [
          { optionId: "allow_always", kind: "allow_always", name: "Always allow" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      });
      const payload = JSON.stringify({
        serverType: server.type,
        mcpProtocolVersion: initResp.body.result?.protocolVersion,
        getStatus: getResp.status,
        getAllow: getResp.headers.get("allow"),
        badOriginStatus: badOriginResp.status,
        badEncodingStatus: badEncodingResp.status,
        toolNames: (listed.body.result?.tools || []).map((t) => t.name),
        allowedCall: allowedCall.body.result,
        deniedError: deniedCall.body.error?.message || null,
        permResponse,
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: payload } } },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (lastText === "mcp-stdio-check") {
      const server = sessionMcpServers[0];
      const responses = await callStdioMcp(server, [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mock", version: "1.0" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "worker_only_tool", arguments: { note: "hello-stdio-mcp" } } },
      ]);
      const payload = JSON.stringify({
        hasTypeField: "type" in server,
        mcpProtocolVersion: responses[0]?.result?.protocolVersion,
        toolNames: (responses[1]?.result?.tools || []).map((t) => t.name),
        allowedCall: responses[2]?.result,
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: payload } } },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (lastText === "stream-demo") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "other-session-999",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "CONTAMINATED" } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Planning the edit." } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Updating src/app.ts." } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-edit-1",
            title: "edit_file",
            kind: "edit",
            status: "in_progress",
            rawInput: { path: "src/app.ts" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-edit-1",
            status: "in_progress",
            content: [
              {
                type: "diff",
                path: "src/app.ts",
                oldText: "export const v = 1;",
                newText: "export const v = 2;",
              },
            ],
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-edit-1",
            status: "completed",
            content: [{ type: "text", text: "Applied edit cleanly." }],
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Updated src/app.ts to v = 2." } },
        },
      });
      // Standard ACP usage_update reports context occupancy (used) and cumulative session cost (cost.amount),
      // while session/prompt result reports explicit consumed tokens (inputTokens, outputTokens).
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "usage_update", used: 100, size: 200000, cost: { amount: 0.002, currency: "USD" } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "usage_update", used: 165, size: 200000, cost: { amount: 0.0042, currency: "USD" } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "usage_update", used: 40, size: 200000, cost: { amount: 0.0042, currency: "USD" } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "usage_update", used: 90, size: 200000, cost: { amount: 0.0042, currency: "USD" } },
        },
      });
      // session/prompt result carries explicit consumed tokens AND final cumulative cost (0.0055 > 0.0042).
      send({
        jsonrpc: "2.0",
        id,
        result: { stopReason: "end_turn", usage: { inputTokens: 80, outputTokens: 25, cost: { amount: 0.0055, currency: "USD" } } },
      });
      return;
    }

    if (lastText === "occupancy-only") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "usage_update", used: 123, size: 200000 },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (lastText.includes("Submit with factory_submit") || blocks.some((b) => b.includes("single-family gate test"))) {
      const server = sessionMcpServers[0];
      if (server) {
        await callHttpMcp(server, "tools/call", {
          name: "factory_submit",
          arguments: {
            summary: "Done",
            evidence: [{ criterion: 1, evidence: "Checked.", result: "Criterion holds." }],
          },
        });
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Submitted." } } },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (lastText === "reload-cost-check") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "usage_update", used: 120, size: 200000, cost: { amount: 0.0065, currency: "USD" } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cost-checked" } } },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 10 } } });
      return;
    }

    if (lastText === "call-worker-tool-after-cancel") {
      const server = sessionMcpServers[0];
      const resp = await callHttpMcp(server, "tools/call", {
        name: "worker_only_tool",
        arguments: { note: "after-cancel" },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(resp.body.result) } },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (lastText === "interrupt-me") {
      if (completeInterruptPrompt) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recovered and finished." } } },
        });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        return;
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Mid-turn thought" } } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial streamed text" } } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "tc-mid-1", title: "running_step", status: "in_progress" },
        },
      });
      return;
    }

    if (lastText === "spawn-descendant-and-self-exit") {
      const descendant = spawn(
        process.execPath,
        ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);"],
        { stdio: "ignore", detached: false },
      );
      logEvent({ method: "descendant_spawned", descendantPid: descendant.pid });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(descendant.pid) } },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      // Leader exits on its own right after replying while descendant remains alive in the same PGID.
      process.stdout.once("drain", () => process.exit(0));
      setImmediate(() => process.exit(0));
      return;
    }

    if (lastText === "wait-cancel") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "tc-wait-1", title: "long_check", status: "in_progress" },
        },
      });
      pendingCancel = () => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Cancelled cleanly." } } },
        });
        send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
      };
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo:" + lastText } } },
    });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
  }
});
`;
  writeFileSync(scriptPath, source, "utf8");
  return scriptPath;
}

function readMockLog(logPath: string): Record<string, unknown>[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const savedEnv = new Map<string, string | undefined>();
function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("AcpThreadsHost (pure-MIT ACP stdio host)", () => {
  it("discovers models from standard session/new configOptions, applies updated configOptions after model switch, rejects unavailable models, delivers role/task instructions, and enforces the OS credential sandbox", async () => {
    const root = makeTempDir("sandbox-config");
    const dataDir = join(root, "data");
    const worktree = join(root, "worktree");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(dataDir, "factoryd.token"), "secret-human-token-on-disk", { mode: 0o600 });

    const script = writeMockAcpScript(root);
    const logPath = join(root, "acp.log");
    setEnv("PI_FACTORY_HUMAN_TOKEN", "super-secret-factoryd-human-token");

    const host = await AcpThreadsHost.open({
      path: join(dataDir, "acp-threads.sqlite"),
      protectedDir: dataDir,
      command: process.execPath,
      args: [script],
      env: { MOCK_ACP_LOG: logPath },
    });
    try {
      const providers = await host.list();
      expect(providers).toEqual([
        { providerId: "anthropic", models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }] },
        { providerId: "openai", models: [{ id: "gpt-5.4", name: "GPT-5.4" }] },
      ]);

      host.setThreadEnv((threadId) => ({
        PI_FACTORY_TOKEN: `tok-${threadId}`,
        PI_FACTORY_SOCKET: "/tmp/pi-factoryd.sock",
      }));

      // Request openai/gpt-5.4 AND reasoningLevel: "high" (which only appears in configOptions AFTER switching to gpt-5.4).
      const threadId = await host.create({
        role: "worker",
        title: "PIF-18 sandbox task",
        model: { providerId: "openai", model: "gpt-5.4" },
        reasoningLevel: "high",
        cwd: worktree,
        instructions: "Always run checks before submitting.",
        creationKey: "create-once-1",
      });

      await host.send(threadId, `sandbox-check:${dataDir}`, { requestId: "req-env-1" });
      await host.send(threadId, `sandbox-check:${dataDir}`, { requestId: "req-env-1" });
      await host.waitForThreadIdle(threadId);

      const transcript = await host.readThreadTranscript(threadId);
      const payload = JSON.parse(transcript!.messages[1]!.text) as {
        cwd: string;
        selectedModel: string;
        selectedThought: string;
        blocks: string[];
        token: string;
        role: string;
        socket: string;
        humanToken: string;
        readErr: string | null;
        writeErr: string | null;
      };

      expect(payload.cwd).toBe(realpathSync(worktree));
      expect(payload.selectedModel).toBe("openai/gpt-5.4");
      expect(payload.selectedThought).toBe("high");
      expect(payload.blocks[0]).toContain("[Factory Role: worker]");
      expect(payload.blocks[0]).toContain("Always run checks before submitting.");
      expect(payload.token).toBe(`tok-${threadId}`);
      expect(payload.role).toBe("worker");
      expect(payload.humanToken).toBe("");
      expect(payload.readErr).toMatch(/EPERM|EACCES/);
      expect(payload.writeErr).toMatch(/EPERM|EACCES/);
      expect(existsSync(join(dataDir, "pwned.txt"))).toBe(false);

      // Unavailable model selection must fail explicitly rather than silently running the default model.
      const badModelThread = await host.create({
        role: "worker",
        title: "Unavailable model",
        model: { providerId: "anthropic", model: "nonexistent-model" },
        cwd: worktree,
        instructions: "Should fail.",
      });
      await host.send(badModelThread, "hello");
      await host.waitForThreadIdle(badModelThread);
      const badStatus = await host.status(badModelThread);
      expect(badStatus?.lastFailure).toMatch(/not available in ACP session configOptions/);
    } finally {
      await host.close();
    }
  });

  it("rejects unsupported ACP protocolVersion and invalid session/new responses before sending any prompt", async () => {
    const root = makeTempDir("protocol-errors");
    const dataDir = join(root, "data");
    const worktree = join(root, "worktree");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(worktree, { recursive: true });
    const script = writeMockAcpScript(root);
    const badProtoLog = join(root, "bad-proto.log");
    const missingSessLog = join(root, "missing-sess.log");

    const badProtoHost = await AcpThreadsHost.open({
      path: join(dataDir, "bad-proto.sqlite"),
      protectedDir: dataDir,
      command: process.execPath,
      args: [script, "--bad-protocol"],
      env: { MOCK_ACP_LOG: badProtoLog },
    });
    try {
      await expect(badProtoHost.list()).rejects.toThrow(/Unsupported ACP protocolVersion/);
      const tid = await badProtoHost.create({
        role: "worker",
        title: "Bad proto",
        model: { providerId: "anthropic", model: "claude-sonnet-4-6" },
        cwd: worktree,
        instructions: "Test.",
      });
      await badProtoHost.send(tid, "hello");
      await badProtoHost.waitForThreadIdle(tid);
      expect((await badProtoHost.status(tid))?.lastFailure).toMatch(/Unsupported ACP protocolVersion/);
      expect(readMockLog(badProtoLog).some((ev) => ev.method === "session/prompt")).toBe(false);
    } finally {
      await badProtoHost.close();
    }

    const missingSessHost = await AcpThreadsHost.open({
      path: join(dataDir, "missing-sess.sqlite"),
      protectedDir: dataDir,
      command: process.execPath,
      args: [script, "--missing-session-id"],
      env: { MOCK_ACP_LOG: missingSessLog },
    });
    try {
      await expect(missingSessHost.list()).rejects.toThrow(/valid non-empty sessionId/);
      const tid = await missingSessHost.create({
        role: "worker",
        title: "Missing session",
        model: { providerId: "anthropic", model: "claude-sonnet-4-6" },
        cwd: worktree,
        instructions: "Test.",
      });
      await missingSessHost.send(tid, "hello");
      await missingSessHost.waitForThreadIdle(tid);
      expect((await missingSessHost.status(tid))?.lastFailure).toMatch(/valid non-empty sessionId/);
      expect(readMockLog(missingSessLog).some((ev) => ev.method === "session/prompt")).toBe(false);
    } finally {
      await missingSessHost.close();
    }
  });

  it("negotiates HTTP MCP only when mcpCapabilities.http is advertised (enforcing 2025-06-18, Origin, 405, 400) and falls back to stdio MCP otherwise", async () => {
    const root = makeTempDir("mcp-transports");
    const dataDir = join(root, "data");
    const worktree = join(root, "worktree");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(worktree, { recursive: true });
    const script = writeMockAcpScript(root);

    // 1. Agent advertising mcpCapabilities.http: true -> receives Streamable HTTP MCP server.
    const httpHost = await AcpThreadsHost.open({
      path: join(dataDir, "http-mcp.sqlite"),
      protectedDir: dataDir,
      command: process.execPath,
      args: [script, "--http-mcp"],
    });
    try {
      httpHost.registerTool({
        name: "worker_only_tool",
        description: "Worker tool",
        parameters: { type: "object", properties: { note: { type: "string" } } },
        roles: ["worker"],
        execute: async (_args, call) => ({ text: `vouched-http:${call.threadId}`, isError: false }),
      });
      httpHost.registerTool({
        name: "reviewer_only_tool",
        description: "Reviewer tool",
        parameters: { type: "object", properties: {} },
        roles: ["reviewer"],
        execute: async () => ({ text: "nope", isError: false }),
      });

      const tid = await httpHost.create({
        role: "worker",
        title: "HTTP MCP test",
        model: { providerId: "anthropic", model: "claude-sonnet-4-6" },
        cwd: worktree,
        instructions: "Call HTTP MCP.",
      });
      await httpHost.send(tid, "mcp-http-check");
      await httpHost.waitForThreadIdle(tid);

      const result = JSON.parse((await httpHost.readThreadTranscript(tid))!.messages[1]!.text) as {
        serverType: string;
        mcpProtocolVersion: string;
        getStatus: number;
        getAllow: string | null;
        badOriginStatus: number;
        badEncodingStatus: number;
        toolNames: string[];
        allowedCall: { content: { type: string; text: string }[]; isError: boolean };
        deniedError: string | null;
        permResponse: { outcome: { outcome: string } };
      };
      expect(result.serverType).toBe("http");
      expect(result.mcpProtocolVersion).toBe("2025-06-18");
      expect(result.getStatus).toBe(405);
      expect(result.getAllow).toBe("POST");
      expect(result.badOriginStatus).toBe(403);
      expect(result.badEncodingStatus).toBe(400);
      expect(result.toolNames).toEqual(["worker_only_tool"]);
      expect(result.allowedCall).toEqual({ content: [{ type: "text", text: `vouched-http:${tid}` }], isError: false });
      expect(result.deniedError).toMatch(/not available for role "worker"/);
      expect(result.permResponse).toEqual({ outcome: { outcome: "cancelled" } });
    } finally {
      await httpHost.close();
    }

    // 2. Agent NOT advertising mcpCapabilities.http -> receives standard stdio MCP server.
    const stdioHost = await AcpThreadsHost.open({
      path: join(dataDir, "stdio-mcp.sqlite"),
      protectedDir: dataDir,
      command: process.execPath,
      args: [script],
    });
    try {
      stdioHost.registerTool({
        name: "worker_only_tool",
        description: "Worker tool",
        parameters: { type: "object", properties: { note: { type: "string" } } },
        roles: ["worker"],
        execute: async (_args, call) => ({ text: `vouched-stdio:${call.threadId}`, isError: false }),
      });
      const tid = await stdioHost.create({
        role: "worker",
        title: "Stdio MCP test",
        model: { providerId: "anthropic", model: "claude-sonnet-4-6" },
        cwd: worktree,
        instructions: "Call Stdio MCP.",
      });
      await stdioHost.send(tid, "mcp-stdio-check");
      await stdioHost.waitForThreadIdle(tid);

      const result = JSON.parse((await stdioHost.readThreadTranscript(tid))!.messages[1]!.text) as {
        hasTypeField: boolean;
        mcpProtocolVersion: string;
        toolNames: string[];
        allowedCall: { content: { type: string; text: string }[]; isError: boolean };
      };
      expect(result.hasTypeField).toBe(false);
      expect(result.mcpProtocolVersion).toBe("2025-06-18");
      expect(result.toolNames).toEqual(["worker_only_tool"]);
      expect(result.allowedCall).toEqual({ content: [{ type: "text", text: `vouched-stdio:${tid}` }], isError: false });
    } finally {
      await stdioHost.close();
    }
  });

  it("filters mismatched sessionIds, preserves diffs across updates, handles post-compaction usage_update occupancy, and wakes from idle listeners", async () => {
    const root = makeTempDir("stream-usage-idle");
    const dataDir = join(root, "data");
    const worktree = join(root, "worktree");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(worktree, { recursive: true });
    const script = writeMockAcpScript(root);

    const host = await AcpThreadsHost.open({
      path: join(dataDir, "acp-threads.sqlite"),
      protectedDir: dataDir,
      command: process.execPath,
      args: [script],
    });
    const updates: ThreadTranscriptUpdate[] = [];
    let threadId = "";
    try {
      threadId = await host.create({
        role: "worker",
        title: "Streaming test",
        model: { providerId: "anthropic", model: "claude-sonnet-4-6" },
        cwd: worktree,
        instructions: "Stream everything.",
      });

      let triggeredFromIdle = false;
      host.onThreadIdle(async (idleId) => {
        if (idleId === threadId && !triggeredFromIdle) {
          triggeredFromIdle = true;
          await host.send(idleId, "from-idle-listener", { requestId: "req-from-idle" });
        }
      });

      const sub = await host.subscribeThread(threadId, (update) => updates.push(update));
      expect(sub).not.toBeNull();

      await host.send(threadId, "stream-demo", { requestId: "req-1" });
      await host.waitForIdle();
      sub!.unsubscribe();

      expect(triggeredFromIdle).toBe(true);
      const transcript = await host.readThreadTranscript(threadId);
      expect(transcript!.messages.some((m) => m.text.includes("CONTAMINATED"))).toBe(false);
      const toolResult = transcript!.messages.find((m) => m.role === "toolResult");
      expect(toolResult!.text).toContain("--- a/src/app.ts");
      expect(toolResult!.text).toContain("+ export const v = 2;");
      expect(toolResult!.text).toContain("Applied edit cleanly.");
      expect(transcript!.messages.at(-1)!.text).toBe("echo:from-idle-listener");

      // Explicit consumed tokens (80 + 25 = 105) are tracked separately from context occupancy (`used`);
      // cumulative session cost (0.0055) merges both usage_update (0.0042) and promptResult (0.0055) without double-counting,
      // and contextWindow occupancy ({ used: 90, size: 200000 }) is exposed distinctly.
      const usage = (await host.usage(threadId)) as AcpThreadUsage | null;
      expect(usage!.totalTokens).toBe(105);
      expect(usage!.cost).toBeCloseTo(0.0055, 6);
      expect(usage!.contextWindow).toEqual({ used: 90, size: 200000 });

      // An occupancy-only usage_update still emits visible contextWindow usage with totalTokens === 0.
      const occThread = await host.create({
        role: "worker",
        title: "Occupancy only",
        model: { providerId: "anthropic", model: "claude-sonnet-4-6" },
        cwd: worktree,
        instructions: "Report occupancy.",
      });
      const occUpdates: ThreadTranscriptUpdate[] = [];
      const occSub = await host.subscribeThread(occThread, (u) => occUpdates.push(u));
      await host.send(occThread, "occupancy-only");
      await host.waitForThreadIdle(occThread);
      occSub!.unsubscribe();
      const occUsage = (await host.usage(occThread)) as AcpThreadUsage | null;
      expect(occUsage).toMatchObject({ totalTokens: 0, cost: 0, contextWindow: { used: 123, size: 200000 } });
      expect(occUpdates.some((u) => (u.usage as AcpThreadUsage | null)?.contextWindow?.used === 123)).toBe(true);
    } finally {
      await host.close();
    }

    // Reopen with --load-session on the same DB: loaded session restores cumulative cost baseline (0.0055 -> 0.0065 = +0.0010, NOT +0.0065!).
    const reloaded = await AcpThreadsHost.open({
      path: join(dataDir, "acp-threads.sqlite"),
      protectedDir: dataDir,
      command: process.execPath,
      args: [script, "--load-session"],
    });
    try {
      await reloaded.send(threadId, "reload-cost-check");
      await reloaded.waitForThreadIdle(threadId);
      const usageAfterReload = await reloaded.usage(threadId);
      expect(usageAfterReload!.totalTokens).toBe(135); // 105 + 30
      expect(usageAfterReload!.cost).toBeCloseTo(0.0065, 6);
    } finally {
      await reloaded.close();
    }

    // Reject an ACP agent that ignores session/set_config_option and leaves currentValue unchanged.
    const rejectHost = await AcpThreadsHost.open({
      path: join(dataDir, "reject-model.sqlite"),
      protectedDir: dataDir,
      command: process.execPath,
      args: [script, "--reject-model-switch"],
    });
    try {
      const tid = await rejectHost.create({
        role: "worker",
        title: "Reject model switch",
        model: { providerId: "openai", model: "gpt-5.4" },
        cwd: worktree,
        instructions: "Test.",
      });
      await rejectHost.send(tid, "hello");
      await rejectHost.waitForThreadIdle(tid);
      expect((await rejectHost.status(tid))?.lastFailure).toMatch(/did not confirm requested model/);
    } finally {
      await rejectHost.close();
    }

    // Reject an ACP agent that returns an empty configOptions array without confirming the selected model.
    const emptyCfgHost = await AcpThreadsHost.open({
      path: join(dataDir, "empty-cfg.sqlite"),
      protectedDir: dataDir,
      command: process.execPath,
      args: [script, "--empty-set-config"],
    });
    try {
      const tid = await emptyCfgHost.create({
        role: "worker",
        title: "Empty set_config_option",
        model: { providerId: "openai", model: "gpt-5.4" },
        cwd: worktree,
        instructions: "Test.",
      });
      await emptyCfgHost.send(tid, "hello");
      await emptyCfgHost.waitForThreadIdle(tid);
      expect((await emptyCfgHost.status(tid))?.lastFailure).toMatch(/did not confirm requested model/);
    } finally {
      await emptyCfgHost.close();
    }
  });

  it("upgrades migration-0 databases cleanly, persists streamed drafts across interruption, and restores context via session/load or prior-context fallback", async () => {
    const root = makeTempDir("migration-recovery");
    const dataDir = join(root, "data");
    const worktree = join(root, "worktree");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(worktree, { recursive: true });
    const script = writeMockAcpScript(root);
    const dbPath = join(dataDir, "acp-threads.sqlite");

    // 1. Seed a database with ONLY migration 0 (from the first submission) and verify forward migration to index 1.
    const legacyDb = openDatabase(dbPath);
    migrate(legacyDb, [ACP_MIGRATIONS[0]!]);
    legacyDb
      .prepare(
        `INSERT INTO acp_threads (
          id, creation_key, role, title, provider_id, model, reasoning_level, permission_mode,
          cwd, instructions, acp_session_id, retired, turns, last_failure, created_at, updated_at
        ) VALUES ('acp_legacy', NULL, 'worker', 'Legacy thread', 'anthropic', 'claude-sonnet-4-6', NULL, NULL, ?, 'Legacy instructions', 'mock-sess-legacy', 0, 1, NULL, 1000, 1000)`,
      )
      .run(worktree);
    legacyDb
      .prepare(
        `INSERT INTO acp_messages (thread_id, role, text, tool_call_id, tool_name, timestamp)
         VALUES ('acp_legacy', 'toolResult', ?, 'tc-huge', 'read_file', 999)`,
      )
      .run("X".repeat(20_000));
    legacyDb
      .prepare(
        `INSERT INTO acp_messages (thread_id, role, text, timestamp) VALUES ('acp_legacy', 'user', 'legacy-question', 1000)`,
      )
      .run();
    legacyDb
      .prepare(
        `INSERT INTO acp_messages (thread_id, role, text, timestamp) VALUES ('acp_legacy', 'assistant', 'legacy-answer', 1001)`,
      )
      .run();
    legacyDb.close();

    // Reopen on the migration-0 DB without loadSession: newest-first truncation keeps legacy-question/answer despite oversized older toolResult!
    const fallbackLog = join(root, "fallback.log");
    const host1 = await AcpThreadsHost.open({
      path: dbPath,
      protectedDir: dataDir,
      command: process.execPath,
      args: [script],
      env: { MOCK_ACP_LOG: fallbackLog },
    });
    let threadId = "";
    try {
      const legacyTranscript = await host1.readThreadTranscript("acp_legacy");
      expect(legacyTranscript!.messages.slice(-2).map((m) => m.text)).toEqual(["legacy-question", "legacy-answer"]);

      await host1.send("acp_legacy", "follow-up-after-upgrade");
      await host1.waitForThreadIdle("acp_legacy");
      const promptEvent = readMockLog(fallbackLog).find((ev) => ev.method === "session/prompt") as { blocks: string[] };
      expect(promptEvent.blocks.some((b) => b.includes("[Prior Conversation Context") && b.includes("legacy-question") && b.includes("legacy-answer"))).toBe(true);

      // Now test mid-turn interruption + recovery on a new thread.
      threadId = await host1.create({
        role: "worker",
        title: "Interrupt recovery",
        model: { providerId: "anthropic", model: "claude-sonnet-4-6" },
        cwd: worktree,
        instructions: "Test recovery.",
      });
      let sawMidTurn!: () => void;
      const midTurnReady = new Promise<void>((resolve) => {
        sawMidTurn = resolve;
      });
      const sub = await host1.subscribeThread(threadId, (update) => {
        if (update.live.streamingText === "Partial streamed text" && update.live.activeTools.some((t) => t.callId === "tc-mid-1")) {
          sawMidTurn();
        }
      });
      await host1.send(threadId, "interrupt-me", { requestId: "req-interrupt" });
      await midTurnReady;
      sub!.unsubscribe();
    } finally {
      await host1.close();
    }

    // Reopen with --load-session and --complete-interrupt to verify draft flush, prompt replay, and session/load.
    const loadLog = join(root, "load.log");
    const host2 = await AcpThreadsHost.open({
      path: dbPath,
      protectedDir: dataDir,
      command: process.execPath,
      args: [script, "--load-session", "--complete-interrupt"],
      env: { MOCK_ACP_LOG: loadLog },
      autoResume: false,
    });
    try {
      const beforeResume = await host2.readThreadTranscript(threadId);
      expect(beforeResume!.messages[1]!.stopReason).toBe("interrupted");
      expect(beforeResume!.messages[1]!.text).toBe("Partial streamed text");
      expect(beforeResume!.live.queued).toBe(1);

      host2.resume();
      await host2.waitForThreadIdle(threadId);
      const afterResume = await host2.readThreadTranscript(threadId);
      expect(afterResume!.messages.filter((m) => m.role === "user")).toHaveLength(1);
      expect(afterResume!.messages.at(-1)!.text).toBe("Recovered and finished.");
      const loadEvents = readMockLog(loadLog);
      expect(loadEvents.some((ev) => ev.method === "session/load")).toBe(true);
      // Because the first prompt was interrupted before completing (instructions_delivered = 0),
      // reloading the session must STILL deliver Factory role and task instructions!
      const loadedPrompt = loadEvents.find((ev) => ev.method === "session/prompt") as { blocks: string[] };
      expect(loadedPrompt.blocks.some((b) => b.includes("[Factory Role: worker]") && b.includes("Test recovery."))).toBe(true);
    } finally {
      await host2.close();
    }
  });

  it("aborts setup on stop() during initialize, supports cooperative session/cancel, retires via stopIfIdle, and kills surviving descendants even after the leader self-exits", async () => {
    const root = makeTempDir("cancel-and-pgid");
    const dataDir = join(root, "data");
    const worktree = join(root, "worktree");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(worktree, { recursive: true });
    const script = writeMockAcpScript(root);

    // 1. stop() during hung initialize terminates the child and never sends session/prompt.
    const hangLog = join(root, "hang-init.log");
    const hangHost = await AcpThreadsHost.open({
      path: join(dataDir, "hang.sqlite"),
      protectedDir: dataDir,
      command: process.execPath,
      args: [script, "--hang-initialize"],
      env: { MOCK_ACP_LOG: hangLog },
      shutdownTimeoutMs: 150,
    });
    try {
      const tid = await hangHost.create({
        role: "worker",
        title: "Hang init",
        model: { providerId: "anthropic", model: "claude-sonnet-4-6" },
        cwd: worktree,
        instructions: "Wait.",
      });
      await hangHost.send(tid, "never-prompt");
      while (!readMockLog(hangLog).some((ev) => ev.method === "initialize")) {
        await new Promise((r) => setImmediate(r));
      }
      await hangHost.stop(tid);
      expect(readMockLog(hangLog).some((ev) => ev.method === "session/prompt")).toBe(false);
    } finally {
      await hangHost.close();
    }

    // 2. Leader spawns a SIGTERM-ignoring descendant AND self-exits; stopIfIdle() must still kill the surviving PGID!
    const logPath = join(root, "acp.log");
    const host = await AcpThreadsHost.open({
      path: join(dataDir, "acp-threads.sqlite"),
      protectedDir: dataDir,
      command: process.execPath,
      args: [script, "--http-mcp"],
      env: { MOCK_ACP_LOG: logPath },
      shutdownTimeoutMs: 150,
    });
    const postCancelToolSignals: boolean[] = [];
    host.registerTool({
      name: "worker_only_tool",
      description: "Worker tool",
      parameters: { type: "object", properties: { note: { type: "string" } } },
      roles: ["worker"],
      execute: async (_args, call) => {
        postCancelToolSignals.push(Boolean(call.signal?.aborted));
        return { text: `ok:${call.threadId}`, isError: false };
      },
    });
    try {
      const threadId = await host.create({
        role: "worker",
        title: "PGID self-exit test",
        model: { providerId: "anthropic", model: "claude-sonnet-4-6" },
        cwd: worktree,
        instructions: "Spawn descendant and exit.",
      });

      await host.send(threadId, "spawn-descendant-and-self-exit", { requestId: "req-desc" });
      await host.waitForThreadIdle(threadId);
      const t1 = await host.readThreadTranscript(threadId);
      const descendantPid = Number(t1!.messages.at(-1)!.text);
      const leaderPid = readMockLog(logPath).find((ev) => ev.method === "descendant_spawned")?.pid as number;
      // Wait for leader to finish self-exiting; onExit starts deduplicated PGID cleanup immediately!
      while (isPidAlive(leaderPid)) {
        await new Promise((r) => setImmediate(r));
      }
      // stopIfIdle() awaits the deduplicated cleanup and confirms the surviving descendant is dead.
      expect(await host.stopIfIdle(threadId)).toBe("stopped");
      expect(isPidAlive(descendantPid)).toBe(false);
      expect(await host.stopIfIdle("acp_missing")).toBe("gone");
      await expect(host.send(threadId, "spawn-descendant-and-self-exit", { requestId: "req-desc" })).resolves.toBeUndefined();
      await expect(host.send(threadId, "after-retire", { requestId: "req-new" })).rejects.toBeInstanceOf(RetiredThreadError);

      // 3. Cooperative session/cancel on an active turn.
      const cancelThread = await host.create({
        role: "worker",
        title: "Cancel test",
        model: { providerId: "anthropic", model: "claude-sonnet-4-6" },
        cwd: worktree,
        instructions: "Wait for cancel.",
      });
      let sawRunningTool!: () => void;
      const toolStarted = new Promise<void>((resolve) => {
        sawRunningTool = resolve;
      });
      const sub = await host.subscribeThread(cancelThread, (update) => {
        if (update.live.activeTools.some((t) => t.callId === "tc-wait-1" && t.status === "running")) {
          sawRunningTool();
        }
      });
      await host.send(cancelThread, "wait-cancel");
      await toolStarted;
      expect(await host.stopIfIdle(cancelThread)).toBe("active");
      await host.stop(cancelThread);
      sub!.unsubscribe();
      expect(readMockLog(logPath).some((ev) => ev.method === "session/cancel")).toBe(true);

      // Follow-up prompt on the same cooperatively cancelled runtime must get a fresh non-aborted tool signal!
      await host.send(cancelThread, "call-worker-tool-after-cancel");
      await host.waitForThreadIdle(cancelThread);
      expect(postCancelToolSignals).toEqual([false]);
      const afterCancel = await host.readThreadTranscript(cancelThread);
      expect(afterCancel!.messages.at(-1)!.text).toContain(`ok:${cancelThread}`);
    } finally {
      await host.close();
    }
  });
});

describe("host mode selection (PI_FACTORY_HOST_MODE) and strict arg parsing", () => {
  it("selects ACP mode via environment in both openDaemonFactory and direct PiPluginHost.open", async () => {
    const root = makeTempDir("env-selection");
    const script = writeMockAcpScript(root);

    setEnv(PI_FACTORY_HOST_MODE_ENV, "acp");
    setEnv(PI_FACTORY_ACP_COMMAND_ENV, process.execPath);
    setEnv(PI_FACTORY_ACP_ARGS_ENV, JSON.stringify([script]));

    const daemonDataDir = join(root, "daemon-data");
    const factory = await openDaemonFactory({
      dataDir: daemonDataDir,
      socketPath: join(daemonDataDir, "pi-factoryd.sock"),
    });
    try {
      expect(existsSync(join(daemonDataDir, "acp-threads.sqlite"))).toBe(true);
      expect(existsSync(join(daemonDataDir, "threads.sqlite"))).toBe(false);
      const providers = await factory.host.providers.list();
      expect(providers.map((p) => p.providerId)).toEqual(["anthropic", "openai"]);
    } finally {
      await factory.host.close();
    }

    const directDataDir = join(root, "direct-data");
    const directHost = await PiPluginHost.open({ dataDir: directDataDir });
    try {
      expect(existsSync(join(directDataDir, "acp-threads.sqlite"))).toBe(true);
      expect(existsSync(join(directDataDir, "threads.sqlite"))).toBe(false);
      const providers = await directHost.providers.list();
      expect(providers.map((p) => p.providerId)).toEqual(["anthropic", "openai"]);
    } finally {
      await directHost.close();
    }

    // Single-family ACP catalog: openDaemonFactory assigns the available model (never an unavailable built-in default),
    // and when a task reaches the review gate, Factory explicitly rejects non-independent same-family review.
    setEnv(PI_FACTORY_ACP_ARGS_ENV, JSON.stringify([script, "--single-family", "--http-mcp"]));
    const singleFamilyDir = join(root, "single-family-data");
    const singleRepo = tempRepo(join(root, "single-repo"));
    const singleFactory = await openDaemonFactory({
      dataDir: singleFamilyDir,
      socketPath: join(singleFamilyDir, "pi-factoryd.sock"),
      worktreeRoot: join(root, "single-worktrees"),
    });
    try {
      const providers = await singleFactory.host.providers.list();
      expect(providers).toEqual([
        { providerId: "anthropic", models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }] },
      ]);
      singleFactory.engine.addProject({ id: "demo", repoPath: singleRepo, keyPrefix: "DM" });
      // Default cross-family pipeline refuses to start a non-independent same-family review.
      expect(() =>
        singleFactory.engine.createTask(
          {
            projectId: "demo",
            title: "single-family default rejected",
            brief: "Submit with factory_submit.",
            proofs: ["Passes."],
            start: true,
          },
          null,
        ),
      ).toThrow(/one model family, anthropic\/claude-sonnet\. An independent review needs a model of another family/);

      // A human-review pipeline runs the worker on the single advertised ACP model and opens the human review card.
      const created = singleFactory.engine.createTask(
        {
          projectId: "demo",
          title: "single-family gate test",
          brief: "Submit with factory_submit.",
          proofs: ["Passes."],
          pipeline: {
            merge: "none",
            stages: [
              {
                id: "build",
                label: "Build",
                role: { id: "builder", providerId: "anthropic", model: "claude-sonnet-4-6" },
                evidence: true,
                gate: [
                  {
                    id: "human-review",
                    label: "Human review",
                    kind: "question",
                    prompt: "Approve this change?",
                    askedOf: { kind: "human" },
                  },
                ],
              },
            ],
          },
          start: true,
        },
        null,
      );
      await singleFactory.engine.settled();
      const detail = await singleFactory.engine.describe(created.key);
      expect(detail.cards.some((c) => c.kind === "gate" && c.item_id === "human-review")).toBe(true);
      expect(detail.threads.filter((t) => t.kind === "reviewer")).toEqual([]);
    } finally {
      await singleFactory.host.close();
    }
  });

  it("keeps durable as default and rejects invalid host mode, missing ACP command, or malformed ACP args", async () => {
    const root = makeTempDir("daemon-default");
    const dataDir = join(root, "data");
    const socketPath = join(dataDir, "pi-factoryd.sock");

    setEnv(PI_FACTORY_HOST_MODE_ENV, undefined);
    expect(resolveDaemonHostMode()).toBe("durable");

    const models = createModels();
    models.setProvider(fauxProvider({ provider: "alpha", models: [{ id: "alpha-1" }] }).provider);
    const factory = await openDaemonFactory({ dataDir, socketPath, models });
    try {
      expect(existsSync(join(dataDir, "threads.sqlite"))).toBe(true);
      expect(existsSync(join(dataDir, "acp-threads.sqlite"))).toBe(false);
    } finally {
      await factory.host.close();
    }

    setEnv(PI_FACTORY_HOST_MODE_ENV, "acp");
    setEnv(PI_FACTORY_ACP_COMMAND_ENV, undefined);
    await expect(openDaemonFactory({ dataDir: join(root, "missing-cmd"), socketPath })).rejects.toThrow(
      /PI_FACTORY_ACP_COMMAND is required/,
    );

    setEnv(PI_FACTORY_HOST_MODE_ENV, "invalid-mode");
    expect(() => resolveDaemonHostMode()).toThrow(/Invalid PI_FACTORY_HOST_MODE/);

    expect(parseAcpArgs(undefined)).toEqual([]);
    expect(parseAcpArgs(`--flag "two words" 'three'`)).toEqual(["--flag", "two words", "three"]);
    expect(parseAcpArgs(`["--json","arg with spaces"]`)).toEqual(["--json", "arg with spaces"]);
    expect(() => parseAcpArgs(`--flag "unclosed`)).toThrow(/unclosed quote/);
    expect(() => parseAcpArgs(`--flag trailing\\`)).toThrow(/trailing escape character/);
  });
});

describe("ACP host isolation boundary (TypeScript AST check)", () => {
  it("imports zero @earendil-works/* packages inside src/host/acp.ts (pure MIT)", () => {
    const acpPath = fileURLToPath(new URL("../src/host/acp.ts", import.meta.url));
    const source = readFileSync(acpPath, "utf8");
    const sf = ts.createSourceFile(acpPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const specifiers: string[] = [];

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text);
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text);
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteral(node.moduleReference.expression)
      ) {
        specifiers.push(node.moduleReference.expression.text);
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length > 0 &&
        ts.isStringLiteral(node.arguments[0]!)
      ) {
        specifiers.push(node.arguments[0]!.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    expect(specifiers.length).toBeGreaterThan(0);
    const nonMit = specifiers.filter((spec) => spec.startsWith("@earendil-works/"));
    expect(nonMit).toEqual([]);
  });
});
