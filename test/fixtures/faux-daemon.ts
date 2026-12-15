// Test-only subprocess fixture: runs the real DaemonServer + openDaemonFactory with deterministic faux providers
// so tests can exercise real detached multi-process startup without shipping test scripts in production code.
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { DaemonAlreadyRunningError, DaemonServer } from "../../src/daemon/index.js";
import { openDaemonFactory } from "../../src/host/daemon-host.js";

function parseArgs(argv: readonly string[]): { dataDir: string; socketPath: string; worktreeRoot?: string } {
  let dataDir = "";
  let socketPath = "";
  let worktreeRoot: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--data-dir" && argv[i + 1] !== undefined) dataDir = argv[++i]!;
    else if (arg === "--socket" && argv[i + 1] !== undefined) socketPath = argv[++i]!;
    else if (arg === "--worktree-root" && argv[i + 1] !== undefined) worktreeRoot = argv[++i]!;
  }
  return { dataDir, socketPath, ...(worktreeRoot === undefined ? {} : { worktreeRoot }) };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const models = createModels();
  const alpha = fauxProvider({ provider: "alpha", models: [{ id: "alpha-coder-2" }, { id: "alpha-coder-3" }] });
  const beta = fauxProvider({ provider: "beta", models: [{ id: "beta-review-1" }] });
  alpha.setResponses(
    Array.from({ length: 50 }, () => (ctx) => {
      const last = ctx.messages.at(-1) as { role: string; toolName?: string } | undefined;
      if (last?.role === "user") {
        return fauxAssistantMessage(fauxToolCall("write", { path: "daemon-out.txt", content: "from-daemon\n" }), { stopReason: "toolUse" });
      }
      if (last?.role === "toolResult" && last.toolName === "write") {
        return fauxAssistantMessage(
          fauxToolCall("factory_submit", { summary: "Daemon worker commit", evidence: [{ criterion: 1, evidence: "daemon-out.txt written" }] }),
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("Done.");
    }),
  );
  beta.setResponses(
    Array.from({ length: 50 }, () => (ctx) => {
      const last = ctx.messages.at(-1) as { role: string } | undefined;
      if (last?.role === "user") {
        return fauxAssistantMessage(fauxToolCall("factory_review", { outcome: "pass", response: "Approved by daemon reviewer." }), { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("Reviewed.");
    }),
  );
  models.setProvider(alpha.provider);
  models.setProvider(beta.provider);

  let server: DaemonServer;
  try {
    server = await DaemonServer.start({
      dataDir: opts.dataDir,
      socketPath: opts.socketPath,
      closeHostOnShutdown: true,
      openFactory: ({ dataDir, socketPath }) =>
        openDaemonFactory({
          dataDir,
          socketPath,
          models,
          ...(opts.worktreeRoot === undefined ? {} : { worktreeRoot: opts.worktreeRoot }),
        }),
    });
  } catch (error) {
    if (error instanceof DaemonAlreadyRunningError) process.exit(0);
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }

  const shutdown = () => void server.close().finally(() => process.exit(0));
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

void main();
