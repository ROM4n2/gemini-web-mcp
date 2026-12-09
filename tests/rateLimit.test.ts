import { describe, expect, it } from 'vitest';
import { LIMITS, MAX_BUCKETS, RateLimiter } from '../src/core/rateLimit.js';

describe('token bucket limiter', () => {
  it('allows up to the burst then refills over time', () => {
    let t = 0;
    const rl = new RateLimiter(() => t);
    for (let i = 0; i < 5; i += 1) expect(rl.take('ip', 5, 5).allowed).toBe(true);
    const denied = rl.take('ip', 5, 5);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSec).toBeGreaterThanOrEqual(1);
    t += 12_000;
    expect(rl.take('ip', 5, 5).allowed).toBe(true);
  });

  it('isolates keys and sweeps idle buckets', () => {
    let t = 0;
    const rl = new RateLimiter(() => t);
    expect(rl.take('a', 1, 1).allowed).toBe(true);
    expect(rl.take('a', 1, 1).allowed).toBe(false);
    expect(rl.take('b', 1, 1).allowed).toBe(true);
    expect(rl.size).toBe(2);
    t += 11 * 60_000;
    rl.sweep();
    expect(rl.size).toBe(0);
  });

  it('publishes conservative defaults for the login and token endpoints', () => {
    expect(LIMITS.adminLoginPerMinute).toBeLessThanOrEqual(10);
    expect(LIMITS.oauthTokenBurst).toBeLessThanOrEqual(10);
  });
});
it('caps the bucket map under a spoofed-IP flood', () => {
  let t = 0;
  const rl = new RateLimiter(() => t);
  for (let i = 0; i < MAX_BUCKETS + 500; i += 1) {
    t += 1;
    rl.take('ip-' + i, 5, 5);
  }
  expect(rl.size).toBeLessThanOrEqual(MAX_BUCKETS);
});
