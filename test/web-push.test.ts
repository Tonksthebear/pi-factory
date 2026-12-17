// Deterministic tests for pure-MIT RFC 8291/8292 VAPID Web Push, HTTP push APIs, event dispatch, and VPN/HTTPS proxy support.
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildVapidAuthorizationHeader,
  CSP_HEADER,
  DaemonHttpServer,
  DEFAULT_VAPID_SUBJECT,
  encryptWebPushPayload,
  loadOrCreateVapidKeys,
  MAX_PUSH_CONCURRENCY,
  MAX_PUSH_PAYLOAD_BYTES,
  parseAllowedOrigins,
  parseTrustProxy,
  serializeBoundedPushPayload,
  validatePushEndpoint,
  WebPushService,
  type FetchLike,
  type WebPushNotificationPayload,
} from "../src/daemon";
import { openHarness, removeDir, tempDir } from "./helpers";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

// ── Test-only RFC 8291 decryption & RFC 8292 JWT verification helpers ─────────────────────────────────────────────

function verifyVapidJwtForTest(
  jwt: string,
  publicKeyB64Url: string,
): { header: { typ?: string; alg?: string }; payload: { aud?: string; exp?: number; sub?: string } } {
  const parts = jwt.split(".");
  expect(parts).toHaveLength(3);
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  const pubBytes = Buffer.from(publicKeyB64Url, "base64url");
  const pubKeyObj = createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: pubBytes.subarray(1, 33).toString("base64url"),
      y: pubBytes.subarray(33, 65).toString("base64url"),
    },
    format: "jwk",
  });
  const sigBytes = Buffer.from(sigB64, "base64url");
  expect(sigBytes.length).toBe(64);
  const ok = verify(
    "sha256",
    Buffer.from(`${headerB64}.${payloadB64}`, "utf8"),
    { key: pubKeyObj, dsaEncoding: "ieee-p1363" },
    sigBytes,
  );
  expect(ok).toBe(true);
  return {
    header: JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8")) as { typ?: string; alg?: string },
    payload: JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as { aud?: string; exp?: number; sub?: string },
  };
}

function decryptWebPushPayloadForTest(
  body: Buffer,
  receiver: { privateKey: Buffer; publicKey: Buffer; auth: Buffer },
): Buffer {
  const salt = body.subarray(0, 16);
  const idLen = body[20]!;
  expect(idLen).toBe(65);
  const asPublic = body.subarray(21, 21 + idLen);
  const ciphertextAndTag = body.subarray(21 + idLen);
  const ciphertext = ciphertextAndTag.subarray(0, ciphertextAndTag.length - 16);
  const authTag = ciphertextAndTag.subarray(ciphertextAndTag.length - 16);

  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(receiver.privateKey);
  const ecdhSecret = ecdh.computeSecret(asPublic);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), receiver.publicKey, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, receiver.auth, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));

  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(authTag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end -= 1;
  expect(padded[end]).toBe(0x02);
  return padded.subarray(0, end);
}

// ── HTTP & Mock Fetch test helpers ────────────────────────────────────────────────────────────────────────────────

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
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
      headers["Content-Length"] = String(Buffer.byteLength(options.body, "utf8"));
    }
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path,
        headers,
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

function makeReceiverKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const publicKey = ecdh.getPublicKey();
  const privateKey = ecdh.getPrivateKey();
  const auth = randomBytes(16);
  return {
    publicKey,
    privateKey,
    auth,
    p256dh: publicKey.toString("base64url"),
    authB64: auth.toString("base64url"),
  };
}

interface CapturedPushRequest {
  url: string;
  headers: Record<string, string>;
  body: Buffer;
  redirect: RequestRedirect | undefined;
}

function createMockFetch(handler?: (req: CapturedPushRequest) => Response | Promise<Response>): {
  fetch: FetchLike;
  calls: CapturedPushRequest[];
} {
  const calls: CapturedPushRequest[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const headers: Record<string, string> = {};
    if (init?.headers !== undefined) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
    }
    const rawBody = init?.body;
    const body =
      rawBody instanceof Uint8Array
        ? Buffer.from(rawBody)
        : typeof rawBody === "string"
          ? Buffer.from(rawBody, "utf8")
          : Buffer.alloc(0);
    const captured: CapturedPushRequest = { url, headers, body, redirect: init?.redirect };
    calls.push(captured);
    if (handler !== undefined) {
      return await handler(captured);
    }
    return new Response(null, { status: 201 });
  };
  return { fetch: fetchImpl, calls };
}

describe("Web Push RFC 8291/8292 primitives", () => {
  it("generates and persists a P-256 VAPID keypair in <dataDir>/vapid.json with mode 0600 and updates subject without rotating keys", () => {
    const dataDir = tempDir("pi-factory-vapid-");
    cleanups.push(async () => removeDir(dataDir));

    const first = loadOrCreateVapidKeys(dataDir);
    const keyFile = join(dataDir, "vapid.json");
    expect(existsSync(keyFile)).toBe(true);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);

    const pubBytes = Buffer.from(first.publicKey, "base64url");
    const privBytes = Buffer.from(first.privateKey, "base64url");
    expect(pubBytes.length).toBe(65);
    expect(pubBytes[0]).toBe(0x04);
    expect(privBytes.length).toBe(32);
    expect(first.subject).toBe(DEFAULT_VAPID_SUBJECT);

    // Reloading from the same dataDir returns the exact same keypair.
    const second = loadOrCreateVapidKeys(dataDir);
    expect(second).toEqual(first);

    // Supplying a new subject updates vapid.json in place without rotating publicKey/privateKey.
    const updated = loadOrCreateVapidKeys(dataDir, "https://my-mac.tailnet.ts.net");
    expect(updated.publicKey).toBe(first.publicKey);
    expect(updated.privateKey).toBe(first.privateKey);
    expect(updated.subject).toBe("https://my-mac.tailnet.ts.net");
    expect(loadOrCreateVapidKeys(dataDir).subject).toBe("https://my-mac.tailnet.ts.net");

    // Legacy mailto:pi-factory@localhost stored on disk migrates automatically to an Apple-compatible subject without rotating keys.
    writeFileSync(keyFile, JSON.stringify({ ...first, subject: "mailto:pi-factory@localhost" }), { mode: 0o600 });
    const migrated = loadOrCreateVapidKeys(dataDir);
    expect(migrated.publicKey).toBe(first.publicKey);
    expect(migrated.privateKey).toBe(first.privateKey);
    expect(migrated.subject).toBe(DEFAULT_VAPID_SUBJECT);
  });

  it("matches the RFC 8291 Appendix A aes128gcm test vector and decrypts round-trip", () => {
    const uaPrivate = Buffer.from("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94", "base64url");
    const uaPublic = Buffer.from(
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      "base64url",
    );
    const asPrivate = Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url");
    const auth = Buffer.from("BTBZMqHH6r4Tts7J_aSIgg", "base64url");
    const salt = Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url");
    const plaintext = "When I grow up, I want to be a watermelon";

    const expectedCiphertext = Buffer.from(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
      "base64url",
    );

    const encrypted = encryptWebPushPayload(
      plaintext,
      { p256dh: uaPublic.toString("base64url"), auth: auth.toString("base64url") },
      { salt, recordSize: 4096, ephemeralPrivateKey: asPrivate },
    );
    expect(encrypted.equals(expectedCiphertext)).toBe(true);

    const decrypted = decryptWebPushPayloadForTest(encrypted, {
      privateKey: uaPrivate,
      publicKey: uaPublic,
      auth,
    });
    expect(decrypted.toString("utf8")).toBe(plaintext);
  });

  it("encrypts and decrypts arbitrary JSON payloads, bounds oversized UTF-8 payloads, and verifies RFC 8292 ES256 VAPID JWTs", () => {
    const dataDir = tempDir("pi-factory-vapid-jwt-");
    cleanups.push(async () => removeDir(dataDir));
    const vapidKeys = loadOrCreateVapidKeys(dataDir);
    const receiver = makeReceiverKeys();

    const oversizedPayload: WebPushNotificationPayload = {
      title: "Needs you: PIF-20",
      body: 'Approve "deployment" 🚀 '.repeat(400),
      tag: "card:c-1",
      taskKey: "PIF-20",
      cardId: "c-1",
      url: "/tasks/PIF-20",
      kind: "card_opened",
    };
    const serialized = serializeBoundedPushPayload(oversizedPayload);
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(MAX_PUSH_PAYLOAD_BYTES);

    const encrypted = encryptWebPushPayload(serialized, {
      p256dh: receiver.p256dh,
      auth: receiver.authB64,
    });
    const decrypted = JSON.parse(decryptWebPushPayloadForTest(encrypted, receiver).toString("utf8")) as WebPushNotificationPayload;
    expect(decrypted.title).toBe("Needs you: PIF-20");
    expect(decrypted.url).toBe("/tasks/PIF-20");
    expect(decrypted.cardId).toBe("c-1");
    expect(decrypted.taskKey).toBe("PIF-20");
    expect(decrypted.kind).toBe("card_opened");
    expect(decrypted.body.endsWith("…")).toBe(true);

    const nowMs = 1_750_000_000_000;
    const authHeader = buildVapidAuthorizationHeader({
      endpoint: "https://web.push.apple.com/QBS123/sub",
      vapidKeys,
      nowMs,
    });
    const match = /^vapid t=([^,]+), k=(.+)$/.exec(authHeader);
    expect(match).not.toBeNull();
    expect(match![2]).toBe(vapidKeys.publicKey);

    const verified = verifyVapidJwtForTest(match![1]!, vapidKeys.publicKey);
    expect(verified.header).toEqual({ typ: "JWT", alg: "ES256" });
    expect(verified.payload.aud).toBe("https://web.push.apple.com");
    expect(verified.payload.sub).toBe(DEFAULT_VAPID_SUBJECT);
    expect(verified.payload.exp).toBe(Math.floor(nowMs / 1000) + 12 * 3600);
  });

  it("rejects non-HTTPS, private/loopback hostnames, DNS-resolved private IPs at connect time, and unsafe option without injected fetch", async () => {
    const blocked = [
      "http://web.push.apple.com/sub/1",
      "https://127.0.0.1/sub/1",
      "https://localhost/sub/1",
      "https://sub.localhost/sub/1",
      "https://[::1]/sub/1",
      "https://[::ffff:127.0.0.1]/sub/1",
      "https://10.0.0.5/sub/1",
      "https://172.16.1.2/sub/1",
      "https://192.168.1.10/sub/1",
      "https://169.254.169.254/latest/meta-data",
      "https://100.64.0.1/sub/1",
      "https://[fc00::1]/sub/1",
      "https://[fe80::1]/sub/1",
      "https://my-mac.local/sub/1",
      "https://intranet/sub/1",
      "https://user:pass@web.push.apple.com/sub/1",
    ];
    for (const url of blocked) {
      expect(() => validatePushEndpoint(url), `expected ${url} to be rejected`).toThrow();
    }

    expect(validatePushEndpoint("https://web.push.apple.com/sub/1").origin).toBe("https://web.push.apple.com");
    expect(validatePushEndpoint("https://fcm.googleapis.com/fcm/send/abc").origin).toBe("https://fcm.googleapis.com");

    const h = await openHarness();
    cleanups.push(async () => {
      await h.close();
      removeDir(h.root);
    });

    // allowUnsafeEndpoints requires an injected fetch transport.
    expect(
      () =>
        new WebPushService({
          store: h.factory.engine.store,
          allowUnsafeEndpoints: true,
        }),
    ).toThrow(/injected fetch/);

    // Subscribe-time DNS check rejects a hostname resolving to a private address before storing it.
    const receiver = makeReceiverKeys();
    const subscribeBlockedService = new WebPushService({
      store: h.factory.engine.store,
      dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    await expect(
      subscribeBlockedService.subscribe({
        endpoint: "https://private-dns.example.com/push/1",
        keys: { p256dh: receiver.p256dh, auth: receiver.authB64 },
      }),
    ).rejects.toThrow(/blocked IP/);
    expect(h.factory.engine.store.pushSubscriptionByEndpoint("https://private-dns.example.com/push/1")).toBeNull();

    // Connect-time DNS rebinding: public IP during subscribe, private IP during delivery is still blocked.
    let rebindPhase: "public" | "private" = "public";
    const rebindService = new WebPushService({
      store: h.factory.engine.store,
      dnsLookup: async () =>
        rebindPhase === "public"
          ? [{ address: "93.184.216.34", family: 4 }]
          : [{ address: "10.0.0.1", family: 4 }],
    });
    const sub = await rebindService.subscribe({
      endpoint: "https://rebind.example.com/push/1",
      keys: { p256dh: receiver.p256dh, auth: receiver.authB64 },
    });
    rebindPhase = "private";
    const result = await rebindService.sendToSubscription(sub, {
      title: "Test",
      body: "Body",
      tag: "t",
      url: "/",
      kind: "test",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("blocked IP");

    // Stalled DNS lookup aborts under the delivery deadline and releases its delivery slot.
    vi.useFakeTimers();
    try {
      let dnsCalls = 0;
      const stalledDnsService = new WebPushService({
        store: h.factory.engine.store,
        dnsLookup: async () => {
          dnsCalls += 1;
          if (dnsCalls === 1) {
            // Public IP on subscribe.
            return [{ address: "93.184.216.34", family: 4 }];
          }
          if (dnsCalls <= 1 + MAX_PUSH_CONCURRENCY) {
            // Stall all MAX_PUSH_CONCURRENCY delivery slots on DNS.
            return new Promise<never>(() => {});
          }
          // Subsequent call after slots free rejects immediately with blocked IP.
          return [{ address: "127.0.0.1", family: 4 }];
        },
      });
      const stallSub = await stalledDnsService.subscribe({
        endpoint: "https://stall-dns.example.com/push/1",
        keys: { p256dh: receiver.p256dh, auth: receiver.authB64 },
      });
      const stalledBatch = Array.from({ length: MAX_PUSH_CONCURRENCY }, () =>
        stalledDnsService.sendToSubscription(stallSub, {
          title: "Stall",
          body: "DNS",
          tag: "s",
          url: "/",
          kind: "test",
        }),
      );
      const queuedAfterStall = stalledDnsService.sendToSubscription(stallSub, {
        title: "After",
        body: "After",
        tag: "a",
        url: "/",
        kind: "test",
      });

      // Advance past the 10s delivery timeout so stalled DNS lookups abort and free their slots.
      await vi.advanceTimersByTimeAsync(10_000);
      const stalledResults = await Promise.all(stalledBatch);
      for (const r of stalledResults) {
        expect(r.ok).toBe(false);
        expect(r.error).toContain("timed out");
      }
      const afterResult = await queuedAfterStall;
      expect(afterResult.ok).toBe(false);
      expect(afterResult.error).toContain("blocked IP");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("HTTP push endpoints, 410 pruning, concurrency, and automatic event dispatch", () => {
  it("supports authenticated vapid-key, subscribe, canonical endpoint lookup, test, unsubscribe, SSRF rejection, redirects disabled, body cancel, and 410 pruning", async () => {
    const h = await openHarness();
    const dataDir = tempDir("pi-factory-http-push-");
    cleanups.push(async () => {
      await h.close();
      removeDir(h.root);
      removeDir(dataDir);
    });

    const token = "human-push-token";
    let nextStatus = 201;
    let bodyCancelCount = 0;
    const mock = createMockFetch(() => {
      const stream = new ReadableStream({
        cancel() {
          bodyCancelCount += 1;
        },
      });
      return new Response(stream, { status: nextStatus });
    });

    const httpServer = await DaemonHttpServer.start({
      factory: h.factory,
      humanToken: token,
      port: 0,
      dataDir,
      pushFetch: mock.fetch,
    });
    cleanups.push(() => httpServer.close());

    const authHeaders = {
      Host: `127.0.0.1:${httpServer.port}`,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };

    // Unauthenticated access is blocked.
    const unauth = await rawRequest({
      port: httpServer.port,
      path: "/api/push/vapid-key",
      headers: { Host: `127.0.0.1:${httpServer.port}` },
    });
    expect(unauth.statusCode).toBe(401);

    // GET /api/push/vapid-key returns the persisted P-256 public key.
    const vapidRes = await rawRequest({
      port: httpServer.port,
      path: "/api/push/vapid-key",
      headers: authHeaders,
    });
    expect(vapidRes.statusCode).toBe(200);
    const vapidBody = vapidRes.json<{ publicKey: string; subject: string }>();
    expect(Buffer.from(vapidBody.publicKey, "base64url").length).toBe(65);
    expect(vapidBody.subject).toBe(DEFAULT_VAPID_SUBJECT);

    // SSRF endpoints are rejected with 400.
    const receiver = makeReceiverKeys();
    const ssrfRes = await rawRequest({
      port: httpServer.port,
      method: "POST",
      path: "/api/push/subscribe",
      headers: authHeaders,
      body: JSON.stringify({
        endpoint: "https://127.0.0.1:8443/evil",
        keys: { p256dh: receiver.p256dh, auth: receiver.authB64 },
      }),
    });
    expect(ssrfRes.statusCode).toBe(400);

    // Subscribe with a non-canonical URL (mixed case + explicit default port :443).
    const rawEndpoint = "https://Web.Push.Apple.Com:443/test-sub-1";
    const canonicalEndpoint = "https://web.push.apple.com/test-sub-1";
    const subRes = await rawRequest({
      port: httpServer.port,
      method: "POST",
      path: "/api/push/subscribe",
      headers: authHeaders,
      body: JSON.stringify({
        endpoint: rawEndpoint,
        keys: { p256dh: receiver.p256dh, auth: receiver.authB64 },
        label: "Test iPhone",
      }),
    });
    expect(subRes.statusCode).toBe(200);
    const subBody = subRes.json<{ ok: boolean; id: string }>();
    expect(subBody.ok).toBe(true);
    expect(typeof subBody.id).toBe("string");

    // POST /api/push/test with the same non-canonical endpoint succeeds, disables redirects, and cancels response body.
    const testRes = await rawRequest({
      port: httpServer.port,
      method: "POST",
      path: "/api/push/test",
      headers: authHeaders,
      body: JSON.stringify({ endpoint: rawEndpoint }),
    });
    expect(testRes.statusCode).toBe(200);
    expect(testRes.json()).toEqual({ ok: true, sent: 1, failed: 0 });
    expect(mock.calls).toHaveLength(1);
    expect(bodyCancelCount).toBe(1);

    const call = mock.calls[0]!;
    expect(call.url).toBe(canonicalEndpoint);
    expect(call.redirect).toBe("error");
    expect(call.headers["content-encoding"]).toBe("aes128gcm");
    expect(call.headers["content-type"]).toBe("application/octet-stream");
    expect(call.headers["ttl"]).toBe("86400");

    // Verify real VAPID JWT signature and decrypt real aes128gcm body.
    const vapidMatch = /^vapid t=([^,]+), k=(.+)$/.exec(call.headers["authorization"] ?? "");
    expect(vapidMatch).not.toBeNull();
    const verifiedJwt = verifyVapidJwtForTest(vapidMatch![1]!, vapidBody.publicKey);
    expect(verifiedJwt.payload.aud).toBe("https://web.push.apple.com");
    const decrypted = JSON.parse(decryptWebPushPayloadForTest(call.body, receiver).toString("utf8")) as WebPushNotificationPayload;
    expect(decrypted.kind).toBe("test");
    expect(decrypted.url).toBe("/");
    expect(decrypted.tag).toBe("pi-factory-test");

    // 500 error retains subscription, records last_error, and cancels response body.
    nextStatus = 500;
    const errRes = await rawRequest({
      port: httpServer.port,
      method: "POST",
      path: "/api/push/test",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(errRes.statusCode).toBe(200);
    expect(errRes.json()).toEqual({ ok: true, sent: 0, failed: 1 });
    expect(bodyCancelCount).toBe(2);
    const afterErr = h.factory.engine.store.pushSubscriptionByEndpoint(canonicalEndpoint);
    expect(afterErr).not.toBeNull();
    expect(afterErr!.last_error).toContain("500");

    // 410 Gone automatically prunes the expired subscription and cancels response body.
    nextStatus = 410;
    const goneRes = await rawRequest({
      port: httpServer.port,
      method: "POST",
      path: "/api/push/test",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(goneRes.statusCode).toBe(200);
    expect(goneRes.json()).toEqual({ ok: true, sent: 0, failed: 1 });
    expect(bodyCancelCount).toBe(3);
    expect(h.factory.engine.store.pushSubscriptionByEndpoint(canonicalEndpoint)).toBeNull();

    // Re-subscribe and test DELETE /api/push/subscribe using the non-canonical endpoint.
    const resubRes = await rawRequest({
      port: httpServer.port,
      method: "POST",
      path: "/api/push/subscribe",
      headers: authHeaders,
      body: JSON.stringify({
        endpoint: rawEndpoint,
        keys: { p256dh: receiver.p256dh, auth: receiver.authB64 },
      }),
    });
    expect(resubRes.statusCode).toBe(200);

    const delRes1 = await rawRequest({
      port: httpServer.port,
      method: "DELETE",
      path: "/api/push/subscribe",
      headers: authHeaders,
      body: JSON.stringify({ endpoint: rawEndpoint }),
    });
    expect(delRes1.statusCode).toBe(200);
    expect(delRes1.json()).toEqual({ ok: true, removed: true });

    const delRes2 = await rawRequest({
      port: httpServer.port,
      method: "DELETE",
      path: "/api/push/subscribe",
      headers: authHeaders,
      body: JSON.stringify({ endpoint: rawEndpoint }),
    });
    expect(delRes2.statusCode).toBe(200);
    expect(delRes2.json()).toEqual({ ok: true, removed: false });
  });

  it("guards 410 pruning against in-flight replacement, skips queued stale deliveries, and shares bounded concurrency across overlapping broadcasts", async () => {
    const h = await openHarness();
    cleanups.push(async () => {
      await h.close();
      removeDir(h.root);
    });

    // 1. Stale 410 arriving after v1 actually started sending does NOT delete a refreshed v2 subscription.
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolveStarted) => {
      markFirstStarted = resolveStarted;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolveGate) => {
      releaseFirst = resolveGate;
    });
    const staleMock = createMockFetch(async () => {
      markFirstStarted();
      await firstGate;
      return new Response(null, { status: 410 });
    });
    const service = new WebPushService({
      store: h.factory.engine.store,
      fetch: staleMock.fetch,
    });
    const endpoint = "https://fcm.googleapis.com/fcm/send/replace-race";
    const r1 = makeReceiverKeys();
    const r2 = makeReceiverKeys();
    const subV1 = await service.subscribe({ endpoint, keys: { p256dh: r1.p256dh, auth: r1.authB64 } });

    const inFlight = service.sendToSubscription(subV1, {
      title: "Old",
      body: "Old",
      tag: "t1",
      url: "/",
      kind: "test",
    });

    // Wait until mock fetch confirms v1 actually started sending BEFORE replacing the subscription.
    await firstStarted;
    expect(staleMock.calls).toHaveLength(1);
    const subV2 = await service.subscribe({ endpoint, keys: { p256dh: r2.p256dh, auth: r2.authB64 } });
    expect(subV2.id).not.toBe(subV1.id);

    releaseFirst();
    const delivery = await inFlight;
    expect(delivery.pruned).toBe(false);
    const stored = h.factory.engine.store.pushSubscriptionByEndpoint(endpoint);
    expect(stored).not.toBeNull();
    expect(stored!.id).toBe(subV2.id);
    expect(stored!.p256dh).toBe(r2.p256dh);

    // 2. Replacing a subscription while its delivery is queued behind full slots skips the stale send completely.
    h.factory.engine.store.deletePushSubscription(endpoint);
    const blockerReleases: Array<() => void> = [];
    const queueMock = createMockFetch(async () => {
      await new Promise<void>((resolveBlocker) => blockerReleases.push(resolveBlocker));
      return new Response(null, { status: 201 });
    });
    const queueService = new WebPushService({
      store: h.factory.engine.store,
      fetch: queueMock.fetch,
    });
    const blockerSubs = [];
    for (let i = 0; i < MAX_PUSH_CONCURRENCY; i += 1) {
      const r = makeReceiverKeys();
      blockerSubs.push(
        await queueService.subscribe({
          endpoint: `https://fcm.googleapis.com/fcm/send/blocker-${i}`,
          keys: { p256dh: r.p256dh, auth: r.authB64 },
        }),
      );
    }
    const targetSubV1 = await queueService.subscribe({
      endpoint: "https://fcm.googleapis.com/fcm/send/queued-target",
      keys: { p256dh: r1.p256dh, auth: r1.authB64 },
    });

    // Fill all MAX_PUSH_CONCURRENCY slots.
    const blockerPromises = blockerSubs.map((s) =>
      queueService.sendToSubscription(s, { title: "Block", body: "Block", tag: "blk", url: "/", kind: "test" }),
    );
    // Queue a delivery for targetSubV1 while all slots are occupied.
    const queuedTargetDelivery = queueService.sendToSubscription(targetSubV1, {
      title: "Stale",
      body: "Stale",
      tag: "stale",
      url: "/",
      kind: "test",
    });
    // Yield once so blockers reach mock fetch.
    await Promise.resolve();
    expect(queueMock.calls).toHaveLength(MAX_PUSH_CONCURRENCY);

    // Replace target subscription while its delivery is still waiting for a slot.
    await queueService.subscribe({
      endpoint: "https://fcm.googleapis.com/fcm/send/queued-target",
      keys: { p256dh: r2.p256dh, auth: r2.authB64 },
    });

    // Release blockers; queuedTargetDelivery should skip without ever calling mock fetch.
    for (const release of blockerReleases.splice(0)) release();
    await Promise.all(blockerPromises);
    const skippedResult = await queuedTargetDelivery;
    expect(skippedResult.ok).toBe(false);
    expect(skippedResult.error).toContain("changed before delivery started");
    expect(queueMock.calls).toHaveLength(MAX_PUSH_CONCURRENCY);

    // 3. Overlapping broadcasts share a single instance-level MAX_PUSH_CONCURRENCY limit (driven in bounded batches).
    for (const s of queueService.listSubscriptions()) {
      h.factory.engine.store.deletePushSubscription(s.endpoint);
    }
    let currentInflight = 0;
    let maxInflight = 0;
    const batchWaiters: Array<() => void> = [];
    let notifyWaveReady: (() => void) | null = null;
    const waitForWaveFull = (): Promise<void> =>
      batchWaiters.length >= MAX_PUSH_CONCURRENCY
        ? Promise.resolve()
        : new Promise<void>((resolveReady) => {
            notifyWaveReady = resolveReady;
          });
    const boundedMock = createMockFetch(async () => {
      currentInflight += 1;
      maxInflight = Math.max(maxInflight, currentInflight);
      await new Promise<void>((resolveWaiter) => {
        batchWaiters.push(resolveWaiter);
        if (batchWaiters.length === MAX_PUSH_CONCURRENCY && notifyWaveReady !== null) {
          const notify = notifyWaveReady;
          notifyWaveReady = null;
          notify();
        }
      });
      currentInflight -= 1;
      return new Response(null, { status: 201 });
    });
    const boundedService = new WebPushService({
      store: h.factory.engine.store,
      fetch: boundedMock.fetch,
    });
    for (let i = 0; i < 6; i += 1) {
      const r = makeReceiverKeys();
      await boundedService.subscribe({
        endpoint: `https://fcm.googleapis.com/fcm/send/sub-${i}`,
        keys: { p256dh: r.p256dh, auth: r.authB64 },
      });
    }

    const b1 = boundedService.broadcast({ title: "B1", body: "1", tag: "b1", url: "/", kind: "test" });
    const b2 = boundedService.broadcast({ title: "B2", body: "2", tag: "b2", url: "/", kind: "test" });

    // 12 total deliveries with MAX_PUSH_CONCURRENCY = 4 execute in exactly 3 bounded waves of 4.
    for (let wave = 1; wave <= 3; wave += 1) {
      await waitForWaveFull();
      expect(boundedMock.calls).toHaveLength(wave * MAX_PUSH_CONCURRENCY);
      expect(batchWaiters).toHaveLength(MAX_PUSH_CONCURRENCY);
      for (const release of batchWaiters.splice(0)) release();
    }
    const [res1, res2] = await Promise.all([b1, b2]);
    expect(res1.sent).toBe(6);
    expect(res2.sent).toBe(6);
    expect(maxInflight).toBe(MAX_PUSH_CONCURRENCY);
  });

  it("dispatches encrypted pushes for exact human-held card_opened (with two open cards on the same task), gate_failed, and merged events", async () => {
    const h = await openHarness();
    const dataDir = tempDir("pi-factory-events-push-");
    cleanups.push(async () => {
      await h.close();
      removeDir(h.root);
      removeDir(dataDir);
    });

    const mock = createMockFetch();
    const httpServer = await DaemonHttpServer.start({
      factory: h.factory,
      humanToken: "human-events-token",
      port: 0,
      dataDir,
      pushFetch: mock.fetch,
    });
    cleanups.push(() => httpServer.close());

    const receiver = makeReceiverKeys();
    await httpServer.webPush.subscribe({
      endpoint: "https://fcm.googleapis.com/fcm/send/sub-events",
      keys: { p256dh: receiver.p256dh, auth: receiver.authB64 },
    });

    const store = h.factory.engine.store;
    store.insertProject({
      id: "demo",
      repoPath: h.repo,
      keyPrefix: "T",
      defaultPipelineJson: null,
    });
    store.insertTask({
      key: "T-1",
      projectId: "demo",
      seq: 1,
      title: "Demo task",
      brief: "Do work",
      proofsJson: "[]",
      pipelineJson: "{}",
    });

    // Insert TWO open cards on the same task: first is human-held, second is delegate-held.
    store.insertCard({
      id: "card-human",
      taskKey: "T-1",
      kind: "ask",
      threadId: "thr-worker",
      runId: null,
      itemId: null,
      question: "Should we ship this?",
      options: [{ id: "yes", label: "Yes" }],
      holderKind: "human",
      holderThreadId: null,
    });
    store.insertCard({
      id: "card-delegate",
      taskKey: "T-1",
      kind: "ask",
      threadId: "thr-worker",
      runId: null,
      itemId: null,
      question: "Delegate-only question?",
      options: [{ id: "a", label: "A" }],
      holderKind: "delegate",
      holderThreadId: "thr-delegate",
    });

    // 1. Event for the delegate-held card MUST NOT trigger a push even though a human-held card also exists on T-1.
    h.factory.host.events.emit({
      taskKey: "T-1",
      kind: "card",
      actor: "worker",
      body: "Asked (delegate): Delegate-only question?",
      cardId: "card-delegate",
      at: h.factory.host.now(),
    });
    await httpServer.webPush.flush();
    expect(mock.calls).toHaveLength(0);

    // 2. Event for the earlier human-held card selects THAT exact card (not the last open card).
    h.factory.host.events.emit({
      taskKey: "T-1",
      kind: "card",
      actor: "worker",
      body: "Asked (person): Should we ship this?",
      cardId: "card-human",
      at: h.factory.host.now(),
    });
    await httpServer.webPush.flush();
    expect(mock.calls).toHaveLength(1);
    const cardPayload = JSON.parse(
      decryptWebPushPayloadForTest(mock.calls[0]!.body, receiver).toString("utf8"),
    ) as WebPushNotificationPayload;
    expect(cardPayload).toEqual({
      title: "Needs you: T-1",
      body: "Should we ship this?",
      tag: "card:card-human",
      taskKey: "T-1",
      cardId: "card-human",
      url: "/tasks/T-1",
      kind: "card_opened",
    });

    // 3. `gate_failed` event triggers push.
    h.factory.host.events.emit({
      taskKey: "T-1",
      kind: "gate_failed",
      actor: "factory",
      body: '"npm test" failed in round 1.',
      at: h.factory.host.now(),
    });
    await httpServer.webPush.flush();
    expect(mock.calls).toHaveLength(2);
    const gatePayload = JSON.parse(
      decryptWebPushPayloadForTest(mock.calls[1]!.body, receiver).toString("utf8"),
    ) as WebPushNotificationPayload;
    expect(gatePayload).toEqual({
      title: "Checks/review failed: T-1",
      body: '"npm test" failed in round 1.',
      tag: "gate_failed:T-1",
      taskKey: "T-1",
      url: "/tasks/T-1",
      kind: "gate_failed",
    });

    // 4. `merged` event triggers push.
    h.factory.host.events.emit({
      taskKey: "T-1",
      kind: "merged",
      actor: "factory",
      body: "Merged abc123 into main at def456.",
      at: h.factory.host.now(),
    });
    await httpServer.webPush.flush();
    expect(mock.calls).toHaveLength(3);
    const mergedPayload = JSON.parse(
      decryptWebPushPayloadForTest(mock.calls[2]!.body, receiver).toString("utf8"),
    ) as WebPushNotificationPayload;
    expect(mergedPayload).toEqual({
      title: "Merged: T-1",
      body: "Merged abc123 into main at def456.",
      tag: "merged:T-1",
      taskKey: "T-1",
      url: "/tasks/T-1",
      kind: "merged",
    });
  });
});

describe("Opt-in PI_FACTORY_ALLOWED_ORIGINS and PI_FACTORY_TRUST_PROXY", () => {
  it("parses allowed origins once and rejects malformed entries", () => {
    const parsed = parseAllowedOrigins("https://my-mac.tailnet.ts.net, https://factory.internal:8443");
    expect(parseAllowedOrigins(parsed)).toBe(parsed);
    expect(parsed.origins.has("https://my-mac.tailnet.ts.net")).toBe(true);
    expect(parsed.origins.has("https://factory.internal:8443")).toBe(true);
    expect(parsed.hosts.has("my-mac.tailnet.ts.net")).toBe(true);
    expect(parsed.hosts.has("my-mac.tailnet.ts.net:443")).toBe(true);
    expect(parsed.hosts.has("factory.internal:8443")).toBe(true);
    expect(parsed.wsConnectSrc).toEqual(["wss://my-mac.tailnet.ts.net", "wss://factory.internal:8443"]);

    expect(() => parseAllowedOrigins("ftp://example.com")).toThrow();
    expect(() => parseAllowedOrigins("https://example.com/path")).toThrow();
    expect(() => parseAllowedOrigins("not-a-url")).toThrow();

    expect(parseTrustProxy(undefined)).toBe(false);
    expect(parseTrustProxy("0")).toBe(false);
    expect(parseTrustProxy("1")).toBe(true);
    expect(parseTrustProxy("true")).toBe(true);
  });

  it("enforces allowed VPN Host/Origin, derives HTTPS VAPID subject, sets Secure cookie under trustProxy, and updates CSP connect-src", async () => {
    const h = await openHarness();
    cleanups.push(async () => {
      await h.close();
      removeDir(h.root);
    });

    const token = "human-vpn-token";
    const httpServer = await DaemonHttpServer.start({
      factory: h.factory,
      humanToken: token,
      port: 0,
      allowedOrigins: "https://my-mac.tailnet.ts.net",
      trustProxy: true,
    });
    cleanups.push(() => httpServer.close());

    // Remains bound to 127.0.0.1 and derives the HTTPS origin as the Apple-compatible VAPID subject.
    expect(httpServer.url).toBe(`http://127.0.0.1:${httpServer.port}`);
    expect(httpServer.webPush.getPublicKey().subject).toBe("https://my-mac.tailnet.ts.net");

    // Unknown Host is still rejected.
    const badHost = await rawRequest({
      port: httpServer.port,
      path: "/api/health",
      headers: {
        Host: "evil.example.com",
        Authorization: `Bearer ${token}`,
      },
    });
    expect(badHost.statusCode).toBe(403);

    // Unknown Origin on mutating request is still rejected.
    const badOrigin = await rawRequest({
      port: httpServer.port,
      method: "POST",
      path: "/api/auth/session",
      headers: {
        Host: "my-mac.tailnet.ts.net",
        Origin: "https://evil.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ token }),
    });
    expect(badOrigin.statusCode).toBe(403);

    // Allowed VPN Host + Origin + X-Forwarded-Proto: https succeeds, sets Secure cookie, and includes wss: in CSP.
    const vpnSession = await rawRequest({
      port: httpServer.port,
      method: "POST",
      path: "/api/auth/session",
      headers: {
        Host: "my-mac.tailnet.ts.net",
        Origin: "https://my-mac.tailnet.ts.net",
        "X-Forwarded-Proto": "https",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ token }),
    });
    expect(vpnSession.statusCode).toBe(200);
    const setCookie = String(vpnSession.headers["set-cookie"] ?? "");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Secure");
    expect(vpnSession.headers["content-security-policy"]).toContain("wss://my-mac.tailnet.ts.net");

    // Plain HTTP request (no X-Forwarded-Proto: https) omits Secure.
    const localSession = await rawRequest({
      port: httpServer.port,
      method: "POST",
      path: "/api/auth/session",
      headers: {
        Host: `127.0.0.1:${httpServer.port}`,
        Origin: `http://127.0.0.1:${httpServer.port}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ token }),
    });
    expect(localSession.statusCode).toBe(200);
    const localCookie = String(localSession.headers["set-cookie"] ?? "");
    expect(localCookie).toContain("HttpOnly");
    expect(localCookie).toContain("SameSite=Strict");
    expect(localCookie).not.toContain("Secure");

    // WebSocket upgrade from allowed VPN Host + Origin succeeds.
    const wsKey = randomBytes(16).toString("base64");
    const upgradeResponse = await new Promise<string>((resolvePromise, rejectPromise) => {
      const socket = createConnection({ host: "127.0.0.1", port: httpServer.port });
      let buf = "";
      socket.on("connect", () => {
        socket.write(
          "GET /api/ws HTTP/1.1\r\n" +
            "Host: my-mac.tailnet.ts.net\r\n" +
            "Origin: https://my-mac.tailnet.ts.net\r\n" +
            `Authorization: Bearer ${token}\r\n` +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            `Sec-WebSocket-Key: ${wsKey}\r\n` +
            "Sec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      socket.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes("\r\n\r\n")) {
          socket.destroy();
          resolvePromise(buf);
        }
      });
      socket.on("error", rejectPromise);
    });
    expect(upgradeResponse).toContain("HTTP/1.1 101 Switching Protocols");
    expect(upgradeResponse).toContain("wss://my-mac.tailnet.ts.net");
  });

  it("ignores X-Forwarded-Proto: https when trustProxy is false (default)", async () => {
    const h = await openHarness();
    cleanups.push(async () => {
      await h.close();
      removeDir(h.root);
    });

    const token = "human-default-token";
    const httpServer = await DaemonHttpServer.start({
      factory: h.factory,
      humanToken: token,
      port: 0,
    });
    cleanups.push(() => httpServer.close());

    const res = await rawRequest({
      port: httpServer.port,
      method: "POST",
      path: "/api/auth/session",
      headers: {
        Host: `127.0.0.1:${httpServer.port}`,
        Origin: `http://127.0.0.1:${httpServer.port}`,
        "X-Forwarded-Proto": "https",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ token }),
    });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers["set-cookie"] ?? "");
    expect(cookie).not.toContain("Secure");
    expect(res.headers["content-security-policy"]).toBe(CSP_HEADER);
  });

  it("allows https://localhost in PI_FACTORY_ALLOWED_ORIGINS without failing VAPID subject derivation", async () => {
    const h = await openHarness();
    cleanups.push(async () => {
      await h.close();
      removeDir(h.root);
    });

    const token = "human-localhost-https-token";
    const httpServer = await DaemonHttpServer.start({
      factory: h.factory,
      humanToken: token,
      port: 0,
      allowedOrigins: "https://localhost",
    });
    cleanups.push(() => httpServer.close());

    expect(httpServer.webPush.getPublicKey().subject).toBe(DEFAULT_VAPID_SUBJECT);
    const res = await rawRequest({
      port: httpServer.port,
      path: "/api/health",
      headers: {
        Host: "localhost",
        Authorization: `Bearer ${token}`,
      },
    });
    expect(res.statusCode).toBe(200);
  });
});
