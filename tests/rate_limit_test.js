'use strict';
// Harness for runtime/rate-limit.js — token bucket pacing.
//
//   node tests/rate_limit_test.js

const assert = require('assert');
const path = require('path');

const { createRateLimiter } = require(path.join(__dirname, '..', 'runtime', 'rate-limit.js'));

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push(`ok   ${name}`);
  } catch (error) {
    checks.push(`FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

check('private burst then refill', () => {
  const limiter = createRateLimiter({ privatePerSecond: 1, groupPerMinute: 20, burst: 3 });
  const t0 = 1_000_000;
  assert.strictEqual(limiter.take('private', t0).ok, true);
  assert.strictEqual(limiter.take('private', t0).ok, true);
  assert.strictEqual(limiter.take('private', t0).ok, true);
  const blocked = limiter.take('private', t0);
  assert.strictEqual(blocked.ok, false);
  assert.strictEqual(blocked.waitMs, 1000);
  // one second later exactly one token is back
  assert.strictEqual(limiter.take('private', t0 + 1000).ok, true);
  assert.strictEqual(limiter.take('private', t0 + 1000).ok, false);
  // partial refill reports the remaining wait
  assert.strictEqual(limiter.take('private', t0 + 1500).waitMs, 500);
});

check('group rate uses a one-minute window', () => {
  const limiter = createRateLimiter({ privatePerSecond: 1, groupPerMinute: 20, burst: 2 });
  const t0 = 0;
  assert.strictEqual(limiter.take('group', t0).ok, true);
  assert.strictEqual(limiter.take('group', t0).ok, true);
  const blocked = limiter.take('group', t0);
  assert.strictEqual(blocked.ok, false);
  assert.strictEqual(blocked.waitMs, 3000); // one token per 3 s at 20/min
  assert.strictEqual(limiter.take('group', t0 + 3000).ok, true);
});

check('private and group buckets are independent', () => {
  const limiter = createRateLimiter({ privatePerSecond: 1, groupPerMinute: 20, burst: 1 });
  assert.strictEqual(limiter.take('private', 0).ok, true);
  assert.strictEqual(limiter.take('private', 0).ok, false);
  assert.strictEqual(limiter.take('group', 0).ok, true);
});

check('0 disables the limit', () => {
  const limiter = createRateLimiter({ privatePerSecond: 0, groupPerMinute: 0, burst: 1 });
  for (let index = 0; index < 10; index += 1) {
    assert.strictEqual(limiter.take('private', 0).ok, true);
    assert.strictEqual(limiter.take('group', 0).ok, true);
  }
  assert.strictEqual(limiter.peek('private', 0).unlimited, true);
});

check('invalid options fall back to defaults', () => {
  const limiter = createRateLimiter({ privatePerSecond: 'x', groupPerMinute: -1, burst: 0 });
  assert.strictEqual(limiter.limits.privatePerSecond, 1);
  assert.strictEqual(limiter.limits.groupPerMinute, 20);
  assert.strictEqual(limiter.limits.burst, 1);
});

check('peek does not consume', () => {
  const limiter = createRateLimiter({ privatePerSecond: 1, burst: 2 });
  const before = limiter.peek('private', 0);
  assert.strictEqual(before.tokens, 2);
  limiter.take('private', 0);
  assert.strictEqual(limiter.peek('private', 0).tokens, 1);
});

check('refund returns a spent token, capped at capacity', () => {
  const limiter = createRateLimiter({ privatePerSecond: 1, burst: 2 });
  limiter.take('private', 0);
  limiter.take('private', 0);
  assert.strictEqual(limiter.peek('private', 0).tokens, 0);
  limiter.refund('private', 0);
  assert.strictEqual(limiter.peek('private', 0).tokens, 1);
  limiter.refund('private', 0);
  limiter.refund('private', 0);
  assert.strictEqual(limiter.peek('private', 0).tokens, 2, 'refund must not exceed burst');
});

check('refund is a no-op for an unlimited kind', () => {
  const limiter = createRateLimiter({ privatePerSecond: 0, burst: 1 });
  assert.strictEqual(limiter.refund('private', 0).ok, true);
  assert.strictEqual(limiter.peek('private', 0).unlimited, true);
});

check('refund of a rate-limited call does not invent capacity', () => {
  const limiter = createRateLimiter({ privatePerSecond: 1, burst: 1 });
  assert.strictEqual(limiter.take('private', 0).ok, true);
  const blocked = limiter.take('private', 0);
  assert.strictEqual(blocked.ok, false);
  // take() on an empty bucket consumed nothing, so a refund must not double it.
  limiter.refund('private', 0);
  assert.strictEqual(limiter.peek('private', 0).tokens, 1);
});

for (const line of checks) console.log(line);
