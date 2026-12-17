// Shared validation, path canonicalization, and constant-time comparison helpers for pi-factoryd and pi-factory CLI.
import { timingSafeEqual } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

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
