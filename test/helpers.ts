// Test harness: a real PiPluginHost (pi-durable on SQLite, local git worktrees) over a temporary repository, with
// pi-ai's faux providers as deterministic fake models. A "brain" reads the conversation and answers the next turn,
// so every run is scripted and nothing sleeps.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { createFactory, type Factory } from "../src/factory";
import { PiPluginHost } from "../src/host/plugin-host";

export { fauxAssistantMessage, fauxText, fauxToolCall };

export const WORKER = { providerId: "alpha", model: "alpha-coder-2" };
/** Another model of the worker's family: a stage on it gets a new worker thread. */
export const WORKER_NEXT = { providerId: "alpha", model: "alpha-coder-3" };
export const REVIEWER = { providerId: "beta", model: "beta-review-1" };

export type Message = { role: string; content: unknown; toolName?: string; isError?: boolean };
/** A brain answers one model turn from the conversation so far. */
export type Brain = (messages: Message[]) => ReturnType<FauxResponseFactory>;

export const textOf = (message: Message | undefined): string => {
  if (message === undefined) return "";
  if (typeof message.content === "string") return message.content;
  return (message.content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("");
};

/** A tool call turn. */
export const call = (name: string, args: Record<string, unknown>) => fauxAssistantMessage(fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1]), { stopReason: "toolUse" });
/** A final answer turn. */
export const say = (text: string) => fauxAssistantMessage(text);

export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `pi-factory-${prefix}-`));
}

/** A repository on `main` with one commit. */
export function tempRepo(root: string): string {
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "README.md"), "# demo\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

export interface Harness {
  root: string;
  repo: string;
  host: PiPluginHost;
  factory: Factory;
  setWorker(brain: Brain): void;
  setReviewer(brain: Brain): void;
  close(): Promise<void>;
}

const MANY = 200;

export async function openHarness(options: { dataDir?: string; root?: string; codingTools?: boolean; worker?: Brain; reviewer?: Brain } = {}): Promise<Harness> {
  const root = options.root ?? tempDir("e2e");
  const repo = options.root === undefined ? tempRepo(root) : join(root, "repo");
  const alpha = fauxProvider({ provider: WORKER.providerId, models: [{ id: WORKER.model }, { id: WORKER_NEXT.model }] });
  const beta = fauxProvider({ provider: REVIEWER.providerId, models: [{ id: REVIEWER.model }] });
  const models = createModels();
  models.setProvider(alpha.provider);
  models.setProvider(beta.provider);
  const wrap = (brain: Brain): FauxResponseFactory => (context) => brain(context.messages as Message[]);
  const idle: Brain = () => say("Nothing to do.");
  // Brains are set before the Factory starts: a reopened Factory recovers at once.
  alpha.setResponses(Array.from({ length: MANY }, () => wrap(options.worker ?? idle)));
  beta.setResponses(Array.from({ length: MANY }, () => wrap(options.reviewer ?? idle)));
  const host = await PiPluginHost.open({ dataDir: options.dataDir ?? join(root, "data"), models, codingTools: options.codingTools ?? true, autoResume: false });
  const factory = createFactory(host, { worktreePath: (_project, key) => join(root, "worktrees", key) });
  return {
    root,
    repo,
    host,
    factory,
    setWorker: (brain) => alpha.setResponses(Array.from({ length: MANY }, () => wrap(brain))),
    setReviewer: (brain) => beta.setResponses(Array.from({ length: MANY }, () => wrap(brain))),
    close: async () => {
      await factory.engine.settled();
      await host.close();
    },
  };
}

export function removeDir(path: string): void {
  rmSync(path, { recursive: true, force: true });
}
