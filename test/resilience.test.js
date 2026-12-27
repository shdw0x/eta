import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CircuitBreaker,
  TokenBucket,
  ProviderRegistry,
  ProviderError,
  classifyStatus,
  classifyThrown,
  backoffDelay,
  withRetry,
} from '../src/resilience.js';
import { fuseRankings, canonicalUrl, searchWeb } from '../src/search.js';

/* ------------------------------------------------------------ classification */

test('classifyStatus separates auth, quota, bad_input and transient', () => {
  assert.equal(classifyStatus(401).kind, 'auth');
  assert.equal(classifyStatus(403).kind, 'auth');
  assert.equal(classifyStatus(402).kind, 'quota');
  assert.equal(classifyStatus(400).kind, 'bad_input');
  assert.equal(classifyStatus(422).kind, 'bad_input');
  assert.equal(classifyStatus(500).kind, 'transient');
  assert.equal(classifyStatus(503).kind, 'transient');
  // Unknown status must be treated as recoverable, not fatal.
  assert.equal(classifyStatus(418).kind, 'transient');
});

test('a short 429 is transient, a long one is treated as an exhausted window', () => {
  const short = classifyStatus(429, { retryAfter: '5' });
  assert.equal(short.kind, 'transient');
  assert.equal(short.retryAfterMs, 5000);
  assert.equal(short.retryable, true);

  const long = classifyStatus(429, { retryAfter: '600' });
  assert.equal(long.kind, 'quota');
  assert.equal(long.retryable, false);
});

test('quota wording in a success-status body is still caught', () => {
  const err = classifyStatus(200, { body: 'You have exceeded your quota for this month' });
  assert.equal(err.kind, 'quota');
});

test('thrown network errors map to transient and stay retryable', () => {
  const timeout = Object.assign(new Error('aborted'), { name: 'TimeoutError' });
  assert.equal(classifyThrown(timeout, { timeoutMs: 8000 }).kind, 'transient');

  const dns = Object.assign(new Error('nope'), { code: 'ENOTFOUND' });
  const err = classifyThrown(dns);
  assert.equal(err.kind, 'transient');
  assert.equal(err.retryable, true);
});

test('classifyThrown passes an existing ProviderError through untouched', () => {
  const original = new ProviderError('auth', 'bad key', { status: 403 });
  assert.equal(classifyThrown(original), original);
});

/* ------------------------------------------------------------------ backoff */

test('backoff grows and honours Retry-After', () => {
  const first = backoffDelay(0, { baseMs: 400, jitter: 0 });
  const second = backoffDelay(1, { baseMs: 400, jitter: 0 });
  const third = backoffDelay(2, { baseMs: 400, jitter: 0 });
  assert.ok(second >= first, 'delay must not shrink between attempts');
  assert.ok(third >= second);

  assert.equal(backoffDelay(0, { retryAfterMs: 1500, capMs: 4000 }), 1500);
  // Retry-After beyond the cap is clamped, never allowed to stall a run.
  assert.equal(backoffDelay(0, { retryAfterMs: 999_999, capMs: 4000 }), 4000);
});

test('withRetry retries transient failures and then succeeds', async () => {
  let calls = 0;
  const value = await withRetry(
    async () => {
      calls += 1;
      if (calls < 3) throw new ProviderError('transient', 'blip');
      return 'ok';
    },
    { attempts: 3, baseMs: 1 }
  );
  assert.equal(value, 'ok');
  assert.equal(calls, 3);
});

test('withRetry never retries an auth failure', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          calls += 1;
          throw new ProviderError('auth', 'bad key');
        },
        { attempts: 3, baseMs: 1 }
      ),
    /bad key/
  );
  assert.equal(calls, 1, 'a wrong key must cost exactly one call');
});

/* ---------------------------------------------------------- circuit breaker */

test('breaker trips after the threshold and refuses calls while open', () => {
  const b = new CircuitBreaker({ threshold: 2, cooldownMs: 50 });
  assert.equal(b.canAttempt(), true);
  b.onFailure(new Error('boom'));
  assert.equal(b.canAttempt(), true, 'one failure is below the threshold');
  b.onFailure(new Error('boom'));
  assert.equal(b.canAttempt(), false, 'breaker must be open now');
  assert.equal(b.state, 'open');
});

test('breaker half-opens after cooldown and closes on success', async () => {
  const b = new CircuitBreaker({ threshold: 1, cooldownMs: 30 });
  b.onFailure(new Error('boom'));
  assert.equal(b.canAttempt(), false);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(b.canAttempt(), true, 'cooldown elapsed so a probe is allowed');
  assert.equal(b.state, 'half-open');
  b.onSuccess();
  assert.equal(b.state, 'closed');
  assert.equal(b.failures, 0);
});

test('breaker cooldown doubles when a half-open probe fails again', () => {
  const b = new CircuitBreaker({ threshold: 1, cooldownMs: 10, maxCooldownMs: 80 });
  b.onFailure(new Error('boom'));
  const first = b.cooldownMs;
  b.state = 'half-open';
  b.onFailure(new Error('still boom'));
  assert.ok(b.cooldownMs > first, 'repeated failure must lengthen the cooldown');
  assert.ok(b.cooldownMs <= 80, 'cooldown must stay capped');
});

/* ------------------------------------------------------------ token bucket */

test('token bucket refills over time and reports wait', async () => {
  const b = new TokenBucket({ capacity: 1, refillPerSec: 20 });
  assert.equal(b.tryConsume(1), true);
  assert.equal(b.tryConsume(1), false);
  assert.ok(b.waitMs(1) > 0);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(b.tryConsume(1), true, 'tokens must come back');
});

/* ---------------------------------------------------------------- registry */

test('registry contains a provider failure instead of throwing', async () => {
  const reg = new ProviderRegistry();
  reg.register('flaky', { threshold: 5 });
  const outcome = await reg.call('flaky', async () => {
    throw new ProviderError('transient', 'down');
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.kind, 'transient');
});

test('registry trips immediately on auth failure and skips later calls', async () => {
  const reg = new ProviderRegistry();
  reg.register('broken', { threshold: 99 }); // high threshold: only auth should trip it
  let attempts = 0;
  const fn = async () => {
    attempts += 1;
    throw new ProviderError('auth', 'bad key', { status: 403 });
  };

  const first = await reg.call('broken', fn);
  assert.equal(first.ok, false);
  assert.equal(attempts, 1, 'auth failure must not be retried internally');

  const second = await reg.call('broken', fn);
  assert.equal(second.ok, false);
  assert.equal(second.error.kind, 'circuit_open');
  assert.equal(attempts, 1, 'the key must not be tried a second time');
});

test('registry reports health without leaking keys', async () => {
  const reg = new ProviderRegistry();
  reg.register('healthy', {});
  await reg.call('healthy', async () => [{ url: 'https://example.com' }]);
  const health = reg.health();
  assert.equal(health.healthy.successes, 1);
  assert.equal(health.healthy.configured, Boolean(process.env.HEALTHY_API_KEY));
  assert.equal(JSON.stringify(health).includes('API_KEY='), false);
});

/* ------------------------------------------------------------------- fusion */

test('canonicalUrl strips tracking params and trailing slashes', () => {
  assert.equal(
    canonicalUrl('https://example.com/a/?utm_source=x&id=7'),
    'https://example.com/a?id=7'
  );
  assert.equal(canonicalUrl('not a url'), null);
});

test('fuseRankings rewards a URL confirmed by several independent engines', () => {
  const lists = [
    [{ url: 'https://a.example/x', title: 'A', provider: 'exa' }],
    [
      { url: 'https://b.example/y', title: 'B', provider: 'tavily' },
      { url: 'https://a.example/x?utm_source=news', title: '', provider: 'you' },
    ],
  ];
  const fused = fuseRankings(lists);
  const top = fused.sort((x, y) => y.rrf - x.rrf)[0];
  assert.equal(top.url, 'https://a.example/x', 'tracking param must not split the same page');
  assert.equal(top.providers.size, 2);
});

test('searchWeb degrades to an explicit reason when nothing is configured', async () => {
  const saved = {};
  for (const k of ['EXA_API_KEY', 'SERPER_API_KEY', 'TAVILY_API_KEY', 'YOU_API_KEY']) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  try {
    const out = await searchWeb('anything');
    assert.deepEqual(out.fused, []);
    assert.equal(out.degraded, true);
    assert.equal(out.reason, 'no_providers_configured');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
