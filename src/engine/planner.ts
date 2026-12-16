// A planner or shaping orchestrator's multi-task proposal: validates child task dependencies (1-based proposal
// indexes or existing task keys), cycles, scope globs, and pipelines, and computes topological creation order.
import { z } from "zod";
import type { TaskPhase } from "../store/migrations.js";
import { PRIORITY_MAX, PRIORITY_MIN } from "./priority.js";
import { dependencyCycle, leavesRepository, normalizeGlob } from "./scheduler.js";

const text = (max: number) => z.string().trim().min(1).max(max);
const taskKeyInput = z.string().trim().min(1).max(40);

export const proposedTaskSchema = z.object({
  title: text(200),
  brief: text(8000),
  proofs: z.array(text(500)).min(1).max(20),
  dependsOn: z.array(z.union([z.number().int().min(1), taskKeyInput])).max(20).optional(),
  scope: z.array(text(500)).max(50).optional(),
  exclusive: z.boolean().optional(),
  priority: z.number().int().min(PRIORITY_MIN).max(PRIORITY_MAX).optional(),
  pipelineId: text(100).optional(),
});
export type ProposedTask = z.infer<typeof proposedTaskSchema>;

export const PROPOSAL_LIMIT = 30;
export const proposalSchema = z.array(proposedTaskSchema).min(1).max(PROPOSAL_LIMIT);

export interface KnownTask {
  key: string;
  projectId: string;
  dependsOn: readonly string[];
  parentKey?: string | null;
  phase?: TaskPhase;
}

const placeholder = (index: number) => `#${index + 1}`;

/** Check that every proposed task's optional pipelineId exists in the library. */
export function pipelineProblem(tasks: readonly ProposedTask[], pipelineById: (id: string) => unknown): string | null {
  for (const [index, task] of tasks.entries()) {
    if (task.pipelineId !== undefined && pipelineById(task.pipelineId) === null) {
      return `Task ${index + 1} (${task.title}): There is no pipeline ${task.pipelineId}.`;
    }
  }
  return null;
}

/** Check proposed tasks for missing dependencies, cross-project dependencies, out-of-repo scopes, and cycles. */
export function proposalProblem(
  tasks: readonly ProposedTask[],
  projectId: string,
  known: readonly KnownTask[],
  parentKey: string | null = null,
): string | null {
  for (const [index, task] of tasks.entries()) {
    const name = `Task ${index + 1} (${task.title})`;
    for (const dependency of task.dependsOn ?? []) {
      if (typeof dependency === "number") {
        if (dependency > tasks.length) {
          return `${name} depends on task ${dependency}, but the proposal has ${tasks.length} ${tasks.length === 1 ? "task" : "tasks"}.`;
        }
        if (dependency === index + 1) return `${name} depends on itself.`;
        continue;
      }
      const existing = known.find((candidate) => candidate.key === dependency);
      if (existing === undefined) return `${name} depends on ${dependency}, which is not a task.`;
      if (existing.projectId !== projectId) {
        return `${name} depends on ${existing.key}, which is in another project. A task depends only on tasks in its own project.`;
      }
    }
    const outside = (task.scope ?? []).find(leavesRepository);
    if (outside !== undefined) {
      return `${name}: the scope glob ${outside} leaves the repository. Write paths from the repository root.`;
    }
  }
  const proposed = tasks.map((task, index) => ({
    key: placeholder(index),
    dependsOn: dependencyKeys(task, (number) => placeholder(number - 1)),
    parentKey,
  }));
  const cycle = dependencyCycle([...known, ...proposed], proposed.map((task) => task.key));
  if (cycle !== null) return `The dependencies make a cycle: ${cycle.join(" -> ")}.`;
  return null;
}

/** Resolve a proposed task's dependencies to unique task keys. */
export function dependencyKeys(task: ProposedTask, keyOf: (number: number) => string): string[] {
  return [...new Set((task.dependsOn ?? []).map((dependency) => (typeof dependency === "number" ? keyOf(dependency) : dependency)))];
}

/** Normalized scope globs for a proposed task. */
export function scopeOf(task: ProposedTask): string[] {
  return (task.scope ?? []).map((glob) => glob.trim()).filter((glob) => glob !== "").map(normalizeGlob);
}

/** Topological creation order so every task is created after the proposed tasks it depends on. */
export function creationOrder(tasks: readonly ProposedTask[]): number[] {
  const order: number[] = [];
  const placed = new Set<number>();
  const place = (index: number) => {
    if (placed.has(index)) return;
    placed.add(index);
    for (const dependency of tasks[index]!.dependsOn ?? []) {
      if (typeof dependency === "number") place(dependency - 1);
    }
    order.push(index);
  };
  tasks.forEach((_, index) => place(index));
  return order;
}

/** Format a multi-task proposal for shaping review prompts. */
export function proposalText(tasks: readonly ProposedTask[]): string {
  return tasks
    .map((task, index) => {
      const after = (task.dependsOn ?? []).map((dep) => (typeof dep === "number" ? `task ${dep}` : dep));
      return [
        `${index + 1}. ${task.title}`,
        `   ${task.brief.replace(/\n/g, "\n   ")}`,
        "   Acceptance criteria:",
        ...task.proofs.map((proof) => `   - ${proof}`),
        after.length > 0 ? `   Depends on: ${after.join(", ")}` : "",
        (task.scope ?? []).length > 0 ? `   Scope: ${task.scope!.join(", ")}` : "",
        task.exclusive === true ? "   Exclusive: runs alone against overlapping work." : "",
        task.priority !== undefined && task.priority !== 0 ? `   Priority: ${task.priority}` : "",
        task.pipelineId !== undefined ? `   Pipeline: ${task.pipelineId}` : "",
      ]
        .filter((line) => line !== "")
        .join("\n");
    })
    .join("\n\n");
}
