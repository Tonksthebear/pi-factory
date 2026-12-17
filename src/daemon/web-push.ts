// Pure-MIT, zero-dependency RFC 8291 (aes128gcm) + RFC 8292 (VAPID) Web Push implementation using only Node built-ins.
import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import { lookup as defaultDnsLookup, type LookupAddress } from "node:dns";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { join } from "node:path";
import { FactoryError } from "../errors.js";
import type { PushSubscriptionRow, Store } from "../store/store.js";
import { writeAtomicSecretFile } from "./utils.js";

/** RFC 2606 reserved fallback subject accepted by APNs, FCM, and Mozilla Autopush when no operator subject is configured. */
export const DEFAULT_VAPID_SUBJECT = "mailto:pi-factory@example.com";
const DEFAULT_VAPID_EXP_SECONDS = 12 * 3600; // 12 hours (RFC 8292 max is 24h)
const DEFAULT_PUSH_TTL_SECONDS = 24 * 3600; // 24 hours
export const MAX_PUSH_CONCURRENCY = 4;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
export const MAX_PUSH_PAYLOAD_BYTES = 3993; // Fits in a single 4096-byte RFC 8188 record after 86B header + 1B delimiter + 16B tag

export interface VapidKeys {
  /** Base64url-encoded 65-byte uncompressed ECDSA P-256 public key (0x04 || X || Y). */
  publicKey: string;
  /** Base64url-encoded 32-byte raw ECDSA P-256 private scalar (d). */
  privateKey: string;
  /** VAPID subject URI (`mailto:...` or `https://...`). */
  subject: string;
}

export interface WebPushNotificationPayload {
  title: string;
  body: string;
  tag: string;
  taskKey?: string;
  cardId?: string;
  url: string;
  kind: "card_opened" | "gate_failed" | "merged" | "test";
}

export interface WebPushDeliveryResult {
  endpoint: string;
  ok: boolean;
  statusCode?: number;
  pruned?: boolean;
  error?: string;
}

export interface WebPushBroadcastResult {
  sent: number;
  failed: number;
  pruned: number;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;
export type DnsLookupAll = (hostname: string) => Promise<readonly LookupAddress[]>;

export interface WebPushServiceOptions {
  store: Store;
  /** Daemon data directory where `vapid.json` (mode 0600) is persisted. If omitted/null, generates ephemeral keys. */
  dataDir?: string | null;
  /** Optional explicit VAPID subject URI (`mailto:...` or `https://...`). Updates existing `vapid.json` without rotating keys. */
  vapidSubject?: string;
  /** Optional injected fetch transport (for deterministic tests; bypasses live network). */
  fetch?: FetchLike;
  /** Optional clock (defaults to `Date.now`). */
  now?: () => number;
  /** Test-only escape hatch allowing non-HTTPS or private/loopback endpoints; requires `fetch` to be injected. */
  allowUnsafeEndpoints?: boolean;
  /** Optional DNS resolver override for the default `node:https` transport (for testing DNS-time SSRF blocking). */
  dnsLookup?: DnsLookupAll;
}

function pad32(buf: Buffer): Buffer {
  if (buf.length === 32) return buf;
  if (buf.length > 32) return buf.subarray(buf.length - 32);
  const out = Buffer.alloc(32, 0);
  buf.copy(out, 32 - buf.length);
  return out;
}

function decodeBase64UrlStrict(value: string, fieldName: string): Buffer {
  if (typeof value !== "string" || value.trim() === "" || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) {
    throw new FactoryError(`Invalid ${fieldName}: expected base64url string.`);
  }
  return Buffer.from(value, "base64url");
}

function p256PublicKeyObject(uncompressed65: Buffer): KeyObject {
  if (uncompressed65.length !== 65 || uncompressed65[0] !== 0x04) {
    throw new FactoryError("Invalid P-256 public key: expected 65-byte uncompressed point.");
  }
  try {
    return createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: uncompressed65.subarray(1, 33).toString("base64url"),
        y: uncompressed65.subarray(33, 65).toString("base64url"),
      },
      format: "jwk",
    });
  } catch {
    throw new FactoryError("Invalid P-256 public key: point is not on the P-256 curve.");
  }
}

function p256PrivateKeyObject(uncompressed65: Buffer, private32: Buffer): KeyObject {
  if (uncompressed65.length !== 65 || uncompressed65[0] !== 0x04) {
    throw new FactoryError("Invalid VAPID public key.");
  }
  if (private32.length !== 32) {
    throw new FactoryError("Invalid VAPID private key.");
  }
  return createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: uncompressed65.subarray(1, 33).toString("base64url"),
      y: uncompressed65.subarray(33, 65).toString("base64url"),
      d: private32.toString("base64url"),
    },
    format: "jwk",
  });
}

/** Return true when `subject` is an eligible RFC 8292 / Apple Push VAPID subject URI. */
export function isValidVapidSubject(subject: string): boolean {
  try {
    validateVapidSubject(subject);
    return true;
  } catch {
    return false;
  }
}

/** Validate a VAPID subject URI (`mailto:` with a valid domain or `https://`). */
export function validateVapidSubject(subject: string): string {
  const trimmed = subject.trim();
  if (trimmed.startsWith("mailto:")) {
    const addr = trimmed.slice("mailto:".length);
    const at = addr.indexOf("@");
    const domain = at > 0 ? addr.slice(at + 1) : "";
    if (at <= 0 || domain === "" || !domain.includes(".") || domain.endsWith(".")) {
      throw new FactoryError(`Invalid VAPID subject "${subject}": mailto: address must include a domain with a dot (for example mailto:ops@example.com).`);
    }
    return trimmed;
  }
  if (trimmed.startsWith("https://")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new FactoryError(`Invalid VAPID subject "${subject}": expected a valid https:// URL.`);
    }
    if (parsed.protocol !== "https:" || parsed.hostname === "" || !parsed.hostname.includes(".")) {
      throw new FactoryError(`Invalid VAPID subject "${subject}": https:// subject must include a full domain.`);
    }
    return trimmed;
  }
  throw new FactoryError(`Invalid VAPID subject "${subject}": expected mailto: or https:// URI.`);
}

/** Generate a fresh ECDSA P-256 VAPID keypair using Node's built-in `node:crypto`. */
export function generateVapidKeys(subject: string = DEFAULT_VAPID_SUBJECT): VapidKeys {
  const validatedSubject = validateVapidSubject(subject);
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" }) as { x: string; y: string; d: string };
  const x = pad32(Buffer.from(jwk.x, "base64url"));
  const y = pad32(Buffer.from(jwk.y, "base64url"));
  const d = pad32(Buffer.from(jwk.d, "base64url"));
  const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y]);
  return {
    publicKey: uncompressed.toString("base64url"),
    privateKey: d.toString("base64url"),
    subject: validatedSubject,
  };
}

/**
 * Load `<dataDir>/vapid.json` or generate and persist it atomically with mode `0600`.
 * When `subjectOverride` is supplied, updates `subject` in place without rotating the existing keypair.
 */
export function loadOrCreateVapidKeys(dataDir: string, subjectOverride?: string): VapidKeys {
  mkdirSync(dataDir, { recursive: true });
  const filePath = join(dataDir, "vapid.json");
  const validatedOverride = subjectOverride === undefined ? undefined : validateVapidSubject(subjectOverride);

  if (existsSync(filePath)) {
    const raw = readFileSync(filePath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new FactoryError(`Corrupt VAPID key file at ${filePath}.`);
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof (parsed as { publicKey?: unknown }).publicKey !== "string" ||
      typeof (parsed as { privateKey?: unknown }).privateKey !== "string" ||
      typeof (parsed as { subject?: unknown }).subject !== "string"
    ) {
      throw new FactoryError(`Invalid VAPID key file at ${filePath}.`);
    }
    const keys = parsed as VapidKeys;
    const pubBytes = decodeBase64UrlStrict(keys.publicKey, "vapid.publicKey");
    const privBytes = decodeBase64UrlStrict(keys.privateKey, "vapid.privateKey");
    p256PrivateKeyObject(pubBytes, privBytes);

    const existingSubject = keys.subject.trim();
    const effectiveSubject =
      validatedOverride ?? (existingSubject === "mailto:pi-factory@localhost" ? DEFAULT_VAPID_SUBJECT : validateVapidSubject(existingSubject));
    const normalized: VapidKeys = {
      publicKey: pubBytes.toString("base64url"),
      privateKey: privBytes.toString("base64url"),
      subject: effectiveSubject,
    };
    if (effectiveSubject !== existingSubject) {
      writeAtomicSecretFile(filePath, `${JSON.stringify(normalized, null, 2)}\n`);
    }
    return normalized;
  }

  const generated = generateVapidKeys(validatedOverride ?? DEFAULT_VAPID_SUBJECT);
  writeAtomicSecretFile(filePath, `${JSON.stringify(generated, null, 2)}\n`);
  return generated;
}

// ── SSRF & subscription validation ────────────────────────────────────────────────────────────────────────────────

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((segment) => Number(segment));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateOrReservedIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase();
  if (ip === "::" || ip === "::1") return true;

  const mappedDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(ip);
  if (mappedDotted !== null) {
    return isPrivateOrReservedIpv4(mappedDotted[1]!);
  }
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (mappedHex !== null) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isPrivateOrReservedIpv4(ipv4);
  }

  const firstSegment = ip.split(":")[0] ?? "";
  if (firstSegment !== "") {
    const first = parseInt(firstSegment, 16);
    if (Number.isNaN(first)) return true;
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 (unique local)
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
    if (first === 0x0000) {
      const segments = ip.split(":").map((s) => parseInt(s || "0", 16));
      if (segments.slice(0, -1).every((n) => n === 0) && (segments[segments.length - 1] === 0 || segments[segments.length - 1] === 1)) {
        return true;
      }
    }
  }
  return false;
}

export function isPrivateOrReservedIp(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPrivateOrReservedIpv4(address);
  if (version === 6) return isPrivateOrReservedIpv6(address);
  return true;
}

function isBlockedHostname(hostname: string): boolean {
  const unbracketed =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const host = unbracketed.toLowerCase().replace(/\.+$/, "");
  if (host === "") return true;

  const ipVersion = isIP(host);
  if (ipVersion === 4) return isPrivateOrReservedIpv4(host);
  if (ipVersion === 6) return isPrivateOrReservedIpv6(host);

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }

  if (!host.includes(".")) return true;
  return false;
}

/** Canonicalize a push endpoint URL so register, test, and delete match the same stored key. */
export function canonicalizePushEndpoint(endpoint: string): string {
  if (typeof endpoint !== "string" || endpoint.trim() === "") {
    throw new FactoryError("Push subscription endpoint must be a non-empty URL.");
  }
  try {
    return new URL(endpoint.trim()).toString();
  } catch {
    throw new FactoryError("Push subscription endpoint is not a valid URL.");
  }
}

/** Validate a Web Push subscription endpoint URL against scheme and SSRF rules. */
export function validatePushEndpoint(
  endpoint: string,
  options: { allowUnsafeEndpoints?: boolean } = {},
): URL {
  const canonical = canonicalizePushEndpoint(endpoint);
  const url = new URL(canonical);
  if (url.username !== "" || url.password !== "") {
    throw new FactoryError("Push subscription endpoint must not contain credentials.");
  }
  if (options.allowUnsafeEndpoints === true) {
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new FactoryError("Push subscription endpoint must use http:// or https://.");
    }
    return url;
  }
  if (url.protocol !== "https:") {
    throw new FactoryError("Push subscription endpoint must use https://.");
  }
  if (isBlockedHostname(url.hostname)) {
    throw new FactoryError("Push subscription endpoint host is not allowed.");
  }
  return url;
}

function decodeSubscriptionKeys(keys: { p256dh: string; auth: string }): {
  uaPublic: Buffer;
  authSecret: Buffer;
  p256dh: string;
  auth: string;
} {
  const uaPublic = decodeBase64UrlStrict(keys.p256dh, "keys.p256dh");
  p256PublicKeyObject(uaPublic);
  const authSecret = decodeBase64UrlStrict(keys.auth, "keys.auth");
  if (authSecret.length !== 16) {
    throw new FactoryError("Invalid keys.auth: expected 16-byte authentication secret.");
  }
  return {
    uaPublic,
    authSecret,
    p256dh: uaPublic.toString("base64url"),
    auth: authSecret.toString("base64url"),
  };
}

/** Validate Web Push `p256dh` (65-byte uncompressed P-256 point) and `auth` (16-byte secret) keys. */
export function validateSubscriptionKeys(keys: { p256dh: string; auth: string }): { p256dh: string; auth: string } {
  const decoded = decodeSubscriptionKeys(keys);
  return { p256dh: decoded.p256dh, auth: decoded.auth };
}

// ── RFC 8292 VAPID JWT ────────────────────────────────────────────────────────────────────────────────────────────

/** Sign an RFC 8292 VAPID JWT (`ES256`, `aud`, `exp`, `sub`). */
export function signVapidJwt(options: {
  endpoint: string;
  vapidKeys: VapidKeys;
  nowMs?: number;
  expSeconds?: number;
}): string {
  const audience = new URL(options.endpoint).origin;
  const exp = Math.floor((options.nowMs ?? Date.now()) / 1000) + (options.expSeconds ?? DEFAULT_VAPID_EXP_SECONDS);
  const headerB64 = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8").toString("base64url");
  const payloadB64 = Buffer.from(
    JSON.stringify({
      aud: audience,
      exp,
      sub: validateVapidSubject(options.vapidKeys.subject),
    }),
    "utf8",
  ).toString("base64url");

  const signingInput = `${headerB64}.${payloadB64}`;
  const pubBytes = decodeBase64UrlStrict(options.vapidKeys.publicKey, "vapid.publicKey");
  const privBytes = decodeBase64UrlStrict(options.vapidKeys.privateKey, "vapid.privateKey");
  const privateKeyObj = p256PrivateKeyObject(pubBytes, privBytes);

  const signature = sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: privateKeyObj,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${signature.toString("base64url")}`;
}

/** Build the RFC 8292 `Authorization: vapid t=<jwt>, k=<publicKey>` header value. */
export function buildVapidAuthorizationHeader(options: {
  endpoint: string;
  vapidKeys: VapidKeys;
  nowMs?: number;
  expSeconds?: number;
}): string {
  const jwt = signVapidJwt(options);
  return `vapid t=${jwt}, k=${options.vapidKeys.publicKey}`;
}

// ── RFC 8291 aes128gcm Payload Encryption ─────────────────────────────────────────────────────────────────────────

const INFO_WEBPUSH_PREFIX = Buffer.from("WebPush: info\0", "utf8");
const INFO_CEK = Buffer.from("Content-Encoding: aes128gcm\0", "utf8");
const INFO_NONCE = Buffer.from("Content-Encoding: nonce\0", "utf8");

function truncateFieldToFitJson(
  build: (candidate: string) => string,
  text: string,
  maxBytes: number,
): string {
  if (Buffer.byteLength(build(text), "utf8") <= maxBytes) return text;
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  let best = "";
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = mid === 0 ? "" : `${chars.slice(0, mid).join("")}…`;
    if (Buffer.byteLength(build(candidate), "utf8") <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/** Serialize a push payload to JSON bounded to `MAX_PUSH_PAYLOAD_BYTES`, preserving `url`, `tag`, `kind`, `taskKey`, `cardId`, and `title`. */
export function serializeBoundedPushPayload(payload: WebPushNotificationPayload): string {
  const direct = JSON.stringify(payload);
  if (Buffer.byteLength(direct, "utf8") <= MAX_PUSH_PAYLOAD_BYTES) {
    return direct;
  }

  const boundedBody = truncateFieldToFitJson(
    (body) => JSON.stringify({ ...payload, body }),
    payload.body,
    MAX_PUSH_PAYLOAD_BYTES,
  );
  const withBoundedBody = { ...payload, body: boundedBody };
  const serialized = JSON.stringify(withBoundedBody);
  if (Buffer.byteLength(serialized, "utf8") <= MAX_PUSH_PAYLOAD_BYTES) {
    return serialized;
  }

  const boundedTitle = truncateFieldToFitJson(
    (title) => JSON.stringify({ ...withBoundedBody, title }),
    withBoundedBody.title,
    MAX_PUSH_PAYLOAD_BYTES,
  );
  return JSON.stringify({ ...withBoundedBody, title: boundedTitle });
}

/** Encrypt a Web Push message body according to RFC 8291 (`aes128gcm` content coding, RFC 8188). */
export function encryptWebPushPayload(
  plaintext: string | Buffer,
  keys: { p256dh: string; auth: string },
  options: { salt?: Buffer; recordSize?: number; ephemeralPrivateKey?: Buffer } = {},
): Buffer {
  const plaintextBuf = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;
  if (plaintextBuf.length > MAX_PUSH_PAYLOAD_BYTES) {
    throw new FactoryError(`Web Push payload exceeds maximum size of ${MAX_PUSH_PAYLOAD_BYTES} bytes.`);
  }

  const { uaPublic, authSecret } = decodeSubscriptionKeys(keys);

  const salt = options.salt ?? randomBytes(16);
  if (salt.length !== 16) {
    throw new FactoryError("Invalid salt: expected 16 bytes.");
  }

  const ecdh = createECDH("prime256v1");
  if (options.ephemeralPrivateKey !== undefined) {
    ecdh.setPrivateKey(options.ephemeralPrivateKey);
  } else {
    ecdh.generateKeys();
  }
  const asPublic = ecdh.getPublicKey(); // 65 bytes uncompressed (0x04 || X || Y)
  const ecdhSecret = ecdh.computeSecret(uaPublic); // 32 bytes

  // RFC 8291 §3.3: IKM = HKDF(salt=auth_secret, IKM=ecdh_secret, info="WebPush: info\0" || ua_public || as_public, L=32)
  const keyInfo = Buffer.concat([INFO_WEBPUSH_PREFIX, uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));

  // RFC 8291 §3.4 / RFC 8188 §2.2-2.3: derive CEK (16B) and NONCE (12B)
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, INFO_CEK, 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, INFO_NONCE, 12));

  // RFC 8188 §2: final record delimiter 0x02 with no trailing zero padding
  const paddedPlaintext = Buffer.concat([plaintextBuf, Buffer.from([0x02])]);
  const recordSize = options.recordSize ?? Math.max(4096, paddedPlaintext.length + 16 + 1);

  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const encrypted = Buffer.concat([cipher.update(paddedPlaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // RFC 8188 §2.1 header: salt (16) || rs (4 BE) || idlen (1) || keyid (65)
  const header = Buffer.allocUnsafe(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(recordSize, 16);
  header[20] = asPublic.length;
  asPublic.copy(header, 21);

  return Buffer.concat([header, encrypted, authTag]);
}

// ── Connection-time SSRF-checked HTTPS transport (no redirects, drains response body) ─────────────────────────────

function resolveAllDns(hostname: string): Promise<readonly LookupAddress[]> {
  return new Promise((resolvePromise, rejectPromise) => {
    defaultDnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err !== null) {
        rejectPromise(err);
        return;
      }
      resolvePromise(addresses);
    });
  });
}

function raceWithAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("Operation aborted."));
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      rejectPromise(signal.reason ?? new Error("Operation aborted."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(error);
      },
    );
  });
}

async function resolvePublicDns(
  hostname: string,
  dnsLookup: DnsLookupAll,
  signal: AbortSignal,
): Promise<readonly LookupAddress[]> {
  const resolved = await raceWithAbort(dnsLookup(hostname), signal);
  if (resolved.length === 0) {
    throw new FactoryError(`Push endpoint hostname "${hostname}" did not resolve.`);
  }
  for (const entry of resolved) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new FactoryError("Push endpoint resolved to blocked IP address.");
    }
  }
  return resolved;
}

/**
 * Send a single HTTPS POST without following redirects, validating every resolved IP address at connect time
 * so DNS rebinding cannot reach loopback, RFC 1918, CGNAT, link-local, or ULA addresses, and draining the
 * response body under the same abort deadline.
 */
async function postWithSafeHttps(
  url: URL,
  headers: Record<string, string>,
  body: Buffer,
  signal: AbortSignal,
  dnsLookup: DnsLookupAll,
): Promise<{ status: number }> {
  const resolved = await resolvePublicDns(url.hostname, dnsLookup, signal);
  const chosen = resolved[0]!;

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const settleResolve = (value: { status: number }) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolvePromise(value);
    };
    const settleReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      rejectPromise(error);
    };

    const req = httpsRequest(
      {
        protocol: "https:",
        hostname: url.hostname,
        port: url.port === "" ? 443 : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers,
        signal,
        servername: url.hostname,
        lookup: (_host, opts, cb) => {
          if (typeof opts === "object" && opts !== null && opts.all === true) {
            cb(null, [{ address: chosen.address, family: chosen.family }]);
          } else {
            cb(null, chosen.address, chosen.family);
          }
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const onResEnd = () => settleResolve({ status });
        const onResError = (err: Error) => settleReject(err);
        res.once("end", onResEnd);
        res.once("close", onResEnd);
        res.once("error", onResError);
        // Drain response body under the active abort deadline before resolving and releasing the slot.
        res.resume();
      },
    );

    const onAbort = () => {
      req.destroy(signal.reason instanceof Error ? signal.reason : new Error("Push delivery timed out."));
      settleReject(signal.reason ?? new Error("Push delivery timed out."));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", settleReject);
    req.end(body);
  });
}

// ── WebPushService ────────────────────────────────────────────────────────────────────────────────────────────────

export class WebPushService {
  readonly vapidKeys: VapidKeys;
  readonly #store: Store;
  readonly #fetch: FetchLike | undefined;
  readonly #dnsLookup: DnsLookupAll;
  readonly #checkDnsOnSubscribe: boolean;
  readonly #now: () => number;
  readonly #allowUnsafeEndpoints: boolean;
  readonly #inflight = new Set<Promise<void>>();
  #activeDeliveries = 0;
  readonly #slotWaiters: Array<() => void> = [];

  constructor(options: WebPushServiceOptions) {
    if (options.allowUnsafeEndpoints === true && options.fetch === undefined) {
      throw new FactoryError("allowUnsafeEndpoints requires an injected fetch transport.");
    }
    this.#store = options.store;
    this.#fetch = options.fetch;
    this.#dnsLookup = options.dnsLookup ?? resolveAllDns;
    this.#checkDnsOnSubscribe = options.allowUnsafeEndpoints !== true && (options.fetch === undefined || options.dnsLookup !== undefined);
    this.#now = options.now ?? (() => Date.now());
    this.#allowUnsafeEndpoints = options.allowUnsafeEndpoints ?? false;
    this.vapidKeys =
      options.dataDir !== undefined && options.dataDir !== null
        ? loadOrCreateVapidKeys(options.dataDir, options.vapidSubject)
        : generateVapidKeys(options.vapidSubject ?? DEFAULT_VAPID_SUBJECT);
  }

  getPublicKey(): { publicKey: string; subject: string } {
    return {
      publicKey: this.vapidKeys.publicKey,
      subject: this.vapidKeys.subject,
    };
  }

  async subscribe(input: { endpoint: string; keys: { p256dh: string; auth: string }; label?: string }): Promise<PushSubscriptionRow> {
    const url = validatePushEndpoint(input.endpoint, { allowUnsafeEndpoints: this.#allowUnsafeEndpoints });
    const keys = validateSubscriptionKeys(input.keys);
    if (this.#checkDnsOnSubscribe) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("DNS lookup timed out.")), DEFAULT_REQUEST_TIMEOUT_MS);
      timer.unref?.();
      try {
        await resolvePublicDns(url.hostname, this.#dnsLookup, controller.signal);
      } finally {
        clearTimeout(timer);
      }
    }
    const label =
      input.label === undefined
        ? null
        : typeof input.label === "string"
          ? input.label.trim().slice(0, 128) || null
          : null;
    return this.#store.upsertPushSubscription({
      id: randomUUID(),
      endpoint: url.toString(),
      p256dh: keys.p256dh,
      auth: keys.auth,
      label,
    });
  }

  unsubscribe(endpoint: string): boolean {
    const canonical = canonicalizePushEndpoint(endpoint);
    return this.#store.deletePushSubscription(canonical);
  }

  listSubscriptions(): PushSubscriptionRow[] {
    return this.#store.pushSubscriptions();
  }

  async #acquireDeliverySlot(): Promise<void> {
    if (this.#activeDeliveries < MAX_PUSH_CONCURRENCY) {
      this.#activeDeliveries += 1;
      return;
    }
    await new Promise<void>((resolveSlot) => {
      this.#slotWaiters.push(resolveSlot);
    });
  }

  #releaseDeliverySlot(): void {
    const next = this.#slotWaiters.shift();
    if (next !== undefined) {
      next();
      return;
    }
    this.#activeDeliveries -= 1;
  }

  async sendToSubscription(
    sub: PushSubscriptionRow,
    payload: WebPushNotificationPayload,
  ): Promise<WebPushDeliveryResult> {
    const version = { id: sub.id, p256dh: sub.p256dh, auth: sub.auth };

    await this.#acquireDeliverySlot();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Push delivery timed out.")), DEFAULT_REQUEST_TIMEOUT_MS);
    timer.unref?.();

    try {
      // Recheck current subscription version after acquiring the slot so deleted or replaced subscriptions are skipped.
      const current = this.#store.pushSubscriptionByEndpoint(sub.endpoint);
      if (
        current === null ||
        current.id !== version.id ||
        current.p256dh !== version.p256dh ||
        current.auth !== version.auth
      ) {
        return {
          endpoint: sub.endpoint,
          ok: false,
          error: "Push subscription changed before delivery started.",
        };
      }

      let targetUrl: URL;
      try {
        targetUrl = validatePushEndpoint(sub.endpoint, { allowUnsafeEndpoints: this.#allowUnsafeEndpoints });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.#store.recordPushErrorIfMatch(sub.endpoint, version, message);
        return { endpoint: sub.endpoint, ok: false, error: message };
      }

      const serialized = serializeBoundedPushPayload(payload);
      const body = encryptWebPushPayload(serialized, {
        p256dh: sub.p256dh,
        auth: sub.auth,
      });
      const authorization = buildVapidAuthorizationHeader({
        endpoint: targetUrl.toString(),
        vapidKeys: this.vapidKeys,
        nowMs: this.#now(),
      });
      const headers: Record<string, string> = {
        Authorization: authorization,
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        "Content-Length": String(body.length),
        TTL: String(DEFAULT_PUSH_TTL_SECONDS),
        Urgency: "high",
      };

      let status: number;
      if (this.#fetch !== undefined) {
        const response = await this.#fetch(targetUrl.toString(), {
          method: "POST",
          headers,
          body: new Uint8Array(body),
          redirect: "error",
          signal: controller.signal,
        });
        status = response.status;
        if (response.body !== null) {
          try {
            await raceWithAbort(response.body.cancel(), controller.signal);
          } catch {
            // Ignore stream cancellation errors after reading status.
          }
        }
      } else {
        const response = await postWithSafeHttps(targetUrl, headers, body, controller.signal, this.#dnsLookup);
        status = response.status;
      }

      if (status >= 200 && status < 300) {
        this.#store.recordPushSuccessIfMatch(sub.endpoint, version);
        return { endpoint: sub.endpoint, ok: true, statusCode: status };
      }

      if (status === 404 || status === 410) {
        const pruned = this.#store.deletePushSubscriptionIfMatch(sub.endpoint, version);
        return {
          endpoint: sub.endpoint,
          ok: false,
          statusCode: status,
          pruned,
          error: `Push subscription expired (HTTP ${status}).`,
        };
      }

      const errorText = `Push service responded with HTTP ${status}.`;
      this.#store.recordPushErrorIfMatch(sub.endpoint, version, errorText);
      return { endpoint: sub.endpoint, ok: false, statusCode: status, error: errorText };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#store.recordPushErrorIfMatch(sub.endpoint, version, message);
      return { endpoint: sub.endpoint, ok: false, error: message };
    } finally {
      clearTimeout(timer);
      this.#releaseDeliverySlot();
    }
  }

  async broadcast(
    payload: WebPushNotificationPayload,
    options: { endpoint?: string } = {},
  ): Promise<WebPushBroadcastResult> {
    let targets: PushSubscriptionRow[];
    if (options.endpoint !== undefined) {
      const canonical = canonicalizePushEndpoint(options.endpoint);
      const sub = this.#store.pushSubscriptionByEndpoint(canonical);
      if (sub === null) {
        throw new FactoryError("Push subscription not found.");
      }
      targets = [sub];
    } else {
      targets = this.#store.pushSubscriptions();
    }

    if (targets.length === 0) {
      return { sent: 0, failed: 0, pruned: 0 };
    }

    const results = await Promise.all(targets.map((sub) => this.sendToSubscription(sub, payload)));
    let sent = 0;
    let failed = 0;
    let pruned = 0;
    for (const result of results) {
      if (result.ok) {
        sent += 1;
      } else {
        failed += 1;
        if (result.pruned) pruned += 1;
      }
    }
    return { sent, failed, pruned };
  }

  /** Defer broadcast off the caller's stack and track it for graceful flush/shutdown. */
  dispatchNonBlocking(payload: WebPushNotificationPayload): void {
    const task = Promise.resolve()
      .then(() => this.broadcast(payload))
      .then(() => undefined)
      .catch(() => undefined);
    this.#inflight.add(task);
    void task.finally(() => {
      this.#inflight.delete(task);
    });
  }

  /** Wait for all currently in-flight non-blocking push dispatches to settle. */
  async flush(): Promise<void> {
    if (this.#inflight.size === 0) return;
    await Promise.allSettled([...this.#inflight]);
  }
}
