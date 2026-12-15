// OS-enforced exclusive daemon lock backed by SQLite PRAGMA locking_mode = EXCLUSIVE (POSIX fcntl kernel lock).
// Ownership and release on process exit or SIGKILL are enforced by the OS kernel: there are no stale lock files to
// unlink and no pathname takeover races. Same-process contenders are additionally serialized by an in-process Set.
import { resolve } from "node:path";
import Database from "better-sqlite3";

export class DaemonAlreadyRunningError extends Error {
  override name = "DaemonAlreadyRunningError";
  constructor(
    readonly pid: number,
    readonly socketPath: string,
  ) {
    super(`pi-factoryd is already running (pid ${pid}) at ${socketPath}.`);
  }
}

const inProcessLocks = new Set<string>();
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

export class DaemonLock {
  #released = false;

  private constructor(
    readonly lockPath: string,
    private readonly canonicalPath: string,
    private readonly db: Database.Database,
  ) {}

  static acquire(lockPath: string, socketPath: string): DaemonLock {
    const canonical = resolve(lockPath);
    if (inProcessLocks.has(canonical)) {
      throw new DaemonAlreadyRunningError(process.pid, socketPath);
    }

    // Retry briefly with randomized jitter on SQLITE_BUSY/SQLITE_LOCKED after closing the connection so two processes
    // racing to initialize a brand-new 0-byte lock file cannot mutually deadlock on SQLite's SHARED -> EXCLUSIVE
    // upgrade and both exit. If a live daemon already holds locking_mode = EXCLUSIVE, every retry still sees BUSY and
    // throws DaemonAlreadyRunningError cleanly.
    const maxAttempts = 6;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const db = new Database(canonical, { timeout: 100 });
      try {
        db.pragma("locking_mode = EXCLUSIVE");
        // A write transaction under locking_mode = EXCLUSIVE acquires and retains the OS-level fcntl EXCLUSIVE lock
        // until db.close() or process termination (including SIGKILL).
        db.exec("BEGIN EXCLUSIVE");
        db.exec("CREATE TABLE IF NOT EXISTS lock_owner (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL)");
        db.prepare("INSERT OR REPLACE INTO lock_owner (id, pid) VALUES (1, ?)").run(process.pid);
        db.exec("COMMIT");
        inProcessLocks.add(canonical);
        return new DaemonLock(lockPath, canonical, db);
      } catch (error) {
        try {
          db.close();
        } catch {
          // Ignore close error on failed acquire.
        }
        const code = (error as { code?: string }).code;
        if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
          if (attempt < maxAttempts) {
            sleepSync(15 + Math.floor(Math.random() * 45));
            continue;
          }
          throw new DaemonAlreadyRunningError(0, socketPath);
        }
        throw error;
      }
    }
    throw new DaemonAlreadyRunningError(0, socketPath);
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    inProcessLocks.delete(this.canonicalPath);
    try {
      this.db.close();
    } catch {
      // Ignore close errors during shutdown.
    }
  }
}
