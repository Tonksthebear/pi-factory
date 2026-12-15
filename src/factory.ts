// The Factory over a host: the engine, and the registry's tools registered with the host's durable threads.
import { Engine, type EngineOptions } from "./engine/engine.js";
import type { FactoryHost } from "./host/types.js";
import { OPERATIONS } from "./operations/index.js";
import { agentTools, commands, type AnyOperation, type Services } from "./operations/registry.js";

export interface Factory extends Services {
  operations: readonly AnyOperation[];
  commands: ReturnType<typeof commands>;
}

export function createFactory(host: FactoryHost, options: EngineOptions = {}, operations: readonly AnyOperation[] = OPERATIONS): Factory {
  const engine = new Engine(host, options);
  const services: Services = { engine, host };
  for (const tool of agentTools(operations, services)) host.agents.registerTool(tool);
  engine.recover();
  return { ...services, operations, commands: commands(operations, services) };
}
