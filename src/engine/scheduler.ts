// Pure task scheduler over plain data: enforces per-project concurrency limits, global concurrency limits,
// shared-path exemptions, overlap-policy ("run" vs "wait"), and exclusive-task reservations.
import { posix } from "node:path";
import type { OverlapPolicy } from "../store/store.js";

/** Sentinel for a task that uses the repository's default branch. */
export const DEFAULT_PIN = "";

export interface SchedulableTask {
  key: string;
  projectId: string;
  seq: number;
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
  globalLimit: number;
  projectLimit: (projectId: string) => number | null;
  sharedPaths: (projectId: string) => readonly string[];
  overlapPolicy: (projectId: string) => OverlapPolicy;
}

/**
 * Pick queued tasks that may start now, in creation order.
 * Each picked task counts against the global limit, its project's limit, and overlap checks for later tasks.
 */
export function pickReadyTasks(input: ScheduleInput): SchedulableTask[] {
  const picked: SchedulableTask[] = [];
  const totalInFlight = () => input.inFlight.length + picked.length;
  const projectInFlight = (projectId: string) =>
    input.inFlight.filter((task) => task.projectId === projectId).length + picked.filter((task) => task.projectId === projectId).length;

  for (let i = 0; i < input.queued.length; i += 1) {
    if (totalInFlight() >= input.globalLimit) break;
    const task = input.queued[i]!;
    const maxForProject = input.projectLimit(task.projectId);
    if (maxForProject !== null && projectInFlight(task.projectId) >= maxForProject) continue;

    const shared = input.sharedPaths(task.projectId);
    const policy = input.overlapPolicy(task.projectId);
    const holding = [...input.inFlight, ...picked];
    const directMeet = (one: SchedulableTask) =>
      holding.find((other) => other.projectId === one.projectId && other.key !== one.key && sameBase(other.base, one.base) && tasksMeet(other, one, shared, policy));
    if (directMeet(task) !== undefined) continue;

    // Under "run", an earlier queued exclusive task waiting only for overlapping work reserves its files so later
    // tasks cannot starve it.
    if (policy === "run") {
      const reservedByEarlier = input.queued.slice(0, i).some(
        (earlier) =>
          earlier.exclusive &&
          earlier.projectId === task.projectId &&
          sameBase(earlier.base, task.base) &&
          !picked.some((pick) => pick.key === earlier.key) &&
          directMeet(earlier) !== undefined &&
          tasksMeet(earlier, task, shared, policy),
      );
      if (reservedByEarlier) continue;
    }

    picked.push(task);
  }
  return picked;
}
