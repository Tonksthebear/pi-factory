// PiPluginHost: the FactoryHost a Pi process runs the Factory on. Durable threads, agent tools and the model catalog
// come from pi-durable (PiDurableThreads); worktrees and checks from local git (GitEnvironments, GitWorkspace); the
// Factory's own state from a SQLite file next to the threads' file.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { GitEnvironments, GitWorkspace } from "./git.js";
import { PiDurableThreads, type PiDurableOptions } from "./pi-durable.js";
import { SqliteStorageHost } from "./storage.js";
import type { EventsHost, FactoryEvent, FactoryHost } from "./types.js";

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

export interface PiPluginHostOptions extends Omit<PiDurableOptions, "path"> {
  /** The directory that holds factory.sqlite and threads.sqlite. */
  dataDir: string;
}

export class PiPluginHost implements FactoryHost {
  readonly events = new LocalEvents();

  private constructor(
    readonly storage: SqliteStorageHost,
    readonly environments: GitEnvironments,
    readonly workspace: GitWorkspace,
    private readonly durable: PiDurableThreads,
    private readonly clock: () => number,
  ) {}

  static async open(options: PiPluginHostOptions): Promise<PiPluginHost> {
    mkdirSync(options.dataDir, { recursive: true });
    const { dataDir, ...durable } = options;
    const threads = await PiDurableThreads.open({ ...durable, path: join(dataDir, "threads.sqlite") });
    return new PiPluginHost(
      new SqliteStorageHost(join(dataDir, "factory.sqlite")),
      new GitEnvironments({ protectedDir: dataDir }),
      new GitWorkspace({ protectedDir: dataDir }),
      threads,
      options.now ?? Date.now,
    );
  }

  get threads() {
    return this.durable;
  }
  get agents() {
    return this.durable;
  }
  get providers() {
    return this.durable;
  }

  now(): number {
    return this.clock();
  }

  async close(): Promise<void> {
    await this.durable.close();
    this.storage.close();
  }
}
