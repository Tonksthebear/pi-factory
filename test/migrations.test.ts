// Append-only migrations, anchored by fixed forward index, and the lifecycle the database enforces.
import { describe, expect, it } from "vitest";
import { migrate, MigrationMismatch, openDatabase } from "../src/host/storage";
import type { StorageHost } from "../src/host/types";
import { MIGRATIONS } from "../src/store/migrations";
import { Store } from "../src/store/store";

const memoryStorage = (): StorageHost => {
  const db = openDatabase(":memory:");
  return { database: () => db, migrate };
};

describe("MIGRATIONS", () => {
  it("keeps its shipped statements at their fixed indexes", () => {
    expect(MIGRATIONS[0]).toMatch(/^CREATE TABLE projects \(/);
    expect(MIGRATIONS[1]).toMatch(/^CREATE TABLE project_checks \(/);
    expect(MIGRATIONS[2]).toMatch(/^CREATE TABLE tasks \(/);
    expect(MIGRATIONS[3]).toMatch(/^CREATE TRIGGER tasks_phase_transition BEFORE UPDATE OF phase ON tasks/);
    expect(MIGRATIONS[4]).toMatch(/^CREATE TABLE task_threads \(/);
    expect(MIGRATIONS[5]).toMatch(/^CREATE TABLE gate_runs \(/);
    expect(MIGRATIONS[6]).toBe("CREATE UNIQUE INDEX gate_runs_one_running ON gate_runs(task_key) WHERE status = 'running'");
    expect(MIGRATIONS[7]).toMatch(/^CREATE TABLE gate_results \(/);
    expect(MIGRATIONS[8]).toMatch(/^CREATE TABLE cards \(/);
    expect(MIGRATIONS[9]).toMatch(/^CREATE TABLE events \(/);
    expect(MIGRATIONS[10]).toBe("CREATE INDEX events_task ON events(task_key, id)");
    expect(MIGRATIONS[11]).toMatch(/^CREATE TABLE effects \(/);
    expect(MIGRATIONS[12]).toBe("CREATE INDEX effects_pending ON effects(status, id)");
    expect(MIGRATIONS[13]).toBe("ALTER TABLE effects ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
    expect(MIGRATIONS[14]).toMatch(/^CREATE TABLE thread_tokens \(/);
    expect(MIGRATIONS[15]).toMatch(/^CREATE TABLE stop_intents \(/);
    expect(MIGRATIONS[16]).toMatch(/^CREATE TABLE role_swaps \(/);
    expect(MIGRATIONS[17]).toBe("CREATE UNIQUE INDEX role_swaps_one_pending_task ON role_swaps(task_key, role) WHERE status = 'pending' AND task_key IS NOT NULL");
    expect(MIGRATIONS[18]).toBe("CREATE UNIQUE INDEX role_swaps_one_pending_delegate ON role_swaps(project_id) WHERE status = 'pending' AND role = 'delegate'");
    expect(MIGRATIONS[19]).toBe("CREATE UNIQUE INDEX role_swaps_one_pending_slice_lead ON role_swaps(project_id, stage_id) WHERE status = 'pending' AND role = 'lead' AND task_key IS NULL");
    expect(MIGRATIONS[20]).toMatch(/^CREATE TABLE project_delegates \(/);
    expect(MIGRATIONS[21]).toBe("ALTER TABLE tasks ADD COLUMN orchestrator_thread_id TEXT");
    expect(MIGRATIONS[22]).toBe("ALTER TABLE tasks ADD COLUMN lead_thread_id TEXT");
    expect(MIGRATIONS[23]).toBe("ALTER TABLE tasks ADD COLUMN lead_gen INTEGER NOT NULL DEFAULT 0");
    expect(MIGRATIONS[24]).toMatch(/^CREATE TABLE slices \(/);
    expect(MIGRATIONS[25]).toMatch(/^CREATE TABLE thread_watches \(/);
    expect(MIGRATIONS[26]).toBe("CREATE INDEX thread_watches_thread ON thread_watches(thread_id)");
    expect(MIGRATIONS[27]).toMatch(/^CREATE TABLE test_runs \(/);
    expect(MIGRATIONS[28]).toBe("CREATE INDEX test_runs_task_commit ON test_runs(task_key, commit_sha)");
    expect(MIGRATIONS[29]).toMatch(/^CREATE TRIGGER role_swaps_status_transition BEFORE UPDATE OF status ON role_swaps/);
    expect(MIGRATIONS[30]).toMatch(/^CREATE TRIGGER stop_intents_status_transition BEFORE UPDATE OF status ON stop_intents/);
    expect(MIGRATIONS[31]).toBe("ALTER TABLE role_swaps ADD COLUMN handoff_body TEXT");
    expect(MIGRATIONS[32]).toBe("ALTER TABLE role_swaps ADD COLUMN handoff_sent INTEGER NOT NULL DEFAULT 0");
    expect(MIGRATIONS[33]).toBe("ALTER TABLE effects ADD COLUMN role TEXT");
    expect(MIGRATIONS[34]).toMatch(/^CREATE TABLE pipelines \(/);
    expect(MIGRATIONS[35]).toBe("ALTER TABLE projects ADD COLUMN default_pipeline_id TEXT");
    expect(MIGRATIONS[36]).toBe("ALTER TABLE projects ADD COLUMN base_branch TEXT");
    expect(MIGRATIONS[37]).toBe("ALTER TABLE projects ADD COLUMN max_workers INTEGER");
    expect(MIGRATIONS[38]).toBe("ALTER TABLE projects ADD COLUMN protected_paths_json TEXT NOT NULL DEFAULT '[]'");
    expect(MIGRATIONS[39]).toBe("ALTER TABLE projects ADD COLUMN shared_paths_json TEXT NOT NULL DEFAULT '[]'");
    expect(MIGRATIONS[40]).toBe("ALTER TABLE projects ADD COLUMN overlap_policy TEXT NOT NULL DEFAULT 'run' CHECK (overlap_policy IN ('run', 'wait'))");
    expect(MIGRATIONS[41]).toMatch(/^CREATE TABLE project_role_agents \(/);
    expect(MIGRATIONS[42]).toBe("ALTER TABLE tasks ADD COLUMN scope_json TEXT NOT NULL DEFAULT '[]'");
    expect(MIGRATIONS[43]).toBe("ALTER TABLE tasks ADD COLUMN exclusive INTEGER NOT NULL DEFAULT 0");
    expect(MIGRATIONS[44]).toBe("ALTER TABLE tasks ADD COLUMN protected_paths_json TEXT NOT NULL DEFAULT '[]'");
    expect(MIGRATIONS[45]).toBe("ALTER TABLE tasks ADD COLUMN pipeline_id TEXT");
    expect(MIGRATIONS[46]).toBe("DROP TRIGGER tasks_phase_transition");
    expect(MIGRATIONS[47]).toMatch(/^CREATE TRIGGER tasks_phase_transition BEFORE UPDATE OF phase ON tasks/);
    expect(MIGRATIONS[48]).toMatch(/^CREATE TABLE prefix_sequences \(/);
    expect(MIGRATIONS[49]).toMatch(/^INSERT OR IGNORE INTO prefix_sequences/);
    expect(MIGRATIONS[50]).toBe("ALTER TABLE tasks ADD COLUMN parent_key TEXT REFERENCES tasks(key)");
    expect(MIGRATIONS[51]).toBe("CREATE INDEX tasks_parent ON tasks(parent_key)");
    expect(MIGRATIONS[52]).toBe("ALTER TABLE tasks ADD COLUMN slot_waiting INTEGER NOT NULL DEFAULT 0");
    expect(MIGRATIONS[53]).toMatch(/^CREATE TABLE thread_watches_v2 \(/);
    expect(MIGRATIONS[54]).toMatch(/^INSERT INTO thread_watches_v2/);
    expect(MIGRATIONS[55]).toBe("DROP TABLE thread_watches");
    expect(MIGRATIONS[56]).toBe("ALTER TABLE thread_watches_v2 RENAME TO thread_watches");
    expect(MIGRATIONS[57]).toBe("CREATE INDEX thread_watches_thread ON thread_watches(thread_id)");
    expect(MIGRATIONS[58]).toBe("ALTER TABLE slices ADD COLUMN scope_json TEXT NOT NULL DEFAULT '[]'");
    expect(MIGRATIONS[59]).toBe("ALTER TABLE slices ADD COLUMN labels_json TEXT NOT NULL DEFAULT '[]'");
    expect(MIGRATIONS[60]).toBe("ALTER TABLE tasks ADD COLUMN slice_id INTEGER REFERENCES slices(id)");
    expect(MIGRATIONS[61]).toMatch(/^ALTER TABLE cards ADD COLUMN holder_kind TEXT NOT NULL DEFAULT 'human'/);
    expect(MIGRATIONS[62]).toBe("ALTER TABLE cards ADD COLUMN holder_thread_id TEXT");
    expect(MIGRATIONS[63]).toBe("ALTER TABLE cards ADD COLUMN hand_up_reason TEXT");
    expect(MIGRATIONS[64]).toBe("ALTER TABLE cards ADD COLUMN stop_card INTEGER NOT NULL DEFAULT 0");
    expect(MIGRATIONS[65]).toBe("ALTER TABLE cards ADD COLUMN escalation_json TEXT NOT NULL DEFAULT '[]'");
    expect(MIGRATIONS[66]).toBe("ALTER TABLE cards ADD COLUMN person_only INTEGER NOT NULL DEFAULT 0");
    expect(MIGRATIONS[67]).toMatch(/^CREATE TABLE thread_deliveries \(/);
    expect(MIGRATIONS[68]).toBe("CREATE INDEX thread_deliveries_pending ON thread_deliveries(status, id)");
    expect(MIGRATIONS[69]).toBe("ALTER TABLE thread_watches ADD COLUMN interactive_cursor INTEGER NOT NULL DEFAULT 0");
    expect(MIGRATIONS[70]).toBe("ALTER TABLE effects ADD COLUMN card_id TEXT REFERENCES cards(id)");
    expect(MIGRATIONS[71]).toMatch(/^CREATE TABLE tasks_v2 \(/);
    expect(MIGRATIONS[72]).toMatch(/^CREATE TABLE task_threads_v2 \(/);
    expect(MIGRATIONS[73]).toMatch(/^CREATE TABLE effects_v2 \(/);
    expect(MIGRATIONS[74]).toMatch(/^CREATE TABLE task_amendments \(/);
    expect(MIGRATIONS[75]).toMatch(/^CREATE TABLE task_rework_links \(/);
    expect(MIGRATIONS[76]).toBe("ALTER TABLE gate_runs ADD COLUMN submitter_model_json TEXT");
    expect(MIGRATIONS[77]).toMatch(/^CREATE TABLE project_person_notes \(/);
  });

  it("creates push_subscriptions with the expected columns and unique endpoint constraint at migration 78", () => {
    const db = openDatabase(":memory:");
    migrate(db, MIGRATIONS.slice(0, 79));
    const cols = (db.prepare("PRAGMA table_info(push_subscriptions)").all() as Array<{ name: string; notnull: number; pk: number }>).map(
      (c) => ({ name: c.name, notnull: c.notnull, pk: c.pk }),
    );
    expect(cols).toEqual([
      { name: "id", notnull: 0, pk: 1 },
      { name: "endpoint", notnull: 1, pk: 0 },
      { name: "p256dh", notnull: 1, pk: 0 },
      { name: "auth", notnull: 1, pk: 0 },
      { name: "label", notnull: 0, pk: 0 },
      { name: "created_at", notnull: 1, pk: 0 },
      { name: "last_success_at", notnull: 0, pk: 0 },
      { name: "last_error", notnull: 0, pk: 0 },
    ]);
    const indexes = db.prepare("PRAGMA index_list(push_subscriptions)").all() as Array<{ name: string; unique: number }>;
    const uniqueEndpoint = indexes.some((idx) => {
      if (idx.unique !== 1) return false;
      const info = db.prepare(`PRAGMA index_info('${idx.name}')`).all() as Array<{ name: string }>;
      return info.length === 1 && info[0]!.name === "endpoint";
    });
    expect(uniqueEndpoint).toBe(true);
  });

  it("applies the rest to a database that has the first ones, and is idempotent", () => {
    const db = openDatabase(":memory:");
    migrate(db, MIGRATIONS.slice(0, 3));
    expect((db.prepare("SELECT count(*) AS n FROM factory_migrations").get() as { n: number }).n).toBe(3);
    migrate(db, MIGRATIONS);
    migrate(db, MIGRATIONS);
    expect((db.prepare("SELECT idx FROM factory_migrations ORDER BY idx").all() as { idx: number }[]).map((row) => row.idx)).toEqual(MIGRATIONS.map((_, index) => index));
  });

  it("refuses an edited, reordered or unknown migration before applying anything", () => {
    const db = openDatabase(":memory:");
    migrate(db, MIGRATIONS.slice(0, 2));
    const edited = [MIGRATIONS[0]!, `${MIGRATIONS[1]!} `, ...MIGRATIONS.slice(2)];
    expect(() => migrate(db, edited)).toThrow(MigrationMismatch);
    expect(() => migrate(db, [MIGRATIONS[1]!, MIGRATIONS[0]!])).toThrow(/append-only/);
    expect(() => migrate(db, MIGRATIONS.slice(0, 1))).toThrow(/newer than this build/);
    expect((db.prepare("SELECT count(*) AS n FROM factory_migrations").get() as { n: number }).n).toBe(2);
  });
});

describe("the task lifecycle in the database", () => {
  const setup = () => {
    const store = new Store(memoryStorage(), () => 1);
    store.insertProject({ id: "p", repoPath: "/r", keyPrefix: "P", defaultPipelineJson: null });
    store.insertTask({ key: "P-1", projectId: "p", seq: 1, title: "t", brief: "b", proofsJson: "[]", pipelineJson: "{}" });
    return store;
  };

  it("allows the lifecycle's transitions", () => {
    const store = setup();
    for (const phase of ["building", "gating", "building", "gating", "merging", "building", "gating", "merging", "done"] as const) {
      store.updateTask("P-1", { phase });
      expect(store.task("P-1")!.phase).toBe(phase);
    }
  });

  it("allows gating -> done for non-merging pipelines", () => {
    const store = setup();
    store.updateTask("P-1", { phase: "building" });
    store.updateTask("P-1", { phase: "gating" });
    store.updateTask("P-1", { phase: "done" });
    expect(store.task("P-1")!.phase).toBe("done");
  });

  it("allows drafting and shaping transitions and refuses illegal jumps", () => {
    const store = setup();
    store.insertTask({ key: "P-2", projectId: "p", seq: 2, title: "draft", brief: "b", proofsJson: "[]", pipelineJson: "{}", phase: "drafting" });
    expect(() => store.updateTask("P-2", { phase: "building" })).toThrow(/illegal task phase transition/);
    store.updateTask("P-2", { phase: "queued" });
    expect(store.task("P-2")!.phase).toBe("queued");

    store.insertTask({ key: "P-3", projectId: "p", seq: 3, title: "ticket", brief: "b", proofsJson: "[]", pipelineJson: "{}", phase: "shaping", request: "Fix bug" });
    expect(() => store.updateTask("P-3", { phase: "done" })).toThrow(/illegal task phase transition/);
    store.updateTask("P-3", { phase: "gating" });
    store.updateTask("P-3", { phase: "shaping" });
    store.updateTask("P-3", { phase: "queued" });
    expect(store.task("P-3")!.phase).toBe("queued");
  });

  it("refuses any other transition, and a phase it does not know", () => {
    const store = setup();
    expect(() => store.updateTask("P-1", { phase: "done" })).toThrow(/illegal task phase transition/);
    expect(() => store.updateTask("P-1", { phase: "merging" })).toThrow(/illegal task phase transition/);
    store.updateTask("P-1", { phase: "building" });
    store.updateTask("P-1", { phase: "gating" });
    store.updateTask("P-1", { phase: "merging" });
    expect(() => store.updateTask("P-1", { phase: "cancelled" })).toThrow(/illegal task phase transition/);
    store.updateTask("P-1", { phase: "done" });
    expect(() => store.updateTask("P-1", { phase: "building" })).toThrow(/illegal task phase transition/);
    expect(() => store.db.prepare("UPDATE tasks SET phase = 'paused' WHERE key = 'P-1'").run()).toThrow();
  });

  it("settles an effect once: done or failed only from pending, and failed back to pending only by a requeue", () => {
    const store = setup();
    const id = store.insertEffect({ taskKey: "P-1", kind: "message", threadId: "1", body: "hi" });
    expect(store.failEffect(id, "boom", 2)).toBe("pending");
    expect(store.effect(id)).toMatchObject({ status: "pending", attempts: 1, error: "boom" });
    expect(store.failEffect(id, "boom again", 2)).toBe("failed");
    expect(store.settleEffect(id)).toBe(false);
    expect(store.failEffect(id, "late", 2)).toBeNull();
    expect(store.requeueFailedEffects().map((effect) => effect.id)).toEqual([id]);
    expect(store.effect(id)).toMatchObject({ status: "pending", attempts: 0 });
    expect(store.settleEffect(id)).toBe(true);
    expect(store.settleEffect(id)).toBe(false);
    expect(store.requeueFailedEffects()).toEqual([]);
    expect(() => store.db.prepare("UPDATE effects SET status = 'lost' WHERE id = ?").run(id)).toThrow();
  });

  it("holds at most one running gate run per task", () => {
    const store = setup();
    store.insertRun({ taskKey: "P-1", stageIndex: 0, round: 1, commit: "a" });
    expect(() => store.insertRun({ taskKey: "P-1", stageIndex: 0, round: 2, commit: "b" })).toThrow(/UNIQUE/);
  });

  it("enforces role_swaps and stop_intents status transitions in the database", () => {
    const store = setup();
    store.addStopIntent({ threadId: "t1", taskKey: "P-1", kind: "retire", strict: true });
    expect(store.confirmStopIntent("t1")).toBe(true);
    expect(() => store.db.prepare("UPDATE stop_intents SET status = 'pending' WHERE thread_id = 't1'").run()).toThrow(/illegal stop_intent status transition/);

    store.addRoleSwap({
      id: "swap_1",
      role: "worker",
      taskKey: "P-1",
      projectId: "p",
      stageId: "build",
      round: 0,
      fromThreadId: "t1",
      providerId: "alpha",
      model: "alpha-coder-3",
      reason: "test",
      actorKind: "human",
      actorThreadId: null,
      reservedWatchIds: [],
      retainedWatches: [],
    });
    // At most one pending swap per (task_key, role).
    expect(() =>
      store.addRoleSwap({
        id: "swap_2",
        role: "worker",
        taskKey: "P-1",
        projectId: "p",
        stageId: "build",
        round: 0,
        fromThreadId: "t1",
        providerId: "alpha",
        model: "alpha-coder-3",
        reason: "dup",
        actorKind: "human",
        actorThreadId: null,
        reservedWatchIds: [],
        retainedWatches: [],
      }),
    ).toThrow(/UNIQUE/);
    expect(store.completeRoleSwap("swap_1", "t2", [])).toBe(true);
    expect(() => store.db.prepare("UPDATE role_swaps SET status = 'pending' WHERE id = 'swap_1'").run()).toThrow(/illegal role_swap status transition/);
  });

  it("applies migration 77 (project_person_notes) on an existing pre-77 database and replaces one note per project", () => {
    const db = openDatabase(":memory:");
    // Anchor at fixed forward index 77 (all migrations 0..76 applied first).
    migrate(db, MIGRATIONS.slice(0, 77));
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_person_notes'").get(),
    ).toBeUndefined();

    // Now apply full MIGRATIONS including index 77.
    migrate(db, MIGRATIONS);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_person_notes'").get(),
    ).toBeDefined();

    let now = 1_700_000_000_000;
    const store = new Store({ database: () => db, migrate }, () => now);
    store.insertProject({ id: "pif", repoPath: "/tmp/pif", keyPrefix: "PIF", defaultPipelineJson: null });

    const first = store.setProjectPersonNote("pif", {
      authorThreadId: "del-1",
      authorLabel: "delegate (del-1)",
      body: "Initial status update.",
    });
    expect(first).toEqual({
      project: "pif",
      author_thread_id: "del-1",
      author_label: "delegate (del-1)",
      body: "Initial status update.",
      updated_at: 1_700_000_000_000,
    });

    now += 60_000;
    const second = store.setProjectPersonNote("pif", {
      authorThreadId: "del-2",
      authorLabel: "delegate (del-2)",
      body: "Replaced with newer status.",
    });
    expect(second.body).toBe("Replaced with newer status.");
    expect(second.author_thread_id).toBe("del-2");
    expect(second.updated_at).toBe(1_700_000_060_000);
    expect(store.listProjectPersonNotes()).toHaveLength(1);
    expect(store.projectPersonNote("pif")).toEqual(second);
  });
});
