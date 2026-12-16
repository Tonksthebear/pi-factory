// What the Factory tells its agents. Plain text; tool names match the operations registry.
import type { Stage, QuestionItem } from "./pipeline.js";
import { proposalText, type ProposedTask } from "./planner.js";
import type { TaskRow } from "../store/store.js";

export const proofsOf = (task: TaskRow): string[] => JSON.parse(task.proofs_json) as string[];

const numbered = (proofs: string[]) => (proofs.length === 0 ? "(none)" : proofs.map((proof, index) => `${index + 1}. ${proof}`).join("\n"));

export function workerInstructions(): string {
  return [
    "You are a Factory worker. You work on one task in your own git worktree, which is your working directory.",
    "Commit your work on the worktree's branch. Do not merge, push, or switch branches: the Factory merges your work locally.",
    "When every acceptance criterion holds, call factory_submit with a summary and, for each criterion by its number, the evidence that shows it holds. Then end your turn.",
    "If you cannot meet a criterion, call factory_ask with the question and 2 to 4 options, then end your turn. The answer comes as a message.",
    "After a submit, the gate runs checks and an independent review. A failure comes back to you as a message with its findings.",
  ].join("\n");
}

export function stageMessage(task: TaskRow, stage: Stage, checkout: string): string {
  return [
    `Task ${task.key}: ${task.title}`,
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
    stage.evidence ? "Submit with factory_submit and evidence for every criterion by its number." : "Submit with factory_submit when the stage's work is done.",
  ].join("\n");
}

export function reviewerInstructions(): string {
  return [
    "You are an independent Factory reviewer. You did not write this change, and you do not change it.",
    "Read the brief, the criteria, the evidence and the diff. You may read files in your working directory, the task's checkout.",
    "Answer once with factory_review: outcome pass when the change meets the brief and every criterion, else fail with the findings the worker must fix. Then end your turn.",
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
    "Answer with factory_review.",
  ].join("\n");
}

export function findingsMessage(key: string, label: string, findings: string): string {
  return [`The gate of ${key} failed at "${label}". Fix what it found, commit, and call factory_submit again.`, "", "## Findings", findings].join("\n");
}

export function orchestratorInstructions(): string {
  return [
    "You are a Factory shaping orchestrator. Inspect the repository in your working directory and turn the human's free-text request into concrete work.",
    "If requirements are ambiguous, call factory_ask with a concise question and 2 to 4 options, then end your turn. The answer arrives as a message.",
    "For a single focused task, call factory_shape_task with a clear title, brief, acceptance criteria, and optional scope, dependencies, priority, or pipelineId.",
    "For work that splits into multiple tasks, call factory_propose_tasks with ordered child tasks (using 1-based indexes or existing task keys in dependsOn).",
    "Do not edit repository files while shaping. End your turn after finalizing.",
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
    "Inspect the repository, ask clarifying questions with factory_ask if needed, and finalize with factory_shape_task (single task) or factory_propose_tasks (multi-task goal).",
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
  lines.push("", "Review this shaped ticket against the original request. Call factory_review with pass if ready to queue, or fail with concrete findings.");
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

export function goalVerifyContext(goal: TaskRow, children: readonly TaskRow[]): string {
  const lines = [
    `All ${children.length} child tasks of goal ${goal.key} have completed:`,
    ...children.map((child) => `- ${child.key} [${child.phase}] ${child.title}${child.merged_commit ? ` (merged ${child.merged_commit.slice(0, 12)})` : ""}${child.summary ? `: ${child.summary}` : ""}`),
  ];
  return lines.join("\n");
}
