// Shared validation, path canonicalization, atomic secret persistence, and constant-time comparison helpers for pi-factoryd and pi-factory CLI.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export function writeAtomicSecretFile(filePath: string, content: string): void {
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, filePath);
}

export function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function parseHttpPort(raw: string, source: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${source} value "${raw}": expected an integer between 0 and 65535.`);
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid ${source} value "${raw}": expected an integer between 0 and 65535.`);
  }
  return port;
}

export function canonicalizeDir(dir: string): string {
  const abs = resolve(dir);
  try {
    return existsSync(abs) ? realpathSync(abs) : abs;
  } catch {
    return abs;
  }
}
