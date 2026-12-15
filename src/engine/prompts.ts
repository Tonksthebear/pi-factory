// What the Factory tells its agents. Plain text; tool names match the operations registry.
import type { Stage, QuestionItem } from "./pipeline.js";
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
