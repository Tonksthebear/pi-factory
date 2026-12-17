#!/usr/bin/env node
// Standalone pi-factory CLI executable: auto-starts pi-factoryd on demand and runs one /factory command line,
// or daemon administrative commands (`add-project`, `web`, `stop` / `shutdown`).
import { resolve } from "node:path";
import { defaultDataDir, ensureDaemon } from "./autostart.js";
import { parseHttpPort } from "./utils.js";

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

  const [sub, ...rest] = commandArgs;
  if (sub === "web") {
    let httpPort: number | undefined =
      process.env.PI_FACTORY_HTTP_PORT !== undefined && process.env.PI_FACTORY_HTTP_PORT.trim() !== ""
        ? parseHttpPort(process.env.PI_FACTORY_HTTP_PORT, "PI_FACTORY_HTTP_PORT")
        : undefined;
    let webDir: string | undefined =
      process.env.PI_FACTORY_WEB_DIR !== undefined && process.env.PI_FACTORY_WEB_DIR.trim() !== ""
        ? resolve(process.env.PI_FACTORY_WEB_DIR.trim())
        : undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === "--http-port" && rest[i + 1] !== undefined) httpPort = parseHttpPort(rest[++i]!, "--http-port");
      else if (arg === "--web-dir" && rest[i + 1] !== undefined) webDir = resolve(rest[++i]!);
    }

    const daemonArgs = ["--http-port", String(httpPort ?? 0)];
    if (webDir !== undefined) daemonArgs.push("--web-dir", webDir);

    const client = await ensureDaemon({
      dataDir,
      ...(socketPath === undefined ? {} : { socketPath }),
      daemonArgs,
    });
    try {
      const { launchUrl } = await client.httpLaunchUrl({
        ...(httpPort === undefined ? {} : { port: httpPort }),
        ...(webDir === undefined ? {} : { webDir }),
      });
      process.stdout.write(`${launchUrl}\n`);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    } finally {
      client.close();
    }
    return;
  }

  const client = await ensureDaemon({
    dataDir,
    ...(socketPath === undefined ? {} : { socketPath }),
  });
  try {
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

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
