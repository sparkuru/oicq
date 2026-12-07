'use strict';
// Token-bucket pacing for outbound messages, configured under bot.rate.
//
//   privatePerSecond : private-chat messages per second (0 disables the limit)
//   groupPerMinute   : group messages per minute (0 disables the limit)
//   burst            : bucket capacity for both kinds
//
// The limiter only answers "may I send now, and if not, how long do I wait".
// It never queues or sleeps: the caller decides whether to wait, drop, or
// report. `now` is injectable so tests do not depend on wall time.

function toNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function createRateLimiter(options = {}) {
  const privatePerSecond = toNumber(options.privatePerSecond, 1);
  const groupPerMinute = toNumber(options.groupPerMinute, 20);
  const burst = Math.max(1, Math.floor(toNumber(options.burst, 3)));
  const buckets = new Map();

  function spec(kind) {
    if (kind === 'group') {
      return { perMs: groupPerMinute / 60000, capacity: burst, unlimited: groupPerMinute === 0 };
    }
    return { perMs: privatePerSecond / 1000, capacity: burst, unlimited: privatePerSecond === 0 };
  }

  function bucketFor(kind, now) {
    const bucket = buckets.get(kind);
    if (bucket) return bucket;
    const created = { tokens: spec(kind).capacity, at: now, kind };
    buckets.set(kind, created);
    return created;
  }

  function refill(bucket, now) {
    const limit = spec(bucket.kind);
    if (limit.unlimited) return;
    const elapsed = Math.max(0, now - bucket.at);
    bucket.tokens = Math.min(limit.capacity, bucket.tokens + elapsed * limit.perMs);
    bucket.at = now;
  }

  function take(kind = 'private', now = Date.now()) {
    const limit = spec(kind);
    if (limit.unlimited) return { ok: true, waitMs: 0, remaining: Infinity, kind };
    const bucket = bucketFor(kind, now);
    refill(bucket, now);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { ok: true, waitMs: 0, remaining: Math.floor(bucket.tokens), kind };
    }
    const waitMs = Math.ceil((1 - bucket.tokens) / limit.perMs);
    return { ok: false, waitMs, remaining: 0, kind };
  }

  // Return one token: a caller that reserved pacing and then failed (window
  // gone, chat not found, composer empty) must not burn the quota. Capped at
  // the bucket capacity, and a no-op when the kind is unlimited.
  function refund(kind = 'private', now = Date.now()) {
    const limit = spec(kind);
    if (limit.unlimited) return { ok: true, kind };
    const bucket = bucketFor(kind, now);
    refill(bucket, now);
    bucket.tokens = Math.min(limit.capacity, bucket.tokens + 1);
    return { ok: true, kind, tokens: bucket.tokens };
  }

  function peek(kind = 'private', now = Date.now()) {
    const limit = spec(kind);
    if (limit.unlimited) return { tokens: Infinity, capacity: Infinity, unlimited: true, kind };
    const bucket = bucketFor(kind, now);
    refill(bucket, now);
    return { tokens: bucket.tokens, capacity: limit.capacity, unlimited: false, kind };
  }

  function reset() {
    buckets.clear();
  }

  return { take, refund, peek, reset, limits: { privatePerSecond, groupPerMinute, burst } };
}

module.exports = { createRateLimiter };
