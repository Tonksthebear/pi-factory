// Local git worktrees and shell checks: the environments and workspace of PiPluginHost, with no multi-machine
// infrastructure. Every process runs in its own process group, and its output counts only once the group's stdio has
// closed (the 'close' event), so a child a command left behind cannot change what the Factory read.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Checkout, CommandResult, EnvironmentsHost, MergeResult, WorkspaceHost } from "./types.js";
import { buildSandboxedCommand, sanitizedChildEnv, SandboxUnavailableError } from "./sandbox.js";

const MAX_OUTPUT = 256 * 1024;

interface Spawned {
  code: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

function runProcess(
  command: string,
  args: string[],
  cwd: string,
  options: { timeoutMs?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; replaceEnv?: boolean; maxOutput?: number } = {},
): Promise<Spawned> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: options.replaceEnv ? { GIT_TERMINAL_PROMPT: "0", ...options.env } : { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env },
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    const maxOutput = options.maxOutput ?? MAX_OUTPUT;
    const pushChunk = (chunks: Buffer[], currentBytes: number, chunk: Buffer): number => {
      if (!Number.isFinite(maxOutput)) {
        chunks.push(chunk);
        return currentBytes + chunk.length;
      }
      if (currentBytes >= maxOutput) return currentBytes;
      const remaining = maxOutput - currentBytes;
      chunks.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining));
      return currentBytes + Math.min(chunk.length, remaining);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes = pushChunk(stdoutChunks, stdoutBytes, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes = pushChunk(stderrChunks, stderrBytes, chunk);
    });
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group already ended.
      }
    };
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => ((timedOut = true), killGroup()), options.timeoutMs);
    const onAbort = () => killGroup();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.on("close", (code) => {
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        code,
        timedOut,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

interface GitResult {
  ok: boolean;
  code: number | null;
  out: string;
  err: string;
}

/** The identity the Factory commits with when the repository has none configured. */
const FALLBACK_IDENTITY = { GIT_AUTHOR_NAME: "pi-factory", GIT_AUTHOR_EMAIL: "factory@localhost", GIT_COMMITTER_NAME: "pi-factory", GIT_COMMITTER_EMAIL: "factory@localhost" };

/** Disable repository-configured hooks and unsafe helper commands; required filters run inside the credential sandbox. */
const SAFE_GIT_FLAGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.sshCommand=false",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "credential.helper=",
  "-c",
  "diff.external=",
];

export async function git(args: string[], cwd: string, env?: NodeJS.ProcessEnv, protectedDir?: string, options: { maxOutput?: number; trim?: boolean } = {}): Promise<GitResult> {
  const gitArgv = ["git", ...SAFE_GIT_FLAGS, ...args];
  let bin = gitArgv[0]!;
  let spawnArgs = gitArgv.slice(1);
  if (protectedDir !== undefined) {
    try {
      const wrapped = buildSandboxedCommand(gitArgv, protectedDir);
      bin = wrapped[0]!;
      spawnArgs = wrapped.slice(1);
    } catch (error) {
      if (error instanceof SandboxUnavailableError) {
        return { ok: false, code: 1, out: "", err: error.message };
      }
      throw error;
    }
  }
  const extra: Record<string, string> = {};
  if (env !== undefined) {
    for (const [k, v] of Object.entries(env)) {
      if (v !== undefined) extra[k] = v;
    }
  }
  const result = await runProcess(bin, spawnArgs, cwd, {
    env: sanitizedChildEnv(process.env, extra),
    replaceEnv: true,
    ...(options.maxOutput === undefined ? {} : { maxOutput: options.maxOutput }),
  });
  const trim = options.trim ?? true;
  return { ok: !result.timedOut && result.code === 0, code: result.code, out: trim ? result.stdout.trim() : result.stdout, err: result.stderr.trim() };
}

async function must(args: string[], cwd: string, env?: NodeJS.ProcessEnv, protectedDir?: string, options?: { maxOutput?: number; trim?: boolean }): Promise<string> {
  const result = await git(args, cwd, env, protectedDir, options);
  if (!result.ok) throw new Error(`git ${args.join(" ")} failed (${result.code}): ${result.err || result.out}`);
  return result.out;
}

async function identityEnv(cwd: string): Promise<NodeJS.ProcessEnv> {
  const email = await git(["config", "user.email"], cwd);
  return email.ok && email.out !== "" ? {} : FALLBACK_IDENTITY;
}

interface WorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null;
}

async function worktrees(repo: string): Promise<WorktreeEntry[]> {
  const listed = await must(["worktree", "list", "--porcelain"], repo);
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  for (const line of listed.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length), head: null, branch: null };
      entries.push(current);
    } else if (current !== null && line.startsWith("HEAD ")) current.head = line.slice(5);
    else if (current !== null && line.startsWith("branch ")) current.branch = line.slice(7);
  }
  return entries;
}

export class GitEnvironments implements EnvironmentsHost {
  private readonly protectedDir: string | undefined;

  constructor(options: { protectedDir?: string } = {}) {
    this.protectedDir = options.protectedDir;
  }

  async defaultBranch(repo: string): Promise<string> {
    const remote = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], repo, undefined, this.protectedDir);
    if (remote.ok && remote.out.startsWith("origin/")) return remote.out.slice("origin/".length);
    for (const name of ["main", "master"]) {
      if ((await git(["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], repo, undefined, this.protectedDir)).ok) return name;
    }
    return must(["symbolic-ref", "--short", "HEAD"], repo, undefined, this.protectedDir);
  }

  async createWorktree({ repo, branch, base, path }: { repo: string; branch: string; base: string; path: string }): Promise<Checkout> {
    const existing = (await worktrees(repo)).find((entry) => entry.branch === `refs/heads/${branch}`);
    if (existing !== undefined) {
      if (existsSync(existing.path)) {
        const baseCommit = await must(["merge-base", base, branch], repo, undefined, this.protectedDir);
        return { path: existing.path, branch, baseCommit };
      }
      // Worktree directory is missing on disk: prune stale metadata so we can recreate it cleanly.
      await git(["worktree", "prune"], repo, undefined, this.protectedDir);
    }
    const baseCommit = await must(["rev-parse", "--verify", `${base}^{commit}`], repo, undefined, this.protectedDir);
    mkdirSync(dirname(path), { recursive: true });
    const hasBranch = (await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repo, undefined, this.protectedDir)).ok;
    await must(hasBranch ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, baseCommit], repo, undefined, this.protectedDir);
    return { path, branch, baseCommit: hasBranch ? await must(["merge-base", baseCommit, branch], repo, undefined, this.protectedDir) : baseCommit };
  }

  async removeWorktree({ repo, path }: { repo: string; path: string }): Promise<{ removed: boolean; output: string }> {
    const status = await git(["status", "--porcelain"], path, undefined, this.protectedDir);
    if (status.ok && status.out !== "") return { removed: false, output: "the worktree has uncommitted changes, so the Factory kept it." };
    const removed = await git(["worktree", "remove", "--force", path], repo, undefined, this.protectedDir);
    return { removed: removed.ok, output: removed.err || removed.out };
  }
}

export class GitWorkspace implements WorkspaceHost {
  private readonly protectedDir: string | undefined;

  constructor(options: { protectedDir?: string } = {}) {
    this.protectedDir = options.protectedDir;
  }

  head(cwd: string): Promise<string> {
    return must(["rev-parse", "HEAD"], cwd, undefined, this.protectedDir);
  }

  async dirty(cwd: string): Promise<string[]> {
    const status = await must(["status", "--porcelain", "-z", "--untracked-files=all"], cwd, undefined, this.protectedDir);
    return status
      .split("\0")
      .filter((entry) => entry.length > 3)
      .map((entry) => entry.slice(3));
  }

  async commitAll(cwd: string, message: string): Promise<{ commit: string; committed: boolean }> {
    if ((await this.dirty(cwd)).length === 0) return { commit: await this.head(cwd), committed: false };
    await must(["add", "--all"], cwd, undefined, this.protectedDir);
    await must(["commit", "--no-verify", "-m", message], cwd, await identityEnv(cwd), this.protectedDir);
    return { commit: await this.head(cwd), committed: true };
  }

  async diff(cwd: string, base: string, commit: string, maxBytes = 64 * 1024): Promise<string> {
    const diff = await must(["diff", "--no-color", "--no-ext-diff", `${base}...${commit}`], cwd, undefined, this.protectedDir);
    return diff.length > maxBytes ? `${diff.slice(0, maxBytes)}\n[diff truncated]` : diff;
  }

  async changedFiles(cwd: string, base: string, commit: string): Promise<string[]> {
    const raw = await must(["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", `${base}...${commit}`], cwd, undefined, this.protectedDir, {
      maxOutput: Number.POSITIVE_INFINITY,
      trim: false,
    });
    return raw.split("\0").filter((entry) => entry.length > 0);
  }

  async run(cwd: string, command: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<CommandResult> {
    let bin = "/bin/sh";
    let args: string[] = ["-c", command];
    if (this.protectedDir !== undefined) {
      try {
        const wrapped = buildSandboxedCommand(command, this.protectedDir);
        bin = wrapped[0]!;
        args = wrapped.slice(1);
      } catch (error) {
        if (error instanceof SandboxUnavailableError) {
          return { exitCode: 1, timedOut: false, output: error.message };
        }
        throw error;
      }
    }
    const env = sanitizedChildEnv(process.env);
    const result = await runProcess(bin, args, cwd, {
      timeoutMs: options.timeoutMs ?? 10 * 60_000,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      env,
      replaceEnv: true,
    });
    const output = `${result.stdout}${result.stderr === "" ? "" : `\n${result.stderr}`}`.trim();
    return { exitCode: result.timedOut ? null : result.code, timedOut: result.timedOut, output: output.slice(-8000) };
  }

  async merge({ repo, commit, into, message }: { repo: string; commit: string; into: string; message: string }): Promise<MergeResult> {
    if (!(await git(["rev-parse", "--verify", "--quiet", `${commit}^{commit}`], repo, undefined, this.protectedDir)).ok) return { status: "refused", output: `the commit ${commit} does not exist.` };
    const old = await git(["rev-parse", "--verify", `refs/heads/${into}^{commit}`], repo, undefined, this.protectedDir);
    if (!old.ok) return { status: "refused", output: `the base branch ${into} does not exist.` };
    const checkedOut = (await worktrees(repo)).find((entry) => entry.branch === `refs/heads/${into}`);
    const env = await identityEnv(repo);
    if (checkedOut !== undefined) {
      if ((await this.dirty(checkedOut.path)).length > 0) return { status: "refused", output: `${into} is checked out at ${checkedOut.path} with uncommitted changes, so the Factory did not merge into it.` };
      return this.#mergeIn(checkedOut.path, commit, message, env);
    }
    // No checkout has the base: merge in a temporary detached worktree, then move the branch only if it did not move.
    const scratch = mkdtempSync(join(tmpdir(), "pi-factory-merge-"));
    const path = join(scratch, "merge");
    try {
      await must(["worktree", "add", "--detach", path, old.out], repo, undefined, this.protectedDir);
      const merged = await this.#mergeIn(path, commit, message, env);
      if (merged.status !== "merged") return merged;
      const moved = await git(["update-ref", "-m", message, `refs/heads/${into}`, merged.commit, old.out], repo, undefined, this.protectedDir);
      return moved.ok ? merged : { status: "refused", output: `${into} moved during the merge: ${moved.err}` };
    } finally {
      await git(["worktree", "remove", "--force", path], repo, undefined, this.protectedDir);
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  async #mergeIn(cwd: string, commit: string, message: string, env: NodeJS.ProcessEnv): Promise<MergeResult> {
    const merged = await git(["merge", "--no-ff", "--no-edit", "-m", message, commit], cwd, env, this.protectedDir);
    if (merged.ok) return { status: "merged", commit: await this.head(cwd) };
    await git(["merge", "--abort"], cwd, undefined, this.protectedDir);
    return { status: "conflict", output: (merged.out + "\n" + merged.err).trim().slice(-4000) };
  }

  async deleteBranch({ repo, branch, mergedInto }: { repo: string; branch: string; mergedInto: string }): Promise<boolean> {
    const tip = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], repo);
    if (!tip.ok) return false;
    if (!(await git(["merge-base", "--is-ancestor", tip.out, mergedInto], repo)).ok) return false;
    if ((await worktrees(repo)).some((entry) => entry.branch === `refs/heads/${branch}`)) return false;
    return (await git(["update-ref", "-d", `refs/heads/${branch}`, tip.out], repo)).ok;
  }
}
