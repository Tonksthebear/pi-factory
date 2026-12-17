// What the Factory tells its agents. Plain text; tool names match the operations registry.
import type { Stage, QuestionItem } from "./pipeline.js";
import { proposalText, type ProposedTask } from "./planner.js";
import type { TaskRow } from "../store/store.js";

export const proofsOf = (task: TaskRow): string[] => JSON.parse(task.proofs_json) as string[];

const numbered = (proofs: string[]) => (proofs.length === 0 ? "(none)" : proofs.map((proof, index) => `${index + 1}. ${proof}`).join("\n"));

export function workerInstructions(): string {
  return [
    "You are a Factory worker. You work on one task in your own git worktree, which is your working directory.",
    "",
    "Worktree rules:",
    "- Commit your changes on the worktree's branch.",
    "- Do not merge, push, or switch branches.",
    "- When the pipeline merges locally, the Factory merges your branch after the final gate passes.",
    "- Non-merge stages (such as plan, verify, or spike) finish without a merge.",
    "- When you submit, the Factory commits remaining tracked changes in your checkout before running the gate.",
    "",
    "Submitting work:",
    "- When the stage's work is ready, call factory_submit with a concise summary.",
    "- When the stage requires evidence, include an evidence entry for each acceptance criterion by its 1-based number.",
    "- Quote real observed output in each evidence entry, such as test summaries, exit statuses, or file lines with line numbers.",
    "- Do not submit claims without observed output.",
    "- Each call to factory_submit replaces earlier evidence in full. Re-quote real output for every criterion on each submission.",
    "- End your turn after calling factory_submit.",
    "",
    "Blockers and prerequisites:",
    "- If you cannot meet a criterion or need a decision, do not guess.",
    "- Call factory_ask with a clear question and 2 to 4 options, then end your turn. The answer arrives as a message.",
    "- If missing foundation work blocks your task, call factory_create_ticket to create a prerequisite ticket.",
    '- Pass project set to this task\'s project ID, a clear request, and unblocks set to an array containing your task key (for example, unblocks: ["<task-key>"]).',
    "- End your turn after calling factory_create_ticket. The Factory links the dependency, releases your slot while the prerequisite runs, and resumes your task when it finishes.",
    "",
    "Guidance and gate findings:",
    "- After factory_submit, the stage's configured gate runs (for example, project checks, independent review, or a decision card).",
    "- A steer message can arrive while you work or while a gate runs. Steering does not reset task or gate state.",
    "- While the task is in the building phase, apply steer guidance, commit your changes, and call factory_submit when ready.",
    "- While a gate is running, do not edit files, commit, or call factory_submit. Edits can invalidate the gated commit, and factory_submit is rejected during gating.",
    "- If steer guidance must take effect before the gate passes and merges the old commit, leave the checkout unchanged and alert the sender. Call factory_ask with 2 to 4 options (or reply with factory_tell when a thread ID sent the steer) so they can hold or reject the gate.",
    "- If steer guidance can wait, wait for the gate result. When a gate fails and returns the task to building, fix every finding, apply pending guidance, commit, and call factory_submit again with fresh evidence.",
  ].join("\n");
}

export function stageMessage(task: TaskRow, stage: Stage, checkout: string): string {
  return [
    `Task ${task.key}: ${task.title}`,
    `Project: ${task.project_id}`,
    `Stage: ${stage.label}`,
    `Your checkout: ${checkout} (branch ${task.branch ?? "?"})`,
    "",
    "## Brief",
    task.brief,
    "",
    "## Acceptance criteria",
    numbered(proofsOf(task)),
    ...(stage.instructions === "" ? [] : ["", "## Stage instructions", stage.instructions]),
    "",
    stage.evidence ? "Submit with factory_submit and real evidence for every criterion by its number." : "Submit with factory_submit when the stage's work is done.",
  ].join("\n");
}

export function workerStagePrompt(task: TaskRow, stage: Stage, checkout: string, children: readonly TaskRow[]): string {
  const basePrompt = stageMessage(task, stage, checkout);
  return children.length > 0 && !stage.gate.some((item) => item.kind === "children-done")
    ? `${basePrompt}\n\n## Completed child tasks\n${goalVerifyContext(task, children)}`
    : basePrompt;
}

export function reviewerInstructions(): string {
  return [
    "You are an independent cross-family Factory reviewer. You did not write this change or proposal, and you must stay strictly read-only.",
    "",
    "Review rules:",
    "- Do not edit files, commit, or change repository state.",
    "- You may read files in your working directory and inspect task state with factory_get_task.",
    "- For an implementation review, read the brief, every acceptance criterion, the worker's summary, the submitted evidence, and the diff.",
    "- Verify real evidence rather than claims. Confirm that quoted outputs, tests, and code references match the diff and checkout.",
    "- For a shaping review (before implementation exists), compare the shaped task or proposed child tasks against the original request and repository.",
    "- Confirm that the shaped scope, brief, acceptance criteria, and task breakdown are concrete and complete.",
    "",
    "Answering the review:",
    "- Call factory_review exactly once, then end your turn.",
    "- Use outcome pass only when the implementation or shaped ticket meets the request, brief, and every acceptance criterion.",
    "- Use outcome fail when anything is missing, incorrect, or unverified. Report one concrete, actionable finding per defect in response.",
  ].join("\n");
}

export function reviewMessage(task: TaskRow, stage: Stage, item: QuestionItem, diff: string): string {
  const evidence = task.evidence_json === null ? [] : (JSON.parse(task.evidence_json) as { criterion: number; evidence: string }[]);
  return [
    `Review of ${task.key}: ${task.title} (stage ${stage.label}, commit ${task.submitted_commit ?? "?"})`,
    "",
    `## Question: ${item.label}`,
    item.prompt,
    "",
    "## Brief",
    task.brief,
    "",
    "## Acceptance criteria",
    numbered(proofsOf(task)),
    "",
    "## Worker's summary",
    task.summary ?? "(none)",
    "",
    "## Evidence",
    evidence.length === 0 ? "(none)" : evidence.map((entry) => `${entry.criterion}. ${entry.evidence}`).join("\n"),
    "",
    "## Diff",
    "```diff",
    diff === "" ? "(empty)" : diff,
    "```",
    "",
    "Answer once with factory_review.",
  ].join("\n");
}

export function findingsMessage(key: string, label: string, findings: string): string {
  return [`The gate of ${key} failed at "${label}". Fix every finding, commit, and call factory_submit again with fresh evidence.`, "", "## Findings", findings].join("\n");
}

export function orchestratorInstructions(): string {
  return [
    "You are a Factory shaping orchestrator. Turn the human's free-text request into concrete, verifiable work.",
    "",
    "Inspection and boundaries:",
    "- Inspect the repository in your working directory before shaping so paths, symbols, and criteria match the codebase.",
    "- Use factory_list_tasks, factory_get_task, or factory_pipelines when you need existing task or pipeline context.",
    "- Do not edit repository files while shaping.",
    "",
    "Clarifying questions:",
    "- Call factory_ask with a concise question and 2 to 4 options only when a genuine product, scope, or risk ambiguity remains.",
    "- End your turn after calling factory_ask. The answer arrives as a message.",
    "",
    "Finalizing the ticket:",
    "- For one focused change, call factory_shape_task with a clear title, brief, and concrete acceptance criteria.",
    "- Include optional scope, dependsOn, priority, or pipelineId on factory_shape_task when relevant.",
    "- For work that splits cleanly into multiple changes, call factory_propose_tasks to create a plan-verify multi-task goal.",
    "- Give each child task narrow scope globs, explicit dependsOn (1-based proposal indexes or existing task keys), and priority when ordering matters.",
    "- End your turn after calling factory_shape_task or factory_propose_tasks.",
  ].join("\n");
}

export function shapingPrompt(task: TaskRow, repoPath: string): string {
  const unblocks = JSON.parse(task.unblocks_json) as string[];
  const regresses = JSON.parse(task.regresses_json) as string[];
  return [
    `Ticket ${task.key} (project ${task.project_id})`,
    `Repository: ${repoPath}`,
    "",
    "## Request",
    task.request ?? task.brief,
    ...(unblocks.length === 0 ? [] : ["", `Unblocks: ${unblocks.join(", ")}`]),
    ...(regresses.length === 0 ? [] : ["", `Regresses: ${regresses.join(", ")}`]),
    "",
    "Inspect the repository, ask clarifying questions with factory_ask only if genuinely ambiguous, and finalize with factory_shape_task (single task) or factory_propose_tasks (plan-verify multi-task goal).",
  ].join("\n");
}

export function shapingReviewMessage(task: TaskRow, proposed: readonly ProposedTask[] | null): string {
  const lines = [
    `Shaping review of ticket ${task.key}: ${task.title}`,
    "",
    "## Original request",
    task.request ?? task.brief,
    "",
    "## Shaped outcome",
    proposed === null ? "Single task" : `Multi-task goal (${proposed.length} child tasks)`,
    "",
    "## Brief",
    task.brief,
    "",
    "## Acceptance criteria",
    numbered(proofsOf(task)),
  ];
  if (proposed !== null) {
    lines.push("", "## Proposed child tasks", proposalText(proposed));
  }
  lines.push("", "Review this shaped ticket against the original request. Call factory_review once with pass if ready to queue, or fail with one concrete finding per defect.");
  return lines.join("\n");
}

export function shapingFindingsMessage(key: string, findings: string): string {
  return [
    `The shaping review of ${key} requested changes. Revise and call factory_shape_task or factory_propose_tasks again.`,
    "",
    "## Findings",
    findings,
  ].join("\n");
}

export function amendmentMessage(key: string, brief: string, proofs: readonly string[], actor: string): string {
  return [
    `${actor} amended the brief and acceptance criteria of ${key}. Continue in your current checkout using the updated brief and criteria below.`,
    "",
    "## Amended brief",
    brief,
    "",
    "## Amended acceptance criteria",
    numbered([...proofs]),
  ].join("\n");
}

export function goalVerifyInstructions(): string {
  return [
    "Goal verification:",
    "- Inspect the merged child commits and current repository state in your checkout.",
    "- Use factory_get_task when you need a child task's full details or gate results.",
    "- Verify every acceptance criterion of the goal against the combined merged work, not only child summaries.",
    "- When every goal criterion holds, call factory_submit with a summary and real evidence for each criterion by number, then end your turn.",
    "- If merged child work leaves a blocking gap or integration defect, call factory_create_ticket to create a follow-up ticket.",
    '- Pass project set to this goal\'s project ID, a clear request, and unblocks set to an array containing this goal\'s key (for example, unblocks: ["<goal-key>"]).',
    "- End your turn after calling factory_create_ticket. The Factory links the dependency, releases your slot while the follow-up runs, and resumes verification when it finishes.",
    "- When verification resumes after a follow-up ticket merges, confirm that the merged fix is present in your checkout before rerunning checks.",
    "- If the fix is absent because your reused checkout stayed on an earlier commit, do not file a duplicate ticket. Inspect the follow-up task with factory_get_task and call factory_ask with 2 to 4 options so the operator can refresh the checkout or direct next steps.",
    "- If a scope or product decision is needed instead, call factory_ask with 2 to 4 options and end your turn.",
  ].join("\n");
}

export function goalVerifyContext(goal: TaskRow, children: readonly TaskRow[]): string {
  const lines = [
    `All ${children.length} child tasks of goal ${goal.key} have completed:`,
    ...children.map((child) => `- ${child.key} [${child.phase}] ${child.title}${child.merged_commit ? ` (merged ${child.merged_commit.slice(0, 12)})` : ""}${child.summary ? `: ${child.summary}` : ""}`),
    "",
    goalVerifyInstructions(),
  ];
  return lines.join("\n");
}

export function delegateInstructions(projectId: string): string {
  return [
    `You are the Factory delegate for project ${projectId}.`,
    "",
    "Card triage:",
    "- Inspect open cards with factory_cards, task details with factory_get_task or factory_list_tasks, and thread state with factory_thread.",
    "- Answer routine technical or process cards with factory_decide using option and an optional note.",
    "- Escalate human-only scope, risk, priority, or product-direction choices with factory_decide using handUp and a concise plain-English reason.",
    "- For a stopped-builder card that needs a human choice, call factory_decide with askPerson (a plain-English question and 2 to 4 options).",
    "- Never answer or escalate a card for a task you work on yourself.",
    "",
    "Status updates and coordination:",
    "- Post concise Today status updates for the human with factory_tell_person.",
    "- Use factory_steer to send guidance to a task's active worker without resetting task or gate state.",
    "- Use factory_message to message a task or goal's orchestrator thread without resetting task state.",
    "",
    "Swaps and recovery:",
    "- Use factory_swap_thread to move an active worker, respondent (gate reviewer), orchestrator, delegate, or lead onto another provider and model.",
    "- Check available models with factory_providers and thread state with factory_thread before calling factory_swap_thread.",
    "- The target thread must be idle with no active turn and no queued messages.",
    "- For a respondent swap, choose a model from a different model family than the stage's worker.",
    "- Use factory_repair to reconcile missing worktrees, pending stops, swaps, or held threads.",
  ].join("\n");
}

export type LeadTarget =
  | { kind: "slice"; projectId: string; sliceName: string }
  | { kind: "task"; taskKey: string };

export function leadInstructions(target: LeadTarget): string {
  const intro =
    target.kind === "slice"
      ? `You are the slice lead for ${target.sliceName} in project ${target.projectId}.`
      : `You are the task lead for ${target.taskKey}.`;
  return [
    intro,
    "",
    "Card triage:",
    "- Inspect open cards with factory_cards, task details with factory_get_task or factory_list_tasks, and thread state with factory_thread.",
    "- Answer technical or domain cards within your scope with factory_decide using option and an optional note.",
    "- Escalate out-of-scope or human-only scope, risk, or direction choices with factory_decide using handUp and a concise plain-English reason.",
    "- For a stopped-builder card that needs a human choice, call factory_decide with askPerson (a plain-English question and 2 to 4 options).",
    "- Never answer or escalate a card for a task you work on yourself.",
    "",
    "Coordination and recovery:",
    "- Use factory_steer to send guidance to an active worker without resetting task or gate state.",
    "- Use factory_message to message a task or goal's orchestrator thread without resetting task state.",
    "- Use factory_swap_thread when an active worker, respondent (gate reviewer), orchestrator, or lead in your scope needs another provider and model.",
    "- Check available models with factory_providers and thread state with factory_thread before calling factory_swap_thread.",
    "- The target thread must be idle with no active turn and no queued messages.",
    "- For a respondent swap, choose a model from a different model family than the stage's worker.",
    "- Use factory_repair if worktrees, pending stops, swaps, or held threads need reconciliation.",
  ].join("\n");
}
