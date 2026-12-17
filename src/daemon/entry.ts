#!/usr/bin/env node
// Standalone pi-factoryd daemon executable. Acquires the OS-enforced exclusive lock BEFORE opening SQLite/pi-durable
// stores, loads Pi's local ModelRuntime, serves operations over the local Unix domain socket, and
// exits cleanly on SIGTERM/SIGINT.
import { openDaemonFactory } from "../host/daemon-host.js";
import { defaultDataDir } from "./autostart.js";
import { parseAllowedOrigins, parseTrustProxy, type AllowedOriginsConfig } from "./http-server.js";
import { DaemonAlreadyRunningError } from "./lock.js";
import { DaemonServer } from "./server.js";
import { parseHttpPort } from "./utils.js";
import { validateVapidSubject } from "./web-push.js";

function parseArgs(argv: readonly string[]): {
  dataDir: string;
  socketPath?: string;
  worktreeRoot?: string;
  agentDir?: string;
  httpPort?: number;
  webDir?: string;
  allowedOrigins?: AllowedOriginsConfig;
  trustProxy: boolean;
  vapidSubject?: string;
} {
  let dataDir = defaultDataDir();
  let socketPath: string | undefined;
  let worktreeRoot: string | undefined;
  let agentDir: string | undefined;
  let httpPort: number | undefined =
    process.env.PI_FACTORY_HTTP_PORT !== undefined && process.env.PI_FACTORY_HTTP_PORT.trim() !== ""
      ? parseHttpPort(process.env.PI_FACTORY_HTTP_PORT, "PI_FACTORY_HTTP_PORT")
      : undefined;
  let webDir: string | undefined =
    process.env.PI_FACTORY_WEB_DIR !== undefined && process.env.PI_FACTORY_WEB_DIR.trim() !== ""
      ? process.env.PI_FACTORY_WEB_DIR.trim()
      : undefined;
  const rawAllowedOrigins =
    process.env.PI_FACTORY_ALLOWED_ORIGINS !== undefined && process.env.PI_FACTORY_ALLOWED_ORIGINS.trim() !== ""
      ? process.env.PI_FACTORY_ALLOWED_ORIGINS.trim()
      : undefined;
  const allowedOrigins = rawAllowedOrigins === undefined ? undefined : parseAllowedOrigins(rawAllowedOrigins);
  const trustProxy = parseTrustProxy(process.env.PI_FACTORY_TRUST_PROXY);
  const rawVapidSubject =
    process.env.PI_FACTORY_VAPID_SUBJECT !== undefined && process.env.PI_FACTORY_VAPID_SUBJECT.trim() !== ""
      ? process.env.PI_FACTORY_VAPID_SUBJECT.trim()
      : undefined;
  const vapidSubject = rawVapidSubject === undefined ? undefined : validateVapidSubject(rawVapidSubject);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--data-dir" && argv[i + 1] !== undefined) dataDir = argv[++i]!;
    else if (arg === "--socket" && argv[i + 1] !== undefined) socketPath = argv[++i]!;
    else if (arg === "--worktree-root" && argv[i + 1] !== undefined) worktreeRoot = argv[++i]!;
    else if (arg === "--agent-dir" && argv[i + 1] !== undefined) agentDir = argv[++i]!;
    else if (arg === "--http-port" && argv[i + 1] !== undefined) httpPort = parseHttpPort(argv[++i]!, "--http-port");
    else if (arg === "--web-dir" && argv[i + 1] !== undefined) webDir = argv[++i]!;
  }
  return {
    dataDir,
    ...(socketPath === undefined ? {} : { socketPath }),
    ...(worktreeRoot === undefined ? {} : { worktreeRoot }),
    ...(agentDir === undefined ? {} : { agentDir }),
    ...(httpPort === undefined ? {} : { httpPort }),
    ...(webDir === undefined ? {} : { webDir }),
    ...(allowedOrigins === undefined ? {} : { allowedOrigins }),
    ...(vapidSubject === undefined ? {} : { vapidSubject }),
    trustProxy,
  };
}

async function main(): Promise<void> {
  let opts: ReturnType<typeof parseArgs>;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
  let server: DaemonServer;
  try {
    server = await DaemonServer.start({
      dataDir: opts.dataDir,
      ...(opts.socketPath === undefined ? {} : { socketPath: opts.socketPath }),
      ...(opts.httpPort === undefined ? {} : { httpPort: opts.httpPort }),
      ...(opts.webDir === undefined ? {} : { webDir: opts.webDir }),
      ...(opts.allowedOrigins === undefined ? {} : { allowedOrigins: opts.allowedOrigins }),
      ...(opts.vapidSubject === undefined ? {} : { vapidSubject: opts.vapidSubject }),
      trustProxy: opts.trustProxy,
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
