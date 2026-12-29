import { createHash } from "node:crypto";
import type { z } from "zod";

/**
 * Encodes a cursor payload as canonical base64url JSON.
 */
export function encodeBase64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/**
 * Decodes canonical base64url JSON, returning null on invalid encoding or JSON.
 * Canonical round-trip checking rejects padded or non-standard base64url input.
 */
export function decodeBase64UrlJson(raw: string): unknown | null {
  try {
    const decoded = Buffer.from(raw, "base64url");
    if (decoded.toString("base64url") !== raw) return null;
    return JSON.parse(decoded.toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

/**
 * Deterministic SHA-256 hex fingerprint for binding a pagination cursor to the
 * query's active filter/scope.
 */
export function cursorFingerprint(input: unknown, hexLength?: number): string {
  const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  return hexLength === undefined ? hash : hash.slice(0, hexLength);
}

export type CursorCodec<T> = {
  encode(cursor: T): string;
  decode(raw: string): T | null;
};

/**
 * Creates a canonical base64url JSON cursor codec backed by a Zod schema.
 */
export function createCursorCodec<T>(schema: z.ZodType<T>): CursorCodec<T> {
  return {
    encode(cursor: T): string {
      return encodeBase64UrlJson(cursor);
    },
    decode(raw: string): T | null {
      const parsed = decodeBase64UrlJson(raw);
      if (parsed === null) return null;
      const result = schema.safeParse(parsed);
      return result.success ? result.data : null;
    }
  };
}
