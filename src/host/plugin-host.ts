// PiPluginHost: the FactoryHost a Pi process or pi-factoryd daemon runs the Factory on. Threads, agent tools and
// the model catalog come from either pi-durable (PiDurableThreads, default) or the pure-MIT ACP host adapter
// (AcpThreadsHost); worktrees and checks come from local git (GitEnvironments, GitWorkspace); the Factory's own
// state comes from a SQLite file next to the threads' file.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { AcpThreadsHost, type AcpThreadsOptions } from "./acp.js";
import { GitEnvironments, GitWorkspace } from "./git.js";
import { PiDurableThreads, type PiDurableOptions } from "./pi-durable.js";
import { SqliteStorageHost } from "./storage.js";
import type { EventsHost, FactoryEvent, FactoryHost } from "./types.js";

export const PI_FACTORY_HOST_MODE_ENV = "PI_FACTORY_HOST_MODE";
export const PI_FACTORY_ACP_COMMAND_ENV = "PI_FACTORY_ACP_COMMAND";
export const PI_FACTORY_ACP_ARGS_ENV = "PI_FACTORY_ACP_ARGS";

export type FactoryHostMode = "durable" | "acp";

export type PluginThreadsBackend = PiDurableThreads | AcpThreadsHost;

export function resolveHostMode(
  override?: FactoryHostMode,
  env: NodeJS.ProcessEnv = process.env,
): FactoryHostMode {
  if (override !== undefined) return override;
  const raw = env[PI_FACTORY_HOST_MODE_ENV]?.trim().toLowerCase();
  if (!raw || raw === "durable") return "durable";
  if (raw === "acp") return "acp";
  throw new Error(`Invalid ${PI_FACTORY_HOST_MODE_ENV} "${raw}": expected "durable" or "acp".`);
}

export function parseAcpArgs(raw: string | undefined): string[] {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return [];
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`Invalid ${PI_FACTORY_ACP_ARGS_ENV} JSON array: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
      throw new Error(`Invalid ${PI_FACTORY_ACP_ARGS_ENV}: JSON value must be an array of strings.`);
    }
    return parsed;
  }
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;
  let hasToken = false;
  for (const ch of trimmed) {
    if (escaping) {
      current += ch;
      escaping = false;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      hasToken = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (escaping) {
    throw new Error(`Invalid ${PI_FACTORY_ACP_ARGS_ENV}: trailing escape character.`);
  }
  if (quote !== null) {
    throw new Error(`Invalid ${PI_FACTORY_ACP_ARGS_ENV}: unclosed quote (${quote}).`);
  }
  if (hasToken) args.push(current);
  return args;
}

export class LocalEvents implements EventsHost {
  readonly #listeners = new Set<(event: FactoryEvent) => void>();
  emit(event: FactoryEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // A listener's failure is its own: the Factory's write already happened.
      }
    }
  }
  subscribe(listener: (event: FactoryEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}

export interface DurablePluginHostOptions extends Omit<PiDurableOptions, "path"> {
  hostMode?: "durable";
  /** The directory that holds factory.sqlite and threads.sqlite. */
  dataDir: string;
}

export interface AcpPluginHostOptions extends Omit<AcpThreadsOptions, "path" | "command"> {
  hostMode?: "acp";
  /** The directory that holds factory.sqlite and acp-threads.sqlite. */
  dataDir: string;
  /** Optional ACP command override; defaults to PI_FACTORY_ACP_COMMAND. */
  command?: string;
}

export type PiPluginHostOptions = DurablePluginHostOptions | AcpPluginHostOptions;

export class PiPluginHost implements FactoryHost {
  readonly events = new LocalEvents();

  private constructor(
    readonly storage: SqliteStorageHost,
    readonly environments: GitEnvironments,
    readonly workspace: GitWorkspace,
    private readonly backend: PluginThreadsBackend,
    private readonly clock: () => number,
  ) {}

  static async open(options: PiPluginHostOptions): Promise<PiPluginHost> {
    const hostMode = resolveHostMode(options.hostMode);
    mkdirSync(options.dataDir, { recursive: true });
    let backend: PluginThreadsBackend;
    if (hostMode === "acp") {
      const acpOpts = options as AcpPluginHostOptions;
      const command = (acpOpts.command ?? process.env[PI_FACTORY_ACP_COMMAND_ENV])?.trim();
      if (!command) {
        throw new Error(`${PI_FACTORY_ACP_COMMAND_ENV} is required when ${PI_FACTORY_HOST_MODE_ENV}=acp.`);
      }
      const args = acpOpts.args ?? parseAcpArgs(process.env[PI_FACTORY_ACP_ARGS_ENV]);
      backend = await AcpThreadsHost.open({
        path: join(options.dataDir, "acp-threads.sqlite"),
        command,
        args,
        protectedDir: acpOpts.protectedDir ?? options.dataDir,
        ...(acpOpts.env === undefined ? {} : { env: acpOpts.env }),
        ...(acpOpts.now === undefined ? {} : { now: acpOpts.now }),
        ...(acpOpts.threadEnv === undefined ? {} : { threadEnv: acpOpts.threadEnv }),
        ...(acpOpts.autoResume === undefined ? {} : { autoResume: acpOpts.autoResume }),
        ...(acpOpts.cancelTimeoutMs === undefined ? {} : { cancelTimeoutMs: acpOpts.cancelTimeoutMs }),
        ...(acpOpts.shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs: acpOpts.shutdownTimeoutMs }),
        ...(acpOpts.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: acpOpts.requestTimeoutMs }),
        ...(acpOpts.onReport === undefined ? {} : { onReport: acpOpts.onReport }),
      });
    } else {
      const durableOpts = options as DurablePluginHostOptions;
      if (durableOpts.models === undefined) {
        throw new Error("PiPluginHost.open requires `models` when hostMode is \"durable\".");
      }
      const { dataDir, hostMode: _hostMode, ...durable } = durableOpts;
      backend = await PiDurableThreads.open({ ...durable, path: join(dataDir, "threads.sqlite") });
    }
    return new PiPluginHost(
      new SqliteStorageHost(join(options.dataDir, "factory.sqlite")),
      new GitEnvironments({ protectedDir: options.dataDir }),
      new GitWorkspace({ protectedDir: options.dataDir }),
      backend,
      options.now ?? Date.now,
    );
  }

  get threads(): PluginThreadsBackend {
    return this.backend;
  }
  get agents(): PluginThreadsBackend {
    return this.backend;
  }
  get providers(): PluginThreadsBackend {
    return this.backend;
  }

  now(): number {
    return this.clock();
  }

  async close(): Promise<void> {
    await this.backend.close();
    this.storage.close();
  }
}
