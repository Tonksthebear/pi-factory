// Host opener for the standalone pi-factoryd daemon process. Isolated in src/host/ so src/daemon/ never imports
// @earendil-works/pi-ai, @earendil-works/pi-coding-agent, or @earendil-works/pi-durable directly. Loads Pi's
// ModelRuntime from the local Pi agent directory by default; callers (such as test fixtures) may supply a custom
// Models collection.
import { join } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { DEFAULT_REVIEWER_MODEL, DEFAULT_WORKER_MODEL, modelFamily, type DefaultRoleModels } from "../engine/pipeline.js";
import { createFactory, type Factory } from "../factory.js";
import { PiPluginHost } from "./plugin-host.js";

export interface DaemonFactoryOptions {
  dataDir: string;
  socketPath: string;
  /** Optional model catalog; defaults to Pi's ModelRuntime loaded from agentDir (or getAgentDir()). */
  models?: Models;
  /** Optional Pi agent config directory (defaults to getAgentDir(), which respects PI_CODING_AGENT_DIR). */
  agentDir?: string;
  /** Optional directory for task worktrees. */
  worktreeRoot?: string;
}

export async function createDaemonModels(agentDir?: string): Promise<ModelRuntime> {
  const dir = agentDir ?? getAgentDir();
  return ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: join(dir, "models.json"),
    allowModelNetwork: false,
  });
}

function sameFamily(a: { providerId: string; model: string }, b: { providerId: string; model: string }): boolean {
  const left = modelFamily(a);
  return left !== null && left === modelFamily(b);
}

/**
 * Select default cross-family worker and reviewer models from the loaded catalog's authenticated models.
 * Reuses ModelRuntime's startup availability snapshot (and handles lookup errors non-fatally) so an
 * incomplete or unreadable auth.json never prevents pi-factoryd from opening. Keeps the built-in
 * Anthropic/OpenAI defaults when they are authenticated (or when no models are authenticated), and falls
 * back to authenticated cross-family models (such as google-ai-ultra) otherwise.
 */
export async function selectDefaultRoleModels(models: Models): Promise<DefaultRoleModels | undefined> {
  let availableModels;
  try {
    availableModels = models instanceof ModelRuntime ? models.getAvailableSnapshot() : await models.getAvailable();
  } catch {
    return undefined;
  }
  const available = availableModels.map((m) => ({ providerId: m.provider, model: m.id }));
  if (available.length === 0) return undefined;

  const hasExact = (target: { providerId: string; model: string }) =>
    available.find((m) => m.providerId === target.providerId && m.model === target.model);

  const worker =
    hasExact(DEFAULT_WORKER_MODEL) ??
    available.find((m) => m.providerId === DEFAULT_WORKER_MODEL.providerId) ??
    available[0]!;

  const defaultReviewer = hasExact(DEFAULT_REVIEWER_MODEL);
  const reviewer =
    (defaultReviewer !== undefined && !sameFamily(worker, defaultReviewer) ? defaultReviewer : undefined) ??
    available.find((m) => m.providerId !== worker.providerId && !sameFamily(worker, m)) ??
    available.find((m) => !sameFamily(worker, m)) ??
    (!sameFamily(worker, DEFAULT_REVIEWER_MODEL) ? { ...DEFAULT_REVIEWER_MODEL } : { ...DEFAULT_WORKER_MODEL });

  return { worker, reviewer };
}

export async function openDaemonFactory(options: DaemonFactoryOptions): Promise<Factory> {
  const models = options.models ?? (await createDaemonModels(options.agentDir));
  const defaultRoleModels = await selectDefaultRoleModels(models);
  // autoResume: false ensures createFactory registers tools and reconciles worktrees before resuming durable turns.
  const host = await PiPluginHost.open({ dataDir: options.dataDir, models, codingTools: true, autoResume: false });
  return createFactory(host, {
    daemonSocketPath: options.socketPath,
    ...(defaultRoleModels === undefined ? {} : { defaultRoleModels }),
    ...(options.worktreeRoot === undefined ? {} : { worktreePath: (_project, key) => join(options.worktreeRoot!, key) }),
  });
}
