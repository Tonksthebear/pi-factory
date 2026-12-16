// The operation registry: every Factory operation an agent tool or a `/factory` command can do, defined once. Each
// operation declares its input (one zod schema), which thread roles see its tool, whether it writes, what it does and
// how its result reads. Generators make the surfaces from it: durable agent tools (agentTools, for FactoryHost.agents),
// command handlers (commands, for `/factory` and a CLI), and the Pi extension (src/extension) builds on both. A parity
// test fails when an operation is on one surface only and does not say why.
import { z } from "zod";
import type { Actor, Engine } from "../engine/engine.js";
import { FactoryError } from "../errors.js";
import type { AgentTool, FactoryHost } from "../host/types.js";

/** What an operation works with. */
export interface Services {
  engine: Engine;
  host: FactoryHost;
}

/**
 * Which threads see an operation's tool: any (every thread, and the person's own Pi session), worker (a task's
 * worker), reviewer (a gate's independent reviewer).
 */
export type Role = "any" | "worker" | "reviewer" | "orchestrator";

/** On a surface (true), or not, with the reason. */
export type Surface = true | { omitted: string };

export interface Operation<I extends z.ZodObject = z.ZodObject, R = unknown> {
  /** The command name, kebab-case: `/factory <name>`. */
  name: string;
  /** One line, for help. */
  summary: string;
  /** For the model: what the tool does and when to use it. */
  description: string;
  input: I;
  /** Fields a command takes as positionals, in order. */
  positionals?: Extract<keyof z.output<I>, string>[];
  roles: Role[];
  surfaces: { tool: Surface; command: Surface };
  writes: boolean;
  execute(input: z.output<I>, by: Actor, services: Services): R | Promise<R>;
  format(result: R): string;
}

export type AnyOperation = Operation<z.ZodObject, any>;

/** Declares one operation; the types flow from `input` into `execute`. */
export const operation = <I extends z.ZodObject, R>(op: Operation<I, R>): AnyOperation => op as unknown as AnyOperation;

export const toolName = (op: AnyOperation) => `factory_${op.name.replace(/-/g, "_")}`;
const onSurface = (surface: Surface) => surface === true;
const ROLES: readonly Role[] = ["any", "worker", "reviewer", "orchestrator"];
/**
 * Whether a thread of `role` sees the operation's tool. "any" reaches the person's session and workers, never a
 * reviewer: a reviewer judges one gate item and gets only the operations that name its role.
 */
export const seenBy = (op: AnyOperation, role: Role) => op.roles.includes(role) || (op.roles.includes("any") && role !== "reviewer");

/** The JSON Schema of an operation's input, for a tool's parameters. */
export function parametersOf(op: AnyOperation): Record<string, unknown> {
  const { $schema: _schema, ...schema } = z.toJSONSchema(op.input, { io: "input" }) as Record<string, unknown>;
  return schema;
}

const issuesText = (error: z.ZodError) => error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ");

/** Parse and validate operation input once using the operation's Zod schema. */
export function parseOperationInput(op: AnyOperation, input: unknown): { ok: true; data: unknown } | { ok: false; error: string } {
  const parsed = op.input.safeParse(input ?? {});
  if (!parsed.success) return { ok: false, error: `The input is not valid: ${issuesText(parsed.error)}` };
  return { ok: true, data: parsed.data };
}

// ── the tool generator ──────────────────────────────────────────────────────────────────────────────────────────

/** The agent tools of the operations: a refusal returns as a tool error the agent can act on. */
export function agentTools(operations: readonly AnyOperation[], services: Services): AgentTool[] {
  return operations.filter((op) => onSurface(op.surfaces.tool)).map((op) => ({
    name: toolName(op),
    description: op.description,
    parameters: parametersOf(op),
    roles: ROLES.filter((role) => seenBy(op, role)),
    execute: async (args, call) => {
      if (call.signal?.aborted) return { text: "The call was cancelled before it ran: nothing changed.", isError: true };
      const parsed = parseOperationInput(op, args);
      if (!parsed.ok) return { text: parsed.error, isError: true };
      try {
        return { text: op.format(await op.execute(parsed.data as never, { threadId: call.threadId }, services)), isError: false };
      } catch (error) {
        if (error instanceof FactoryError) return { text: error.message, isError: true };
        throw error;
      }
    },
  }));
}

/** The tool names a thread of a role sees. */
export const toolsFor = (operations: readonly AnyOperation[], role: Role) => operations.filter((op) => onSurface(op.surfaces.tool) && seenBy(op, role)).map(toolName);

// ── the command generator ───────────────────────────────────────────────────────────────────────────────────────

export interface CommandResult {
  ok: boolean;
  text: string;
}

export interface Command {
  name: string;
  summary: string;
  usage: string;
  run(argv: readonly string[], by: Actor): Promise<CommandResult>;
}

const kebab = (field: string) => field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

function unwrap(schema: z.ZodType): z.ZodType {
  let inner = schema;
  while (inner instanceof z.ZodOptional || inner instanceof z.ZodDefault) inner = inner.unwrap() as z.ZodType;
  return inner;
}

/** A command-line value as the field takes it: a number, a boolean, a list, or JSON for an object. */
function coerce(schema: z.ZodType, value: string, previous: unknown): unknown {
  const inner = unwrap(schema);
  if (inner instanceof z.ZodNumber) return Number(value);
  if (inner instanceof z.ZodBoolean) return value !== "false";
  if (inner instanceof z.ZodUnion) {
    const options = inner.options as z.ZodType[];
    if (options.some((opt) => unwrap(opt) instanceof z.ZodNumber) && value.trim() !== "" && Number.isFinite(Number(value))) {
      return Number(value);
    }
    return value;
  }
  if (inner instanceof z.ZodArray) {
    const element = unwrap(inner.element as z.ZodType);
    const item = element instanceof z.ZodString || element instanceof z.ZodEnum ? value : JSON.parse(value);
    return [...(Array.isArray(previous) ? previous : []), item];
  }
  if (inner instanceof z.ZodObject || inner instanceof z.ZodRecord || inner instanceof z.ZodUnknown) return JSON.parse(value);
  return value;
}

/** Split a command line into words: spaces separate, quotes group. */
export function splitWords(line: string): string[] {
  const words: string[] = [];
  const pattern = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  for (const match of line.matchAll(pattern)) words.push(match[1]?.replace(/\\(.)/g, "$1") ?? match[2] ?? match[3]!);
  return words;
}

function formatCommandUsage(op: AnyOperation): string {
  const shape = op.input.shape as Record<string, z.ZodType>;
  const positionals = (op.positionals ?? []) as string[];
  return [
    `/factory ${op.name}`,
    ...positionals.map((field) => `<${kebab(field)}>`),
    ...Object.keys(shape)
      .filter((field) => !positionals.includes(field))
      .map((field) => `[--${kebab(field)} <value>]`),
  ].join(" ");
}

export function parseCommandArgs<I extends z.ZodObject<z.ZodRawShape>>(
  op: Operation<I, unknown>,
  argv: readonly string[],
): { ok: true; data: z.infer<I> } | { ok: false; error: string } {
  const shape = op.input.shape as Record<string, z.ZodType>;
  const positionals = (op.positionals ?? []) as string[];
  const fieldOf = new Map(Object.keys(shape).map((field) => [kebab(field), field]));
  const usage = formatCommandUsage(op);
  const raw: Record<string, unknown> = {};
  const bare: string[] = [];
  try {
    for (let index = 0; index < argv.length; index += 1) {
      const word = argv[index]!;
      if (!word.startsWith("--")) {
        bare.push(word);
        continue;
      }
      const field = fieldOf.get(word.slice(2));
      if (field === undefined) return { ok: false, error: `Unknown option ${word}. Usage: ${usage}` };
      const isFlag =
        unwrap(shape[field]!) instanceof z.ZodBoolean &&
        (argv[index + 1] === undefined || argv[index + 1]!.startsWith("--"));
      raw[field] = isFlag ? true : coerce(shape[field]!, argv[++index] ?? "", raw[field]);
    }
    if (bare.length > positionals.length) return { ok: false, error: `Too many arguments. Usage: ${usage}` };
    bare.forEach((value, index) => (raw[positionals[index]!] = coerce(shape[positionals[index]!]!, value, undefined)));
  } catch (error) {
    return { ok: false, error: `A value is not valid JSON: ${(error as Error).message}` };
  }
  const parsed = op.input.safeParse(raw);
  if (!parsed.success) return { ok: false, error: `The input is not valid: ${issuesText(parsed.error)}\nUsage: ${usage}` };
  return { ok: true, data: parsed.data as z.infer<I> };
}

export function command(op: AnyOperation, services: Services): Command {
  const usage = formatCommandUsage(op);
  return {
    name: op.name,
    summary: op.summary,
    usage,
    async run(argv, by) {
      const parsed = parseCommandArgs(op, argv);
      if (!parsed.ok) return { ok: false, text: parsed.error };
      try {
        return { ok: true, text: op.format(await op.execute(parsed.data, by, services)) };
      } catch (error) {
        if (error instanceof FactoryError) return { ok: false, text: error.message };
        throw error;
      }
    },
  };
}

/** Every command of the operations, by name. */
export function commands(operations: readonly AnyOperation[], services: Services): Map<string, Command> {
  return new Map(operations.filter((op) => onSurface(op.surfaces.command)).map((op) => [op.name, command(op, services)]));
}

/** Run one parsed `/factory` command word list: the first word names the operation. */
export async function runCommandWords(all: Map<string, Command>, words: readonly string[], by: Actor): Promise<CommandResult> {
  const [name, ...argv] = words;
  if (name === undefined || name === "help") {
    return { ok: true, text: [...all.values()].map((each) => `${each.usage}\n    ${each.summary}`).join("\n") };
  }
  const found = all.get(name);
  if (found === undefined) return { ok: false, text: `There is no /factory ${name}. Try /factory help.` };
  return found.run(argv, by);
}

/** Run one `/factory` line: the first word names the operation. */
export async function runCommandLine(all: Map<string, Command>, line: string, by: Actor): Promise<CommandResult> {
  return runCommandWords(all, splitWords(line), by);
}

// ── parity ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Operations off a surface with no reason, and names that two operations share. */
export function surfaceGaps(operations: readonly AnyOperation[]): string[] {
  const gaps: string[] = [];
  for (const op of operations) {
    for (const surface of ["tool", "command"] as const) {
      const value = op.surfaces[surface] as Surface | false;
      if (value === false || (typeof value === "object" && value.omitted.trim() === "")) gaps.push(`${op.name} is not on the ${surface} surface and does not say why.`);
    }
  }
  const names = operations.map((op) => op.name);
  for (const name of names.filter((name, index) => names.indexOf(name) !== index)) gaps.push(`Two operations are named ${name}.`);
  return gaps;
}

/** What was registered against what the registry expects, on each surface. */
export function registrationGaps(operations: readonly AnyOperation[], registered: { tools: readonly string[]; commands: readonly string[] }, role: Role = "any") {
  const compare = (expected: string[], actual: readonly string[]) => ({
    missing: expected.filter((name) => !actual.includes(name)).sort(),
    extra: actual.filter((name, index) => !expected.includes(name) || actual.indexOf(name) !== index).sort(),
  });
  return {
    tool: compare(toolsFor(operations, role), registered.tools),
    command: compare(operations.filter((op) => onSurface(op.surfaces.command)).map((op) => op.name), registered.commands),
  };
}
