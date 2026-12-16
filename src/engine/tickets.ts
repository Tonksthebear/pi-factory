// Ticket creation, shaping orchestrator spawn, single-task shaping, multi-task goal decomposition,
// and optional cross-family shaping review.
import { FactoryError, Forbidden } from "../errors.js";
import type { FactoryHost } from "../host/types.js";
import type { TaskPhase } from "../store/migrations.js";
import type { EffectRow, GateRunRow, ProjectRow, Store, SwapRole, TaskRow } from "../store/store.js";
import { matchSlice } from "./delegation.js";
import {
  modelFamily,
  planVerifyPipeline,
  type DefaultRoleModels,
  type Pipeline,
  type SavedPipeline,
} from "./pipeline.js";
import { creationOrder, dependencyKeys, pipelineProblem, PROPOSAL_LIMIT, proposalProblem, scopeOf, type ProposedTask } from "./planner.js";
import { PRIORITY_MAX, PRIORITY_MIN } from "./priority.js";
import {
  orchestratorInstructions,
  reviewerInstructions,
  shapingFindingsMessage,
  shapingPrompt,
  shapingReviewMessage,
} from "./prompts.js";
import { leavesRepository, normalizeGlob } from "./scheduler.js";
import { actorWords } from "./settings.js";
import type { ShapingAgents } from "./shaping-settings.js";

export type TicketActor = { threadId: string; vouched?: boolean } | null;

const ENDED: readonly TaskPhase[] = ["done", "cancelled"];

export interface TicketsDeps {
  store: Store;
  host: FactoryHost;
  defaultRoleModels: DefaultRoleModels | undefined;
  activeGates: Set<number>;
  project: (projectId: string) => ProjectRow;
  loadTask: (key: string) => TaskRow;
  currentRun: (runId: number) => { run: GateRunRow; task: TaskRow } | null;
  pipelineById: (id: string) => SavedPipeline | null;
  resolveDefaultPipeline: (project: ProjectRow) => { pipeline: Pipeline; pipelineId: string | null };
  resolvePipelineForProject: (projectId: string, source: unknown) => Pipeline;
  withDefaultRoleModels: (pipeline: SavedPipeline) => SavedPipeline;
  validatePipelineChecksInTx: (projectId: string, pipeline: Pipeline) => void;
  validateDependenciesInTx: (projectId: string, taskKey: string, dependsOn: readonly string[], parentKey: string | null) => string[];
  effectiveLead: (task: TaskRow) => string | null;
  shapingAgents: (projectId: string) => ShapingAgents;
  isPaused: (task: TaskRow) => boolean;
  holdThreadForWait: (threadId: string, reason: string) => void;
  refuseOwn: (by: TicketActor, on: { projectId: string } | { task: TaskRow }, what: string) => void;
  issueToken: (threadId: string, role: string) => string;
  atomic: <T>(work: () => T, drain?: boolean) => T;
  event: (taskKey: string | null, kind: string, actor: string, body: string) => void;
  message: (taskKey: string, threadId: string | null, body: string, role?: SwapRole, cardId?: string | null) => void;
  track: (work: Promise<unknown>, what: string, taskKey?: string | null) => void;
  schedule: () => void;
}

export function createTickets(deps: TicketsDeps) {
  const { store, host } = deps;

  const shapingTicketFor = (by: TicketActor, what: string): TaskRow => {
    if (by === null) throw new Forbidden(`Only a shaping ticket's orchestrator thread can ${what}.`);
    if (by.vouched === false) throw new Forbidden(`Caller thread identity is not vouched, so it cannot ${what}.`);
    const link = store.threadLink(by.threadId);
    const task = link === null ? null : store.task(link.task_key);
    if (task === null || link?.kind !== "orchestrator" || link.retired === 1 || task.orchestrator_thread_id !== by.threadId) {
      throw new Forbidden(`This thread is not the active shaping orchestrator of a ticket, so it cannot ${what}.`);
    }
    if (task.phase !== "shaping") {
      throw new FactoryError(`${task.key} is ${task.phase}, not shaping.`);
    }
    if (deps.isPaused(task)) {
      throw new FactoryError(`${task.key} is paused and cannot be shaped until resumed.`);
    }
    return task;
  };

  const finalizeShapedSingleInTx = (task: TaskRow): void => {
    const project = store.project(task.project_id)!;
    let source: unknown;
    let resolvedPipelineId: string | null = null;
    if (task.target_pipeline_id !== null) {
      const found = deps.pipelineById(task.target_pipeline_id);
      if (found === null) throw new FactoryError(`There is no pipeline ${task.target_pipeline_id}.`);
      source = found;
      resolvedPipelineId = found.id;
    } else {
      const resolved = deps.resolveDefaultPipeline(project);
      source = resolved.pipeline;
      resolvedPipelineId = resolved.pipelineId;
    }
    const pipeline = deps.resolvePipelineForProject(project.id, source);
    deps.validatePipelineChecksInTx(project.id, pipeline);
    store.updateTask(task.key, {
      pipeline_json: JSON.stringify(pipeline),
      pipeline_id: resolvedPipelineId,
      phase: "queued",
      stage_index: 0,
      shaped_kind: "single",
    });
    deps.event(task.key, "shaped", "factory", `Shaped ${task.key} into a queued task (${resolvedPipelineId ?? "inline"}): ${task.title}`);
  };

  const finalizeShapedGoalInTx = (task: TaskRow, proposed: readonly ProposedTask[]): string[] => {
    const project = store.project(task.project_id)!;
    const pvSource = deps.withDefaultRoleModels(planVerifyPipeline(deps.defaultRoleModels));
    const pvPipeline = deps.resolvePipelineForProject(project.id, pvSource);
    const executeStageIndex = pvPipeline.stages.findIndex((s) => s.gate.some((item) => item.kind === "children-done"));
    store.updateTask(task.key, {
      pipeline_json: JSON.stringify(pvPipeline),
      pipeline_id: "plan-verify",
      phase: "building",
      stage_index: executeStageIndex >= 0 ? executeStageIndex : 1,
      slot_waiting: 0,
      shaped_kind: "goal",
      proposal_json: JSON.stringify(proposed),
    });

    const order = creationOrder(proposed);
    const keyByIndex = new Map<number, string>();
    const childKeys: string[] = [];
    for (const index of order) {
      const spec = proposed[index]!;
      let source: unknown;
      let resolvedPipelineId: string | null = null;
      if (spec.pipelineId !== undefined) {
        const found = deps.pipelineById(spec.pipelineId);
        if (found === null) throw new FactoryError(`There is no pipeline ${spec.pipelineId}.`);
        source = found;
        resolvedPipelineId = found.id;
      } else {
        const resolved = deps.resolveDefaultPipeline(project);
        source = resolved.pipeline;
        resolvedPipelineId = resolved.pipelineId;
      }
      const childPipeline = deps.resolvePipelineForProject(project.id, source);
      deps.validatePipelineChecksInTx(project.id, childPipeline);
      const seq = store.takeSeq(project.id);
      const keyNumber = store.takePrefixSeq(project.key_prefix);
      const childKey = `${project.key_prefix}-${keyNumber}`;
      keyByIndex.set(index + 1, childKey);
      const resolvedDeps = dependencyKeys(spec, (num) => {
        const depKey = keyByIndex.get(num);
        if (depKey === undefined) throw new FactoryError(`Internal error: dependency #${num} was not created before task #${index + 1}.`);
        return depKey;
      });
      const cleanScope = scopeOf(spec);
      const matchedSlice = matchSlice(store.slices(project.id), cleanScope, []);
      store.insertTask({
        key: childKey,
        projectId: project.id,
        seq,
        title: spec.title,
        brief: spec.brief,
        proofsJson: JSON.stringify(spec.proofs),
        pipelineJson: JSON.stringify(childPipeline),
        pipelineId: resolvedPipelineId,
        parentKey: task.key,
        sliceId: matchedSlice?.id ?? null,
        orchestratorThreadId: task.orchestrator_thread_id,
        leadThreadId: task.lead_thread_id,
        scopeJson: JSON.stringify(cleanScope),
        exclusive: spec.exclusive === true,
        protectedPathsJson: project.protected_paths_json,
        phase: "queued",
        dependsOnJson: JSON.stringify(resolvedDeps),
        priority: spec.priority ?? task.priority,
      });
      deps.event(childKey, "created", "factory", `Created child task ${childKey} under goal ${task.key}: ${spec.title}`);
      childKeys.push(childKey);
    }
    deps.event(task.key, "shaped", "factory", `Shaped ${task.key} into a multi-task goal with ${childKeys.length} child tasks: ${childKeys.join(", ")}.`);
    return childKeys;
  };

  /** Create a free-text ticket in `shaping` phase, wire `unblocks` dependencies & notices, and persist `regresses` rework links. */
  const createTicket = (
    input: {
      projectId: string;
      request: string;
      unblocks?: readonly string[];
      regresses?: readonly string[];
      labels?: readonly string[];
      review?: boolean;
    },
    by: TicketActor,
  ): TaskRow => {
    const request = input.request.trim();
    if (request === "") throw new FactoryError("Give a non-empty ticket request.");
    const firstLine = request.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== "") ?? request;
    const initialTitle = firstLine.slice(0, 200);
    const created = deps.atomic(() => {
      const project = deps.project(input.projectId);
      const unblocks = [...new Set((input.unblocks ?? []).map((k) => k.trim()).filter((k) => k !== ""))];
      const regresses = [...new Set((input.regresses ?? []).map((k) => k.trim()).filter((k) => k !== ""))];

      const unblockTargets: TaskRow[] = [];
      const delegateThreadId = store.projectDelegate(project.id)?.thread_id ?? null;
      for (const refKey of unblocks) {
        const ref = store.task(refKey);
        if (ref === null) throw new FactoryError(`There is no task ${refKey}.`);
        if (ref.project_id !== project.id) throw new FactoryError(`Task ${refKey} belongs to another project (${ref.project_id}).`);
        if (ENDED.includes(ref.phase) || ref.worker_thread_id === null || (ref.phase !== "building" && ref.phase !== "gating")) {
          throw new FactoryError(`Task ${refKey} is ${ref.phase} without an active worker and cannot be unblocked.`);
        }
        if (by !== null) {
          if (by.vouched === false) {
            throw new Forbidden(`Adding ${refKey} to unblocks: caller thread identity is not vouched.`);
          }
          const leadThreadId = deps.effectiveLead(ref);
          const allowed =
            by.threadId === ref.worker_thread_id ||
            (leadThreadId !== null && by.threadId === leadThreadId) ||
            (delegateThreadId !== null && by.threadId === delegateThreadId);
          if (!allowed) {
            throw new Forbidden(
              `Adding ${refKey} to unblocks: only the person, the task's active worker, its lead, or the project delegate can mark ${refKey} as blocked by a new ticket.`,
            );
          }
        }
        unblockTargets.push(ref);
      }
      for (const refKey of regresses) {
        const ref = store.task(refKey);
        if (ref === null) throw new FactoryError(`There is no task ${refKey}.`);
        if (ref.project_id !== project.id) throw new FactoryError(`Task ${refKey} belongs to another project (${ref.project_id}).`);
      }

      const resolved = deps.resolveDefaultPipeline(project);
      const pipeline = deps.resolvePipelineForProject(project.id, resolved.pipeline);
      const matchedSlice = matchSlice(store.slices(project.id), [], input.labels ?? []);
      const seq = store.takeSeq(project.id);
      const keyNumber = store.takePrefixSeq(project.key_prefix);
      const key = `${project.key_prefix}-${keyNumber}`;
      store.insertTask({
        key,
        projectId: project.id,
        seq,
        title: initialTitle,
        brief: request,
        proofsJson: "[]",
        pipelineJson: JSON.stringify(pipeline),
        pipelineId: resolved.pipelineId,
        sliceId: matchedSlice?.id ?? null,
        protectedPathsJson: project.protected_paths_json,
        phase: "shaping",
        request,
        unblocksJson: JSON.stringify(unblocks),
        regressesJson: JSON.stringify(regresses),
        shapingReview: input.review === true,
      });

      // Wire each `unblocks` target: add dependency, release its slot (`slot_waiting = 1`) so the prerequisite
      // can run even under limit=1, hold its worker (and any pending reviewer) until admitted after dependency completes,
      // and notify its worker.
      const heldThreads: string[] = [];
      for (const target of unblockTargets) {
        const existingDeps = JSON.parse(target.depends_on_json) as string[];
        const nextDeps = deps.validateDependenciesInTx(project.id, target.key, [...existingDeps, key], target.parent_key);
        store.updateTask(target.key, { depends_on_json: JSON.stringify(nextDeps), slot_waiting: 1 });
        deps.event(target.key, "unblocks_linked", actorWords(by), `Added dependency on ${key} and released slot while waiting for ${key} to finish.`);
        if (target.worker_thread_id !== null) {
          heldThreads.push(target.worker_thread_id);
          deps.message(
            target.key,
            target.worker_thread_id,
            `Ticket ${key} was created to unblock ${target.key} and added as a dependency: ${initialTitle}`,
            "worker",
          );
        }
        if (target.phase === "gating") {
          const run = store.runningRun(target.key);
          if (run?.waiting_thread_id != null) heldThreads.push(run.waiting_thread_id);
        }
      }

      // Persist named rework links for `regresses` so Factory can query and report rework evidence.
      for (const regKey of regresses) {
        store.insertReworkLink(key, regKey);
        deps.event(regKey, "regression_linked", actorWords(by), `Ticket ${key} recorded as rework for regression of ${regKey}.`);
      }

      store.insertEffect({ taskKey: key, kind: "start_orchestrator", stageIndex: 0, threadId: null });
      deps.event(key, "ticket_created", actorWords(by), `Created ticket ${key} in shaping: ${initialTitle}`);
      return { key, heldThreads };
    });
    for (const threadId of created.heldThreads) {
      deps.holdThreadForWait(threadId, `unblocks:${created.key}`);
    }
    if (created.heldThreads.length > 0) deps.schedule();
    return deps.loadTask(created.key);
  };

  /** Inside a cancellation transaction, remove a cancelled prerequisite from any open `unblocks` targets so they can resume. */
  const releaseUnblocksOnCancelInTx = (task: TaskRow, by: TicketActor): void => {
    const unblocks = JSON.parse(task.unblocks_json) as string[];
    for (const targetKey of unblocks) {
      const target = store.task(targetKey);
      if (target === null || ENDED.includes(target.phase)) continue;
      const depsList = JSON.parse(target.depends_on_json) as string[];
      if (!depsList.includes(task.key)) continue;
      const remaining = depsList.filter((d) => d !== task.key);
      store.updateTask(target.key, { depends_on_json: JSON.stringify(remaining) });
      deps.event(target.key, "unblocks_cancelled", actorWords(by), `Prerequisite ${task.key} was cancelled; removed dependency so ${target.key} can resume.`);
      if (target.worker_thread_id !== null) {
        deps.message(
          target.key,
          target.worker_thread_id,
          `Prerequisite ticket ${task.key} was cancelled; ${target.key} is no longer blocked by it.`,
          "worker",
        );
      }
    }
  };

  /** Spawn the shaping orchestrator thread configured via `shaping-agents` when not paused; defer if pause wins mid-spawn. */
  const startOrchestrator = async (effect: EffectRow): Promise<"done" | "deferred"> => {
    const key = effect.task_key;
    const task = deps.loadTask(key);
    const baseDue = (row: TaskRow) =>
      store.effect(effect.id)?.status === "pending" && row.phase === "shaping" && row.orchestrator_thread_id === null;
    if (!baseDue(task)) return "done";
    if (deps.isPaused(task)) return "deferred";
    const project = store.project(task.project_id)!;
    const agents = deps.shapingAgents(project.id);
    const threadId = await host.threads.create({
      role: "orchestrator",
      title: `${key} shaping: ${task.title}`,
      model: { providerId: agents.orchestrator.providerId, model: agents.orchestrator.model },
      ...(agents.orchestrator.reasoningLevel === undefined ? {} : { reasoningLevel: agents.orchestrator.reasoningLevel }),
      ...(agents.orchestrator.permissionMode === undefined ? {} : { permissionMode: agents.orchestrator.permissionMode }),
      cwd: project.repo_path,
      instructions: orchestratorInstructions(),
      creationKey: `start_orchestrator:${effect.id}`,
    });
    const outcome = deps.atomic<"recorded" | "paused" | "obsolete">(() => {
      const now = deps.loadTask(key);
      if (!baseDue(now)) return "obsolete";
      if (deps.isPaused(now)) return "paused";
      store.settleEffect(effect.id);
      deps.issueToken(threadId, "orchestrator");
      store.linkThread(threadId, key, "orchestrator", 0);
      store.updateTask(key, { orchestrator_thread_id: threadId });
      deps.message(key, threadId, shapingPrompt(now, project.repo_path), "orchestrator");
      deps.event(key, "orchestrator", "factory", `Shaping orchestrator thread ${threadId} (${agents.orchestrator.providerId} ${agents.orchestrator.model}).`);
      return "recorded";
    });
    if (outcome !== "recorded") await host.threads.stop(threadId);
    return outcome === "paused" ? "deferred" : "done";
  };

  const runShapingReview = async (runId: number): Promise<void> => {
    if (deps.activeGates.has(runId)) return;
    deps.activeGates.add(runId);
    try {
      const current = deps.currentRun(runId);
      if (current === null || current.run.waiting_thread_id !== null || deps.isPaused(current.task)) return;
      const { task, run } = current;
      const project = store.project(task.project_id)!;
      const agents = deps.shapingAgents(project.id);
      // Validate independence against the model recorded at shaping submission (never a later swap or setting edit).
      let submitterModel: { providerId: string; model: string } = agents.orchestrator;
      if (run.submitter_model_json !== null) {
        try {
          const parsed = JSON.parse(run.submitter_model_json) as { providerId?: string; model?: string };
          if (typeof parsed.providerId === "string" && typeof parsed.model === "string") {
            submitterModel = { providerId: parsed.providerId, model: parsed.model };
          }
        } catch {
          // Fall back to project default if malformed.
        }
      }
      const orchFamily = modelFamily(submitterModel);
      const revFamily = modelFamily(agents.reviewer);
      if (orchFamily !== null && orchFamily === revFamily) {
        deps.atomic(() => {
          const again = deps.currentRun(runId);
          if (again === null || deps.isPaused(again.task)) return;
          store.updateRun(runId, { status: "failed", ended_at: host.now(), waiting_thread_id: null, waiting_card_id: null });
          store.updateTask(task.key, { phase: "shaping" });
          const findings = `The shaping reviewer and orchestrator share model family ${orchFamily}: configure a cross-family reviewer via shaping-agents.`;
          deps.message(task.key, again.task.orchestrator_thread_id, shapingFindingsMessage(task.key, findings), "orchestrator");
          deps.event(task.key, "shaping_review_failed", "factory", findings);
        });
        return;
      }
      const threadId = await host.threads.create({
        role: "reviewer",
        title: `${task.key} shaping review`,
        model: { providerId: agents.reviewer.providerId, model: agents.reviewer.model },
        ...(agents.reviewer.reasoningLevel === undefined ? {} : { reasoningLevel: agents.reviewer.reasoningLevel }),
        ...(agents.reviewer.permissionMode === undefined ? {} : { permissionMode: agents.reviewer.permissionMode }),
        cwd: project.repo_path,
        instructions: reviewerInstructions(),
        creationKey: `shaping-review:${runId}`,
      });
      const asked = deps.atomic(() => {
        const again = deps.currentRun(runId);
        if (again === null || again.run.waiting_thread_id !== null || deps.isPaused(again.task)) return false;
        deps.issueToken(threadId, "reviewer");
        store.linkThread(threadId, task.key, "reviewer", 0);
        store.updateRun(runId, { waiting_thread_id: threadId });
        const proposed = again.task.proposal_json === null ? null : (JSON.parse(again.task.proposal_json) as ProposedTask[]);
        deps.message(task.key, threadId, shapingReviewMessage(again.task, proposed), "respondent");
        deps.event(task.key, "shaping_review_asked", "factory", `Shaping review: reviewer thread ${threadId} (${agents.reviewer.providerId} ${agents.reviewer.model}).`);
        return true;
      });
      if (!asked) await host.threads.stop(threadId);
    } finally {
      deps.activeGates.delete(runId);
    }
  };

  const answerShapingReview = async (
    by: { threadId: string; vouched?: boolean },
    asked: GateRunRow,
    input: { outcome: "pass" | "fail"; response: string },
  ): Promise<{ key: string; outcome: "pass" | "fail" }> => {
    // Host read first: read the actual model of the reviewer thread that answered.
    const revConfig = (await host.threads.config?.(by.threadId)) ?? null;
    const shapingResult = deps.atomic(() => {
      const waiting = store.runWaitingOn(by.threadId);
      if (waiting === null || waiting.id !== asked.id) throw new FactoryError("No shaping review waits on this thread any more.");
      const current = deps.currentRun(waiting.id);
      if (current === null) throw new FactoryError(`${waiting.task_key} moved on: the shaping review is no longer needed.`);
      if (deps.isPaused(current.task)) throw new FactoryError(`${current.task.key} is paused and cannot finish shaping review until resumed.`);
      if (store.pendingRoleSwapForTask(current.task.key, "respondent") !== null || store.stopIntent(by.threadId)?.status === "pending") {
        throw new FactoryError(`${current.task.key}'s reviewer is being swapped and cannot answer now.`);
      }
      deps.refuseOwn(by, { task: current.task }, `Answering the shaping review of ${current.task.key}`);
      const fallback = deps.shapingAgents(current.task.project_id).reviewer;
      const revProvider = revConfig?.providerId ?? fallback.providerId;
      const revModel = revConfig?.model ?? fallback.model;
      store.insertResult({
        runId: waiting.id,
        itemId: "shaping_review",
        kind: "question",
        outcome: input.outcome,
        respondent: `agent ${revProvider}/${revModel} (thread ${by.threadId})`,
        output: input.response,
      });
      store.retireThread(by.threadId);
      store.revokeToken(by.threadId);
      if (input.outcome === "fail") {
        store.updateRun(waiting.id, { status: "failed", ended_at: host.now(), waiting_thread_id: null, waiting_card_id: null });
        store.updateTask(current.task.key, { phase: "shaping" });
        deps.message(current.task.key, current.task.orchestrator_thread_id, shapingFindingsMessage(current.task.key, input.response), "orchestrator");
        deps.event(current.task.key, "shaping_review_failed", actorWords(by), `Shaping review requested changes in round ${waiting.round}.`);
        return { key: current.task.key, outcome: "fail" as const, schedule: false };
      }
      store.updateRun(waiting.id, { status: "passed", ended_at: host.now(), waiting_thread_id: null, waiting_card_id: null });
      deps.event(current.task.key, "shaping_review_passed", actorWords(by), "Shaping review passed.");
      if (current.task.shaped_kind === "goal") {
        const proposed = current.task.proposal_json === null ? [] : (JSON.parse(current.task.proposal_json) as ProposedTask[]);
        finalizeShapedGoalInTx(current.task, proposed);
      } else {
        finalizeShapedSingleInTx(current.task);
      }
      return { key: current.task.key, outcome: "pass" as const, schedule: true };
    });
    if (shapingResult.schedule) deps.schedule();
    return { key: shapingResult.key, outcome: shapingResult.outcome };
  };

  const shapeTask = async (
    by: TicketActor,
    input: {
      title: string;
      brief: string;
      proofs: string[];
      scope?: readonly string[];
      exclusive?: boolean;
      dependsOn?: readonly string[];
      priority?: number;
      pipelineId?: string;
    },
  ): Promise<{ key: string; review: boolean; phase: TaskPhase }> => {
    const priority = input.priority ?? 0;
    if (!Number.isInteger(priority) || priority < PRIORITY_MIN || priority > PRIORITY_MAX) {
      throw new FactoryError(`A priority is a whole number from ${PRIORITY_MIN} to ${PRIORITY_MAX}.`);
    }
    const outsideScope = (input.scope ?? []).find(leavesRepository);
    if (outsideScope !== undefined) {
      throw new FactoryError(`The scope glob ${outsideScope} leaves the repository. Write paths from the repository root.`);
    }
    // Host read first: snapshot the submitting orchestrator thread's actual model before entering the atomic tx.
    const submitterConfig = by === null ? null : ((await host.threads.config?.(by.threadId)) ?? null);
    const outcome = deps.atomic(() => {
      const task = shapingTicketFor(by, "shape a ticket");
      const dependsOn = deps.validateDependenciesInTx(task.project_id, task.key, input.dependsOn ?? [], task.parent_key);
      if (input.pipelineId !== undefined && deps.pipelineById(input.pipelineId) === null) {
        throw new FactoryError(`There is no pipeline ${input.pipelineId}.`);
      }
      const cleanScope = (input.scope ?? []).map((glob) => normalizeGlob(glob.trim())).filter((glob) => glob !== "");
      store.updateTask(task.key, {
        title: input.title.trim(),
        brief: input.brief.trim(),
        proofs_json: JSON.stringify(input.proofs),
        scope_json: JSON.stringify(cleanScope),
        exclusive: input.exclusive === true ? 1 : 0,
        depends_on_json: JSON.stringify(dependsOn),
        priority,
        shaped_kind: "single",
        proposal_json: null,
        target_pipeline_id: input.pipelineId ?? null,
      });
      const updated = deps.loadTask(task.key);
      if (updated.shaping_review === 1) {
        const nextRound = updated.round + 1;
        const fallback = deps.shapingAgents(updated.project_id).orchestrator;
        const submitterModel =
          submitterConfig !== null && submitterConfig.providerId !== null && submitterConfig.model !== null
            ? { providerId: submitterConfig.providerId, model: submitterConfig.model }
            : { providerId: fallback.providerId, model: fallback.model };
        store.updateTask(task.key, { phase: "gating", round: nextRound });
        const runId = store.insertRun({
          taskKey: task.key,
          stageIndex: 0,
          round: nextRound,
          commit: "shaping",
          submitterModelJson: JSON.stringify(submitterModel),
        });
        deps.event(task.key, "shaping_submitted", actorWords(by), `Submitted shaped ticket ${task.key} for shaping review (round ${nextRound}).`);
        return { key: task.key, reviewRunId: runId };
      }
      finalizeShapedSingleInTx(updated);
      return { key: task.key, reviewRunId: null as number | null };
    });
    if (outcome.reviewRunId !== null) {
      deps.track(runShapingReview(outcome.reviewRunId), `Shaping review of ${outcome.key}`, outcome.key);
    } else {
      deps.schedule();
    }
    const now = deps.loadTask(outcome.key);
    return { key: now.key, review: outcome.reviewRunId !== null, phase: now.phase };
  };

  const proposeTasks = async (
    by: TicketActor,
    input: {
      title?: string;
      brief?: string;
      proofs?: string[];
      tasks: ProposedTask[];
    },
  ): Promise<{ key: string; review: boolean; childKeys: string[]; phase: TaskPhase }> => {
    const proposed = input.tasks;
    if (proposed.length === 0 || proposed.length > PROPOSAL_LIMIT) {
      throw new FactoryError(`Give between 1 and ${PROPOSAL_LIMIT} proposed tasks.`);
    }
    // Host read first: snapshot the submitting orchestrator thread's actual model before entering the atomic tx.
    const submitterConfig = by === null ? null : ((await host.threads.config?.(by.threadId)) ?? null);
    const outcome = deps.atomic(() => {
      const task = shapingTicketFor(by, "propose child tasks");
      const pipeErr = pipelineProblem(proposed, (id) => deps.pipelineById(id));
      if (pipeErr !== null) throw new FactoryError(pipeErr);
      const known = store.tasks().map((t) => ({
        key: t.key,
        projectId: t.project_id,
        dependsOn: JSON.parse(t.depends_on_json) as string[],
        parentKey: t.parent_key,
        phase: t.phase,
      }));
      const propErr = proposalProblem(proposed, task.project_id, known, task.key);
      if (propErr !== null) throw new FactoryError(propErr);
      const goalTitle = input.title?.trim() ? input.title.trim() : task.title;
      const goalBrief = input.brief?.trim() ? input.brief.trim() : task.brief;
      const goalProofs = input.proofs && input.proofs.length > 0 ? input.proofs : ["All child tasks completed and verified against the goal."];
      store.updateTask(task.key, {
        title: goalTitle,
        brief: goalBrief,
        proofs_json: JSON.stringify(goalProofs),
        shaped_kind: "goal",
        proposal_json: JSON.stringify(proposed),
      });
      const updated = deps.loadTask(task.key);
      if (updated.shaping_review === 1) {
        const nextRound = updated.round + 1;
        const fallback = deps.shapingAgents(updated.project_id).orchestrator;
        const submitterModel =
          submitterConfig !== null && submitterConfig.providerId !== null && submitterConfig.model !== null
            ? { providerId: submitterConfig.providerId, model: submitterConfig.model }
            : { providerId: fallback.providerId, model: fallback.model };
        store.updateTask(task.key, { phase: "gating", round: nextRound });
        const runId = store.insertRun({
          taskKey: task.key,
          stageIndex: 0,
          round: nextRound,
          commit: "shaping",
          submitterModelJson: JSON.stringify(submitterModel),
        });
        deps.event(task.key, "shaping_submitted", actorWords(by), `Submitted multi-task goal ${task.key} (${proposed.length} tasks) for shaping review (round ${nextRound}).`);
        return { key: task.key, reviewRunId: runId, childKeys: [] as string[] };
      }
      const childKeys = finalizeShapedGoalInTx(updated, proposed);
      return { key: task.key, reviewRunId: null as number | null, childKeys };
    });
    if (outcome.reviewRunId !== null) {
      deps.track(runShapingReview(outcome.reviewRunId), `Shaping review of ${outcome.key}`, outcome.key);
    } else {
      deps.schedule();
    }
    const now = deps.loadTask(outcome.key);
    return { key: now.key, review: outcome.reviewRunId !== null, childKeys: outcome.childKeys, phase: now.phase };
  };

  return {
    createTicket,
    releaseUnblocksOnCancelInTx,
    startOrchestrator,
    runShapingReview,
    answerShapingReview,
    shapeTask,
    proposeTasks,
  };
}
