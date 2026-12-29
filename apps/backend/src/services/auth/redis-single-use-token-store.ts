import { createHash, randomBytes } from "node:crypto";

export type SingleUseTokenRedis = {
  set(key: string, value: string, mode: "EX", ttlSeconds: number): Promise<unknown>;
  getdel(key: string): Promise<string | null>;
};

export type ReadableSingleUseTokenRedis = SingleUseTokenRedis & {
  get(key: string): Promise<string | null>;
};

const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function hashOpaqueToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function isOpaqueToken(value: unknown): value is string {
  return typeof value === "string" && OPAQUE_TOKEN_PATTERN.test(value);
}

/**
 * Shared Redis storage for short-lived, single-use opaque auth tokens (32-byte
 * base64url secrets indexed by SHA-256 and consumed atomically via GETDEL).
 */
export class RedisSingleUseTokenStore<T, TRedis extends SingleUseTokenRedis = SingleUseTokenRedis> {
  constructor(
    protected readonly redis: TRedis,
    private readonly prefix: string,
    private readonly defaultTtlSeconds: number
  ) {}

  keyFor(rawToken: string): string {
    return `${this.prefix}:${hashOpaqueToken(rawToken)}`;
  }

  async issue(payload: T, ttlSeconds: number = this.defaultTtlSeconds): Promise<string> {
    const token = randomBytes(32).toString("base64url");
    await this.redis.set(this.keyFor(token), JSON.stringify(payload), "EX", ttlSeconds);
    return token;
  }

  async consume(rawToken: unknown): Promise<T | null> {
    if (!isOpaqueToken(rawToken)) return null;
    return this.parse(await this.redis.getdel(this.keyFor(rawToken)));
  }

  async peek(this: RedisSingleUseTokenStore<T, ReadableSingleUseTokenRedis>, rawToken: unknown): Promise<T | null> {
    if (!isOpaqueToken(rawToken)) return null;
    return this.parse(await this.redis.get(this.keyFor(rawToken)));
  }

  private parse(value: string | null): T | null {
    if (!value) return null;
    try {
      return JSON.parse(value) as T;
    } catch {
      return null;
    }
  }
}
