// Per-project role agent overrides: a pipeline holds the steps, and the project chooses who runs each role.
// Precedence: project role-agent override -> pipeline's own role/respondent values.
import { z } from "zod";
import { BUILDER_ROLE, LEGACY_BUILDER_ROLE, type GateItem, type Pipeline, type Stage } from "./pipeline.js";

export const PERMISSION_MODES = ["accept-edits", "auto", "full"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const REASONING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

export const roleIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/, "A role id is lowercase letters, digits, - and _.");

export const roleAgentSchema = z
  .object({
    providerId: z.string().trim().min(1).max(60),
    model: z.string().trim().min(1).max(80),
    reasoningLevel: z.enum(REASONING_LEVELS).optional(),
    permissionMode: z.enum(PERMISSION_MODES).optional(),
  })
  .strict();
export type RoleAgent = z.infer<typeof roleAgentSchema>;

export type RoleAgents = Record<string, RoleAgent>;

/** Normalize legacy "worker" role id to "builder". */
export const roleId = (role: string): string => (role === LEGACY_BUILDER_ROLE ? BUILDER_ROLE : role);

export function parseRoleAgents(stored: Record<string, string>): RoleAgents {
  const agents: RoleAgents = {};
  const entries = Object.entries(stored).sort(([a], [b]) => Number(a === LEGACY_BUILDER_ROLE) - Number(b === LEGACY_BUILDER_ROLE));
  for (const [role, json] of entries) {
    if (role === LEGACY_BUILDER_ROLE && agents[BUILDER_ROLE] !== undefined) continue;
    let value: unknown;
    try {
      value = JSON.parse(json);
    } catch {
      continue;
    }
    const parsed = roleAgentSchema.safeParse(value);
    if (parsed.success) agents[roleId(role)] = parsed.data;
  }
  return agents;
}

type RoleValues = {
  providerId: string;
  model: string;
  reasoningLevel?: string | undefined;
  permissionMode?: PermissionMode | undefined;
};

function applied<T extends RoleValues>(values: T, agent: RoleAgent): T {
  const { providerId: _p, model: _m, reasoningLevel: _r, permissionMode: _pm, ...rest } = values;
  return { ...rest, ...agent } as T;
}

/** Apply project role-agent overrides to every stage role and agent reviewer respondent in a pipeline. */
export function withRoleAgents(pipeline: Pipeline, agents: RoleAgents): Pipeline {
  if (Object.keys(agents).length === 0) return pipeline;
  let changed = false;
  const stages = pipeline.stages.map((stage): Stage => {
    const stageAgent = agents[roleId(stage.role.id)];
    if (stageAgent !== undefined) changed = true;
    const gate = stage.gate.map((item): GateItem => {
      if (item.kind !== "question" || item.askedOf.kind !== "agent") return item;
      const respAgent = agents[roleId(item.askedOf.role)];
      if (respAgent === undefined) return item;
      changed = true;
      return { ...item, askedOf: applied(item.askedOf, respAgent) };
    });
    return {
      ...stage,
      role: stageAgent === undefined ? stage.role : applied(stage.role, stageAgent),
      gate,
    };
  });
  return changed ? { ...pipeline, stages } : pipeline;
}

export function describeAgent(agent: RoleAgent): string {
  const extras = [agent.reasoningLevel, agent.permissionMode === undefined ? undefined : `${agent.permissionMode} permissions`].filter((part): part is string => part !== undefined);
  return `${agent.providerId} ${agent.model}${extras.length === 0 ? "" : ` (${extras.join(", ")})`}`;
}
