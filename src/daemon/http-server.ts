// Locked-down loopback-only (127.0.0.1) HTTP + RFC 6455 WebSocket server and static SPA host for pi-factoryd.
// Uses only Node.js built-in modules (node:http, node:crypto, node:fs, node:path) with zero external dependencies.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { FactoryError, Forbidden } from "../errors.js";
import type { Factory } from "../factory.js";
import type { FactoryEvent } from "../host/types.js";
import { parseOperationInput, type AnyOperation } from "../operations/registry.js";
import { dispatchPushForFactoryEvent, handlePushApiRequest } from "./push-routes.js";
import { canonicalizeDir, constantTimeEquals } from "./utils.js";
import { isValidVapidSubject, WebPushService, type DnsLookupAll, type FetchLike } from "./web-push.js";
import {
  DEFAULT_MAX_WS_BUFFERED_BYTES,
  isValidWsKey,
  parseHeaderTokens,
  WS_MAGIC_GUID,
  WsClient,
  type WsThreadSubscription,
} from "./ws.js";

const SESSION_COOKIE_NAME = "pi_factory_session";
const MAX_HTTP_BODY_BYTES = 1024 * 1024; // 1 MiB
const AUTH_NONCE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_ACTIVE_NONCES = 128;

export const CSP_HEADER =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; img-src 'self' data:; frame-ancestors 'none'";

export interface AllowedOriginsConfig {
  origins: ReadonlySet<string>;
  hosts: ReadonlySet<string>;
  wsConnectSrc: readonly string[];
}

function isAllowedOriginsConfig(value: unknown): value is AllowedOriginsConfig {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    value instanceof Object &&
    "origins" in value &&
    "hosts" in value &&
    "wsConnectSrc" in value
  );
}

/** Parse comma-separated or array-form `PI_FACTORY_ALLOWED_ORIGINS` values into normalized origin/host allowlists. */
export function parseAllowedOrigins(raw: AllowedOriginsConfig | string | readonly string[] | undefined): AllowedOriginsConfig {
  if (isAllowedOriginsConfig(raw)) return raw;
  const origins = new Set<string>();
  const hosts = new Set<string>();
  const wsConnectSrc: string[] = [];
  const wsSeen = new Set<string>();

  if (raw === undefined) {
    return { origins, hosts, wsConnectSrc };
  }
  const items = typeof raw === "string" ? raw.split(",") : raw;
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed === "") continue;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new FactoryError(`Invalid allowed origin "${trimmed}": expected an http:// or https:// origin.`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new FactoryError(`Invalid allowed origin "${trimmed}": only http:// and https:// are supported.`);
    }
    if (parsed.username !== "" || parsed.password !== "" || parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
      throw new FactoryError(`Invalid allowed origin "${trimmed}": origin must not include credentials, path, query, or fragment.`);
    }
    const normalizedOrigin = parsed.origin.toLowerCase();
    const normalizedHost = parsed.host.toLowerCase();
    origins.add(normalizedOrigin);
    hosts.add(normalizedHost);
    if (parsed.port === "") {
      hosts.add(`${parsed.hostname.toLowerCase()}:${parsed.protocol === "https:" ? "443" : "80"}`);
    }
    const wsScheme = parsed.protocol === "https:" ? "wss" : "ws";
    const wsOrigin = `${wsScheme}://${normalizedHost}`;
    if (!wsSeen.has(wsOrigin)) {
      wsSeen.add(wsOrigin);
      wsConnectSrc.push(wsOrigin);
    }
  }
  return { origins, hosts, wsConnectSrc };
}

/** Parse `PI_FACTORY_TRUST_PROXY` env values (`1` / `true`). */
export function parseTrustProxy(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

function buildCspHeader(wsConnectSrc: readonly string[]): string {
  if (wsConnectSrc.length === 0) return CSP_HEADER;
  return `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:* ws://localhost:* ${wsConnectSrc.join(" ")}; img-src 'self' data:; frame-ancestors 'none'`;
}

function isHttpsForwardedRequest(req: IncomingMessage, trustProxy: boolean): boolean {
  if (!trustProxy) return false;
  const raw = req.headers["x-forwarded-proto"];
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (header === undefined) return false;
  const first = header.split(",")[0]?.trim().toLowerCase();
  return first === "https";
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
};

function loadPackageVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ["../../package.json", "../../../package.json"]) {
    const candidate = resolve(here, rel);
    try {
      if (existsSync(candidate)) {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { version?: unknown };
        if (typeof parsed.version === "string" && parsed.version.length > 0) {
          return parsed.version;
        }
      }
    } catch {
      // Try next candidate path.
    }
  }
  return "0.1.0";
}

const PACKAGE_VERSION = loadPackageVersion();

function isInsideOrEqual(targetPath: string, rootDir: string): boolean {
  return targetPath === rootDir || targetPath.startsWith(rootDir + sep);
}

function assertWebDirOutsideDataDir(webDir: string, dataDir: string | null): void {
  if (dataDir !== null && isInsideOrEqual(webDir, dataDir)) {
    throw new FactoryError(`Static web directory "${webDir}" cannot be inside daemon data directory "${dataDir}".`);
  }
}

function isAllowedHost(hostHeader: string | undefined, port: number, extraHosts: ReadonlySet<string>): boolean {
  if (hostHeader === undefined) return false;
  const normalized = hostHeader.toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}` || extraHosts.has(normalized);
}

function isAllowedOrigin(originHeader: string | undefined, port: number, extraOrigins: ReadonlySet<string>): boolean {
  if (originHeader === undefined) return true;
  const normalized = originHeader.toLowerCase();
  return normalized === `http://127.0.0.1:${port}` || normalized === `http://localhost:${port}` || extraOrigins.has(normalized);
}

function parseCookies(cookieHeader: string | undefined): Map<string, string> {
  const result = new Map<string, string>();
  if (cookieHeader === undefined || cookieHeader === "") return result;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key.length > 0) result.set(key, val);
  }
  return result;
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (authHeader === undefined) return null;
  const match = /^bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim() || null;
}

function applySecurityHeaders(res: ServerResponse, cspHeader: string, extra: Record<string, string> = {}): void {
  res.setHeader("Content-Security-Policy", cspHeader);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  for (const [key, value] of Object.entries(extra)) {
    res.setHeader(key, value);
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  cspHeader: string,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  applySecurityHeaders(res, cspHeader, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.writeHead(statusCode);
  res.end(payload);
}

function writeRawHttpError(
  socket: Socket,
  statusCode: number,
  reason: string,
  cspHeader: string,
  extraHeaders: Record<string, string> = {},
): void {
  if (!socket.destroyed && socket.writable) {
    const extra = Object.entries(extraHeaders)
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join("");
    socket.end(
      `HTTP/1.1 ${statusCode} ${reason}\r\n` +
        `Content-Security-Policy: ${cspHeader}\r\n` +
        "X-Content-Type-Options: nosniff\r\n" +
        "Referrer-Policy: no-referrer\r\n" +
        extra +
        "Connection: close\r\n" +
        "Content-Length: 0\r\n\r\n",
    );
  }
}

function readJsonBody(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; statusCode: number; error: string }> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (res: { ok: true; value: unknown } | { ok: false; statusCode: number; error: string }) => {
      if (settled) return;
      settled = true;
      resolvePromise(res);
    };

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_HTTP_BODY_BYTES) {
        req.resume();
        finish({ ok: false, statusCode: 413, error: "Request body exceeds maximum size." });
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw === "") {
        finish({ ok: true, value: {} });
        return;
      }
      try {
        finish({ ok: true, value: JSON.parse(raw) });
      } catch {
        finish({ ok: false, statusCode: 400, error: "Malformed JSON request body." });
      }
    });

    req.on("error", () => {
      finish({ ok: false, statusCode: 400, error: "Failed to read request body." });
    });
  });
}

function isNotFoundFactoryError(message: string): boolean {
  return /\b(?:not found|does not exist)\b|\bthere is no (?:task|parent task|project|card|thread|pipeline|saved pipeline)\b|\bunknown (?:operation|task|project|card|pipeline|thread)\b|\bhas no slice named\b/i.test(
    message,
  );
}

export interface DaemonHttpServerOptions {
  factory: Factory;
  humanToken: string;
  /** Port on 127.0.0.1 to bind (0 selects an ephemeral port). */
  port: number;
  /** Optional directory containing the static SPA bundle (e.g. pi-factory-web dist). */
  webDir?: string;
  /** Optional daemon data directory that static file serving must never expose and where `vapid.json` is stored. */
  dataDir?: string;
  /** Optional per-connection WebSocket send buffer cap in bytes (default 4 MiB). */
  maxWsBufferedBytes?: number;
  /** Opt-in allowed VPN/HTTPS origins (pre-parsed config, comma-separated string, or array) for Host/Origin/CSP allowlists. */
  allowedOrigins?: AllowedOriginsConfig | string | readonly string[];
  /** Opt-in reverse-proxy trust (`PI_FACTORY_TRUST_PROXY=1`): honors `X-Forwarded-Proto: https` for `Secure` cookies. */
  trustProxy?: boolean;
  /** Optional custom fetch transport for Web Push delivery (primarily for deterministic tests). */
  pushFetch?: FetchLike;
  /** Optional DNS lookup override for the default HTTPS push transport (for deterministic SSRF tests). */
  pushDnsLookup?: DnsLookupAll;
  /** Optional test-only escape hatch permitting non-HTTPS or private/loopback push endpoints (requires `pushFetch`). */
  allowUnsafePushEndpoints?: boolean;
  /** Optional VAPID subject URI (`mailto:...` or `https://...`); defaults to the first HTTPS allowed origin or RFC 2606 fallback. */
  vapidSubject?: string;
}

export class DaemonHttpServer {
  readonly port: number;
  readonly url: string;
  readonly webPush: WebPushService;
  #webDir: string | null;
  readonly #dataDir: string | null;
  readonly #maxWsBufferedBytes: number;
  readonly #allowedOrigins: AllowedOriginsConfig;
  readonly #trustProxy: boolean;
  readonly #cspHeader: string;
  readonly #opsByName: Map<string, AnyOperation>;
  readonly #sessions = new Set<string>();
  readonly #nonces = new Map<string, number>();
  readonly #wsClients = new Set<WsClient>();
  readonly #unsubscribeEvents: () => void;
  #closed = false;

  private constructor(
    private readonly server: Server,
    private readonly factory: Factory,
    private readonly humanToken: string,
    port: number,
    webDir: string | null,
    dataDir: string | null,
    maxWsBufferedBytes: number,
    allowedOrigins: AllowedOriginsConfig,
    trustProxy: boolean,
    webPush: WebPushService,
  ) {
    this.port = port;
    this.url = `http://127.0.0.1:${port}`;
    this.webPush = webPush;
    this.#webDir = webDir;
    this.#dataDir = dataDir;
    this.#maxWsBufferedBytes = maxWsBufferedBytes;
    this.#allowedOrigins = allowedOrigins;
    this.#trustProxy = trustProxy;
    this.#cspHeader = buildCspHeader(allowedOrigins.wsConnectSrc);
    this.#opsByName = new Map(factory.operations.map((op) => [op.name, op]));

    this.#unsubscribeEvents = factory.host.events.subscribe((event: FactoryEvent) => {
      if (this.#closed) return;
      if (this.#wsClients.size > 0) {
        const payload = JSON.stringify({ type: "event", event });
        for (const client of [...this.#wsClients]) {
          if (!client.sendText(payload)) {
            this.#wsClients.delete(client);
          }
        }
      }
      dispatchPushForFactoryEvent(event, factory.engine.store, this.webPush);
    });
  }

  static async start(options: DaemonHttpServerOptions): Promise<DaemonHttpServer> {
    if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
      throw new Error(`Invalid HTTP port: ${options.port}`);
    }
    const resolvedWebDir = options.webDir === undefined ? null : canonicalizeDir(options.webDir);
    const resolvedDataDir = options.dataDir === undefined ? null : canonicalizeDir(options.dataDir);
    if (resolvedWebDir !== null) {
      assertWebDirOutsideDataDir(resolvedWebDir, resolvedDataDir);
    }
    const allowedOrigins = parseAllowedOrigins(options.allowedOrigins);
    const trustProxy = options.trustProxy ?? false;
    const maxWsBufferedBytes = options.maxWsBufferedBytes ?? DEFAULT_MAX_WS_BUFFERED_BYTES;
    const derivedHttpsSubject = [...allowedOrigins.origins].find(
      (origin) => origin.startsWith("https://") && isValidVapidSubject(origin),
    );
    const effectiveVapidSubject = options.vapidSubject ?? derivedHttpsSubject;
    const webPush = new WebPushService({
      store: options.factory.engine.store,
      dataDir: resolvedDataDir,
      now: () => options.factory.host.now(),
      ...(options.pushFetch === undefined ? {} : { fetch: options.pushFetch }),
      ...(options.pushDnsLookup === undefined ? {} : { dnsLookup: options.pushDnsLookup }),
      ...(options.allowUnsafePushEndpoints === undefined ? {} : { allowUnsafeEndpoints: options.allowUnsafePushEndpoints }),
      ...(effectiveVapidSubject === undefined ? {} : { vapidSubject: effectiveVapidSubject }),
    });

    const server = createServer();
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        rejectListen(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolveListen();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(options.port, "127.0.0.1");
    });

    const address = server.address() as AddressInfo | null;
    if (address === null || typeof address === "string") {
      server.close();
      throw new Error("Failed to determine bound HTTP port on 127.0.0.1.");
    }

    const instance = new DaemonHttpServer(
      server,
      options.factory,
      options.humanToken,
      address.port,
      resolvedWebDir,
      resolvedDataDir,
      maxWsBufferedBytes,
      allowedOrigins,
      trustProxy,
      webPush,
    );
    const dispatchRequest = (req: IncomingMessage, res: ServerResponse) => {
      void instance.#handleRequest(req, res).catch(() => {
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: "Internal server error." }, instance.#cspHeader);
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    };
    server.on("request", dispatchRequest);
    server.on("checkContinue", (req, res) => {
      if (!instance.#precheckRequestHeaders(req, res)) return;
      res.writeContinue();
      dispatchRequest(req, res);
    });
    server.on("checkExpectation", (req, res) => {
      if (!isAllowedHost(req.headers.host, instance.port, instance.#allowedOrigins.hosts)) {
        sendJson(res, 403, { ok: false, error: "Forbidden host header." }, instance.#cspHeader);
        return;
      }
      sendJson(res, 417, { ok: false, error: "Expectation failed." }, instance.#cspHeader);
    });
    server.on("clientError", (_err, socket) => {
      writeRawHttpError(socket as Socket, 400, "Bad Request", instance.#cspHeader);
    });
    server.on("upgrade", (req, socket, head) => {
      instance.#handleUpgrade(req, socket as Socket, head);
    });
    return instance;
  }

  get webDir(): string | null {
    return this.#webDir;
  }

  /** Attach a static web bundle directory when the HTTP server started in API-only mode. */
  setWebDir(webDir: string): void {
    const resolved = canonicalizeDir(webDir);
    assertWebDirOutsideDataDir(resolved, this.#dataDir);
    this.#webDir = resolved;
  }

  /** Return a one-time localhost bootstrap URL that exchanges into an HttpOnly session cookie. */
  issueLaunchUrl(): string {
    this.#pruneExpiredNonces();
    if (this.#nonces.size >= MAX_ACTIVE_NONCES) {
      const oldestKey = this.#nonces.keys().next().value;
      if (oldestKey !== undefined) this.#nonces.delete(oldestKey);
    }
    const nonce = randomBytes(32).toString("hex");
    this.#nonces.set(nonce, Date.now() + AUTH_NONCE_TTL_MS);
    return `${this.url}/auth?token=${nonce}`;
  }

  #pruneExpiredNonces(): void {
    const now = Date.now();
    for (const [key, expiresAt] of this.#nonces.entries()) {
      if (expiresAt <= now) this.#nonces.delete(key);
    }
  }

  #consumeNonce(candidate: string): boolean {
    this.#pruneExpiredNonces();
    let matchedKey: string | null = null;
    for (const key of this.#nonces.keys()) {
      if (constantTimeEquals(key, candidate)) {
        matchedKey = key;
      }
    }
    if (matchedKey === null) return false;
    this.#nonces.delete(matchedKey);
    return true;
  }

  #applySecurityHeaders(res: ServerResponse, extra: Record<string, string> = {}): void {
    applySecurityHeaders(res, this.#cspHeader, extra);
  }

  #sendJson(res: ServerResponse, statusCode: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
    sendJson(res, statusCode, body, this.#cspHeader, extraHeaders);
  }

  #writeRawHttpError(
    socket: Socket,
    statusCode: number,
    reason: string,
    extraHeaders: Record<string, string> = {},
  ): void {
    writeRawHttpError(socket, statusCode, reason, this.#cspHeader, extraHeaders);
  }

  #createSessionCookieHeader(req: IncomingMessage): string {
    const sessionId = randomBytes(32).toString("hex");
    this.#sessions.add(sessionId);
    const secure = isHttpsForwardedRequest(req, this.#trustProxy) ? "; Secure" : "";
    return `${SESSION_COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Strict; Path=/${secure}`;
  }

  #hasValidSessionCookie(req: IncomingMessage): boolean {
    const cookies = parseCookies(req.headers.cookie);
    const candidate = cookies.get(SESSION_COOKIE_NAME);
    if (candidate === undefined || candidate === "") return false;
    let matched = false;
    for (const valid of this.#sessions) {
      if (constantTimeEquals(valid, candidate)) matched = true;
    }
    return matched;
  }

  #isAuthenticated(req: IncomingMessage): boolean {
    const bearer = extractBearerToken(req.headers.authorization);
    if (bearer !== null && constantTimeEquals(bearer, this.humanToken)) {
      return true;
    }
    return this.#hasValidSessionCookie(req);
  }

  /** Validate Host, Origin (on mutating requests), and API auth before sending 100 Continue. */
  #precheckRequestHeaders(req: IncomingMessage, res: ServerResponse): boolean {
    if (!isAllowedHost(req.headers.host, this.port, this.#allowedOrigins.hosts)) {
      this.#sendJson(res, 403, { ok: false, error: "Forbidden host header." });
      return false;
    }
    const method = (req.method ?? "GET").toUpperCase();
    const isMutating = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
    if (isMutating && !isAllowedOrigin(req.headers.origin, this.port, this.#allowedOrigins.origins)) {
      this.#sendJson(res, 403, { ok: false, error: "Forbidden origin header." });
      return false;
    }
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", this.url).pathname;
    } catch {
      this.#sendJson(res, 400, { ok: false, error: "Invalid request URL." });
      return false;
    }
    if (pathname !== "/api/auth/session" && (pathname === "/api" || pathname.startsWith("/api/"))) {
      if (!this.#isAuthenticated(req)) {
        this.#sendJson(res, 401, { ok: false, error: "Authentication required." });
        return false;
      }
    }
    return true;
  }

  async #handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 1. Strict Host allowlist (blocks DNS rebinding).
    if (!isAllowedHost(req.headers.host, this.port, this.#allowedOrigins.hosts)) {
      this.#sendJson(res, 403, { ok: false, error: "Forbidden host header." });
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const isMutating = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";

    // 2. Strict Origin allowlist on all mutating HTTP requests (blocks cross-site localhost CSRF).
    if (isMutating && !isAllowedOrigin(req.headers.origin, this.port, this.#allowedOrigins.origins)) {
      this.#sendJson(res, 403, { ok: false, error: "Forbidden origin header." });
      return;
    }

    const rawUrl = req.url ?? "/";
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, this.url);
    } catch {
      this.#sendJson(res, 400, { ok: false, error: "Invalid request URL." });
      return;
    }
    const pathname = parsedUrl.pathname;

    // 3. One-time bootstrap redirect: GET /auth?token=<one-time-nonce>
    if (pathname === "/auth") {
      if (method !== "GET") {
        this.#sendJson(res, 405, { ok: false, error: "Method not allowed." });
        return;
      }
      const token = parsedUrl.searchParams.get("token");
      if (token === null || token === "" || !this.#consumeNonce(token)) {
        this.#sendJson(res, 401, { ok: false, error: "Invalid or expired bootstrap token." });
        return;
      }
      this.#applySecurityHeaders(res, {
        "Set-Cookie": this.#createSessionCookieHeader(req),
        "Cache-Control": "no-store",
        Location: "/",
      });
      res.writeHead(302);
      res.end();
      return;
    }

    // 4. Token-to-cookie session exchange: POST /api/auth/session
    if (pathname === "/api/auth/session") {
      if (method !== "POST") {
        this.#sendJson(res, 405, { ok: false, error: "Method not allowed." });
        return;
      }
      let candidate = extractBearerToken(req.headers.authorization);
      if (candidate === null) {
        const body = await readJsonBody(req);
        if (!body.ok) {
          this.#sendJson(res, body.statusCode, { ok: false, error: body.error });
          return;
        }
        if (typeof body.value === "object" && body.value !== null && typeof (body.value as { token?: unknown }).token === "string") {
          candidate = (body.value as { token: string }).token.trim();
        }
      }
      if (candidate === null || candidate === "" || !constantTimeEquals(candidate, this.humanToken)) {
        this.#sendJson(res, 401, { ok: false, error: "Invalid authentication token." });
        return;
      }
      this.#sendJson(res, 200, { ok: true }, { "Set-Cookie": this.#createSessionCookieHeader(req) });
      return;
    }

    // 5. All remaining /api/* routes require authentication.
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      if (!this.#isAuthenticated(req)) {
        this.#sendJson(res, 401, { ok: false, error: "Authentication required." });
        return;
      }
      await this.#handleApiRequest(req, res, method, pathname, parsedUrl);
      return;
    }

    // 6. Static SPA hosting when --web-dir is configured.
    if (this.#webDir !== null) {
      if (method !== "GET" && method !== "HEAD") {
        this.#sendJson(res, 405, { ok: false, error: "Method not allowed." });
        return;
      }
      this.#serveStatic(res, rawUrl, pathname, method === "HEAD");
      return;
    }

    this.#sendJson(res, 404, { ok: false, error: "Not found." });
  }

  async #handleApiRequest(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    parsedUrl: URL,
  ): Promise<void> {
    try {
      // GET /api/health
      if (pathname === "/api/health") {
        if (method !== "GET") {
          this.#sendJson(res, 405, { ok: false, error: "Method not allowed." });
          return;
        }
        this.#sendJson(res, 200, { ok: true, version: PACKAGE_VERSION, pid: process.pid });
        return;
      }

      // GET /api/bootstrap
      if (pathname === "/api/bootstrap") {
        if (method !== "GET") {
          this.#sendJson(res, 405, { ok: false, error: "Method not allowed." });
          return;
        }
        const engine = this.factory.engine;
        const threads = await engine.agentThreads();
        this.#sendJson(res, 200, {
          projects: engine.projects(),
          tasks: engine.tasks(),
          openCards: engine.cards({ status: "open" }),
          delegateNotes: engine.listPersonNotes(),
          threads,
          pipelines: engine.pipelines(),
          version: PACKAGE_VERSION,
        });
        return;
      }

      // /api/push/* routes
      if (
        pathname.startsWith("/api/push/") &&
        (await handlePushApiRequest({
          req,
          res,
          method,
          pathname,
          parsedUrl,
          webPush: this.webPush,
          readJsonBody,
          sendJson: (r, status, body, extra) => this.#sendJson(r, status, body, extra),
        }))
      ) {
        return;
      }

      // POST /api/op/:name
      if (pathname.startsWith("/api/op/")) {
        if (method !== "POST") {
          this.#sendJson(res, 405, { ok: false, error: "Method not allowed." });
          return;
        }
        const encodedName = pathname.slice("/api/op/".length);
        if (encodedName === "" || encodedName.includes("/")) {
          this.#sendJson(res, 404, { ok: false, error: "Operation not found.", code: "NOT_FOUND" });
          return;
        }
        let opName: string;
        try {
          opName = decodeURIComponent(encodedName);
        } catch {
          this.#sendJson(res, 400, { ok: false, error: "Invalid operation name encoding.", code: "FACTORY_ERROR" });
          return;
        }
        const op = this.#opsByName.get(opName);
        if (op === undefined) {
          this.#sendJson(res, 404, { ok: false, error: `Unknown operation "${opName}".`, code: "NOT_FOUND" });
          return;
        }
        const body = await readJsonBody(req);
        if (!body.ok) {
          this.#sendJson(res, body.statusCode, { ok: false, error: body.error, code: "FACTORY_ERROR" });
          return;
        }
        if (typeof body.value !== "object" || body.value === null || Array.isArray(body.value)) {
          this.#sendJson(res, 400, { ok: false, error: "Operation input must be a JSON object.", code: "FACTORY_ERROR" });
          return;
        }
        const parsed = parseOperationInput(op, body.value as Record<string, unknown>);
        if (!parsed.ok) {
          this.#sendJson(res, 400, { ok: false, error: parsed.error, code: "FACTORY_ERROR" });
          return;
        }
        const result = await op.execute(parsed.data as never, null, this.factory);
        this.#sendJson(res, 200, { ok: true, result, text: op.format(result) });
        return;
      }

      // GET /api/tasks/:key
      if (pathname.startsWith("/api/tasks/")) {
        if (method !== "GET") {
          this.#sendJson(res, 405, { ok: false, error: "Method not allowed." });
          return;
        }
        const encodedKey = pathname.slice("/api/tasks/".length);
        if (encodedKey === "" || encodedKey.includes("/")) {
          this.#sendJson(res, 404, { ok: false, error: "Task not found.", code: "NOT_FOUND" });
          return;
        }
        let key: string;
        try {
          key = decodeURIComponent(encodedKey);
        } catch {
          this.#sendJson(res, 400, { ok: false, error: "Invalid task key encoding.", code: "FACTORY_ERROR" });
          return;
        }
        const detail = await this.factory.engine.describe(key);
        const recentEvents = this.factory.engine.events({ task: key, limit: 50 }, null).events;
        this.#sendJson(res, 200, { ...detail, recentEvents });
        return;
      }

      // GET /api/threads/:id/transcript
      const transcriptMatch = /^\/api\/threads\/([^/]+)\/transcript$/.exec(pathname);
      if (transcriptMatch !== null) {
        if (method !== "GET") {
          this.#sendJson(res, 405, { ok: false, error: "Method not allowed." });
          return;
        }
        let threadId: string;
        try {
          threadId = decodeURIComponent(transcriptMatch[1]!);
        } catch {
          this.#sendJson(res, 400, { ok: false, error: "Invalid thread ID encoding.", code: "FACTORY_ERROR" });
          return;
        }
        const limitParam = parsedUrl.searchParams.get("limit");
        let limit: number | undefined;
        if (limitParam !== null && limitParam !== "") {
          const parsedLimit = Number(limitParam);
          if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
            this.#sendJson(res, 400, { ok: false, error: "Invalid limit query parameter.", code: "FACTORY_ERROR" });
            return;
          }
          limit = parsedLimit;
        }
        const transcript = await this.factory.engine.threadTranscript(
          threadId,
          limit === undefined ? {} : { limit },
          null,
        );
        this.#sendJson(res, 200, transcript);
        return;
      }

      // GET /api/ws without a valid WebSocket upgrade handshake
      if (pathname === "/api/ws") {
        if (req.headers.upgrade !== undefined) {
          this.#sendJson(res, 400, { ok: false, error: "Invalid WebSocket upgrade request." });
        } else {
          this.#sendJson(res, 426, { ok: false, error: "WebSocket upgrade required." }, { Upgrade: "websocket" });
        }
        return;
      }

      this.#sendJson(res, 404, { ok: false, error: "API route not found.", code: "NOT_FOUND" });
    } catch (error) {
      if (error instanceof Forbidden) {
        this.#sendJson(res, 403, { ok: false, error: error.message, code: "FORBIDDEN" });
      } else if (error instanceof FactoryError) {
        const status = isNotFoundFactoryError(error.message) ? 404 : 400;
        this.#sendJson(res, status, { ok: false, error: error.message, code: status === 404 ? "NOT_FOUND" : "FACTORY_ERROR" });
      } else {
        this.#sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error), code: "INTERNAL" });
      }
    }
  }

  #serveStatic(res: ServerResponse, rawUrl: string, pathname: string, headOnly: boolean): void {
    const root = this.#webDir;
    if (root === null || !existsSync(root)) {
      this.#sendJson(res, 404, { ok: false, error: "Static web directory is unavailable." });
      return;
    }

    const rawPathOnly = rawUrl.split("?")[0] ?? "/";
    if (
      rawPathOnly.includes("\0") ||
      rawPathOnly.includes("\\") ||
      /(?:^|\/)(?:\.|%2e)(?:\.|%2e)(?:\/|$)/i.test(rawPathOnly) ||
      /%5c/i.test(rawPathOnly)
    ) {
      this.#sendJson(res, 403, { ok: false, error: "Forbidden path." });
      return;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      this.#sendJson(res, 400, { ok: false, error: "Invalid URL encoding." });
      return;
    }

    if (decodedPath.includes("\0") || decodedPath.includes("\\") || /(?:^|\/)\.\.(?:\/|$)/.test(decodedPath)) {
      this.#sendJson(res, 403, { ok: false, error: "Forbidden path." });
      return;
    }

    try {
      const canonicalRoot = realpathSync(root);
      const canonicalDataDir = this.#dataDir === null ? null : canonicalizeDir(this.#dataDir);
      const candidate = resolve(canonicalRoot, `.${decodedPath}`);
      const rel = relative(canonicalRoot, candidate);
      const segments = rel === "" ? [] : rel.split(sep);
      if (isAbsolute(rel) || segments.includes("..")) {
        this.#sendJson(res, 403, { ok: false, error: "Forbidden path." });
        return;
      }

      const isBlockedPath = (realPath: string): boolean =>
        !isInsideOrEqual(realPath, canonicalRoot) ||
        (canonicalDataDir !== null && isInsideOrEqual(realPath, canonicalDataDir));

      let filePath: string | null = null;
      if (existsSync(candidate)) {
        const realCandidate = realpathSync(candidate);
        if (isBlockedPath(realCandidate)) {
          this.#sendJson(res, 403, { ok: false, error: "Forbidden path." });
          return;
        }
        const stat = statSync(realCandidate);
        if (stat.isFile()) {
          filePath = realCandidate;
        } else if (stat.isDirectory()) {
          const dirIndex = join(realCandidate, "index.html");
          if (existsSync(dirIndex)) {
            const realIndex = realpathSync(dirIndex);
            if (!isBlockedPath(realIndex) && statSync(realIndex).isFile()) {
              filePath = realIndex;
            }
          }
        }
      }

      // SPA fallback to index.html for non-/api/ routes.
      if (filePath === null) {
        const fallback = join(canonicalRoot, "index.html");
        if (existsSync(fallback)) {
          const realFallback = realpathSync(fallback);
          if (!isBlockedPath(realFallback) && statSync(realFallback).isFile()) {
            filePath = realFallback;
          }
        }
      }

      if (filePath === null) {
        this.#sendJson(res, 404, { ok: false, error: "Not found." });
        return;
      }

      const ext = extname(filePath).toLowerCase();
      const mimeType = MIME_TYPES[ext] ?? "application/octet-stream";
      const content = readFileSync(filePath);
      this.#applySecurityHeaders(res, {
        "Content-Type": mimeType,
        "Content-Length": String(content.length),
      });
      res.writeHead(200);
      if (headOnly) {
        res.end();
      } else {
        res.end(content);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        this.#sendJson(res, 404, { ok: false, error: "Not found." });
      } else if (code === "EACCES" || code === "EPERM") {
        this.#sendJson(res, 403, { ok: false, error: "Forbidden." });
      } else {
        this.#sendJson(res, 500, { ok: false, error: "Failed to read static asset." });
      }
    }
  }

  #handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    // 1. Strict Host allowlist.
    if (!isAllowedHost(req.headers.host, this.port, this.#allowedOrigins.hosts)) {
      this.#writeRawHttpError(socket, 403, "Forbidden");
      return;
    }

    // 2. Strict Origin allowlist.
    if (!isAllowedOrigin(req.headers.origin, this.port, this.#allowedOrigins.origins)) {
      this.#writeRawHttpError(socket, 403, "Forbidden");
      return;
    }

    // 3. RFC 6455 §4.2.1: method MUST be GET and HTTP version MUST be at least 1.1.
    if ((req.method ?? "").toUpperCase() !== "GET") {
      this.#writeRawHttpError(socket, 405, "Method Not Allowed");
      return;
    }
    if (req.httpVersionMajor < 1 || (req.httpVersionMajor === 1 && req.httpVersionMinor < 1)) {
      this.#writeRawHttpError(socket, 400, "Bad Request");
      return;
    }

    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", this.url).pathname;
    } catch {
      this.#writeRawHttpError(socket, 400, "Bad Request");
      return;
    }

    if (pathname !== "/api/ws") {
      this.#writeRawHttpError(socket, 404, "Not Found");
      return;
    }

    // 4. Authentication required (cookie or Bearer token).
    if (!this.#isAuthenticated(req)) {
      this.#writeRawHttpError(socket, 401, "Unauthorized");
      return;
    }

    // 5. RFC 6455 §4.2.1 & §4.4 handshake validation.
    const upgradeTokens = parseHeaderTokens(req.headers.upgrade);
    const connectionTokens = parseHeaderTokens(req.headers.connection);
    const wsVersion = req.headers["sec-websocket-version"];
    const wsKey = req.headers["sec-websocket-key"];
    if (!upgradeTokens.includes("websocket") || !connectionTokens.includes("upgrade") || !isValidWsKey(wsKey)) {
      this.#writeRawHttpError(socket, 400, "Bad Request");
      return;
    }
    if (wsVersion !== "13") {
      this.#writeRawHttpError(socket, 426, "Upgrade Required", { "Sec-WebSocket-Version": "13" });
      return;
    }

    const accept = createHash("sha1")
      .update(`${wsKey.trim()}${WS_MAGIC_GUID}`)
      .digest("base64");

    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        `Content-Security-Policy: ${this.#cspHeader}\r\n` +
        "X-Content-Type-Options: nosniff\r\n" +
        "Referrer-Policy: no-referrer\r\n\r\n",
    );

    const client = new WsClient(
      socket,
      this.#maxWsBufferedBytes,
      (ws, text) => {
        void this.#handleWsMessage(ws, text);
      },
      (ws) => {
        this.#wsClients.delete(ws);
      },
    );
    this.#wsClients.add(client);
    client.feed(head);
  }

  async #handleWsMessage(client: WsClient, text: string): Promise<void> {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      client.sendJson({ type: "error", error: "Malformed JSON message." });
      return;
    }

    if (typeof message !== "object" || message === null || typeof (message as { type?: unknown }).type !== "string") {
      client.sendJson({ type: "error", error: "WebSocket message must include a string type." });
      return;
    }

    const msg = message as { type: string; threadId?: unknown; limit?: unknown };

    switch (msg.type) {
      case "ping": {
        client.sendJson({ type: "pong" });
        return;
      }
      case "subscribe_thread": {
        if (typeof msg.threadId !== "string" || msg.threadId.trim() === "") {
          client.sendJson({ type: "error", error: "subscribe_thread requires a non-empty threadId." });
          return;
        }
        const threadId = msg.threadId;
        const limit = typeof msg.limit === "number" && Number.isInteger(msg.limit) && msg.limit > 0 ? msg.limit : undefined;

        const sub: WsThreadSubscription = {
          threadId,
          state: "pending",
          unsubscribe: null,
          buffer: [],
        };
        client.setThreadSub(threadId, sub);

        try {
          const handle = await this.factory.engine.subscribeThread(
            threadId,
            (update) => {
              if (!client.isCurrentSub(sub)) return;
              if (sub.state === "pending") {
                sub.buffer.push(update);
                return;
              }
              client.sendJson({ type: "thread_update", threadId, update });
            },
            limit === undefined ? {} : { limit },
            null,
            () => {
              if (client.isCurrentSub(sub)) {
                client.closeSubInstance(sub);
                client.sendJson({ type: "thread_closed", threadId, reason: "closed" });
              }
            },
          );

          if (!client.isCurrentSub(sub) || this.#closed) {
            handle.unsubscribe();
            client.closeSubInstance(sub);
            return;
          }

          sub.unsubscribe = handle.unsubscribe;
          client.sendJson({ type: "thread_subscribed", threadId, transcript: handle.transcript });

          while (sub.buffer.length > 0 && client.isCurrentSub(sub)) {
            const next = sub.buffer.shift()!;
            client.sendJson({ type: "thread_update", threadId, update: next });
          }
          if (client.isCurrentSub(sub)) {
            sub.state = "live";
          }
        } catch (error) {
          const wasCurrent = client.isCurrentSub(sub);
          client.closeSubInstance(sub);
          if (wasCurrent) {
            client.sendJson({
              type: "error",
              threadId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        return;
      }
      case "unsubscribe_thread": {
        if (typeof msg.threadId !== "string" || msg.threadId.trim() === "") {
          client.sendJson({ type: "error", error: "unsubscribe_thread requires a non-empty threadId." });
          return;
        }
        const wasSubscribed = client.removeThreadSub(msg.threadId);
        client.sendJson({ type: "thread_unsubscribed", threadId: msg.threadId, wasSubscribed });
        return;
      }
      default: {
        client.sendJson({ type: "error", error: `Unsupported WebSocket message type "${msg.type}".` });
      }
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribeEvents();
    for (const client of [...this.#wsClients]) {
      client.close(1001, "Server shutting down");
    }
    this.#wsClients.clear();
    this.#sessions.clear();
    this.#nonces.clear();
    await this.webPush.flush();
    await new Promise<void>((resolveClose) => this.server.close(() => resolveClose()));
  }
}
