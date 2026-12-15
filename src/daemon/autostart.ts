// Auto-start helper for pi-factoryd: connects to an existing daemon or spawns a detached pi-factoryd process on
// demand with clean lock contention handling so concurrent Pi sessions or CLI commands converge on one durable daemon.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DaemonClient } from "./client.js";
import { DaemonAlreadyRunningError } from "./lock.js";
import { daemonPaths } from "./protocol.js";

export interface EnsureDaemonOptions {
  /** Directory holding factory.sqlite, threads.sqlite, factoryd.sock, and factoryd.token. Default ~/.pi-factory. */
  dataDir?: string;
  socketPath?: string;
  /** Optional bearer token for the returned client; null explicitly sends no token; undefined uses env or factoryd.token. */
  token?: string | null;
  claimedThreadId?: string;
  /** Custom daemon starter (for embedded tests); defaults to detached pi-factoryd process launch. */
  startDaemon?: (paths: { dataDir: string; socketPath: string }) => Promise<unknown>;
  /** Custom detached spawn command; defaults to the built dist/src/daemon/entry.js (or src/daemon/entry.ts). */
  spawnCommand?: { command: string; args: string[]; env?: NodeJS.ProcessEnv };
  /** Extra CLI flags passed to the default detached pi-factoryd entry point. */
  daemonArgs?: string[];
  /** Maximum time to wait for a newly started daemon to accept connections. Default 10000ms. */
  timeoutMs?: number;
  /** Retry interval while waiting for the daemon socket to become ready. Default 25ms. */
  retryIntervalMs?: number;
  /** Maximum time to wait for handshake/probe RPCs (`ping`, `whoami`, `subscribe_events`). Default 3000ms. */
  handshakeTimeoutMs?: number;
}

export function defaultDataDir(): string {
  return process.env.PI_FACTORY_DATA_DIR ?? join(homedir(), ".pi-factory");
}

export function defaultDaemonSpawn(
  paths: { dataDir: string; socketPath: string },
  extraArgs: string[] = [],
): { command: string; args: string[]; env?: NodeJS.ProcessEnv } {
  const here = dirname(fileURLToPath(import.meta.url));
  const pkgRoot = resolve(here, "../..");
  const distEntry = resolve(pkgRoot, "dist/src/daemon/entry.js");
  const siblingJs = resolve(here, "entry.js");
  const siblingTs = resolve(here, "entry.ts");
  const viteNode = resolve(pkgRoot, "node_modules/.bin/vite-node");

  const cliArgs = ["--data-dir", paths.dataDir, "--socket", paths.socketPath, ...extraArgs];
  if (existsSync(siblingJs)) {
    return { command: process.execPath, args: [siblingJs, ...cliArgs] };
  }
  if (existsSync(distEntry)) {
    return { command: process.execPath, args: [distEntry, ...cliArgs] };
  }
  if (existsSync(viteNode)) {
    return { command: viteNode, args: [siblingTs, ...cliArgs] };
  }
  return { command: process.execPath, args: ["--experimental-strip-types", siblingTs, ...cliArgs] };
}

const delay = (ms: number) => new Promise<void>((resolveDelay) => setTimeout(resolveDelay, ms));

async function tryConnect(options: EnsureDaemonOptions, paths: { socketPath: string; humanTokenPath: string }): Promise<DaemonClient | null> {
  let client: DaemonClient | null = null;
  try {
    client = await DaemonClient.connect({
      socketPath: paths.socketPath,
      humanTokenPath: paths.humanTokenPath,
      ...(options.token !== undefined ? { token: options.token } : {}),
      ...(options.claimedThreadId !== undefined ? { claimedThreadId: options.claimedThreadId } : {}),
      ...(options.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: options.handshakeTimeoutMs } : {}),
      connectTimeoutMs: 1_000,
    });
    await client.ping();
    return client;
  } catch {
    client?.close();
    return null;
  }
}

/** Connect to an already-running pi-factoryd without spawning a new daemon process. */
export async function connectExistingDaemon(options: EnsureDaemonOptions = {}): Promise<DaemonClient | null> {
  const dataDir = options.dataDir ?? defaultDataDir();
  const paths = daemonPaths(dataDir, options.socketPath);
  return tryConnect(options, paths);
}

export async function ensureDaemon(options: EnsureDaemonOptions = {}): Promise<DaemonClient> {
  const dataDir = options.dataDir ?? defaultDataDir();
  const paths = daemonPaths(dataDir, options.socketPath);
  const existing = await tryConnect(options, paths);
  if (existing !== null) return existing;

  let spawnedChildExited = false;
  let spawnError: Error | null = null;
  let respawnsRemaining = 1;
  const spawnDetached = (): void => {
    const spec = options.spawnCommand ?? defaultDaemonSpawn({ dataDir: paths.dataDir, socketPath: paths.socketPath }, options.daemonArgs);
    spawnedChildExited = false;
    spawnError = null;
    const child = spawn(spec.command, spec.args, {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, ...(spec.env ?? {}) },
    });
    child.once("error", (err) => {
      spawnError = err;
      spawnedChildExited = true;
    });
    child.once("exit", () => {
      spawnedChildExited = true;
    });
    child.unref();
  };

  if (options.startDaemon !== undefined) {
    try {
      await options.startDaemon({ dataDir: paths.dataDir, socketPath: paths.socketPath });
    } catch (error) {
      if (!(error instanceof DaemonAlreadyRunningError)) throw error;
      // Another concurrent caller won the lock and started the daemon; fall through to connect to it.
    }
  } else {
    spawnDetached();
  }

  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  const interval = options.retryIntervalMs ?? 25;
  let exitWaitTicks = 0;
  while (Date.now() < deadline) {
    // Wait until both socket and humanTokenPath are ready (unless caller passed an explicit token or null).
    if (options.token !== undefined || existsSync(paths.humanTokenPath)) {
      const connected = await tryConnect(options, paths);
      if (connected !== null) return connected;
    }
    // Fail fast with the launch error if spawning the daemon executable itself failed (e.g. ENOENT/EACCES) and no
    // other daemon is already reachable.
    const launchError = spawnError as Error | null;
    if (launchError !== null) {
      const errCode = (launchError as NodeJS.ErrnoException).code;
      if (errCode === "ENOENT" || errCode === "EACCES" || respawnsRemaining === 0) {
        throw new Error(`Failed to launch pi-factoryd: ${launchError.message}`, { cause: launchError });
      }
      respawnsRemaining--;
      exitWaitTicks = 0;
      spawnDetached();
    } else if (options.startDaemon === undefined && spawnedChildExited && respawnsRemaining > 0) {
      // If our detached child exited (e.g. lost a startup race) and no winner became reachable after a brief grace
      // window, respawn once so transient races never stall until timeout.
      exitWaitTicks++;
      if (exitWaitTicks >= 8) {
        respawnsRemaining--;
        exitWaitTicks = 0;
        spawnDetached();
      }
    }
    await delay(interval);
  }
  throw new Error(`Timed out waiting for pi-factoryd at ${paths.socketPath}.`);
}
