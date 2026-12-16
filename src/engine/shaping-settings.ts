// A project's agents for tickets: the orchestrator that shapes a ticket, and the plan-reviewer that checks it.
// Both map onto per-project role_agents ("orchestrator" and "plan-reviewer").
import { DEFAULT_REVIEWER_MODEL, DEFAULT_WORKER_MODEL, PLAN_REVIEWER_ROLE, type DefaultRoleModels } from "./pipeline.js";
import { roleAgentSchema, type RoleAgent, type RoleAgents } from "./role-agents.js";

export const ORCHESTRATOR_ROLE = "orchestrator";
export const SHAPING_REVIEWER_ROLE = PLAN_REVIEWER_ROLE;

export const agentSettingSchema = roleAgentSchema;
export type AgentSetting = RoleAgent;

export interface ShapingAgents {
  projectId: string;
  orchestrator: AgentSetting;
  reviewer: AgentSetting;
}

export function resolveShapingAgents(
  projectId: string,
  agents: RoleAgents,
  defaults?: DefaultRoleModels,
): ShapingAgents {
  const defaultOrch: AgentSetting = defaults?.worker ?? DEFAULT_WORKER_MODEL;
  const defaultRev: AgentSetting = defaults?.reviewer ?? DEFAULT_REVIEWER_MODEL;
  return {
    projectId,
    orchestrator: agents[ORCHESTRATOR_ROLE] ?? defaultOrch,
    reviewer: agents[SHAPING_REVIEWER_ROLE] ?? defaultRev,
  };
}
