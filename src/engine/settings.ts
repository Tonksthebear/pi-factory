// Project settings validators, protected-path matcher, and per-project settings handlers.
import { posix } from "node:path";
import { z } from "zod";
import { FactoryError } from "../errors.js";
import type { OverlapPolicy, ProjectRow, Store } from "../store/store.js";
import { parseRoleAgents, roleAgentSchema, roleId, roleIdSchema, type RoleAgent, type RoleAgents } from "./role-agents.js";
import { leavesRepository, normalizeGlob } from "./scheduler.js";

export const MAX_BASE_BRANCH = 200;
export const MAX_PROTECTED_PATHS = 50;
export const MAX_SHARED_PATHS = 50;
export const KEY_PREFIX_PATTERN = /^[A-Z]{2,6}$/;

/** Validate a local base branch name (without origin/ or refs/). */
export function parseBaseBranch(text: string): string {
  const name = text.trim();
  const refuse = (why: string): never => {
    throw new FactoryError(`"${name}" is not a base branch name: ${why}.`);
  };
  if (name === "") refuse("give a branch name");
  if (name.length > MAX_BASE_BRANCH) refuse(`it is longer than ${MAX_BASE_BRANCH} characters`);
  if (name.startsWith("origin/")) refuse("name the branch, without origin/");
  if (name.startsWith("refs/")) refuse("name the branch, without refs/");
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) refuse("use only letters, digits, and . _ / -");
  if (name === "HEAD" || name === "@") refuse("name a branch");
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) refuse("it cannot start with - or /, or end with / or .");
  if (name.includes("..") || name.includes("//")) refuse("it cannot contain .. or //");
  if (name.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))) refuse("no part of it can start with . or end with .lock");
  return name;
}

/** Validate and normalize a task key prefix (2 to 6 capital letters). */
export function parseKeyPrefix(text: string): string {
  const prefix = text.trim().toUpperCase();
  if (!KEY_PREFIX_PATTERN.test(prefix)) {
    throw new FactoryError(`"${text.trim()}" is not a valid task key prefix: use 2 to 6 letters.`);
  }
  return prefix;
}

export const protectedPathsSchema = z
  .array(z.string().trim().min(1, "A protected path is a glob such as migrations/**.").max(500))
  .max(MAX_PROTECTED_PATHS, `A project has at most ${MAX_PROTECTED_PATHS} protected paths.`)
  .refine((paths) => new Set(paths).size === paths.length, "Give each protected path once.");

export const sharedPathsSchema = z
  .array(z.string().trim().min(1, "A shared file is a glob such as src/engine.ts.").max(500))
  .max(MAX_SHARED_PATHS, `A project has at most ${MAX_SHARED_PATHS} shared files.`)
  .refine((paths) => new Set(paths).size === paths.length, "Give each shared file once.")
  .refine((paths) => !paths.some((glob) => leavesRepository(glob)), "A shared file is written from the repository root: a glob may not leave it (../ or /).")
  .refine((paths) => !paths.some((glob) => glob.startsWith("!")), "A shared file cannot be a negation (!): list the files that are shared.");

export const overlapPolicySchema = z.enum(["run", "wait"]);

export interface ProtectedPathHit {
  path: string;
  glob: string;
}

/** Return every changed path that matches any protected-path glob (including trailing-slash directory prefixes). */
export function matchedProtectedPaths(changedPaths: readonly string[], protectedPaths: readonly string[]): ProtectedPathHit[] {
  const hits: ProtectedPathHit[] = [];
  for (const filePath of changedPaths) {
    const cleanPath = normalizeGlob(filePath);
    for (const rawGlob of protectedPaths) {
      const trimmed = rawGlob.trim();
      if (trimmed === "") continue;
      const cleanGlob = normalizeGlob(trimmed);
      const isDirPrefix = trimmed.endsWith("/") && (cleanPath === cleanGlob || cleanPath.startsWith(`${cleanGlob}/`));
      if (isDirPrefix || posix.matchesGlob(cleanPath, cleanGlob)) {
        hits.push({ path: filePath, glob: rawGlob });
        break;
      }
    }
  }
  return hits;
}

export interface ProjectSettingsDeps {
  store: Store;
  project: (projectId: string) => ProjectRow;
  atomic: <T>(work: () => T) => T;
  event: (taskKey: string | null, kind: string, actor: string, body: string) => void;
  refuseLoosening: (by: { threadId: string; vouched?: boolean } | null, on: { projectId: string }, what: string) => void;
  schedule: () => void;
}

export const actorWords = (by: { threadId: string; vouched?: boolean } | null): string => (by === null ? "person" : `thread ${by.threadId}`);

export function createProjectSettings(deps: ProjectSettingsDeps) {
  return {
    baseBranch(projectId: string): string | null {
      return deps.project(projectId).base_branch;
    },

    setBaseBranch(projectId: string, branch: string | null, by: { threadId: string; vouched?: boolean } | null = null): { projectId: string; baseBranch: string | null } {
      const parsed = branch === null ? null : parseBaseBranch(branch);
      const result = deps.atomic(() => {
        deps.project(projectId);
        deps.store.updateProject(projectId, { base_branch: parsed });
        deps.event(
          null,
          "project_base_branch",
          actorWords(by),
          parsed === null ? `Cleared base branch for ${projectId} (uses repo default).` : `Project ${projectId} base branch set to ${parsed}.`,
        );
        return { projectId, baseBranch: parsed };
      });
      deps.schedule();
      return result;
    },

    projectLimit(projectId: string): number | null {
      return deps.project(projectId).max_workers;
    },

    setProjectLimit(projectId: string, maxWorkers: number | null, by: { threadId: string; vouched?: boolean } | null = null): { projectId: string; limit: number | null } {
      if (maxWorkers !== null && (!Number.isInteger(maxWorkers) || maxWorkers < 1)) {
        throw new FactoryError('Give a whole number of at least 1, or "none".');
      }
      const result = deps.atomic(() => {
        deps.project(projectId);
        deps.store.updateProject(projectId, { max_workers: maxWorkers });
        deps.event(
          null,
          "project_limit",
          actorWords(by),
          maxWorkers === null ? `Removed concurrency limit for ${projectId}.` : `Project ${projectId} concurrency limit set to ${maxWorkers}.`,
        );
        return { projectId, limit: maxWorkers };
      });
      deps.schedule();
      return result;
    },

    roleAgents(projectId: string): RoleAgents {
      deps.project(projectId);
      return parseRoleAgents(deps.store.projectRoleAgents(projectId));
    },

    setRoleAgent(
      projectId: string,
      role: string,
      agent: RoleAgent | null,
      by: { threadId: string; vouched?: boolean } | null = null,
    ): { projectId: string; role: string; agent: RoleAgent | null; agents: RoleAgents } {
      const normalizedRole = roleId(role.trim());
      const roleCheck = roleIdSchema.safeParse(normalizedRole);
      if (!roleCheck.success) throw new FactoryError(roleCheck.error.issues[0]!.message);
      let validatedAgent: RoleAgent | null = null;
      if (agent !== null) {
        const agentCheck = roleAgentSchema.safeParse(agent);
        if (!agentCheck.success) {
          throw new FactoryError(`The role agent is not valid: ${agentCheck.error.issues.map((issue) => `${issue.path.join(".") || "agent"}: ${issue.message}`).join("; ")}`);
        }
        validatedAgent = agentCheck.data;
      }
      return deps.atomic(() => {
        deps.project(projectId);
        deps.refuseLoosening(by, { projectId }, `Changing role agent ${normalizedRole}`);
        deps.store.setProjectRoleAgent(projectId, normalizedRole, validatedAgent === null ? null : JSON.stringify(validatedAgent));
        deps.event(
          null,
          "project_role_agent",
          actorWords(by),
          validatedAgent === null
            ? `Cleared role agent override for ${normalizedRole} in ${projectId}.`
            : `Set role agent for ${normalizedRole} in ${projectId} to ${validatedAgent.providerId}/${validatedAgent.model}.`,
        );
        return { projectId, role: normalizedRole, agent: validatedAgent, agents: parseRoleAgents(deps.store.projectRoleAgents(projectId)) };
      });
    },

    keyPrefix(projectId: string): { projectId: string; keyPrefix: string; nextSeq: number; nextKey: string } {
      const project = deps.project(projectId);
      const nextSeq = deps.store.prefixNextSeq(project.key_prefix);
      return { projectId, keyPrefix: project.key_prefix, nextSeq, nextKey: `${project.key_prefix}-${nextSeq}` };
    },

    setKeyPrefix(projectId: string, prefix: string, by: { threadId: string; vouched?: boolean } | null = null): { projectId: string; keyPrefix: string; nextSeq: number; nextKey: string } {
      const normalized = parseKeyPrefix(prefix);
      return deps.atomic(() => {
        deps.project(projectId);
        const conflict = deps.store.projectByKeyPrefix(normalized);
        if (conflict !== null && conflict.id !== projectId) {
          throw new FactoryError(`The task key prefix ${normalized} is already used by project ${conflict.id}.`);
        }
        deps.store.updateProject(projectId, { key_prefix: normalized });
        deps.event(null, "project_key_prefix", actorWords(by), `Project ${projectId} task key prefix set to ${normalized}.`);
        const nextSeq = deps.store.prefixNextSeq(normalized);
        return { projectId, keyPrefix: normalized, nextSeq, nextKey: `${normalized}-${nextSeq}` };
      });
    },

    protectedPaths(projectId: string): string[] {
      return JSON.parse(deps.project(projectId).protected_paths_json) as string[];
    },

    setProtectedPaths(
      projectId: string,
      update: { add?: readonly string[]; remove?: readonly string[]; clear?: boolean },
      by: { threadId: string; vouched?: boolean } | null = null,
    ): { projectId: string; protectedPaths: string[] } {
      return deps.atomic(() => {
        const project = deps.project(projectId);
        const current = JSON.parse(project.protected_paths_json) as string[];
        const removing = update.clear === true || (update.remove !== undefined && update.remove.length > 0);
        if (removing) deps.refuseLoosening(by, { projectId }, `Removing protected paths of ${projectId}`);
        const removed = new Set(update.clear === true ? current : (update.remove ?? []).map((glob) => glob.trim()));
        const missing = [...removed].filter((glob) => !current.includes(glob));
        if (missing.length > 0) throw new FactoryError(`The project ${projectId} has no protected path ${missing.join(", ")}.`);
        const kept = current.filter((glob) => !removed.has(glob));
        const added = (update.add ?? []).map((glob) => glob.trim()).filter((glob, index, all) => !kept.includes(glob) && all.indexOf(glob) === index);
        const next = [...kept, ...added];
        const parsed = protectedPathsSchema.safeParse(next);
        if (!parsed.success) throw new FactoryError(parsed.error.issues[0]!.message);
        deps.store.updateProject(projectId, { protected_paths_json: JSON.stringify(parsed.data) });
        deps.event(null, "project_protected_paths", actorWords(by), `Updated protected paths for ${projectId} (${parsed.data.length} globs).`);
        return { projectId, protectedPaths: parsed.data };
      });
    },

    sharedPaths(projectId: string): string[] {
      return JSON.parse(deps.project(projectId).shared_paths_json) as string[];
    },

    setSharedPaths(projectId: string, globs: readonly string[], by: { threadId: string; vouched?: boolean } | null = null): { projectId: string; sharedPaths: string[] } {
      const parsed = sharedPathsSchema.safeParse(globs);
      if (!parsed.success) throw new FactoryError(parsed.error.issues[0]!.message);
      const result = deps.atomic(() => {
        deps.project(projectId);
        deps.store.updateProject(projectId, { shared_paths_json: JSON.stringify(parsed.data) });
        deps.event(null, "project_shared_paths", actorWords(by), `Updated shared paths for ${projectId} (${parsed.data.length} globs).`);
        return { projectId, sharedPaths: parsed.data };
      });
      deps.schedule();
      return result;
    },

    overlapPolicy(projectId: string): OverlapPolicy {
      return deps.project(projectId).overlap_policy;
    },

    setOverlapPolicy(projectId: string, policy: OverlapPolicy, by: { threadId: string; vouched?: boolean } | null = null): { projectId: string; overlapPolicy: OverlapPolicy } {
      const parsed = overlapPolicySchema.safeParse(policy);
      if (!parsed.success) throw new FactoryError('The overlap policy is "run" or "wait".');
      const result = deps.atomic(() => {
        deps.project(projectId);
        deps.store.updateProject(projectId, { overlap_policy: parsed.data });
        deps.event(null, "project_overlap_policy", actorWords(by), `Project ${projectId} overlap policy set to ${parsed.data}.`);
        return { projectId, overlapPolicy: parsed.data };
      });
      deps.schedule();
      return result;
    },
  };
}
