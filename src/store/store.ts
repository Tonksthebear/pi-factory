// The Factory's store: synchronous reads and writes over the host's SQLite database. The engine does its host work
// (an await) first, then rechecks and writes here in one synchronous transaction, with no await between the check
// and the write.
import type { SqlDatabase, StorageHost } from "../host/types.js";
import { MIGRATIONS, type TaskPhase } from "./migrations.js";

export type OverlapPolicy = "run" | "wait";

export interface ProjectRow {
  id: string;
  repo_path: string;
  key_prefix: string;
  next_seq: number;
  default_pipeline_json: string | null;
  default_pipeline_id: string | null;
  base_branch: string | null;
  max_workers: number | null;
  protected_paths_json: string;
  shared_paths_json: string;
  overlap_policy: OverlapPolicy;
  created_at: number;
}

export interface PipelineRow {
  id: string;
  label: string;
  pipeline_json: string;
  created_at: number;
  updated_at: number;
}

export interface ProjectRoleAgentRow {
  project_id: string;
  role: string;
  agent_json: string;
  updated_at: number;
}

export type CardHolderKind = "orchestrator" | "lead" | "slice" | "delegate" | "human";

export interface CardEscalationHop {
  fromKind: CardHolderKind;
  fromThreadId: string | null;
  toKind: CardHolderKind;
  toThreadId: string | null;
  reason: string | null;
  at: number;
}

export interface TaskRow {
  key: string;
  project_id: string;
  seq: number;
  title: string;
  brief: string;
  proofs_json: string;
  pipeline_json: string;
  pipeline_id: string | null;
  parent_key: string | null;
  slice_id: number | null;
  scope_json: string;
  exclusive: number;
  protected_paths_json: string;
  depends_on_json: string;
  priority: number;
  paused: number;
  request: string | null;
  unblocks_json: string;
  regresses_json: string;
  shaping_review: number;
  shaped_kind: "single" | "goal" | null;
  proposal_json: string | null;
  target_pipeline_id: string | null;
  phase: TaskPhase;
  slot_waiting: number;
  stage_index: number;
  round: number;
  worker_thread_id: string | null;
  branch: string | null;
  checkout_path: string | null;
  base_branch: string | null;
  base_commit: string | null;
  submitted_commit: string | null;
  summary: string | null;
  evidence_json: string | null;
  merged_commit: string | null;
  orchestrator_thread_id: string | null;
  lead_thread_id: string | null;
  lead_gen: number;
  created_at: number;
  updated_at: number;
}

export interface ThreadTokenRow {
  token_hash: string;
  token: string;
  thread_id: string;
  role: string;
  created_at: number;
  revoked_at: number | null;
}

export interface StopIntentRow {
  thread_id: string;
  task_key: string | null;
  kind: "retire" | "cancel" | "respondent";
  strict: number;
  stage_index: number | null;
  status: "pending" | "confirmed" | "taken";
  attempts: number;
  error: string | null;
  created_at: number;
  ended_at: number | null;
}

export type SwapRole = "worker" | "respondent" | "orchestrator" | "delegate" | "lead";
export type RoleSwapStatus = "pending" | "adopted" | "superseded";

export interface RetainedWatch {
  id: string;
  scopeKind: string;
  scope: string;
  reason: string;
}

export interface TransferredWatch {
  fromId: string;
  toId: string;
}

export interface RoleSwapRow {
  id: string;
  request_id: string | null;
  role: SwapRole;
  task_key: string | null;
  project_id: string;
  stage_id: string | null;
  round: number | null;
  from_thread_id: string;
  to_thread_id: string | null;
  provider_id: string;
  model: string;
  reason: string;
  actor_kind: "human" | "agent";
  actor_thread_id: string | null;
  reserved_watch_ids_json: string;
  transferred_watch_ids_json: string | null;
  retained_watches_json: string;
  meta_json: string | null;
  status: RoleSwapStatus;
  superseded_reason: string | null;
  handoff_body: string | null;
  handoff_sent: number;
  created_at: number;
  completed_at: number | null;
}

export interface ProjectDelegateRow {
  project_id: string;
  thread_id: string;
  provider_id: string | null;
  model: string | null;
  gen: number;
  updated_at: number;
}

export interface ProjectPersonNoteRow {
  project: string;
  author_thread_id: string | null;
  author_label: string;
  body: string;
  updated_at: number;
}

export interface SliceRow {
  id: number;
  project_id: string;
  name: string;
  lead_thread_id: string | null;
  lead_gen: number;
  scope_json: string;
  labels_json: string;
  created_at: number;
}

export interface ThreadWatchRow {
  id: string;
  thread_id: string;
  project_id: string | null;
  scope_kind: "task" | "project" | "pipeline" | "personal" | "github";
  scope: string;
  role: string | null;
  kinds_json: string;
  mode: "queue" | "steer";
  until: "task-end" | "never";
  cursor: number;
  interactive_cursor: number;
  created_at: number;
}

export interface TestRunRow {
  id: string;
  task_key: string;
  thread_id: string;
  commit_sha: string;
  command: string;
  exit_code: number;
  passed: number;
  created_at: number;
}

export interface ThreadLinkRow {
  thread_id: string;
  task_key: string;
  kind: "worker" | "reviewer" | "orchestrator";
  stage_index: number;
  retired: number;
  created_at: number;
}

export interface GateRunRow {
  id: number;
  task_key: string;
  stage_index: number;
  round: number;
  commit_sha: string;
  status: "running" | "passed" | "failed" | "cancelled";
  item_index: number;
  waiting_thread_id: string | null;
  waiting_card_id: string | null;
  submitter_model_json: string | null;
  created_at: number;
  ended_at: number | null;
}

export interface GateResultRow {
  id: number;
  run_id: number;
  item_id: string;
  kind: "check" | "question";
  outcome: "pass" | "fail";
  respondent: string;
  output: string;
  created_at: number;
}

export interface CardRow {
  id: string;
  task_key: string;
  kind: "ask" | "gate";
  thread_id: string | null;
  run_id: number | null;
  item_id: string | null;
  question: string;
  options_json: string;
  status: "open" | "answered" | "cancelled";
  answer: string | null;
  note: string | null;
  answered_by: string | null;
  holder_kind: CardHolderKind;
  holder_thread_id: string | null;
  hand_up_reason: string | null;
  stop_card: number;
  person_only: number;
  escalation_json: string;
  created_at: number;
  answered_at: number | null;
}

export interface ThreadDeliveryRow {
  id: number;
  request_id: string;
  from_actor: string;
  to_thread_id: string;
  task_key: string | null;
  body: string;
  status: "pending" | "done" | "failed";
  attempts: number;
  error: string | null;
  created_at: number;
  done_at: number | null;
}

export interface PushSubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  label: string | null;
  created_at: number;
  last_success_at: number | null;
  last_error: string | null;
}

export interface EffectRow {
  id: number;
  task_key: string;
  kind: "message" | "start_worker" | "start_orchestrator" | "stop_thread" | "cleanup";
  thread_id: string | null;
  stage_index: number | null;
  body: string | null;
  role: SwapRole | null;
  card_id: string | null;
  status: "pending" | "done" | "failed";
  error: string | null;
  created_at: number;
  done_at: number | null;
  attempts: number;
}

export interface TaskAmendmentRow {
  id: number;
  task_key: string;
  old_brief: string;
  old_proofs_json: string;
  new_brief: string;
  new_proofs_json: string;
  actor: string;
  created_at: number;
}

export interface TaskReworkLinkRow {
  id: number;
  task_key: string;
  regresses_key: string;
  created_at: number;
}

export interface EventRow {
  id: number;
  task_key: string | null;
  kind: string;
  actor: string;
  body: string;
  created_at: number;
}

type ProjectPatch = Partial<
  Pick<
    ProjectRow,
    "key_prefix" | "default_pipeline_json" | "default_pipeline_id" | "base_branch" | "max_workers" | "protected_paths_json" | "shared_paths_json" | "overlap_policy"
  >
>;
type TaskPatch = Partial<Omit<TaskRow, "key" | "project_id" | "seq" | "created_at">>;
type RunPatch = Partial<Pick<GateRunRow, "status" | "item_index" | "waiting_thread_id" | "waiting_card_id" | "ended_at">>;

export class Store {
  readonly db: SqlDatabase;

  constructor(storage: StorageHost, private readonly now: () => number) {
    this.db = storage.database();
    storage.migrate(this.db, MIGRATIONS);
  }

  /** Run `work` in one synchronous transaction. */
  atomic<T>(work: () => T): T {
    return this.db.transaction(work as () => never)() as T;
  }

  // ── projects ──────────────────────────────────────────────────────────────────────────────────────────────────

  insertProject(row: { id: string; repoPath: string; keyPrefix: string; defaultPipelineJson: string | null; defaultPipelineId?: string | null }): void {
    this.db
      .prepare("INSERT INTO projects (id, repo_path, key_prefix, default_pipeline_json, default_pipeline_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.id, row.repoPath, row.keyPrefix, row.defaultPipelineJson, row.defaultPipelineId ?? null, this.now());
    this.db.prepare("INSERT OR IGNORE INTO prefix_sequences (prefix, next_seq) VALUES (?, 1)").run(row.keyPrefix);
  }
  project(id: string): ProjectRow | null {
    return (this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow | undefined) ?? null;
  }
  projectByKeyPrefix(prefix: string): ProjectRow | null {
    return (this.db.prepare("SELECT * FROM projects WHERE key_prefix = ?").get(prefix) as ProjectRow | undefined) ?? null;
  }
  projects(): ProjectRow[] {
    return this.db.prepare("SELECT * FROM projects ORDER BY created_at, id").all() as ProjectRow[];
  }
  updateProject(id: string, patch: ProjectPatch): void {
    const fields = Object.keys(patch) as (keyof ProjectPatch)[];
    if (fields.length === 0) return;
    const sets = fields.map((field) => `${field} = ?`).join(", ");
    this.db.prepare(`UPDATE projects SET ${sets} WHERE id = ?`).run(...fields.map((field) => patch[field]), id);
  }
  clearDefaultPipelineReferences(pipelineId: string): number {
    return this.db.prepare("UPDATE projects SET default_pipeline_id = NULL WHERE default_pipeline_id = ?").run(pipelineId).changes;
  }
  setProjectRoleAgent(projectId: string, role: string, agentJson: string | null): void {
    if (agentJson === null) {
      this.db.prepare("DELETE FROM project_role_agents WHERE project_id = ? AND role = ?").run(projectId, role);
    } else {
      this.db
        .prepare(
          `INSERT INTO project_role_agents (project_id, role, agent_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (project_id, role) DO UPDATE SET agent_json = excluded.agent_json, updated_at = excluded.updated_at`,
        )
        .run(projectId, role, agentJson, this.now());
    }
  }
  projectRoleAgents(projectId: string): Record<string, string> {
    const rows = this.db.prepare("SELECT role, agent_json FROM project_role_agents WHERE project_id = ? ORDER BY role").all(projectId) as { role: string; agent_json: string }[];
    return Object.fromEntries(rows.map((row) => [row.role, row.agent_json]));
  }

  // ── pipelines ─────────────────────────────────────────────────────────────────────────────────────────────────

  savePipeline(row: { id: string; label: string; pipelineJson: string }): PipelineRow {
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO pipelines (id, label, pipeline_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           label = excluded.label,
           pipeline_json = excluded.pipeline_json,
           updated_at = excluded.updated_at`,
      )
      .run(row.id, row.label, row.pipelineJson, now, now);
    return this.pipeline(row.id)!;
  }
  pipeline(id: string): PipelineRow | null {
    return (this.db.prepare("SELECT * FROM pipelines WHERE id = ?").get(id) as PipelineRow | undefined) ?? null;
  }
  pipelines(): PipelineRow[] {
    return this.db.prepare("SELECT * FROM pipelines ORDER BY id").all() as PipelineRow[];
  }
  removePipeline(id: string): boolean {
    return this.db.prepare("DELETE FROM pipelines WHERE id = ?").run(id).changes === 1;
  }
  /** Take the project's next per-project task sequence number (satisfies UNIQUE(project_id, seq)). */
  takeSeq(projectId: string): number {
    const row = this.db.prepare("UPDATE projects SET next_seq = next_seq + 1 WHERE id = ? RETURNING next_seq - 1 AS seq").get(projectId) as { seq: number } | undefined;
    if (row === undefined) throw new Error(`There is no project ${projectId}.`);
    return row.seq;
  }
  /** Take the next task key number for a prefix, monotonically across prefix reassignments. */
  takePrefixSeq(prefix: string): number {
    const row = this.db
      .prepare(
        `INSERT INTO prefix_sequences (prefix, next_seq) VALUES (?, 2)
         ON CONFLICT (prefix) DO UPDATE SET next_seq = prefix_sequences.next_seq + 1
         RETURNING next_seq - 1 AS seq`,
      )
      .get(prefix) as { seq: number };
    return row.seq;
  }
  /** Peek the next task key number that will be allocated for a prefix. */
  prefixNextSeq(prefix: string): number {
    const row = this.db.prepare("SELECT next_seq FROM prefix_sequences WHERE prefix = ?").get(prefix) as { next_seq: number } | undefined;
    return row?.next_seq ?? 1;
  }
  setCheck(projectId: string, name: string, command: string | null): void {
    if (command === null) this.db.prepare("DELETE FROM project_checks WHERE project_id = ? AND name = ?").run(projectId, name);
    else this.db.prepare("INSERT INTO project_checks (project_id, name, command, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (project_id, name) DO UPDATE SET command = excluded.command, updated_at = excluded.updated_at").run(projectId, name, command, this.now());
  }
  check(projectId: string, name: string): string | null {
    const row = this.db.prepare("SELECT command FROM project_checks WHERE project_id = ? AND name = ?").get(projectId, name) as { command: string } | undefined;
    return row?.command ?? null;
  }
  checks(projectId: string): { name: string; command: string }[] {
    return this.db.prepare("SELECT name, command FROM project_checks WHERE project_id = ? ORDER BY name").all(projectId) as { name: string; command: string }[];
  }

  // ── tasks ─────────────────────────────────────────────────────────────────────────────────────────────────────

  insertTask(row: {
    key: string;
    projectId: string;
    seq: number;
    title: string;
    brief: string;
    proofsJson: string;
    pipelineJson: string;
    pipelineId?: string | null;
    parentKey?: string | null;
    sliceId?: number | null;
    orchestratorThreadId?: string | null;
    leadThreadId?: string | null;
    scopeJson?: string;
    exclusive?: boolean;
    protectedPathsJson?: string;
    phase?: TaskPhase;
    dependsOnJson?: string;
    priority?: number;
    paused?: boolean;
    request?: string | null;
    unblocksJson?: string;
    regressesJson?: string;
    shapingReview?: boolean;
  }): void {
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO tasks (
           key, project_id, seq, title, brief, proofs_json, pipeline_json, pipeline_id, parent_key, slice_id,
           orchestrator_thread_id, lead_thread_id, lead_gen,
           scope_json, exclusive, protected_paths_json,
           depends_on_json, priority, paused, request, unblocks_json, regresses_json, shaping_review,
           phase, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.key,
        row.projectId,
        row.seq,
        row.title,
        row.brief,
        row.proofsJson,
        row.pipelineJson,
        row.pipelineId ?? null,
        row.parentKey ?? null,
        row.sliceId ?? null,
        row.orchestratorThreadId ?? null,
        row.leadThreadId ?? null,
        row.leadThreadId ? 1 : 0,
        row.scopeJson ?? "[]",
        row.exclusive ? 1 : 0,
        row.protectedPathsJson ?? "[]",
        row.dependsOnJson ?? "[]",
        row.priority ?? 0,
        row.paused ? 1 : 0,
        row.request ?? null,
        row.unblocksJson ?? "[]",
        row.regressesJson ?? "[]",
        row.shapingReview ? 1 : 0,
        row.phase ?? "queued",
        now,
        now,
      );
  }
  insertAmendment(row: {
    taskKey: string;
    oldBrief: string;
    oldProofsJson: string;
    newBrief: string;
    newProofsJson: string;
    actor: string;
  }): number {
    const result = this.db
      .prepare(
        `INSERT INTO task_amendments (task_key, old_brief, old_proofs_json, new_brief, new_proofs_json, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.taskKey, row.oldBrief, row.oldProofsJson, row.newBrief, row.newProofsJson, row.actor, this.now());
    return Number(result.lastInsertRowid);
  }
  amendments(taskKey: string): TaskAmendmentRow[] {
    return this.db.prepare("SELECT * FROM task_amendments WHERE task_key = ? ORDER BY id").all(taskKey) as TaskAmendmentRow[];
  }
  insertReworkLink(taskKey: string, regressesKey: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO task_rework_links (task_key, regresses_key, created_at) VALUES (?, ?, ?)")
      .run(taskKey, regressesKey, this.now());
  }
  reworkLinksFor(taskKey: string): TaskReworkLinkRow[] {
    return this.db.prepare("SELECT * FROM task_rework_links WHERE task_key = ? ORDER BY id").all(taskKey) as TaskReworkLinkRow[];
  }
  regressionsOf(targetKey: string): TaskReworkLinkRow[] {
    return this.db.prepare("SELECT * FROM task_rework_links WHERE regresses_key = ? ORDER BY id").all(targetKey) as TaskReworkLinkRow[];
  }
  tasksInSlice(sliceId: number): TaskRow[] {
    return this.db.prepare("SELECT * FROM tasks WHERE slice_id = ? ORDER BY created_at, seq").all(sliceId) as TaskRow[];
  }
  childTasks(parentKey: string): TaskRow[] {
    return this.db.prepare("SELECT * FROM tasks WHERE parent_key = ? ORDER BY created_at, seq").all(parentKey) as TaskRow[];
  }
  task(key: string): TaskRow | null {
    return (this.db.prepare("SELECT * FROM tasks WHERE key = ?").get(key) as TaskRow | undefined) ?? null;
  }
  tasks(filter: { projectId?: string; phase?: TaskPhase } = {}): TaskRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.projectId !== undefined) (where.push("project_id = ?"), params.push(filter.projectId));
    if (filter.phase !== undefined) (where.push("phase = ?"), params.push(filter.phase));
    return this.db.prepare(`SELECT * FROM tasks ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`} ORDER BY created_at, seq`).all(...params) as TaskRow[];
  }
  updateTask(key: string, patch: TaskPatch): void {
    const fields = Object.keys(patch) as (keyof TaskPatch)[];
    if (fields.length === 0) return;
    const sets = [...fields.map((field) => `${field} = ?`), "updated_at = ?"].join(", ");
    this.db.prepare(`UPDATE tasks SET ${sets} WHERE key = ?`).run(...fields.map((field) => patch[field]), this.now(), key);
  }

  // ── thread links ──────────────────────────────────────────────────────────────────────────────────────────────

  linkThread(threadId: string, taskKey: string, kind: ThreadLinkRow["kind"], stageIndex: number): void {
    this.db.prepare("INSERT INTO task_threads (thread_id, task_key, kind, stage_index, created_at) VALUES (?, ?, ?, ?, ?)").run(threadId, taskKey, kind, stageIndex, this.now());
  }
  threadLink(threadId: string): ThreadLinkRow | null {
    return (this.db.prepare("SELECT * FROM task_threads WHERE thread_id = ?").get(threadId) as ThreadLinkRow | undefined) ?? null;
  }
  taskThreads(taskKey: string): ThreadLinkRow[] {
    return this.db.prepare("SELECT * FROM task_threads WHERE task_key = ? ORDER BY created_at, thread_id").all(taskKey) as ThreadLinkRow[];
  }
  retireThread(threadId: string): void {
    this.db.prepare("UPDATE task_threads SET retired = 1 WHERE thread_id = ?").run(threadId);
  }
  updateThreadStage(threadId: string, stageIndex: number): void {
    this.db.prepare("UPDATE task_threads SET stage_index = ? WHERE thread_id = ?").run(stageIndex, threadId);
  }

  // ── gate runs ─────────────────────────────────────────────────────────────────────────────────────────────────

  insertRun(row: { taskKey: string; stageIndex: number; round: number; commit: string; submitterModelJson?: string | null }): number {
    const result = this.db
      .prepare("INSERT INTO gate_runs (task_key, stage_index, round, commit_sha, status, submitter_model_json, created_at) VALUES (?, ?, ?, ?, 'running', ?, ?)")
      .run(row.taskKey, row.stageIndex, row.round, row.commit, row.submitterModelJson ?? null, this.now());
    return Number(result.lastInsertRowid);
  }
  run(id: number): GateRunRow | null {
    return (this.db.prepare("SELECT * FROM gate_runs WHERE id = ?").get(id) as GateRunRow | undefined) ?? null;
  }
  runningRun(taskKey: string): GateRunRow | null {
    return (this.db.prepare("SELECT * FROM gate_runs WHERE task_key = ? AND status = 'running'").get(taskKey) as GateRunRow | undefined) ?? null;
  }
  runs(taskKey: string): GateRunRow[] {
    return this.db.prepare("SELECT * FROM gate_runs WHERE task_key = ? ORDER BY id").all(taskKey) as GateRunRow[];
  }
  runWaitingOn(threadId: string): GateRunRow | null {
    return (this.db.prepare("SELECT * FROM gate_runs WHERE waiting_thread_id = ? AND status = 'running'").get(threadId) as GateRunRow | undefined) ?? null;
  }
  updateRun(id: number, patch: RunPatch): void {
    const fields = Object.keys(patch) as (keyof RunPatch)[];
    if (fields.length === 0) return;
    this.db.prepare(`UPDATE gate_runs SET ${fields.map((field) => `${field} = ?`).join(", ")} WHERE id = ?`).run(...fields.map((field) => patch[field]), id);
  }
  insertResult(row: { runId: number; itemId: string; kind: GateResultRow["kind"]; outcome: GateResultRow["outcome"]; respondent: string; output: string }): void {
    this.db.prepare("INSERT INTO gate_results (run_id, item_id, kind, outcome, respondent, output, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(row.runId, row.itemId, row.kind, row.outcome, row.respondent, row.output, this.now());
  }
  results(runId: number): GateResultRow[] {
    return this.db.prepare("SELECT * FROM gate_results WHERE run_id = ? ORDER BY id").all(runId) as GateResultRow[];
  }

  // ── cards ─────────────────────────────────────────────────────────────────────────────────────────────────────

  insertCard(row: {
    id: string;
    taskKey: string;
    kind: CardRow["kind"];
    threadId: string | null;
    runId: number | null;
    itemId: string | null;
    question: string;
    options: { id: string; label: string }[];
    holderKind?: CardHolderKind;
    holderThreadId?: string | null;
    handUpReason?: string | null;
    stopCard?: boolean;
    personOnly?: boolean;
    escalationJson?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO cards (
           id, task_key, kind, thread_id, run_id, item_id, question, options_json, status,
           holder_kind, holder_thread_id, hand_up_reason, stop_card, person_only, escalation_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.taskKey,
        row.kind,
        row.threadId,
        row.runId,
        row.itemId,
        row.question,
        JSON.stringify(row.options),
        row.holderKind ?? "human",
        row.holderThreadId ?? null,
        row.handUpReason ?? null,
        row.stopCard ? 1 : 0,
        row.personOnly ? 1 : 0,
        row.escalationJson ?? "[]",
        this.now(),
      );
  }
  updateCardHolder(
    id: string,
    patch: { holderKind: CardHolderKind; holderThreadId: string | null; handUpReason?: string | null; escalationJson?: string },
  ): boolean {
    return (
      this.db
        .prepare(
          `UPDATE cards
           SET holder_kind = ?,
               holder_thread_id = ?,
               hand_up_reason = ?,
               escalation_json = COALESCE(?, escalation_json)
           WHERE id = ? AND status = 'open'`,
        )
        .run(patch.holderKind, patch.holderThreadId, patch.handUpReason ?? null, patch.escalationJson ?? null, id).changes === 1
    );
  }
  openCardsHeldBy(threadId: string, filter: { projectId?: string; taskKey?: string; holderKind?: CardHolderKind } = {}): CardRow[] {
    const where = ["cards.status = 'open'", "cards.holder_thread_id = ?"];
    const params: unknown[] = [threadId];
    if (filter.taskKey !== undefined) (where.push("cards.task_key = ?"), params.push(filter.taskKey));
    if (filter.holderKind !== undefined) (where.push("cards.holder_kind = ?"), params.push(filter.holderKind));
    if (filter.projectId !== undefined) (where.push("tasks.project_id = ?"), params.push(filter.projectId));
    return this.db
      .prepare(`SELECT cards.* FROM cards JOIN tasks ON tasks.key = cards.task_key WHERE ${where.join(" AND ")} ORDER BY cards.created_at, cards.id`)
      .all(...params) as CardRow[];
  }
  card(id: string): CardRow | null {
    return (this.db.prepare("SELECT * FROM cards WHERE id = ?").get(id) as CardRow | undefined) ?? null;
  }
  cards(filter: { taskKey?: string; status?: CardRow["status"] } = {}): CardRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.taskKey !== undefined) (where.push("task_key = ?"), params.push(filter.taskKey));
    if (filter.status !== undefined) (where.push("status = ?"), params.push(filter.status));
    return this.db.prepare(`SELECT * FROM cards ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`} ORDER BY created_at, id`).all(...params) as CardRow[];
  }
  /** Answer an open card; false when it was not open any more. */
  answerCard(id: string, answer: string, note: string | null, by: string): boolean {
    return this.db.prepare("UPDATE cards SET status = 'answered', answer = ?, note = ?, answered_by = ?, answered_at = ? WHERE id = ? AND status = 'open'").run(answer, note, by, this.now(), id).changes === 1;
  }
  cancelCards(taskKey: string): void {
    this.db.prepare("UPDATE cards SET status = 'cancelled' WHERE task_key = ? AND status = 'open'").run(taskKey);
  }
  cancelCardsByThread(taskKey: string, threadId: string): void {
    this.db.prepare("UPDATE cards SET status = 'cancelled' WHERE task_key = ? AND thread_id = ? AND status = 'open'").run(taskKey, threadId);
  }
  cancelStopCards(taskKey: string): void {
    this.db.prepare("UPDATE cards SET status = 'cancelled' WHERE task_key = ? AND status = 'open' AND (stop_card = 1 OR person_only = 1)").run(taskKey);
  }

  // ── effects (the outbox) ────────────────────────────────────────────────────────────────────────────────────────

  insertEffect(row: { taskKey: string; kind: EffectRow["kind"]; threadId?: string | null; stageIndex?: number | null; body?: string | null; role?: SwapRole | null; cardId?: string | null }): number {
    const result = this.db
      .prepare("INSERT INTO effects (task_key, kind, thread_id, stage_index, body, role, card_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.taskKey, row.kind, row.threadId ?? null, row.stageIndex ?? null, row.body ?? null, row.role ?? null, row.cardId ?? null, this.now());
    return Number(result.lastInsertRowid);
  }
  pendingEffects(): EffectRow[] {
    return this.db.prepare("SELECT * FROM effects WHERE status = 'pending' ORDER BY id").all() as EffectRow[];
  }
  effects(taskKey: string): EffectRow[] {
    return this.db.prepare("SELECT * FROM effects WHERE task_key = ? ORDER BY id").all(taskKey) as EffectRow[];
  }
  effect(id: number): EffectRow | null {
    return (this.db.prepare("SELECT * FROM effects WHERE id = ?").get(id) as EffectRow | undefined) ?? null;
  }
  /** Count a failed delivery of a pending effect; past `limit` attempts it fails. Returns the effect's status after. */
  failEffect(id: number, error: string, limit: number): "pending" | "failed" | null {
    const row = this.db
      .prepare("UPDATE effects SET attempts = attempts + 1, error = ?, status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END, done_at = CASE WHEN attempts + 1 >= ? THEN ? ELSE NULL END WHERE id = ? AND status = 'pending' RETURNING status")
      .get(error, limit, limit, this.now(), id) as { status: "pending" | "failed" } | undefined;
    return row?.status ?? null;
  }
  /** Put every failed effect back in the queue with a fresh attempt count; returns them. */
  requeueFailedEffects(): EffectRow[] {
    return this.db.prepare("UPDATE effects SET status = 'pending', attempts = 0, done_at = NULL WHERE status = 'failed' RETURNING *").all() as EffectRow[];
  }
  /** Mark a pending effect done; false when it was not pending (settled already, or failed). */
  settleEffect(id: number): boolean {
    return this.db.prepare("UPDATE effects SET status = 'done', error = NULL, done_at = ? WHERE id = ? AND status = 'pending'").run(this.now(), id).changes === 1;
  }
  /** Atomically retarget a pending effect to a replacement thread in place, preserving its effect ID and requestId. */
  retargetEffect(id: number, threadId: string): boolean {
    return this.db.prepare("UPDATE effects SET thread_id = ?, error = NULL WHERE id = ? AND status = 'pending'").run(threadId, id).changes === 1;
  }

  // ── events ────────────────────────────────────────────────────────────────────────────────────────────────────

  insertEvent(row: { taskKey: string | null; kind: string; actor: string; body: string }): EventRow {
    const at = this.now();
    const result = this.db.prepare("INSERT INTO events (task_key, kind, actor, body, created_at) VALUES (?, ?, ?, ?, ?)").run(row.taskKey, row.kind, row.actor, row.body, at);
    return { id: Number(result.lastInsertRowid), task_key: row.taskKey, kind: row.kind, actor: row.actor, body: row.body, created_at: at };
  }
  events(taskKey: string): EventRow[] {
    return this.db.prepare("SELECT * FROM events WHERE task_key = ? ORDER BY id").all(taskKey) as EventRow[];
  }
  latestTaskEventAt(taskKey: string, kinds: readonly string[]): number | null {
    if (kinds.length === 0) return null;
    const placeholders = kinds.map(() => "?").join(", ");
    const row = this.db
      .prepare(`SELECT created_at FROM events WHERE task_key = ? AND kind IN (${placeholders}) ORDER BY id DESC LIMIT 1`)
      .get(taskKey, ...kinds) as { created_at: number } | undefined;
    return row?.created_at ?? null;
  }
  latestEventId(): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM events").get() as { max_id: number } | undefined;
    return row?.max_id ?? 0;
  }
  eventsSince(filter: {
    since?: number;
    taskKey?: string;
    projectId?: string;
    scope?: { taskKeys: readonly string[]; projectIds: readonly string[]; pipelines: readonly { pipelineId: string; projectId: string | null }[] };
    limit?: number;
  } = {}): EventRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.since !== undefined) {
      where.push("events.id > ?");
      params.push(filter.since);
    }
    if (filter.taskKey !== undefined) {
      where.push("events.task_key = ?");
      params.push(filter.taskKey);
    }
    if (filter.projectId !== undefined) {
      where.push("tasks.project_id = ?");
      params.push(filter.projectId);
    }
    let needsTaskJoin = filter.projectId !== undefined;
    if (filter.scope !== undefined) {
      const clauses: string[] = [];
      if (filter.scope.taskKeys.length > 0) {
        clauses.push(`events.task_key IN (${filter.scope.taskKeys.map(() => "?").join(", ")})`);
        params.push(...filter.scope.taskKeys);
      }
      if (filter.scope.projectIds.length > 0) {
        needsTaskJoin = true;
        clauses.push(`tasks.project_id IN (${filter.scope.projectIds.map(() => "?").join(", ")})`);
        params.push(...filter.scope.projectIds);
      }
      for (const pipe of filter.scope.pipelines) {
        needsTaskJoin = true;
        if (pipe.projectId === null) {
          clauses.push("tasks.pipeline_id = ?");
          params.push(pipe.pipelineId);
        } else {
          clauses.push("(tasks.pipeline_id = ? AND tasks.project_id = ?)");
          params.push(pipe.pipelineId, pipe.projectId);
        }
      }
      if (clauses.length === 0) return [];
      where.push(`(${clauses.join(" OR ")})`);
    }
    const limit = Math.max(1, Math.min(200, filter.limit ?? 100));
    const join = needsTaskJoin ? "LEFT JOIN tasks ON tasks.key = events.task_key" : "";
    const whereClause = where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`;
    if (filter.since === undefined) {
      const rows = this.db
        .prepare(`SELECT events.* FROM events ${join} ${whereClause} ORDER BY events.id DESC LIMIT ?`)
        .all(...params, limit) as EventRow[];
      return rows.reverse();
    }
    return this.db
      .prepare(`SELECT events.* FROM events ${join} ${whereClause} ORDER BY events.id ASC LIMIT ?`)
      .all(...params, limit) as EventRow[];
  }

  // ── thread tokens ─────────────────────────────────────────────────────────────────────────────────────────────

  insertToken(row: { tokenHash: string; token: string; threadId: string; role: string }): void {
    this.db
      .prepare(
        `INSERT INTO thread_tokens (token_hash, token, thread_id, role, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, NULL)
         ON CONFLICT (thread_id) DO UPDATE SET
           token_hash = excluded.token_hash,
           token = excluded.token,
           role = excluded.role,
           created_at = excluded.created_at,
           revoked_at = NULL`,
      )
      .run(row.tokenHash, row.token, row.threadId, row.role, this.now());
  }
  tokenByHash(tokenHash: string): ThreadTokenRow | null {
    return (this.db.prepare("SELECT * FROM thread_tokens WHERE token_hash = ? AND revoked_at IS NULL").get(tokenHash) as ThreadTokenRow | undefined) ?? null;
  }
  tokenByThread(threadId: string): ThreadTokenRow | null {
    return (this.db.prepare("SELECT * FROM thread_tokens WHERE thread_id = ? AND revoked_at IS NULL").get(threadId) as ThreadTokenRow | undefined) ?? null;
  }
  revokeToken(threadId: string): boolean {
    return this.db.prepare("UPDATE thread_tokens SET revoked_at = ? WHERE thread_id = ? AND revoked_at IS NULL").run(this.now(), threadId).changes > 0;
  }
  wasTokenRevoked(threadId: string): boolean {
    return this.db.prepare("SELECT 1 FROM thread_tokens WHERE thread_id = ? AND revoked_at IS NOT NULL").get(threadId) !== undefined;
  }

  // ── stop intents ──────────────────────────────────────────────────────────────────────────────────────────────

  addStopIntent(row: { threadId: string; taskKey: string | null; kind: StopIntentRow["kind"]; strict: boolean; stageIndex?: number | null }): void {
    this.db
      .prepare(
        `INSERT INTO stop_intents (thread_id, task_key, kind, strict, stage_index, status, attempts, error, created_at, ended_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL, ?, NULL)
         ON CONFLICT (thread_id) DO NOTHING`,
      )
      .run(row.threadId, row.taskKey, row.kind, row.strict ? 1 : 0, row.stageIndex ?? null, this.now());
  }
  stopIntent(threadId: string): StopIntentRow | null {
    return (this.db.prepare("SELECT * FROM stop_intents WHERE thread_id = ?").get(threadId) as StopIntentRow | undefined) ?? null;
  }
  pendingStopIntents(): StopIntentRow[] {
    return this.db.prepare("SELECT * FROM stop_intents WHERE status = 'pending' ORDER BY created_at, thread_id").all() as StopIntentRow[];
  }
  confirmStopIntent(threadId: string): boolean {
    return this.db.prepare("UPDATE stop_intents SET status = 'confirmed', error = NULL, ended_at = ? WHERE thread_id = ? AND status = 'pending'").run(this.now(), threadId).changes === 1;
  }
  failStopIntent(threadId: string, error: string): number {
    const row = this.db
      .prepare("UPDATE stop_intents SET attempts = attempts + 1, error = ? WHERE thread_id = ? AND status = 'pending' RETURNING attempts")
      .get(error, threadId) as { attempts: number } | undefined;
    return row?.attempts ?? 0;
  }

  // ── role swaps ────────────────────────────────────────────────────────────────────────────────────────────────

  addRoleSwap(input: {
    id: string;
    requestId?: string | null;
    role: SwapRole;
    taskKey: string | null;
    projectId: string;
    stageId: string | null;
    round: number | null;
    fromThreadId: string;
    providerId: string;
    model: string;
    reason: string;
    actorKind: "human" | "agent";
    actorThreadId: string | null;
    reservedWatchIds: readonly string[];
    retainedWatches: readonly RetainedWatch[];
    metaJson?: string | null;
  }): RoleSwapRow {
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO role_swaps (
           id, request_id, role, task_key, project_id, stage_id, round, from_thread_id, to_thread_id,
           provider_id, model, reason, actor_kind, actor_thread_id, reserved_watch_ids_json,
           transferred_watch_ids_json, retained_watches_json, meta_json, status, superseded_reason,
           created_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'pending', NULL, ?, NULL)`,
      )
      .run(
        input.id,
        input.requestId ?? null,
        input.role,
        input.taskKey,
        input.projectId,
        input.stageId,
        input.round,
        input.fromThreadId,
        input.providerId,
        input.model,
        input.reason,
        input.actorKind,
        input.actorThreadId,
        JSON.stringify(input.reservedWatchIds),
        JSON.stringify(input.retainedWatches),
        input.metaJson ?? null,
        now,
      );
    return this.roleSwap(input.id)!;
  }
  roleSwap(id: string): RoleSwapRow | null {
    return (this.db.prepare("SELECT * FROM role_swaps WHERE id = ?").get(id) as RoleSwapRow | undefined) ?? null;
  }
  roleSwapByRequestId(requestId: string): RoleSwapRow | null {
    return (this.db.prepare("SELECT * FROM role_swaps WHERE request_id = ?").get(requestId) as RoleSwapRow | undefined) ?? null;
  }
  roleSwapsByFromThread(fromThreadId: string, role?: SwapRole): RoleSwapRow[] {
    if (role !== undefined) {
      return this.db
        .prepare("SELECT * FROM role_swaps WHERE from_thread_id = ? AND role = ? AND status IN ('pending', 'adopted') ORDER BY created_at DESC, id DESC")
        .all(fromThreadId, role) as RoleSwapRow[];
    }
    return this.db
      .prepare("SELECT * FROM role_swaps WHERE from_thread_id = ? AND status IN ('pending', 'adopted') ORDER BY created_at DESC, id DESC")
      .all(fromThreadId) as RoleSwapRow[];
  }
  adoptedSwapFromThread(fromThreadId: string, filter?: { taskKey?: string | null; role?: SwapRole }): RoleSwapRow | null {
    const where = ["from_thread_id = ?", "status = 'adopted'", "to_thread_id IS NOT NULL"];
    const params: unknown[] = [fromThreadId];
    if (filter?.taskKey !== undefined) {
      if (filter.taskKey === null) where.push("task_key IS NULL");
      else (where.push("task_key = ?"), params.push(filter.taskKey));
    }
    if (filter?.role !== undefined) (where.push("role = ?"), params.push(filter.role));
    return (
      (this.db
        .prepare(`SELECT * FROM role_swaps WHERE ${where.join(" AND ")} ORDER BY completed_at DESC, id DESC LIMIT 1`)
        .get(...params) as RoleSwapRow | undefined) ?? null
    );
  }
  pendingSwapFromThread(fromThreadId: string, filter?: { taskKey?: string | null; role?: SwapRole }): RoleSwapRow | null {
    const where = ["from_thread_id = ?", "status = 'pending'"];
    const params: unknown[] = [fromThreadId];
    if (filter?.taskKey !== undefined) {
      if (filter.taskKey === null) where.push("task_key IS NULL");
      else (where.push("task_key = ?"), params.push(filter.taskKey));
    }
    if (filter?.role !== undefined) (where.push("role = ?"), params.push(filter.role));
    return (
      (this.db
        .prepare(`SELECT * FROM role_swaps WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT 1`)
        .get(...params) as RoleSwapRow | undefined) ?? null
    );
  }
  pendingRoleSwapForTask(taskKey: string, role: SwapRole): RoleSwapRow | null {
    return (this.db.prepare("SELECT * FROM role_swaps WHERE task_key = ? AND role = ? AND status = 'pending' LIMIT 1").get(taskKey, role) as RoleSwapRow | undefined) ?? null;
  }
  pendingRoleSwapForDelegate(projectId: string): RoleSwapRow | null {
    return (this.db.prepare("SELECT * FROM role_swaps WHERE project_id = ? AND role = 'delegate' AND status = 'pending' LIMIT 1").get(projectId) as RoleSwapRow | undefined) ?? null;
  }
  pendingRoleSwapForSliceLead(projectId: string, sliceId: number): RoleSwapRow | null {
    return (this.db.prepare("SELECT * FROM role_swaps WHERE project_id = ? AND role = 'lead' AND task_key IS NULL AND stage_id = ? AND status = 'pending' LIMIT 1").get(projectId, `slice:${sliceId}`) as RoleSwapRow | undefined) ?? null;
  }
  pendingRoleSwaps(): RoleSwapRow[] {
    return this.db.prepare("SELECT * FROM role_swaps WHERE status = 'pending' ORDER BY created_at, id").all() as RoleSwapRow[];
  }
  updateRoleSwapMeta(id: string, metaJson: string): boolean {
    return this.db.prepare("UPDATE role_swaps SET meta_json = ? WHERE id = ? AND status = 'pending'").run(metaJson, id).changes === 1;
  }
  completeRoleSwap(
    id: string,
    toThreadId: string,
    transferred: readonly TransferredWatch[],
    retained?: readonly RetainedWatch[],
    handoffBody?: string | null,
  ): boolean {
    return (
      this.db
        .prepare(
          `UPDATE role_swaps
           SET status = 'adopted',
               to_thread_id = ?,
               transferred_watch_ids_json = ?,
               retained_watches_json = COALESCE(?, retained_watches_json),
               handoff_body = COALESCE(?, handoff_body),
               handoff_sent = 0,
               completed_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(
          toThreadId,
          JSON.stringify(transferred),
          retained === undefined ? null : JSON.stringify(retained),
          handoffBody ?? null,
          this.now(),
          id,
        ).changes === 1
    );
  }
  pendingSwapHandoffs(): RoleSwapRow[] {
    return this.db
      .prepare("SELECT * FROM role_swaps WHERE status = 'adopted' AND handoff_body IS NOT NULL AND handoff_sent = 0 ORDER BY completed_at, id")
      .all() as RoleSwapRow[];
  }
  markSwapHandoffSent(id: string): boolean {
    return this.db.prepare("UPDATE role_swaps SET handoff_sent = 1 WHERE id = ? AND status = 'adopted' AND handoff_sent = 0").run(id).changes === 1;
  }
  supersedeRoleSwap(id: string, reason: string): boolean {
    return this.db.prepare("UPDATE role_swaps SET status = 'superseded', superseded_reason = ?, completed_at = ? WHERE id = ? AND status = 'pending'").run(reason, this.now(), id).changes === 1;
  }
  supersedeRoleSwapsForTask(taskKey: string, reason: string, roles?: readonly SwapRole[]): number {
    if (roles !== undefined) {
      if (roles.length === 0) return 0;
      const placeholders = roles.map(() => "?").join(", ");
      return this.db.prepare(`UPDATE role_swaps SET status = 'superseded', superseded_reason = ?, completed_at = ? WHERE task_key = ? AND status = 'pending' AND role IN (${placeholders})`).run(reason, this.now(), taskKey, ...roles).changes;
    }
    return this.db.prepare("UPDATE role_swaps SET status = 'superseded', superseded_reason = ?, completed_at = ? WHERE task_key = ? AND status = 'pending'").run(reason, this.now(), taskKey).changes;
  }
  reservedWatchIds(excludeSwapId?: string): Set<string> {
    const rows = (
      excludeSwapId === undefined
        ? this.db.prepare("SELECT reserved_watch_ids_json FROM role_swaps WHERE status = 'pending'").all()
        : this.db.prepare("SELECT reserved_watch_ids_json FROM role_swaps WHERE status = 'pending' AND id <> ?").all(excludeSwapId)
    ) as { reserved_watch_ids_json: string }[];
    const ids = new Set<string>();
    for (const row of rows) {
      const parsed = JSON.parse(row.reserved_watch_ids_json) as unknown;
      if (Array.isArray(parsed)) for (const id of parsed) if (typeof id === "string") ids.add(id);
    }
    return ids;
  }

  // ── project delegates & slices ────────────────────────────────────────────────────────────────────────────────

  setProjectDelegate(projectId: string, threadId: string, model?: { providerId?: string | null; model?: string | null }): ProjectDelegateRow {
    this.db
      .prepare(
        `INSERT INTO project_delegates (project_id, thread_id, provider_id, model, gen, updated_at)
         VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT (project_id) DO UPDATE SET
           thread_id = excluded.thread_id,
           provider_id = excluded.provider_id,
           model = excluded.model,
           gen = project_delegates.gen + 1,
           updated_at = excluded.updated_at`,
      )
      .run(projectId, threadId, model?.providerId ?? null, model?.model ?? null, this.now());
    return this.projectDelegate(projectId)!;
  }
  projectDelegate(projectId: string): ProjectDelegateRow | null {
    return (this.db.prepare("SELECT * FROM project_delegates WHERE project_id = ?").get(projectId) as ProjectDelegateRow | undefined) ?? null;
  }
  listProjectDelegates(): ProjectDelegateRow[] {
    return this.db.prepare("SELECT * FROM project_delegates ORDER BY project_id").all() as ProjectDelegateRow[];
  }
  projectDelegatesByThread(threadId: string): ProjectDelegateRow[] {
    return this.db.prepare("SELECT * FROM project_delegates WHERE thread_id = ? ORDER BY project_id").all(threadId) as ProjectDelegateRow[];
  }
  clearProjectDelegate(projectId: string): boolean {
    return this.db.prepare("DELETE FROM project_delegates WHERE project_id = ?").run(projectId).changes === 1;
  }
  setProjectPersonNote(
    project: string,
    note: { authorThreadId: string | null; authorLabel: string; body: string },
  ): ProjectPersonNoteRow {
    this.db
      .prepare(
        `INSERT INTO project_person_notes (project, author_thread_id, author_label, body, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (project) DO UPDATE SET
           author_thread_id = excluded.author_thread_id,
           author_label = excluded.author_label,
           body = excluded.body,
           updated_at = excluded.updated_at`,
      )
      .run(project, note.authorThreadId, note.authorLabel, note.body, this.now());
    return this.projectPersonNote(project)!;
  }
  projectPersonNote(project: string): ProjectPersonNoteRow | null {
    return (this.db.prepare("SELECT * FROM project_person_notes WHERE project = ?").get(project) as ProjectPersonNoteRow | undefined) ?? null;
  }
  listProjectPersonNotes(): ProjectPersonNoteRow[] {
    return this.db.prepare("SELECT * FROM project_person_notes ORDER BY updated_at DESC, project ASC").all() as ProjectPersonNoteRow[];
  }
  setTaskLead(taskKey: string, threadId: string | null): void {
    this.db.prepare("UPDATE tasks SET lead_thread_id = ?, lead_gen = lead_gen + 1, updated_at = ? WHERE key = ?").run(threadId, this.now(), taskKey);
  }
  tasksLedBy(threadId: string, projectId?: string): TaskRow[] {
    if (projectId !== undefined) {
      return this.db.prepare("SELECT * FROM tasks WHERE lead_thread_id = ? AND project_id = ? AND phase NOT IN ('done', 'cancelled') ORDER BY created_at, seq").all(threadId, projectId) as TaskRow[];
    }
    return this.db.prepare("SELECT * FROM tasks WHERE lead_thread_id = ? AND phase NOT IN ('done', 'cancelled') ORDER BY created_at, seq").all(threadId) as TaskRow[];
  }
  insertSlice(row: { projectId: string; name: string; leadThreadId?: string | null; scopeJson?: string; labelsJson?: string }): SliceRow {
    const result = this.db
      .prepare("INSERT INTO slices (project_id, name, lead_thread_id, lead_gen, scope_json, labels_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(row.projectId, row.name, row.leadThreadId ?? null, row.leadThreadId ? 1 : 0, row.scopeJson ?? "[]", row.labelsJson ?? "[]", this.now());
    return this.slice(Number(result.lastInsertRowid))!;
  }
  slice(id: number): SliceRow | null {
    return (this.db.prepare("SELECT * FROM slices WHERE id = ?").get(id) as SliceRow | undefined) ?? null;
  }
  slices(projectId: string): SliceRow[] {
    return this.db.prepare("SELECT * FROM slices WHERE project_id = ? ORDER BY created_at, id").all(projectId) as SliceRow[];
  }
  sliceByName(projectId: string, name: string): SliceRow | null {
    return (this.db.prepare("SELECT * FROM slices WHERE project_id = ? AND lower(name) = lower(?)").get(projectId, name) as SliceRow | undefined) ?? null;
  }
  slicesLedBy(threadId: string, projectId?: string): SliceRow[] {
    if (projectId !== undefined) {
      return this.db.prepare("SELECT * FROM slices WHERE lead_thread_id = ? AND project_id = ? ORDER BY id").all(threadId, projectId) as SliceRow[];
    }
    return this.db.prepare("SELECT * FROM slices WHERE lead_thread_id = ? ORDER BY id").all(threadId) as SliceRow[];
  }
  allSlices(): SliceRow[] {
    return this.db.prepare("SELECT * FROM slices ORDER BY id").all() as SliceRow[];
  }
  setSliceLead(sliceId: number, threadId: string | null): void {
    this.db.prepare("UPDATE slices SET lead_thread_id = ?, lead_gen = lead_gen + 1 WHERE id = ?").run(threadId, sliceId);
  }

  // ── thread watches ────────────────────────────────────────────────────────────────────────────────────────────

  addWatch(row: {
    id: string;
    threadId: string;
    projectId: string | null;
    scopeKind: ThreadWatchRow["scope_kind"];
    scope: string;
    role?: string | null;
    kindsJson?: string;
    mode?: "queue" | "steer";
    until?: "task-end" | "never";
    cursor?: number;
  }): ThreadWatchRow {
    const initialCursor = row.cursor ?? 0;
    this.db
      .prepare(
        `INSERT INTO thread_watches (id, thread_id, project_id, scope_kind, scope, role, kinds_json, mode, until, cursor, interactive_cursor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.threadId,
        row.projectId,
        row.scopeKind,
        row.scope,
        row.role ?? null,
        row.kindsJson ?? "[]",
        row.mode ?? "queue",
        row.until ?? "never",
        initialCursor,
        initialCursor,
        this.now(),
      );
    return this.watch(row.id)!;
  }
  watch(id: string): ThreadWatchRow | null {
    return (this.db.prepare("SELECT * FROM thread_watches WHERE id = ?").get(id) as ThreadWatchRow | undefined) ?? null;
  }
  allWatches(): ThreadWatchRow[] {
    return this.db.prepare("SELECT * FROM thread_watches ORDER BY created_at, id").all() as ThreadWatchRow[];
  }
  removeWatch(id: string): boolean {
    return this.db.prepare("DELETE FROM thread_watches WHERE id = ?").run(id).changes === 1;
  }
  removeWatchesByRole(projectId: string, role: string): number {
    return this.db.prepare("DELETE FROM thread_watches WHERE project_id = ? AND role = ?").run(projectId, role).changes;
  }
  updateWatchCursor(id: string, threadId: string, cursor: number): boolean {
    return (
      this.db
        .prepare("UPDATE thread_watches SET cursor = ? WHERE id = ? AND thread_id = ? AND cursor < ?")
        .run(cursor, id, threadId, cursor).changes === 1
    );
  }
  updateWatchInteractiveCursor(id: string, threadId: string, cursor: number): boolean {
    return (
      this.db
        .prepare("UPDATE thread_watches SET interactive_cursor = ? WHERE id = ? AND thread_id = ? AND interactive_cursor < ?")
        .run(cursor, id, threadId, cursor).changes === 1
    );
  }
  watchesForThread(threadId: string): ThreadWatchRow[] {
    return this.db.prepare("SELECT * FROM thread_watches WHERE thread_id = ? ORDER BY created_at, id").all(threadId) as ThreadWatchRow[];
  }
  moveSelectedWatches(fromThreadId: string, toThreadId: string, watchIds: readonly string[]): TransferredWatch[] {
    const moved: TransferredWatch[] = [];
    for (const id of watchIds) {
      const updated = this.db.prepare("UPDATE thread_watches SET thread_id = ? WHERE id = ? AND thread_id = ?").run(toThreadId, id, fromThreadId).changes;
      if (updated === 1) moved.push({ fromId: id, toId: id });
    }
    return moved;
  }

  // ── verified test runs ────────────────────────────────────────────────────────────────────────────────────────

  insertTestRun(row: { id: string; taskKey: string; threadId: string; commitSha: string; command: string; exitCode: number; passed: boolean }): TestRunRow {
    this.db
      .prepare("INSERT INTO test_runs (id, task_key, thread_id, commit_sha, command, exit_code, passed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, row.taskKey, row.threadId, row.commitSha, row.command, row.exitCode, row.passed ? 1 : 0, this.now());
    return this.db.prepare("SELECT * FROM test_runs WHERE id = ?").get(row.id) as TestRunRow;
  }
  testRuns(taskKey: string, commitSha?: string): TestRunRow[] {
    if (commitSha !== undefined) {
      return this.db.prepare("SELECT * FROM test_runs WHERE task_key = ? AND commit_sha = ? ORDER BY created_at, id").all(taskKey, commitSha) as TestRunRow[];
    }
    return this.db.prepare("SELECT * FROM test_runs WHERE task_key = ? ORDER BY created_at, id").all(taskKey) as TestRunRow[];
  }

  // ── thread deliveries (outbox for tell) ─────────────────────────────────────────────────────────────────────

  insertThreadDelivery(row: {
    requestId: string;
    fromActor: string;
    toThreadId: string;
    taskKey: string | null;
    body: string;
  }): number {
    const result = this.db
      .prepare(
        `INSERT INTO thread_deliveries (request_id, from_actor, to_thread_id, task_key, body, status, attempts, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, ?)`,
      )
      .run(row.requestId, row.fromActor, row.toThreadId, row.taskKey, row.body, this.now());
    return Number(result.lastInsertRowid);
  }
  pendingThreadDeliveries(): ThreadDeliveryRow[] {
    return this.db.prepare("SELECT * FROM thread_deliveries WHERE status = 'pending' ORDER BY id").all() as ThreadDeliveryRow[];
  }
  settleThreadDelivery(id: number): boolean {
    return this.db.prepare("UPDATE thread_deliveries SET status = 'done', error = NULL, done_at = ? WHERE id = ? AND status = 'pending'").run(this.now(), id).changes === 1;
  }
  failThreadDelivery(id: number, error: string, limit: number): "pending" | "failed" | null {
    const row = this.db
      .prepare(
        `UPDATE thread_deliveries
         SET attempts = attempts + 1,
             error = ?,
             status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END,
             done_at = CASE WHEN attempts + 1 >= ? THEN ? ELSE NULL END
         WHERE id = ? AND status = 'pending'
         RETURNING status`,
      )
      .get(error, limit, limit, this.now(), id) as { status: "pending" | "failed" } | undefined;
    return row?.status ?? null;
  }
  requeueFailedThreadDeliveries(): ThreadDeliveryRow[] {
    return this.db
      .prepare("UPDATE thread_deliveries SET status = 'pending', attempts = 0, done_at = NULL WHERE status = 'failed' RETURNING *")
      .all() as ThreadDeliveryRow[];
  }

  // ── Web Push subscriptions ────────────────────────────────────────────────────────────────────────────────────

  upsertPushSubscription(input: {
    id: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    label?: string | null;
  }): PushSubscriptionRow {
    const label = input.label ?? null;
    this.db
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, label, created_at, last_success_at, last_error)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
         ON CONFLICT(endpoint) DO UPDATE SET
           id = excluded.id,
           p256dh = excluded.p256dh,
           auth = excluded.auth,
           label = COALESCE(excluded.label, push_subscriptions.label),
           created_at = excluded.created_at,
           last_success_at = NULL,
           last_error = NULL`,
      )
      .run(input.id, input.endpoint, input.p256dh, input.auth, label, this.now());
    return this.db.prepare("SELECT * FROM push_subscriptions WHERE endpoint = ?").get(input.endpoint) as PushSubscriptionRow;
  }

  pushSubscriptions(): PushSubscriptionRow[] {
    return this.db.prepare("SELECT * FROM push_subscriptions ORDER BY created_at, id").all() as PushSubscriptionRow[];
  }

  pushSubscriptionByEndpoint(endpoint: string): PushSubscriptionRow | null {
    return (this.db.prepare("SELECT * FROM push_subscriptions WHERE endpoint = ?").get(endpoint) as PushSubscriptionRow | undefined) ?? null;
  }

  deletePushSubscription(endpoint: string): boolean {
    return this.db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint).changes > 0;
  }

  deletePushSubscriptionIfMatch(endpoint: string, expected: { id: string; p256dh: string; auth: string }): boolean {
    return (
      this.db
        .prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND id = ? AND p256dh = ? AND auth = ?")
        .run(endpoint, expected.id, expected.p256dh, expected.auth).changes > 0
    );
  }

  recordPushSuccessIfMatch(endpoint: string, expected: { id: string; p256dh: string; auth: string }): boolean {
    return (
      this.db
        .prepare("UPDATE push_subscriptions SET last_success_at = ?, last_error = NULL WHERE endpoint = ? AND id = ? AND p256dh = ? AND auth = ?")
        .run(this.now(), endpoint, expected.id, expected.p256dh, expected.auth).changes > 0
    );
  }

  recordPushErrorIfMatch(endpoint: string, expected: { id: string; p256dh: string; auth: string }, error: string): boolean {
    return (
      this.db
        .prepare("UPDATE push_subscriptions SET last_error = ? WHERE endpoint = ? AND id = ? AND p256dh = ? AND auth = ?")
        .run(error, endpoint, expected.id, expected.p256dh, expected.auth).changes > 0
    );
  }
}
