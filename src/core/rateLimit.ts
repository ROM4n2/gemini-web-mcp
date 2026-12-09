export const MAX_BUCKETS = 10_000;

export type Bucket = { tokens: number; updatedAt: number };

export type LimitDecision = { readonly allowed: boolean; readonly retryAfterSec: number; readonly remaining: number };

/**
 * In-process token-bucket limiter (single instance; no Redis needed).
 * `perMinute` is the sustained refill rate, `burst` the bucket size.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly now: () => number = Date.now) {
    const timer = setInterval(() => this.sweep(), 60_000);
    if (typeof timer.unref === 'function') timer.unref();
  }

  take(key: string, perMinute: number, burst = perMinute): LimitDecision {
    if (this.buckets.size > MAX_BUCKETS) this.enforceCap();
    const capacity = Math.max(1, burst);
    const refillPerMs = perMinute / 60_000;
    const t = this.now();
    const bucket = this.buckets.get(key) ?? { tokens: capacity, updatedAt: t };
    const refilled = Math.min(capacity, bucket.tokens + (t - bucket.updatedAt) * refillPerMs);
    if (refilled < 1) {
      const deficit = 1 - refilled;
      const retryAfterSec = Math.max(1, Math.ceil(deficit / refillPerMs / 1000));
      this.buckets.set(key, { tokens: refilled, updatedAt: t });
      return { allowed: false, retryAfterSec, remaining: 0 };
    }
    const tokens = refilled - 1;
    this.buckets.set(key, { tokens, updatedAt: t });
    return { allowed: true, retryAfterSec: 0, remaining: Math.floor(tokens) };
  }

  /** Hard cap: evict the least-recently-used half so a spoofed-IP flood cannot exhaust memory. */
  enforceCap(): void {
    if (this.buckets.size <= MAX_BUCKETS) return;
    const entries = [...this.buckets.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    const drop = Math.floor(entries.length / 2);
    for (let i = 0; i < drop; i += 1) this.buckets.delete(entries[i]![0]);
  }

  /** Drop idle buckets so the map cannot grow unbounded. */
  sweep(maxIdleMs = 10 * 60_000): void {
    const t = this.now();
    for (const [key, bucket] of this.buckets) if (t - bucket.updatedAt > maxIdleMs) this.buckets.delete(key);
  }

  get size(): number {
    return this.buckets.size;
  }
}

export const LIMITS = {
  adminLoginPerMinute: 5,
  adminLoginBurst: 5,
  oauthTokenPerMinute: 10,
  oauthTokenBurst: 5,
  oauthRegisterPerMinute: 5,
  oauthRegisterBurst: 3,
  mcpPerMinute: 120,
  mcpBurst: 40,
} as const;
export type LimitConfig = { [K in keyof typeof LIMITS]: number };