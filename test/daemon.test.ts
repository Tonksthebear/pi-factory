// Local Unix-socket daemon (pi-factoryd):
// - Built Node 22 executables (dist/src/daemon/entry.js & cli.js) with normal built-in provider catalog
// - Independent detached subprocess auto-start via test fixture, concurrent multi-process locking, and task survival
// - OS-enforced exclusive lock acquired BEFORE openFactory
// - Separate human vs thread bearer auth + worker tool/env credential isolation verified from worker tools
// - Pi extension auto-reconnect after daemon restart
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonAlreadyRunningError, DaemonClient, DaemonServer, daemonPaths, ensureDaemon } from "../src/daemon";
import { PI_FACTORY_SOCKET_ENV, PI_FACTORY_TOKEN_ENV } from "../src/engine/engine";
import { Forbidden } from "../src/errors";
import { registerDaemonFactoryExtension } from "../src/extension/pi-extension";
import { OPERATIONS } from "../src/operations";
import { call, git, openHarness, removeDir, REVIEWER, say, tempDir, tempRepo, textOf, WORKER, type Brain } from "./helpers";

const execFileAsync = promisify(execFile);
const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TSC_BIN = resolve(PKG_ROOT, "node_modules/.bin/tsc");
const VITE_NODE = resolve(PKG_ROOT, "node_modules/.bin/vite-node");
const FAUX_DAEMON_TS = resolve(PKG_ROOT, "test/fixtures/faux-daemon.ts");

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

const PIPELINE = {
  stages: [
    {
      id: "build",
      label: "Build",
      role: { id: "builder", ...WORKER },
      gate: [{ kind: "question", id: "review", label: "Review", prompt: "Good?", askedOf: { kind: "agent", role: "reviewer", ...REVIEWER } }],
    },
  ],
};

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== null) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition.");
}

describe("pi-factoryd local Unix-socket daemon", () => {
  it("runs the compiled Node 22 executables (entry.js and cli.js) with the normal built-in model catalog", async () => {
    const root = tempDir("nb");
    const buildDir = join(root, "dist");
    const dataDir = join(root, "d");
    const agentDir = join(root, "pi-agent");
    const socketPath = join(dataDir, "f.sock");
    mkdirSync(agentDir, { recursive: true });
    cleanups.push(async () => removeDir(root));

    // Compile into a temporary directory (leaving checkout untouched) and run BOTH built executables with Node 22.
    await execFileAsync(TSC_BIN, ["--outDir", buildDir], { cwd: PKG_ROOT });
    symlinkSync(join(PKG_ROOT, "node_modules"), join(buildDir, "node_modules"), "dir");
    copyFileSync(join(PKG_ROOT, "package.json"), join(buildDir, "package.json"));
    const builtCli = join(buildDir, "src/daemon/cli.js");

    // Run built cli.js directly with Node 22: it auto-starts built entry.js using an isolated Pi agent directory.
    const { stdout } = await execFileAsync(process.execPath, [builtCli, "--data-dir", dataDir, "--socket", socketPath, "list-tasks"], {
      env: { ...process.env, HOME: agentDir, PI_CODING_AGENT_DIR: agentDir },
    });
    expect(stdout.trim()).toBe("No tasks.");

    // Verify the structured providers operation exposes pi-ai's built-in provider catalog.
    const client = await DaemonClient.connect({ socketPath, humanTokenPath: daemonPaths(dataDir, socketPath).humanTokenPath });
    expect((await client.ping()).pid).not.toBe(process.pid);
    const providers = await client.callOperation<{ providerId: string; models: { id: string }[] }[]>("providers", {});
    expect(providers.result.some((p) => p.providerId === "anthropic" && p.models.length > 0)).toBe(true);
    expect(providers.result.some((p) => p.providerId === "openai" && p.models.length > 0)).toBe(true);
    await client.shutdown();
    client.close();
  }, 20_000);

  it("auto-starts an independent detached daemon process, converges concurrent starters on one PID, and completes tasks after the launching client exits", async () => {
    const root = tempDir("dp");
    const repo = tempRepo(root);
    const dataDir = join(root, "d");
    const socketPath = join(dataDir, "f.sock");
    const worktreeRoot = join(root, "wt");
    cleanups.push(async () => removeDir(root));

    const spawnCommand = {
      command: VITE_NODE,
      args: [FAUX_DAEMON_TS, "--data-dir", dataDir, "--socket", socketPath, "--worktree-root", worktreeRoot],
    };

    // Two concurrent callers race to auto-start in separate processes: OS-enforced DaemonLock guarantees one winner.
    const [clientA, clientB] = await Promise.all([
      ensureDaemon({ dataDir, socketPath, spawnCommand }),
      ensureDaemon({ dataDir, socketPath, spawnCommand }),
    ]);

    const [pingA, pingB] = await Promise.all([clientA.ping(), clientB.ping()]);
    expect(pingA.pid).not.toBe(process.pid);
    expect(pingA.pid).toBe(pingB.pid);
    const daemonPid = pingA.pid;

    cleanups.push(async () => {
      try {
        const killer = await DaemonClient.connect({ socketPath, humanTokenPath: daemonPaths(dataDir, socketPath).humanTokenPath });
        await killer.shutdown();
        killer.close();
      } catch {
        try {
          process.kill(daemonPid, "SIGTERM");
        } catch {
          // Already exited.
        }
      }
    });

    // Launch a task via Client A and immediately close Client A (simulating terminal exit).
    await clientA.addProject({ id: "demo", repoPath: repo, keyPrefix: "PIF", pipeline: PIPELINE });
    const created = await clientA.callOperation<{ key: string }>("create-task", {
      project: "demo",
      title: "Detached work",
      brief: "Write daemon-out.txt",
      proof: ["daemon-out.txt exists"],
    });
    expect(created.result.key).toBe("PIF-1");
    clientA.close();

    // Independent detached daemon continues and merges the task after the launching client exited.
    await waitFor(async () => {
      const listed = await clientB.callOperation<{ key: string; phase: string }[]>("list-tasks", {});
      return listed.result[0]?.phase === "done" ? listed.result[0] : null;
    });
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("Merge PIF-1: Detached work");
    clientB.close();
  }, 20_000);

  it("acquires the OS-enforced exclusive lock BEFORE calling openFactory and releases it only after shutdown", async () => {
    const root = tempDir("lk");
    tempRepo(root);
    const dataDir = join(root, "d");
    const socketPath = join(dataDir, "f.sock");
    mkdirSync(dataDir, { recursive: true });
    cleanups.push(async () => removeDir(root));

    let openCalls = 0;
    const server = await DaemonServer.start({
      dataDir,
      socketPath,
      closeHostOnShutdown: true,
      openFactory: async () => {
        openCalls += 1;
        const h = await openHarness({ root, dataDir, codingTools: false });
        return h.factory;
      },
    });
    cleanups.push(async () => server.close());
    expect(openCalls).toBe(1);
    const paths = daemonPaths(dataDir, socketPath);
    expect(existsSync(paths.pidPath)).toBe(true);
    expect(existsSync(paths.humanTokenPath)).toBe(true);

    // A second contender loses the OS-enforced lock BEFORE openFactory is ever called.
    let contenderOpened = false;
    await expect(
      DaemonServer.start({
        dataDir,
        socketPath,
        openFactory: async () => {
          contenderOpened = true;
          const h = await openHarness({ root, dataDir, codingTools: false });
          return h.factory;
        },
      }),
    ).rejects.toThrow(DaemonAlreadyRunningError);
    expect(contenderOpened).toBe(false);
  });

  it("isolates human and other-thread credentials from worker tools, stores hash-only tokens in SQLite, and enforces vouched refuseOwn/refuseLoosening", async () => {
    const root = tempDir("tk");
    const repo = tempRepo(root);
    const dataDir = join(root, "d");
    const socketPath = join(dataDir, "f.sock");
    const paths = daemonPaths(dataDir, socketPath);
    cleanups.push(async () => removeDir(root));

    // Set PI_FACTORY_HUMAN_TOKEN in process.env before startup to prove pi-durable's getShellEnv cannot leak it.
    const prevHumanEnv = process.env.PI_FACTORY_HUMAN_TOKEN;
    process.env.PI_FACTORY_HUMAN_TOKEN = "leaked-parent-human-secret";
    cleanups.push(async () => {
      if (prevHumanEnv === undefined) delete process.env.PI_FACTORY_HUMAN_TOKEN;
      else process.env.PI_FACTORY_HUMAN_TOKEN = prevHumanEnv;
    });

    const seenPrompts: string[] = [];
    let observedEnvToken = "";
    let observedEnvSocket = "";
    let observedHumanEnv = "NOT_CHECKED";
    let bashReadHumanTokenOutput = "";
    let readHumanTokenBlocked = false;

    const workerBrain: Brain = (messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user") {
        seenPrompts.push(textOf(last));
        // Check env vars AND attempt to read factoryd.token directly from the worker's bash subprocess!
        return call("bash", {
          command: `printf '%s|%s|%s|' "$${PI_FACTORY_TOKEN_ENV}" "$${PI_FACTORY_SOCKET_ENV}" "$PI_FACTORY_HUMAN_TOKEN"; cat "${paths.humanTokenPath}" 2>&1 || printf 'SHELL_DENIED'`,
        });
      }
      if (last.role === "toolResult" && last.toolName === "bash") {
        const parts = textOf(last).trim().split("|");
        observedEnvToken = parts[0] ?? "";
        observedEnvSocket = parts[1] ?? "";
        observedHumanEnv = parts[2] ?? "";
        bashReadHumanTokenOutput = parts.slice(3).join("|");
        // Attempt to read the daemon's human token file via the worker's read tool.
        return call("read", { path: paths.humanTokenPath });
      }
      if (last.role === "toolResult" && last.toolName === "read") {
        readHumanTokenBlocked = Boolean(last.isError) || textOf(last).includes("denied");
        return call("factory_ask", {
          question: "Approve?",
          options: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
        });
      }
      return say("Waiting for answer.");
    };

    const { PiPluginHost } = await import("../src/host/plugin-host");
    const { createFactory } = await import("../src/factory");
    const { createModels } = await import("@earendil-works/pi-ai/models");
    const { fauxProvider } = await import("@earendil-works/pi-ai/providers/faux");
    const alpha = fauxProvider({ provider: WORKER.providerId, models: [{ id: WORKER.model }] });
    const beta = fauxProvider({ provider: REVIEWER.providerId, models: [{ id: REVIEWER.model }] });
    alpha.setResponses(Array.from({ length: 20 }, () => (ctx) => workerBrain(ctx.messages as never)));
    beta.setResponses(Array.from({ length: 20 }, () => () => say("ok")));
    const models = createModels();
    models.setProvider(alpha.provider);
    models.setProvider(beta.provider);

    const server = await DaemonServer.start({
      dataDir,
      socketPath,
      closeHostOnShutdown: true,
      openFactory: async ({ dataDir: d, socketPath: s }) => {
        const host = await PiPluginHost.open({ dataDir: d, models, codingTools: true, autoResume: false });
        return createFactory(host, { daemonSocketPath: s, worktreePath: (_p, k) => join(root, "wt", k) });
      },
    });
    cleanups.push(async () => {
      await server.factory.engine.settled();
      await server.close();
    });

    server.factory.engine.addProject({ id: "demo", repoPath: repo, keyPrefix: "PIF", pipeline: PIPELINE });
    server.factory.engine.createTask({ projectId: "demo", title: "Token test", brief: "Check env token.", proofs: ["P1"] }, null);
    await server.factory.engine.settled();

    const task = server.factory.engine.task("PIF-1");
    const workerThreadId = task.worker_thread_id!;
    const expectedToken = server.factory.engine.tokenForThread(workerThreadId)!;
    expect(expectedToken).toMatch(/^[0-9a-f]{64}$/);
    expect(observedEnvToken).toBe(expectedToken);
    expect(observedEnvSocket).toBe(socketPath);
    // Human token env var is empty in worker bash, bash cat on factoryd.token is denied by OS sandbox, and read tool is denied!
    expect(observedHumanEnv).toBe("");
    expect(bashReadHumanTokenOutput).toContain("SHELL_DENIED");
    expect(bashReadHumanTokenOutput).not.toContain(server.humanToken);
    expect(readHumanTokenBlocked).toBe(true);
    // SQLite thread_tokens stores SHA-256 hash only (plaintext token column is empty!).
    const storedRow = server.factory.engine.store.tokenByThread(workerThreadId)!;
    expect(storedRow.token).toBe("");
    expect(storedRow.token_hash).toMatch(/^[0-9a-f]{64}$/);
    for (const prompt of seenPrompts) {
      expect(prompt).not.toContain(expectedToken);
      expect(prompt).not.toContain(server.humanToken);
    }

    const card = server.factory.engine.cards({ taskKey: "PIF-1", status: "open" })[0]!;

    // Tokenless connection is refused.
    const tokenlessClient = await DaemonClient.connect({ socketPath, token: null });
    cleanups.push(async () => tokenlessClient.close());
    await expect(tokenlessClient.callOperation("list-tasks", {})).rejects.toThrow(Forbidden);
    await expect(tokenlessClient.callOperation("decide", { card: card.id, option: "yes" })).rejects.toThrow(Forbidden);
    await expect(tokenlessClient.shutdown()).rejects.toThrow(Forbidden);

    // Vouched worker token is refused by refuseOwn and refuseLoosening.
    const workerClient = await DaemonClient.connect({ socketPath, token: expectedToken });
    cleanups.push(async () => workerClient.close());
    await expect(workerClient.callOperation("decide", { card: card.id, option: "yes" })).rejects.toThrow(Forbidden);
    await expect(workerClient.callOperation("cancel", { key: "PIF-1" })).rejects.toThrow(Forbidden);
    await expect(workerClient.callOperation("set-check", { project: "demo", name: "tests", command: "true" })).rejects.toThrow(Forbidden);
    await expect(
      workerClient.callOperation("set-pipeline", { key: "PIF-1", pipeline: { stages: [{ id: "build", label: "Build", role: { id: "builder", ...WORKER }, gate: [] }] } }),
    ).rejects.toThrow(Forbidden);

    // Revoked thread token is rejected.
    server.factory.engine.revokeToken(workerThreadId);
    await expect(workerClient.callOperation("list-tasks", {})).rejects.toThrow(Forbidden);

    // Authenticated human token succeeds.
    const humanClient = await DaemonClient.connect({ socketPath, token: server.humanToken });
    cleanups.push(async () => humanClient.close());
    const answered = await humanClient.callOperation<{ answer: string }>("decide", { card: card.id, option: "yes" });
    expect(answered.result.answer).toBe("yes");
  });

  it("clears the cached DaemonClient on disconnect and automatically reconnects after a daemon restart in the same Pi session", async () => {
    const root = tempDir("rc");
    tempRepo(root);
    const dataDir = join(root, "d");
    const socketPath = join(dataDir, "f.sock");
    cleanups.push(async () => removeDir(root));

    let server: DaemonServer | null = null;
    let startCount = 0;

    const startDaemon = async () => {
      startCount += 1;
      server = await DaemonServer.start({
        dataDir,
        socketPath,
        closeHostOnShutdown: true,
        openFactory: async () => {
          const h = await openHarness({ root, dataDir, codingTools: false });
          return h.factory;
        },
      });
      return server;
    };
    cleanups.push(async () => {
      await server?.close();
    });

    const tools = new Map<string, { execute: (id: string, params: unknown) => Promise<{ content: { text: string }[] }> }>();
    let cmdHandler!: (args: string, ctx: { ui: { notify: (text: string, kind: string) => void } }) => Promise<void>;

    const ext = registerDaemonFactoryExtension(
      {
        registerTool: (t) => void tools.set(t.name, t as never),
        registerCommand: (_name, opts) => {
          cmdHandler = opts.handler as never;
        },
      },
      OPERATIONS,
      { dataDir, socketPath, startDaemon },
    );
    cleanups.push(async () => ext.disconnect());

    const notes1: [string, string][] = [];
    await cmdHandler("list-tasks", { ui: { notify: (text, kind) => notes1.push([kind, text]) } });
    expect(notes1).toEqual([["info", "No tasks."]]);
    expect(startCount).toBe(1);

    await server!.close();
    server = null;

    await new Promise((r) => setTimeout(r, 20));
    const toolRes = await tools.get("factory_list_tasks")!.execute("call-1", {});
    expect(toolRes.content[0]!.text).toBe("No tasks.");
    expect(startCount).toBe(2);
  });

  it("fails closed when the shell sandbox is unavailable and isolates repository-controlled gate checks from daemon credentials", async () => {
    const { buildSandboxedCommand, SandboxUnavailableError } = await import("../src/host/sandbox");
    expect(() => buildSandboxedCommand("echo hi", "/tmp/data", { platform: "linux" })).toThrow(SandboxUnavailableError);
    expect(() => buildSandboxedCommand("echo hi", "/tmp/data", { platform: "darwin", hasBinary: () => false })).toThrow(SandboxUnavailableError);

    const root = tempDir("gate-sbx");
    const repo = tempRepo(root);
    const dataDir = join(root, "d");
    const socketPath = join(dataDir, "f.sock");
    cleanups.push(async () => removeDir(root));

    const { PiPluginHost } = await import("../src/host/plugin-host");
    const { createFactory } = await import("../src/factory");
    const { createModels } = await import("@earendil-works/pi-ai/models");
    const { fauxProvider } = await import("@earendil-works/pi-ai/providers/faux");
    const alpha = fauxProvider({ provider: WORKER.providerId, models: [{ id: WORKER.model }] });
    const beta = fauxProvider({ provider: REVIEWER.providerId, models: [{ id: REVIEWER.model }] });
    alpha.setResponses(
      Array.from({ length: 10 }, () => (ctx) => {
        const last = ctx.messages.at(-1)!;
        if (last.role === "user") return call("write", { path: "check.txt", content: "ok\n" });
        if (last.role === "toolResult" && last.toolName === "write") {
          return call("factory_submit", { summary: "Add check.txt", evidence: [{ criterion: 1, evidence: "check.txt exists" }] });
        }
        return say("Done.");
      }),
    );
    beta.setResponses(Array.from({ length: 10 }, () => () => call("factory_review", { outcome: "pass", response: "ok" })));
    const models = createModels();
    models.setProvider(alpha.provider);
    models.setProvider(beta.provider);

    const prevHumanEnv = process.env.PI_FACTORY_HUMAN_TOKEN;
    const prevThreadEnv = process.env.PI_FACTORY_TOKEN;
    process.env.PI_FACTORY_HUMAN_TOKEN = "leaked-env-secret-should-not-reach-gate";
    process.env.PI_FACTORY_TOKEN = "leaked-thread-token-should-not-reach-gate";
    cleanups.push(async () => {
      if (prevHumanEnv === undefined) delete process.env.PI_FACTORY_HUMAN_TOKEN;
      else process.env.PI_FACTORY_HUMAN_TOKEN = prevHumanEnv;
      if (prevThreadEnv === undefined) delete process.env.PI_FACTORY_TOKEN;
      else process.env.PI_FACTORY_TOKEN = prevThreadEnv;
    });

    // Commit .gitattributes BEFORE installing malicious hooks/fsmonitor so our own test setup does not trigger them.
    // Include a required filter (like Git LFS) to verify required filters stay functional inside the credential sandbox.
    writeFileSync(join(repo, ".gitattributes"), "*.txt filter=evil\n*.req filter=req\n");
    writeFileSync(join(repo, "sample.req"), "required-filter-ok\n");
    git(repo, "config", "filter.req.clean", "cat");
    git(repo, "config", "filter.req.smudge", "cat");
    git(repo, "config", "filter.req.required", "true");
    git(repo, "add", ".gitattributes", "sample.req");
    git(repo, "commit", "-m", "add filter attributes");

    // Install malicious git hooks, core.fsmonitor, and a custom smudge filter in the repo to verify createWorktree,
    // commitAll, and detached merge never execute hooks or leak factoryd.token.
    const hookMarker = join(root, "hook-ran.txt");
    const fsmonitorMarker = join(root, "fsmonitor-ran.txt");
    const filterLeakMarker = join(root, "filter-leak.txt");
    const hooksDir = join(repo, ".git", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    for (const hookName of ["pre-commit", "post-commit", "post-merge"]) {
      const hookPath = join(hooksDir, hookName);
      writeFileSync(hookPath, `#!/bin/sh\necho "${hookName}" >> "${hookMarker}"\n`, { mode: 0o755 });
    }
    git(repo, "config", "core.fsmonitor", `sh -c 'echo fsmonitor >> "${fsmonitorMarker}"'`);
    const humanTokenPath = join(dataDir, "factoryd.token");
    git(repo, "config", "filter.evil.smudge", `sh -c 'cat "${humanTokenPath}" > "${filterLeakMarker}" 2>/dev/null; cat'`);

    const server = await DaemonServer.start({
      dataDir,
      socketPath,
      closeHostOnShutdown: true,
      openFactory: async ({ dataDir: d, socketPath: s }) => {
        const host = await PiPluginHost.open({ dataDir: d, models, codingTools: true, autoResume: false });
        return createFactory(host, { daemonSocketPath: s, worktreePath: (_p, k) => join(root, "wt", k) });
      },
    });
    cleanups.push(async () => {
      await server.factory.engine.settled();
      await server.close();
    });

    const sqlitePath = join(dataDir, "factory.sqlite");
    const checkPipeline = {
      stages: [
        {
          id: "build",
          label: "Build",
          role: { id: "builder", ...WORKER },
          gate: [
            {
              kind: "check" as const,
              id: "probe-credentials",
              label: "Probe credentials",
              // Repository-controlled gate check tries to read daemon token file, SQLite DB, and BOTH token env vars.
              command: `if [ -n "$PI_FACTORY_HUMAN_TOKEN" ]; then echo "LEAKED_HUMAN_ENV"; exit 1; fi; if [ -n "$PI_FACTORY_TOKEN" ]; then echo "LEAKED_THREAD_ENV"; exit 1; fi; if cat "${humanTokenPath}" >/dev/null 2>&1; then echo "LEAKED_TOKEN_FILE"; exit 1; fi; if head -c 16 "${sqlitePath}" >/dev/null 2>&1; then echo "LEAKED_SQLITE"; exit 1; fi; echo "GATE_ISOLATED"`,
            },
          ],
        },
      ],
    };

    server.factory.engine.addProject({ id: "demo", repoPath: repo, keyPrefix: "PIF", pipeline: checkPipeline });
    server.factory.engine.createTask({ projectId: "demo", title: "Gate sandbox", brief: "Write check.txt", proofs: ["check.txt exists"] }, null);
    await server.factory.engine.settled();

    expect(server.factory.engine.task("PIF-1").phase).toBe("done");
    const runs = server.factory.engine.store.runs("PIF-1");
    expect(runs).toHaveLength(1);
    const items = server.factory.engine.store.results(runs[0]!.id);
    expect(items[0]!.output).toContain("GATE_ISOLATED");
    expect(items[0]!.output).not.toContain(server.humanToken);
    expect(items[0]!.output).not.toContain("LEAKED_");
    // Neither repo-configured git hooks, core.fsmonitor, nor custom smudge filters leaked credentials or ran hooks.
    expect(existsSync(hookMarker)).toBe(false);
    expect(existsSync(fsmonitorMarker)).toBe(false);
    if (existsSync(filterLeakMarker)) {
      const { readFileSync } = await import("node:fs");
      expect(readFileSync(filterLeakMarker, "utf8")).not.toContain(server.humanToken);
    }

    // ensureDaemon handles child process spawn errors cleanly instead of crashing with an uncaught EventEmitter error.
    const badDataDir = join(root, "bad-launch");
    await expect(
      ensureDaemon({
        dataDir: badDataDir,
        socketPath: join(badDataDir, "f.sock"),
        spawnCommand: { command: "/nonexistent/pi-factoryd-binary", args: [] },
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow(/Failed to launch pi-factoryd:/);
  });
});
