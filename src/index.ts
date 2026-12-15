export const PI_FACTORY_VERSION = "0.1.0";

export { DaemonAlreadyRunningError, DaemonClient, DaemonLock, DaemonServer, PI_FACTORY_HUMAN_TOKEN_ENV, daemonPaths, defaultDaemonSpawn, defaultDataDir, ensureDaemon, type DaemonClientOptions, type DaemonPaths, type DaemonServerOptions, type DaemonStatus, type EnsureDaemonOptions } from "./daemon/index.js";
export { Engine, PI_FACTORY_SOCKET_ENV, PI_FACTORY_TOKEN_ENV, type Actor, type EngineOptions, type TaskDetail } from "./engine/engine.js";
export {
  BUILTIN_PIPELINE_IDS,
  builtinPipeline,
  builtinPipelines,
  defaultPipeline,
  describePipeline,
  expandProjectChecks,
  isBuiltinPipelineId,
  localAutoPipeline,
  MAX_AUTHORED_GATE_ITEMS,
  MAX_PROJECT_CHECKS,
  modelFamily,
  parseExpandedPipeline,
  parsePipeline,
  parseSavedPipeline,
  planPipeline,
  planVerifyPipeline,
  PROTECTED_PATHS_RESULT_ID,
  spikePipeline,
  type BuiltinPipelineId,
  type Pipeline,
  type PipelineInput,
  type SavedPipeline,
} from "./engine/pipeline.js";
export { createPipelineLibrary, type PipelineLibraryDeps, type PipelineListEntry, type ResolvedDefaultPipeline } from "./engine/pipeline-library.js";
export { describeAgent, parseRoleAgents, PERMISSION_MODES, REASONING_LEVELS, roleAgentSchema, roleId, withRoleAgents, type PermissionMode, type ReasoningLevel, type RoleAgent, type RoleAgents } from "./engine/role-agents.js";
export { globsOverlap, leavesRepository, normalizeGlob, pickReadyTasks, sameBase, scopesOverlap, tasksMeet, withinShared, type SchedulableTask } from "./engine/scheduler.js";
export { createProjectSettings, matchedProtectedPaths, overlapPolicySchema, parseBaseBranch, parseKeyPrefix, protectedPathsSchema, sharedPathsSchema, type ProjectSettingsDeps } from "./engine/settings.js";
export { formatSwapThreadResult, SWAP_ROLES, type RoleBinding, type RoleSwapAdapter, type SwapThreadInput, type SwapThreadResult } from "./engine/role-swap.js";
export { StopManager, type StopAttemptOutcome } from "./engine/stops.js";
export { FactoryError, Forbidden } from "./errors.js";
export { createFactory, type Factory } from "./factory.js";
export { default as piFactoryExtension, registerDaemonFactoryExtension, registerFactoryExtension, registerToolCallSandbox, WatchDeliveryController } from "./extension/index.js";
export { PiPluginHost, type PiPluginHostOptions } from "./host/plugin-host.js";
export type { FactoryHost, StopIfIdleResult } from "./host/types.js";
export { OPERATIONS } from "./operations/index.js";
export { MIGRATIONS } from "./store/migrations.js";
