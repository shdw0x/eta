/**
 * Resilience primitives for outbound provider calls.
 *
 * Third-party search APIs fail in four distinct ways and each needs a different
 * response, so they are classified explicitly rather than lumped into one catch-all:
 *
 *   transient  — 5xx, network reset, timeout, 429. Worth retrying with backoff.
 *   auth       — 401/403. The key is wrong or the account is not activated.
 *                Retrying cannot help and wastes the run, so fail fast.
 *   quota      — 429/402 that will not clear inside this run. Disable the provider.
 *   bad_input  — 400/422. The query itself is unacceptable; retrying is pointless.
 *
 * On top of classification there is a per-provider circuit breaker and token bucket.
 * The goal is that one degraded provider costs one timeout, never a failed /find.
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------ classification */

export class ProviderError extends Error {
  constructor(kind, message, { status = null, retryAfterMs = null, provider = null } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.provider = provider;
    this.retryable = kind === 'transient';
  }
}

function parseRetryAfter(value) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  return null;
}

/** Map an HTTP status to a failure kind. Never guesses: unknown statuses are transient. */
export function classifyStatus(status, { retryAfter = null, body = '' } = {}) {
  if (status === 401 || status === 403) {
    return new ProviderError('auth', `rejected the API key (HTTP ${status})`, { status });
  }
  if (status === 402) {
    return new ProviderError('quota', 'account has no remaining credits (HTTP 402)', { status });
  }
  if (status === 400 || status === 404 || status === 422) {
    return new ProviderError('bad_input', `rejected the request (HTTP ${status})`, { status });
  }
  if (status === 429) {
    const retryAfterMs = parseRetryAfter(retryAfter);
    // A long Retry-After means the window is exhausted for this run, not a blip.
    const kind = retryAfterMs !== null && retryAfterMs > 60_000 ? 'quota' : 'transient';
    return new ProviderError(kind, 'hit a rate limit (HTTP 429)', { status, retryAfterMs });
  }
  if (/quota|credit|insufficient|exceeded your|upgrade your plan/i.test(body)) {
    return new ProviderError('quota', 'reported an exhausted quota', { status });
  }
  return new ProviderError('transient', `returned HTTP ${status}`, { status });
}

/** Map a thrown fetch error (abort, DNS, reset) to a kind. */
export function classifyThrown(error, { provider = null, timeoutMs = null } = {}) {
  if (error instanceof ProviderError) return error;
  const name = error?.name || '';
  const code = error?.cause?.code || error?.code || '';
  if (name === 'TimeoutError' || name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return new ProviderError('transient', `timed out after ${timeoutMs ?? '?'}ms`, { provider });
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new ProviderError('transient', 'DNS lookup failed', { provider });
  }
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EPIPE') {
    return new ProviderError('transient', 'connection was refused or reset', { provider });
  }
  return new ProviderError('transient', error?.message || 'unknown network failure', { provider });
}

/* ------------------------------------------------------------ backoff + retry */

export function backoffDelay(attempt, { baseMs = 400, capMs = 4000, jitter = 0.25, retryAfterMs = null } = {}) {
  if (retryAfterMs !== null && retryAfterMs > 0) {
    return Math.min(capMs, retryAfterMs);
  }
  const raw = Math.min(capMs, baseMs * 2 ** attempt);
  const spread = raw * jitter;
  return Math.max(0, Math.round(raw - spread + Math.random() * spread * 2));
}

/**
 * Run a fallible provider call with bounded retries.
 *
 * Only `transient` failures are retried. Auth and bad_input return immediately
 * because repeating them cannot change the outcome and burns the run's time budget.
 */
export async function withRetry(fn, { attempts = 2, baseMs = 400, capMs = 4000, onAttemptFailed = null } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt <= attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      const err = error instanceof ProviderError ? error : classifyThrown(error);
      lastError = err;
      if (onAttemptFailed) onAttemptFailed(err, attempt);
      if (!err.retryable || attempt === attempts) throw err;
      await sleep(backoffDelay(attempt, { baseMs, capMs, retryAfterMs: err.retryAfterMs }));
    }
  }
  throw lastError;
}

/* --------------------------------------------------------------- circuit breaker */

const CLOSED = 'closed';
const OPEN = 'open';
const HALF_OPEN = 'half-open';

/**
 * Classic three-state breaker.
 *
 *   closed    — calls flow; consecutive failures past the threshold trip it.
 *   open      — calls are refused instantly for `cooldownMs`; no wasted timeouts.
 *   half-open — one probe is allowed through; success closes, failure re-opens
 *               with a doubled cooldown so a dead provider costs less each round.
 */
export class CircuitBreaker {
  constructor({ threshold = 3, cooldownMs = 30_000, maxCooldownMs = 300_000, name = 'provider' } = {}) {
    this.name = name;
    this.threshold = threshold;
    this.baseCooldownMs = cooldownMs;
    this.maxCooldownMs = maxCooldownMs;
    this.failures = 0;
    this.state = CLOSED;
    this.openedAt = 0;
    this.cooldownMs = cooldownMs;
    this.lastError = null;
    this.probeInFlight = false;
  }

  get isOpen() {
    if (this.state === CLOSED) return false;
    if (this.state === HALF_OPEN) return this.probeInFlight;
    // open: allow a probe once the cooldown has elapsed
    if (Date.now() - this.openedAt >= this.cooldownMs) {
      this.state = HALF_OPEN;
      return false;
    }
    return true;
  }

  canAttempt() {
    if (this.state === CLOSED) return true;
    if (this.state === HALF_OPEN) return !this.probeInFlight;
    if (Date.now() - this.openedAt >= this.cooldownMs) {
      this.state = HALF_OPEN;
      return true;
    }
    return false;
  }

  onSuccess() {
    this.failures = 0;
    this.state = CLOSED;
    this.cooldownMs = this.baseCooldownMs;
    this.lastError = null;
    this.probeInFlight = false;
  }

  onFailure(error) {
    this.lastError = error?.message || 'unknown';
    this.probeInFlight = false;
    this.failures += 1;
    const wasHalfOpen = this.state === HALF_OPEN;
    if (wasHalfOpen || this.failures >= this.threshold) {
      this.state = OPEN;
      this.openedAt = Date.now();
      // First trip waits exactly the configured cooldown. Only a failed half-open
      // probe doubles it, so an outage that persists costs progressively less.
      this.cooldownMs = wasHalfOpen
        ? Math.min(this.maxCooldownMs, this.cooldownMs * 2)
        : this.baseCooldownMs;
    }
  }

  snapshot() {
    const retryInMs = this.state === OPEN ? Math.max(0, this.cooldownMs - (Date.now() - this.openedAt)) : 0;
    return {
      state: this.state,
      failures: this.failures,
      cooldown_ms: this.cooldownMs,
      retry_in_ms: retryInMs,
      last_error: this.lastError,
    };
  }
}

/* ------------------------------------------------------------- token bucket */

/** Proactive limiter so we stay inside a provider's published window. */
export class TokenBucket {
  constructor({ capacity = 10, refillPerSec = 1, name = 'bucket' } = {}) {
    this.name = name;
    this.capacity = capacity;
    this.tokens = capacity;
    this.refillPerSec = refillPerSec;
    this.updatedAt = Date.now();
  }

  refill() {
    const now = Date.now();
    const elapsed = (now - this.updatedAt) / 1000;
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSec);
      this.updatedAt = now;
    }
  }

  tryConsume(cost = 1) {
    this.refill();
    if (this.tokens >= cost) {
      this.tokens -= cost;
      return true;
    }
    return false;
  }

  /** Milliseconds until `cost` tokens are available. */
  waitMs(cost = 1) {
    this.refill();
    if (this.tokens >= cost) return 0;
    return Math.ceil(((cost - this.tokens) / this.refillPerSec) * 1000);
  }
}

/* ------------------------------------------------------------------ registry */

/**
 * Holds per-provider breaker, bucket and counters, and exposes one guarded call.
 *
 * Counters are deliberately cheap and in-memory: this exists to make failures
 * visible on /health and to stop a dead provider being retried 55 times a run.
 */
export class ProviderRegistry {
  constructor() {
    this.providers = new Map();
  }

  register(name, { capacity = 20, refillPerSec = 2, threshold = 3, cooldownMs = 30_000 } = {}) {
    this.providers.set(name, {
      name,
      breaker: new CircuitBreaker({ threshold, cooldownMs, name }),
      bucket: new TokenBucket({ capacity, refillPerSec, name }),
      calls: 0,
      failures: 0,
      successes: 0,
      emptyResults: 0,
      lastLatencyMs: null,
      totalLatencyMs: 0,
      lastKind: null,
    });
    return this.providers.get(name);
  }

  get(name) {
    return this.providers.get(name) || this.register(name);
  }

  /**
   * Guarded provider call. Returns `{ ok, value, error }` and never throws, because
   * a single provider's failure must not propagate into /find.
   */
  async call(name, fn, { attempts = 2, timeoutMs = 9000 } = {}) {
    const p = this.get(name);
    if (!p.breaker.canAttempt()) {
      return {
        ok: false,
        value: null,
        error: new ProviderError('circuit_open', `circuit open for ${name}`, { provider: name }),
      };
    }
    if (!p.bucket.tryConsume(1)) {
      const waitMs = p.bucket.waitMs(1);
      return {
        ok: false,
        value: null,
        error: new ProviderError('rate_limited', `local rate limit; retry in ${waitMs}ms`, {
          provider: name,
          retryAfterMs: waitMs,
        }),
      };
    }

    p.calls += 1;
    const started = Date.now();
    try {
      const value = await withRetry(fn, {
        attempts,
        onAttemptFailed: () => {
          p.bucket.tryConsume(0); // keep refill bookkeeping honest
        },
      });
      const latency = Date.now() - started;
      p.successes += 1;
      p.lastLatencyMs = latency;
      p.totalLatencyMs += latency;
      if (Array.isArray(value) && value.length === 0) p.emptyResults += 1;
      p.breaker.onSuccess();
      return { ok: true, value, error: null };
    } catch (error) {
      const err = error instanceof ProviderError ? error : classifyThrown(error, { provider: name, timeoutMs });
      p.failures += 1;
      p.lastKind = err.kind;
      p.lastLatencyMs = Date.now() - started;
      // A wrong key or an exhausted plan will not recover inside a run, so trip now.
      if (err.kind === 'auth' || err.kind === 'quota') {
        p.breaker.state = OPEN;
        p.breaker.openedAt = Date.now();
        p.breaker.lastError = err.message;
        p.breaker.cooldownMs = p.breaker.maxCooldownMs;
      } else {
        p.breaker.onFailure(err);
      }
      return { ok: false, value: null, error: err };
    }
  }

  /** Compact health report; safe to expose because it holds no secrets. */
  health() {
    const out = {};
    for (const [name, p] of this.providers) {
      out[name] = {
        circuit: p.breaker.snapshot(),
        calls: p.calls,
        successes: p.successes,
        failures: p.failures,
        empty: p.emptyResults,
        avg_ms: p.successes ? Math.round(p.totalLatencyMs / p.successes) : null,
        last_kind: p.lastKind,
        configured: Boolean(process.env[`${name.toUpperCase()}_API_KEY`]),
      };
    }
    return out;
  }
}

export const registry = new ProviderRegistry();
