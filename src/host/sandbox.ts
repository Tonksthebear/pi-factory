// Fail-closed OS shell sandbox and environment sanitization for untrusted subprocesses (worker coding tools and
// repository-controlled gate check commands). Prevents subprocesses from reading or modifying the daemon's dataDir
// (factoryd.token, factory.sqlite, threads.sqlite) and strips daemon credential environment variables.
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

const MACOS_SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export function canonicalOrResolve(path: string): string {
  return canonicalOrResolveWithParent(path, process.cwd());
}

/**
 * Resolve `targetPath` against `baseDir`, canonicalizing the deepest existing ancestor so symlinks on parent
 * directories are resolved even when the target file does not exist yet.
 */
export function canonicalOrResolveWithParent(targetPath: string, baseDir: string): string {
  const absolute = resolve(baseDir, targetPath);
  try {
    return realpathSync(absolute);
  } catch {
    const suffix: string[] = [];
    let current = absolute;
    while (true) {
      const parent = dirname(current);
      suffix.unshift(basename(current));
      if (parent === current) return absolute;
      current = parent;
      try {
        return join(realpathSync(current), ...suffix);
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
}

/** Whether a `path.relative()` result escapes its base directory (distinguishing `..` / `../` from filenames like `..foo`). */
export function isOutsideRelative(rel: string): boolean {
  return rel === ".." || rel.startsWith("../") || rel.startsWith("/");
}

export function isInsideProtectedDir(targetPath: string, baseDir: string, protectedRoot: string): boolean {
  const resolved = canonicalOrResolveWithParent(targetPath, baseDir);
  const canonicalRoot = canonicalOrResolve(protectedRoot);
  const rel = relative(canonicalRoot, resolved).replace(/\\/g, "/");
  return rel === "" || !isOutsideRelative(rel);
}

/**
 * Convert repository-relative protected-path globs into absolute Seatbelt subpaths rooted at `root`.
 * Returns `null` if any rule uses glob syntax (`*`, `?`, `[...]`, `{...}`, `!(...)`, etc.) that
 * OS Seatbelt `(subpath ...)` rules cannot represent faithfully, so shell execution fails closed.
 */
export function resolveProtectedWriteSubpaths(root: string, protectedPaths: readonly string[]): string[] | null {
  const canonicalRoot = canonicalOrResolve(root);
  const subpaths: string[] = [];
  for (const rule of protectedPaths) {
    const trimmed = rule.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (trimmed === "") continue;
    const stripped = trimmed.replace(/\/\*\*$/, "").replace(/\/+$/, "");
    if (stripped === "" || /[*?[\]{}!()@+]/.test(stripped) || stripped.split("/").includes("..")) {
      return null;
    }
    subpaths.push(canonicalOrResolveWithParent(stripped, canonicalRoot));
  }
  return subpaths;
}

function escapeSeatbeltString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function seatbeltProfile(protectedRoot: string): string {
  const escaped = escapeSeatbeltString(protectedRoot);
  // Deny reading file data or writing/unlinking files inside dataDir (factoryd.token, factory.sqlite, threads.sqlite)
  // at the OS kernel level for the shell and all its child processes, while still permitting Unix socket connect().
  return `(version 1)(allow default)(deny file-read-data file-write-data file-write-unlink file-write-create (subpath "${escaped}"))`;
}

export interface ShellSandboxPolicy {
  /** Directories denied for both reads and writes (for example the daemon dataDir). */
  protectedDirs?: readonly string[];
  /** Absolute paths or prefixes denied for writes (for example protected repository paths). */
  protectedWritePaths?: readonly string[];
  /** When true, deny all file writes at the OS kernel level (for read-only reviewers). */
  readOnly?: boolean;
}

/** Build a macOS Seatbelt profile enforcing read-only mode, protected directories, and protected write paths. */
export function buildShellSandboxProfile(policy: ShellSandboxPolicy): string {
  const clauses: string[] = ["(version 1)", "(allow default)"];
  if (policy.readOnly) {
    clauses.push("(deny file-write*)");
  }
  for (const dir of policy.protectedDirs ?? []) {
    const trimmed = dir.trim();
    if (trimmed === "") continue;
    const escaped = escapeSeatbeltString(canonicalOrResolve(trimmed));
    clauses.push(`(deny file-read-data file-write* (subpath "${escaped}"))`);
  }
  if (!policy.readOnly) {
    for (const writePath of policy.protectedWritePaths ?? []) {
      const trimmed = writePath.trim();
      if (trimmed === "") continue;
      const escaped = escapeSeatbeltString(canonicalOrResolve(trimmed));
      clauses.push(`(deny file-write* (subpath "${escaped}"))`);
    }
  }
  return clauses.join("");
}

/** Quote a string safely for POSIX `/bin/sh`. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export class SandboxUnavailableError extends Error {
  override name = "SandboxUnavailableError";
}

export interface SandboxCommandOptions {
  platform?: NodeJS.Platform;
  hasBinary?: (path: string) => boolean;
}

/**
 * Wrap a shell command (string or argv) in an OS-enforced sandbox that blocks reads and writes to `protectedDir`.
 * Fails closed with `SandboxUnavailableError` when the current platform lacks a supported sandbox boundary.
 */
export function buildSandboxedCommand(
  command: string | readonly string[],
  protectedDirOrPolicy: string | ShellSandboxPolicy,
  options: SandboxCommandOptions = {},
): readonly string[] {
  const platform = options.platform ?? process.platform;
  const hasBinary = options.hasBinary ?? existsSync;
  const profile =
    typeof protectedDirOrPolicy === "string"
      ? seatbeltProfile(canonicalOrResolve(protectedDirOrPolicy))
      : buildShellSandboxProfile(protectedDirOrPolicy);
  if (platform === "darwin" && hasBinary(MACOS_SANDBOX_EXEC)) {
    return typeof command === "string"
      ? [MACOS_SANDBOX_EXEC, "-p", profile, "/bin/sh", "-c", command]
      : [MACOS_SANDBOX_EXEC, "-p", profile, ...command];
  }
  const targetDesc =
    typeof protectedDirOrPolicy === "string" ? canonicalOrResolve(protectedDirOrPolicy) : "protected paths";
  throw new SandboxUnavailableError(
    `Shell credential sandbox is unavailable on platform "${platform}"; refusing to execute untrusted command with access to ${targetDesc}.`,
  );
}

/**
 * Wrap a shell command string in an OS-enforced sandbox command string for in-harness `bash` tool execution.
 * Fails closed with `SandboxUnavailableError` when the current platform lacks a supported sandbox boundary.
 */
export function buildSandboxedShellCommandString(
  command: string,
  policy: ShellSandboxPolicy,
  options: SandboxCommandOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const hasBinary = options.hasBinary ?? existsSync;
  if (platform === "darwin" && hasBinary(MACOS_SANDBOX_EXEC)) {
    const profile = buildShellSandboxProfile(policy);
    return `${MACOS_SANDBOX_EXEC} -p ${shellQuote(profile)} /bin/sh -c ${shellQuote(command)}`;
  }
  throw new SandboxUnavailableError(
    `OS shell sandbox is unavailable on platform "${platform}"; refusing to execute restricted shell command.`,
  );
}

/** Build a sanitized child environment that strips Factory daemon credentials. */
export function sanitizedChildEnv(baseEnv: NodeJS.ProcessEnv = process.env, extraEnv: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.PI_FACTORY_HUMAN_TOKEN;
  delete env.PI_FACTORY_TOKEN;
  delete env.PI_FACTORY_THREAD_TOKEN;
  return {
    ...env,
    // Always override daemon tokens even if a caller merges process.env back in, unless extraEnv supplies the thread's own PI_FACTORY_TOKEN.
    PI_FACTORY_TOKEN: "",
    ...extraEnv,
    PI_FACTORY_HUMAN_TOKEN: "",
  };
}
