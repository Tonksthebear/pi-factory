// Append-only: never edit or reorder a shipped statement. The migration runner (src/host/storage.ts migrate) records
// each applied statement's text and refuses a database whose record differs, so an edit fails loudly. Tests anchor
// statements by their fixed forward index (MIGRATIONS[n]), never by an offset from the end.

export const TASK_PHASES = ["drafting", "shaping", "queued", "building", "gating", "merging", "done", "cancelled"] as const;
export type TaskPhase = (typeof TASK_PHASES)[number];

export const MIGRATIONS: readonly string[] = [
  // 0
  `CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    repo_path TEXT NOT NULL,
    key_prefix TEXT NOT NULL UNIQUE,
    next_seq INTEGER NOT NULL DEFAULT 1,
    default_pipeline_json TEXT,
    created_at INTEGER NOT NULL
  )`,
  // 1
  `CREATE TABLE project_checks (
    project_id TEXT NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL,
    command TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, name)
  )`,
  // 2
  `CREATE TABLE tasks (
    key TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    seq INTEGER NOT NULL,
    title TEXT NOT NULL,
    brief TEXT NOT NULL,
    proofs_json TEXT NOT NULL,
    pipeline_json TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('queued', 'building', 'gating', 'merging', 'done', 'cancelled')),
    stage_index INTEGER NOT NULL DEFAULT 0,
    round INTEGER NOT NULL DEFAULT 0,
    worker_thread_id TEXT,
    branch TEXT,
    checkout_path TEXT,
    base_branch TEXT,
    base_commit TEXT,
    submitted_commit TEXT,
    summary TEXT,
    evidence_json TEXT,
    merged_commit TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (project_id, seq)
  )`,
  // 3: the task lifecycle, enforced by the database: any other phase change aborts the write.
  `CREATE TRIGGER tasks_phase_transition BEFORE UPDATE OF phase ON tasks
  WHEN NEW.phase <> OLD.phase AND NOT (
    (OLD.phase = 'queued' AND NEW.phase IN ('building', 'cancelled')) OR
    (OLD.phase = 'building' AND NEW.phase IN ('gating', 'cancelled')) OR
    (OLD.phase = 'gating' AND NEW.phase IN ('building', 'merging', 'cancelled')) OR
    (OLD.phase = 'merging' AND NEW.phase IN ('done', 'building'))
  )
  BEGIN
    SELECT RAISE(ABORT, 'factory: illegal task phase transition');
  END`,
  // 4
  `CREATE TABLE task_threads (
    thread_id TEXT PRIMARY KEY,
    task_key TEXT NOT NULL REFERENCES tasks(key),
    kind TEXT NOT NULL CHECK (kind IN ('worker', 'reviewer')),
    stage_index INTEGER NOT NULL,
    retired INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  // 5
  `CREATE TABLE gate_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_key TEXT NOT NULL REFERENCES tasks(key),
    stage_index INTEGER NOT NULL,
    round INTEGER NOT NULL,
    commit_sha TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'passed', 'failed', 'cancelled')),
    item_index INTEGER NOT NULL DEFAULT 0,
    waiting_thread_id TEXT,
    waiting_card_id TEXT,
    created_at INTEGER NOT NULL,
    ended_at INTEGER,
    UNIQUE (task_key, stage_index, round)
  )`,
  // 6: at most one running gate run per task.
  `CREATE UNIQUE INDEX gate_runs_one_running ON gate_runs(task_key) WHERE status = 'running'`,
  // 7
  `CREATE TABLE gate_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL REFERENCES gate_runs(id),
    item_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('check', 'question')),
    outcome TEXT NOT NULL CHECK (outcome IN ('pass', 'fail')),
    respondent TEXT NOT NULL,
    output TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (run_id, item_id)
  )`,
  // 8
  `CREATE TABLE cards (
    id TEXT PRIMARY KEY,
    task_key TEXT NOT NULL REFERENCES tasks(key),
    kind TEXT NOT NULL CHECK (kind IN ('ask', 'gate')),
    thread_id TEXT,
    run_id INTEGER REFERENCES gate_runs(id),
    item_id TEXT,
    question TEXT NOT NULL,
    options_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'cancelled')),
    answer TEXT,
    note TEXT,
    answered_by TEXT,
    created_at INTEGER NOT NULL,
    answered_at INTEGER
  )`,
  // 9
  `CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_key TEXT REFERENCES tasks(key),
    kind TEXT NOT NULL,
    actor TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  // 10
  `CREATE INDEX events_task ON events(task_key, id)`,
  // 11: the outbox. A side effect a state change implies (a message to a thread, a worker's start, a thread's stop, a
  // finished task's cleanup) is written in the same transaction as the change, and delivered after it; recover()
  // delivers what a crash left pending.
  `CREATE TABLE effects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_key TEXT NOT NULL REFERENCES tasks(key),
    kind TEXT NOT NULL CHECK (kind IN ('message', 'start_worker', 'stop_thread', 'cleanup')),
    thread_id TEXT,
    stage_index INTEGER,
    body TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
    error TEXT,
    created_at INTEGER NOT NULL,
    done_at INTEGER
  )`,
  // 12
  `CREATE INDEX effects_pending ON effects(status, id)`,
  // 13: how many deliveries of an effect failed; it stays pending until EFFECT_ATTEMPTS, then fails until a recover().
  `ALTER TABLE effects ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`,
  // 14: per-thread bearer tokens for server-side vouched caller identity over the daemon socket.
  `CREATE TABLE thread_tokens (
    token_hash TEXT PRIMARY KEY,
    token TEXT NOT NULL,
    thread_id TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  )`,
  // 15: durable stop intents for strict idle-guarded swap retirement and cancellation stops.
  `CREATE TABLE stop_intents (
    thread_id TEXT PRIMARY KEY,
    task_key TEXT REFERENCES tasks(key),
    kind TEXT NOT NULL CHECK (kind IN ('retire', 'cancel', 'respondent')),
    strict INTEGER NOT NULL DEFAULT 0,
    stage_index INTEGER,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'taken')),
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at INTEGER NOT NULL,
    ended_at INTEGER
  )`,
  // 16: durable role swap records across worker, respondent, orchestrator, delegate, and lead roles.
  `CREATE TABLE role_swaps (
    id TEXT PRIMARY KEY,
    request_id TEXT UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('worker', 'respondent', 'orchestrator', 'delegate', 'lead')),
    task_key TEXT REFERENCES tasks(key),
    project_id TEXT NOT NULL REFERENCES projects(id),
    stage_id TEXT,
    round INTEGER,
    from_thread_id TEXT NOT NULL,
    to_thread_id TEXT,
    provider_id TEXT NOT NULL,
    model TEXT NOT NULL,
    reason TEXT NOT NULL,
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human', 'agent')),
    actor_thread_id TEXT,
    reserved_watch_ids_json TEXT NOT NULL DEFAULT '[]',
    transferred_watch_ids_json TEXT,
    retained_watches_json TEXT NOT NULL DEFAULT '[]',
    meta_json TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'adopted', 'superseded')),
    superseded_reason TEXT,
    created_at INTEGER NOT NULL,
    completed_at INTEGER
  )`,
  // 17: at most one pending swap per task and role.
  `CREATE UNIQUE INDEX role_swaps_one_pending_task ON role_swaps(task_key, role) WHERE status = 'pending' AND task_key IS NOT NULL`,
  // 18: at most one pending delegate swap per project.
  `CREATE UNIQUE INDEX role_swaps_one_pending_delegate ON role_swaps(project_id) WHERE status = 'pending' AND role = 'delegate'`,
  // 19: at most one pending slice lead swap per project and slice.
  `CREATE UNIQUE INDEX role_swaps_one_pending_slice_lead ON role_swaps(project_id, stage_id) WHERE status = 'pending' AND role = 'lead' AND task_key IS NULL`,
  // 20: project delegate binding with monotonic generation.
  `CREATE TABLE project_delegates (
    project_id TEXT PRIMARY KEY REFERENCES projects(id),
    thread_id TEXT NOT NULL,
    provider_id TEXT,
    model TEXT,
    gen INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  )`,
  // 21: optional task orchestrator binding.
  `ALTER TABLE tasks ADD COLUMN orchestrator_thread_id TEXT`,
  // 22: optional task lead binding.
  `ALTER TABLE tasks ADD COLUMN lead_thread_id TEXT`,
  // 23: monotonic task lead generation for atomic adoption checks.
  `ALTER TABLE tasks ADD COLUMN lead_gen INTEGER NOT NULL DEFAULT 0`,
  // 24: standing project slices with lead bindings.
  `CREATE TABLE slices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL,
    lead_thread_id TEXT,
    lead_gen INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE (project_id, name)
  )`,
  // 25: thread watches (task, project, personal, or github scope).
  `CREATE TABLE thread_watches (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id),
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('task', 'project', 'personal', 'github')),
    scope TEXT NOT NULL,
    role TEXT,
    created_at INTEGER NOT NULL
  )`,
  // 26
  `CREATE INDEX thread_watches_thread ON thread_watches(thread_id)`,
  // 27: verified test runs retained across worker thread swaps.
  `CREATE TABLE test_runs (
    id TEXT PRIMARY KEY,
    task_key TEXT NOT NULL REFERENCES tasks(key),
    thread_id TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    command TEXT NOT NULL,
    exit_code INTEGER NOT NULL,
    passed INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  // 28
  `CREATE INDEX test_runs_task_commit ON test_runs(task_key, commit_sha)`,
  // 29: enforce role_swaps status transitions in the database.
  `CREATE TRIGGER role_swaps_status_transition BEFORE UPDATE OF status ON role_swaps
  WHEN NEW.status <> OLD.status AND NOT (
    OLD.status = 'pending' AND NEW.status IN ('adopted', 'superseded')
  )
  BEGIN
    SELECT RAISE(ABORT, 'factory: illegal role_swap status transition');
  END`,
  // 30: enforce stop_intents status transitions in the database.
  `CREATE TRIGGER stop_intents_status_transition BEFORE UPDATE OF status ON stop_intents
  WHEN NEW.status <> OLD.status AND NOT (
    OLD.status = 'pending' AND NEW.status IN ('confirmed', 'taken')
  )
  BEGIN
    SELECT RAISE(ABORT, 'factory: illegal stop_intent status transition');
  END`,
  // 31: durable handoff text persisted atomically with delegate/lead swap adoption.
  `ALTER TABLE role_swaps ADD COLUMN handoff_body TEXT`,
  // 32: whether the persisted adoption handoff was delivered to the replacement thread.
  `ALTER TABLE role_swaps ADD COLUMN handoff_sent INTEGER NOT NULL DEFAULT 0`,
  // 33: original recipient role on message effects so swap retargeting never crosses roles after adoption.
  `ALTER TABLE effects ADD COLUMN role TEXT`,
  // 34: saved named pipelines in SQLite.
  `CREATE TABLE pipelines (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    pipeline_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // 35: project default pipeline id (built-in preset or saved pipeline).
  `ALTER TABLE projects ADD COLUMN default_pipeline_id TEXT`,
  // 36: project base branch (NULL means the repository's default branch).
  `ALTER TABLE projects ADD COLUMN base_branch TEXT`,
  // 37: project concurrency limit (NULL means no per-project limit).
  `ALTER TABLE projects ADD COLUMN max_workers INTEGER`,
  // 38: project protected path globs as JSON array.
  `ALTER TABLE projects ADD COLUMN protected_paths_json TEXT NOT NULL DEFAULT '[]'`,
  // 39: project shared path globs (exempt from overlap blocking) as JSON array.
  `ALTER TABLE projects ADD COLUMN shared_paths_json TEXT NOT NULL DEFAULT '[]'`,
  // 40: project overlap policy ('run' or 'wait').
  `ALTER TABLE projects ADD COLUMN overlap_policy TEXT NOT NULL DEFAULT 'run' CHECK (overlap_policy IN ('run', 'wait'))`,
  // 41: per-project role agent overrides.
  `CREATE TABLE project_role_agents (
    project_id TEXT NOT NULL REFERENCES projects(id),
    role TEXT NOT NULL,
    agent_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, role)
  )`,
  // 42: task scope globs for overlap scheduling.
  `ALTER TABLE tasks ADD COLUMN scope_json TEXT NOT NULL DEFAULT '[]'`,
  // 43: whether a task must run alone against overlapping work.
  `ALTER TABLE tasks ADD COLUMN exclusive INTEGER NOT NULL DEFAULT 0`,
  // 44: task-pinned protected paths snapshot resolved at creation.
  `ALTER TABLE tasks ADD COLUMN protected_paths_json TEXT NOT NULL DEFAULT '[]'`,
  // 45: optional named pipeline id the task was created from.
  `ALTER TABLE tasks ADD COLUMN pipeline_id TEXT`,
  // 46: allow gating -> done for merge: "none" pipelines (plan, plan-verify, spike).
  `DROP TRIGGER tasks_phase_transition`,
  // 47: recreate task lifecycle trigger allowing gating -> done.
  `CREATE TRIGGER tasks_phase_transition BEFORE UPDATE OF phase ON tasks
  WHEN NEW.phase <> OLD.phase AND NOT (
    (OLD.phase = 'queued' AND NEW.phase IN ('building', 'cancelled')) OR
    (OLD.phase = 'building' AND NEW.phase IN ('gating', 'cancelled')) OR
    (OLD.phase = 'gating' AND NEW.phase IN ('building', 'merging', 'done', 'cancelled')) OR
    (OLD.phase = 'merging' AND NEW.phase IN ('done', 'building'))
  )
  BEGIN
    SELECT RAISE(ABORT, 'factory: illegal task phase transition');
  END`,
  // 48: per-prefix monotonic sequence table so prefix handoffs never collide on task keys.
  `CREATE TABLE prefix_sequences (
    prefix TEXT PRIMARY KEY,
    next_seq INTEGER NOT NULL DEFAULT 1
  )`,
  // 49: backfill per-prefix sequences from existing projects.
  `INSERT OR IGNORE INTO prefix_sequences (prefix, next_seq) SELECT key_prefix, next_seq FROM projects`,
  // 50: optional parent goal task key for plan-verify child task tracking.
  `ALTER TABLE tasks ADD COLUMN parent_key TEXT REFERENCES tasks(key)`,
  // 51: index child tasks by parent_key.
  `CREATE INDEX tasks_parent ON tasks(parent_key)`,
  // 52: whether a building task is waiting for scheduler slot admission before starting its next stage worker.
  `ALTER TABLE tasks ADD COLUMN slot_waiting INTEGER NOT NULL DEFAULT 0`,
  // 53: rebuild thread_watches to support pipeline scope, event kind filters, delivery mode, lifetime, and cursor.
  `CREATE TABLE thread_watches_v2 (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id),
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('task', 'project', 'pipeline', 'personal', 'github')),
    scope TEXT NOT NULL,
    role TEXT,
    kinds_json TEXT NOT NULL DEFAULT '[]',
    mode TEXT NOT NULL DEFAULT 'queue' CHECK (mode IN ('queue', 'steer')),
    until TEXT NOT NULL DEFAULT 'never' CHECK (until IN ('task-end', 'never')),
    cursor INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  // 54: migrate existing thread_watches rows into thread_watches_v2.
  `INSERT INTO thread_watches_v2 (id, thread_id, project_id, scope_kind, scope, role, created_at)
   SELECT id, thread_id, project_id, scope_kind, scope, role, created_at FROM thread_watches`,
  // 55: replace legacy thread_watches table.
  `DROP TABLE thread_watches`,
  // 56: rename upgraded thread_watches_v2 table into place.
  `ALTER TABLE thread_watches_v2 RENAME TO thread_watches`,
  // 57: recreate thread_watches index on thread_id.
  `CREATE INDEX thread_watches_thread ON thread_watches(thread_id)`,
  // 58: standing project slice match rules: scope globs as JSON array.
  `ALTER TABLE slices ADD COLUMN scope_json TEXT NOT NULL DEFAULT '[]'`,
  // 59: standing project slice match rules: labels as JSON array.
  `ALTER TABLE slices ADD COLUMN labels_json TEXT NOT NULL DEFAULT '[]'`,
  // 60: optional standing slice matched when a task is created.
  `ALTER TABLE tasks ADD COLUMN slice_id INTEGER REFERENCES slices(id)`,
  // 61: current holder role in the card escalation chain.
  `ALTER TABLE cards ADD COLUMN holder_kind TEXT NOT NULL DEFAULT 'human' CHECK (holder_kind IN ('orchestrator', 'lead', 'slice', 'delegate', 'human'))`,
  // 62: current agent holder thread id for an open card (null when held by human).
  `ALTER TABLE cards ADD COLUMN holder_thread_id TEXT`,
  // 63: concise reason from the latest handUp escalation.
  `ALTER TABLE cards ADD COLUMN hand_up_reason TEXT`,
  // 64: whether an open card represents a stopped builder (supports askPerson instead of handUp).
  `ALTER TABLE cards ADD COLUMN stop_card INTEGER NOT NULL DEFAULT 0`,
  // 65: escalation hop history as JSON array.
  `ALTER TABLE cards ADD COLUMN escalation_json TEXT NOT NULL DEFAULT '[]'`,
  // 66: whether an open card is restricted to the human only (e.g., askPerson cards).
  `ALTER TABLE cards ADD COLUMN person_only INTEGER NOT NULL DEFAULT 0`,
  // 67: durable outbox for direct thread-to-thread tell deliveries persisted atomically with audit events.
  `CREATE TABLE thread_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL UNIQUE,
    from_actor TEXT NOT NULL,
    to_thread_id TEXT NOT NULL,
    task_key TEXT REFERENCES tasks(key),
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at INTEGER NOT NULL,
    done_at INTEGER
  )`,
  // 68: index pending thread_deliveries in delivery order.
  `CREATE INDEX thread_deliveries_pending ON thread_deliveries(status, id)`,
  // 69: separate interactive socket watch cursor so socket observation never consumes durable inbox delivery state.
  `ALTER TABLE thread_watches ADD COLUMN interactive_cursor INTEGER NOT NULL DEFAULT 0`,
  // 70: associate card prompt message effects with their specific card id for exact idle/failure escalation.
  `ALTER TABLE effects ADD COLUMN card_id TEXT REFERENCES cards(id)`,
  // 71: rebuild tasks table atomically to allow drafting/shaping phases and add dependencies, priority, pause, and ticket shaping fields.
  `CREATE TABLE tasks_v2 (
    key TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    seq INTEGER NOT NULL,
    title TEXT NOT NULL,
    brief TEXT NOT NULL,
    proofs_json TEXT NOT NULL,
    pipeline_json TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('drafting', 'shaping', 'queued', 'building', 'gating', 'merging', 'done', 'cancelled')),
    stage_index INTEGER NOT NULL DEFAULT 0,
    round INTEGER NOT NULL DEFAULT 0,
    worker_thread_id TEXT,
    branch TEXT,
    checkout_path TEXT,
    base_branch TEXT,
    base_commit TEXT,
    submitted_commit TEXT,
    summary TEXT,
    evidence_json TEXT,
    merged_commit TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    orchestrator_thread_id TEXT,
    lead_thread_id TEXT,
    lead_gen INTEGER NOT NULL DEFAULT 0,
    scope_json TEXT NOT NULL DEFAULT '[]',
    exclusive INTEGER NOT NULL DEFAULT 0,
    protected_paths_json TEXT NOT NULL DEFAULT '[]',
    pipeline_id TEXT,
    parent_key TEXT REFERENCES tasks_v2(key),
    slot_waiting INTEGER NOT NULL DEFAULT 0,
    slice_id INTEGER REFERENCES slices(id),
    depends_on_json TEXT NOT NULL DEFAULT '[]',
    priority INTEGER NOT NULL DEFAULT 0,
    paused INTEGER NOT NULL DEFAULT 0,
    request TEXT,
    unblocks_json TEXT NOT NULL DEFAULT '[]',
    regresses_json TEXT NOT NULL DEFAULT '[]',
    shaping_review INTEGER NOT NULL DEFAULT 0,
    shaped_kind TEXT CHECK (shaped_kind IS NULL OR shaped_kind IN ('single', 'goal')),
    proposal_json TEXT,
    target_pipeline_id TEXT,
    UNIQUE (project_id, seq)
  );
  INSERT INTO tasks_v2 (
    key, project_id, seq, title, brief, proofs_json, pipeline_json, phase, stage_index, round,
    worker_thread_id, branch, checkout_path, base_branch, base_commit, submitted_commit, summary,
    evidence_json, merged_commit, created_at, updated_at, orchestrator_thread_id, lead_thread_id,
    lead_gen, scope_json, exclusive, protected_paths_json, pipeline_id, parent_key, slot_waiting, slice_id
  )
  SELECT
    key, project_id, seq, title, brief, proofs_json, pipeline_json, phase, stage_index, round,
    worker_thread_id, branch, checkout_path, base_branch, base_commit, submitted_commit, summary,
    evidence_json, merged_commit, created_at, updated_at, orchestrator_thread_id, lead_thread_id,
    lead_gen, scope_json, exclusive, protected_paths_json, pipeline_id, parent_key, slot_waiting, slice_id
  FROM tasks;
  DROP TABLE tasks;
  ALTER TABLE tasks_v2 RENAME TO tasks;
  CREATE INDEX tasks_parent ON tasks(parent_key);
  CREATE TRIGGER tasks_phase_transition BEFORE UPDATE OF phase ON tasks
  WHEN NEW.phase <> OLD.phase AND NOT (
    (OLD.phase = 'drafting' AND NEW.phase IN ('queued', 'cancelled')) OR
    (OLD.phase = 'shaping' AND NEW.phase IN ('gating', 'queued', 'building', 'cancelled')) OR
    (OLD.phase = 'queued' AND NEW.phase IN ('building', 'cancelled')) OR
    (OLD.phase = 'building' AND NEW.phase IN ('gating', 'cancelled')) OR
    (OLD.phase = 'gating' AND NEW.phase IN ('shaping', 'queued', 'building', 'merging', 'done', 'cancelled')) OR
    (OLD.phase = 'merging' AND NEW.phase IN ('done', 'building'))
  )
  BEGIN
    SELECT RAISE(ABORT, 'factory: illegal task phase transition');
  END`,
  // 72: rebuild task_threads to allow orchestrator thread links alongside worker and reviewer.
  `CREATE TABLE task_threads_v2 (
    thread_id TEXT PRIMARY KEY,
    task_key TEXT NOT NULL REFERENCES tasks(key),
    kind TEXT NOT NULL CHECK (kind IN ('worker', 'reviewer', 'orchestrator')),
    stage_index INTEGER NOT NULL,
    retired INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  INSERT INTO task_threads_v2 (thread_id, task_key, kind, stage_index, retired, created_at)
  SELECT thread_id, task_key, kind, stage_index, retired, created_at FROM task_threads;
  DROP TABLE task_threads;
  ALTER TABLE task_threads_v2 RENAME TO task_threads`,
  // 73: rebuild effects to support durable start_orchestrator outbox effects.
  `CREATE TABLE effects_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_key TEXT NOT NULL REFERENCES tasks(key),
    kind TEXT NOT NULL CHECK (kind IN ('message', 'start_worker', 'start_orchestrator', 'stop_thread', 'cleanup')),
    thread_id TEXT,
    stage_index INTEGER,
    body TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
    error TEXT,
    created_at INTEGER NOT NULL,
    done_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    role TEXT,
    card_id TEXT REFERENCES cards(id)
  );
  INSERT INTO effects_v2 (id, task_key, kind, thread_id, stage_index, body, status, error, created_at, done_at, attempts, role, card_id)
  SELECT id, task_key, kind, thread_id, stage_index, body, status, error, created_at, done_at, attempts, role, card_id FROM effects;
  DROP TABLE effects;
  ALTER TABLE effects_v2 RENAME TO effects;
  CREATE INDEX effects_pending ON effects(status, id)`,
  // 74: audit history of task brief/criteria amendments.
  `CREATE TABLE task_amendments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_key TEXT NOT NULL REFERENCES tasks(key),
    old_brief TEXT NOT NULL,
    old_proofs_json TEXT NOT NULL,
    new_brief TEXT NOT NULL,
    new_proofs_json TEXT NOT NULL,
    actor TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  // 75: named rework links recording which prior tasks a ticket or task regresses.
  `CREATE TABLE task_rework_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_key TEXT NOT NULL REFERENCES tasks(key),
    regresses_key TEXT NOT NULL REFERENCES tasks(key),
    created_at INTEGER NOT NULL,
    UNIQUE (task_key, regresses_key)
  )`,
  // 76: snapshot of the submitting orchestrator's model on shaping review gate runs.
  `ALTER TABLE gate_runs ADD COLUMN submitter_model_json TEXT`,
  // 77: latest delegate Today status note per project (`tell-person`).
  `CREATE TABLE project_person_notes (
    project TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    author_thread_id TEXT,
    author_label TEXT NOT NULL,
    body TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // 78: Web Push subscriptions (RFC 8291/8292) persisted locally by pi-factoryd.
  `CREATE TABLE push_subscriptions (
    id TEXT PRIMARY KEY,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    label TEXT,
    created_at INTEGER NOT NULL,
    last_success_at INTEGER,
    last_error TEXT
  )`,
];
