// Pure task scheduler over plain data: enforces dependencies, pause state, priority ordering,
// per-project concurrency limits, global concurrency limits, shared-path exemptions,
// overlap-policy ("run" vs "wait"), and exclusive-task reservations.
import { posix } from "node:path";
import type { TaskPhase } from "../store/migrations.js";
import type { OverlapPolicy } from "../store/store.js";

/** Sentinel for a task that uses the repository's default branch. */
export const DEFAULT_PIN = "";

export interface SchedulableTask {
  key: string;
  projectId: string;
  seq: number;
  priority?: number;
  dependsOn?: readonly string[];
  parentKey?: string | null;
  paused?: boolean;
  scope: readonly string[];
  base: string;
  exclusive: boolean;
}

/** Glob syntax: wildcards, character classes, braces and extglobs. */
const SYNTAX = /[*?[\]{}]|[@+!]\(/;

/** Normalize `.` and `..` segments in a POSIX glob. */
export const normalizeGlob = (glob: string): string => posix.normalize(glob);

/** Whether a glob can match a path outside the repository: absolute, or `..` at the start after normalization. */
export const leavesRepository = (glob: string): boolean => {
  const clean = normalizeGlob(glob);
  return clean.startsWith("/") || clean === ".." || clean.startsWith("../");
};

const literalPrefix = (glob: string): string => {
  const at = glob.search(SYNTAX);
  return at === -1 ? glob : glob.slice(0, at);
};

/** Conservative glob overlap check: returns true whenever any path can match both globs. */
export function globsOverlap(a: string, b: string): boolean {
  const left = normalizeGlob(a);
  const right = normalizeGlob(b);
  const unknown = (glob: string) => glob.startsWith("!") || glob.includes("\\") || leavesRepository(glob);
  if (unknown(left) || unknown(right)) return true;
  const literal = (glob: string) => !SYNTAX.test(glob);
  if (literal(left) && literal(right)) return left === right;
  if (literal(left)) return posix.matchesGlob(left, right);
  if (literal(right)) return posix.matchesGlob(right, left);
  const one = literalPrefix(left);
  const two = literalPrefix(right);
  return one.startsWith(two) || two.startsWith(one);
}

/** Whether every path matched by `glob` is covered by at least one glob in `shared`. */
export function withinShared(glob: string, shared: readonly string[]): boolean {
  const clean = normalizeGlob(glob);
  if (clean.startsWith("!") || clean.includes("\\") || leavesRepository(clean)) return false;
  const literal = !SYNTAX.test(clean);
  return shared.some((raw) => {
    const cover = normalizeGlob(raw);
    if (cover.startsWith("!") || cover.includes("\\") || leavesRepository(cover)) return false;
    if (cover === clean) return true;
    if (literal) return posix.matchesGlob(clean, cover);
    return cover.endsWith("/**") && !SYNTAX.test(cover.slice(0, -3)) && clean.startsWith(cover.slice(0, -2));
  });
}

const globsBlock = (a: string, b: string, shared: readonly string[]): boolean => globsOverlap(a, b) && !withinShared(a, shared) && !withinShared(b, shared);

/** Whether any glob in `a` overlaps any glob in `b` outside `shared`. */
export const scopesOverlap = (a: readonly string[], b: readonly string[], shared: readonly string[] = []): boolean =>
  a.some((left) => b.some((right) => globsBlock(left, right, shared)));

/** Two named bases match when equal; DEFAULT_PIN conservatively matches any branch. */
export const sameBase = (a: string, b: string): boolean => a === b || a === DEFAULT_PIN || b === DEFAULT_PIN;

/** Whether two tasks in the same project and base cannot run concurrently under `policy`. */
export function tasksMeet(a: SchedulableTask, b: SchedulableTask, shared: readonly string[], policy: OverlapPolicy): boolean {
  if (a.exclusive || b.exclusive) {
    const whole = (task: SchedulableTask) => task.exclusive && task.scope.length === 0;
    return whole(a) || whole(b) || scopesOverlap(a.scope, b.scope);
  }
  return policy === "wait" && scopesOverlap(a.scope, b.scope, shared);
}

export interface ScheduleInput {
  queued: readonly SchedulableTask[];
  inFlight: readonly SchedulableTask[];
  /** Current phase of known tasks, used to check `dependsOn` readiness. */
  taskPhases?: ReadonlyMap<string, TaskPhase>;
  globalLimit: number;
  projectLimit: (projectId: string) => number | null;
  sharedPaths: (projectId: string) => readonly string[];
  overlapPolicy: (projectId: string) => OverlapPolicy;
}

const byPick = (a: SchedulableTask, b: SchedulableTask): number => (b.priority ?? 0) - (a.priority ?? 0) || a.seq - b.seq;

/**
 * Pick queued tasks that may start now, highest priority first, then creation order (`seq`).
 * Respects `paused`, `dependsOn` (every dependency must be `done`), global limit, project limit,
 * `overlapPolicy` + `sharedPaths`, and `exclusive` reservations.
 */
export function pickReadyTasks(input: ScheduleInput): SchedulableTask[] {
  const picked: SchedulableTask[] = [];
  const totalInFlight = () => input.inFlight.length + picked.length;
  const projectInFlight = (projectId: string) =>
    input.inFlight.filter((task) => task.projectId === projectId).length + picked.filter((task) => task.projectId === projectId).length;
  const depsDone = (task: SchedulableTask): boolean => {
    const deps = task.dependsOn ?? [];
    if (deps.length === 0) return true;
    const phases = input.taskPhases;
    if (phases === undefined) return false;
    return deps.every((depKey) => phases.get(depKey) === "done");
  };

  const ordered = [...input.queued].filter((task) => task.paused !== true).sort(byPick);

  for (let i = 0; i < ordered.length; i += 1) {
    if (totalInFlight() >= input.globalLimit) break;
    const task = ordered[i]!;
    if (!depsDone(task)) continue;
    const maxForProject = input.projectLimit(task.projectId);
    if (maxForProject !== null && projectInFlight(task.projectId) >= maxForProject) continue;

    const shared = input.sharedPaths(task.projectId);
    const policy = input.overlapPolicy(task.projectId);
    const holding = [...input.inFlight, ...picked];
    const directMeet = (one: SchedulableTask) =>
      holding.find((other) => other.projectId === one.projectId && other.key !== one.key && sameBase(other.base, one.base) && tasksMeet(other, one, shared, policy));
    if (directMeet(task) !== undefined) continue;

    // Under "run", an earlier queued exclusive task (by priority, then seq) whose dependencies are done
    // and which waits only for overlapping work reserves its files so later tasks cannot starve it.
    if (policy === "run") {
      const reservedByEarlier = ordered.slice(0, i).some(
        (earlier) =>
          earlier.exclusive &&
          earlier.projectId === task.projectId &&
          sameBase(earlier.base, task.base) &&
          !picked.some((pick) => pick.key === earlier.key) &&
          depsDone(earlier) &&
          directMeet(earlier) !== undefined &&
          tasksMeet(earlier, task, shared, policy),
      );
      if (reservedByEarlier) continue;
    }

    picked.push(task);
  }
  return picked;
}

/**
 * Detect a dependency cycle through any key in `from` (a new or edited task).
 * Open goals implicitly wait on their open child tasks, so a child depending on its open ancestor goal is a cycle.
 * Returns the cycle path `[start, ..., start]`, or null if acyclic.
 */
export function dependencyCycle(
  tasks: readonly { key: string; dependsOn: readonly string[]; parentKey?: string | null; phase?: TaskPhase }[],
  from: readonly string[],
): string[] | null {
  const open = (task: { phase?: TaskPhase }) => task.phase === undefined || (task.phase !== "done" && task.phase !== "cancelled");
  const byKey = new Map(tasks.map((task) => [task.key, task]));
  const deps = new Map<string, string[]>(tasks.map((task) => [task.key, [...task.dependsOn]]));
  for (const task of tasks) {
    const parent = task.parentKey == null ? undefined : byKey.get(task.parentKey);
    if (parent === undefined || !open(parent) || !open(task)) continue;
    deps.get(parent.key)!.push(task.key);
  }
  for (const start of from) {
    const seen = new Set<string>();
    const path = [start];
    const visit = (key: string): boolean => {
      for (const next of deps.get(key) ?? []) {
        if (next === start) return true;
        if (seen.has(next) || !deps.has(next)) continue;
        seen.add(next);
        path.push(next);
        if (visit(next)) return true;
        path.pop();
      }
      return false;
    };
    if (visit(start)) return [...path, start];
  }
  return null;
}
