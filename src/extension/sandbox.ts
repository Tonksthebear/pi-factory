// In-harness `tool_call` sandboxing for the Pi coding agent extension.
// Enforces Pi-normalized & symlink-resolved protected paths, OS-level read-only reviewer sandboxing
// (reusing src/host/sandbox.ts), vouched identity for restricted sessions, and live Engine-consistent
// self-judging / gate-loosening blocks.
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loosens, parsePipeline, type Pipeline } from "../engine/pipeline.js";
import { matchedProtectedPaths } from "../engine/settings.js";
import {
  buildSandboxedShellCommandString,
  canonicalOrResolve,
  canonicalOrResolveWithParent,
  isInsideProtectedDir,
  isOutsideRelative,
  resolveProtectedWriteSubpaths,
  SandboxUnavailableError,
  type SandboxCommandOptions,
} from "../host/sandbox.js";
import type { ProtectedPathRuleSet } from "../host/types.js";

export type { ProtectedPathRuleSet };

export type SessionRole = "human" | "worker" | "reviewer" | "delegate";

/** Whether `role` requires a vouched per-thread bearer token (never falling back to human daemon authority). */
export function requiresThreadCredential(role: SessionRole): boolean {
  return role === "worker" || role === "reviewer" || role === "delegate";
}

export interface LiveOwnershipSnapshot {
  vouched: boolean;
  ownTaskKeys: readonly string[];
  ownProjectIds: readonly string[];
}

export interface SandboxPolicy {
  /** Active session role. Defaults to "human" when unset. */
  role: SessionRole;
  /** Whether the session identity has been vouched by a valid bearer token (required for restricted roles). */
  vouched: boolean;
  /** Working directory used to resolve relative paths. */
  cwd: string;
  /** Directories that tools must never read or write (for example the daemon data directory). */
  protectedDirs: readonly string[];
  /** Relative path prefixes or glob patterns (for example ".github/**", "migrations/") rooted at `cwd`. */
  protectedPaths: readonly string[];
  /** Root-anchored protected path rule sets (e.g. repository or worktree roots for subdirectory sessions). */
  protectedPathRules?: readonly ProtectedPathRuleSet[];
  /** Task keys owned by the current worker thread, used for in-harness self-judging blocks. */
  ownTaskKeys: readonly string[];
  /** Project IDs owned by the current worker thread, used to block check-command tampering. */
  ownProjectIds: readonly string[];
  /** Optional live ownership resolver invoked on guarded Factory tool calls so ownership is never stale. */
  resolveLiveOwnership?: () => LiveOwnershipSnapshot | Promise<LiveOwnershipSnapshot>;
  /** Optional card-id to task-key resolver for self-judging checks on `factory_decide`. */
  resolveCardTaskKey?: (cardId: string) => string | undefined | Promise<string | undefined>;
  /** Optional task-key to current Pipeline resolver for gate-loosening checks on `factory_set_pipeline`. */
  resolveTaskPipeline?: (taskKey: string) => Pipeline | undefined | Promise<Pipeline | undefined>;
  /** Optional dynamic protected-paths resolver (rooted at cwd). */
  resolveProtectedPaths?: (cwd: string) => readonly string[] | Promise<readonly string[]>;
  /** Optional dynamic root-anchored protected-path rule resolver (from PIF-7 project/task settings). */
  resolveProtectedPathRules?: (cwd: string) => readonly ProtectedPathRuleSet[] | Promise<readonly ProtectedPathRuleSet[]>;
  /** Optional OS sandbox platform/binary overrides for testing fail-closed behavior. */
  sandboxCommandOptions?: SandboxCommandOptions;
}

export interface SandboxOptions {
  /** Static policy or dynamic policy resolver evaluated on each `tool_call`. */
  policy?: Partial<SandboxPolicy> | (() => Partial<SandboxPolicy>);
  /** Environment object used to read default PI_FACTORY_* sandbox settings. */
  env?: NodeJS.ProcessEnv;
}

const REVIEWER_ALLOWED_FACTORY_TOOLS = new Set(["factory_get_task", "factory_review"]);
const WORKER_OWNERSHIP_TOOLS = new Set([
  "factory_decide",
  "factory_cancel",
  "factory_amend",
  "factory_pause",
  "factory_resume",
  "factory_set_pipeline",
  "factory_set_check",
]);
const PI_UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const PI_NARROW_NO_BREAK_SPACE = "\u202F";

function normalizePathSlashes(pathValue: string): string {
  return pathValue.replace(/\\/g, "/").replace(/^\.\//, "");
}

function resolvePiBasePath(inputPath: string, cwd: string, home = homedir()): string {
  let normalized = inputPath.replace(PI_UNICODE_SPACES, " ");
  if (normalized.startsWith("@")) {
    normalized = normalized.slice(1);
  }
  if (normalized === "~") {
    normalized = home;
  } else if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
    normalized = join(home, normalized.slice(2));
  } else if (/^file:\/\//.test(normalized)) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      // Keep raw value if malformed file URL.
    }
  }
  return resolve(canonicalOrResolve(cwd), normalized);
}

/**
 * Normalize a file tool path using the same rules as Pi's `resolveToCwd` (unicode spaces, leading `@`,
 * `~` home expansion, and `file://` URLs), then resolve against `cwd` and canonicalize symlinks.
 */
export function normalizePiToolPath(inputPath: string, cwd: string, home = homedir()): string {
  return canonicalOrResolveWithParent(resolvePiBasePath(inputPath, cwd, home), canonicalOrResolve(cwd));
}

/**
 * Return every canonical filesystem target that Pi's `resolveReadPath` can select for `inputPath`:
 * the base `resolveToCwd` path plus macOS AM/PM, NFD, curly-quote (`\u2019`), and NFD+curly-quote variants.
 */
export function resolvePiReadPathCandidates(inputPath: string, cwd: string, home = homedir()): string[] {
  const canonicalCwd = canonicalOrResolve(cwd);
  const base = resolvePiBasePath(inputPath, canonicalCwd, home);
  const amPm = base.replace(/ (AM|PM)\./gi, `${PI_NARROW_NO_BREAK_SPACE}$1.`);
  const nfd = base.normalize("NFD");
  const curly = base.replace(/'/g, "\u2019");
  const nfdCurly = nfd.replace(/'/g, "\u2019");
  const unique = new Set<string>();
  for (const variant of [base, amPm, nfd, curly, nfdCurly]) {
    unique.add(canonicalOrResolveWithParent(variant, canonicalCwd));
  }
  return [...unique];
}

/**
 * Return the first matching protected path rule for `targetPath`, or null if allowed.
 * Applies Pi's path normalization (`@`, `~`, unicode spaces, `file://`), resolves symlinks, and reuses the shared
 * gate matcher (`matchedProtectedPaths`) relative to `ruleRoot` (defaulting to `cwd`).
 */
export function matchProtectedPath(
  targetPath: string,
  cwd: string,
  protectedPaths: readonly string[],
  ruleRoot: string = cwd,
): string | null {
  if (protectedPaths.length === 0) return null;
  const canonicalCwd = canonicalOrResolve(cwd);
  const canonicalRoot = canonicalOrResolve(ruleRoot);
  const resolvedTarget = normalizePiToolPath(targetPath, canonicalCwd);
  const rel = normalizePathSlashes(relative(canonicalRoot, resolvedTarget));
  if (rel === "" || isOutsideRelative(rel)) return null;
  return matchedProtectedPaths([rel], protectedPaths)[0]?.glob ?? null;
}

function extractPathFromInput(input: Record<string, unknown>): string | null {
  for (const key of ["path", "filePath", "file_path", "target"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return null;
}

function extractCommandFromInput(input: Record<string, unknown>): string | null {
  const value = input.command;
  return typeof value === "string" ? value : null;
}

/** Build a resolved SandboxPolicy from environment variables and explicit overrides. */
export function resolveSandboxPolicy(overrides?: Partial<SandboxPolicy>, env: NodeJS.ProcessEnv = process.env): SandboxPolicy {
  const rawRole = env.PI_FACTORY_ROLE?.trim();
  const envRole: SessionRole =
    rawRole === "worker" || rawRole === "reviewer" || rawRole === "delegate" || rawRole === "human" ? rawRole : "human";
  const envProtectedDirs = [env.PI_FACTORY_DATA_DIR, env.PI_FACTORY_PROTECTED_DIR].filter((value): value is string => Boolean(value && value.trim() !== ""));
  const envProtectedPaths = (env.PI_FACTORY_PROTECTED_PATHS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const envOwnTasks = (env.PI_FACTORY_TASK_KEY ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const envOwnProjects = (env.PI_FACTORY_PROJECT_ID ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const role = overrides?.role ?? envRole;

  return {
    role,
    vouched: overrides?.vouched ?? !requiresThreadCredential(role),
    cwd: overrides?.cwd ?? process.cwd(),
    protectedDirs: overrides?.protectedDirs ?? envProtectedDirs,
    protectedPaths: overrides?.protectedPaths ?? envProtectedPaths,
    ...(overrides?.protectedPathRules === undefined ? {} : { protectedPathRules: overrides.protectedPathRules }),
    ownTaskKeys: overrides?.ownTaskKeys ?? envOwnTasks,
    ownProjectIds: overrides?.ownProjectIds ?? envOwnProjects,
    ...(overrides?.resolveLiveOwnership === undefined ? {} : { resolveLiveOwnership: overrides.resolveLiveOwnership }),
    ...(overrides?.resolveCardTaskKey === undefined ? {} : { resolveCardTaskKey: overrides.resolveCardTaskKey }),
    ...(overrides?.resolveTaskPipeline === undefined ? {} : { resolveTaskPipeline: overrides.resolveTaskPipeline }),
    ...(overrides?.resolveProtectedPaths === undefined ? {} : { resolveProtectedPaths: overrides.resolveProtectedPaths }),
    ...(overrides?.resolveProtectedPathRules === undefined ? {} : { resolveProtectedPathRules: overrides.resolveProtectedPathRules }),
    ...(overrides?.sandboxCommandOptions === undefined ? {} : { sandboxCommandOptions: overrides.sandboxCommandOptions }),
  };
}

function mergeRuleSets(
  base: readonly ProtectedPathRuleSet[] | undefined,
  extra: readonly ProtectedPathRuleSet[],
): ProtectedPathRuleSet[] {
  const byRoot = new Map<string, Set<string>>();
  for (const set of [...(base ?? []), ...extra]) {
    let bucket = byRoot.get(set.root);
    for (const p of set.paths) {
      const trimmed = p.trim();
      if (trimmed === "") continue;
      if (bucket === undefined) {
        bucket = new Set<string>();
        byRoot.set(set.root, bucket);
      }
      bucket.add(trimmed);
    }
  }
  return [...byRoot.entries()].map(([root, paths]) => ({ root, paths: [...paths] }));
}

function mergeProtectedPaths(base: readonly string[], extra: readonly string[]): string[] {
  if (extra.length === 0) return [...base];
  const merged = new Set<string>(base);
  for (const item of extra) {
    const trimmed = item.trim();
    if (trimmed !== "") merged.add(trimmed);
  }
  return [...merged];
}

function evaluateFileAndShellGuards(
  tool: string,
  input: Record<string, unknown>,
  policy: SandboxPolicy,
): ToolCallEventResult | undefined {
  // 1. Read-only reviewer sandboxing (blocks file edits, non-reviewer Factory tools, and enforces OS read-only shell).
  if (policy.role === "reviewer") {
    if (tool === "write" || tool === "edit") {
      return { block: true, reason: `Blocked ${tool}: reviewers are read-only and cannot modify files.` };
    }
    if (tool.startsWith("factory_") && !REVIEWER_ALLOWED_FACTORY_TOOLS.has(tool)) {
      return { block: true, reason: `Blocked ${tool}: reviewers can call only factory_get_task and factory_review.` };
    }
    if (tool === "powershell") {
      return { block: true, reason: "Blocked powershell: OS read-only shell sandbox is unavailable for powershell." };
    }
    if (tool === "bash") {
      const command = extractCommandFromInput(input);
      if (command !== null) {
        try {
          input.command = buildSandboxedShellCommandString(
            command,
            { readOnly: true, protectedDirs: policy.protectedDirs },
            policy.sandboxCommandOptions,
          );
        } catch (error) {
          if (error instanceof SandboxUnavailableError) {
            return { block: true, reason: `Blocked bash: ${error.message}` };
          }
          throw error;
        }
      }
      return undefined;
    }
  }

  // 2. Protected-directory guards (blocks reads and writes inside daemon dataDir on every Pi-resolved path variant).
  if (policy.protectedDirs.length > 0) {
    if (tool === "read" || tool === "write" || tool === "edit" || tool === "grep" || tool === "find" || tool === "ls") {
      const targetPath = extractPathFromInput(input);
      if (targetPath !== null) {
        const candidates =
          tool === "write" || tool === "edit"
            ? [normalizePiToolPath(targetPath, policy.cwd)]
            : resolvePiReadPathCandidates(targetPath, policy.cwd);
        for (const candidate of candidates) {
          for (const dir of policy.protectedDirs) {
            if (isInsideProtectedDir(candidate, policy.cwd, dir)) {
              return { block: true, reason: `Blocked ${tool}: access to protected directory "${dir}" is denied.` };
            }
          }
        }
      }
    }
  }

  const allRuleSets: ProtectedPathRuleSet[] = [
    ...(policy.protectedPaths.length > 0 ? [{ root: policy.cwd, paths: policy.protectedPaths }] : []),
    ...(policy.protectedPathRules ?? []),
  ];

  // 3. Protected-path guards (blocks writes and edits on Pi-normalized & symlink-resolved paths relative to each rule root).
  if (allRuleSets.length > 0 && (tool === "write" || tool === "edit")) {
    const targetPath = extractPathFromInput(input);
    if (targetPath !== null) {
      for (const ruleSet of allRuleSets) {
        const matched = matchProtectedPath(targetPath, policy.cwd, ruleSet.paths, ruleSet.root);
        if (matched !== null) {
          return { block: true, reason: `Blocked ${tool}: "${targetPath}" matches protected path "${matched}".` };
        }
      }
    }
  }

  // 4. Enforce protected directories and protected paths for shell execution at the OS kernel level.
  if (policy.protectedDirs.length > 0 || allRuleSets.length > 0) {
    if (tool === "powershell") {
      return { block: true, reason: "Blocked powershell: OS protected-path shell sandbox is unavailable for powershell." };
    }
    if (tool === "bash") {
      const command = extractCommandFromInput(input);
      if (command !== null) {
        const protectedWritePaths: string[] = [];
        for (const ruleSet of allRuleSets) {
          const resolved = resolveProtectedWriteSubpaths(ruleSet.root, ruleSet.paths);
          if (resolved === null) {
            return {
              block: true,
              reason: "Blocked bash: protectedPaths contains a wildcard pattern that cannot be enforced by the OS shell sandbox.",
            };
          }
          protectedWritePaths.push(...resolved);
        }
        try {
          input.command = buildSandboxedShellCommandString(
            command,
            { protectedDirs: policy.protectedDirs, protectedWritePaths },
            policy.sandboxCommandOptions,
          );
        } catch (error) {
          if (error instanceof SandboxUnavailableError) {
            return { block: true, reason: `Blocked bash: ${error.message}` };
          }
          throw error;
        }
      }
    }
  }

  return undefined;
}

function evaluateWorkerSelfJudgingSync(
  tool: string,
  input: Record<string, unknown>,
  ownTaskKeys: readonly string[],
  ownProjectIds: readonly string[],
  cardTaskKey: string | undefined,
  currentPipeline: Pipeline | undefined,
): ToolCallEventResult | undefined {
  if (tool === "factory_review") {
    return { block: true, reason: "Blocked factory_review: a worker thread cannot review work." };
  }
  if (tool === "factory_decide") {
    const cardId = typeof input.card === "string" ? input.card : undefined;
    if (cardId !== undefined && ownTaskKeys.length > 0) {
      if (cardTaskKey === undefined) {
        return { block: true, reason: `Blocked factory_decide: cannot verify ownership of card "${cardId}" for worker session.` };
      }
      if (ownTaskKeys.includes(cardTaskKey)) {
        return { block: true, reason: `Blocked factory_decide: a worker thread cannot answer cards of its own task (${cardTaskKey}).` };
      }
    }
  }
  if (tool === "factory_cancel" || tool === "factory_amend" || tool === "factory_pause" || tool === "factory_resume") {
    const key = typeof input.key === "string" ? input.key : undefined;
    if (key !== undefined && ownTaskKeys.includes(key)) {
      const verb = tool.replace("factory_", "");
      return { block: true, reason: `Blocked ${tool}: a worker thread cannot ${verb} its own task (${key}).` };
    }
  }
  if (tool === "factory_set_pipeline") {
    const key = typeof input.key === "string" ? input.key : undefined;
    if (key !== undefined && ownTaskKeys.includes(key)) {
      if (currentPipeline === undefined) {
        return { block: true, reason: `Blocked factory_set_pipeline: cannot verify gate rules for owned task (${key}).` };
      }
      let next: Pipeline;
      try {
        next = parsePipeline(input.pipeline);
      } catch {
        // Let the operation return its own pipeline validation error.
        return undefined;
      }
      if (loosens(currentPipeline, next)) {
        return {
          block: true,
          reason: `Blocked factory_set_pipeline: changing the pipeline of ${key} would loosen its gate.`,
        };
      }
    }
  }
  if (tool === "factory_set_check") {
    const project = typeof input.project === "string" ? input.project : undefined;
    if (project !== undefined && ownProjectIds.includes(project)) {
      return { block: true, reason: `Blocked factory_set_check: a worker thread cannot modify check commands for its own project (${project}).` };
    }
  }
  return undefined;
}

/**
 * Synchronous evaluation of a `tool_call` event against a pre-resolved SandboxPolicy.
 */
export function evaluateToolCall(event: Pick<ToolCallEvent, "toolName" | "input">, policy: SandboxPolicy): ToolCallEventResult | undefined {
  const tool = event.toolName;
  const input = (event.input ?? {}) as Record<string, unknown>;

  if (requiresThreadCredential(policy.role) && !policy.vouched && tool.startsWith("factory_")) {
    return {
      block: true,
      reason: `Blocked ${tool}: "${policy.role}" session lacks a vouched thread credential.`,
    };
  }

  let effectivePolicy = policy;
  if (tool === "write" || tool === "edit" || tool === "bash" || tool === "powershell") {
    if (policy.resolveProtectedPaths !== undefined) {
      const resolved = policy.resolveProtectedPaths(policy.cwd);
      if (Array.isArray(resolved) && resolved.length > 0) {
        effectivePolicy = { ...effectivePolicy, protectedPaths: mergeProtectedPaths(effectivePolicy.protectedPaths, resolved) };
      }
    }
    if (policy.resolveProtectedPathRules !== undefined) {
      const resolvedRules = policy.resolveProtectedPathRules(policy.cwd);
      if (Array.isArray(resolvedRules) && resolvedRules.length > 0) {
        effectivePolicy = {
          ...effectivePolicy,
          protectedPathRules: mergeRuleSets(effectivePolicy.protectedPathRules, resolvedRules),
        };
      }
    }
  }

  const fileOrShellBlock = evaluateFileAndShellGuards(tool, input, effectivePolicy);
  if (fileOrShellBlock !== undefined) return fileOrShellBlock;

  if (policy.role === "worker") {
    const cardId = tool === "factory_decide" && typeof input.card === "string" ? input.card : undefined;
    const rawCardKey = cardId !== undefined && policy.ownTaskKeys.length > 0 ? policy.resolveCardTaskKey?.(cardId) : undefined;
    const cardTaskKey = typeof rawCardKey === "string" ? rawCardKey : undefined;

    const taskKey = tool === "factory_set_pipeline" && typeof input.key === "string" ? input.key : undefined;
    const rawPipeline = taskKey !== undefined && policy.ownTaskKeys.includes(taskKey) ? policy.resolveTaskPipeline?.(taskKey) : undefined;
    const currentPipeline = rawPipeline !== undefined && !(rawPipeline instanceof Promise) ? rawPipeline : undefined;

    return evaluateWorkerSelfJudgingSync(tool, input, policy.ownTaskKeys, policy.ownProjectIds, cardTaskKey, currentPipeline);
  }

  return undefined;
}

/**
 * Async evaluation of a `tool_call` event: resolves live ownership, current card ownership, and current task
 * pipeline on guarded Factory tool calls so in-harness checks never rely on stale startup or UI caches.
 */
export async function evaluateToolCallAsync(
  event: Pick<ToolCallEvent, "toolName" | "input">,
  policy: SandboxPolicy,
): Promise<ToolCallEventResult | undefined> {
  const tool = event.toolName;
  const input = (event.input ?? {}) as Record<string, unknown>;

  let vouched = policy.vouched;
  let ownTaskKeys = policy.ownTaskKeys;
  let ownProjectIds = policy.ownProjectIds;

  if (
    requiresThreadCredential(policy.role) &&
    tool.startsWith("factory_") &&
    policy.resolveLiveOwnership !== undefined
  ) {
    const live = await policy.resolveLiveOwnership();
    vouched = live.vouched;
    ownTaskKeys = live.ownTaskKeys;
    ownProjectIds = live.ownProjectIds;
  }

  if (requiresThreadCredential(policy.role) && !vouched && tool.startsWith("factory_")) {
    return {
      block: true,
      reason: `Blocked ${tool}: "${policy.role}" session lacks a vouched thread credential.`,
    };
  }

  let effectivePolicy = policy;
  if (tool === "write" || tool === "edit" || tool === "bash" || tool === "powershell") {
    if (policy.resolveProtectedPaths !== undefined) {
      try {
        const dynamicPaths = await policy.resolveProtectedPaths(policy.cwd);
        if (dynamicPaths.length > 0) {
          effectivePolicy = {
            ...effectivePolicy,
            protectedPaths: mergeProtectedPaths(effectivePolicy.protectedPaths, dynamicPaths),
          };
        }
      } catch {
        // Fall back to static/env protected paths if dynamic lookup is unavailable.
      }
    }
    if (policy.resolveProtectedPathRules !== undefined) {
      try {
        const dynamicRules = await policy.resolveProtectedPathRules(policy.cwd);
        if (dynamicRules.length > 0) {
          effectivePolicy = {
            ...effectivePolicy,
            protectedPathRules: mergeRuleSets(effectivePolicy.protectedPathRules, dynamicRules),
          };
        }
      } catch {
        // Fall back to static/env protected paths if dynamic lookup is unavailable.
      }
    }
  }

  const fileOrShellBlock = evaluateFileAndShellGuards(tool, input, effectivePolicy);
  if (fileOrShellBlock !== undefined) return fileOrShellBlock;

  if (policy.role === "worker" && (tool === "factory_review" || WORKER_OWNERSHIP_TOOLS.has(tool))) {
    const cardId = tool === "factory_decide" && typeof input.card === "string" ? input.card : undefined;
    const cardTaskKey =
      cardId !== undefined && ownTaskKeys.length > 0 && policy.resolveCardTaskKey !== undefined
        ? await policy.resolveCardTaskKey(cardId)
        : undefined;

    const taskKey = tool === "factory_set_pipeline" && typeof input.key === "string" ? input.key : undefined;
    const currentPipeline =
      taskKey !== undefined && ownTaskKeys.includes(taskKey) && policy.resolveTaskPipeline !== undefined
        ? await policy.resolveTaskPipeline(taskKey)
        : undefined;

    return evaluateWorkerSelfJudgingSync(tool, input, ownTaskKeys, ownProjectIds, cardTaskKey, currentPipeline);
  }

  return undefined;
}

/** Wire `pi.on("tool_call", ...)` to enforce reviewer sandboxing, protected paths, and live self-judging blocks. */
export function registerToolCallSandbox(
  pi: Pick<ExtensionAPI, "on">,
  options: SandboxOptions = {},
): () => void {
  const resolvePolicy = (ctxCwd?: string): SandboxPolicy => {
    const raw = typeof options.policy === "function" ? options.policy() : options.policy;
    return resolveSandboxPolicy({ ...(ctxCwd === undefined ? {} : { cwd: ctxCwd }), ...raw }, options.env);
  };

  return pi.on("tool_call", (event, ctx) => {
    const policy = resolvePolicy(ctx?.cwd);
    return evaluateToolCallAsync(event, policy);
  });
}
