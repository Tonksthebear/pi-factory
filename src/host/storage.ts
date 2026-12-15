// The Factory's own SQLite database (better-sqlite3: synchronous, so a guarded write never waits) and its migration
// runner. Append-only: the runner records each applied statement's text and refuses a database whose recorded text
// differs from the list it is given (an edited or reordered migration), before it applies anything.
import Database from "better-sqlite3";
import type { SqlDatabase, StorageHost } from "./types.js";

export class MigrationMismatch extends Error {
  override name = "MigrationMismatch";
}

export function migrate(db: SqlDatabase, migrations: readonly string[]): void {
  db.exec(`CREATE TABLE IF NOT EXISTS factory_migrations (
    idx INTEGER PRIMARY KEY,
    sql TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  )`);
  const applied = db.prepare("SELECT idx, sql FROM factory_migrations ORDER BY idx").all() as { idx: number; sql: string }[];
  if (applied.length > migrations.length) {
    throw new MigrationMismatch(`The database has ${applied.length} migrations applied, but this build knows only ${migrations.length}: it is newer than this build.`);
  }
  applied.forEach((row, position) => {
    if (row.idx !== position) throw new MigrationMismatch(`The migration record has a gap at ${position}.`);
    if (row.sql !== migrations[position]) {
      throw new MigrationMismatch(`Migration ${position} differs from the one this database applied. Migrations are append-only: add a new migration instead of editing or reordering one.`);
    }
  });
  const insert = db.prepare("INSERT INTO factory_migrations (idx, sql, applied_at) VALUES (?, ?, ?)");
  for (let idx = applied.length; idx < migrations.length; idx += 1) {
    const sql = migrations[idx]!;
    db.transaction(() => {
      db.exec(sql);
      insert.run(idx, sql, Date.now());
    })();
  }
}

/** Open a better-sqlite3 database with the Factory's pragmas. `:memory:` works for tests. */
export function openDatabase(path: string): SqlDatabase {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  return db as unknown as SqlDatabase;
}

export class SqliteStorageHost implements StorageHost {
  #db: SqlDatabase | null = null;
  constructor(private readonly path: string) {}
  database(): SqlDatabase {
    this.#db ??= openDatabase(this.path);
    return this.#db;
  }
  migrate(db: SqlDatabase, migrations: readonly string[]): void {
    migrate(db, migrations);
  }
  close(): void {
    this.#db?.close();
    this.#db = null;
  }
}
