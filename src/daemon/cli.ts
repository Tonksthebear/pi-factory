#!/usr/bin/env node
// Standalone pi-factory CLI executable: auto-starts pi-factoryd on demand and runs one /factory command line,
// or daemon administrative commands (`add-project`, `stop` / `shutdown`).
import { resolve } from "node:path";
import { defaultDataDir, ensureDaemon } from "./autostart.js";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let dataDir = defaultDataDir();
  let socketPath: string | undefined;
  const commandArgs: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--data-dir" && argv[i + 1] !== undefined) dataDir = argv[++i]!;
    else if (arg === "--socket" && argv[i + 1] !== undefined) socketPath = argv[++i]!;
    else commandArgs.push(arg);
  }

  const client = await ensureDaemon({
    dataDir,
    ...(socketPath === undefined ? {} : { socketPath }),
  });
  try {
    const [sub, ...rest] = commandArgs;
    if (sub === "stop" || sub === "shutdown") {
      await client.shutdown();
      process.stdout.write("Stopped pi-factoryd.\n");
      return;
    }
    if (sub === "add-project") {
      const [id, repoPath, keyPrefix] = rest;
      if (!id || !repoPath || !keyPrefix) {
        process.stderr.write("Usage: pi-factory add-project <id> <repo-path> <key-prefix>\n");
        process.exitCode = 1;
        return;
      }
      await client.addProject({ id, repoPath: resolve(repoPath), keyPrefix });
      process.stdout.write(`Added project ${id} (${keyPrefix}) at ${resolve(repoPath)}.\n`);
      return;
    }
    const line = commandArgs.map((arg) => (/[\s"']/.test(arg) ? JSON.stringify(arg) : arg)).join(" ");
    const output = await client.runCommand(line || "help");
    process.stdout.write(`${output}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  } finally {
    client.close();
  }
}

void main();
