// Delegation hierarchy (project delegate, task/goal lead, standing project slices) and card escalation routing.
// Open cards route in strict order: task orchestrator/planner -> task lead -> slice lead -> project delegate -> human.
// Workers never hold, answer, hand up, or alter delegation for tasks they work on.
import { randomUUID } from "node:crypto";
import { FactoryError, Forbidden } from "../errors.js";
import type { TaskPhase } from "../store/migrations.js";
import type {
  CardEscalationHop,
  CardHolderKind,
  CardRow,
  ProjectDelegateRow,
  ProjectPersonNoteRow,
  ProjectRow,
  SliceRow,
  Store,
  SwapRole,
  TaskRow,
} from "../store/store.js";
import type { Actor, CardOption } from "./engine.js";
import { globsOverlap } from "./scheduler.js";
import { actorWords } from "./settings.js";

const ENDED: readonly TaskPhase[] = ["done", "cancelled"];

export const SLICE_LIMITS = { name: 60, globs: 20, glob: 500, labels: 20, label: 100, perProject: 20 } as const;

export const CARD_HOLDER_CHAIN: readonly CardHolderKind[] = ["orchestrator", "lead", "slice", "delegate", "human"];

export interface SliceView {
  id: number;
  projectId: string;
  name: string;
  leadThreadId: string | null;
  scope: string[];
  labels: string[];
  createdAt: number;
}

export interface CardHolderTarget {
  kind: CardHolderKind;
  threadId: string | null;
}

export function sliceView(row: SliceRow): SliceView {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    leadThreadId: row.lead_thread_id,
    scope: parseStringList(row.scope_json),
    labels: parseStringList(row.labels_json),
    createdAt: row.created_at,
  };
}

function parseStringList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function parseEscalationHistory(raw: string | undefined): CardEscalationHop[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as CardEscalationHop[]) : [];
  } catch {
    return [];
  }
}

/** Match the first standing slice (oldest first) whose scope globs overlap `scope` or whose labels match `labels`. */
export function matchSlice(slices: readonly SliceRow[], scope: readonly string[], labels: readonly string[]): SliceRow | null {
  const wantedLabels = new Set(labels.map((label) => label.trim().toLowerCase()).filter(Boolean));
  for (const slice of slices) {
    const view = sliceView(slice);
    if (view.scope.some((glob) => scope.some((own) => globsOverlap(glob, own)))) return slice;
    if (view.labels.some((label) => wantedLabels.has(label.trim().toLowerCase()))) return slice;
  }
  return null;
}

/** Human-readable label for a card's current holder. */
export function cardHolderLabel(card: Pick<CardRow, "holder_kind" | "holder_thread_id">): string {
  switch (card.holder_kind) {
    case "orchestrator":
      return card.holder_thread_id ? `orchestrator (${card.holder_thread_id})` : "orchestrator";
    case "lead":
      return card.holder_thread_id ? `task lead (${card.holder_thread_id})` : "task lead";
    case "slice":
      return card.holder_thread_id ? `slice lead (${card.holder_thread_id})` : "slice lead";
    case "delegate":
      return card.holder_thread_id ? `delegate (${card.holder_thread_id})` : "delegate";
    case "human":
      return "human";
  }
}

function holderSwapRole(kind: CardHolderKind): SwapRole | undefined {
  switch (kind) {
    case "orchestrator":
      return "orchestrator";
    case "lead":
    case "slice":
      return "lead";
    case "delegate":
      return "delegate";
    case "human":
      return undefined;
  }
}

export function formatHolderCardPrompt(task: TaskRow, card: CardRow, holderKind: CardHolderKind): string {
  const options = JSON.parse(card.options_json) as CardOption[];
  const roleWords =
    holderKind === "orchestrator"
      ? "task orchestrator"
      : holderKind === "lead"
        ? "task lead"
        : holderKind === "slice"
          ? "slice lead"
          : "project delegate";
  const lines = [
    `[Factory ${task.key}] Decision card ${card.id} (you hold it as ${roleWords}):`,
    `Question: ${card.question}`,
    `Options: ${options.map((opt) => `${opt.id}=${opt.label}`).join(", ")}`,
  ];
  if (card.hand_up_reason) {
    lines.push(`Handed up: ${card.hand_up_reason}`);
  }
  if (card.stop_card === 1) {
    lines.push(
      `Answer with factory_decide (card="${card.id}", option="<id>"), or use askPerson to ask the human a specific question with 2 to 4 choices.`,
    );
  } else {
    lines.push(
      `Answer with factory_decide (card="${card.id}", option="<id>"), or escalate with handUp="<concise reason>".`,
    );
  }
  return lines.join("\n");
}

export interface DelegationDeps {
  store: Store;
  now: () => number;
  project: (projectId: string) => ProjectRow;
  loadTask: (key: string) => TaskRow;
  atomic: <T>(work: () => T, drain?: boolean) => T;
  event: (taskKey: string | null, kind: string, actor: string, body: string, cardId?: string) => void;
  message: (taskKey: string, threadId: string | null, body: string, role?: SwapRole, cardId?: string | null) => void;
  refuseOwn: (by: Actor, on: { projectId: string } | { task: TaskRow }, what: string) => void;
  isWorkerInLineage: (threadId: string, task: TaskRow) => boolean;
  ensureThreadToken: (threadId: string, role: string) => void;
}

export function createDelegation(deps: DelegationDeps) {
  const { store, now, project, loadTask, atomic, event, message, refuseOwn, isWorkerInLineage, ensureThreadToken } = deps;

  const assertVouched = (by: Actor, what: string): void => {
    if (by !== null && by.vouched === false) {
      throw new Forbidden(`${what}: caller thread identity is not vouched.`);
    }
  };

  /** Collect `taskKey` and all descendant child tasks (breadth-first, cycle-safe). */
  const taskAndDescendants = (taskKey: string): TaskRow[] => {
    const root = store.task(taskKey);
    if (root === null) return [];
    const seen = new Set<string>([root.key]);
    const queue: TaskRow[] = [root];
    const result: TaskRow[] = [];
    while (queue.length > 0) {
      const current = queue.shift()!;
      result.push(current);
      for (const child of store.childTasks(current.key)) {
        if (!seen.has(child.key)) {
          seen.add(child.key);
          queue.push(child);
        }
      }
    }
    return result;
  };

  /** Effective orchestrator thread for `task` (task's own, else parent goal's). */
  const effectiveOrchestrator = (task: TaskRow): string | null => {
    if (task.orchestrator_thread_id !== null) return task.orchestrator_thread_id;
    if (task.parent_key !== null) return store.task(task.parent_key)?.orchestrator_thread_id ?? null;
    return null;
  };

  /** Effective lead thread for `task` (task's own, else parent goal's). */
  const effectiveLead = (task: TaskRow): string | null => {
    if (task.lead_thread_id !== null) return task.lead_thread_id;
    if (task.parent_key !== null) return store.task(task.parent_key)?.lead_thread_id ?? null;
    return null;
  };

  /** Effective slice lead thread for `task`. */
  const effectiveSliceLead = (task: TaskRow): string | null => {
    const sliceId = task.slice_id ?? (task.parent_key !== null ? store.task(task.parent_key)?.slice_id ?? null : null);
    if (sliceId === null) return null;
    return store.slice(sliceId)?.lead_thread_id ?? null;
  };

  /**
   * Resolve the next holder in the escalation chain (`orchestrator -> lead -> slice -> delegate -> human`),
   * starting after `afterKind` (or from the start when `afterKind === null`).
   * Skips empty slots, the task's own active worker, and any thread in `excludeThreads`.
   */
  const resolveNextHolder = (
    task: TaskRow,
    afterKind: CardHolderKind | null,
    excludeThreads: ReadonlySet<string> = new Set(),
  ): CardHolderTarget => {
    const startIndex = afterKind === null ? 0 : CARD_HOLDER_CHAIN.indexOf(afterKind) + 1;
    for (let i = startIndex; i < CARD_HOLDER_CHAIN.length; i += 1) {
      const kind = CARD_HOLDER_CHAIN[i]!;
      if (kind === "human") return { kind: "human", threadId: null };
      let candidate: string | null = null;
      if (kind === "orchestrator") candidate = effectiveOrchestrator(task);
      else if (kind === "lead") candidate = effectiveLead(task);
      else if (kind === "slice") candidate = effectiveSliceLead(task);
      else if (kind === "delegate") candidate = store.projectDelegate(task.project_id)?.thread_id ?? null;

      if (candidate === null) continue;
      if (isWorkerInLineage(candidate, task)) continue;
      if (excludeThreads.has(candidate)) continue;
      return { kind, threadId: candidate };
    }
    return { kind: "human", threadId: null };
  };

  /** Route an open card to `target` inside an existing transaction and notify any agent holder via outbox. */
  const assignCardHolder = (
    task: TaskRow,
    card: CardRow,
    target: CardHolderTarget,
    options: { reason?: string | null; actor: string; recordHop?: boolean } = { actor: "factory" },
  ): CardRow => {
    const history = parseEscalationHistory(card.escalation_json);
    const nextHistory = options.recordHop
      ? [
          ...history,
          {
            fromKind: card.holder_kind,
            fromThreadId: card.holder_thread_id,
            toKind: target.kind,
            toThreadId: target.threadId,
            reason: options.reason ?? null,
            at: now(),
          },
        ]
      : history;

    store.updateCardHolder(card.id, {
      holderKind: target.kind,
      holderThreadId: target.threadId,
      handUpReason: options.reason ?? null,
      escalationJson: JSON.stringify(nextHistory),
    });
    const updated = store.card(card.id)!;
    if (target.threadId !== null) {
      message(task.key, target.threadId, formatHolderCardPrompt(task, updated, target.kind), holderSwapRole(target.kind), updated.id);
    }
    const reasonSuffix = options.reason ? ` (${options.reason})` : "";
    event(
      task.key,
      options.recordHop ? "card_escalated" : "card_routed",
      options.actor,
      `Card ${card.id} routed to ${cardHolderLabel(updated)}${reasonSuffix}.`,
      card.id,
    );
    return updated;
  };

  /** Escalate any open cards currently held by `fromThreadId` (filtered by project/task/holderKind). */
  const rerouteHeldCards = (
    fromThreadId: string,
    filter: { projectId?: string; taskKey?: string; holderKind?: CardHolderKind; cardId?: string; excludeTaskKeys?: ReadonlySet<string> },
    reason: string,
    actor: string,
    replacement?: { kind: CardHolderKind; threadId: string },
  ): void => {
    const openCards =
      filter.cardId !== undefined
        ? (() => {
            const c = store.card(filter.cardId);
            return c !== null && c.status === "open" && c.holder_thread_id === fromThreadId ? [c] : [];
          })()
        : store.openCardsHeldBy(fromThreadId, filter);
    for (const card of openCards) {
      if (filter.excludeTaskKeys?.has(card.task_key)) continue;
      const task = store.task(card.task_key);
      if (task === null || ENDED.includes(task.phase)) continue;
      if (replacement !== undefined && !isWorkerInLineage(replacement.threadId, task)) {
        assignCardHolder(task, card, replacement, { reason, actor, recordHop: true });
        continue;
      }
      const excluded = new Set<string>([fromThreadId]);
      for (const hop of parseEscalationHistory(card.escalation_json)) {
        if (hop.fromThreadId !== null) excluded.add(hop.fromThreadId);
      }
      const next = resolveNextHolder(task, card.holder_kind, excluded);
      assignCardHolder(task, card, next, { reason, actor, recordHop: true });
    }
  };

  // ── project delegate ───────────────────────────────────────────────────────────────────────────────────────

  const projectDelegate = (projectId: string): ProjectDelegateRow | null => {
    project(projectId);
    return store.projectDelegate(projectId);
  };

  const personNote = (projectId: string): ProjectPersonNoteRow | null => {
    project(projectId);
    return store.projectPersonNote(projectId);
  };

  const listPersonNotes = (): ProjectPersonNoteRow[] => store.listProjectPersonNotes();

  const tellPerson = (
    projectId: string,
    body: string,
    by: Actor,
  ): { project: string; note: ProjectPersonNoteRow; changed: boolean } => {
    return atomic(() => {
      project(projectId);
      const trimmed = body.trim();
      if (trimmed === "") throw new FactoryError("Write a status note: it is empty.");
      if (by === null) {
        throw new Forbidden(`Only the current delegate of ${projectId} can leave a Today status note.`);
      }
      assertVouched(by, `Updating the Today note for ${projectId}`);
      const currentDelegate = store.projectDelegate(projectId);
      if (currentDelegate === null || currentDelegate.thread_id !== by.threadId) {
        throw new Forbidden(`Only the current delegate of ${projectId} can leave a Today status note.`);
      }
      const note = store.setProjectPersonNote(projectId, {
        authorThreadId: by.threadId,
        authorLabel: `delegate (${by.threadId})`,
        body: trimmed,
      });
      event(null, "tell-person", actorWords(by), `Updated Today note for ${projectId}: ${trimmed}`);
      return { project: projectId, note, changed: true };
    });
  };

  const setProjectDelegate = (
    projectId: string,
    threadId: string | null,
    by: Actor,
  ): { projectId: string; delegate: ProjectDelegateRow | null; changed: boolean } => {
    return atomic(() => {
      project(projectId);
      assertVouched(by, `Changing the delegate of ${projectId}`);
      refuseOwn(by, { projectId }, `Changing the delegate of ${projectId}`);
      const existing = store.projectDelegate(projectId);
      if (threadId === null) {
        if (existing === null) return { projectId, delegate: null, changed: false };
        store.clearProjectDelegate(projectId);
        store.removeWatchesByRole(projectId, "delegate");
        const pendingSwap = store.pendingRoleSwapForDelegate(projectId);
        if (pendingSwap !== null) store.supersedeRoleSwap(pendingSwap.id, "project delegate cleared");
        event(null, "delegate", actorWords(by), `Cleared the delegate of ${projectId} (was ${existing.thread_id}).`);
        rerouteHeldCards(
          existing.thread_id,
          { projectId, holderKind: "delegate" },
          "Project delegate stepped down",
          actorWords(by),
        );
        return { projectId, delegate: null, changed: true };
      }

      const trimmed = threadId.trim();
      if (trimmed === "") throw new FactoryError("Name a delegate thread id, or \"none\" to clear.");
      if (existing?.thread_id === trimmed) return { projectId, delegate: existing, changed: false };

      const updated = store.setProjectDelegate(projectId, trimmed);
      ensureThreadToken(trimmed, "delegate");
      store.removeWatchesByRole(projectId, "delegate");
      store.addWatch({
        id: `watch_del_${randomUUID().slice(0, 8)}`,
        threadId: trimmed,
        projectId,
        scopeKind: "project",
        scope: projectId,
        role: "delegate",
        mode: "queue",
        until: "never",
        cursor: store.latestEventId(),
      });
      event(null, "delegate", actorWords(by), `Set the delegate of ${projectId} to ${trimmed}.`);
      if (existing !== null) {
        rerouteHeldCards(
          existing.thread_id,
          { projectId, holderKind: "delegate" },
          `Project delegate changed to ${trimmed}`,
          actorWords(by),
          { kind: "delegate", threadId: trimmed },
        );
      }
      return { projectId, delegate: updated, changed: true };
    });
  };

  // ── task / goal lead ───────────────────────────────────────────────────────────────────────────────────────

  const taskLead = (taskKey: string): { key: string; leadThreadId: string | null; inheritedFrom: string | null } => {
    const task = loadTask(taskKey);
    if (task.lead_thread_id !== null) return { key: task.key, leadThreadId: task.lead_thread_id, inheritedFrom: null };
    if (task.parent_key !== null) {
      const parent = store.task(task.parent_key);
      if (parent?.lead_thread_id) {
        return { key: task.key, leadThreadId: parent.lead_thread_id, inheritedFrom: parent.key };
      }
    }
    return { key: task.key, leadThreadId: null, inheritedFrom: null };
  };

  const setTaskLead = (
    taskKey: string,
    threadId: string | null,
    by: Actor,
  ): { key: string; leadThreadId: string | null; changed: boolean } => {
    return atomic(() => {
      const task = loadTask(taskKey);
      assertVouched(by, `Changing the lead of ${task.key}`);
      refuseOwn(by, { task }, `Changing the lead of ${task.key}`);
      if (ENDED.includes(task.phase)) throw new FactoryError(`${task.key} is ${task.phase}.`);
      const previousExplicit = task.lead_thread_id;
      const previousEffective = effectiveLead(task);
      if (threadId === null) {
        if (previousExplicit === null) return { key: task.key, leadThreadId: null, changed: false };
        store.setTaskLead(task.key, null);
        const pendingSwap = store.pendingRoleSwapForTask(task.key, "lead");
        if (pendingSwap !== null) store.supersedeRoleSwap(pendingSwap.id, "task lead cleared");
        event(task.key, "lead", actorWords(by), `Cleared the lead of ${task.key} (was ${previousExplicit}).`);
        const nextEffective = effectiveLead(store.task(task.key)!);
        for (const affected of taskAndDescendants(task.key)) {
          if (affected.key !== task.key && affected.lead_thread_id !== null) continue;
          rerouteHeldCards(
            previousExplicit,
            { taskKey: affected.key, holderKind: "lead" },
            "Task lead stepped down",
            actorWords(by),
            nextEffective === null ? undefined : { kind: "lead", threadId: nextEffective },
          );
        }
        return { key: task.key, leadThreadId: null, changed: true };
      }

      const trimmed = threadId.trim();
      if (trimmed === "") throw new FactoryError("Name a lead thread id, or \"none\" to clear.");
      if (isWorkerInLineage(trimmed, task)) {
        throw new Forbidden(`Thread ${trimmed} works on ${task.key} (or its goal lineage) and cannot also be its lead.`);
      }
      if (previousExplicit === trimmed) return { key: task.key, leadThreadId: trimmed, changed: false };

      store.setTaskLead(task.key, trimmed);
      ensureThreadToken(trimmed, "lead");
      event(task.key, "lead", actorWords(by), `Set the lead of ${task.key} to ${trimmed}.`);
      if (previousEffective !== null && previousEffective !== trimmed) {
        for (const affected of taskAndDescendants(task.key)) {
          if (affected.key !== task.key && affected.lead_thread_id !== null) continue;
          rerouteHeldCards(
            previousEffective,
            { taskKey: affected.key, holderKind: "lead" },
            `Task lead changed to ${trimmed}`,
            actorWords(by),
            { kind: "lead", threadId: trimmed },
          );
        }
      }
      return { key: task.key, leadThreadId: trimmed, changed: true };
    });
  };

  // ── standing project slices ────────────────────────────────────────────────────────────────────────────────

  const listSlices = (projectId: string): SliceView[] => {
    project(projectId);
    return store.slices(projectId).map(sliceView);
  };

  const createSlice = (
    projectId: string,
    input: { name: string; leadThreadId: string; scope?: readonly string[]; labels?: readonly string[] },
    by: Actor,
  ): SliceView => {
    return atomic(() => {
      project(projectId);
      assertVouched(by, `Creating a slice in ${projectId}`);
      const name = input.name.trim();
      if (name.length === 0 || name.length > SLICE_LIMITS.name) {
        throw new FactoryError(`A slice name must be 1 to ${SLICE_LIMITS.name} characters.`);
      }
      const leadThreadId = input.leadThreadId.trim();
      if (leadThreadId === "" || leadThreadId === "none") {
        throw new FactoryError("A new slice requires a lead thread id.");
      }
      const scope = (input.scope ?? []).map((glob) => glob.trim()).filter(Boolean);
      const labels = (input.labels ?? []).map((label) => label.trim()).filter(Boolean);
      if (scope.length === 0 && labels.length === 0) {
        throw new FactoryError("A slice needs at least one scope glob or label.");
      }
      if (scope.length > SLICE_LIMITS.globs) throw new FactoryError(`A slice has at most ${SLICE_LIMITS.globs} scope globs.`);
      if (labels.length > SLICE_LIMITS.labels) throw new FactoryError(`A slice has at most ${SLICE_LIMITS.labels} labels.`);
      if (store.sliceByName(projectId, name) !== null) {
        throw new FactoryError(`Project ${projectId} already has a slice named ${name}.`);
      }
      if (store.slices(projectId).length >= SLICE_LIMITS.perProject) {
        throw new FactoryError(`Project ${projectId} already has the maximum of ${SLICE_LIMITS.perProject} slices.`);
      }
      const row = store.insertSlice({
        projectId,
        name,
        leadThreadId,
        scopeJson: JSON.stringify(scope),
        labelsJson: JSON.stringify(labels),
      });
      ensureThreadToken(leadThreadId, "lead");
      event(null, "slice", actorWords(by), `Created slice ${row.name} in ${projectId} (lead ${leadThreadId}).`);
      return sliceView(row);
    });
  };

  const handOverSlice = (
    projectId: string,
    name: string,
    leadThreadId: string | null,
    by: Actor,
  ): { slice: SliceView; changed: boolean } => {
    return atomic(() => {
      project(projectId);
      assertVouched(by, `Handing over slice ${name}`);
      const existing = store.sliceByName(projectId, name.trim());
      if (existing === null) throw new FactoryError(`Project ${projectId} has no slice named ${name}.`);

      // A thread never hands over a slice that holds an active task (or descendant) it works on.
      const sliceTasks = store.tasksInSlice(existing.id);
      for (const task of sliceTasks) {
        for (const affected of taskAndDescendants(task.key)) {
          if (affected.key !== task.key && affected.slice_id !== null) continue;
          if (!ENDED.includes(affected.phase)) {
            refuseOwn(by, { task: affected }, `Handing over slice ${existing.name}`);
          }
        }
      }

      const next = leadThreadId === null ? null : leadThreadId.trim();
      if (next === "") throw new FactoryError('Name the new lead thread id, or "none".');
      if (existing.lead_thread_id === next) return { slice: sliceView(existing), changed: false };

      const previous = existing.lead_thread_id;
      store.setSliceLead(existing.id, next);
      if (next !== null) ensureThreadToken(next, "lead");
      const pendingSwap = store.pendingRoleSwapForSliceLead(projectId, existing.id);
      if (pendingSwap !== null && next === null) {
        store.supersedeRoleSwap(pendingSwap.id, "slice lead cleared");
      }
      event(
        null,
        "slice",
        actorWords(by),
        next === null
          ? `Cleared the lead of slice ${existing.name} in ${projectId}.`
          : `Handed over slice ${existing.name} in ${projectId} to ${next}.`,
      );
      if (previous !== null) {
        for (const task of sliceTasks) {
          for (const affected of taskAndDescendants(task.key)) {
            if (affected.key !== task.key && affected.slice_id !== null) continue;
            if (ENDED.includes(affected.phase)) continue;
            rerouteHeldCards(
              previous,
              { taskKey: affected.key, holderKind: "slice" },
              next === null ? `Slice ${existing.name} lead stepped down` : `Slice ${existing.name} handed over to ${next}`,
              actorWords(by),
              next === null ? undefined : { kind: "slice", threadId: next },
            );
          }
        }
      }
      return { slice: sliceView(store.slice(existing.id)!), changed: true };
    });
  };

  // ── card routing, handUp, stop cards, askPerson ────────────────────────────────────────────────────────────

  /** Create and route a stop card when a builder stops before handing in. */
  const openStopCard = (
    taskKey: string,
    input: { question?: string; options?: CardOption[] } = {},
  ): CardRow => {
    const id = randomUUID();
    return atomic(() => {
      const task = loadTask(taskKey);
      if (ENDED.includes(task.phase)) throw new FactoryError(`${task.key} is ${task.phase}.`);
      const options = input.options ?? [
        { id: "resume", label: "Resume builder" },
        { id: "cancel", label: "Cancel task" },
      ];
      const question = input.question ?? `The builder stopped before handing in ${task.key}.`;
      const target = resolveNextHolder(task, null);
      store.insertCard({
        id,
        taskKey: task.key,
        kind: "ask",
        threadId: task.worker_thread_id,
        runId: null,
        itemId: null,
        question,
        options,
        holderKind: target.kind,
        holderThreadId: target.threadId,
        stopCard: true,
      });
      const created = store.card(id)!;
      if (target.threadId !== null) {
        message(task.key, target.threadId, formatHolderCardPrompt(task, created, target.kind), holderSwapRole(target.kind), created.id);
      }
      event(task.key, "card", "factory", `Stop card ${id} opened for ${task.key} (holder: ${cardHolderLabel(created)}).`, id);
      return created;
    });
  };

  /** Hand up an open card to the next holder in the escalation chain (or human). Runs inside caller's transaction. */
  const handUpCardInTx = (card: CardRow, task: TaskRow, reason: string, by: Actor): CardRow => {
    if (by === null) {
      throw new FactoryError("Only an agent holding a card can hand it up; the human is already at the top of the chain.");
    }
    assertVouched(by, `Handing up card ${card.id}`);
    const isOrchHolder = card.holder_kind === "orchestrator" && card.holder_thread_id === by.threadId && card.thread_id !== by.threadId && !isWorkerInLineage(by.threadId, task);
    if (!isOrchHolder) refuseOwn(by, { task }, `Handing up card ${card.id}`);
    if (card.kind === "gate" || card.person_only === 1) {
      throw new Forbidden(`Only the person can answer the human-only card of ${task.key}.`);
    }
    if (card.stop_card === 1) {
      throw new FactoryError(
        `"${card.question}" is a stop card and cannot be handed up: use askPerson with a question and 2 to 4 choices for the person, or choose one of its options.`,
      );
    }
    if (card.holder_thread_id !== by.threadId) {
      throw new Forbidden(`Thread ${by.threadId} does not hold card ${card.id} (held by ${cardHolderLabel(card)}).`);
    }
    const trimmedReason = reason.trim();
    if (trimmedReason === "") throw new FactoryError("Give a concise reason for handing the card up.");

    const excluded = new Set<string>([by.threadId]);
    for (const hop of parseEscalationHistory(card.escalation_json)) {
      if (hop.fromThreadId !== null) excluded.add(hop.fromThreadId);
    }
    const next = resolveNextHolder(task, card.holder_kind, excluded);
    return assignCardHolder(task, card, next, { reason: trimmedReason, actor: actorWords(by), recordHop: true });
  };

  /** Close a stop card and open a human-facing choice card whose answer routes back to the builder. Inside tx. */
  const askPersonFromStopCardInTx = (
    card: CardRow,
    task: TaskRow,
    askPerson: { question: string; options: CardOption[] },
    by: Actor,
  ): CardRow => {
    if (by === null) {
      throw new FactoryError("Only a card's agent holder uses askPerson; the human answers directly with an option.");
    }
    assertVouched(by, `Asking the person from card ${card.id}`);
    const isOrchHolder = card.holder_kind === "orchestrator" && card.holder_thread_id === by.threadId && card.thread_id !== by.threadId && !isWorkerInLineage(by.threadId, task);
    if (!isOrchHolder) refuseOwn(by, { task }, `Asking the person from card ${card.id}`);
    if (card.stop_card !== 1) {
      throw new FactoryError(`Card ${card.id} is not a stop card: answer with an option or escalate with handUp.`);
    }
    if (card.holder_thread_id !== by.threadId) {
      throw new Forbidden(`Thread ${by.threadId} does not hold card ${card.id} (held by ${cardHolderLabel(card)}).`);
    }
    const question = askPerson.question.trim();
    if (question === "") throw new FactoryError("Give a question for the person.");
    if (askPerson.options.length < 2 || askPerson.options.length > 4) {
      throw new FactoryError("Give 2 to 4 options for the person.");
    }

    store.answerCard(card.id, "ask_person", question, actorWords(by));
    event(task.key, "card_answered", actorWords(by), `${card.question} → asked person: ${question}`);

    const personCardId = randomUUID();
    const hop: CardEscalationHop = {
      fromKind: card.holder_kind,
      fromThreadId: card.holder_thread_id,
      toKind: "human",
      toThreadId: null,
      reason: `askPerson from stop card ${card.id}`,
      at: now(),
    };
    store.insertCard({
      id: personCardId,
      taskKey: task.key,
      kind: "ask",
      threadId: card.thread_id ?? task.worker_thread_id,
      runId: null,
      itemId: null,
      question,
      options: askPerson.options,
      holderKind: "human",
      holderThreadId: null,
      handUpReason: `Escalated by ${cardHolderLabel(card)}`,
      stopCard: false,
      personOnly: true,
      escalationJson: JSON.stringify([hop]),
    });
    event(task.key, "card", actorWords(by), `Asked the person (card ${personCardId}): ${question}`, personCardId);
    return store.card(personCardId)!;
  };

  /** Transfer open cards held by a swapped-out orchestrator/lead/slice/delegate to the adopted replacement thread. Inside tx. */
  const transferCardsOnSwap = (info: {
    role: SwapRole;
    fromThreadId: string;
    toThreadId: string;
    taskKey: string | null;
    projectId: string;
    sliceId: number | null;
  }): void => {
    const reason = `Role swap (${info.role}) adopted by ${info.toThreadId}`;
    if (info.role === "delegate") {
      rerouteHeldCards(
        info.fromThreadId,
        { projectId: info.projectId, holderKind: "delegate" },
        reason,
        "factory",
        { kind: "delegate", threadId: info.toThreadId },
      );
      return;
    }
    if (info.role === "orchestrator" && info.taskKey !== null) {
      for (const affected of taskAndDescendants(info.taskKey)) {
        if (affected.key !== info.taskKey && affected.orchestrator_thread_id !== null) continue;
        rerouteHeldCards(
          info.fromThreadId,
          { taskKey: affected.key, holderKind: "orchestrator" },
          reason,
          "factory",
          { kind: "orchestrator", threadId: info.toThreadId },
        );
      }
      return;
    }
    if (info.role === "lead" && info.taskKey !== null) {
      for (const affected of taskAndDescendants(info.taskKey)) {
        if (affected.key !== info.taskKey && affected.lead_thread_id !== null) continue;
        rerouteHeldCards(
          info.fromThreadId,
          { taskKey: affected.key, holderKind: "lead" },
          reason,
          "factory",
          { kind: "lead", threadId: info.toThreadId },
        );
      }
      return;
    }
    if (info.role === "lead" && info.sliceId !== null) {
      for (const task of store.tasksInSlice(info.sliceId)) {
        for (const affected of taskAndDescendants(task.key)) {
          if (affected.key !== task.key && affected.slice_id !== null) continue;
          rerouteHeldCards(
            info.fromThreadId,
            { taskKey: affected.key, holderKind: "slice" },
            reason,
            "factory",
            { kind: "slice", threadId: info.toThreadId },
          );
        }
      }
    }
  };

  /** Escalate open cards currently held by `threadId` (optionally scoped to one `cardId`, `taskKey`, or excluding blocked worktrees). */
  const escalateHeldCardsForThread = (
    threadId: string,
    reason: string,
    filter?: { taskKey?: string; cardId?: string; excludeTaskKeys?: ReadonlySet<string> },
  ): void => {
    atomic(() => {
      rerouteHeldCards(threadId, filter ?? {}, reason, "factory");
    });
  };

  return {
    effectiveOrchestrator,
    effectiveLead,
    effectiveSliceLead,
    resolveNextHolder,
    assignCardHolder,
    projectDelegate,
    setProjectDelegate,
    personNote,
    listPersonNotes,
    tellPerson,
    taskLead,
    setTaskLead,
    listSlices,
    createSlice,
    handOverSlice,
    openStopCard,
    handUpCardInTx,
    askPersonFromStopCardInTx,
    transferCardsOnSwap,
    escalateHeldCardsForThread,
  };
}
