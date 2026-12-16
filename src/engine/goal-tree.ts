// The tasks under a goal that a cancel of the goal also cancels, depth first.
// A goal's open tasks, and the open tasks of each goal among them. A task that is no goal passes nothing on.
const ENDED: readonly string[] = ["done", "cancelled"];

export function cancelledWith<T extends { key: string; phase: string }>(
  key: string,
  childrenOf: (key: string) => readonly T[],
  isGoal: (task: T) => boolean,
): T[] {
  return childrenOf(key)
    .filter((child) => !ENDED.includes(child.phase))
    .flatMap((child) => [child, ...(isGoal(child) ? cancelledWith(child.key, childrenOf, isGoal) : [])]);
}
