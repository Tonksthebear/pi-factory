// Host opener for the standalone pi-factoryd daemon process. Isolated in src/host/ so src/daemon/ never imports
// @earendil-works/pi-ai, @earendil-works/pi-coding-agent, or @earendil-works/pi-durable directly. Loads Pi's
// ModelRuntime from the local Pi agent directory by default (PI_FACTORY_HOST_MODE=durable), or opens the pure-MIT
// ACP host adapter when PI_FACTORY_HOST_MODE=acp (with PI_FACTORY_ACP_COMMAND and optional PI_FACTORY_ACP_ARGS).
import { join } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { DEFAULT_REVIEWER_MODEL, DEFAULT_WORKER_MODEL, modelFamily, type DefaultRoleModels } from "../engine/pipeline.js";
import { createFactory, type Factory } from "../factory.js";
import {
  parseAcpArgs,
  PI_FACTORY_ACP_ARGS_ENV,
  PI_FACTORY_ACP_COMMAND_ENV,
  PI_FACTORY_HOST_MODE_ENV,
  PiPluginHost,
  resolveHostMode,
  type FactoryHostMode,
} from "./plugin-host.js";
import type { ProviderModels } from "./types.js";

export {
  parseAcpArgs,
  PI_FACTORY_ACP_ARGS_ENV,
  PI_FACTORY_ACP_COMMAND_ENV,
  PI_FACTORY_HOST_MODE_ENV,
  resolveHostMode as resolveDaemonHostMode,
};

export interface DaemonFactoryOptions {
  dataDir: string;
  socketPath: string;
  /** Optional host mode override; defaults to PI_FACTORY_HOST_MODE ("durable" | "acp"), defaulting to "durable". */
  hostMode?: FactoryHostMode;
  /** Optional ACP agent command override; defaults to PI_FACTORY_ACP_COMMAND when hostMode is "acp". */
  acpCommand?: string;
  /** Optional ACP agent arguments override; defaults to PI_FACTORY_ACP_ARGS when hostMode is "acp". */
  acpArgs?: readonly string[];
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

type RoleModelChoice = { providerId: string; model: string };

function selectPreferredRoleModels(
  available: readonly RoleModelChoice[],
): { worker: RoleModelChoice; crossFamilyReviewer: RoleModelChoice | undefined } | undefined {
  if (available.length === 0) return undefined;

  const hasExact = (target: RoleModelChoice) =>
    available.find((m) => m.providerId === target.providerId && m.model === target.model);

  const worker =
    hasExact(DEFAULT_WORKER_MODEL) ??
    available.find((m) => m.providerId === DEFAULT_WORKER_MODEL.providerId) ??
    available[0]!;

  const defaultReviewer = hasExact(DEFAULT_REVIEWER_MODEL);
  const crossFamilyReviewer =
    (defaultReviewer !== undefined && !sameFamily(worker, defaultReviewer) ? defaultReviewer : undefined) ??
    available.find((m) => m.providerId !== worker.providerId && !sameFamily(worker, m)) ??
    available.find((m) => !sameFamily(worker, m));

  return { worker, crossFamilyReviewer };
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
  const preferred = selectPreferredRoleModels(availableModels.map((m) => ({ providerId: m.provider, model: m.id })));
  if (preferred === undefined) return undefined;
  const reviewer =
    preferred.crossFamilyReviewer ??
    (!sameFamily(preferred.worker, DEFAULT_REVIEWER_MODEL) ? { ...DEFAULT_REVIEWER_MODEL } : { ...DEFAULT_WORKER_MODEL });
  return { worker: preferred.worker, reviewer };
}

function selectDefaultRoleModelsFromProviders(
  providers: readonly ProviderModels[],
): { defaults: DefaultRoleModels; singleFamily: boolean } | undefined {
  const available = providers.flatMap((provider) =>
    provider.models.map((model) => ({ providerId: provider.providerId, model: model.id })),
  );
  const preferred = selectPreferredRoleModels(available);
  if (preferred === undefined) return undefined;
  if (preferred.crossFamilyReviewer !== undefined) {
    return { defaults: { worker: preferred.worker, reviewer: preferred.crossFamilyReviewer }, singleFamily: false };
  }
  // When an ACP agent advertises only one model family, never assign an unavailable built-in model;
  // assign the available model so the Factory's independent-review gate explicitly rejects non-independent
  // same-family review and prompts the operator to configure a human-review or custom pipeline.
  return { defaults: { worker: preferred.worker, reviewer: { ...preferred.worker } }, singleFamily: true };
}

export async function openDaemonFactory(options: DaemonFactoryOptions): Promise<Factory> {
  const hostMode = resolveHostMode(options.hostMode);
  if (hostMode === "acp") {
    const host = await PiPluginHost.open({
      hostMode: "acp",
      dataDir: options.dataDir,
      ...(options.acpCommand === undefined ? {} : { command: options.acpCommand }),
      ...(options.acpArgs === undefined ? {} : { args: options.acpArgs }),
      autoResume: false,
    });
    let selected: { defaults: DefaultRoleModels; singleFamily: boolean } | undefined;
    try {
      selected = selectDefaultRoleModelsFromProviders(await host.providers.list());
    } catch {
      selected = undefined;
    }
    const factory = createFactory(host, {
      daemonSocketPath: options.socketPath,
      ...(selected === undefined ? {} : { defaultRoleModels: selected.defaults }),
      ...(options.worktreeRoot === undefined ? {} : { worktreePath: (_project, key) => join(options.worktreeRoot!, key) }),
    });
    if (selected?.singleFamily) {
      host.events.emit({
        taskKey: null,
        kind: "warning",
        actor: "factory",
        body: `ACP agent advertises only one model family (${selected.defaults.worker.providerId}/${selected.defaults.worker.model}); independent review gates require a cross-family reviewer or a human-review pipeline.`,
        at: host.now(),
      });
    }
    return factory;
  }

  const models = options.models ?? (await createDaemonModels(options.agentDir));
  const defaultRoleModels = await selectDefaultRoleModels(models);
  // autoResume: false ensures createFactory registers tools and reconciles worktrees before resuming durable turns.
  const host = await PiPluginHost.open({
    hostMode: "durable",
    dataDir: options.dataDir,
    models,
    codingTools: true,
    autoResume: false,
  });
  return createFactory(host, {
    daemonSocketPath: options.socketPath,
    ...(defaultRoleModels === undefined ? {} : { defaultRoleModels }),
    ...(options.worktreeRoot === undefined ? {} : { worktreePath: (_project, key) => join(options.worktreeRoot!, key) }),
  });
}
