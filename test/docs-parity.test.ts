// Verifies package.json Pi extension discovery metadata and README.md documentation parity
// against the generated operations registry help.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Engine } from "../src/engine/engine";
import type { FactoryHost } from "../src/host/types";
import { OPERATIONS } from "../src/operations";
import { commands, runCommandLine, toolName } from "../src/operations/registry";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(rootDir, "package.json"), "utf8")) as {
  keywords?: string[];
  pi?: { extensions?: string[] };
  files?: string[];
};
const readme = readFileSync(resolve(rootDir, "README.md"), "utf8");

describe("Pi extension packaging and README documentation parity", () => {
  it("configures package.json for standard Pi extension discovery", () => {
    expect(pkg.keywords).toContain("pi-package");
    expect(pkg.pi?.extensions).toEqual(["./dist/src/extension/index.js"]);
    expect(existsSync(resolve(rootDir, "src/extension/index.ts"))).toBe(true);
  });

  it("documents every generated /factory command and every factory_* tool in README.md", async () => {
    const services = { engine: {} as Engine, host: {} as FactoryHost };
    const allCommands = commands(OPERATIONS, services);
    const help = await runCommandLine(allCommands, "help", null);
    expect(help.ok).toBe(true);

    // Every generated `/factory <name>` command line appears in README.md.
    for (const cmd of allCommands.values()) {
      expect(readme).toContain(cmd.usage);
    }

    // Every generated `factory_*` agent tool appears in README.md.
    for (const op of OPERATIONS) {
      if (op.surfaces.tool === true) {
        expect(readme).toContain(toolName(op));
      }
    }

    // Required documentation sections, valid Pi install commands, project setup, and daemon stop for both install paths.
    expect(readme).toContain("pi install npm:pi-factory");
    expect(readme).toContain("pi install .");
    expect(readme).toContain("npx pi-factory add-project");
    expect(readme).toContain("node ./dist/src/daemon/cli.js add-project");
    expect(readme).toContain("npx pi-factory stop");
    expect(readme).toContain("node ./dist/src/daemon/cli.js stop");
    expect(readme).toContain("/factory board");
    expect(readme).toContain("/factory answer");
    expect(readme).toContain("/factory swap");
    expect(readme).toContain("/factory swap-thread");
    expect(readme).toContain("pi-factoryd");
    expect(readme).toContain("## Troubleshooting");
  });
});
