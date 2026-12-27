import { shortHash, toIsoDate } from './util.js';

const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const DESCRIPTIVE_UA = 'EtaSearchHackathon/0.1 (contact: demo@example.com)';

const cache = new Map();
const MAX_CACHE_ENTRIES = 160;
const DEFAULT_TTL_MS = 10 * 60 * 1000;

function cacheGet(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet(key, value, ttlMs = DEFAULT_TTL_MS) {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function userAgentFor(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === 'sec.gov' || host.endsWith('.sec.gov') || host.endsWith('.data.sec.gov')) {
      return DESCRIPTIVE_UA;
    }
    if (host === 'en.wikipedia.org' || host.endsWith('.wikipedia.org')) return DESCRIPTIVE_UA;
    if (host === 'static.case.law') return DESCRIPTIVE_UA;
  } catch {
    // fall through to browser UA
  }
  return BROWSER_UA;
}

export function accountFingerprint(account) {
  if (!account) return 'anon';
  return shortHash(`${account.username ?? ''}|${account.cookie ?? ''}|${account.login_url ?? ''}`);
}

function sameSiteForAccount(url, account) {
  try {
    if (!account?.login_url) return false;
    return new URL(url).hostname.toLowerCase() === new URL(account.login_url).hostname.toLowerCase();
  } catch {
    return false;
  }
}

function accountCookieHeader(url, account) {
  if (!account || !sameSiteForAccount(url, account)) return null;
  if (typeof account.cookie === 'string' && account.cookie.trim()) return account.cookie.trim();
  return null;
}

/**
 * Fetch a URL and return { status, headers, buffer, text, url, contentType }.
 * Redirects are followed; cookies are sent only to the site the account was issued for.
 */
export async function fetchResource(url, options = {}) {
  const {
    account = null,
    timeoutMs = 15000,
    headers: extraHeaders = {},
    method = 'GET',
    body,
    useCache = true,
    ttlMs = DEFAULT_TTL_MS,
    cookieOverride = null,
  } = options;

  const cookie = cookieOverride ?? accountCookieHeader(url, account);
  const cookieTag = cookie ? shortHash(cookie) : 'nocookie';
  const cacheKey = `${method}|${url}|${cookieTag}`;
  if (method === 'GET' && useCache) {
    const hit = cacheGet(cacheKey);
    if (hit) return hit;
  }

  const headers = {
    'User-Agent': userAgentFor(url),
    Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    ...extraHeaders,
  };
  if (cookie) headers.Cookie = cookie;

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const err = new Error('Network request failed');
    err.code = error?.name === 'TimeoutError' ? 'timeout' : 'network';
    throw err;
  }

  let buffer;
  try {
    buffer = Buffer.from(await response.arrayBuffer());
  } catch {
    const err = new Error('Could not read response body');
    err.code = 'network';
    throw err;
  }

  const headerObj = {};
  for (const [key, value] of response.headers.entries()) headerObj[key.toLowerCase()] = value;
  const contentType = headerObj['content-type'] || '';
  const result = {
    status: response.status,
    ok: response.ok,
    headers: headerObj,
    buffer,
    text: contentType.includes('image/') ? '' : buffer.toString('utf8'),
    url: response.url || url,
    contentType,
  };

  if (method === 'GET' && response.ok) cacheSet(cacheKey, result, ttlMs);
  return result;
}

export async function fetchText(url, options = {}) {
  return fetchResource(url, options);
}

export async function fetchJson(url, options = {}) {
  const res = await fetchResource(url, {
    ...options,
    headers: { Accept: 'application/json', ...(options.headers || {}) },
  });
  if (!res.ok) {
    const err = new Error('Source returned an error');
    err.code = res.status === 404 ? 'not_found' : 'blocked';
    throw err;
  }
  try {
    return JSON.parse(res.text);
  } catch {
    const err = new Error('Source returned invalid JSON');
    err.code = 'blocked';
    throw err;
  }
}

/**
 * Log in with the supplied account credentials and return a Cookie header value.
 * Credentials are only ever sent to account.login_url.
 */
export async function loginAccount(account, timeoutMs = 10000) {
  if (!account?.login_url || !account?.username || !account?.password) return null;
  const form = new URLSearchParams({
    username: String(account.username),
    password: String(account.password),
    next: '/',
  });
  let response;
  try {
    response = await fetch(account.login_url, {
      method: 'POST',
      headers: {
        'User-Agent': BROWSER_UA,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      },
      body: form.toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
  const setCookies =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean);
  const pairs = [];
  for (const raw of setCookies) {
    const first = String(raw).split(';')[0]?.trim();
    if (first) pairs.push(first);
  }
  return pairs.length ? pairs.join('; ') : null;
}

export function extractPageDateFromText(text) {
  if (!text) return null;
  const html = String(text);
  const meta =
    html.match(/<meta[^>]+(?:property|name)=["'](?:article:published_time|date|pubdate)["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:article:published_time|date|pubdate)["']/i);
  if (meta) return toIsoDate(meta[1]);
  const time = html.match(/<time[^>]+datetime=["']([^"']+)["']/i);
  if (time) return toIsoDate(time[1]);
  return null;
}
