#!/usr/bin/env node
// Standalone pi-factoryd daemon executable. Acquires the OS-enforced exclusive lock BEFORE opening SQLite/pi-durable
// stores, loads Pi's local ModelRuntime, serves operations over the local Unix domain socket, and
// exits cleanly on SIGTERM/SIGINT.
import { openDaemonFactory } from "../host/daemon-host.js";
import { defaultDataDir } from "./autostart.js";
import { DaemonAlreadyRunningError } from "./lock.js";
import { DaemonServer } from "./server.js";

function parseArgs(argv: readonly string[]): { dataDir: string; socketPath?: string; worktreeRoot?: string; agentDir?: string } {
  let dataDir = defaultDataDir();
  let socketPath: string | undefined;
  let worktreeRoot: string | undefined;
  let agentDir: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--data-dir" && argv[i + 1] !== undefined) dataDir = argv[++i]!;
    else if (arg === "--socket" && argv[i + 1] !== undefined) socketPath = argv[++i]!;
    else if (arg === "--worktree-root" && argv[i + 1] !== undefined) worktreeRoot = argv[++i]!;
    else if (arg === "--agent-dir" && argv[i + 1] !== undefined) agentDir = argv[++i]!;
  }
  return {
    dataDir,
    ...(socketPath === undefined ? {} : { socketPath }),
    ...(worktreeRoot === undefined ? {} : { worktreeRoot }),
    ...(agentDir === undefined ? {} : { agentDir }),
  };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  let server: DaemonServer;
  try {
    server = await DaemonServer.start({
      dataDir: opts.dataDir,
      ...(opts.socketPath === undefined ? {} : { socketPath: opts.socketPath }),
      closeHostOnShutdown: true,
      openFactory: ({ dataDir, socketPath }) =>
        openDaemonFactory({
          dataDir,
          socketPath,
          ...(opts.agentDir === undefined ? {} : { agentDir: opts.agentDir }),
          ...(opts.worktreeRoot === undefined ? {} : { worktreeRoot: opts.worktreeRoot }),
        }),
    });
  } catch (error) {
    if (error instanceof DaemonAlreadyRunningError) {
      // Another daemon already owns the lock; exit cleanly.
      process.exit(0);
    }
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }

  const shutdown = () => {
    void server.close().finally(() => process.exit(0));
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

void main();
