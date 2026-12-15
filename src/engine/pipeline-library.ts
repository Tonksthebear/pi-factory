// Saved pipeline library adapter: lists built-in presets and SQLite-persisted pipelines, resolves project defaults
// through a single path, and saves/removes/assigns pipelines without mutating running tasks' snapshots.
import { FactoryError } from "../errors.js";
import type { ProjectRow, Store } from "../store/store.js";
import {
  builtinPipeline,
  builtinPipelines,
  isBuiltinPipelineId,
  parseSavedPipeline,
  type Pipeline,
  type SavedPipeline,
} from "./pipeline.js";

export interface PipelineLibraryDeps {
  store: Store;
  project: (projectId: string) => ProjectRow;
  atomic: <T>(work: () => T) => T;
  event: (taskKey: string | null, kind: string, actor: string, body: string) => void;
}

export interface PipelineListEntry {
  pipeline: SavedPipeline;
  builtin: boolean;
  defaultFor: string[];
}

export interface ResolvedDefaultPipeline {
  pipeline: Pipeline;
  pipelineId: string | null;
}

export function createPipelineLibrary(deps: PipelineLibraryDeps) {
  const byId = (id: string): SavedPipeline | null => {
    const builtin = builtinPipeline(id);
    if (builtin !== null) return builtin;
    const row = deps.store.pipeline(id);
    return row === null ? null : (JSON.parse(row.pipeline_json) as SavedPipeline);
  };

  /** Single resolver for a project's effective default pipeline (used by both inspection and task creation). */
  const resolveDefault = (project: ProjectRow): ResolvedDefaultPipeline => {
    if (project.default_pipeline_id !== null) {
      const found = byId(project.default_pipeline_id) ?? builtinPipeline("default")!;
      return { pipeline: found, pipelineId: found.id };
    }
    if (project.default_pipeline_json !== null) {
      return { pipeline: JSON.parse(project.default_pipeline_json) as Pipeline, pipelineId: null };
    }
    const fallback = builtinPipeline("default")!;
    return { pipeline: fallback, pipelineId: fallback.id };
  };

  return {
    pipelines(): PipelineListEntry[] {
      const projects = deps.store.projects();
      const defaultFor = (id: string): string[] =>
        projects
          .filter((project) => resolveDefault(project).pipelineId === id)
          .map((project) => project.id);

      const builtins = builtinPipelines().map((pipeline) => ({
        pipeline,
        builtin: true,
        defaultFor: defaultFor(pipeline.id),
      }));
      const saved = deps.store.pipelines().map((row) => ({
        pipeline: JSON.parse(row.pipeline_json) as SavedPipeline,
        builtin: false,
        defaultFor: defaultFor(row.id),
      }));
      return [...builtins, ...saved];
    },

    pipelineById: byId,
    resolveDefault,

    pipelineFor(projectId: string): Pipeline {
      return resolveDefault(deps.project(projectId)).pipeline;
    },

    savePipeline(input: unknown, actor: string): SavedPipeline {
      const saved = parseSavedPipeline(input);
      deps.atomic(() => {
        deps.store.savePipeline({ id: saved.id, label: saved.label, pipelineJson: JSON.stringify(saved) });
        deps.event(null, "pipeline_saved", actor, `Saved pipeline ${saved.id} "${saved.label}".`);
      });
      return saved;
    },

    removePipeline(id: string, actor: string): { id: string; resetProjects: number } {
      if (isBuiltinPipelineId(id)) {
        throw new FactoryError(`The pipeline "${id}" is a built-in preset and cannot be removed.`);
      }
      return deps.atomic(() => {
        if (deps.store.pipeline(id) === null) throw new FactoryError(`There is no saved pipeline ${id}.`);
        const resetProjects = deps.store.clearDefaultPipelineReferences(id);
        deps.store.removePipeline(id);
        deps.event(null, "pipeline_removed", actor, `Removed saved pipeline ${id}.`);
        return { id, resetProjects };
      });
    },

    usePipeline(projectId: string, pipelineId: string, actor: string): { projectId: string; pipeline: SavedPipeline } {
      return deps.atomic(() => {
        deps.project(projectId);
        const found = byId(pipelineId);
        if (found === null) throw new FactoryError(`There is no pipeline ${pipelineId}.`);
        deps.store.updateProject(projectId, { default_pipeline_id: found.id, default_pipeline_json: null });
        deps.event(null, "project_pipeline", actor, `Project ${projectId} now uses pipeline ${found.id}.`);
        return { projectId, pipeline: found };
      });
    },
  };
}
