// Prompt-to-registry parity and hygiene tests for Factory-injected role prompts.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { QuestionItem, Stage } from "../src/engine/pipeline";
import type { ProposedTask } from "../src/engine/planner";
import {
  amendmentMessage,
  delegateInstructions,
  findingsMessage,
  goalVerifyContext,
  goalVerifyInstructions,
  leadInstructions,
  orchestratorInstructions,
  reviewerInstructions,
  reviewMessage,
  shapingFindingsMessage,
  shapingPrompt,
  shapingReviewMessage,
  stageMessage,
  workerInstructions,
  workerStagePrompt,
} from "../src/engine/prompts";
import { OPERATIONS } from "../src/operations";
import { seenBy, toolName, type Role } from "../src/operations/registry";
import type { TaskRow } from "../src/store/store";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const promptsSource = readFileSync(resolve(rootDir, "src/engine/prompts.ts"), "utf8");

const opByToolName = new Map(OPERATIONS.map((op) => [toolName(op), op]));

function extractFactoryTools(text: string): string[] {
  const matches = text.match(/\bfactory_[a-z0-9_]+\b/g) ?? [];
  return [...new Set(matches)].sort();
}

const sampleTask: TaskRow = {
  key: "PIF-1",
  project_id: "demo",
  seq: 1,
  title: "Sample task",
  brief: "Implement sample behavior.",
  proofs_json: JSON.stringify(["Behavior works.", "Tests pass."]),
  pipeline_json: "{}",
  pipeline_id: "default",
  parent_key: null,
  slice_id: null,
  scope_json: "[]",
  exclusive: 0,
  protected_paths_json: "[]",
  depends_on_json: "[]",
  priority: 0,
  paused: 0,
  request: "Add sample behavior.",
  unblocks_json: JSON.stringify(["PIF-2"]),
  regresses_json: JSON.stringify(["PIF-0"]),
  shaping_review: 0,
  shaped_kind: null,
  proposal_json: null,
  target_pipeline_id: null,
  phase: "building",
  slot_waiting: 0,
  stage_index: 0,
  round: 1,
  worker_thread_id: "thr-worker",
  branch: "factory/PIF-1",
  checkout_path: "/tmp/worktree/PIF-1",
  base_branch: "main",
  base_commit: "0000000000000000",
  submitted_commit: "abcdef1234567890",
  summary: "Implemented sample behavior.",
  evidence_json: JSON.stringify([{ criterion: 1, evidence: "Observed output" }]),
  merged_commit: "1234567890abcdef",
  orchestrator_thread_id: "thr-orch",
  lead_thread_id: null,
  lead_gen: 0,
  created_at: 0,
  updated_at: 0,
};

const minimalTask: TaskRow = {
  ...sampleTask,
  proofs_json: "[]",
  branch: null,
  request: null,
  unblocks_json: "[]",
  regresses_json: "[]",
  submitted_commit: null,
  summary: null,
  evidence_json: null,
  merged_commit: null,
};

const sampleStage: Stage = {
  id: "build",
  label: "Build",
  role: { id: "builder", providerId: "anthropic", model: "claude-sonnet-4-6" },
  instructions: "Follow project conventions.",
  evidence: true,
  gate: [],
};

const noEvidenceStage: Stage = {
  ...sampleStage,
  id: "plan",
  label: "Plan",
  instructions: "",
  evidence: false,
};

const executeChildrenStage: Stage = {
  ...sampleStage,
  id: "execute",
  label: "Execute goal children",
  gate: [{ kind: "children-done", id: "children", label: "Goal child tasks completed" }],
};

const sampleQuestion: QuestionItem = {
  kind: "question",
  id: "review",
  label: "Independent review",
  prompt: "Does this change meet the brief and every acceptance criterion?",
  askedOf: { kind: "agent", role: "reviewer", providerId: "openai", model: "gpt-5.2" },
};

const sampleChild: TaskRow = {
  ...sampleTask,
  key: "PIF-2",
  title: "Child task",
  phase: "done",
  parent_key: "PIF-1",
};

const sampleProposedTasks: readonly ProposedTask[] = [
  {
    title: "Add core helper",
    brief: "Implement helper module.",
    proofs: ["Helper returns expected output."],
    scope: ["src/core/**"],
    dependsOn: [],
    priority: 1,
    exclusive: false,
  },
  {
    title: "Wire CLI",
    brief: "Connect helper to CLI.",
    proofs: ["CLI uses helper."],
    scope: ["src/cli/**"],
    dependsOn: [1],
    priority: 0,
    exclusive: false,
  },
];

interface PromptCase {
  name: string;
  role: Role;
  text: string;
}

const PROMPT_CASES: readonly PromptCase[] = [
  { name: "workerInstructions()", role: "worker", text: workerInstructions() },
  { name: "stageMessage(evidence=true)", role: "worker", text: stageMessage(sampleTask, sampleStage, "/tmp/worktree/PIF-1") },
  { name: "stageMessage(evidence=false)", role: "worker", text: stageMessage(minimalTask, noEvidenceStage, "/tmp/worktree/PIF-1") },
  { name: "workerStagePrompt(normal)", role: "worker", text: workerStagePrompt(sampleTask, sampleStage, "/tmp/worktree/PIF-1", []) },
  { name: "workerStagePrompt(goal verify)", role: "worker", text: workerStagePrompt(sampleTask, sampleStage, "/tmp/worktree/PIF-1", [sampleChild]) },
  { name: "workerStagePrompt(execute children)", role: "worker", text: workerStagePrompt(sampleTask, executeChildrenStage, "/tmp/worktree/PIF-1", [sampleChild]) },
  { name: "findingsMessage()", role: "worker", text: findingsMessage("PIF-1", "Independent review", "Missing test.") },
  { name: "amendmentMessage()", role: "worker", text: amendmentMessage("PIF-1", "Updated brief.", ["New criterion."], "human") },
  { name: "goalVerifyInstructions()", role: "worker", text: goalVerifyInstructions() },
  { name: "goalVerifyContext()", role: "worker", text: goalVerifyContext(sampleTask, [sampleChild]) },
  { name: "reviewerInstructions()", role: "reviewer", text: reviewerInstructions() },
  { name: "reviewMessage(with diff/evidence)", role: "reviewer", text: reviewMessage(sampleTask, sampleStage, sampleQuestion, "+line") },
  { name: "reviewMessage(empty diff/no evidence)", role: "reviewer", text: reviewMessage(minimalTask, noEvidenceStage, sampleQuestion, "") },
  { name: "shapingReviewMessage(single task)", role: "reviewer", text: shapingReviewMessage(sampleTask, null) },
  { name: "shapingReviewMessage(multi-task goal)", role: "reviewer", text: shapingReviewMessage(sampleTask, sampleProposedTasks) },
  { name: "orchestratorInstructions()", role: "orchestrator", text: orchestratorInstructions() },
  { name: "shapingPrompt(with links)", role: "orchestrator", text: shapingPrompt(sampleTask, "/tmp/repo") },
  { name: "shapingPrompt(minimal)", role: "orchestrator", text: shapingPrompt(minimalTask, "/tmp/repo") },
  { name: "shapingFindingsMessage()", role: "orchestrator", text: shapingFindingsMessage("PIF-1", "Narrow scope.") },
  { name: "delegateInstructions(projectId)", role: "any", text: delegateInstructions("demo") },
  { name: "leadInstructions(task)", role: "any", text: leadInstructions({ kind: "task", taskKey: "PIF-1" }) },
  { name: "leadInstructions(slice)", role: "any", text: leadInstructions({ kind: "slice", projectId: "demo", sliceName: "core" }) },
];

describe("Factory role prompts and registry parity", () => {
  it("registers every factory_* tool referenced in each role prompt branch and grants that role visibility", () => {
    for (const entry of PROMPT_CASES) {
      const tools = extractFactoryTools(entry.text);
      for (const name of tools) {
        const op = opByToolName.get(name);
        expect(op, `${entry.name} references unregistered tool ${name}`).toBeDefined();
        expect(op!.surfaces.tool, `${entry.name} references non-tool operation ${name}`).toBe(true);
        expect(seenBy(op!, entry.role), `${entry.name} (role "${entry.role}") references tool ${name} which is not visible to that role`).toBe(true);
      }
    }
  });

  it("references only registered factory_* tool names anywhere in src/engine/prompts.ts", () => {
    const allToolsInSource = extractFactoryTools(promptsSource);
    expect(allToolsInSource.length).toBeGreaterThan(0);
    for (const name of allToolsInSource) {
      const op = opByToolName.get(name);
      expect(op, `src/engine/prompts.ts references unregistered tool ${name}`).toBeDefined();
      expect(op!.surfaces.tool, `src/engine/prompts.ts references non-tool operation ${name}`).toBe(true);
    }
  });

  it("teaches concrete workflows, preconditions, and exact schema shapes for each role", () => {
    const worker = workerInstructions();
    expect(extractFactoryTools(worker)).toEqual(["factory_ask", "factory_create_ticket", "factory_submit", "factory_tell"]);
    expect(worker).toContain("worktree");
    expect(worker).toContain('unblocks: ["<task-key>"]');
    expect(worker).toContain("Non-merge stages");
    expect(worker).toContain("While a gate is running, do not edit files, commit, or call factory_submit");
    expect(worker).toContain("leave the checkout unchanged and alert the sender");
    expect(worker).toContain("findings");

    const stageWithProject = stageMessage(sampleTask, sampleStage, "/tmp/worktree/PIF-1");
    expect(stageWithProject).toContain("Project: demo");
    expect(workerStagePrompt(sampleTask, sampleStage, "/tmp/worktree/PIF-1", [sampleChild])).toContain("## Completed child tasks");
    expect(workerStagePrompt(sampleTask, executeChildrenStage, "/tmp/worktree/PIF-1", [sampleChild])).not.toContain("## Completed child tasks");

    const reviewer = reviewerInstructions();
    expect(extractFactoryTools(reviewer)).toEqual(["factory_get_task", "factory_review"]);
    expect(reviewer).toContain("read-only");
    expect(reviewer).toContain("implementation review");
    expect(reviewer).toContain("shaping review");
    expect(reviewer).toContain("pass");
    expect(reviewer).toContain("fail");

    const multiShapingReview = shapingReviewMessage(sampleTask, sampleProposedTasks);
    expect(multiShapingReview).toContain("## Proposed child tasks");
    expect(multiShapingReview).toContain("Add core helper");

    const orchestrator = orchestratorInstructions();
    expect(extractFactoryTools(orchestrator)).toEqual([
      "factory_ask",
      "factory_get_task",
      "factory_list_tasks",
      "factory_pipelines",
      "factory_propose_tasks",
      "factory_shape_task",
    ]);
    expect(orchestrator).toContain("plan-verify");
    expect(orchestrator).toContain("scope");
    expect(orchestrator).toContain("dependsOn");
    expect(orchestrator).toContain("priority");

    const verifier = goalVerifyInstructions();
    expect(extractFactoryTools(verifier)).toEqual(["factory_ask", "factory_create_ticket", "factory_get_task", "factory_submit"]);
    expect(verifier).toContain('unblocks: ["<goal-key>"]');
    expect(verifier).toContain("confirm that the merged fix is present in your checkout");
    expect(verifier).toContain("do not file a duplicate ticket");
    expect(goalVerifyContext(sampleTask, [sampleChild])).toContain(verifier);

    const delegate = delegateInstructions("demo");
    expect(delegate).toContain("You are the Factory delegate for project demo.");
    expect(extractFactoryTools(delegate)).toEqual([
      "factory_cards",
      "factory_decide",
      "factory_get_task",
      "factory_list_tasks",
      "factory_message",
      "factory_providers",
      "factory_repair",
      "factory_steer",
      "factory_swap_thread",
      "factory_tell_person",
      "factory_thread",
    ]);
    expect(delegate).toContain("handUp");
    expect(delegate).toContain("askPerson");
    expect(delegate).toContain("Today");
    expect(delegate).toContain("respondent");
    expect(delegate).toContain("no active turn and no queued messages");
    expect(delegate).toContain("different model family than the stage's worker");

    const taskLead = leadInstructions({ kind: "task", taskKey: "PIF-1" });
    expect(taskLead).toContain("You are the task lead for PIF-1.");
    const sliceLead = leadInstructions({ kind: "slice", projectId: "demo", sliceName: "core" });
    expect(sliceLead).toContain("You are the slice lead for core in project demo.");
    expect(extractFactoryTools(taskLead)).not.toContain("factory_tell_person");
    expect(extractFactoryTools(taskLead)).toEqual([
      "factory_cards",
      "factory_decide",
      "factory_get_task",
      "factory_list_tasks",
      "factory_message",
      "factory_providers",
      "factory_repair",
      "factory_steer",
      "factory_swap_thread",
      "factory_thread",
    ]);
    expect(taskLead).toContain("handUp");
    expect(taskLead).toContain("askPerson");
    expect(taskLead).toContain("respondent");
    expect(taskLead).toContain("no active turn and no queued messages");
    expect(taskLead).toContain("different model family than the stage's worker");
  });

  it("keeps all prompts runtime-agnostic and free of Pi-specific, BB-specific, or PII content", () => {
    const forbiddenPatterns: readonly RegExp[] = [
      /\bpi\.inbox\b/i,
      /\bpi\.sendMessage\b/i,
      /\bpi-durable\b/i,
      /\bPiDurableThreads\b/,
      /\bAcpThreadsHost\b/,
      /\bbb\s+(?:thread|status|guide|factory)\b/i,
      /\bgetbb\.app\b/i,
      /\/Users\//,
      /\/home\//,
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
    ];
    for (const entry of PROMPT_CASES) {
      for (const pattern of forbiddenPatterns) {
        expect(entry.text, `${entry.name} matched forbidden pattern ${pattern}`).not.toMatch(pattern);
      }
    }
  });
});
