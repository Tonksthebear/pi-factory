// PiPluginHost's threads on pi-durable: exact active/idle state, queued messages and running tool calls read from
// durable state (pi.live, pi.inbox), spend from pi.usage, and all of it still there after the host reopens.
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { PiPluginHost } from "../src/host/plugin-host";
import { call, openHarness, removeDir, say, textOf, WORKER, type Harness } from "./helpers";

let harness: Harness | null = null;
afterEach(async () => {
  if (harness !== null) {
    await harness.close();
    removeDir(harness.root);
    harness = null;
  }
});

describe("PiPluginHost threads", () => {
  it("shows an active tool call and a queued message exactly, then idle, and keeps them across a reopen", async () => {
    harness = await openHarness({ codingTools: false });
    const { host, root, repo } = harness;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    host.agents.registerTool({
      name: "test_block",
      description: "Waits until the test releases it.",
      parameters: { type: "object", properties: {} },
      roles: ["worker"],
      execute: async () => {
        entered();
        await gate;
        return { text: "released", isError: false };
      },
    });
    harness.setWorker((messages) => {
      const last = messages.at(-1)!;
      if (last.role === "user" && textOf(last) === "start") return call("test_block", {});
      if (last.role === "user") return say(`answered: ${textOf(last)}`);
      return say("the block ended");
    });

    const id = await host.threads.create({ role: "worker", title: "probe", model: WORKER, cwd: repo, instructions: "Test thread." });
    expect(await host.threads.status(id)).toEqual({ threadId: id, state: "idle", queued: 0, activeTools: [], lastFailure: null });

    await host.threads.send(id, "start");
    await inside;
    expect(await host.threads.status(id)).toMatchObject({ state: "active", queued: 0, activeTools: ["test_block"] });

    await host.threads.send(id, "second");
    expect(await host.threads.status(id)).toMatchObject({ state: "active", queued: 1, activeTools: ["test_block"] });

    release();
    await host.threads.waitForIdle();
    expect(await host.threads.status(id)).toEqual({ threadId: id, state: "idle", queued: 0, activeTools: [], lastFailure: null });
    const usage = await host.threads.usage(id);
    expect(usage!.totalTokens).toBeGreaterThan(0);
    expect(Object.keys(usage!.byModel)).toEqual(["alpha/alpha-coder-2"]);
    expect(await host.threads.status("999999")).toBeNull();

    await host.close();
    // Reopen the same data directory: the thread, its state and its spend are durable.
    const models = createModels();
    models.setProvider(fauxProvider({ provider: WORKER.providerId, models: [{ id: WORKER.model }] }).provider);
    const reopened = await PiPluginHost.open({ dataDir: join(root, "data"), models, codingTools: false });
    try {
      expect(await reopened.threads.status(id)).toEqual({ threadId: id, state: "idle", queued: 0, activeTools: [], lastFailure: null });
      expect(await reopened.threads.usage(id)).toEqual(usage);
      expect((await reopened.providers.list()).map((provider) => [provider.providerId, provider.models.map((model) => model.id)])).toEqual([["alpha", ["alpha-coder-2"]]]);
    } finally {
      await reopened.close();
    }
    removeDir(root);
    harness = null;
  });

  it("lists the providers and models threads can run on", async () => {
    harness = await openHarness({ codingTools: false });
    const listed = await harness.host.providers.list();
    expect(listed.map((provider) => provider.providerId)).toEqual(["alpha", "beta"]);
    expect(listed[1]!.models.map((model) => model.id)).toEqual(["beta-review-1"]);
  });
});
