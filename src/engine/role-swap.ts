// Generic role-neutral thread swap engine (`swap-thread`) with `RoleSwapAdapter` covering all five roles:
// worker, respondent, orchestrator, delegate, and lead (task lead and slice lead).
//
// Shared 6-step lifecycle (modeled on bb-plugin-factory src/engine/role-swap*.ts):
//   1. resolve (--thread primary, --task shorthand, optional --role / --project / --slice)
//   2. authorize (vouched caller, refuseOwn, refuseLoosening, no self-swap)
//   3. live verify (provider/model catalog + exact pi.live idle/queue check — zero active-turn interruption)
//   4. atomic recheck + commit (no intervening await; non-blocking watch classification)
//   5. strict retirement via atomic pi.live stopIfIdle (worker, respondent, orchestrator)
//   6. spawn replacement + issue bearer token + atomic adopt + move selected watches (retaining verified test_runs)
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { FactoryError, Forbidden } from "../errors.js";
import type { FactoryHost } from "../host/types.js";
import { parseRoleAgents } from "./role-agents.js";
import type {
  ProjectDelegateRow,
  RetainedWatch,
  RoleSwapRow,
  SliceRow,
  StopIntentRow,
  Store,
  SwapRole,
  TaskRow,
  ThreadWatchRow,
  TransferredWatch,
} from "../store/store.js";
import { modelFamily, parseExpandedPipeline, type Pipeline, type QuestionItem, type Stage } from "./pipeline.js";
import { delegateInstructions, leadInstructions, orchestratorInstructions, reviewerInstructions, reviewMessage, shapingPrompt, workerInstructions, workerStagePrompt } from "./prompts.js";
import type { StopManager } from "./stops.js";

export const SWAP_ROLES = ["worker", "respondent", "orchestrator", "delegate", "lead"] as const;
const TASK_TARGET_ROLES = new Set<SwapRole>(["worker", "respondent", "orchestrator", "lead"]);
const ENDED = new Set(["done", "cancelled"]);

export type SwapActor = { threadId: string; vouched?: boolean } | null;

export const swapThreadInputSchema = z
  .object({
    threadId: z.string().trim().min(1).max(100).optional().describe("The active thread ID to swap (primary target). Provide threadId or task, not both."),
    task: z.string().trim().min(1).max(40).optional().describe("Task key shorthand (e.g. PIF-1) to swap that task's worker (default) or unambiguous --role binding."),
    role: z.enum(SWAP_ROLES).optional().describe("Optional role disambiguator when a thread holds multiple active roles."),
    projectId: z.string().trim().min(1).max(100).optional().describe("Optional project ID disambiguator."),
    slice: z.string().trim().min(1).max(60).optional().describe("Optional slice name disambiguator (lead swaps only)."),
    providerId: z.string().trim().min(1).max(100).describe("Replacement agent provider ID."),
    model: z.string().trim().min(1).max(100).describe("Replacement agent model ID."),
    reason: z.string().trim().min(1).max(1000).describe("Reason for swapping the thread."),
    requestId: z.string().trim().min(1).max(100).optional().describe("Optional idempotency key for safe retries."),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasThread = data.threadId !== undefined;
    const hasTask = data.task !== undefined;
    if (!hasThread && !hasTask) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Provide either threadId (--thread) or task (--task)." });
    }
    if (hasThread && hasTask) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Provide only one of threadId (--thread) or task (--task), not both." });
    }
    if (hasTask && data.role !== undefined && !TASK_TARGET_ROLES.has(data.role)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["role"],
        message: `task (--task) targets a task's worker, respondent, orchestrator, or lead; use threadId (--thread) for role "${data.role}".`,
      });
    }
    if (data.slice !== undefined) {
      if (hasTask) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["slice"], message: "Provide either slice (--slice) or task (--task), not both." });
      }
      if (data.role !== undefined && data.role !== "lead") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["slice"], message: 'slice (--slice) is only valid when swapping a lead (omit --role or pass --role lead).' });
      }
    }
  });

export type SwapThreadInput = z.infer<typeof swapThreadInputSchema>;

export interface SwapTargetSelector {
  threadId?: string;
  task?: string;
  role?: SwapRole;
  projectId?: string;
  slice?: string;
}

export interface RoleBinding {
  role: SwapRole;
  threadId: string;
  projectId: string;
  taskKey: string | null;
  stageId: string | null;
  stageLabel: string | null;
  roleLabel: string;
  sliceId?: number | null;
  sliceName?: string | null;
  summary: string;
}

export interface SwapThreadResult {
  swapId: string;
  status: "accepted" | "adopted" | "superseded";
  role: SwapRole;
  target: {
    threadId: string;
    taskKey: string | null;
    projectId: string;
    stageId: string | null;
    stageLabel: string | null;
    roleLabel: string;
  };
  agent: {
    providerId: string;
    model: string;
  };
  watches: {
    selected: string[];
    retained: RetainedWatch[];
  };
  adoptedThreadId?: string;
  transferredLeads?: { tasks: string[]; slices: string[] };
  nextStep: string;
}

export interface RoleSwapAdapter<TTarget extends RoleBinding = RoleBinding, TPre = unknown> {
  readonly role: SwapRole;
  resolve(selector: SwapTargetSelector): TTarget[];
  authorize(target: TTarget, by: SwapActor): void;
  checkBlockers(target: TTarget): TPre;
  commit(context: { target: TTarget; pre: TPre; input: SwapThreadInput; by: SwapActor }): { result: SwapThreadResult; afterCommit: () => void };
}

export interface RoleSwapDeps {
  store: Store;
  host: FactoryHost;
  stops: StopManager;
  atomic: <T>(work: () => T, drain?: boolean) => T;
  event: (taskKey: string | null, kind: string, actor: string, body: string) => void;
  message: (taskKey: string, threadId: string | null, body: string, role?: SwapRole) => void;
  track: (work: Promise<unknown>, what: string, taskKey?: string | null) => void;
  fail: (error: unknown, what: string, taskKey?: string | null) => void;
  issueToken: (threadId: string, role: string) => string;
  refuseOwn: (by: SwapActor, on: { projectId: string } | { task: TaskRow }, what: string) => void;
  refuseLoosening: (by: SwapActor, on: { projectId: string } | { task: TaskRow }, what: string) => void;
  onRoleAdopted?: (info: {
    role: SwapRole;
    fromThreadId: string;
    toThreadId: string;
    taskKey: string | null;
    projectId: string;
    sliceId: number | null;
  }) => void;
}

interface SwapMeta {
  kind: SwapRole;
  stageIndex?: number;
  stageLabel?: string | null;
  roleLabel: string;
  runId?: number;
  itemId?: string;
  delegateGen?: number;
  leadKind?: "task" | "slice";
  leadGen?: number;
  sliceId?: number | null;
  sliceName?: string | null;
}

const asciiFold = (value: string) => value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
const actorWords = (by: SwapActor) => (by === null ? "person" : `thread ${by.threadId}`);

function parseMeta(row: RoleSwapRow): SwapMeta | null {
  if (row.meta_json === null) return null;
  try {
    return JSON.parse(row.meta_json) as SwapMeta;
  } catch {
    return null;
  }
}

export function formatSwapThreadResult(result: SwapThreadResult): string {
  const where = result.target.taskKey !== null ? `${result.role} of ${result.target.taskKey}` : `${result.role} (${result.target.projectId})`;
  const lines = [
    result.adoptedThreadId !== undefined
      ? `Swap completed (${result.swapId}): replaced ${where} (thread ${result.target.threadId}) with ${result.adoptedThreadId} (${result.agent.providerId} ${result.agent.model}).`
      : `Swap accepted (${result.swapId}): replacing ${where} (thread ${result.target.threadId}) with ${result.agent.providerId} ${result.agent.model}.`,
    result.nextStep,
  ];
  if (result.watches.selected.length > 0) {
    lines.push(`Watches selected (${result.watches.selected.length}): ${result.watches.selected.join(", ")}.`);
  }
  if (result.watches.retained.length > 0) {
    lines.push(`Watches retained on ${result.target.threadId} (${result.watches.retained.length}): ${result.watches.retained.map((w) => `${w.id} (${w.reason})`).join("; ")}.`);
  }
  return lines.join("\n");
}

export function createRoleSwap(deps: RoleSwapDeps) {
  const { store, host, stops } = deps;
  const spawning = new Set<string>();

  const pipelineOf = (task: TaskRow): Pipeline => JSON.parse(task.pipeline_json) as Pipeline;
  const stageOf = (task: TaskRow, index = task.stage_index): Stage => {
    const stage = pipelineOf(task).stages[index];
    if (stage === undefined) throw new FactoryError(`${task.key} has no stage ${index}.`);
    return stage;
  };

  const nextSwapId = (): string => `swap_${randomUUID().slice(0, 8)}`;

  const discoverBindingsForThread = (threadId: string, projectId?: string): RoleBinding[] => {
    const bindings: RoleBinding[] = [];
    const activeTasks = store.tasks().filter((t) => !ENDED.has(t.phase));

    for (const task of activeTasks) {
      if (projectId !== undefined && task.project_id !== projectId) continue;
      if (task.worker_thread_id === threadId) {
        const stage = stageOf(task);
        bindings.push({
          role: "worker",
          threadId,
          projectId: task.project_id,
          taskKey: task.key,
          stageId: stage.id,
          stageLabel: stage.label,
          roleLabel: "Worker",
          summary: `worker on ${task.key} (stage ${stage.label}, project ${task.project_id})`,
        });
      }
      if (task.orchestrator_thread_id === threadId) {
        const stage = stageOf(task);
        bindings.push({
          role: "orchestrator",
          threadId,
          projectId: task.project_id,
          taskKey: task.key,
          stageId: stage.id,
          stageLabel: stage.label,
          roleLabel: "Orchestrator",
          summary: `orchestrator on ${task.key} (project ${task.project_id})`,
        });
      }
      if (task.lead_thread_id === threadId) {
        bindings.push({
          role: "lead",
          threadId,
          projectId: task.project_id,
          taskKey: task.key,
          stageId: null,
          stageLabel: null,
          roleLabel: "Lead",
          sliceId: null,
          sliceName: null,
          summary: `lead on ${task.key} (project ${task.project_id})`,
        });
      }
    }

    const waitingRun = store.runWaitingOn(threadId);
    if (waitingRun !== null) {
      const task = store.task(waitingRun.task_key);
      if (task !== null && !ENDED.has(task.phase) && (projectId === undefined || task.project_id === projectId)) {
        const stage = stageOf(task, waitingRun.stage_index);
        const item = stage.gate[waitingRun.item_index];
        if (item?.kind === "question" && item.askedOf.kind === "agent") {
          bindings.push({
            role: "respondent",
            threadId,
            projectId: task.project_id,
            taskKey: task.key,
            stageId: stage.id,
            stageLabel: stage.label,
            roleLabel: "Reviewer",
            summary: `respondent on ${task.key} (gate item ${item.id}, project ${task.project_id})`,
          });
        }
      }
    }

    for (const del of store.projectDelegatesByThread(threadId)) {
      if (projectId !== undefined && del.project_id !== projectId) continue;
      bindings.push({
        role: "delegate",
        threadId,
        projectId: del.project_id,
        taskKey: null,
        stageId: null,
        stageLabel: null,
        roleLabel: "Delegate",
        summary: `delegate (project ${del.project_id})`,
      });
    }

    for (const slice of store.slicesLedBy(threadId, projectId)) {
      bindings.push({
        role: "lead",
        threadId,
        projectId: slice.project_id,
        taskKey: null,
        stageId: `slice:${slice.id}`,
        stageLabel: slice.name,
        roleLabel: `Slice lead (${slice.name})`,
        sliceId: slice.id,
        sliceName: slice.name,
        summary: `lead on slice ${slice.name} (project ${slice.project_id})`,
      });
    }

    return bindings;
  };

  /** Classify watches on fromThreadId for task-scoped roles (worker, respondent, orchestrator). Never blocks. */
  const classifyTaskWatches = (fromThreadId: string, binding: RoleBinding, excludeSwapId?: string): { selected: string[]; retained: RetainedWatch[] } => {
    const watches = store.watchesForThread(fromThreadId);
    if (watches.length === 0) return { selected: [], retained: [] };
    const competing = discoverBindingsForThread(fromThreadId).some(
      (b) => !(b.role === binding.role && b.taskKey === binding.taskKey && b.projectId === binding.projectId),
    );
    const reserved = store.reservedWatchIds(excludeSwapId);
    const selected: string[] = [];
    const retained: RetainedWatch[] = [];

    for (const w of watches) {
      if (w.role !== null) {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: `role subscription (${w.role})` });
      } else if (w.scope_kind === "personal" || w.scope_kind === "github") {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: `${w.scope_kind} watch` });
      } else if (w.scope_kind !== "task") {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: `broad ${w.scope_kind} scope watch` });
      } else if (binding.taskKey === null || w.scope !== binding.taskKey) {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: `watch for another task (${w.scope})` });
      } else if (w.project_id !== null && w.project_id !== binding.projectId) {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: `watch scoped to another project (${w.project_id})` });
      } else if (competing) {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: "thread holds competing role(s); watch ownership is ambiguous" });
      } else if (reserved.has(w.id)) {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: "watch is already reserved by another pending swap" });
      } else {
        selected.push(w.id);
      }
    }
    return { selected, retained };
  };

  /** Classify watches for a project delegate swap. Transfers unambiguous project-scoped watches and the project's delegate role subscription; retains personal, github, conflicting, competing-role, and other-project watches. */
  const classifyDelegateWatches = (fromThreadId: string, projectId: string, excludeSwapId?: string): { selected: string[]; retained: RetainedWatch[] } => {
    const watches = store.watchesForThread(fromThreadId);
    if (watches.length === 0) return { selected: [], retained: [] };
    const reserved = store.reservedWatchIds(excludeSwapId);
    const activeBindings = discoverBindingsForThread(fromThreadId);
    const selected: string[] = [];
    const retained: RetainedWatch[] = [];

    const checkProjectMatch = (w: ThreadWatchRow): { ok: true } | { ok: false; reason: string } => {
      if (w.scope_kind === "project") {
        if (w.project_id !== null && w.project_id !== w.scope) {
          return { ok: false, reason: `conflicting project scope (${w.project_id} vs ${w.scope})` };
        }
        return w.scope === projectId ? { ok: true } : { ok: false, reason: `watch scoped to another project (${w.scope})` };
      }
      if (w.scope_kind === "task") {
        const task = store.task(w.scope);
        if (w.project_id !== null && task !== null && w.project_id !== task.project_id) {
          return { ok: false, reason: `conflicting project scope (${w.project_id} vs ${task.project_id})` };
        }
        const taskProject = task?.project_id ?? w.project_id;
        if (taskProject !== projectId) {
          return { ok: false, reason: `watch scoped to another project (${taskProject ?? "unknown"})` };
        }
        if (activeBindings.some((b) => b.role !== "delegate" && b.role !== "lead" && b.taskKey === w.scope)) {
          return { ok: false, reason: "thread holds competing role(s) for this task; watch ownership is ambiguous" };
        }
        return { ok: true };
      }
      return { ok: false, reason: `${w.scope_kind} watch` };
    };

    for (const w of watches) {
      if (reserved.has(w.id)) {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: "watch is already reserved by another pending swap" });
      } else if (w.scope_kind === "personal" || w.scope_kind === "github") {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: `${w.scope_kind} watch` });
      } else if (w.role !== null && w.role !== "delegate") {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: `role subscription (${w.role})` });
      } else {
        const matched = checkProjectMatch(w);
        if (matched.ok) selected.push(w.id);
        else retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: matched.reason });
      }
    }
    return { selected, retained };
  };

  /** Classify watches for a lead swap (task lead or slice lead). Never blocks. */
  const classifyLeadWatches = (fromThreadId: string, binding: RoleBinding, excludeSwapId?: string): { selected: string[]; retained: RetainedWatch[] } => {
    const watches = store.watchesForThread(fromThreadId);
    if (watches.length === 0) return { selected: [], retained: [] };
    const reserved = store.reservedWatchIds(excludeSwapId);
    const otherBindings = discoverBindingsForThread(fromThreadId).filter(
      (b) => !(b.role === "lead" && b.projectId === binding.projectId && b.taskKey === binding.taskKey && b.sliceId === binding.sliceId),
    );
    const hasCompeting = otherBindings.some((b) => b.projectId === binding.projectId);
    const selected: string[] = [];
    const retained: RetainedWatch[] = [];

    for (const w of watches) {
      if (w.role !== null) {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: `role subscription (${w.role})` });
      } else if (w.scope_kind === "personal" || w.scope_kind === "github") {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: `${w.scope_kind} watch` });
      } else if (w.scope_kind !== "task") {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: `broad ${w.scope_kind} scope watch` });
      } else if (binding.taskKey === null || w.scope !== binding.taskKey) {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: `watch for another task (${w.scope})` });
      } else if (w.project_id !== null && w.project_id !== binding.projectId) {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: `watch scoped to another project (${w.project_id})` });
      } else if (hasCompeting) {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: "thread holds competing role(s); watch ownership is ambiguous" });
      } else if (reserved.has(w.id)) {
        retained.push({ id: w.id, scopeKind: w.scope_kind, scope: w.scope, reason: "watch is already reserved by another pending swap" });
      } else {
        selected.push(w.id);
      }
    }
    return { selected, retained };
  };

  /** Shared authorization check for task-scoped swaps (worker, respondent, orchestrator). */
  const authorizeTaskSwap = (task: TaskRow, roleWords: string, targetThreadId: string, by: SwapActor): void => {
    if (by === null) return;
    if (by.vouched === false) {
      throw new Forbidden(`Swapping the ${roleWords} of ${task.key}: caller thread identity is not vouched.`);
    }
    if (by.threadId === targetThreadId) {
      throw new Forbidden(`Swapping the ${roleWords} of ${task.key}: a thread cannot swap itself.`);
    }
    deps.refuseOwn(by, { task }, `Swapping the ${roleWords} of ${task.key}`);
    const isLead = task.lead_thread_id === by.threadId;
    const isDelegate = store.projectDelegate(task.project_id)?.thread_id === by.threadId;
    if (!isLead && !isDelegate) {
      throw new Forbidden(`Swapping the ${roleWords} of ${task.key}: only the person, the task's lead, or the project's delegate can swap it.`);
    }
  };

  const assertIndependentFromReviewers = (roleLabel: string, candidate: { providerId: string; model: string }, stage: Stage): void => {
    const candidateFamily = modelFamily(candidate);
    if (candidateFamily === null) return;
    for (const item of stage.gate) {
      if (item.kind === "question" && item.askedOf.kind === "agent" && modelFamily(item.askedOf) === candidateFamily) {
        throw new FactoryError(
          `The selected ${roleLabel.toLowerCase()} (${candidate.providerId} ${candidate.model}) and gate reviewer "${item.id}" share model family ${candidateFamily}. Choose a model from another family.`,
        );
      }
    }
  };

  // ── 1. Worker adapter ───────────────────────────────────────────────────────────────────────────────────────

  const workerAdapter: RoleSwapAdapter<RoleBinding, { task: TaskRow; stage: Stage }> = {
    role: "worker",
    resolve(selector) {
      if (selector.task !== undefined) {
        const task = store.task(selector.task);
        if (task === null) throw new FactoryError(`There is no task ${selector.task}.`);
        if (selector.projectId !== undefined && task.project_id !== selector.projectId) {
          throw new FactoryError(`${task.key} belongs to project ${task.project_id}, not ${selector.projectId}.`);
        }
        if (task.worker_thread_id === null) throw new FactoryError(`${task.key} has no active worker thread to swap.`);
        const stage = stageOf(task);
        return [
          {
            role: "worker",
            threadId: task.worker_thread_id,
            projectId: task.project_id,
            taskKey: task.key,
            stageId: stage.id,
            stageLabel: stage.label,
            roleLabel: "Worker",
            summary: `worker on ${task.key} (stage ${stage.label}, project ${task.project_id})`,
          },
        ];
      }
      if (selector.threadId === undefined) return [];
      return discoverBindingsForThread(selector.threadId, selector.projectId).filter((b) => b.role === "worker");
    },
    authorize(target, by) {
      const task = store.task(target.taskKey!)!;
      authorizeTaskSwap(task, "worker", target.threadId, by);
    },
    checkBlockers(target) {
      const task = store.task(target.taskKey!);
      if (task === null || task.phase !== "building") {
        throw new FactoryError(`${target.taskKey} is ${task?.phase ?? "missing"}: a worker can be swapped only while building.`);
      }
      if (task.slot_waiting === 1) {
        throw new FactoryError(`${task.key} is waiting for a scheduler slot and cannot swap its worker until admitted.`);
      }
      if (task.worker_thread_id !== target.threadId) {
        throw new FactoryError(`${task.key} has no matching worker thread ${target.threadId}.`);
      }
      if (store.pendingRoleSwapForTask(task.key, "worker") !== null) {
        throw new FactoryError(`${task.key} already has a pending worker swap.`);
      }
      if (store.stopIntent(target.threadId)?.status === "pending") {
        throw new FactoryError(`${task.key}'s worker ${target.threadId} already has a pending stop intent.`);
      }
      return { task, stage: stageOf(task) };
    },
    commit({ target, pre, input, by }) {
      const current = workerAdapter.checkBlockers(target);
      workerAdapter.authorize(target, by);
      if (current.task.worker_thread_id !== pre.task.worker_thread_id || current.task.stage_index !== pre.task.stage_index || current.task.round !== pre.task.round) {
        throw new FactoryError(`${target.taskKey} moved on while its worker was checked: nothing changed.`);
      }
      assertIndependentFromReviewers("worker", { providerId: input.providerId, model: input.model }, current.stage);

      const pipeline = pipelineOf(current.task);
      const nextPipeline: Pipeline = parseExpandedPipeline({
        ...pipeline,
        stages: pipeline.stages.map((s, idx) =>
          idx === current.task.stage_index ? { ...s, role: { ...s.role, providerId: input.providerId, model: input.model } } : s,
        ),
      });
      const watches = classifyTaskWatches(target.threadId, target);
      const swapId = nextSwapId();
      const meta: SwapMeta = { kind: "worker", stageIndex: current.task.stage_index, stageLabel: current.stage.label, roleLabel: "Worker" };

      store.updateTask(current.task.key, { pipeline_json: JSON.stringify(nextPipeline) });
      // Keep the retiring worker unretired until strict idle stop confirms so refuseOwn/refuseLoosening stay active.
      stops.claim({ threadId: target.threadId, taskKey: current.task.key, kind: "retire", strict: true, stageIndex: current.task.stage_index });
      const swap = store.addRoleSwap({
        id: swapId,
        requestId: input.requestId ?? null,
        role: "worker",
        taskKey: current.task.key,
        projectId: current.task.project_id,
        stageId: current.stage.id,
        round: current.task.round,
        fromThreadId: target.threadId,
        providerId: input.providerId,
        model: input.model,
        reason: input.reason,
        actorKind: by === null ? "human" : "agent",
        actorThreadId: by?.threadId ?? null,
        reservedWatchIds: watches.selected,
        retainedWatches: watches.retained,
        metaJson: JSON.stringify(meta),
      });
      deps.event(current.task.key, "swap_requested", actorWords(by), `Swapping worker ${target.threadId} to ${input.providerId} ${input.model}: ${input.reason}`);

      const result: SwapThreadResult = {
        swapId: swap.id,
        status: "accepted",
        role: "worker",
        target: { threadId: target.threadId, taskKey: current.task.key, projectId: current.task.project_id, stageId: current.stage.id, stageLabel: current.stage.label, roleLabel: "Worker" },
        agent: { providerId: input.providerId, model: input.model },
        watches,
        nextStep: "The previous worker is retiring via conditional idle stop; the replacement starts once idle stop confirms.",
      };
      return {
        result,
        afterCommit: () => deps.track(stops.attempt(target.threadId), `Stopping swapped worker ${target.threadId}`, current.task.key),
      };
    },
  };

  // ── 2. Respondent adapter ───────────────────────────────────────────────────────────────────────────────────

  const respondentAdapter: RoleSwapAdapter<RoleBinding, { task: TaskRow; stage: Stage; runId: number; item: QuestionItem }> = {
    role: "respondent",
    resolve(selector) {
      if (selector.task !== undefined) {
        const task = store.task(selector.task);
        if (task === null) throw new FactoryError(`There is no task ${selector.task}.`);
        if (selector.projectId !== undefined && task.project_id !== selector.projectId) {
          throw new FactoryError(`${task.key} belongs to project ${task.project_id}, not ${selector.projectId}.`);
        }
        const run = store.runningRun(task.key);
        if (task.phase !== "gating" || run === null || run.waiting_thread_id === null) {
          throw new FactoryError(`${task.key} has no unanswered agent gate respondent to swap.`);
        }
        const stage = stageOf(task, run.stage_index);
        const item = stage.gate[run.item_index];
        if (item?.kind !== "question" || item.askedOf.kind !== "agent") {
          throw new FactoryError(`${task.key} has no unanswered agent gate respondent to swap.`);
        }
        return [
          {
            role: "respondent",
            threadId: run.waiting_thread_id,
            projectId: task.project_id,
            taskKey: task.key,
            stageId: stage.id,
            stageLabel: stage.label,
            roleLabel: "Reviewer",
            summary: `respondent on ${task.key} (gate item ${item.id}, project ${task.project_id})`,
          },
        ];
      }
      if (selector.threadId === undefined) return [];
      return discoverBindingsForThread(selector.threadId, selector.projectId).filter((b) => b.role === "respondent");
    },
    authorize(target, by) {
      const task = store.task(target.taskKey!)!;
      authorizeTaskSwap(task, "gate respondent", target.threadId, by);
    },
    checkBlockers(target) {
      const task = store.task(target.taskKey!);
      if (task === null || task.phase !== "gating") {
        throw new FactoryError(`${target.taskKey} is ${task?.phase ?? "missing"}: a gate respondent can be swapped only while gating.`);
      }
      const run = store.runningRun(task.key);
      if (run === null || run.waiting_thread_id !== target.threadId) {
        throw new FactoryError(`${task.key} is not waiting on respondent thread ${target.threadId}.`);
      }
      if (store.pendingRoleSwapForTask(task.key, "respondent") !== null) {
        throw new FactoryError(`${task.key} already has a pending respondent swap.`);
      }
      if (store.stopIntent(target.threadId)?.status === "pending") {
        throw new FactoryError(`Respondent thread ${target.threadId} already has a pending stop intent.`);
      }
      const stage = stageOf(task, run.stage_index);
      const item = stage.gate[run.item_index];
      if (item?.kind !== "question" || item.askedOf.kind !== "agent") {
        throw new FactoryError(`${task.key}'s current gate item is not an agent review.`);
      }
      return { task, stage, runId: run.id, item };
    },
    commit({ target, pre, input, by }) {
      const current = respondentAdapter.checkBlockers(target);
      respondentAdapter.authorize(target, by);
      if (current.runId !== pre.runId || current.task.round !== pre.task.round) {
        throw new FactoryError(`${target.taskKey}'s gate run moved on while checked: nothing changed.`);
      }
      const workerFamily = modelFamily(current.stage.role);
      const nextFamily = modelFamily({ providerId: input.providerId, model: input.model });
      if (workerFamily !== null && nextFamily === workerFamily) {
        throw new FactoryError(
          `The selected gate respondent (${input.providerId} ${input.model}) and the stage's worker share model family ${workerFamily}. Choose a model from another family.`,
        );
      }

      const watches = classifyTaskWatches(target.threadId, target);
      const swapId = nextSwapId();
      const meta: SwapMeta = {
        kind: "respondent",
        stageIndex: current.task.stage_index,
        stageLabel: current.stage.label,
        roleLabel: "Reviewer",
        runId: current.runId,
        itemId: current.item.id,
      };
      // Keep the retiring respondent unretired until strict idle stop confirms.
      stops.claim({ threadId: target.threadId, taskKey: current.task.key, kind: "retire", strict: true, stageIndex: current.task.stage_index });
      const swap = store.addRoleSwap({
        id: swapId,
        requestId: input.requestId ?? null,
        role: "respondent",
        taskKey: current.task.key,
        projectId: current.task.project_id,
        stageId: current.stage.id,
        round: current.task.round,
        fromThreadId: target.threadId,
        providerId: input.providerId,
        model: input.model,
        reason: input.reason,
        actorKind: by === null ? "human" : "agent",
        actorThreadId: by?.threadId ?? null,
        reservedWatchIds: watches.selected,
        retainedWatches: watches.retained,
        metaJson: JSON.stringify(meta),
      });
      deps.event(current.task.key, "swap_requested", actorWords(by), `Swapping gate respondent ${target.threadId} to ${input.providerId} ${input.model}: ${input.reason}`);

      const result: SwapThreadResult = {
        swapId: swap.id,
        status: "accepted",
        role: "respondent",
        target: { threadId: target.threadId, taskKey: current.task.key, projectId: current.task.project_id, stageId: current.stage.id, stageLabel: current.stage.label, roleLabel: "Reviewer" },
        agent: { providerId: input.providerId, model: input.model },
        watches,
        nextStep: "The previous respondent is retiring via conditional idle stop; the replacement starts once idle stop confirms.",
      };
      return {
        result,
        afterCommit: () => deps.track(stops.attempt(target.threadId), `Stopping swapped respondent ${target.threadId}`, current.task.key),
      };
    },
  };

  // ── 3. Orchestrator adapter ─────────────────────────────────────────────────────────────────────────────────

  const orchestratorAdapter: RoleSwapAdapter<RoleBinding, { task: TaskRow; stage: Stage }> = {
    role: "orchestrator",
    resolve(selector) {
      if (selector.task !== undefined) {
        const task = store.task(selector.task);
        if (task === null) throw new FactoryError(`There is no task ${selector.task}.`);
        if (selector.projectId !== undefined && task.project_id !== selector.projectId) {
          throw new FactoryError(`${task.key} belongs to project ${task.project_id}, not ${selector.projectId}.`);
        }
        if (task.orchestrator_thread_id === null || ENDED.has(task.phase)) {
          throw new FactoryError(`${task.key} has no active orchestrator thread to swap.`);
        }
        const stage = stageOf(task);
        return [
          {
            role: "orchestrator",
            threadId: task.orchestrator_thread_id,
            projectId: task.project_id,
            taskKey: task.key,
            stageId: stage.id,
            stageLabel: stage.label,
            roleLabel: "Orchestrator",
            summary: `orchestrator on ${task.key} (project ${task.project_id})`,
          },
        ];
      }
      if (selector.threadId === undefined) return [];
      return discoverBindingsForThread(selector.threadId, selector.projectId).filter((b) => b.role === "orchestrator");
    },
    authorize(target, by) {
      const task = store.task(target.taskKey!)!;
      authorizeTaskSwap(task, "orchestrator", target.threadId, by);
    },
    checkBlockers(target) {
      const task = store.task(target.taskKey!);
      if (task === null || ENDED.has(task.phase)) {
        throw new FactoryError(`${target.taskKey} is ${task?.phase ?? "missing"}: its orchestrator cannot be swapped.`);
      }
      if (task.orchestrator_thread_id !== target.threadId) {
        throw new FactoryError(`${task.key} has no matching orchestrator thread ${target.threadId}.`);
      }
      if (store.pendingRoleSwapForTask(task.key, "orchestrator") !== null) {
        throw new FactoryError(`${task.key} already has a pending orchestrator swap.`);
      }
      if (store.stopIntent(target.threadId)?.status === "pending") {
        throw new FactoryError(`Orchestrator thread ${target.threadId} already has a pending stop intent.`);
      }
      return { task, stage: stageOf(task) };
    },
    commit({ target, pre, input, by }) {
      const current = orchestratorAdapter.checkBlockers(target);
      orchestratorAdapter.authorize(target, by);
      if (current.task.orchestrator_thread_id !== pre.task.orchestrator_thread_id) {
        throw new FactoryError(`${target.taskKey}'s orchestrator changed while checked: nothing changed.`);
      }
      assertIndependentFromReviewers("orchestrator", { providerId: input.providerId, model: input.model }, current.stage);

      const watches = classifyTaskWatches(target.threadId, target);
      const swapId = nextSwapId();
      const meta: SwapMeta = { kind: "orchestrator", stageIndex: current.task.stage_index, stageLabel: current.stage.label, roleLabel: "Orchestrator" };
      stops.claim({ threadId: target.threadId, taskKey: current.task.key, kind: "retire", strict: true, stageIndex: current.task.stage_index });
      const swap = store.addRoleSwap({
        id: swapId,
        requestId: input.requestId ?? null,
        role: "orchestrator",
        taskKey: current.task.key,
        projectId: current.task.project_id,
        stageId: current.stage.id,
        round: current.task.round,
        fromThreadId: target.threadId,
        providerId: input.providerId,
        model: input.model,
        reason: input.reason,
        actorKind: by === null ? "human" : "agent",
        actorThreadId: by?.threadId ?? null,
        reservedWatchIds: watches.selected,
        retainedWatches: watches.retained,
        metaJson: JSON.stringify(meta),
      });
      deps.event(current.task.key, "swap_requested", actorWords(by), `Swapping orchestrator ${target.threadId} to ${input.providerId} ${input.model}: ${input.reason}`);

      const result: SwapThreadResult = {
        swapId: swap.id,
        status: "accepted",
        role: "orchestrator",
        target: { threadId: target.threadId, taskKey: current.task.key, projectId: current.task.project_id, stageId: current.stage.id, stageLabel: current.stage.label, roleLabel: "Orchestrator" },
        agent: { providerId: input.providerId, model: input.model },
        watches,
        nextStep: "The previous orchestrator is retiring via conditional idle stop; the replacement starts once idle stop confirms.",
      };
      return {
        result,
        afterCommit: () => deps.track(stops.attempt(target.threadId), `Stopping swapped orchestrator ${target.threadId}`, current.task.key),
      };
    },
  };

  // ── 4. Delegate adapter ─────────────────────────────────────────────────────────────────────────────────────

  const delegateAdapter: RoleSwapAdapter<RoleBinding, { delegate: ProjectDelegateRow }> = {
    role: "delegate",
    resolve(selector) {
      if (selector.threadId === undefined) return [];
      return discoverBindingsForThread(selector.threadId, selector.projectId).filter((b) => b.role === "delegate");
    },
    authorize(target, by) {
      if (by === null) return;
      if (by.vouched === false) throw new Forbidden(`Swapping the delegate of ${target.projectId}: caller thread identity is not vouched.`);
      if (by.threadId === target.threadId) throw new Forbidden(`Swapping the delegate of ${target.projectId}: a thread cannot swap itself.`);
      deps.refuseLoosening(by, { projectId: target.projectId }, `Swapping the delegate of ${target.projectId}`);
    },
    checkBlockers(target) {
      const delegate = store.projectDelegate(target.projectId);
      if (delegate === null || delegate.thread_id !== target.threadId) {
        throw new FactoryError(`Project ${target.projectId} has no matching live delegate thread ${target.threadId}.`);
      }
      if (store.pendingRoleSwapForDelegate(target.projectId) !== null) {
        throw new FactoryError(`Project ${target.projectId} already has a pending delegate swap.`);
      }
      return { delegate };
    },
    commit({ target, pre, input, by }) {
      const current = delegateAdapter.checkBlockers(target);
      delegateAdapter.authorize(target, by);
      if (current.delegate.gen !== pre.delegate.gen || current.delegate.thread_id !== pre.delegate.thread_id) {
        throw new FactoryError(`The delegate of ${target.projectId} changed while checked: nothing changed.`);
      }
      const watches = classifyDelegateWatches(target.threadId, target.projectId);
      const swapId = nextSwapId();
      const meta: SwapMeta = { kind: "delegate", stageLabel: null, roleLabel: "Delegate", delegateGen: current.delegate.gen };
      const swap = store.addRoleSwap({
        id: swapId,
        requestId: input.requestId ?? null,
        role: "delegate",
        taskKey: null,
        projectId: target.projectId,
        stageId: null,
        round: null,
        fromThreadId: target.threadId,
        providerId: input.providerId,
        model: input.model,
        reason: input.reason,
        actorKind: by === null ? "human" : "agent",
        actorThreadId: by?.threadId ?? null,
        reservedWatchIds: watches.selected,
        retainedWatches: watches.retained,
        metaJson: JSON.stringify(meta),
      });
      deps.event(null, "swap_requested", actorWords(by), `Swapping delegate of ${target.projectId} (${target.threadId}) to ${input.providerId} ${input.model}: ${input.reason}`);

      const result: SwapThreadResult = {
        swapId: swap.id,
        status: "accepted",
        role: "delegate",
        target: { threadId: target.threadId, taskKey: null, projectId: target.projectId, stageId: null, stageLabel: null, roleLabel: "Delegate" },
        agent: { providerId: input.providerId, model: input.model },
        watches,
        nextStep: "The replacement delegate thread is starting; the current delegate stays active until adoption completes.",
      };
      return {
        result,
        afterCommit: () => deps.track(spawnAndAdopt(swap.id), `Adopting swapped delegate for ${target.projectId}`, null),
      };
    },
  };

  // ── 5. Lead adapter (task lead and slice lead) ──────────────────────────────────────────────────────────────

  const leadAdapter: RoleSwapAdapter<RoleBinding, { leadKind: "task" | "slice"; task: TaskRow | null; slice: SliceRow | null; leadGen: number }> = {
    role: "lead",
    resolve(selector) {
      if (selector.task !== undefined) {
        const task = store.task(selector.task);
        if (task === null) throw new FactoryError(`There is no task ${selector.task}.`);
        if (selector.projectId !== undefined && task.project_id !== selector.projectId) {
          throw new FactoryError(`${task.key} belongs to project ${task.project_id}, not ${selector.projectId}.`);
        }
        if (ENDED.has(task.phase) || task.lead_thread_id === null) {
          throw new FactoryError(`${task.key} has no active lead thread to swap.`);
        }
        return [
          {
            role: "lead",
            threadId: task.lead_thread_id,
            projectId: task.project_id,
            taskKey: task.key,
            stageId: null,
            stageLabel: null,
            roleLabel: "Lead",
            sliceId: null,
            sliceName: null,
            summary: `lead on ${task.key} (project ${task.project_id})`,
          },
        ];
      }
      if (selector.threadId === undefined) return [];
      return discoverBindingsForThread(selector.threadId, selector.projectId).filter((b) => b.role === "lead");
    },
    authorize(target, by) {
      if (by === null) return;
      if (by.vouched === false) throw new Forbidden(`Swapping the lead of ${target.taskKey ?? target.sliceName}: caller thread identity is not vouched.`);
      if (by.threadId === target.threadId) throw new Forbidden("A thread cannot swap itself.");
      if (target.taskKey !== null) {
        const task = store.task(target.taskKey);
        if (task !== null) deps.refuseLoosening(by, { task }, `Swapping the lead of ${task.key}`);
      } else {
        deps.refuseLoosening(by, { projectId: target.projectId }, `Swapping the lead of slice ${target.sliceName ?? target.sliceId}`);
      }
    },
    checkBlockers(target) {
      if (target.taskKey !== null) {
        const task = store.task(target.taskKey);
        if (task === null || ENDED.has(task.phase) || task.lead_thread_id !== target.threadId) {
          throw new FactoryError(`${target.taskKey} has no matching active lead thread ${target.threadId}.`);
        }
        if (store.pendingRoleSwapForTask(task.key, "lead") !== null) {
          throw new FactoryError(`${task.key} already has a pending lead swap.`);
        }
        return { leadKind: "task", task, slice: null, leadGen: task.lead_gen };
      }
      if (target.sliceId !== null && target.sliceId !== undefined) {
        const slice = store.slice(target.sliceId);
        if (slice === null || slice.lead_thread_id !== target.threadId) {
          throw new FactoryError(`Slice ${target.sliceName ?? target.sliceId} has no matching lead thread ${target.threadId}.`);
        }
        if (store.pendingRoleSwapForSliceLead(slice.project_id, slice.id) !== null) {
          throw new FactoryError(`Slice ${slice.name} already has a pending lead swap.`);
        }
        return { leadKind: "slice", task: null, slice, leadGen: slice.lead_gen };
      }
      throw new FactoryError("Invalid lead swap target.");
    },
    commit({ target, pre, input, by }) {
      const current = leadAdapter.checkBlockers(target);
      leadAdapter.authorize(target, by);
      if (current.leadGen !== pre.leadGen) {
        throw new FactoryError("The lead binding changed while checked: nothing changed.");
      }
      const watches = classifyLeadWatches(target.threadId, target);
      const swapId = nextSwapId();
      const stageId = current.leadKind === "slice" ? `slice:${current.slice!.id}` : null;
      const meta: SwapMeta = {
        kind: "lead",
        leadKind: current.leadKind,
        leadGen: current.leadGen,
        sliceId: current.slice?.id ?? null,
        sliceName: current.slice?.name ?? null,
        stageLabel: current.slice?.name ?? null,
        roleLabel: target.roleLabel,
      };
      const swap = store.addRoleSwap({
        id: swapId,
        requestId: input.requestId ?? null,
        role: "lead",
        taskKey: target.taskKey,
        projectId: target.projectId,
        stageId,
        round: null,
        fromThreadId: target.threadId,
        providerId: input.providerId,
        model: input.model,
        reason: input.reason,
        actorKind: by === null ? "human" : "agent",
        actorThreadId: by?.threadId ?? null,
        reservedWatchIds: watches.selected,
        retainedWatches: watches.retained,
        metaJson: JSON.stringify(meta),
      });
      deps.event(target.taskKey, "swap_requested", actorWords(by), `Swapping ${target.roleLabel.toLowerCase()} (${target.threadId}) to ${input.providerId} ${input.model}: ${input.reason}`);

      const result: SwapThreadResult = {
        swapId: swap.id,
        status: "accepted",
        role: "lead",
        target: { threadId: target.threadId, taskKey: target.taskKey, projectId: target.projectId, stageId, stageLabel: target.stageLabel, roleLabel: target.roleLabel },
        agent: { providerId: input.providerId, model: input.model },
        watches,
        nextStep: "The replacement lead thread is starting; the current lead stays active until adoption completes.",
      };
      return {
        result,
        afterCommit: () => deps.track(spawnAndAdopt(swap.id), `Adopting swapped lead for ${target.taskKey ?? target.sliceName}`, target.taskKey),
      };
    },
  };

  const adapters = new Map<SwapRole, RoleSwapAdapter<any, any>>([
    ["worker", workerAdapter],
    ["respondent", respondentAdapter],
    ["orchestrator", orchestratorAdapter],
    ["delegate", delegateAdapter],
    ["lead", leadAdapter],
  ]);

  // ── replacement spawn & adoption ────────────────────────────────────────────────────────────────────────────

  async function spawnAndAdopt(swapId: string): Promise<void> {
    if (spawning.has(swapId)) return;
    spawning.add(swapId);
    try {
      const swap = store.roleSwap(swapId);
      if (swap === null || swap.status !== "pending") return;
      const meta = parseMeta(swap);
      if (meta === null) return;
      const project = store.project(swap.project_id);
      if (project === null) {
        deps.atomic(() => store.supersedeRoleSwap(swapId, "project no longer exists"));
        return;
      }

      const model = { providerId: swap.provider_id, model: swap.model };

      if (swap.role === "worker") {
        const task = store.task(swap.task_key!);
        if (task === null || task.phase !== "building" || task.slot_waiting !== 0 || task.worker_thread_id !== swap.from_thread_id) {
          deps.atomic(() => store.supersedeRoleSwap(swapId, "task moved on or waits for a scheduler slot before replacement started"));
          return;
        }
        const stage = stageOf(task, meta.stageIndex ?? task.stage_index);
        const newThreadId = await host.threads.create({
          role: "worker",
          title: `${task.key} ${stage.label}: ${task.title}`,
          model,
          ...(stage.role.reasoningLevel === undefined ? {} : { reasoningLevel: stage.role.reasoningLevel }),
          ...(stage.role.permissionMode === undefined ? {} : { permissionMode: stage.role.permissionMode }),
          cwd: task.checkout_path!,
          instructions: workerInstructions(),
          creationKey: `swap:${swapId}`,
        });
        const adopted = deps.atomic(() => {
          const curSwap = store.roleSwap(swapId);
          const nowTask = store.task(task.key);
          if (
            curSwap === null ||
            curSwap.status !== "pending" ||
            nowTask === null ||
            nowTask.phase !== "building" ||
            nowTask.slot_waiting !== 0 ||
            nowTask.worker_thread_id !== swap.from_thread_id
          ) {
            store.supersedeRoleSwap(swapId, "task moved on or waits for a scheduler slot during replacement spawn");
            return false;
          }
          deps.issueToken(newThreadId, "worker");
          store.linkThread(newThreadId, task.key, "worker", nowTask.stage_index);
          store.updateTask(task.key, { worker_thread_id: newThreadId });
          const reservedIds = JSON.parse(curSwap.reserved_watch_ids_json) as string[];
          const moved = store.moveSelectedWatches(swap.from_thread_id, newThreadId, reservedIds);
          store.completeRoleSwap(swapId, newThreadId, moved);
          const children = store.childTasks(task.key);
          const handoff = `You are taking over ${task.key} from thread ${swap.from_thread_id}. Reason for swap: ${swap.reason}\n\n${workerStagePrompt(nowTask, stage, nowTask.checkout_path!, children)}`;
          deps.message(task.key, newThreadId, handoff, "worker");
          deps.event(task.key, "swap_adopted", "factory", `Adopted replacement worker ${newThreadId} (${swap.provider_id} ${swap.model}) for ${task.key}.`);
          return true;
        });
        if (!adopted) await host.threads.stop(newThreadId);
        return;
      }

      if (swap.role === "respondent") {
        const task = store.task(swap.task_key!);
        const run = meta.runId === undefined ? null : store.run(meta.runId);
        if (task === null || task.phase !== "gating" || run === null || run.status !== "running" || run.waiting_thread_id !== swap.from_thread_id) {
          deps.atomic(() => store.supersedeRoleSwap(swapId, "gate run moved on before replacement started"));
          return;
        }
        const stage = stageOf(task, run.stage_index);
        const item = stage.gate[run.item_index];
        if (item?.kind !== "question" || item.askedOf.kind !== "agent") {
          deps.atomic(() => store.supersedeRoleSwap(swapId, "gate item is no longer an agent review"));
          return;
        }
        const diff = await host.workspace.diff(task.checkout_path!, task.base_commit!, run.commit_sha);
        const newThreadId = await host.threads.create({
          role: "reviewer",
          title: `${task.key} review: ${item.label}`,
          model,
          ...(item.askedOf.reasoningLevel === undefined ? {} : { reasoningLevel: item.askedOf.reasoningLevel }),
          ...(item.askedOf.permissionMode === undefined ? {} : { permissionMode: item.askedOf.permissionMode }),
          cwd: task.checkout_path!,
          instructions: reviewerInstructions(),
          creationKey: `swap:${swapId}`,
        });
        const adopted = deps.atomic(() => {
          const curSwap = store.roleSwap(swapId);
          const nowTask = store.task(task.key);
          const nowRun = store.run(run.id);
          if (curSwap === null || curSwap.status !== "pending" || nowTask === null || nowTask.phase !== "gating" || nowRun === null || nowRun.status !== "running" || nowRun.waiting_thread_id !== swap.from_thread_id) {
            store.supersedeRoleSwap(swapId, "gate run moved on during replacement spawn");
            return false;
          }
          deps.issueToken(newThreadId, "reviewer");
          store.linkThread(newThreadId, task.key, "reviewer", nowRun.stage_index);
          store.updateRun(nowRun.id, { waiting_thread_id: newThreadId });
          const reservedIds = JSON.parse(curSwap.reserved_watch_ids_json) as string[];
          const moved = store.moveSelectedWatches(swap.from_thread_id, newThreadId, reservedIds);
          store.completeRoleSwap(swapId, newThreadId, moved);
          const handoff = `You are taking over the independent review of ${task.key} from thread ${swap.from_thread_id}. Reason for swap: ${swap.reason}\n\n${reviewMessage(nowTask, stage, item, diff)}`;
          deps.message(task.key, newThreadId, handoff, "respondent");
          deps.event(task.key, "swap_adopted", "factory", `Adopted replacement respondent ${newThreadId} (${swap.provider_id} ${swap.model}) for ${task.key}.`);
          return true;
        });
        if (!adopted) await host.threads.stop(newThreadId);
        return;
      }

      if (swap.role === "orchestrator") {
        const task = store.task(swap.task_key!);
        if (task === null || ENDED.has(task.phase) || task.orchestrator_thread_id !== swap.from_thread_id) {
          deps.atomic(() => store.supersedeRoleSwap(swapId, "orchestrator binding changed before replacement started"));
          return;
        }
        const roleOverrides = parseRoleAgents(store.projectRoleAgents(swap.project_id)).orchestrator;
        const newThreadId = await host.threads.create({
          role: "orchestrator",
          title: `${task.key} orchestrator: ${task.title}`,
          model,
          ...(roleOverrides?.reasoningLevel === undefined ? {} : { reasoningLevel: roleOverrides.reasoningLevel }),
          ...(roleOverrides?.permissionMode === undefined ? {} : { permissionMode: roleOverrides.permissionMode }),
          cwd: task.checkout_path ?? project.repo_path,
          instructions: task.phase === "shaping" ? orchestratorInstructions() : `You are the Factory orchestrator for ${task.key}.`,
          creationKey: `swap:${swapId}`,
        });
        const adopted = deps.atomic(() => {
          const curSwap = store.roleSwap(swapId);
          const nowTask = store.task(task.key);
          if (curSwap === null || curSwap.status !== "pending" || nowTask === null || ENDED.has(nowTask.phase) || nowTask.orchestrator_thread_id !== swap.from_thread_id) {
            store.supersedeRoleSwap(swapId, "orchestrator binding changed during replacement spawn");
            return false;
          }
          deps.issueToken(newThreadId, "orchestrator");
          store.retireThread(swap.from_thread_id);
          store.linkThread(newThreadId, task.key, "orchestrator", nowTask.stage_index);
          store.updateTask(task.key, { orchestrator_thread_id: newThreadId });
          deps.onRoleAdopted?.({
            role: "orchestrator",
            fromThreadId: swap.from_thread_id,
            toThreadId: newThreadId,
            taskKey: task.key,
            projectId: swap.project_id,
            sliceId: null,
          });
          const reservedIds = JSON.parse(curSwap.reserved_watch_ids_json) as string[];
          const moved = store.moveSelectedWatches(swap.from_thread_id, newThreadId, reservedIds);
          store.completeRoleSwap(swapId, newThreadId, moved);
          const handoff =
            nowTask.phase === "shaping"
              ? `You are taking over as shaping orchestrator for ${task.key} from thread ${swap.from_thread_id}. Reason: ${swap.reason}\n\n${shapingPrompt(nowTask, project.repo_path)}`
              : `You are taking over as orchestrator for ${task.key} from thread ${swap.from_thread_id}. Reason: ${swap.reason}`;
          deps.message(task.key, newThreadId, handoff, "orchestrator");
          deps.event(task.key, "swap_adopted", "factory", `Adopted replacement orchestrator ${newThreadId} (${swap.provider_id} ${swap.model}) for ${task.key}.`);
          return true;
        });
        if (!adopted) await host.threads.stop(newThreadId);
        return;
      }

      if (swap.role === "delegate") {
        const currentDel = store.projectDelegate(swap.project_id);
        if (currentDel === null || currentDel.thread_id !== swap.from_thread_id || currentDel.gen !== meta.delegateGen) {
          deps.atomic(() => store.supersedeRoleSwap(swapId, "project delegate changed before replacement started"));
          return;
        }
        const roleOverrides = parseRoleAgents(store.projectRoleAgents(swap.project_id)).delegate;
        const newThreadId = await host.threads.create({
          role: "any",
          title: `${swap.project_id} delegate`,
          model,
          ...(roleOverrides?.reasoningLevel === undefined ? {} : { reasoningLevel: roleOverrides.reasoningLevel }),
          ...(roleOverrides?.permissionMode === undefined ? {} : { permissionMode: roleOverrides.permissionMode }),
          cwd: project.repo_path,
          instructions: delegateInstructions(swap.project_id),
          creationKey: `swap:${swapId}`,
        });
        const adopted = deps.atomic(() => {
          const curSwap = store.roleSwap(swapId);
          const nowDel = store.projectDelegate(swap.project_id);
          if (curSwap === null || curSwap.status !== "pending" || nowDel === null || nowDel.thread_id !== swap.from_thread_id || nowDel.gen !== meta.delegateGen) {
            store.supersedeRoleSwap(swapId, "project delegate changed during replacement spawn");
            return false;
          }
          deps.issueToken(newThreadId, "delegate");
          store.setProjectDelegate(swap.project_id, newThreadId, model);
          deps.onRoleAdopted?.({
            role: "delegate",
            fromThreadId: swap.from_thread_id,
            toThreadId: newThreadId,
            taskKey: null,
            projectId: swap.project_id,
            sliceId: null,
          });
          // Transfer project-scoped task leads and slice leads from the old delegate; leave other projects untouched.
          for (const ledTask of store.tasksLedBy(swap.from_thread_id, swap.project_id)) {
            store.setTaskLead(ledTask.key, newThreadId);
            deps.onRoleAdopted?.({
              role: "lead",
              fromThreadId: swap.from_thread_id,
              toThreadId: newThreadId,
              taskKey: ledTask.key,
              projectId: swap.project_id,
              sliceId: null,
            });
          }
          for (const ledSlice of store.slicesLedBy(swap.from_thread_id, swap.project_id)) {
            store.setSliceLead(ledSlice.id, newThreadId);
            deps.onRoleAdopted?.({
              role: "lead",
              fromThreadId: swap.from_thread_id,
              toThreadId: newThreadId,
              taskKey: null,
              projectId: swap.project_id,
              sliceId: ledSlice.id,
            });
          }
          const { selected, retained } = classifyDelegateWatches(swap.from_thread_id, swap.project_id, swapId);
          const moved = store.moveSelectedWatches(swap.from_thread_id, newThreadId, selected);
          const handoff = `You are taking over as delegate for project ${swap.project_id} from thread ${swap.from_thread_id}. Reason for swap: ${swap.reason}`;
          store.completeRoleSwap(swapId, newThreadId, moved, retained, handoff);
          deps.event(null, "swap_adopted", "factory", `Adopted replacement delegate ${newThreadId} (${swap.provider_id} ${swap.model}) for project ${swap.project_id}.`);
          return true;
        });
        if (!adopted) {
          await host.threads.stop(newThreadId);
          return;
        }
        await deliverSwapHandoff(swapId);
        return;
      }

      if (swap.role === "lead") {
        const isSlice = meta.leadKind === "slice" && meta.sliceId != null;
        if (isSlice) {
          const slice = store.slice(meta.sliceId!);
          if (slice === null || slice.lead_thread_id !== swap.from_thread_id || slice.lead_gen !== meta.leadGen) {
            deps.atomic(() => store.supersedeRoleSwap(swapId, "slice lead changed before replacement started"));
            return;
          }
        } else {
          const task = store.task(swap.task_key!);
          if (task === null || ENDED.has(task.phase) || task.lead_thread_id !== swap.from_thread_id || task.lead_gen !== meta.leadGen) {
            deps.atomic(() => store.supersedeRoleSwap(swapId, "task lead changed before replacement started"));
            return;
          }
        }
        const roleOverrides = parseRoleAgents(store.projectRoleAgents(swap.project_id)).lead;
        const newThreadId = await host.threads.create({
          role: "any",
          title: isSlice ? `${meta.sliceName ?? "Slice"} slice lead` : `${swap.task_key} lead`,
          model,
          ...(roleOverrides?.reasoningLevel === undefined ? {} : { reasoningLevel: roleOverrides.reasoningLevel }),
          ...(roleOverrides?.permissionMode === undefined ? {} : { permissionMode: roleOverrides.permissionMode }),
          cwd: project.repo_path,
          instructions: leadInstructions(
            isSlice
              ? { kind: "slice", projectId: swap.project_id, sliceName: meta.sliceName ?? "slice" }
              : { kind: "task", taskKey: swap.task_key! },
          ),
          creationKey: `swap:${swapId}`,
        });
        const adopted = deps.atomic(() => {
          const curSwap = store.roleSwap(swapId);
          if (curSwap === null || curSwap.status !== "pending") return false;
          if (isSlice) {
            const nowSlice = store.slice(meta.sliceId!);
            if (nowSlice === null || nowSlice.lead_thread_id !== swap.from_thread_id || nowSlice.lead_gen !== meta.leadGen) {
              store.supersedeRoleSwap(swapId, "slice lead changed during replacement spawn");
              return false;
            }
            deps.issueToken(newThreadId, "lead");
            store.setSliceLead(nowSlice.id, newThreadId);
            deps.onRoleAdopted?.({
              role: "lead",
              fromThreadId: swap.from_thread_id,
              toThreadId: newThreadId,
              taskKey: null,
              projectId: swap.project_id,
              sliceId: nowSlice.id,
            });
          } else {
            const nowTask = store.task(swap.task_key!);
            if (nowTask === null || ENDED.has(nowTask.phase) || nowTask.lead_thread_id !== swap.from_thread_id || nowTask.lead_gen !== meta.leadGen) {
              store.supersedeRoleSwap(swapId, "task lead changed during replacement spawn");
              return false;
            }
            deps.issueToken(newThreadId, "lead");
            store.setTaskLead(nowTask.key, newThreadId);
            deps.onRoleAdopted?.({
              role: "lead",
              fromThreadId: swap.from_thread_id,
              toThreadId: newThreadId,
              taskKey: nowTask.key,
              projectId: swap.project_id,
              sliceId: null,
            });
          }
          const reservedIds = JSON.parse(curSwap.reserved_watch_ids_json) as string[];
          const moved = store.moveSelectedWatches(swap.from_thread_id, newThreadId, reservedIds);
          const scopeDesc = isSlice ? `slice ${meta.sliceName} in project ${swap.project_id}` : `task ${swap.task_key}`;
          const handoff = `You are taking over as lead for ${scopeDesc} from thread ${swap.from_thread_id}. Reason for swap: ${swap.reason}`;
          store.completeRoleSwap(swapId, newThreadId, moved, undefined, handoff);
          deps.event(swap.task_key, "swap_adopted", "factory", `Adopted replacement lead ${newThreadId} (${swap.provider_id} ${swap.model}).`);
          return true;
        });
        if (!adopted) {
          await host.threads.stop(newThreadId);
          return;
        }
        await deliverSwapHandoff(swapId);
      }
    } finally {
      spawning.delete(swapId);
    }
  }

  // ── target resolution & replay ──────────────────────────────────────────────────────────────────────────────

  const filterBindings = (bindings: RoleBinding[], input: Pick<SwapThreadInput, "role" | "slice">): RoleBinding[] => {
    let matches = bindings;
    if (input.role !== undefined) matches = matches.filter((b) => b.role === input.role);
    if (input.slice !== undefined) {
      const wanted = asciiFold(input.slice);
      matches = matches.filter((b) => b.role === "lead" && b.sliceName != null && asciiFold(b.sliceName) === wanted);
    }
    return matches;
  };

  const resolveTarget = (input: SwapThreadInput): { binding: RoleBinding; adapter: RoleSwapAdapter<any, any> } => {
    if (input.task !== undefined) {
      const role: SwapRole = input.role ?? "worker";
      const adapter = adapters.get(role)!;
      const matches = adapter.resolve({ task: input.task, projectId: input.projectId, role });
      if (matches.length === 0) throw new FactoryError(`No active ${role} found for ${input.task}.`);
      if (matches.length > 1) {
        throw new FactoryError(`${input.task} has multiple active ${role} bindings: ${matches.map((m) => m.summary).join("; ")}. Pass --thread to select one.`);
      }
      return { binding: matches[0]!, adapter };
    }
    const matches = filterBindings(discoverBindingsForThread(input.threadId!, input.projectId), input);
    if (matches.length === 0) {
      throw new FactoryError(`Thread ${input.threadId} holds no matching active Factory role binding.`);
    }
    if (matches.length > 1) {
      throw new FactoryError(`Thread ${input.threadId} holds multiple active roles: ${matches.map((m) => m.summary).join("; ")}. Pass --role (and --project or --slice if needed) to select one.`);
    }
    const binding = matches[0]!;
    return { binding, adapter: adapters.get(binding.role)! };
  };

  const resultFromRow = (row: RoleSwapRow): SwapThreadResult => {
    const meta = parseMeta(row);
    const selected =
      row.transferred_watch_ids_json !== null
        ? (JSON.parse(row.transferred_watch_ids_json) as TransferredWatch[]).map((w) => w.fromId)
        : (JSON.parse(row.reserved_watch_ids_json) as string[]);
    const retained = JSON.parse(row.retained_watches_json) as RetainedWatch[];
    return {
      swapId: row.id,
      status: row.status === "adopted" ? "adopted" : row.status === "superseded" ? "superseded" : "accepted",
      role: row.role,
      target: {
        threadId: row.from_thread_id,
        taskKey: row.task_key,
        projectId: row.project_id,
        stageId: row.stage_id,
        stageLabel: meta?.stageLabel ?? null,
        roleLabel: meta?.roleLabel ?? row.role,
      },
      agent: { providerId: row.provider_id, model: row.model },
      watches: { selected, retained },
      ...(row.to_thread_id !== null ? { adoptedThreadId: row.to_thread_id } : {}),
      nextStep:
        row.status === "adopted"
          ? `Adoption completed: ${row.to_thread_id} now holds this role.`
          : row.status === "superseded"
            ? `Swap superseded: ${row.superseded_reason ?? "target changed before adoption"}.`
            : row.role === "delegate" || row.role === "lead"
              ? "The replacement thread is starting; the current thread stays active until adoption completes."
              : "The previous thread is retiring via conditional idle stop; the replacement starts once idle stop confirms.",
    };
  };

  const findReplay = (input: SwapThreadInput, by: SwapActor): SwapThreadResult | null => {
    const actorKind = by === null ? "human" : "agent";
    const actorThreadId = by?.threadId ?? null;
    const matches = (row: RoleSwapRow) => {
      const meta = parseMeta(row);
      const taskMatches = input.task === undefined || row.task_key === input.task;
      const sliceMatches =
        input.slice === undefined ||
        (meta?.leadKind === "slice" && meta.sliceName != null && asciiFold(meta.sliceName) === asciiFold(input.slice));
      return (
        row.provider_id === input.providerId &&
        row.model === input.model &&
        row.reason === input.reason &&
        row.actor_kind === actorKind &&
        row.actor_thread_id === actorThreadId &&
        taskMatches &&
        sliceMatches &&
        (input.threadId === undefined || row.from_thread_id === input.threadId) &&
        (input.role === undefined || row.role === input.role) &&
        (input.projectId === undefined || row.project_id === input.projectId)
      );
    };

    if (input.requestId !== undefined) {
      const existing = store.roleSwapByRequestId(input.requestId);
      if (existing !== null) {
        if (!matches(existing)) throw new FactoryError(`Request id "${input.requestId}" was already used for a different swap (${existing.id}).`);
        return resultFromRow(existing);
      }
    }
    if (input.threadId !== undefined) {
      const active = filterBindings(discoverBindingsForThread(input.threadId, input.projectId), input);
      if (active.length === 0) {
        const candidates = store.roleSwapsByFromThread(input.threadId, input.role).filter(matches);
        if (candidates.length === 1) return resultFromRow(candidates[0]!);
      }
    }
    return null;
  };

  /** Public entry point: shared 6-step swap-thread lifecycle. */
  async function swapThread(rawInput: SwapThreadInput, by: SwapActor = null): Promise<SwapThreadResult> {
    const parsed = swapThreadInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new FactoryError(`Invalid swap request: ${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`);
    }
    const input = parsed.data;

    // Step 0: idempotent replay check.
    const replay = findReplay(input, by);
    if (replay !== null) return replay;

    // Step 1 & 2: resolve, authorize, check local blockers synchronously.
    const { binding, adapter } = resolveTarget(input);
    adapter.authorize(binding, by);
    const pre = adapter.checkBlockers(binding);

    // Step 3: host reads (provider/model catalog + exact pi.live idle verification).
    const [providers, threadStatus] = await Promise.all([host.providers.list(), host.threads.status(binding.threadId)]);
    const provider = providers.find((p) => p.providerId === input.providerId);
    if (provider === undefined) {
      throw new FactoryError(`Provider "${input.providerId}" is not available.`);
    }
    if (!provider.models.some((m) => m.id === input.model)) {
      throw new FactoryError(`Model "${input.model}" is not available for provider "${input.providerId}".`);
    }
    if (threadStatus !== null) {
      if (threadStatus.state === "active") {
        throw new FactoryError(`Cannot swap ${binding.threadId}: thread has an active turn in progress (refusing to interrupt).`);
      }
      if (threadStatus.queued > 0) {
        throw new FactoryError(`Cannot swap ${binding.threadId}: thread has ${threadStatus.queued} queued message(s) waiting to run.`);
      }
    } else if (binding.role === "delegate" || binding.role === "lead") {
      throw new FactoryError(`Cannot swap ${binding.threadId}: thread does not exist.`);
    }

    // Step 4: atomic recheck + commit (no intervening await).
    const committed = deps.atomic(() => {
      const replayNow = findReplay(input, by);
      if (replayNow !== null) return { result: replayNow, afterCommit: () => {} };
      const resolvedNow = resolveTarget(input);
      if (
        resolvedNow.binding.role !== binding.role ||
        resolvedNow.binding.threadId !== binding.threadId ||
        resolvedNow.binding.projectId !== binding.projectId ||
        resolvedNow.binding.taskKey !== binding.taskKey
      ) {
        throw new FactoryError(`Target ${binding.threadId} changed while its state was checked: nothing changed.`);
      }
      return adapter.commit({ target: resolvedNow.binding, pre, input, by });
    });

    // Step 5/6: post-commit retirement or replacement dispatch.
    committed.afterCommit();
    return committed.result;
  }

  /** Trigger replacement spawn when strict retirement of a swapped worker, respondent, or orchestrator is confirmed. */
  function onStopConfirmed(intent: StopIntentRow): void {
    if (intent.kind !== "retire" || intent.task_key === null) return;
    for (const role of ["worker", "respondent", "orchestrator"] as const) {
      const swap = store.pendingRoleSwapForTask(intent.task_key, role);
      if (swap !== null && swap.from_thread_id === intent.thread_id) {
        deps.track(spawnAndAdopt(swap.id), `Spawning replacement ${role} for ${intent.task_key}`, intent.task_key);
        return;
      }
    }
  }

  /** Deliver a persisted adoption handoff idempotently and mark handoff_sent = 1. */
  async function deliverSwapHandoff(swapId: string): Promise<void> {
    const swap = store.roleSwap(swapId);
    if (swap === null || swap.status !== "adopted" || swap.to_thread_id === null || swap.handoff_body === null || swap.handoff_sent === 1) {
      return;
    }
    await host.threads.send(swap.to_thread_id, swap.handoff_body, { requestId: `factory-swap-handoff-${swap.id}` });
    deps.atomic(() => store.markSwapHandoffSent(swap.id), false);
  }

  /** Reconcile all pending role swaps and undelivered adoption handoffs on startup; per-item errors are contained and held tasks are skipped. */
  async function reconcilePendingSwaps(skipTaskKeys?: ReadonlySet<string>): Promise<boolean> {
    let hadError = false;
    for (const swap of store.pendingRoleSwaps()) {
      if (swap.task_key !== null && skipTaskKeys?.has(swap.task_key)) continue;
      try {
        if (swap.role === "delegate" || swap.role === "lead") {
          await spawnAndAdopt(swap.id);
          continue;
        }
        const intent = store.stopIntent(swap.from_thread_id);
        if (intent !== null && intent.status === "pending") {
          // Still waiting for strict idle stop confirmation; stops.reconcile() handles it.
          continue;
        }
        await spawnAndAdopt(swap.id);
      } catch (error) {
        hadError = true;
        deps.fail(error, `Reconciling pending ${swap.role} swap ${swap.id}`, swap.task_key);
      }
    }
    for (const adopted of store.pendingSwapHandoffs()) {
      if (adopted.task_key !== null && skipTaskKeys?.has(adopted.task_key)) continue;
      try {
        await deliverSwapHandoff(adopted.id);
      } catch (error) {
        hadError = true;
        deps.fail(error, `Delivering swap handoff for ${adopted.id}`, adopted.task_key);
      }
    }
    return !hadError;
  }

  // ── role binding & watch helpers (kept beside swap-thread rather than on Engine) ────────────────────────────

  function setProjectDelegate(projectId: string, threadId: string, model?: { providerId?: string; model?: string }): ProjectDelegateRow {
    return deps.atomic(() => {
      if (store.project(projectId) === null) throw new FactoryError(`There is no project ${projectId}.`);
      if (store.tokenByThread(threadId) === null) deps.issueToken(threadId, "delegate");
      return store.setProjectDelegate(projectId, threadId, model);
    }, false);
  }

  function setTaskOrchestrator(key: string, threadId: string | null): TaskRow {
    return deps.atomic(() => {
      const task = store.task(key);
      if (task === null) throw new FactoryError(`There is no task ${key}.`);
      if (ENDED.has(task.phase)) throw new FactoryError(`${key} is ${task.phase}.`);
      if (threadId !== null && store.tokenByThread(threadId) === null) deps.issueToken(threadId, "orchestrator");
      store.updateTask(key, { orchestrator_thread_id: threadId });
      return store.task(key)!;
    }, false);
  }

  function setTaskLead(key: string, threadId: string | null): TaskRow {
    return deps.atomic(() => {
      const task = store.task(key);
      if (task === null) throw new FactoryError(`There is no task ${key}.`);
      if (ENDED.has(task.phase)) throw new FactoryError(`${key} is ${task.phase}.`);
      if (threadId !== null && store.tokenByThread(threadId) === null) deps.issueToken(threadId, "lead");
      store.setTaskLead(key, threadId);
      return store.task(key)!;
    }, false);
  }

  function createSlice(projectId: string, name: string, leadThreadId?: string | null): SliceRow {
    return deps.atomic(() => {
      if (store.project(projectId) === null) throw new FactoryError(`There is no project ${projectId}.`);
      if (leadThreadId != null && store.tokenByThread(leadThreadId) === null) deps.issueToken(leadThreadId, "lead");
      return store.insertSlice({ projectId, name, leadThreadId: leadThreadId ?? null });
    }, false);
  }

  function addWatch(input: { id?: string; threadId: string; projectId?: string | null; scopeKind: ThreadWatchRow["scope_kind"]; scope: string; role?: string | null }): ThreadWatchRow {
    return deps.atomic(
      () =>
        store.addWatch({
          id: input.id ?? `watch_${randomUUID().slice(0, 8)}`,
          threadId: input.threadId,
          projectId: input.projectId ?? null,
          scopeKind: input.scopeKind,
          scope: input.scope,
          role: input.role ?? null,
        }),
      false,
    );
  }

  function watches(threadId: string): ThreadWatchRow[] {
    return store.watchesForThread(threadId);
  }

  return {
    swapThread,
    onStopConfirmed,
    reconcilePendingSwaps,
    discoverBindingsForThread,
    setProjectDelegate,
    setTaskOrchestrator,
    setTaskLead,
    createSlice,
    addWatch,
    watches,
  };
}
