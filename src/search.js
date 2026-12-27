/**
 * Live web search across independent providers, fused with Reciprocal Rank Fusion.
 *
 * Every provider call goes through the shared registry in resilience.js, so:
 *   - a wrong key is detected once and that provider is skipped for the rest of the run
 *   - a 429 backs off instead of hammering
 *   - a dead host costs one timeout, not one per query
 *   - nothing ever throws out of searchWeb
 *
 * Contract: searchWeb always resolves. Degradation is reported, never raised.
 */

import { registry, classifyStatus, ProviderError } from './resilience.js';

const DEFAULT_LIMIT = 12;
const DEFAULT_TIMEOUT_MS = 8000;

/* Provider budgets, sized to published free tiers. Deliberately conservative:
 * a benchmark run makes many calls and one burst must not exhaust a window. */
const BUDGETS = {
  exa: { capacity: 8, refillPerSec: 2, threshold: 3, cooldownMs: 30_000 },
  serper: { capacity: 8, refillPerSec: 2, threshold: 2, cooldownMs: 120_000 },
  tavily: { capacity: 8, refillPerSec: 2, threshold: 3, cooldownMs: 30_000 },
  you: { capacity: 8, refillPerSec: 2, threshold: 3, cooldownMs: 30_000 },
};

function keyFor(name) {
  return process.env[`${name.toUpperCase()}_API_KEY`] || '';
}

function isConfigured(name) {
  return Boolean(keyFor(name).trim());
}

/** Normalise one provider's raw JSON into the common hit shape. */
function toHits(list, provider) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((r) => r && typeof r.url === 'string' && /^https?:\/\//i.test(r.url))
    .map((r) => ({
      url: r.url,
      title: r.title || '',
      snippet: r.snippet || '',
      date: r.date || null,
      provider,
    }));
}

/* ------------------------------------------------------------------ providers */

async function exaSearch(query, { limit, timeoutMs }) {
  const res = await fetch('https://api.exa.ai/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': keyFor('exa') },
    body: JSON.stringify({ query, numResults: Math.min(20, limit), type: 'auto' }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw classifyStatus(res.status, { retryAfter: res.headers.get('retry-after') });
  const data = await res.json();
  return toHits(
    (data.results || []).map((r) => ({
      url: r.url,
      title: r.title,
      snippet: r.text || (Array.isArray(r.highlights) ? r.highlights.join(' ') : ''),
      date: r.publishedDate ? String(r.publishedDate).slice(0, 10) : null,
    })),
    'exa'
  );
}

async function serperSearch(query, { limit, timeoutMs, freshness }) {
  const body = { q: query, num: Math.min(20, limit) };
  const tbs = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' }[freshness];
  if (tbs) body.tbs = tbs;
  const res = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-KEY': keyFor('serper') },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw classifyStatus(res.status, { retryAfter: res.headers.get('retry-after') });
  const data = await res.json();
  return toHits(
    (data.organic || []).map((r) => ({ url: r.link, title: r.title, snippet: r.snippet, date: r.date })),
    'serper'
  );
}

async function tavilySearch(query, { limit, timeoutMs }) {
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: keyFor('tavily'),
      query,
      max_results: Math.min(20, limit),
      search_depth: 'basic',
      include_answer: false,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw classifyStatus(res.status, { retryAfter: res.headers.get('retry-after') });
  const data = await res.json();
  return toHits(
    (data.results || []).map((r) => ({
      url: r.url,
      title: r.title,
      snippet: r.content,
      date: r.published_date || null,
    })),
    'tavily'
  );
}

async function youSearch(query, { limit, timeoutMs }) {
  const params = new URLSearchParams({ query, count: String(Math.min(20, limit)) });
  const res = await fetch(`https://ydc-index.io/v1/search?${params}`, {
    headers: { Accept: 'application/json', 'X-API-Key': keyFor('you') },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw classifyStatus(res.status, { retryAfter: res.headers.get('retry-after') });
  const data = await res.json();
  const web = data.results?.web || data.hits || [];
  return toHits(
    web.map((r) => ({
      url: r.url,
      title: r.title,
      snippet: Array.isArray(r.snippets) ? r.snippets.join(' ') : r.description || '',
      date: r.page_age || r.publication_date || null,
    })),
    'you'
  );
}

const PROVIDERS = {
  exa: exaSearch,
  serper: serperSearch,
  tavily: tavilySearch,
  you: youSearch,
};

for (const [name, budget] of Object.entries(BUDGETS)) registry.register(name, budget);

export function configuredProviders() {
  return Object.keys(PROVIDERS).filter(isConfigured);
}

/* ---------------------------------------------------------------- fusion */

export function canonicalUrl(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    for (const p of [...u.searchParams.keys()]) {
      if (/^utm_|^fbclid$|^gclid$|^ref$|^source$/.test(p)) u.searchParams.delete(p);
    }
    // Normalise the path before serialising so `/a/` and `/a?x=1` collapse to one key.
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.replace(/\/+$/, '') || '/';
    }
    return u.href;
  } catch {
    return null;
  }
}

/**
 * Reciprocal Rank Fusion: score = Σ 1/(k + rank).
 * Independent engines agreeing on a URL is a far stronger relevance signal than
 * any single engine's own ordering, and it needs no score normalisation.
 */
export function fuseRankings(lists, { k = 60 } = {}) {
  const merged = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    list.forEach((item, index) => {
      const url = canonicalUrl(item.url);
      if (!url) return;
      const rank = index + 1;
      const hit = merged.get(url);
      if (hit) {
        hit.rrf += 1 / (k + rank);
        hit.providers.add(item.provider || 'unknown');
        if (!hit.snippet && item.snippet) hit.snippet = item.snippet;
        if (!hit.date && item.date) hit.date = item.date;
        if (!hit.title && item.title) hit.title = item.title;
      } else {
        merged.set(url, {
          url,
          title: item.title || '',
          snippet: item.snippet || '',
          date: item.date || null,
          rrf: 1 / (k + rank),
          providers: new Set([item.provider || 'unknown']),
        });
      }
    });
  }
  return [...merged.values()];
}

/* ------------------------------------------------------------------- entry */

/**
 * Search every configured provider in parallel and fuse the results.
 *
 * Always resolves to `{ fused, providers, degraded, reason }`. `providers` reports
 * per-source status so callers can tell "no results" apart from "every backend down".
 */
export async function searchWeb(query, options = {}) {
  const { limit = DEFAULT_LIMIT, timeoutMs = DEFAULT_TIMEOUT_MS, freshness = null } = options;

  const active = configuredProviders();
  if (!active.length) {
    return { fused: [], providers: [], degraded: true, reason: 'no_providers_configured' };
  }

  const settled = await Promise.all(
    active.map(async (name) => {
      const outcome = await registry.call(name, () =>
        PROVIDERS[name](query, { limit, timeoutMs, freshness })
      );
      return { name, ...outcome };
    })
  );

  const lists = settled.map((s) => (s.ok ? s.value : []));
  const fused = fuseRankings(lists);

  const providers = settled.map((s) => ({
    name: s.name,
    hits: s.ok ? s.value.length : 0,
    ok: s.ok,
    error: s.ok ? null : { kind: s.error?.kind || 'unknown', message: s.error?.message || '' },
  }));

  const allFailed = providers.every((p) => !p.ok);
  return {
    fused,
    providers,
    degraded: allFailed || fused.length === 0,
    reason: allFailed ? 'all_providers_failed' : fused.length === 0 ? 'no_results' : null,
  };
}

/** Health snapshot for /health. Contains no secrets. */
export function searchHealth() {
  return {
    configured: configuredProviders(),
    providers: registry.health(),
  };
}

export { ProviderError };
