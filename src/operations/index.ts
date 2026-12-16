// Every Factory operation, defined once (src/operations/registry.ts makes the tools and the commands).
import { z } from "zod";
import { cardHolderLabel, SLICE_LIMITS, type SliceView } from "../engine/delegation.js";
import type { TaskDetail } from "../engine/engine.js";
import { describePipeline } from "../engine/pipeline.js";
import { proposalSchema } from "../engine/planner.js";
import { PRIORITY_MAX, PRIORITY_MIN } from "../engine/priority.js";
import { describeAgent, PERMISSION_MODES, REASONING_LEVELS, roleId } from "../engine/role-agents.js";
import { formatSwapThreadResult, SWAP_ROLES } from "../engine/role-swap.js";
import { MAX_BASE_BRANCH, MAX_PROTECTED_PATHS, MAX_SHARED_PATHS } from "../engine/settings.js";
import { formatWatchLine } from "../engine/watches.js";
import { FactoryError } from "../errors.js";
import { TASK_PHASES } from "../store/migrations.js";
import type { CardRow, TaskRow } from "../store/store.js";
import { operation, type AnyOperation } from "./registry.js";
import { formatThreadTranscript } from "./thread.js";

const key = z.string().min(1).max(40).describe("The task's key, for example PIF-1.");

const taskLine = (task: TaskRow) => {
  const flags: string[] = [];
  if (task.paused === 1) flags.push("paused");
  if (task.pipeline_id !== null) flags.push(task.pipeline_id);
  if (task.priority !== 0) flags.push(`priority ${task.priority > 0 ? `+${task.priority}` : task.priority}`);
  const meta = flags.length === 0 ? "" : ` · ${flags.join(" · ")}`;
  return `${task.key} [${task.phase}] ${task.title}${meta}${task.worker_thread_id === null ? "" : ` (worker ${task.worker_thread_id})`}`;
};
const cardLine = (card: CardRow) => {
  const holder = card.status === "open" ? ` · holder: ${cardHolderLabel(card)}` : "";
  const escalated = card.hand_up_reason ? ` · escalated: ${card.hand_up_reason}` : "";
  const options = (JSON.parse(card.options_json) as { id: string; label: string }[]).map((option) => `${option.id}=${option.label}`).join(", ");
  return `${card.id} [${card.status}${holder}${escalated}] ${card.task_key}: ${card.question} (${options})`;
};
const sliceLine = (slice: SliceView) => {
  const rules = [
    ...(slice.scope.length === 0 ? [] : [`scope: ${slice.scope.join(", ")}`]),
    ...(slice.labels.length === 0 ? [] : [`labels: ${slice.labels.join(", ")}`]),
  ].join("; ");
  return `- ${slice.name}: ${slice.leadThreadId === null ? "no lead" : `lead ${slice.leadThreadId}`}${rules === "" ? "" : ` (${rules})`}`;
};

function detailText(detail: TaskDetail): string {
  const { task } = detail;
  const lines = [
    taskLine(task),
    `Pipeline: ${task.pipeline_id ?? detail.pipeline.id ?? "inline"}`,
    `Stage ${task.stage_index + 1}/${detail.pipeline.stages.length}: ${detail.stage.label}, round ${task.round}`,
  ];
  if (task.parent_key !== null) lines.push(`Parent goal: ${task.parent_key}`);
  const deps = JSON.parse(task.depends_on_json) as string[];
  if (deps.length > 0) lines.push(`Depends on: ${deps.join(", ")}`);
  if (task.request !== null) lines.push(`Request: ${task.request}`);
  if (detail.reworkLinks.length > 0) lines.push(`Regresses: ${detail.reworkLinks.map((r) => r.regresses_key).join(", ")}`);
  if (detail.regressions.length > 0) lines.push(`Rework tickets: ${detail.regressions.map((r) => r.task_key).join(", ")}`);
  if (task.checkout_path !== null) lines.push(`Checkout: ${task.checkout_path} (${task.branch} from ${task.base_branch})`);
  if (task.merged_commit !== null) lines.push(`Merged at ${task.merged_commit}`);
  if (detail.children.length > 0) {
    lines.push(`Goal children (${detail.children.length}):`);
    for (const child of detail.children) lines.push(`  - ${taskLine(child)}`);
  }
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
      orchestrator: z.string().trim().min(1).max(100).optional().describe("Optional orchestrator/planner thread id for this task."),
      scope: z.array(z.string().trim().min(1).max(500)).max(50).optional().describe("Path globs this task expects to touch."),
      labels: z.array(z.string().trim().min(1).max(100)).max(20).optional().describe("Optional labels used for standing slice matching."),
      exclusive: z.boolean().optional().describe("Whether this task must run alone against overlapping work."),
      dependsOn: z.array(key).max(20).optional().describe("Task keys that must finish before this task starts."),
      priority: z.number().int().min(PRIORITY_MIN).max(PRIORITY_MAX).optional().describe("Scheduling priority (higher starts first)."),
      start: z.boolean().optional().describe("Set false to create in drafting phase until start-task is called."),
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
          ...(input.orchestrator === undefined ? {} : { orchestratorThreadId: input.orchestrator }),
          ...(input.scope === undefined ? {} : { scope: input.scope }),
          ...(input.labels === undefined ? {} : { labels: input.labels }),
          ...(input.exclusive === undefined ? {} : { exclusive: input.exclusive }),
          ...(input.dependsOn === undefined ? {} : { dependsOn: input.dependsOn }),
          ...(input.priority === undefined ? {} : { priority: input.priority }),
          ...(input.start === undefined ? {} : { start: input.start }),
        },
        by,
      ),
    format: (task) => `Created ${task.key}: ${task.title}`,
  }),
  operation({
    name: "create-ticket",
    summary: "Create a free-text ticket in shaping phase and spawn its shaping orchestrator.",
    description: "Create a Factory ticket from a free-text request. The ticket starts in shaping and spawns a shaping orchestrator thread configured via shaping-agents.",
    input: z.object({
      project: z.string().min(1).describe("The project id."),
      request: z.string().trim().min(1).max(20_000).describe("The free-text request to shape."),
      unblocks: z.array(key).max(20).optional().describe("Optional task keys that this ticket unblocks."),
      regresses: z.array(key).max(20).optional().describe("Optional task keys that this ticket regresses."),
      labels: z.array(z.string().trim().min(1).max(100)).max(20).optional().describe("Optional labels for standing slice matching."),
      review: z.boolean().optional().describe("Set true to require cross-family shaping review before queueing."),
    }),
    positionals: ["project", "request"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) =>
      engine.createTicket(
        {
          projectId: input.project,
          request: input.request,
          ...(input.unblocks === undefined ? {} : { unblocks: input.unblocks }),
          ...(input.regresses === undefined ? {} : { regresses: input.regresses }),
          ...(input.labels === undefined ? {} : { labels: input.labels }),
          ...(input.review === undefined ? {} : { review: input.review }),
        },
        by,
      ),
    format: (task) => `Created ticket ${task.key} [shaping]: ${task.title}`,
  }),
  operation({
    name: "shape-task",
    summary: "Finalize a shaping ticket into a single structured task.",
    description: "Shape the active ticket into one structured task with title, brief, acceptance criteria, and optional scope, dependencies, priority, or pipelineId. Triggers shaping review if enabled, else queues the task.",
    input: z.object({
      title: z.string().trim().min(1).max(200),
      brief: z.string().trim().min(1).max(20_000),
      proofs: z.array(z.string().trim().min(1).max(1000)).min(1).max(20),
      scope: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
      exclusive: z.boolean().optional(),
      dependsOn: z.array(key).max(20).optional(),
      priority: z.number().int().min(PRIORITY_MIN).max(PRIORITY_MAX).optional(),
      pipelineId: z.string().trim().min(1).max(100).optional(),
    }),
    roles: ["orchestrator"],
    surfaces: { tool: true, command: { omitted: "Only a shaping ticket's orchestrator thread calls shape-task." } },
    writes: true,
    execute: (input, by, { engine }) =>
      engine.shapeTask(by, {
        title: input.title,
        brief: input.brief,
        proofs: input.proofs,
        ...(input.scope === undefined ? {} : { scope: input.scope }),
        ...(input.exclusive === undefined ? {} : { exclusive: input.exclusive }),
        ...(input.dependsOn === undefined ? {} : { dependsOn: input.dependsOn }),
        ...(input.priority === undefined ? {} : { priority: input.priority }),
        ...(input.pipelineId === undefined ? {} : { pipelineId: input.pipelineId }),
      }),
    format: (res) => (res.review ? `Submitted ${res.key} for shaping review.` : `Shaped ${res.key} into a queued task (${res.phase}).`),
  }),
  operation({
    name: "propose-tasks",
    summary: "Decompose a shaping ticket into a multi-task goal with child tasks.",
    description: "Finalize the active shaping ticket into a multi-task plan-verify goal with ordered child tasks (supporting 1-based proposal indexes or existing task keys in dependsOn). Triggers shaping review if enabled, else creates the goal and child tasks.",
    input: z.object({
      title: z.string().trim().min(1).max(200).optional(),
      brief: z.string().trim().min(1).max(20_000).optional(),
      proofs: z.array(z.string().trim().min(1).max(1000)).min(1).max(20).optional(),
      tasks: proposalSchema,
    }),
    roles: ["orchestrator"],
    surfaces: { tool: true, command: { omitted: "Only a shaping ticket's orchestrator thread calls propose-tasks." } },
    writes: true,
    execute: (input, by, { engine }) =>
      engine.proposeTasks(by, {
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.brief === undefined ? {} : { brief: input.brief }),
        ...(input.proofs === undefined ? {} : { proofs: input.proofs }),
        tasks: input.tasks,
      }),
    format: (res) =>
      res.review
        ? `Submitted goal ${res.key} for shaping review.`
        : `Shaped ${res.key} into a multi-task goal with ${res.childKeys.length} child tasks: ${res.childKeys.join(", ")}.`,
  }),
  operation({
    name: "start-task",
    summary: "Start a drafting task so it enters the queue.",
    description: "Move a drafting Factory task to queued so the scheduler starts it when dependencies, scope, and limits allow.",
    input: z.object({ key }),
    positionals: ["key"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => engine.startTask(input.key, by),
    format: (task) => `Started ${task.key} (${task.phase}).`,
  }),
  operation({
    name: "amend",
    summary: "Update a task's brief or acceptance criteria without resetting unrelated state.",
    description: "Amend the brief and/or acceptance criteria of a drafting, queued, building, or gating task without resetting its stage or checkout. A thread holding the task cannot amend its own brief.",
    input: z.object({
      key,
      brief: z.string().trim().min(1).max(20_000).optional().describe("Replacement brief."),
      proof: z.array(z.string().trim().min(1).max(1000)).min(1).max(20).optional().describe("Replacement acceptance criteria."),
    }),
    positionals: ["key"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) =>
      engine.amend(
        input.key,
        {
          ...(input.brief === undefined ? {} : { brief: input.brief }),
          ...(input.proof === undefined ? {} : { proofs: input.proof }),
        },
        by,
      ),
    format: (task) => `Amended ${task.key} (${task.phase}).`,
  }),
  operation({
    name: "pause",
    summary: "Pause an open task or goal without cancelling it.",
    description: "Pause an open task or goal so it does not claim scheduler slots and its active worker threads are held until resumed.",
    input: z.object({ key }),
    positionals: ["key"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => engine.pause(input.key, by),
    format: (task) => `Paused ${task.key}.`,
  }),
  operation({
    name: "resume",
    summary: "Resume a paused task or goal.",
    description: "Clear the paused state on a task or goal, release any held worker threads, and wake the scheduler.",
    input: z.object({ key }),
    positionals: ["key"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => engine.resume(input.key, by),
    format: (task) => `Resumed ${task.key} (${task.phase}).`,
  }),
  operation({
    name: "priority",
    summary: "Set an open task's scheduling priority (higher starts first).",
    description: `Set an open task's scheduling priority (${PRIORITY_MIN} to ${PRIORITY_MAX}, higher starts first) and reorder the queue immediately.`,
    input: z.object({
      key,
      priority: z.number().int().min(PRIORITY_MIN).max(PRIORITY_MAX).describe("Whole number priority; higher starts first."),
    }),
    positionals: ["key", "priority"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => engine.setPriority(input.key, input.priority, by),
    format: (task) => `Set ${task.key} priority to ${task.priority}.`,
  }),
  operation({
    name: "shaping-agents",
    summary: "Show, set, or clear a project's ticket shaping orchestrator and reviewer agents.",
    description: "Read or update the orchestrator and plan-reviewer agents used to shape and review free-text tickets for a project.",
    input: z.object({
      project: z.string().trim().min(1).max(100).describe("The project id."),
      role: z.enum(["orchestrator", "reviewer"]).optional().describe("Shaping role: orchestrator or reviewer. Omit to view both."),
      provider: z.string().trim().min(1).max(60).optional().describe("Provider id (must be given with model)."),
      model: z.string().trim().min(1).max(80).optional().describe("Model id (must be given with provider)."),
      reasoning: z.enum(REASONING_LEVELS).optional().describe("Optional reasoning level."),
      permission: z.enum(PERMISSION_MODES).optional().describe("Optional permission mode."),
      clear: z.boolean().optional().describe("Clear the override for the given shaping role."),
    }),
    positionals: ["project", "role"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => {
      const sets = input.provider !== undefined || input.model !== undefined || input.reasoning !== undefined || input.permission !== undefined;
      if (input.role === undefined) {
        if (sets || input.clear === true) throw new FactoryError('Name the shaping role ("orchestrator" or "reviewer") to set or clear.');
        return { ...engine.shapingAgents(input.project), changed: false };
      }
      if (!sets && input.clear !== true) {
        return { ...engine.shapingAgents(input.project), changed: false };
      }
      if (input.clear === true) {
        if (sets) throw new FactoryError("Give an agent or clear, not both.");
        return { ...engine.setShapingAgent(input.project, input.role, null, by), changed: true };
      }
      if (input.provider === undefined || input.model === undefined) {
        throw new FactoryError("Give the shaping role's provider and model together.");
      }
      return {
        ...engine.setShapingAgent(
          input.project,
          input.role,
          {
            providerId: input.provider,
            model: input.model,
            ...(input.reasoning === undefined ? {} : { reasoningLevel: input.reasoning }),
            ...(input.permission === undefined ? {} : { permissionMode: input.permission }),
          },
          by,
        ),
        changed: true,
      };
    },
    format: ({ projectId, orchestrator, reviewer, changed }) =>
      [
        `${projectId}${changed ? " now" : ""} shaping agents:`,
        `- orchestrator: ${describeAgent(orchestrator)}`,
        `- reviewer: ${describeAgent(reviewer)}`,
      ].join("\n"),
  }),
  operation({
    name: "list-tasks",
    summary: "List tasks, optionally of one project or phase.",
    description: "List Factory tasks with their phase.",
    input: z.object({ project: z.string().optional(), phase: z.enum(TASK_PHASES).optional() }),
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
    name: "thread",
    summary: "Show a thread's status, recent transcript messages, and active tool state.",
    description: "Read a durable thread's metadata, recent conversation messages, tool calls, and live turn status.",
    input: z.object({
      id: z.string().trim().min(1).max(100).describe("The thread id."),
      limit: z.number().int().min(1).max(500).optional().describe("Maximum recent messages to include (default 50)."),
    }),
    positionals: ["id"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: false,
    execute: (input, by, { engine }) =>
      engine.threadTranscript(input.id, input.limit === undefined ? {} : { limit: input.limit }, by),
    format: formatThreadTranscript,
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
    roles: ["worker", "orchestrator"],
    surfaces: { tool: true, command: { omitted: "A card asks the person on behalf of a worker or shaping orchestrator thread; the person answers cards with decide." } },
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
    summary: "Answer a card with an option, hand it up to the next holder, or ask the person from a stop card.",
    description:
      "Answer an open decision card with an option and optional note, escalate it to the next holder (or human) with handUp and a concise reason, or (for a stopped-builder card) use askPerson with a question and 2 to 4 options for the human. A thread never answers or escalates a card of a task it works on.",
    input: z.object({
      card: z.string().min(1),
      option: z.string().min(1).optional().describe("Option id to choose. Give exactly one of option, handUp, or askPerson."),
      note: z.string().max(4000).optional(),
      handUp: z.string().trim().min(1).max(1000).optional().describe("Escalate this card to the next holder or human with a concise reason."),
      askPerson: z
        .object({
          question: z.string().trim().min(1).max(2000),
          options: z.array(z.object({ id: z.string().regex(/^[a-z0-9_-]{1,20}$/), label: z.string().trim().min(1).max(200) })).min(2).max(4),
        })
        .optional()
        .describe("For a stopped-builder card only: close it and open a human-facing choice card whose answer goes to the builder."),
    }),
    positionals: ["card", "option"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) =>
      engine.decide(
        input.card,
        {
          ...(input.option === undefined ? {} : { option: input.option }),
          ...(input.note === undefined ? {} : { note: input.note }),
          ...(input.handUp === undefined ? {} : { handUp: input.handUp }),
          ...(input.askPerson === undefined ? {} : { askPerson: input.askPerson }),
        },
        by,
      ),
    format: (card) => {
      if (card.status === "answered") return `Answered ${card.id}: ${card.answer}`;
      if (card.holder_kind === "human" && card.hand_up_reason?.startsWith("Escalated by ")) {
        return `Asked the person (card ${card.id}): ${card.question}`;
      }
      return `Handed up ${card.id} to ${cardHolderLabel(card)}${card.hand_up_reason ? `: ${card.hand_up_reason}` : ""}`;
    },
  }),
  operation({
    name: "steer",
    summary: "Send guidance to a task's active worker without resetting task or gate state.",
    description: "Deliver durable guidance to a task's active worker thread via pi.inbox without resetting task phase, stage, or active gate state.",
    input: z.object({
      key,
      text: z.string().trim().min(1).max(8000).describe("Guidance to send to the active worker."),
      thread: z.string().trim().min(1).max(100).optional().describe("Optional expected active worker thread id."),
    }),
    positionals: ["key", "text"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => engine.steer(input.key, input.text, by, input.thread),
    format: (res) => `Steered ${res.key} (worker ${res.threadId}); task remains ${res.phase}.`,
  }),
  operation({
    name: "message",
    summary: "Send a message to a task or goal's orchestrator thread without resetting task state.",
    description: "Deliver a durable message to a task or goal's orchestrator thread via pi.inbox without resetting task phase or active gate state.",
    input: z.object({
      key,
      text: z.string().trim().min(1).max(8000).describe("Message to send to the orchestrator thread."),
      thread: z.string().trim().min(1).max(100).optional().describe("Optional expected active orchestrator thread id."),
    }),
    positionals: ["key", "text"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => engine.message(input.key, input.text, by, input.thread),
    format: (res) => `Messaged ${res.key} orchestrator (${res.threadId}); task remains ${res.phase}.`,
  }),
  operation({
    name: "tell",
    summary: "Send a direct attributed message to another thread in the same Factory daemon.",
    description: "Deliver a direct thread-to-thread message with sender attribution via pi.inbox and record it in the Factory event log.",
    input: z.object({
      thread: z.string().trim().min(1).max(100).describe("Target thread id."),
      text: z.string().trim().min(1).max(8000).describe("Message body."),
    }),
    positionals: ["thread", "text"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => engine.tell(input.thread, input.text, by),
    format: (res) => `Queued tell for thread ${res.threadId} (from ${res.from}).`,
  }),
  operation({
    name: "watch",
    summary: "Subscribe a thread to task, project, or pipeline Factory events.",
    description: "Persist an event watch subscription by task, project, or pipeline. Matching events are delivered durably to subscribed agent threads via pi.inbox and to active Pi sessions via pi.sendMessage().",
    input: z.object({
      task: key.optional().describe("Task key to watch."),
      project: z.string().trim().min(1).max(100).optional().describe("Project id to watch (or scope a pipeline watch to)."),
      pipeline: z.string().trim().min(1).max(100).optional().describe("Pipeline id to watch."),
      kinds: z.array(z.string().trim().min(1).max(60)).max(30).optional().describe("Optional event kinds to filter on; omit for all kinds."),
      mode: z.enum(["queue", "steer"]).optional().describe("Delivery mode: queue (default) or steer."),
      until: z.enum(["task-end", "never"]).optional().describe("Lifetime: task-end (default for tasks) or never."),
      thread: z.string().trim().min(1).max(100).optional().describe("Target thread id (defaults to calling thread for agent tool calls)."),
    }),
    positionals: ["task"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) =>
      engine.watch(
        {
          ...(input.task === undefined ? {} : { task: input.task }),
          ...(input.project === undefined ? {} : { project: input.project }),
          ...(input.pipeline === undefined ? {} : { pipeline: input.pipeline }),
          ...(input.kinds === undefined ? {} : { kinds: input.kinds }),
          ...(input.mode === undefined ? {} : { mode: input.mode }),
          ...(input.until === undefined ? {} : { until: input.until }),
          ...(input.thread === undefined ? {} : { thread: input.thread }),
        },
        by,
      ),
    format: (w) => `Watching (${w.id}): ${formatWatchLine(w)}. Events after ${w.cursor} will be delivered.`,
  }),
  operation({
    name: "unwatch",
    summary: "Remove one watch by id, or matching watches for a task or thread.",
    description: "Remove persisted watch subscriptions by id, task, or thread. A project delegate's role watch ends only when the delegate steps down via delegate.",
    input: z.object({
      id: z.string().trim().min(1).max(60).optional().describe("Watch id to remove."),
      task: key.optional().describe("Remove watches targeting this task."),
      thread: z.string().trim().min(1).max(100).optional().describe("Remove watches belonging to this thread."),
    }),
    positionals: ["id"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) =>
      engine.unwatch(
        {
          ...(input.id === undefined ? {} : { id: input.id }),
          ...(input.task === undefined ? {} : { task: input.task }),
          ...(input.thread === undefined ? {} : { thread: input.thread }),
        },
        by,
      ),
    format: (ids) => `Stopped watches: ${ids.join(", ")}.`,
  }),
  operation({
    name: "watches",
    summary: "List persisted event watches, all or for one thread.",
    description: "List persisted Factory watch subscriptions with their id, scope, filter kinds, mode, lifetime, and subscriber thread.",
    input: z.object({
      thread: z.string().trim().min(1).max(100).optional().describe("Filter watches to this thread id."),
    }),
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: false,
    execute: (input, by, { engine }) => engine.watches(input.thread === undefined ? {} : { thread: input.thread }, by),
    format: (list) => (list.length === 0 ? "No watches." : list.map(formatWatchLine).join("\n")),
  }),
  operation({
    name: "events",
    summary: "Read Factory events since a cursor, oldest first.",
    description: "Read Factory events from the append-only event log since an event id cursor, optionally filtered by task or project. Returns the events and the next cursor.",
    input: z.object({
      since: z.number().int().min(0).optional().describe("Event id cursor from a previous call."),
      task: key.optional().describe("Filter events to this task key."),
      project: z.string().trim().min(1).max(100).optional().describe("Filter events to this project id."),
      limit: z.number().int().min(1).max(200).optional().describe("Maximum number of events to return (default 100)."),
    }),
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: false,
    execute: (input, by, { engine }) =>
      engine.events(
        {
          ...(input.since === undefined ? {} : { since: input.since }),
          ...(input.task === undefined ? {} : { task: input.task }),
          ...(input.project === undefined ? {} : { project: input.project }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        },
        by,
      ),
    format: ({ events, cursor }) =>
      [
        ...(events.length === 0
          ? ["No events."]
          : events.map((ev) => `${ev.id} ${ev.task_key ?? "-"} [${ev.kind}] (${ev.actor}): ${ev.body.split("\n")[0]!.slice(0, 200)}`)),
        `cursor: ${cursor}`,
      ].join("\n"),
  }),
  operation({
    name: "delegate",
    summary: 'Show, set, or clear a project\'s delegate thread ("none" clears).',
    description: 'Read or set the project delegate thread that holds escalated cards before the human. Pass "none" to clear the delegate and escalate held cards to the human.',
    input: z.object({
      project: z.string().trim().min(1).max(100).describe("The project id."),
      thread: z.string().trim().min(1).max(100).optional().describe('Delegate thread id, or "none" to clear. Omit to read.'),
    }),
    positionals: ["project", "thread"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => {
      if (input.thread === undefined) {
        return { projectId: input.project, delegate: engine.projectDelegate(input.project), changed: false };
      }
      return engine.setProjectDelegate(input.project, input.thread === "none" ? null : input.thread, by);
    },
    format: ({ projectId, delegate, changed }) =>
      delegate === null
        ? `${projectId}${changed ? " now" : ""} has no project delegate.`
        : `${projectId}${changed ? " now" : ""} has project delegate ${delegate.thread_id}.`,
  }),
  operation({
    name: "tell-person",
    summary: "Read or update a project's Today status note for the human.",
    description: "Read the latest Today status note for a project when text is omitted, or replace it when text is provided. Agent callers must be the project's current delegate.",
    input: z.object({
      project: z.string().trim().min(1).max(100).describe("The project id."),
      text: z.string().trim().min(1).max(1000).optional().describe("Today status note text. Omit to read the latest note."),
    }),
    positionals: ["project", "text"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => {
      if (input.text === undefined) {
        return { project: input.project, note: engine.personNote(input.project), changed: false };
      }
      return engine.tellPerson(input.project, input.text, by);
    },
    format: ({ project, note, changed }) =>
      note === null
        ? `${project} has no Today status note.`
        : `${changed ? "Updated" : "Latest"} Today note for ${project} (${note.author_label}): ${note.body}`,
  }),
  operation({
    name: "lead",
    summary: 'Show, set, or clear a task or goal\'s lead thread ("none" clears).',
    description: 'Read or set a task or goal\'s lead thread. Open cards route to the task lead after the orchestrator and before the slice lead. Pass "none" to clear.',
    input: z.object({
      key,
      thread: z.string().trim().min(1).max(100).optional().describe('Lead thread id, or "none" to clear. Omit to read.'),
    }),
    positionals: ["key", "thread"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => {
      if (input.thread === undefined) {
        return { ...engine.taskLead(input.key), changed: false };
      }
      return { ...engine.setTaskLead(input.key, input.thread === "none" ? null : input.thread, by), inheritedFrom: null };
    },
    format: ({ key: taskKey, leadThreadId, inheritedFrom, changed }) =>
      leadThreadId === null
        ? `${taskKey}${changed ? " now" : ""} has no lead.`
        : `${taskKey}${changed ? " now" : ""} is led by ${leadThreadId}${inheritedFrom ? ` (inherited from ${inheritedFrom})` : ""}.`,
  }),
  operation({
    name: "slice",
    summary: "List a project's standing slices, create one, or hand one over to another lead.",
    description:
      'Manage standing project slices with their own lead threads and match rules (scope globs and/or labels). Actions: list (default), create, or hand-over (lead "none" clears).',
    input: z.object({
      project: z.string().trim().min(1).max(100).describe("The project id."),
      action: z.enum(["list", "create", "hand-over"]).optional().describe("list (default), create, or hand-over."),
      name: z.string().trim().min(1).max(SLICE_LIMITS.name).optional().describe("Slice name (for create or hand-over)."),
      lead: z.string().trim().min(1).max(100).optional().describe('Lead thread id (or "none" for hand-over).'),
      scope: z.array(z.string().trim().min(1).max(SLICE_LIMITS.glob)).max(SLICE_LIMITS.globs).optional().describe("Path globs matched against task scopes."),
      labels: z.array(z.string().trim().min(1).max(SLICE_LIMITS.label)).max(SLICE_LIMITS.labels).optional().describe("Labels matched against task labels."),
    }),
    positionals: ["project", "action", "name", "lead"],
    roles: ["any"],
    surfaces: { tool: true, command: true },
    writes: true,
    execute: (input, by, { engine }) => {
      const action = input.action ?? "list";
      if (action === "list") return { action, slices: engine.slices(input.project), slice: null as SliceView | null, changed: false };
      if (input.name === undefined) throw new FactoryError(`Name the slice to ${action === "create" ? "create" : "hand over"}.`);
      if (input.lead === undefined) throw new FactoryError(action === "create" ? "Name the slice's lead thread." : 'Name the new lead thread, or "none".');
      if (action === "create") {
        const created = engine.createSlice(
          input.project,
          {
            name: input.name,
            leadThreadId: input.lead,
            ...(input.scope === undefined ? {} : { scope: input.scope }),
            ...(input.labels === undefined ? {} : { labels: input.labels }),
          },
          by,
        );
        return { action, slices: engine.slices(input.project), slice: created, changed: true };
      }
      const handed = engine.handOverSlice(input.project, input.name, input.lead === "none" ? null : input.lead, by);
      return { action, slices: engine.slices(input.project), slice: handed.slice, changed: handed.changed };
    },
    format: ({ action, slices, slice: one, changed }) => {
      if (action === "list" || one === null) {
        return slices.length === 0 ? "No slices." : slices.map(sliceLine).join("\n");
      }
      if (action === "create") return `Created slice ${one.name}.\n${sliceLine(one)}`;
      return `${changed ? "Updated" : "Unchanged"} slice ${one.name}.\n${sliceLine(one)}`;
    },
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
