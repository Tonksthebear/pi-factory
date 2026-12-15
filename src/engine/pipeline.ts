// A pipeline is what a task runs through: ordered work stages, then an optional local merge. Each work stage has a
// role (the worker's model) and a gate: ordered items that must all pass before the task moves on.
//
//   check           a project command that must exit 0 in the task's checkout
//   project-checks  placeholder expanded to the project's check commands when a task is created
//   question        a prompt asked of a respondent: an agent reviewer of another model family, or the person (a card)
//
// The gate stops at its first failing item, so a cheap check runs before a reviewer spends tokens. A failed item sends
// its findings to the worker and the stage goes on with a new round.
import { z } from "zod";
import { FactoryError } from "../errors.js";

const id = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/, "Use lowercase letters, digits, - and _.");
const label = z.string().trim().min(1).max(80);
const modelChoice = {
  providerId: z.string().trim().min(1),
  model: z.string().trim().min(1),
  reasoningLevel: z.string().trim().min(1).max(40).optional(),
  permissionMode: z.enum(["accept-edits", "auto", "full"]).optional(),
};

export const BUILDER_ROLE = "builder";
export const LEGACY_BUILDER_ROLE = "worker";
export const REVIEWER_ROLE = "reviewer";
export const PLANNER_ROLE = "planner";
export const PLAN_REVIEWER_ROLE = "plan-reviewer";
export const RESEARCHER_ROLE = "researcher";

/** Default cross-family models present in pi-ai's built-in model catalog; projects override these via role-agents. */
export const DEFAULT_WORKER_MODEL = { providerId: "anthropic", model: "claude-sonnet-4-6" } as const;
export const DEFAULT_REVIEWER_MODEL = { providerId: "openai", model: "gpt-5.2" } as const;

export interface DefaultRoleModels {
  worker: { providerId: string; model: string };
  reviewer: { providerId: string; model: string };
}

export const MAX_GATE_ID_LENGTH = 40;
export const MAX_AUTHORED_GATE_ITEMS = 12;
export const MAX_PROJECT_CHECKS = 10;
export const PROTECTED_PATHS_RESULT_ID = "__protected_paths__";

export const respondentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("agent"), role: id, ...modelChoice }).strict(),
  z.object({ kind: z.literal("human") }).strict(),
]);
export type Respondent = z.infer<typeof respondentSchema>;

export const checkItemSchema = z
  .object({
    kind: z.literal("check"),
    id,
    label,
    /** A project check command by name (the project's check commands), or a command given here. */
    check: z.string().min(1).max(60).optional(),
    command: z.string().min(1).max(2000).optional(),
  })
  .strict()
  .refine((item) => (item.check === undefined) !== (item.command === undefined), "Give a check item either check or command.");
export type CheckItem = z.infer<typeof checkItemSchema>;

export const projectChecksItemSchema = z
  .object({
    kind: z.literal("project-checks"),
    id,
    label,
  })
  .strict();
export type ProjectChecksItem = z.infer<typeof projectChecksItemSchema>;

export const childrenDoneItemSchema = z
  .object({
    kind: z.literal("children-done"),
    id,
    label,
  })
  .strict();
export type ChildrenDoneItem = z.infer<typeof childrenDoneItemSchema>;

export const questionItemSchema = z
  .object({
    kind: z.literal("question"),
    id,
    label,
    prompt: z.string().min(1).max(4000),
    askedOf: respondentSchema,
  })
  .strict();
export type QuestionItem = z.infer<typeof questionItemSchema>;

export const gateItemSchema = z.union([checkItemSchema, projectChecksItemSchema, childrenDoneItemSchema, questionItemSchema]);
export type GateItem = z.infer<typeof gateItemSchema>;

export const stageSchema = z
  .object({
    id,
    label,
    role: z.object({ id, ...modelChoice }).strict(),
    instructions: z.string().max(4000).default(""),
    /** The worker's submit must give evidence for every proof of the task. */
    evidence: z.boolean().default(true),
    gate: z.array(gateItemSchema).max(MAX_AUTHORED_GATE_ITEMS).default([]),
  })
  .strict();
export type Stage = z.infer<typeof stageSchema>;

const expandedStageSchema = stageSchema.extend({
  gate: z.array(gateItemSchema).default([]),
});

export const pipelineSchema = z
  .object({
    id: id.optional(),
    label: label.optional(),
    stages: z.array(stageSchema).min(1).max(8),
    merge: z.enum(["local", "none"]).default("local"),
  })
  .strict();
export type Pipeline = z.infer<typeof pipelineSchema>;
export type PipelineInput = z.input<typeof pipelineSchema>;

const expandedPipelineSchema = pipelineSchema.extend({
  stages: z.array(expandedStageSchema).min(1).max(8),
});

export const savedPipelineSchema = pipelineSchema.extend({
  id,
  label,
});
export type SavedPipeline = z.infer<typeof savedPipelineSchema>;

export const BUILTIN_PIPELINE_IDS = ["default", "local-auto", "plan", "plan-verify", "spike"] as const;
export type BuiltinPipelineId = (typeof BUILTIN_PIPELINE_IDS)[number];

/** Built-in default preset: build -> project checks -> cross-family review -> human ready-to-merge card -> local merge. */
export function defaultPipeline(defaults?: DefaultRoleModels): SavedPipeline {
  const worker = defaults?.worker ?? DEFAULT_WORKER_MODEL;
  const reviewer = defaults?.reviewer ?? DEFAULT_REVIEWER_MODEL;
  return savedPipelineSchema.parse({
    id: "default",
    label: "Build, check, review, approve, and merge locally",
    merge: "local",
    stages: [
      {
        id: "build",
        label: "Build",
        role: { id: BUILDER_ROLE, ...worker },
        evidence: true,
        gate: [
          { kind: "project-checks", id: "checks", label: "Project checks" },
          {
            kind: "question",
            id: "review",
            label: "Independent review",
            prompt: "Does this change meet the brief, every acceptance criterion, and every instruction the human gave during the task?",
            askedOf: { kind: "agent", role: REVIEWER_ROLE, ...reviewer },
          },
          {
            kind: "question",
            id: "ready",
            label: "Ready to merge",
            prompt: "Project checks and independent review passed. Merge this change into the base branch?",
            askedOf: { kind: "human" },
          },
        ],
      },
    ],
  });
}

/** Built-in local-auto preset: build -> project checks -> cross-family review -> local auto-merge (no human card). */
export function localAutoPipeline(defaults?: DefaultRoleModels): SavedPipeline {
  const worker = defaults?.worker ?? DEFAULT_WORKER_MODEL;
  const reviewer = defaults?.reviewer ?? DEFAULT_REVIEWER_MODEL;
  return savedPipelineSchema.parse({
    id: "local-auto",
    label: "Build, check, review, and auto-merge locally",
    merge: "local",
    stages: [
      {
        id: "build",
        label: "Build",
        role: { id: BUILDER_ROLE, ...worker },
        evidence: true,
        gate: [
          { kind: "project-checks", id: "checks", label: "Project checks" },
          {
            kind: "question",
            id: "review",
            label: "Independent review",
            prompt: "Does this change meet the brief, every acceptance criterion, and every instruction the human gave during the task? Approving merges it locally.",
            askedOf: { kind: "agent", role: REVIEWER_ROLE, ...reviewer },
          },
        ],
      },
    ],
  });
}

/** Built-in plan preset: plan -> plan review, no merge. */
export function planPipeline(defaults?: DefaultRoleModels): SavedPipeline {
  const worker = defaults?.worker ?? DEFAULT_WORKER_MODEL;
  const reviewer = defaults?.reviewer ?? DEFAULT_REVIEWER_MODEL;
  return savedPipelineSchema.parse({
    id: "plan",
    label: "Plan and review",
    merge: "none",
    stages: [
      {
        id: "plan",
        label: "Plan",
        role: { id: PLANNER_ROLE, ...worker },
        instructions: "Read the brief and repository, then propose concrete tasks with clear scope, ordering, and acceptance criteria.",
        evidence: true,
        gate: [
          {
            kind: "question",
            id: "review",
            label: "Plan review",
            prompt: "Review the proposed plan against the brief and every acceptance criterion. Approve when there are no open findings.",
            askedOf: { kind: "agent", role: PLAN_REVIEWER_ROLE, ...reviewer },
          },
        ],
      },
    ],
  });
}

/** Built-in plan-verify preset: plan -> goal child execution -> goal verification, no merge. */
export function planVerifyPipeline(defaults?: DefaultRoleModels): SavedPipeline {
  const worker = defaults?.worker ?? DEFAULT_WORKER_MODEL;
  const planStage = planPipeline(defaults).stages[0]!;
  return savedPipelineSchema.parse({
    id: "plan-verify",
    label: "Plan, execute goal children, and verify goal",
    merge: "none",
    stages: [
      planStage,
      {
        id: "execute",
        label: "Execute goal children",
        role: { id: PLANNER_ROLE, ...worker },
        instructions: "Create child tasks with parentKey set to this goal's key and wait until every child task ends, then submit the child task outcomes.",
        evidence: true,
        gate: [{ kind: "children-done", id: "children", label: "Goal child tasks completed" }],
      },
      {
        id: "verify",
        label: "Verify goal",
        role: { id: PLANNER_ROLE, ...worker },
        instructions: "Check every acceptance criterion of the goal against the completed child tasks and submit evidence for each.",
        evidence: true,
        gate: [
          {
            kind: "question",
            id: "met",
            label: "Goal met",
            prompt: "Every child task for this goal has ended. Is the goal met?",
            askedOf: { kind: "human" },
          },
        ],
      },
    ],
  });
}

/** Built-in spike preset: explore and report, cross-family finding review and human acceptance, no merge. */
export function spikePipeline(defaults?: DefaultRoleModels): SavedPipeline {
  const worker = defaults?.worker ?? DEFAULT_WORKER_MODEL;
  const reviewer = defaults?.reviewer ?? DEFAULT_REVIEWER_MODEL;
  return savedPipelineSchema.parse({
    id: "spike",
    label: "Spike: explore and report",
    merge: "none",
    stages: [
      {
        id: "explore",
        label: "Explore",
        role: { id: RESEARCHER_ROLE, ...worker },
        instructions: "Explore the question in the brief and report your findings with evidence. Do not merge changes.",
        evidence: true,
        gate: [
          {
            kind: "question",
            id: "review",
            label: "Independent review of the finding",
            prompt: "Is the finding right, complete, and safe to act on? Check it against the brief, every acceptance criterion, and the cited sources.",
            askedOf: { kind: "agent", role: REVIEWER_ROLE, ...reviewer },
          },
          {
            kind: "question",
            id: "accept",
            label: "Finding accepted",
            prompt: "Does the finding answer the brief clearly enough to act on?",
            askedOf: { kind: "human" },
          },
        ],
      },
    ],
  });
}

/** All built-in presets, in display order. Their IDs are reserved and cannot be saved over or removed. */
export function builtinPipelines(defaults?: DefaultRoleModels): SavedPipeline[] {
  return [defaultPipeline(defaults), localAutoPipeline(defaults), planPipeline(defaults), planVerifyPipeline(defaults), spikePipeline(defaults)];
}

export function isBuiltinPipelineId(pipelineId: string): pipelineId is BuiltinPipelineId {
  return (BUILTIN_PIPELINE_IDS as readonly string[]).includes(pipelineId);
}

export function builtinPipeline(pipelineId: string, defaults?: DefaultRoleModels): SavedPipeline | null {
  return builtinPipelines(defaults).find((each) => each.id === pipelineId) ?? null;
}

/**
 * An agent's model family (bb-plugin-factory FAC-400): its provider and its model line, the model id without the `-`
 * segments that hold only digits and dots (versions and dates). `claude-opus-5-5` is `<provider>/claude-opus`; a
 * model with no provider or no model has no family.
 */
export function modelFamily(agent: { providerId?: string | undefined; model?: string | undefined } | null | undefined): string | null {
  const provider = agent?.providerId?.trim() ?? "";
  const model = agent?.model?.trim() ?? "";
  if (provider === "" || model === "") return null;
  const line = model
    .split("-")
    .filter((segment) => !/^[\d.]+$/.test(segment))
    .join("-");
  return line === "" ? null : `${provider}/${line}`;
}

/** A reviewer and the stage's worker in one model family: the review would not be independent. */
export interface FamilyPair {
  stageId: string;
  itemId: string;
  family: string;
}

/** Every agent reviewer of a stage's gate whose model family is the stage worker's. */
export function sameFamilyPairs(pipeline: Pipeline): FamilyPair[] {
  const pairs: FamilyPair[] = [];
  for (const stage of pipeline.stages) {
    const family = modelFamily(stage.role);
    for (const item of stage.gate) {
      if (item.kind !== "question" || item.askedOf.kind !== "agent") continue;
      if (family !== null && modelFamily(item.askedOf) === family) pairs.push({ stageId: stage.id, itemId: item.id, family });
    }
  }
  return pairs;
}

function validatePipelineInvariants(pipeline: Pipeline): void {
  const stageIds = pipeline.stages.map((stage) => stage.id);
  if (new Set(stageIds).size !== stageIds.length) throw new FactoryError("Two stages of the pipeline have one id.");
  for (const stage of pipeline.stages) {
    const itemIds = stage.gate.map((item) => item.id);
    if (new Set(itemIds).size !== itemIds.length) throw new FactoryError(`Two gate items of the stage ${stage.id} have one id.`);
    const projectCheckCount = stage.gate.filter((item) => item.kind === "project-checks").length;
    if (projectCheckCount > 1) throw new FactoryError(`Stage ${stage.id} can have at most one project-checks item.`);
  }
  const lastStage = pipeline.stages.at(-1);
  if (pipeline.merge === "local" && lastStage !== undefined && lastStage.gate.some((item) => item.kind === "children-done")) {
    throw new FactoryError('A pipeline whose final stage waits on child tasks (children-done) must use merge: "none".');
  }
  const pair = sameFamilyPairs(pipeline)[0];
  if (pair !== undefined) {
    throw new FactoryError(`The reviewer of ${pair.stageId}/${pair.itemId} and the stage's worker are one model family, ${pair.family}. An independent review needs a model of another family.`);
  }
}

function parseWithSchema(schema: z.ZodType<Pipeline>, input: unknown): Pipeline {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new FactoryError(`The pipeline is not valid: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "pipeline"}: ${issue.message}`).join("; ")}`);
  validatePipelineInvariants(parsed.data);
  return parsed.data;
}

/** Parse a pipeline and refuse one whose reviewer shares its worker's model family, or whose ids repeat. */
export function parsePipeline(input: unknown): Pipeline {
  return parseWithSchema(pipelineSchema, input);
}

/** Parse a pipeline after project-checks expansion, preserving legacy projects with >10 existing checks. */
export function parseExpandedPipeline(input: unknown): Pipeline {
  return parseWithSchema(expandedPipelineSchema, input);
}

/** Parse a named saved pipeline (requires id and label, refuses reserved built-in preset IDs). */
export function parseSavedPipeline(input: unknown): SavedPipeline {
  const parsed = savedPipelineSchema.safeParse(input);
  if (!parsed.success) throw new FactoryError(`The pipeline is not valid: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "pipeline"}: ${issue.message}`).join("; ")}`);
  if (isBuiltinPipelineId(parsed.data.id)) {
    throw new FactoryError(`The pipeline id "${parsed.data.id}" is a built-in preset and cannot be overwritten.`);
  }
  validatePipelineInvariants(parsed.data);
  return parsed.data;
}

function allocateGateId(baseName: string, placeholderId: string, usedIds: Set<string>): string {
  if (!usedIds.has(baseName) && baseName.length <= MAX_GATE_ID_LENGTH) {
    usedIds.add(baseName);
    return baseName;
  }
  const prefixed = `${placeholderId}_${baseName}`.slice(0, MAX_GATE_ID_LENGTH);
  if (!usedIds.has(prefixed)) {
    usedIds.add(prefixed);
    return prefixed;
  }
  let suffix = 2;
  for (;;) {
    const tag = `_${suffix++}`;
    const candidate = `${baseName.slice(0, MAX_GATE_ID_LENGTH - tag.length)}${tag}`;
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate);
      return candidate;
    }
  }
}

/**
 * Expand `project-checks` placeholders into concrete check items for a project's configured checks.
 * A project with no checks drops the placeholder cleanly. Generated IDs always stay within MAX_GATE_ID_LENGTH.
 */
export function expandProjectChecks(pipeline: Pipeline, projectChecks: readonly { name: string; command: string }[]): Pipeline {
  let changed = false;
  const stages = pipeline.stages.map((stage) => {
    if (!stage.gate.some((item) => item.kind === "project-checks")) return stage;
    changed = true;
    const usedIds = new Set(stage.gate.filter((item) => item.kind !== "project-checks").map((item) => item.id));
    const gate: GateItem[] = [];
    for (const item of stage.gate) {
      if (item.kind !== "project-checks") {
        gate.push(item);
        continue;
      }
      for (const check of projectChecks) {
        const checkId = allocateGateId(check.name, item.id, usedIds);
        gate.push({ kind: "check", id: checkId, label: check.name, check: check.name });
      }
    }
    return { ...stage, gate };
  });
  return changed ? { ...pipeline, stages } : pipeline;
}

/**
 * Whether `next` keeps every gate item of `current` as it is (it may add items): a change that removes or changes
 * one loosens the gate.
 */
export function loosens(current: Pipeline, next: Pipeline): boolean {
  for (const stage of current.stages) {
    const after = next.stages.find((each) => each.id === stage.id);
    if (after === undefined) return true;
    for (const item of stage.gate) {
      const kept = after.gate.find((each) => each.id === item.id);
      if (kept === undefined || JSON.stringify(kept) !== JSON.stringify(item)) return true;
    }
  }
  return false;
}

/** Format a pipeline's stages and gates as readable indented lines. */
export function describePipeline(pipeline: Pipeline): string[] {
  const lines: string[] = [];
  for (const stage of pipeline.stages) {
    lines.push(`${stage.id}  ${stage.label}: role ${stage.role.id} (${stage.role.providerId}/${stage.role.model})`);
    for (const item of stage.gate) {
      if (item.kind === "project-checks") {
        lines.push(`    ${item.id}  ${item.label}: project checks`);
      } else if (item.kind === "children-done") {
        lines.push(`    ${item.id}  ${item.label}: all child tasks completed`);
      } else if (item.kind === "check") {
        lines.push(`    ${item.id}  ${item.label}: ${item.command ?? `check ${item.check}`}`);
      } else if (item.askedOf.kind === "human") {
        lines.push(`    ${item.id}  ${item.label}: asked of human`);
      } else {
        lines.push(`    ${item.id}  ${item.label}: asked of agent ${item.askedOf.role} (${item.askedOf.providerId}/${item.askedOf.model})`);
      }
    }
  }
  lines.push(`merge: ${pipeline.merge}`);
  return lines;
}
