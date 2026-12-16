// One registry, every surface: the durable agent tools, the `/factory` commands and the Pi extension's tools all come
// from OPERATIONS, and the Pi runtime packages stay behind the adapter modules.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Engine } from "../src/engine/engine";
import { registerDaemonFactoryExtension, registerFactoryExtension } from "../src/extension/pi-extension";
import type { FactoryHost } from "../src/host/types";
import { OPERATIONS } from "../src/operations";
import { agentTools, commands, registrationGaps, runCommandLine, splitWords, surfaceGaps, toolName, toolsFor } from "../src/operations/registry";

const services = { engine: {} as Engine, host: {} as FactoryHost };

describe("the operations registry", () => {
  it("puts every operation on each surface or says why not, once", () => {
    expect(surfaceGaps(OPERATIONS)).toEqual([]);
    for (const op of OPERATIONS) {
      expect(typeof op.writes).toBe("boolean");
      for (const surface of [op.surfaces.tool, op.surfaces.command]) if (surface !== true) expect(surface.omitted.length).toBeGreaterThan(10);
    }
  });

  it("generates the durable agent tools from the registry", () => {
    const tools = agentTools(OPERATIONS, services);
    expect(tools.map((tool) => tool.name)).toEqual(OPERATIONS.filter((op) => op.surfaces.tool === true).map(toolName));
    for (const role of ["worker", "reviewer"] as const) {
      expect(tools.filter((tool) => tool.roles.includes(role)).map((tool) => tool.name)).toEqual(toolsFor(OPERATIONS, role));
    }
    const submit = tools.find((tool) => tool.name === "factory_submit")!;
    expect(submit.roles).toEqual(["worker"]);
    expect(submit.parameters).toMatchObject({ type: "object", properties: { summary: { type: "string" }, evidence: { type: "array" } }, required: ["summary"] });
  });

  it("generates the Pi extension's tools and one /factory command with every command operation", async () => {
    const tools: string[] = [];
    const registered: string[] = [];
    let handler: ((args: string, ctx: never) => Promise<void>) | undefined;
    registerFactoryExtension(
      {
        registerTool: (tool) => void tools.push(tool.name),
        registerCommand: (name, options) => {
          registered.push(name);
          handler = options.handler as typeof handler;
        },
      },
      OPERATIONS,
      services,
    );
    expect(registered).toEqual(["factory"]);
    const all = commands(OPERATIONS, services);
    expect(registrationGaps(OPERATIONS, { tools, commands: [...all.keys()] })).toEqual({ tool: { missing: [], extra: [] }, command: { missing: [], extra: [] } });
    // The worker-only and reviewer-only operations never reach the person's session.
    expect(tools).not.toContain("factory_submit");
    expect(tools).not.toContain("factory_review");
    expect(tools).toContain("factory_create_task");
    const notes: [string, string][] = [];
    await handler!("help", { ui: { notify: (text: string, kind: string) => notes.push([kind, text]) } } as never);
    expect(notes[0]![0]).toBe("info");
    for (const name of all.keys()) expect(notes[0]![1]).toContain(`/factory ${name}`);

    // The daemon-backed Pi extension shares the same registration path and has identical surface parity.
    const daemonTools: string[] = [];
    const daemonCommands: string[] = [];
    registerDaemonFactoryExtension(
      {
        registerTool: (tool) => void daemonTools.push(tool.name),
        registerCommand: (name) => void daemonCommands.push(name),
      },
      OPERATIONS,
    );
    expect(daemonCommands).toEqual(["factory"]);
    expect(registrationGaps(OPERATIONS, { tools: daemonTools, commands: [...all.keys()] })).toEqual({ tool: { missing: [], extra: [] }, command: { missing: [], extra: [] } });
  });

  it("parses command lines into the same input the tools take", async () => {
    expect(splitWords(`create-task demo "Say hello" --proof 'a b' --proof c`)).toEqual(["create-task", "demo", "Say hello", "--proof", "a b", "--proof", "c"]);
    const seen: unknown[] = [];
    const op = OPERATIONS.find((each) => each.name === "create-task")!;
    const spy = { ...op, execute: (input: unknown) => (seen.push(input), { key: "X-1", title: "t" }) };
    const result = await runCommandLine(commands([spy], services), `create-task demo "Say hello" --brief b --proof one --proof two --pipeline '{"stages":[]}'`, null);
    expect(result).toEqual({ ok: true, text: "Created X-1: t" });
    expect(seen).toEqual([{ project: "demo", title: "Say hello", brief: "b", proof: ["one", "two"], pipeline: { stages: [] } }]);
    expect((await runCommandLine(commands([spy], services), "create-task demo", null)).ok).toBe(false);
    expect((await runCommandLine(commands([spy], services), "nope", null)).text).toMatch(/There is no \/factory nope/);
  });
});

describe("the isolation boundary", () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? files(join(dir, name)) : name.endsWith(".ts") ? [join(dir, name)] : []));
  const src = fileURLToPath(new URL("../src", import.meta.url));
  const importsOf = (file: string) => [...readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map((match) => match[1]!);

  it("imports Pi runtime packages only in src/host and src/extension", () => {
    const offenders: string[] = [];
    for (const file of files(src)) {
      const where = relative(src, file);
      for (const spec of importsOf(file)) {
        if (!spec.startsWith("@earendil-works/")) continue;
        const durable = spec.startsWith("@earendil-works/pi-durable") || spec.startsWith("@earendil-works/pi-ai") || spec.startsWith("@earendil-works/chord");
        const coding = spec.startsWith("@earendil-works/pi-coding-agent");
        const tui = spec.startsWith("@earendil-works/pi-tui");
        if (durable && where.startsWith("host/")) continue;
        if (coding && (where.startsWith("host/") || where.startsWith("extension/"))) continue;
        if (tui && where.startsWith("extension/")) continue;
        offenders.push(`${where} imports ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
    // And the adapters really are where the runtime comes in.
    expect(importsOf(join(src, "host", "pi-durable.ts"))).toContain("@earendil-works/pi-durable");
    expect(importsOf(join(src, "extension", "pi-extension.ts"))).toContain("@earendil-works/pi-coding-agent");
  });
});
