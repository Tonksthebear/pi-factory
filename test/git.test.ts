// The local git environments and workspace: worktree create/reuse/remove, checks, merges and branch cleanup.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitEnvironments, GitWorkspace } from "../src/host/git";
import { git, removeDir, tempDir, tempRepo } from "./helpers";

const environments = new GitEnvironments();
const workspace = new GitWorkspace();
let root: string | null = null;
afterEach(() => {
  if (root !== null) removeDir(root);
  root = null;
});

describe("git worktrees", () => {
  it("creates a worktree, reuses it for the same branch, and removes it only when clean", async () => {
    root = tempDir("git");
    const repo = tempRepo(root);
    expect(await environments.defaultBranch(repo)).toBe("main");
    const path = join(root, "wt", "T-1");
    const made = await environments.createWorktree({ repo, branch: "factory/t-1", base: "main", path });
    expect(made).toEqual({ path, branch: "factory/t-1", baseCommit: git(repo, "rev-parse", "main") });
    const again = await environments.createWorktree({ repo, branch: "factory/t-1", base: "main", path: join(root, "elsewhere") });
    expect(again.path.endsWith(join("wt", "T-1"))).toBe(true);
    writeFileSync(join(path, "x.txt"), "x");
    expect(await workspace.dirty(path)).toEqual(["x.txt"]);
    expect(await environments.removeWorktree({ repo, path })).toMatchObject({ removed: false });
    const committed = await workspace.commitAll(path, "add x");
    expect(committed.committed).toBe(true);
    expect(await workspace.commitAll(path, "nothing")).toEqual({ commit: committed.commit, committed: false });
    expect(await workspace.diff(path, made.baseCommit, committed.commit)).toContain("+x");
    // The diff is of the commit given, not of whatever HEAD is later.
    writeFileSync(join(path, "y.txt"), "y");
    await workspace.commitAll(path, "add y");
    expect(await workspace.diff(path, made.baseCommit, committed.commit)).not.toContain("y.txt");
    expect(await environments.removeWorktree({ repo, path })).toMatchObject({ removed: true });
    expect(existsSync(path)).toBe(false);
  });

  it("runs a check in the checkout and reports its exit status and output", async () => {
    root = tempDir("git");
    const repo = tempRepo(root);
    expect(await workspace.run(repo, "echo ok && test -f README.md")).toEqual({ exitCode: 0, timedOut: false, output: "ok" });
    expect(await workspace.run(repo, "echo bad >&2; exit 3")).toEqual({ exitCode: 3, timedOut: false, output: "bad" });
  });

  it("merges into a base no checkout has, refuses a conflict without moving the base, and deletes only a merged branch", async () => {
    root = tempDir("git");
    const repo = tempRepo(root);
    git(repo, "checkout", "-q", "-b", "other");
    const path = join(root, "wt", "T-2");
    await environments.createWorktree({ repo, branch: "factory/t-2", base: "main", path });
    writeFileSync(join(path, "README.md"), "# changed by the task\n");
    await workspace.commitAll(path, "task change");
    expect(await workspace.deleteBranch({ repo, branch: "factory/t-2", mergedInto: git(repo, "rev-parse", "main") })).toBe(false);

    const merged = await workspace.merge({ repo, commit: git(repo, "rev-parse", "factory/t-2"), into: "main", message: "Merge T-2" });
    expect(merged.status).toBe("merged");
    expect(git(repo, "rev-parse", "main")).toBe((merged as { commit: string }).commit);
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("Merge T-2");
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(2);

    // A conflicting branch: the base stays where it was.
    const conflictPath = join(root, "wt", "T-3");
    await environments.createWorktree({ repo, branch: "factory/t-3", base: "main~1", path: conflictPath });
    writeFileSync(join(conflictPath, "README.md"), "# another change\n");
    await workspace.commitAll(conflictPath, "conflicting change");
    const before = git(repo, "rev-parse", "main");
    const conflict = await workspace.merge({ repo, commit: git(repo, "rev-parse", "factory/t-3"), into: "main", message: "Merge T-3" });
    expect(conflict.status).toBe("conflict");
    expect(git(repo, "rev-parse", "main")).toBe(before);

    await environments.removeWorktree({ repo, path });
    expect(await workspace.deleteBranch({ repo, branch: "factory/t-2", mergedInto: before })).toBe(true);
    expect(git(repo, "branch", "--list", "factory/t-2")).toBe("");
  });

  it("refuses to merge into a checked-out base with uncommitted changes", async () => {
    root = tempDir("git");
    const repo = tempRepo(root);
    const path = join(root, "wt", "T-4");
    await environments.createWorktree({ repo, branch: "factory/t-4", base: "main", path });
    writeFileSync(join(path, "new.txt"), "n");
    await workspace.commitAll(path, "new");
    writeFileSync(join(repo, "README.md"), "# local edit\n");
    const refused = await workspace.merge({ repo, commit: git(repo, "rev-parse", "factory/t-4"), into: "main", message: "Merge T-4" });
    expect(refused.status).toBe("refused");
    git(repo, "checkout", "--", "README.md");
    expect((await workspace.merge({ repo, commit: git(repo, "rev-parse", "factory/t-4"), into: "main", message: "Merge T-4" })).status).toBe("merged");
    expect(existsSync(join(repo, "new.txt"))).toBe(true);
  });
});
