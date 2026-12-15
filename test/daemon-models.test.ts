// Deterministic tests for loading Pi's ModelRuntime, local auth.json credentials, and custom models.json
// inside openDaemonFactory without making any live network calls.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_REVIEWER_MODEL, DEFAULT_WORKER_MODEL, modelFamily } from "../src/engine/pipeline";
import { createDaemonModels, openDaemonFactory } from "../src/host/daemon-host";
import { tempRepo } from "./helpers";

const SAFE_ENV_KEYS = new Set(["PATH", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "COMSPEC", "LANG", "LC_ALL", "TZ"]);

/**
 * Isolate credential discovery to a temporary HOME and PI_CODING_AGENT_DIR with only minimal OS env vars,
 * so ambient runner credentials (AWS_PROFILE, ~/.aws/credentials, API keys, etc.) cannot affect ModelRuntime.
 */
function withIsolatedCredentialEnv<T>(root: string, agentDir: string, fn: () => Promise<T>): Promise<T> {
  const fakeHome = join(root, "home");
  mkdirSync(fakeHome, { recursive: true });
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (!SAFE_ENV_KEYS.has(key)) delete process.env[key];
  }
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  return fn().finally(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(saved)) {
      if (value !== undefined) process.env[key] = value;
    }
  });
}

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `pi-factory-models-${prefix}-`));
  tempRoots.push(dir);
  return dir;
}

function writeAgentConfig(agentDir: string, options: { customProviderId: string; customModelId: string; customApiKey: string }): void {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify(
      {
        providers: {
          [options.customProviderId]: {
            name: "Local Test Provider",
            baseUrl: "http://127.0.0.1:9/v1",
            api: "openai-completions",
            models: [
              {
                id: options.customModelId,
                name: "Local Test Model",
                reasoning: false,
                contextWindow: 32768,
                maxTokens: 4096,
              },
            ],
          },
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(agentDir, "auth.json"),
    JSON.stringify(
      {
        [options.customProviderId]: {
          type: "api_key",
          key: options.customApiKey,
        },
        "google-ai-ultra": {
          type: "oauth",
          access: "test-ultra-access-token",
          refresh: "test-ultra-refresh-token",
          expires: Date.now() + 60 * 60 * 1000,
        },
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("openDaemonFactory ModelRuntime loading", () => {
  it("loads ModelRuntime from PI_CODING_AGENT_DIR with auth.json, models.json, and google-ai-ultra without network calls", async () => {
    const root = makeTempDir("env");
    const agentDir = join(root, "agent");
    const dataDir = join(root, "daemon-data");
    const socketPath = join(dataDir, "pi-factoryd.sock");

    writeAgentConfig(agentDir, {
      customProviderId: "local-custom",
      customModelId: "local-custom-1",
      customApiKey: "sk-local-test-key",
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("Unexpected network call during ModelRuntime startup");
    });

    await withIsolatedCredentialEnv(root, agentDir, async () => {
      const runtime = await createDaemonModels();
      expect(runtime.hasConfiguredAuth("google-ai-ultra")).toBe(true);
      expect(runtime.isUsingOAuth("google-ai-ultra")).toBe(true);
      expect(runtime.hasConfiguredAuth("local-custom")).toBe(true);

      const customAuth = await runtime.getAuth("local-custom");
      expect(customAuth?.auth.apiKey).toBe("sk-local-test-key");

      const ultraAvailable = await runtime.getAvailable("google-ai-ultra");
      expect(ultraAvailable.length).toBeGreaterThan(0);

      const factory = await openDaemonFactory({ dataDir, socketPath });
      try {
        const listed = await factory.host.providers.list();
        const ultra = listed.find((p) => p.providerId === "google-ai-ultra");
        expect(ultra).toBeDefined();
        expect(ultra!.models.length).toBeGreaterThan(0);

        const custom = listed.find((p) => p.providerId === "local-custom");
        expect(custom).toEqual({
          providerId: "local-custom",
          models: [{ id: "local-custom-1", name: "Local Test Model" }],
        });

        const providersOp = factory.operations.find((op) => op.name === "providers");
        expect(providersOp).toBeDefined();
        const opResult = (await providersOp!.execute({}, null, factory)) as Array<{
          providerId: string;
          models: Array<{ id: string; name: string }>;
        }>;
        expect(opResult.some((p) => p.providerId === "google-ai-ultra" && p.models.length > 0)).toBe(true);
        expect(opResult.some((p) => p.providerId === "local-custom" && p.models.some((m) => m.id === "local-custom-1"))).toBe(true);
      } finally {
        await factory.engine.settled();
        await factory.host.close();
      }

      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  it("loads ModelRuntime from an explicit agentDir option independent of PI_CODING_AGENT_DIR", async () => {
    const root = makeTempDir("explicit-agent-dir");
    const envAgentDir = join(root, "env-agent");
    const explicitAgentDir = join(root, "explicit-agent");
    const dataDir = join(root, "daemon-data");
    const socketPath = join(dataDir, "pi-factoryd.sock");

    mkdirSync(envAgentDir, { recursive: true });
    writeAgentConfig(explicitAgentDir, {
      customProviderId: "explicit-provider",
      customModelId: "explicit-model-1",
      customApiKey: "sk-explicit-key",
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("Unexpected network call during ModelRuntime startup");
    });

    await withIsolatedCredentialEnv(root, envAgentDir, async () => {
      const factory = await openDaemonFactory({ dataDir, socketPath, agentDir: explicitAgentDir });
      try {
        const listed = await factory.host.providers.list();
        expect(listed.find((p) => p.providerId === "explicit-provider")).toEqual({
          providerId: "explicit-provider",
          models: [{ id: "explicit-model-1", name: "Local Test Model" }],
        });
      } finally {
        await factory.engine.settled();
        await factory.host.close();
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  it("preserves custom options.models injection for deterministic tests", async () => {
    const root = makeTempDir("custom-models");
    const dataDir = join(root, "daemon-data");
    const socketPath = join(dataDir, "pi-factoryd.sock");

    const faux = fauxProvider({
      provider: "injected-faux",
      models: [{ id: "injected-model-1", name: "Injected Model 1" }],
    });
    const injectedModels = createModels();
    injectedModels.setProvider(faux.provider);

    const factory = await openDaemonFactory({ dataDir, socketPath, models: injectedModels });
    try {
      const listed = await factory.host.providers.list();
      expect(listed).toEqual([
        {
          providerId: "injected-faux",
          models: [{ id: "injected-model-1", name: "Injected Model 1" }],
        },
      ]);
    } finally {
      await factory.engine.settled();
      await factory.host.close();
    }
  });

  it("selects authenticated cross-family google-ai-ultra defaults when only google-ai-ultra is configured", async () => {
    const root = makeTempDir("ultra-only-defaults");
    const agentDir = join(root, "agent");
    const dataDir = join(root, "daemon-data");
    const socketPath = join(dataDir, "pi-factoryd.sock");
    const repo = tempRepo(root);

    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "auth.json"),
      JSON.stringify(
        {
          "google-ai-ultra": {
            type: "oauth",
            access: "test-ultra-access-token",
            refresh: "test-ultra-refresh-token",
            expires: Date.now() + 60 * 60 * 1000,
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("Unexpected network call during ModelRuntime startup");
    });

    await withIsolatedCredentialEnv(root, agentDir, async () => {
      const factory = await openDaemonFactory({ dataDir, socketPath, worktreeRoot: join(root, "wt") });
      try {
        factory.engine.addProject({ id: "demo", repoPath: repo, keyPrefix: "DEMO" });

        const defaultPreset = factory.engine.pipelineById("default")!;
        const worker = defaultPreset.stages[0]!.role;
        const reviewItem = defaultPreset.stages[0]!.gate.find((item) => item.kind === "question" && item.askedOf.kind === "agent");
        expect(reviewItem?.kind).toBe("question");
        if (reviewItem?.kind !== "question" || reviewItem.askedOf.kind !== "agent") throw new Error("Expected agent review item");
        const reviewer = reviewItem.askedOf;

        expect(worker.providerId).toBe("google-ai-ultra");
        expect(reviewer.providerId).toBe("google-ai-ultra");
        expect(modelFamily(worker)).not.toBeNull();
        expect(modelFamily(reviewer)).not.toBeNull();
        expect(modelFamily(worker)).not.toBe(modelFamily(reviewer));

        // All built-in presets listed by pipelines() and pipelineFor() reflect the authenticated defaults.
        const listedDefault = factory.engine.pipelines().find((entry) => entry.pipeline.id === "default")!.pipeline;
        expect(listedDefault.stages[0]!.role.providerId).toBe("google-ai-ultra");

        const projectDefault = factory.engine.pipelineFor("demo");
        expect(projectDefault.stages[0]!.role.providerId).toBe("google-ai-ultra");

        // usePipeline returns the built-in preset with authenticated defaults.
        const used = factory.engine.usePipeline("demo", "local-auto");
        expect(used.pipeline.stages[0]!.role.providerId).toBe("google-ai-ultra");

        // Prevent the scheduled worker thread from invoking a live LLM request while verifying createTask pipeline resolution.
        vi.spyOn(factory.host.threads, "send").mockResolvedValue(undefined);

        // createTask resolves the project's default pipeline using the authenticated cross-family models.
        const task = factory.engine.createTask(
          {
            projectId: "demo",
            title: "Test ultra defaults",
            brief: "Verify default role selection.",
            proofs: ["Works with google-ai-ultra only"],
          },
          null,
        );
        const detail = await factory.engine.describe(task.key);
        const taskWorker = detail.pipeline.stages[0]!.role;
        const taskReview = detail.pipeline.stages[0]!.gate.find((item) => item.kind === "question" && item.askedOf.kind === "agent");
        expect(taskWorker.providerId).toBe("google-ai-ultra");
        expect(taskReview?.kind === "question" && taskReview.askedOf.kind === "agent" && taskReview.askedOf.providerId).toBe("google-ai-ultra");
      } finally {
        await factory.engine.settled();
        await factory.host.close();
      }
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps built-in Anthropic and OpenAI defaults when no credentials are configured", async () => {
    const root = makeTempDir("empty-defaults");
    const agentDir = join(root, "agent");
    const dataDir = join(root, "daemon-data");
    const socketPath = join(dataDir, "pi-factoryd.sock");

    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "auth.json"), "{}", { mode: 0o600 });

    await withIsolatedCredentialEnv(root, agentDir, async () => {
      const factory = await openDaemonFactory({ dataDir, socketPath });
      try {
        const defaultPreset = factory.engine.pipelineById("default")!;
        const worker = defaultPreset.stages[0]!.role;
        const reviewItem = defaultPreset.stages[0]!.gate.find((item) => item.kind === "question" && item.askedOf.kind === "agent");
        expect(worker.providerId).toBe(DEFAULT_WORKER_MODEL.providerId);
        expect(worker.model).toBe(DEFAULT_WORKER_MODEL.model);
        expect(reviewItem?.kind === "question" && reviewItem.askedOf.kind === "agent" && reviewItem.askedOf.providerId).toBe(DEFAULT_REVIEWER_MODEL.providerId);
        expect(reviewItem?.kind === "question" && reviewItem.askedOf.kind === "agent" && reviewItem.askedOf.model).toBe(DEFAULT_REVIEWER_MODEL.model);
      } finally {
        await factory.engine.settled();
        await factory.host.close();
      }
    });
  });

  it("opens cleanly and lists providers even when auth.json is truncated or incomplete", async () => {
    const root = makeTempDir("incomplete-auth");
    const agentDir = join(root, "agent");
    const dataDir = join(root, "daemon-data");
    const socketPath = join(dataDir, "pi-factoryd.sock");

    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "auth.json"), "{", { mode: 0o600 });

    await withIsolatedCredentialEnv(root, agentDir, async () => {
      const factory = await openDaemonFactory({ dataDir, socketPath });
      try {
        const listed = await factory.host.providers.list();
        expect(listed.some((p) => p.providerId === "google-ai-ultra" && p.models.length > 0)).toBe(true);
        const defaultPreset = factory.engine.pipelineById("default")!;
        expect(defaultPreset.stages[0]!.role.providerId).toBe(DEFAULT_WORKER_MODEL.providerId);
      } finally {
        await factory.engine.settled();
        await factory.host.close();
      }
    });
  });
});
