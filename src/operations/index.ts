// Every Factory operation, defined once (src/operations/registry.ts makes the tools and the commands).
import { z } from "zod";
import type { TaskDetail } from "../engine/engine.js";
import { describePipeline } from "../engine/pipeline.js";
import { describeAgent, PERMISSION_MODES, REASONING_LEVELS, roleId } from "../engine/role-agents.js";
import { formatSwapThreadResult, SWAP_ROLES } from "../engine/role-swap.js";
import { MAX_BASE_BRANCH, MAX_PROTECTED_PATHS, MAX_SHARED_PATHS } from "../engine/settings.js";
import { FactoryError } from "../errors.js";
import type { CardRow, TaskRow } from "../store/store.js";
import { operation, type AnyOperation } from "./registry.js";

const key = z.string().min(1).max(40).describe("The task's key, for example PIF-1.");

const taskLine = (task: TaskRow) => `${task.key} [${task.phase}] ${task.title}${task.worker_thread_id === null ? "" : ` (worker ${task.worker_thread_id})`}`;
const cardLine = (card: CardRow) => `${card.id} [${card.status}] ${card.task_key}: ${card.question} (${(JSON.parse(card.options_json) as { id: string; label: string }[]).map((option) => `${option.id}=${option.label}`).join(", ")})`;

function detailText(detail: TaskDetail): string {
  const { task } = detail;
  const lines = [taskLine(task), `Stage ${task.stage_index + 1}/${detail.pipeline.stages.length}: ${detail.stage.label}, round ${task.round}`];
  if (task.checkout_path !== null) lines.push(`Checkout: ${task.checkout_path} (${task.branch} from ${task.base_branch})`);
  if (task.merged_commit !== null) lines.push(`Merged at ${task.merged_commit}`);
  for (const run of detail.runs) {
    lines.push(`Gate run ${run.id} (round ${run.round}, ${run.commit_sha.slice(0, 12)}): ${run.status}`);
    for (const result of run.results) lines.push(`  ${result.item_id}: ${result.outcome} by ${result.respondent}`);
  }
  for (const card of detail.cards) lines.push(`Card ${cardLine(card)}`);
  for (const effect of detail.effects) lines.push(`Undelivered ${effect.kind} (effect ${effect.id}, ${effect.status}, ${effect.attempts} failed attempts)${effect.error === null ? "" : `: ${effect.error}`}`);
  for (const thread of detail.threads) {
    lines.push(`Thread ${thread.thread_id} ${thread.kind}${thread.retired ? " (retired)" : ""}: ${thread.status?.state ?? "missing"}, ${thread.status?.queued ?? 0} queued, ${thread.usage?.totalTokens ?? 0} tokens`);
  }
  return lines.join("\n");
}

export const OPERATIONS: readonly AnyOperation[] = [
  operation({
    name: "create-task",
    summary: "Create a task in a project; it starts when a slot is free.",
    description: "Create a Factory task: a brief, acceptance criteria, and optionally a pipeline (else the project's default). It gets its own worktree and worker.",
    input: z.object({
      project: z.string().min(1).describe("The project id."),
      title: z.string().trim().min(1).max(200),
      brief: z.string().trim().min(1).max(20_000),
      proof: z.array(z.string().trim().min(1).max(1000)).max(20).default([]).describe("Acceptance criteria, in order."),
      pipeline: z.unknown().optional().describe("An inline pipeline as JSON; the project's default when absent."),
      pipelineId: z.string().trim().min(1).max(100).optional().describe("A built-in or saved pipeline id."),
      parentKey: z.string().trim().min(1).max(40).optional().describe("Optional parent goal task key."),
      scope: z.array(z.string().trim().min(1).max(500)).max(50).optional().describe("Path globs this task expects to touch."),
      exclusive: z.boolean().optional().describe("Whether this task must run alone against overlapping work."),
    }),
    positionals: ["project", "title"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) =>
      engine.createTask(
        {
          projectId: input.project,
          title: input.title,
          brief: input.brief,
          proofs: input.proof,
          ...(input.pipeline === undefined ? {} : { pipeline: input.pipeline }),
          ...(input.pipelineId === undefined ? {} : { pipelineId: input.pipelineId }),
          ...(input.parentKey === undefined ? {} : { parentKey: input.parentKey }),
          ...(input.scope === undefined ? {} : { scope: input.scope }),
          ...(input.exclusive === undefined ? {} : { exclusive: input.exclusive }),
        },
        by,
      ),
    format: (task) => `Created ${task.key}: ${task.title}`,
  }),
  operation({
    name: "list-tasks",
    summary: "List tasks, optionally of one project or phase.",
    description: "List Factory tasks with their phase.",
    input: z.object({ project: z.string().optional(), phase: z.enum(["queued", "building", "gating", "merging", "done", "cancelled"]).optional() }),
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: false,
    execute: (input, _by, { engine }) => engine.tasks({ ...(input.project === undefined ? {} : { projectId: input.project }), ...(input.phase === undefined ? {} : { phase: input.phase }) }),
    format: (tasks) => (tasks.length === 0 ? "No tasks." : tasks.map(taskLine).join("\n")),
  }),
  operation({
    name: "get-task",
    summary: "Show a task: its stage, gate runs, cards and threads.",
    description: "Read one task: its phase, stage, gate results, cards, and its threads' durable state and usage.",
    input: z.object({ key }),
    positionals: ["key"],
    roles: ["any", "reviewer"],
    surfaces: { tool: true, command: true },
    writes: false,
    execute: (input, _by, { engine }) => engine.describe(input.key),
    format: detailText,
  }),
  operation({
    name: "submit",
    summary: "Submit the stage's work to its gate.",
    description: "Submit your work to the stage's gate: a summary and, for every acceptance criterion by its number, the evidence that it holds. The Factory commits what is left in your checkout. End your turn after it.",
    input: z.object({
      summary: z.string().trim().min(1).max(4000),
      evidence: z.array(z.object({ criterion: z.number().int().min(1), evidence: z.string().trim().min(1).max(2000) })).max(20).default([]),
    }),
    roles: ["worker"],
    surfaces: { tool: true, command: { omitted: "Only a task's worker thread submits its own work; a person has no stage to submit." } },
    writes: true,
    execute: (input, by, { engine }) => engine.submit(by, input),
    format: (result) => `Submitted ${result.key} at ${result.commit.slice(0, 12)}: the gate runs now. End your turn; a failure comes back as a message.`,
  }),
  operation({
    name: "ask",
    summary: "Ask the person a question with options.",
    description: "Ask the person a question when you cannot meet a criterion: 2 to 4 options. End your turn after it; the answer comes as a message.",
    input: z.object({
      question: z.string().trim().min(1).max(2000),
      options: z.array(z.object({ id: z.string().regex(/^[a-z0-9_-]{1,20}$/), label: z.string().trim().min(1).max(200) })).min(2).max(4),
    }),
    roles: ["worker"],
    surfaces: { tool: true, command: { omitted: "A card asks the person on behalf of a worker thread; the person answers cards with decide." } },
    writes: true,
    execute: (input, by, { engine }) => engine.ask(by, input),
    format: (card) => `Asked (card ${card.id}). End your turn; the answer comes as a message.`,
  }),
  operation({
    name: "review",
    summary: "Answer the independent review the gate asked of this thread.",
    description: "Answer the review the gate asked you: pass when the change meets the brief and every criterion, else fail with the findings the worker must fix.",
    input: z.object({ outcome: z.enum(["pass", "fail"]), response: z.string().trim().min(1).max(8000) }),
    roles: ["reviewer"],
    surfaces: { tool: true, command: { omitted: "Only the reviewer thread a gate asked answers its review; the person answers gate cards with decide." } },
    writes: true,
    execute: (input, by, { engine }) => engine.answerReview(by, input),
    format: (result) => `Recorded ${result.outcome} for ${result.key}. End your turn.`,
  }),
  operation({
    name: "cards",
    summary: "List cards, optionally of one task.",
    description: "List decision cards (a worker's questions, the gate's questions to the person).",
    input: z.object({ task: z.string().optional(), status: z.enum(["open", "answered", "cancelled"]).optional() }),
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: false,
    execute: (input, by, { engine }) => engine.cardsForActor({ ...(input.task === undefined ? {} : { taskKey: input.task }), ...(input.status === undefined ? {} : { status: input.status }) }, by),
    format: (cards) => (cards.length === 0 ? "No cards." : cards.map(cardLine).join("\n")),
  }),
  operation({
    name: "decide",
    summary: "Answer a card with one of its options.",
    description: "Answer a decision card with one of its options and an optional note. A thread never answers a card of a task it works on.",
    input: z.object({ card: z.string().min(1), option: z.string().min(1), note: z.string().max(4000).optional() }),
    positionals: ["card", "option"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => engine.decide(input.card, { option: input.option, ...(input.note === undefined ? {} : { note: input.note }) }, by),
    format: (card) => `Answered ${card.id}: ${card.answer}`,
  }),
  operation({
    name: "cancel",
    summary: "Cancel a task; its worktree stays.",
    description: "Cancel a task that has not merged. Its threads stop; its worktree stays for a look. A thread never cancels a task it works on.",
    input: z.object({ key }),
    positionals: ["key"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => engine.cancel(input.key, by),
    format: (task) => `Cancelled ${task.key}.`,
  }),
  operation({
    name: "set-pipeline",
    summary: "Replace a task's pipeline while it is queued or building.",
    description: "Replace a task's pipeline (JSON). A change that removes or changes a gate item loosens the gate, which a thread never does to a task it works on.",
    input: z.object({ key, pipeline: z.unknown() }),
    positionals: ["key"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => engine.setPipeline(input.key, input.pipeline, by),
    format: (task) => `Changed the pipeline of ${task.key}.`,
  }),
  operation({
    name: "set-check",
    summary: "Set or remove a project check command.",
    description: "Set a project check command by name (or remove it with no command). A thread that works on a task of the project never changes them.",
    input: z.object({ project: z.string().min(1), name: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/), command: z.string().min(1).max(2000).optional() }),
    positionals: ["project", "name"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => {
      engine.setCheck(input.project, input.name, input.command ?? null, by);
      return input;
    },
    format: (input) => (input.command === undefined ? `Removed the check ${input.name}.` : `The check ${input.name} runs: ${input.command}`),
  }),
  operation({
    name: "swap-thread",
    summary: "Swap an active worker, respondent, orchestrator, delegate, or lead thread onto another model.",
    description: "Replace an active Factory thread (--thread primary target, or --task shorthand) with another provider and model without interrupting an active turn.",
    input: z.object({
      thread: z.string().trim().min(1).max(100).optional().describe("The active thread ID to swap (primary target)."),
      task: z.string().trim().min(1).max(40).optional().describe("Task key shorthand (for example PIF-1)."),
      role: z.enum(SWAP_ROLES).optional().describe("Optional role disambiguator when a thread holds multiple roles."),
      project: z.string().trim().min(1).max(100).optional().describe("Optional project ID disambiguator."),
      slice: z.string().trim().min(1).max(60).optional().describe("Optional slice name disambiguator (lead swaps only)."),
      provider: z.string().trim().min(1).max(100).describe("Replacement provider ID."),
      model: z.string().trim().min(1).max(100).describe("Replacement model ID."),
      reason: z.string().trim().min(1).max(1000).describe("Why the thread is being swapped."),
      requestId: z.string().trim().min(1).max(100).optional().describe("Optional stable idempotency key."),
    }),
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) =>
      engine.swapThread(
        {
          ...(input.thread === undefined ? {} : { threadId: input.thread }),
          ...(input.task === undefined ? {} : { task: input.task }),
          ...(input.role === undefined ? {} : { role: input.role }),
          ...(input.project === undefined ? {} : { projectId: input.project }),
          ...(input.slice === undefined ? {} : { slice: input.slice }),
          providerId: input.provider,
          model: input.model,
          reason: input.reason,
          ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        },
        by,
      ),
    format: formatSwapThreadResult,
  }),
  operation({
    name: "repair",
    summary: "Reconcile missing worktrees, pending stops, swaps, and held threads on a running daemon.",
    description: "Re-run Factory startup reconciliation to repair missing worktrees, release held conversations once their checkouts are usable, and resume pending work.",
    input: z.object({}),
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (_input, _by, { engine }) => engine.repair(),
    format: (result) =>
      result.brokenWorktrees.length === 0
        ? `Repair complete (${result.readiness}).`
        : `Repair complete (${result.readiness}); still broken: ${result.brokenWorktrees.join(", ")}.`,
  }),
  operation({
    name: "pipelines",
    summary: "List built-in presets and saved pipelines, and which projects default to each.",
    description: "List all Factory pipelines (built-in presets first, then saved pipelines), with each pipeline's id, label, and the projects that use it as their default.",
    input: z.object({}),
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: false,
    execute: (_input, _by, { engine }) => engine.pipelines(),
    format: (entries) =>
      entries
        .map(({ pipeline, builtin, defaultFor }) =>
          [`${pipeline.id}  ${pipeline.label}`, builtin ? "(built-in)" : null, defaultFor.length > 0 ? `default for ${defaultFor.join(", ")}` : null]
            .filter((part): part is string => part !== null)
            .join("  "),
        )
        .join("\n"),
  }),
  operation({
    name: "pipeline",
    summary: "Show a pipeline by id, or the default pipeline of a project.",
    description: "Show one pipeline's stages and gates by id, or show a project's default pipeline. Give id or project, not both. Set full=true for JSON.",
    input: z.object({
      id: z.string().trim().min(1).max(100).optional().describe("A built-in or saved pipeline id."),
      project: z.string().trim().min(1).max(100).optional().describe("A project id to inspect its default pipeline."),
      full: z.boolean().optional().describe("Return the full pipeline definition as JSON."),
    }),
    positionals: ["id"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: false,
    execute: (input, _by, { engine }) => {
      if ((input.id === undefined) === (input.project === undefined)) {
        throw new FactoryError("Give a pipeline id or a project, not both.");
      }
      const found = input.id !== undefined ? engine.pipelineById(input.id) : engine.pipelineFor(input.project!);
      if (found === null) throw new FactoryError(`There is no pipeline ${input.id}.`);
      return { pipeline: found, full: input.full === true };
    },
    format: ({ pipeline, full }) => {
      if (full) return JSON.stringify(pipeline, null, 2);
      const header = pipeline.id !== undefined ? `${pipeline.id}${pipeline.label === undefined ? "" : `  ${pipeline.label}`}` : "inline pipeline";
      return [header, ...describePipeline(pipeline)].join("\n");
    },
  }),
  operation({
    name: "save-pipeline",
    summary: "Save or update a named pipeline in SQLite; running tasks keep theirs.",
    description: "Save a named pipeline (JSON with id, label, stages, and optional merge) to the library. Built-in preset ids are reserved. Running tasks keep their snapshots.",
    input: z.object({
      pipeline: z.unknown().describe("The pipeline definition as JSON."),
    }),
    positionals: ["pipeline"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => engine.savePipeline(input.pipeline, by),
    format: (saved) => [`Saved ${saved.id} "${saved.label}".`, ...describePipeline(saved)].join("\n"),
  }),
  operation({
    name: "remove-pipeline",
    summary: "Remove a saved pipeline; projects using it fall back to default.",
    description: "Remove a saved pipeline by id. Built-in presets cannot be removed. Projects defaulting to it fall back to default; running tasks keep their snapshots.",
    input: z.object({
      id: z.string().trim().min(1).max(100).describe("The saved pipeline id to remove."),
    }),
    positionals: ["id"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => engine.removePipeline(input.id, by),
    format: ({ id }) => `Removed ${id}.`,
  }),
  operation({
    name: "use-pipeline",
    summary: "Assign a built-in or saved pipeline as a project's default.",
    description: "Set a project's default pipeline for new tasks by pipeline id (built-in preset or saved pipeline). Running tasks keep their snapshots.",
    input: z.object({
      project: z.string().trim().min(1).max(100).describe("The project id."),
      pipelineId: z.string().trim().min(1).max(100).describe("The pipeline id to assign as default."),
    }),
    positionals: ["project", "pipelineId"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => engine.usePipeline(input.project, input.pipelineId, by),
    format: ({ projectId, pipeline }) => `New tasks in ${projectId} run ${pipeline.id} "${pipeline.label}".`,
  }),
  operation({
    name: "base-branch",
    summary: "Show or set a project's base branch; --clear restores the repo default.",
    description: "Read or set the base branch that new tasks in a project start from and merge into. Tasks already started keep their pinned base branch.",
    input: z.object({
      project: z.string().trim().min(1).max(100).describe("The project id."),
      branch: z.string().max(MAX_BASE_BRANCH).optional().describe("Local branch name (without origin/ or refs/). Omit to read."),
      clear: z.boolean().optional().describe("Clear the setting so new tasks use the repository's default branch."),
    }),
    positionals: ["project", "branch"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => {
      if (input.clear === true && input.branch !== undefined) throw new FactoryError("Give a branch or clear, not both.");
      if (input.clear !== true && input.branch === undefined) {
        return { projectId: input.project, baseBranch: engine.baseBranch(input.project), changed: false };
      }
      return { ...engine.setBaseBranch(input.project, input.clear === true ? null : input.branch!, by), changed: true };
    },
    format: ({ projectId, baseBranch, changed }) =>
      `${projectId}${changed ? " now" : ""} ${baseBranch === null ? "uses the repo's default branch" : `starts tasks from and merges into ${baseBranch}`}.`,
  }),
  operation({
    name: "limit",
    summary: 'Show or set max concurrent in-flight tasks for a project; "none" removes the limit.',
    description: 'Read or set the maximum number of concurrent in-flight tasks for a project (integer >= 1, or "none" to clear).',
    input: z.object({
      project: z.string().trim().min(1).max(100).describe("The project id."),
      count: z.union([z.number().int().min(1), z.literal("none")]).optional().describe('Max concurrent tasks (>= 1) or "none". Omit to read.'),
    }),
    positionals: ["project", "count"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => {
      if (input.count === undefined) return { projectId: input.project, limit: engine.projectLimit(input.project), changed: false };
      return { ...engine.setProjectLimit(input.project, input.count === "none" ? null : input.count, by), changed: true };
    },
    format: ({ projectId, limit, changed }) => `${projectId} ${limit === null ? "has no limit" : `runs at most ${limit} at once`}${changed ? " now" : ""}.`,
  }),
  operation({
    name: "role-agents",
    summary: "Show, set, or clear per-role provider/model/permission overrides for a project.",
    description: "Read or update a project's per-role default agent overrides (provider, model, optional reasoning, optional permission). New tasks pin these overrides.",
    input: z.object({
      project: z.string().trim().min(1).max(100).describe("The project id."),
      role: z.string().trim().min(1).max(40).optional().describe("Role id (such as builder, reviewer, planner, researcher). Omit to list all."),
      provider: z.string().trim().min(1).max(60).optional().describe("Provider id (must be given with model)."),
      model: z.string().trim().min(1).max(80).optional().describe("Model id (must be given with provider)."),
      reasoning: z.enum(REASONING_LEVELS).optional().describe("Optional reasoning level (off, minimal, low, medium, high, xhigh, max)."),
      permission: z.enum(PERMISSION_MODES).optional().describe("Optional permission mode."),
      clear: z.boolean().optional().describe("Clear the override for the given role."),
    }),
    positionals: ["project", "role"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => {
      const sets = input.provider !== undefined || input.model !== undefined || input.reasoning !== undefined || input.permission !== undefined;
      if (input.role === undefined) {
        if (sets || input.clear === true) throw new FactoryError("Name the role to set or clear.");
        return { projectId: input.project, agents: engine.roleAgents(input.project), changed: false };
      }
      if (!sets && input.clear !== true) {
        const normalized = roleId(input.role.trim());
        const all = engine.roleAgents(input.project);
        const found = all[normalized];
        return { projectId: input.project, agents: found === undefined ? {} : { [normalized]: found }, changed: false };
      }
      if (input.clear === true) {
        if (sets) throw new FactoryError("Give an agent or clear, not both.");
        const res = engine.setRoleAgent(input.project, input.role, null, by);
        return { projectId: res.projectId, agents: res.agents, changed: true };
      }
      if (input.provider === undefined || input.model === undefined) {
        throw new FactoryError("Give the role's provider and model together.");
      }
      const res = engine.setRoleAgent(
        input.project,
        input.role,
        {
          providerId: input.provider,
          model: input.model,
          ...(input.reasoning === undefined ? {} : { reasoningLevel: input.reasoning }),
          ...(input.permission === undefined ? {} : { permissionMode: input.permission }),
        },
        by,
      );
      return { projectId: res.projectId, agents: res.agents, changed: true };
    },
    format: ({ projectId, agents, changed }) => {
      const entries = Object.entries(agents);
      if (entries.length === 0) return `${projectId}${changed ? " now" : ""} has no role agent overrides.`;
      return [`${projectId}${changed ? " now" : ""} uses these role agents:`, ...entries.map(([role, agent]) => `- ${role}: ${describeAgent(agent)}`)].join("\n");
    },
  }),
  operation({
    name: "key-prefix",
    summary: "Show or set a project's task key prefix (2 to 6 letters) for new tasks.",
    description: "Read or set the 2-to-6-letter prefix used for new task keys in a project. Existing task keys stay unchanged.",
    input: z.object({
      project: z.string().trim().min(1).max(100).describe("The project id."),
      prefix: z.string().trim().min(1).max(20).optional().describe("New prefix (2 to 6 letters). Omit to read."),
    }),
    positionals: ["project", "prefix"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => {
      if (input.prefix === undefined) return { ...engine.keyPrefix(input.project), changed: false };
      return { ...engine.setKeyPrefix(input.project, input.prefix, by), changed: true };
    },
    format: ({ projectId, keyPrefix, nextKey, changed }) =>
      `${projectId}${changed ? " now" : ""} numbers new tasks ${keyPrefix}-n: the next is ${nextKey}.`,
  }),
  operation({
    name: "protected-paths",
    summary: "Show, add, remove, or clear a project's protected path globs.",
    description: "Read or update protected path globs for a project. A gate fails when a task's diff touches a protected path. Workers holding a project task cannot remove protection.",
    input: z.object({
      project: z.string().trim().min(1).max(100).describe("The project id."),
      add: z.array(z.string().trim().min(1).max(500)).max(MAX_PROTECTED_PATHS).optional().describe("Protected path globs to add."),
      remove: z.array(z.string().trim().min(1).max(500)).max(MAX_PROTECTED_PATHS).optional().describe("Protected path globs to remove."),
      clear: z.boolean().optional().describe("Remove all protected path globs."),
    }),
    positionals: ["project"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => {
      if (input.add === undefined && input.remove === undefined && input.clear !== true) {
        return { projectId: input.project, protectedPaths: engine.protectedPaths(input.project), changed: false };
      }
      return {
        ...engine.setProtectedPaths(
          input.project,
          {
            ...(input.add === undefined ? {} : { add: input.add }),
            ...(input.remove === undefined ? {} : { remove: input.remove }),
            ...(input.clear === undefined ? {} : { clear: input.clear }),
          },
          by,
        ),
        changed: true,
      };
    },
    format: ({ projectId, protectedPaths, changed }) =>
      protectedPaths.length === 0
        ? `${projectId}${changed ? " now" : ""} has no protected paths.`
        : [`${projectId}${changed ? " now" : ""} protects:`, ...protectedPaths.map((glob) => `- ${glob}`)].join("\n"),
  }),
  operation({
    name: "shared-paths",
    summary: "Show, replace, or clear a project's shared path globs (exempt from overlap blocking).",
    description: "Read or replace shared path globs for a project. Tasks whose scopes overlap only in shared paths may run concurrently even under overlap-policy wait.",
    input: z.object({
      project: z.string().trim().min(1).max(100).describe("The project id."),
      globs: z.array(z.string().trim().min(1).max(500)).max(MAX_SHARED_PATHS).optional().describe("Shared path globs replacing the current list."),
      clear: z.boolean().optional().describe("Clear all shared path globs."),
    }),
    positionals: ["project"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => {
      if (input.globs === undefined && input.clear !== true) {
        return { projectId: input.project, sharedPaths: engine.sharedPaths(input.project), changed: false };
      }
      if (input.globs !== undefined && input.clear === true) {
        throw new FactoryError("Give shared path globs or clear, not both.");
      }
      return { ...engine.setSharedPaths(input.project, input.clear === true ? [] : input.globs!, by), changed: true };
    },
    format: ({ projectId, sharedPaths, changed }) =>
      sharedPaths.length === 0 ? `${projectId}${changed ? " now" : ""} has no shared paths.` : sharedPaths.join("\n"),
  }),
  operation({
    name: "overlap-policy",
    summary: 'Show or set a project\'s overlap policy ("run" or "wait").',
    description: 'Read or set whether tasks with overlapping scopes run concurrently ("run") or wait for each other ("wait").',
    input: z.object({
      project: z.string().trim().min(1).max(100).describe("The project id."),
      policy: z.enum(["run", "wait"]).optional().describe('Overlap policy: "run" or "wait". Omit to read.'),
    }),
    positionals: ["project", "policy"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => {
      if (input.policy === undefined) return { projectId: input.project, overlapPolicy: engine.overlapPolicy(input.project), changed: false };
      return { ...engine.setOverlapPolicy(input.project, input.policy, by), changed: true };
    },
    format: ({ projectId, overlapPolicy, changed }) =>
      overlapPolicy === "run"
        ? `${projectId}${changed ? " now" : ""} runs tasks whose scopes overlap together (run).`
        : `${projectId}${changed ? " now" : ""} makes a task wait while an in-flight task overlaps its scope (wait).`,
  }),
  operation({
    name: "providers",
    summary: "List the model providers and their models.",
    description: "List the providers and models the Factory can run workers and reviewers on.",
    input: z.object({}),
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: false,
    execute: (_input, _by, { host }) => host.providers.list(),
    format: (providers) => (providers.length === 0 ? "No providers." : providers.map((provider) => `${provider.providerId}: ${provider.models.map((model) => model.id).join(", ")}`).join("\n")),
  }),
];
