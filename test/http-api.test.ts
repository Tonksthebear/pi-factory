// Deterministic tests for pi-factoryd's locked-down 127.0.0.1 HTTP/WS API, static SPA hosting, and `pi-factory web`.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { createConnection, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { CSP_HEADER, DaemonClient, DaemonHttpServer, DaemonServer, daemonPaths } from "../src/daemon";
import { FactoryError } from "../src/errors";
import { openHarness, removeDir, REVIEWER, say, tempDir, WORKER } from "./helpers";

const execFileAsync = promisify(execFile);
const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TSC_BIN = resolve(PKG_ROOT, "node_modules/.bin/tsc");

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface RawHttpResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: string;
  json: <T = unknown>() => T;
}

function rawRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<RawHttpResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body,
            json: <T = unknown>() => JSON.parse(body) as T,
          });
        });
      },
    );
    req.on("error", rejectPromise);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function encodeClientWsFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payload[i]! ^ mask[i & 3]!;
  }
  return Buffer.concat([header, mask, masked]);
}

interface TestWsClient {
  socket: Socket;
  sendRaw: (frame: Buffer) => void;
  sendJson: (payload: unknown) => void;
  sendPing: (payload: string) => void;
  nextFrame: (timeoutMs?: number) => Promise<{ opcode: number; payload: Buffer; text: string }>;
  waitForMessage: <T = Record<string, unknown>>(
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<T>;
  close: () => Promise<void>;
}

function rawWsUpgrade(options: {
  port: number;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
}): Promise<{ statusCode: number; headersRaw: string; client?: TestWsClient }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const key = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");

    const socket: Socket = createConnection({ host: "127.0.0.1", port: options.port });
    let buffer: Buffer = Buffer.alloc(0);
    let handshakeDone = false;

    const frames: { opcode: number; payload: Buffer; text: string }[] = [];
    const waiters: ((frame: { opcode: number; payload: Buffer; text: string }) => void)[] = [];

    const parseFrames = () => {
      while (buffer.length >= 2) {
        const b0 = buffer[0]!;
        const b1 = buffer[1]!;
        const opcode = b0 & 0x0f;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buffer.length < 4) return;
          len = buffer.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buffer.length < 10) return;
          len = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        if (buffer.length < offset + len) return;
        const payload = Buffer.from(buffer.subarray(offset, offset + len));
        buffer = buffer.subarray(offset + len);
        const frame = { opcode, payload, text: payload.toString("utf8") };
        const waiter = waiters.shift();
        if (waiter !== undefined) {
          waiter(frame);
        } else {
          frames.push(frame);
        }
      }
    };

    const nextFrame = (timeoutMs = 5_000): Promise<{ opcode: number; payload: Buffer; text: string }> => {
      const queued = frames.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error("Timed out waiting for WebSocket frame.")), timeoutMs);
        waiters.push((frame) => {
          clearTimeout(timer);
          res(frame);
        });
      });
    };

    const waitForMessage = async <T = Record<string, unknown>>(
      predicate: (msg: Record<string, unknown>) => boolean,
      timeoutMs = 5_000,
    ): Promise<T> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const frame = await nextFrame(Math.max(50, deadline - Date.now()));
        if (frame.opcode !== 0x1) continue;
        const parsed = JSON.parse(frame.text) as Record<string, unknown>;
        if (predicate(parsed)) return parsed as T;
      }
      throw new Error("Timed out waiting for matching WebSocket message.");
    };

    socket.on("error", (err) => {
      if (!handshakeDone) rejectPromise(err);
    });

    socket.on("connect", () => {
      const mergedHeaders: Record<string, string> = {
        Host: `127.0.0.1:${options.port}`,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
        ...(options.headers ?? {}),
      };
      const lines = [`${options.method ?? "GET"} ${options.path ?? "/api/ws"} HTTP/1.1`];
      for (const [k, v] of Object.entries(mergedHeaders)) {
        lines.push(`${k}: ${v}`);
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });

    socket.on("data", (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      if (!handshakeDone) {
        const sepIdx = buffer.indexOf("\r\n\r\n");
        if (sepIdx === -1) return;
        handshakeDone = true;
        const headersRaw = buffer.subarray(0, sepIdx).toString("utf8");
        buffer = buffer.subarray(sepIdx + 4);
        const statusMatch = /^HTTP\/1\.1 (\d+)/.exec(headersRaw);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
        if (statusCode !== 101) {
          socket.destroy();
          resolvePromise({ statusCode, headersRaw });
          return;
        }
        if (!headersRaw.includes(`Sec-WebSocket-Accept: ${expectedAccept}`)) {
          socket.destroy();
          rejectPromise(new Error("Invalid Sec-WebSocket-Accept header."));
          return;
        }
        parseFrames();
        const client: TestWsClient = {
          socket,
          sendRaw: (frame) => {
            socket.write(frame);
          },
          sendJson: (payload) => {
            socket.write(encodeClientWsFrame(0x1, Buffer.from(JSON.stringify(payload), "utf8")));
          },
          sendPing: (payload) => {
            socket.write(encodeClientWsFrame(0x9, Buffer.from(payload, "utf8")));
          },
          nextFrame,
          waitForMessage,
          close: async () => {
            if (!socket.destroyed && socket.writable) {
              const codeBuf = Buffer.allocUnsafe(2);
              codeBuf.writeUInt16BE(1000, 0);
              socket.end(encodeClientWsFrame(0x8, codeBuf));
            }
            socket.destroy();
          },
        };
        resolvePromise({ statusCode, headersRaw, client });
        return;
      }
      parseFrames();
    });
  });
}

function extractCookiePair(setCookie: string | string[] | undefined): string {
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  if (first === undefined) throw new Error("Missing Set-Cookie header.");
  return first.split(";")[0]!;
}

const SIMPLE_PIPELINE = {
  stages: [
    {
      id: "build",
      label: "Build",
      role: { id: "builder", ...WORKER },
      gate: [{ kind: "question", id: "review", label: "Review", prompt: "Good?", askedOf: { kind: "agent", role: "reviewer", ...REVIEWER } }],
    },
  ],
};

describe("pi-factoryd loopback HTTP/WS API and static SPA hosting", () => {
  it("keeps HTTP disabled by default and persists/cleans factoryd.http (0600) when enabled", async () => {
    const harnessA = await openHarness();
    const daemonA = await DaemonServer.start({ dataDir: join(harnessA.root, "daemon-a"), factory: harnessA.factory });
    cleanups.push(async () => {
      await daemonA.close();
      await harnessA.close();
      removeDir(harnessA.root);
    });
    expect(daemonA.httpUrl).toBeNull();
    expect(existsSync(daemonA.paths.httpPath)).toBe(false);

    const harnessB = await openHarness();
    const daemonB = await DaemonServer.start({
      dataDir: join(harnessB.root, "daemon-b"),
      factory: harnessB.factory,
      httpPort: 0,
    });
    cleanups.push(async () => {
      await daemonB.close();
      await harnessB.close();
      removeDir(harnessB.root);
    });

    expect(daemonB.httpUrl).not.toBeNull();
    const parsedHttpUrl = new URL(daemonB.httpUrl!);
    expect(parsedHttpUrl.protocol).toBe("http:");
    expect(parsedHttpUrl.hostname).toBe("127.0.0.1");
    expect(Number(parsedHttpUrl.port)).toBeGreaterThan(0);
    expect(existsSync(daemonB.paths.httpPath)).toBe(true);
    expect(statSync(daemonB.paths.httpPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(daemonB.paths.httpPath, "utf8").trim()).toBe(daemonB.httpUrl);

    await daemonB.close();
    expect(existsSync(daemonB.paths.httpPath)).toBe(false);
  });

  it("coordinates concurrent HTTP startup, shutdown, factoryd.http write failure retries, and config changes", async () => {
    const harness = await openHarness();
    const daemon = await DaemonServer.start({
      dataDir: join(harness.root, "daemon"),
      factory: harness.factory,
    });
    cleanups.push(async () => {
      await daemon.close();
      await harness.close();
      removeDir(harness.root);
    });

    // Simulate factoryd.http write failure by blocking the destination path with a directory.
    mkdirSync(daemon.paths.httpPath, { recursive: true });
    await expect(daemon.ensureHttpServer({ port: 0 })).rejects.toThrow();
    expect(daemon.httpUrl).toBeNull();

    // Remove the blocker and verify concurrent startup calls converge on one listener and persist factoryd.http.
    rmdirSync(daemon.paths.httpPath);
    const [first, second] = await Promise.all([
      daemon.ensureHttpServer({ port: 0 }),
      daemon.ensureHttpServer({ port: 0 }),
    ]);
    expect(first).toBe(second);
    expect(first.port).toBe(second.port);
    expect(readFileSync(daemon.paths.httpPath, "utf8").trim()).toBe(first.url);

    // Attaching a webDir after API-only startup works immediately.
    const webDir = join(harness.root, "late-web");
    mkdirSync(webDir, { recursive: true });
    writeFileSync(join(webDir, "index.html"), "<!doctype html><html><body>Late SPA</body></html>");
    await daemon.ensureHttpServer({ webDir });
    const spaRes = await rawRequest({ port: first.port, path: "/" });
    expect(spaRes.statusCode).toBe(200);
    expect(spaRes.body).toContain("Late SPA");

    // Conflicting webDir or fixed port throws FactoryError referencing the active configuration.
    const otherWebDir = join(harness.root, "other-web");
    mkdirSync(otherWebDir, { recursive: true });
    let webDirConflict: unknown;
    try {
      await daemon.ensureHttpServer({ webDir: otherWebDir });
    } catch (error) {
      webDirConflict = error;
    }
    expect(webDirConflict).toBeInstanceOf(FactoryError);
    expect((webDirConflict as Error).message).toContain(first.webDir!);

    const conflictingPort = first.port === 65535 ? 65534 : first.port + 1;
    let portConflict: unknown;
    try {
      await daemon.ensureHttpServer({ port: conflictingPort });
    } catch (error) {
      portConflict = error;
    }
    expect(portConflict).toBeInstanceOf(FactoryError);
    expect((portConflict as Error).message).toContain(String(first.port));

    // Reject a webDir located inside the daemon data directory before binding or issuing a launch URL.
    const insideDataWeb = join(daemon.paths.dataDir, "nested-web");
    mkdirSync(insideDataWeb, { recursive: true });
    let nestedError: unknown;
    try {
      await DaemonHttpServer.start({
        factory: harness.factory,
        humanToken: daemon.humanToken,
        port: 0,
        webDir: insideDataWeb,
        dataDir: daemon.paths.dataDir,
      });
    } catch (error) {
      nestedError = error;
    }
    expect(nestedError).toBeInstanceOf(FactoryError);
    expect((nestedError as Error).message).toContain(daemon.paths.dataDir);
  });

  it("enforces token-to-cookie auth, single-use /auth redirect, strict Host/Origin allowlists, and security headers", async () => {
    const harness = await openHarness();
    const daemon = await DaemonServer.start({
      dataDir: join(harness.root, "daemon"),
      factory: harness.factory,
      httpPort: 0,
    });
    cleanups.push(async () => {
      await daemon.close();
      await harness.close();
      removeDir(harness.root);
    });

    const port = daemon.httpPort!;

    // Unauthenticated API requests return 401 with strict security headers.
    const unauth = await rawRequest({ port, path: "/api/health" });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.headers["content-security-policy"]).toBe(CSP_HEADER);
    expect(unauth.headers["x-content-type-options"]).toBe("nosniff");
    expect(unauth.headers["referrer-policy"]).toBe("no-referrer");

    // DNS rebinding protection: invalid Host headers are rejected with 403.
    const badHost = await rawRequest({
      port,
      path: "/api/health",
      headers: { Host: "evil.example.com:1234", Authorization: `Bearer ${daemon.humanToken}` },
    });
    expect(badHost.statusCode).toBe(403);

    const wrongPortHost = await rawRequest({
      port,
      path: "/api/health",
      headers: { Host: `127.0.0.1:${port + 1}`, Authorization: `Bearer ${daemon.humanToken}` },
    });
    expect(wrongPortHost.statusCode).toBe(403);

    // Valid localhost Host + Bearer token succeeds.
    const bearerHealth = await rawRequest({
      port,
      path: "/api/health",
      headers: { Host: `localhost:${port}`, Authorization: `Bearer ${daemon.humanToken}` },
    });
    expect(bearerHealth.statusCode).toBe(200);
    expect(bearerHealth.json()).toEqual({ ok: true, version: expect.any(String), pid: process.pid });

    // Cross-site localhost CSRF protection: mutating HTTP request with foreign Origin is rejected with 403.
    const badOrigin = await rawRequest({
      port,
      method: "POST",
      path: "/api/auth/session",
      headers: {
        Origin: "http://evil.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ token: daemon.humanToken }),
    });
    expect(badOrigin.statusCode).toBe(403);

    const nullOrigin = await rawRequest({
      port,
      method: "POST",
      path: "/api/op/list-tasks",
      headers: {
        Origin: "null",
        Authorization: `Bearer ${daemon.humanToken}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(nullOrigin.statusCode).toBe(403);

    // Expect: 100-continue with disallowed Host or Origin is rejected before sending 100 Continue.
    const expectBadOriginRaw = await new Promise<string>((resolveRaw, rejectRaw) => {
      const sock = createConnection({ host: "127.0.0.1", port });
      const chunks: Buffer[] = [];
      sock.on("error", rejectRaw);
      sock.on("data", (chunk: Buffer) => chunks.push(chunk));
      sock.on("end", () => resolveRaw(Buffer.concat(chunks).toString("utf8")));
      sock.on("connect", () => {
        sock.write(
          `POST /api/op/list-tasks HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${port}\r\n` +
            `Origin: http://evil.example.com\r\n` +
            `Expect: 100-continue\r\n` +
            `Content-Length: 2\r\n\r\n`,
        );
      });
    });
    expect(expectBadOriginRaw.startsWith("HTTP/1.1 403")).toBe(true);
    expect(expectBadOriginRaw).not.toContain("100 Continue");
    expect(expectBadOriginRaw).toContain(`Content-Security-Policy: ${CSP_HEADER}`);

    // Invalid token on POST /api/auth/session returns 401.
    const badSession = await rawRequest({
      port,
      method: "POST",
      path: "/api/auth/session",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "wrong-token" }),
    });
    expect(badSession.statusCode).toBe(401);

    // Valid token exchanges into an HttpOnly SameSite=Strict session cookie.
    const goodSession = await rawRequest({
      port,
      method: "POST",
      path: "/api/auth/session",
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ token: daemon.humanToken }),
    });
    expect(goodSession.statusCode).toBe(200);
    const setCookieHeader = String(goodSession.headers["set-cookie"]);
    expect(setCookieHeader).toContain("pi_factory_session=");
    expect(setCookieHeader).toContain("HttpOnly");
    expect(setCookieHeader).toContain("SameSite=Strict");
    expect(setCookieHeader).toContain("Path=/");
    expect(setCookieHeader).not.toContain(daemon.humanToken);

    const sessionCookie = extractCookiePair(goodSession.headers["set-cookie"]);
    const cookieHealth = await rawRequest({
      port,
      path: "/api/health",
      headers: { Cookie: sessionCookie },
    });
    expect(cookieHealth.statusCode).toBe(200);

    // One-time bootstrap redirect GET /auth?token=<nonce> sets cookie, redirects 302 to /, and cannot be replayed.
    const launchUrl = daemon.issueHttpLaunchUrl();
    const parsedLaunch = new URL(launchUrl);
    const authRedirect = await rawRequest({
      port,
      path: `${parsedLaunch.pathname}${parsedLaunch.search}`,
    });
    expect(authRedirect.statusCode).toBe(302);
    expect(authRedirect.headers.location).toBe("/");
    expect(String(authRedirect.headers["set-cookie"])).toContain("HttpOnly");
    expect(String(authRedirect.headers["set-cookie"])).toContain("SameSite=Strict");

    const redirectCookie = extractCookiePair(authRedirect.headers["set-cookie"]);
    const afterRedirect = await rawRequest({
      port,
      path: "/api/health",
      headers: { Cookie: redirectCookie },
    });
    expect(afterRedirect.statusCode).toBe(200);

    // Replaying the same one-time nonce fails with 401.
    const replay = await rawRequest({
      port,
      path: `${parsedLaunch.pathname}${parsedLaunch.search}`,
    });
    expect(replay.statusCode).toBe(401);
  });

  it("serves /api/bootstrap, /api/op/:name, /api/tasks/:key, and /api/threads/:id/transcript", async () => {
    const harness = await openHarness({
      worker: () => say("Working on the task now."),
    });
    harness.factory.engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "DM", pipeline: SIMPLE_PIPELINE });
    const daemon = await DaemonServer.start({
      dataDir: join(harness.root, "daemon"),
      factory: harness.factory,
      httpPort: 0,
    });
    cleanups.push(async () => {
      await daemon.close();
      await harness.close();
      removeDir(harness.root);
    });

    const port = daemon.httpPort!;
    const authHeaders = {
      Authorization: `Bearer ${daemon.humanToken}`,
      "Content-Type": "application/json",
    };

    // POST /api/op/create-task dispatches registered operation as human.
    const createdRes = await rawRequest({
      port,
      method: "POST",
      path: "/api/op/create-task",
      headers: authHeaders,
      body: JSON.stringify({
        project: "demo",
        title: "Add health endpoint",
        brief: "Expose GET /health.",
        proof: ["GET /health returns 200"],
      }),
    });
    expect(createdRes.statusCode).toBe(200);
    const created = createdRes.json<{ ok: true; result: { key: string }; text: string }>();
    expect(created.ok).toBe(true);
    expect(created.result.key).toBe("DM-1");
    expect(created.text).toContain("DM-1");

    await harness.factory.engine.settled();

    // Unknown operation returns 404; invalid operation input returns 400.
    const unknownOp = await rawRequest({
      port,
      method: "POST",
      path: "/api/op/does-not-exist",
      headers: authHeaders,
      body: "{}",
    });
    expect(unknownOp.statusCode).toBe(404);

    const invalidInput = await rawRequest({
      port,
      method: "POST",
      path: "/api/op/create-task",
      headers: authHeaders,
      body: JSON.stringify({ project: "demo" }),
    });
    expect(invalidInput.statusCode).toBe(400);

    // GET /api/bootstrap returns full first-paint state.
    const bootRes = await rawRequest({
      port,
      path: "/api/bootstrap",
      headers: { Authorization: `Bearer ${daemon.humanToken}` },
    });
    expect(bootRes.statusCode).toBe(200);
    const boot = bootRes.json<{
      projects: { id: string }[];
      tasks: { key: string }[];
      openCards: unknown[];
      delegateNotes: unknown[];
      threads: { threadId: string }[];
      pipelines: unknown[];
      version: string;
    }>();
    expect(boot.projects.map((p) => p.id)).toEqual(["demo"]);
    expect(boot.tasks.map((t) => t.key)).toEqual(["DM-1"]);
    expect(Array.isArray(boot.openCards)).toBe(true);
    expect(Array.isArray(boot.delegateNotes)).toBe(true);
    expect(boot.threads.length).toBeGreaterThan(0);
    expect(boot.pipelines.length).toBeGreaterThan(0);
    expect(boot.version.length).toBeGreaterThan(0);

    // GET /api/tasks/:key returns full TaskDetail + recentEvents.
    const taskRes = await rawRequest({
      port,
      path: "/api/tasks/DM-1",
      headers: { Authorization: `Bearer ${daemon.humanToken}` },
    });
    expect(taskRes.statusCode).toBe(200);
    const taskDetail = taskRes.json<{
      task: { key: string; brief: string; worker_thread_id: string | null };
      pipeline: { stages: unknown[] };
      runs: unknown[];
      cards: unknown[];
      threads: { thread_id: string }[];
      children: unknown[];
      recentEvents: unknown[];
    }>();
    expect(taskDetail.task.key).toBe("DM-1");
    expect(taskDetail.task.brief).toBe("Expose GET /health.");
    expect(taskDetail.threads.length).toBeGreaterThan(0);
    expect(taskDetail.recentEvents.length).toBeGreaterThan(0);

    const missingTask = await rawRequest({
      port,
      path: "/api/tasks/DM-999",
      headers: { Authorization: `Bearer ${daemon.humanToken}` },
    });
    expect(missingTask.statusCode).toBe(404);

    // Missing thread and missing card also classify as 404.
    const missingThread = await rawRequest({
      port,
      path: "/api/threads/nonexistent-thread/transcript",
      headers: { Authorization: `Bearer ${daemon.humanToken}` },
    });
    expect(missingThread.statusCode).toBe(404);
    expect(missingThread.json<{ code: string }>().code).toBe("NOT_FOUND");

    const missingCard = await rawRequest({
      port,
      method: "POST",
      path: "/api/op/decide",
      headers: authHeaders,
      body: JSON.stringify({ card: "nonexistent-card", option: "a" }),
    });
    expect(missingCard.statusCode).toBe(404);
    expect(missingCard.json<{ code: string }>().code).toBe("NOT_FOUND");

    // GET /api/threads/:id/transcript returns AgentDoc messages + LiveDoc state.
    const workerThreadId = taskDetail.task.worker_thread_id!;
    expect(workerThreadId).toBeTruthy();
    const transcriptRes = await rawRequest({
      port,
      path: `/api/threads/${encodeURIComponent(workerThreadId)}/transcript`,
      headers: { Authorization: `Bearer ${daemon.humanToken}` },
    });
    expect(transcriptRes.statusCode).toBe(200);
    const transcript = transcriptRes.json<{
      threadId: string;
      messages: { role: string }[];
      live: { status: string };
    }>();
    expect(transcript.threadId).toBe(workerThreadId);
    expect(transcript.messages.length).toBeGreaterThan(0);
    expect(transcript.live).toBeDefined();
  });

  it("enforces WS auth/Host/Origin and streams Factory events and live thread updates over WS /api/ws", async () => {
    const harness = await openHarness({
      worker: () => say("Ready for guidance."),
    });
    harness.factory.engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "WS", pipeline: SIMPLE_PIPELINE });
    const daemon = await DaemonServer.start({
      dataDir: join(harness.root, "daemon"),
      factory: harness.factory,
      httpPort: 0,
    });
    cleanups.push(async () => {
      await daemon.close();
      await harness.close();
      removeDir(harness.root);
    });

    const port = daemon.httpPort!;

    // Reject unauthenticated, bad Host, and bad Origin WebSocket upgrades.
    const unauthWs = await rawWsUpgrade({ port });
    expect(unauthWs.statusCode).toBe(401);

    const badHostWs = await rawWsUpgrade({
      port,
      headers: { Host: "evil.example.com:80", Authorization: `Bearer ${daemon.humanToken}` },
    });
    expect(badHostWs.statusCode).toBe(403);

    const badOriginWs = await rawWsUpgrade({
      port,
      headers: { Origin: "http://evil.example.com", Authorization: `Bearer ${daemon.humanToken}` },
    });
    expect(badOriginWs.statusCode).toBe(403);

    // RFC 6455 §4.2.1 handshake validation: non-GET method, substring Connection header, non-16-byte key.
    const postWs = await rawWsUpgrade({
      port,
      method: "POST",
      headers: { Authorization: `Bearer ${daemon.humanToken}` },
    });
    expect(postWs.statusCode).toBe(405);

    const badConnWs = await rawWsUpgrade({
      port,
      headers: { Connection: "downgrade-upgrade", Authorization: `Bearer ${daemon.humanToken}` },
    });
    expect(badConnWs.statusCode).toBe(400);

    const badKeyWs = await rawWsUpgrade({
      port,
      headers: { "Sec-WebSocket-Key": "short-key", Authorization: `Bearer ${daemon.humanToken}` },
    });
    expect(badKeyWs.statusCode).toBe(400);

    // Unsupported WebSocket version advertises Sec-WebSocket-Version: 13 (RFC 6455 §4.2.1 / §4.4).
    const badVersionWs = await rawWsUpgrade({
      port,
      headers: { "Sec-WebSocket-Version": "8", Authorization: `Bearer ${daemon.humanToken}` },
    });
    expect(badVersionWs.statusCode).toBe(426);
    expect(badVersionWs.headersRaw).toContain("Sec-WebSocket-Version: 13");
    expect(badVersionWs.headersRaw).toContain(`Content-Security-Policy: ${CSP_HEADER}`);

    // Obtain session cookie and connect over WS /api/ws with allowed Origin.
    const sessionRes = await rawRequest({
      port,
      method: "POST",
      path: "/api/auth/session",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: daemon.humanToken }),
    });
    const sessionCookie = extractCookiePair(sessionRes.headers["set-cookie"]);

    const upgraded = await rawWsUpgrade({
      port,
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        Cookie: sessionCookie,
      },
    });
    expect(upgraded.statusCode).toBe(101);
    expect(upgraded.headersRaw).toContain(`Content-Security-Policy: ${CSP_HEADER}`);
    expect(upgraded.headersRaw).toContain("X-Content-Type-Options: nosniff");
    expect(upgraded.headersRaw).toContain("Referrer-Policy: no-referrer");
    const ws = upgraded.client!;
    cleanups.push(() => ws.close());

    // RFC 6455 Ping -> Pong echo.
    ws.sendPing("hb-check");
    const pongFrame = await ws.nextFrame();
    expect(pongFrame.opcode).toBe(0x0a);
    expect(pongFrame.text).toBe("hb-check");

    // Application-level JSON ping -> pong.
    ws.sendJson({ type: "ping" });
    const jsonPong = await ws.waitForMessage((m) => m.type === "pong");
    expect(jsonPong).toEqual({ type: "pong" });

    // Live Factory event streaming on task creation.
    const eventPromise = ws.waitForMessage<{ type: "event"; event: { kind: string; taskKey?: string } }>(
      (m) => m.type === "event" && (m.event as { taskKey?: string })?.taskKey === "WS-1",
    );
    const created = harness.factory.engine.createTask(
      { projectId: "demo", title: "Stream test", brief: "Check WS.", proofs: ["Works"] },
      null,
    );
    expect(created.key).toBe("WS-1");
    const liveEvent = await eventPromise;
    expect(liveEvent.type).toBe("event");
    expect(liveEvent.event.taskKey).toBe("WS-1");

    await harness.factory.engine.settled();
    const workerThreadId = harness.factory.engine.task("WS-1").worker_thread_id!;

    // Subscribe to thread updates and verify baseline + live thread_update push.
    ws.sendJson({ type: "subscribe_thread", threadId: workerThreadId });
    const subscribed = await ws.waitForMessage<{ type: "thread_subscribed"; threadId: string; transcript: { threadId: string } }>(
      (m) => m.type === "thread_subscribed" && m.threadId === workerThreadId,
    );
    expect(subscribed.transcript.threadId).toBe(workerThreadId);

    const updatePromise = ws.waitForMessage<{ type: "thread_update"; threadId: string; update: { threadId: string } }>(
      (m) => m.type === "thread_update" && m.threadId === workerThreadId,
    );
    await harness.factory.engine.steer("WS-1", "Please verify WS live streaming.", null);
    const threadUpdate = await updatePromise;
    expect(threadUpdate.threadId).toBe(workerThreadId);
    expect(threadUpdate.update.threadId).toBe(workerThreadId);
    await harness.factory.engine.settled();

    // Unsubscribe cleanly.
    ws.sendJson({ type: "unsubscribe_thread", threadId: workerThreadId });
    const unsub = await ws.waitForMessage<{ type: "thread_unsubscribed"; threadId: string; wasSubscribed: boolean }>(
      (m) => m.type === "thread_unsubscribed" && m.threadId === workerThreadId,
    );
    expect(unsub.wasSubscribed).toBe(true);
    await ws.close();
  });

  it("enforces RFC 6455 frame rules, pending subscription replacement isolation, and WS backpressure bounds", async () => {
    const harness = await openHarness({
      worker: () => say("Ready."),
    });
    harness.factory.engine.addProject({ id: "demo", repoPath: harness.repo, keyPrefix: "RFC", pipeline: SIMPLE_PIPELINE });
    harness.factory.engine.createTask({ projectId: "demo", title: "WS edge cases", brief: "Test.", proofs: ["OK"] }, null);
    await harness.factory.engine.settled();
    const workerThreadId = harness.factory.engine.task("RFC-1").worker_thread_id!;

    const httpServer = await DaemonHttpServer.start({
      factory: harness.factory,
      humanToken: "a".repeat(64),
      port: 0,
    });
    cleanups.push(async () => {
      await httpServer.close();
      await harness.close();
      removeDir(harness.root);
    });

    const authHeaders = { Authorization: `Bearer ${"a".repeat(64)}` };

    // 1. Non-minimal 16-bit payload length (len7=126 with length 5 < 126) closes with 1002.
    const wsNonMinimal = (await rawWsUpgrade({ port: httpServer.port, headers: authHeaders })).client!;
    cleanups.push(() => wsNonMinimal.close());
    const mask = randomBytes(4);
    const badLenFrame = Buffer.alloc(4 + 4 + 5);
    badLenFrame[0] = 0x81;
    badLenFrame[1] = 0x80 | 126;
    badLenFrame.writeUInt16BE(5, 2);
    mask.copy(badLenFrame, 4);
    wsNonMinimal.sendRaw(badLenFrame);
    const closeNonMinimal = await wsNonMinimal.nextFrame();
    expect(closeNonMinimal.opcode).toBe(0x8);
    expect(closeNonMinimal.payload.readUInt16BE(0)).toBe(1002);

    // 2. Invalid 1-byte close payload and reserved code 1005 close with 1002; registered code 1012 is accepted.
    const wsBadClose = (await rawWsUpgrade({ port: httpServer.port, headers: authHeaders })).client!;
    cleanups.push(() => wsBadClose.close());
    wsBadClose.sendRaw(encodeClientWsFrame(0x8, Buffer.from([0x03])));
    const closeBadLen = await wsBadClose.nextFrame();
    expect(closeBadLen.opcode).toBe(0x8);
    expect(closeBadLen.payload.readUInt16BE(0)).toBe(1002);

    const wsReservedClose = (await rawWsUpgrade({ port: httpServer.port, headers: authHeaders })).client!;
    cleanups.push(() => wsReservedClose.close());
    const reservedCodeBuf = Buffer.allocUnsafe(2);
    reservedCodeBuf.writeUInt16BE(1005, 0);
    wsReservedClose.sendRaw(encodeClientWsFrame(0x8, reservedCodeBuf));
    const closeReserved = await wsReservedClose.nextFrame();
    expect(closeReserved.opcode).toBe(0x8);
    expect(closeReserved.payload.readUInt16BE(0)).toBe(1002);

    const wsRegisteredClose = (await rawWsUpgrade({ port: httpServer.port, headers: authHeaders })).client!;
    cleanups.push(() => wsRegisteredClose.close());
    const restartCodeBuf = Buffer.allocUnsafe(2);
    restartCodeBuf.writeUInt16BE(1012, 0);
    wsRegisteredClose.sendRaw(encodeClientWsFrame(0x8, restartCodeBuf));
    const closeRestart = await wsRegisteredClose.nextFrame();
    expect(closeRestart.opcode).toBe(0x8);
    expect(closeRestart.payload.readUInt16BE(0)).toBe(1012);

    // 3. Invalid UTF-8 in text frame closes with 1007.
    const wsBadUtf8 = (await rawWsUpgrade({ port: httpServer.port, headers: authHeaders })).client!;
    cleanups.push(() => wsBadUtf8.close());
    wsBadUtf8.sendRaw(encodeClientWsFrame(0x1, Buffer.from([0xff, 0xfe])));
    const closeBadUtf8 = await wsBadUtf8.nextFrame();
    expect(closeBadUtf8.opcode).toBe(0x8);
    expect(closeBadUtf8.payload.readUInt16BE(0)).toBe(1007);

    // 4. Replacing a pending subscribe_thread does not let the earlier setup clobber the newer subscription.
    const origSubscribe = harness.factory.engine.subscribeThread.bind(harness.factory.engine);
    let releaseFirst!: () => void;
    let resolveFirstCleanedUp!: () => void;
    const firstCleanedUp = new Promise<void>((r) => {
      resolveFirstCleanedUp = r;
    });
    let callCount = 0;
    harness.factory.engine.subscribeThread = async (threadId, onUpdate, opts, by, onLost) => {
      callCount += 1;
      if (callCount === 1) {
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
        const real = await origSubscribe(threadId, onUpdate, opts, by, onLost);
        return {
          transcript: real.transcript,
          unsubscribe: () => {
            real.unsubscribe();
            resolveFirstCleanedUp();
          },
        };
      }
      return origSubscribe(threadId, onUpdate, opts, by, onLost);
    };

    try {
      const wsSub = (await rawWsUpgrade({ port: httpServer.port, headers: authHeaders })).client!;
      cleanups.push(() => wsSub.close());
      wsSub.sendJson({ type: "subscribe_thread", threadId: workerThreadId });
      wsSub.sendJson({ type: "subscribe_thread", threadId: workerThreadId });
      const subMsg = await wsSub.waitForMessage<{ type: "thread_subscribed"; threadId: string }>(
        (m) => m.type === "thread_subscribed" && m.threadId === workerThreadId,
      );
      expect(subMsg.threadId).toBe(workerThreadId);
      // Release the superseded first setup and wait until its cleanup completes BEFORE emitting a live update.
      releaseFirst();
      await firstCleanedUp;
      const updatePromise = wsSub.waitForMessage<{ type: "thread_update"; threadId: string }>(
        (m) => m.type === "thread_update" && m.threadId === workerThreadId,
      );
      await harness.factory.engine.steer("RFC-1", "Replacement stays active.", null);
      const liveUpdate = await updatePromise;
      expect(liveUpdate.threadId).toBe(workerThreadId);
      await harness.factory.engine.settled();
    } finally {
      harness.factory.engine.subscribeThread = origSubscribe;
    }

    // 5. Idle socket accepts a single frame larger than maxWsBufferedBytes (e.g. large transcript),
    //    while individually valid small frames that queue on a paused client trigger backpressure disconnect.
    const cappedServer = await DaemonHttpServer.start({
      factory: harness.factory,
      humanToken: "a".repeat(64),
      port: 0,
      maxWsBufferedBytes: 8 * 1024,
    });
    cleanups.push(() => cappedServer.close());

    const wsLargeSingle = (await rawWsUpgrade({ port: cappedServer.port, headers: authHeaders })).client!;
    cleanups.push(() => wsLargeSingle.close());
    const largeSinglePromise = wsLargeSingle.waitForMessage<{ type: "event"; event: { summary: string } }>(
      (m) => m.type === "event" && (m.event as { summary?: string })?.summary?.length === 12 * 1024,
    );
    harness.factory.host.events.emit({
      kind: "task.created",
      projectId: "demo",
      taskKey: "RFC-1",
      summary: "L".repeat(12 * 1024),
    } as never);
    const largeSingle = await largeSinglePromise;
    expect(largeSingle.event.summary.length).toBe(12 * 1024);
    await wsLargeSingle.close();

    const wsSlow = (await rawWsUpgrade({ port: cappedServer.port, headers: authHeaders })).client!;
    cleanups.push(() => wsSlow.close());
    let slowClosed = false;
    const closedPromise = new Promise<void>((resolveClosed) => {
      wsSlow.socket.once("close", () => {
        slowClosed = true;
        resolveClosed();
      });
    });
    wsSlow.socket.pause();
    // Emit individually valid 2 KiB frames (< 8 KiB cap) while the client is paused so writes queue and exceed the cap.
    const totalFrames = 512;
    for (let i = 0; i < totalFrames; i += 1) {
      harness.factory.host.events.emit({
        kind: "task.created",
        projectId: "demo",
        taskKey: "RFC-1",
        summary: "q".repeat(2048),
      } as never);
    }
    // Resume the client socket so it drains any already-buffered bytes and observes the server-initiated close.
    let bytesReceived = 0;
    wsSlow.socket.on("data", (chunk: Buffer) => {
      bytesReceived += chunk.length;
    });
    wsSlow.socket.resume();
    await closedPromise;
    expect(slowClosed).toBe(true);
    // Server cut off the slow client before delivering all 512 * 2 KiB frames.
    expect(bytesReceived).toBeLessThan(totalFrames * 2048);
  });

  it("serves static SPA assets with index.html fallback and blocks path traversal, escaping symlinks, and daemon data", async () => {
    const harness = await openHarness();
    const webDir = join(harness.root, "web");
    const assetsDir = join(webDir, "assets");
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(webDir, "index.html"), "<!doctype html><html><body>pi-factory-web</body></html>\n");
    writeFileSync(join(assetsDir, "app.js"), "console.log('factory');\n");
    writeFileSync(join(assetsDir, "app.css"), "body { color: #111; }\n");
    writeFileSync(join(webDir, "..double-dot.js"), "console.log('valid-dotdot-name');\n");
    writeFileSync(join(webDir, "public.sqlite"), "PUBLIC_BUNDLE_DB\n");

    const secretFile = join(harness.root, "secret.txt");
    writeFileSync(secretFile, "TOP_SECRET_VALUE\n");
    symlinkSync(secretFile, join(webDir, "escape.txt"));
    symlinkSync(join(webDir, "missing-target.js"), join(webDir, "broken-link.js"));

    const daemon = await DaemonServer.start({
      dataDir: join(harness.root, "daemon"),
      factory: harness.factory,
      httpPort: 0,
      webDir,
    });
    cleanups.push(async () => {
      await daemon.close();
      await harness.close();
      removeDir(harness.root);
    });

    const port = daemon.httpPort!;

    // Root index.html
    const rootRes = await rawRequest({ port, path: "/" });
    expect(rootRes.statusCode).toBe(200);
    expect(rootRes.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(rootRes.headers["content-security-policy"]).toBe(CSP_HEADER);
    expect(rootRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(rootRes.body).toContain("pi-factory-web");

    // Static JS & CSS with proper MIME types, including valid filenames starting with two dots.
    const jsRes = await rawRequest({ port, path: "/assets/app.js" });
    expect(jsRes.statusCode).toBe(200);
    expect(jsRes.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(jsRes.body).toContain("console.log");

    const dotDotAsset = await rawRequest({ port, path: "/..double-dot.js" });
    expect(dotDotAsset.statusCode).toBe(200);
    expect(dotDotAsset.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(dotDotAsset.body).toContain("valid-dotdot-name");

    // Unrelated .sqlite assets in a separate public bundle are allowed.
    const publicSqlite = await rawRequest({ port, path: "/public.sqlite" });
    expect(publicSqlite.statusCode).toBe(200);
    expect(publicSqlite.body).toContain("PUBLIC_BUNDLE_DB");

    const cssRes = await rawRequest({ port, path: "/assets/app.css" });
    expect(cssRes.statusCode).toBe(200);
    expect(cssRes.headers["content-type"]).toBe("text/css; charset=utf-8");

    // Broken symlink / unreadable asset does not crash the daemon.
    const brokenRes = await rawRequest({ port, path: "/broken-link.js" });
    expect([200, 404]).toContain(brokenRes.statusCode);
    const healthAfterFsError = await rawRequest({
      port,
      path: "/api/health",
      headers: { Authorization: `Bearer ${daemon.humanToken}` },
    });
    expect(healthAfterFsError.statusCode).toBe(200);

    // SPA client route falls back to index.html
    const spaRes = await rawRequest({ port, path: "/tasks/PIF-17" });
    expect(spaRes.statusCode).toBe(200);
    expect(spaRes.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(spaRes.body).toContain("pi-factory-web");

    // Path traversal and escaping symlink attempts are blocked with 403
    for (const badPath of ["/../secret.txt", "/%2e%2e/secret.txt", "/assets/../../secret.txt", "/escape.txt"]) {
      const blocked = await rawRequest({ port, path: badPath });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.body).not.toContain("TOP_SECRET_VALUE");
    }

    // Even if --web-dir is an ancestor of the daemon data directory, daemon files inside dataDir are never served.
    const overlappingServer = await DaemonHttpServer.start({
      factory: harness.factory,
      humanToken: daemon.humanToken,
      port: 0,
      webDir: harness.root,
      dataDir: daemon.paths.dataDir,
    });
    cleanups.push(() => overlappingServer.close());
    const tokenAttempt = await rawRequest({ port: overlappingServer.port, path: "/daemon/factoryd.token" });
    expect(tokenAttempt.statusCode).toBe(403);
    expect(tokenAttempt.body).not.toContain(daemon.humanToken);
    const httpFileAttempt = await rawRequest({ port: overlappingServer.port, path: "/daemon/factoryd.http" });
    expect(httpFileAttempt.statusCode).toBe(403);
  });

  it("supports the `pi-factory web` CLI command to start HTTP and print a one-time localhost launch URL", async () => {
    const root = tempDir("web-cli");
    const buildDir = join(root, "dist");
    const dataDir = join(root, "d");
    const agentDir = join(root, "pi-agent");
    const webDir = join(root, "web");
    const socketPath = join(dataDir, "f.sock");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(webDir, { recursive: true });
    writeFileSync(join(webDir, "index.html"), "<!doctype html><html><body>CLI Web OK</body></html>");
    cleanups.push(async () => {
      try {
        const client = await DaemonClient.connect({
          socketPath,
          humanTokenPath: daemonPaths(dataDir, socketPath).humanTokenPath,
        });
        await client.shutdown();
        client.close();
      } catch {
        // Already stopped.
      }
      removeDir(root);
    });

    await execFileAsync(TSC_BIN, ["--outDir", buildDir], { cwd: PKG_ROOT });
    symlinkSync(join(PKG_ROOT, "node_modules"), join(buildDir, "node_modules"), "dir");
    copyFileSync(join(PKG_ROOT, "package.json"), join(buildDir, "package.json"));
    const builtCli = join(buildDir, "src/daemon/cli.js");

    const { stdout } = await execFileAsync(
      process.execPath,
      [builtCli, "--data-dir", dataDir, "--socket", socketPath, "web", "--web-dir", webDir],
      { env: { ...process.env, HOME: agentDir, PI_CODING_AGENT_DIR: agentDir } },
    );

    const launchUrl = stdout.trim();
    const parsed = new URL(launchUrl);
    expect(parsed.protocol).toBe("http:");
    expect(parsed.hostname).toBe("127.0.0.1");
    expect(Number(parsed.port)).toBeGreaterThan(0);
    expect(parsed.pathname).toBe("/auth");
    expect(parsed.searchParams.get("token")).toHaveLength(64);

    const paths = daemonPaths(dataDir, socketPath);
    expect(existsSync(paths.httpPath)).toBe(true);
    expect(statSync(paths.httpPath).mode & 0o777).toBe(0o600);

    const port = Number(parsed.port);
    const authRes = await rawRequest({ port, path: `${parsed.pathname}${parsed.search}` });
    expect(authRes.statusCode).toBe(302);
    expect(authRes.headers.location).toBe("/");

    const cookie = extractCookiePair(authRes.headers["set-cookie"]);
    const healthRes = await rawRequest({ port, path: "/api/health", headers: { Cookie: cookie } });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.json<{ ok: boolean }>().ok).toBe(true);

    const spaRes = await rawRequest({ port, path: "/" });
    expect(spaRes.statusCode).toBe(200);
    expect(spaRes.body).toContain("CLI Web OK");
  }, 20_000);
});
