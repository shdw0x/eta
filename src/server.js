import http from 'node:http';
import fs from 'node:fs';
import { EngineError, findPage, inspectPage, openPage, searchHealth } from './adapters.js';
import { clip, isHttpUrl } from './util.js';

const CONTRACT = 'agent-search/1';
const LIMITS = { '/find': 65536, '/inspect': 65536, '/open': 262144 };
const MAX_REQUEST_BYTES = 1024 * 1024;

function safeLog(entry) {
  const file = process.env.SAFE_LOG;
  if (!file) return;
  try {
    fs.appendFileSync(file, JSON.stringify({ t: Date.now(), ...entry }) + '\n');
  } catch {
    // debug logging must never affect responses
  }
}

function safeUrl(value) {
  try {
    const u = new URL(value);
    return u.hostname.split('-')[0] + '|' + u.pathname + u.search;
  } catch {
    return '';
  }
}

function parsePort() {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      const n = Number(args[i + 1]);
      if (Number.isInteger(n) && n > 0 && n <= 65535) return n;
    }
    const m = args[i].match(/^--port=(\d+)$/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > 0 && n <= 65535) return n;
    }
  }
  const envPort = Number(process.env.PORT || 8787);
  return Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 ? envPort : 8787;
}

function cleanAccount(account) {
  if (!account || typeof account !== 'object' || Array.isArray(account)) return null;
  const out = {};
  for (const key of ['username', 'password', 'login_url', 'cookie']) {
    if (typeof account[key] === 'string') out[key] = account[key];
  }
  if (!out.username && !out.password && !out.login_url && !out.cookie) return null;
  return out;
}

function validateBase(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new EngineError('unsupported', 'Request body must be a JSON object.', 400);
  }
  if (body.contract !== CONTRACT) {
    throw new EngineError('unsupported', `contract must be "${CONTRACT}".`, 400);
  }
  return cleanAccount(body.account);
}

function validateFind(body) {
  const account = validateBase(body);
  if (typeof body.query !== 'string' || !body.query.trim()) {
    throw new EngineError('unsupported', 'query must be a non-empty string.', 400);
  }
  if (!Object.hasOwn(body, 'role') || !(body.role === null || typeof body.role === 'string')) {
    throw new EngineError('unsupported', 'role must be a string or null.', 400);
  }
  if (!Object.hasOwn(body, 'freshness')) {
    throw new EngineError('unsupported', 'freshness is required (null or {max_age_days}).', 400);
  }
  if (body.freshness !== null) {
    if (
      typeof body.freshness !== 'object' ||
      Array.isArray(body.freshness) ||
      !Number.isInteger(body.freshness.max_age_days) ||
      body.freshness.max_age_days <= 0
    ) {
      throw new EngineError('unsupported', 'freshness must be null or {max_age_days: positive integer}.', 400);
    }
  }
  let source = null;
  if (Object.hasOwn(body, 'source') && body.source !== undefined && body.source !== null) {
    if (
      typeof body.source !== 'object' ||
      Array.isArray(body.source) ||
      typeof body.source.search_url !== 'string' ||
      !isHttpUrl(body.source.search_url)
    ) {
      throw new EngineError('unsupported', 'source must be {search_url: HTTP(S) URL}.', 400);
    }
    source = { search_url: body.source.search_url };
  }
  return {
    query: body.query,
    role: body.role,
    freshness: body.freshness,
    source,
    account,
  };
}

function validateInspect(body) {
  const account = validateBase(body);
  if (typeof body.url !== 'string' || !isHttpUrl(body.url)) {
    throw new EngineError('unsupported', 'url must be an HTTP(S) URL.', 400);
  }
  if (typeof body.query !== 'string') {
    throw new EngineError('unsupported', 'query must be a string.', 400);
  }
  return { url: new URL(body.url).href, query: body.query, account };
}

function validateOpen(body) {
  const account = validateBase(body);
  if (typeof body.url !== 'string' || !isHttpUrl(body.url)) {
    throw new EngineError('unsupported', 'url must be an HTTP(S) URL.', 400);
  }
  if (typeof body.slice_id !== 'string' || !body.slice_id || body.slice_id.length > 200) {
    throw new EngineError('unsupported', 'slice_id must be a non-empty string of at most 200 characters.', 400);
  }
  return { url: new URL(body.url).href, sliceId: body.slice_id, account };
}

function jsonBytes(obj) {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

function fitFind(response, maxBytes) {
  while (response.results.length > 1 && jsonBytes(response) > maxBytes) {
    response.results.pop();
  }
  if (jsonBytes(response) > maxBytes) {
    for (const r of response.results) {
      r.why = clip(r.why, 120);
      r.title = String(r.title).slice(0, 120);
    }
  }
  return response;
}

function fitInspect(response, maxBytes) {
  while (response.outline.length > 1 && jsonBytes(response) > maxBytes) {
    response.outline.pop();
  }
  if (jsonBytes(response) > maxBytes) {
    response.warnings = response.warnings.slice(0, 3);
    for (const s of response.outline) {
      s.title = String(s.title).slice(0, 120);
    }
  }
  return response;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) {
        reject(new EngineError('unsupported', 'Request body is too large.', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => reject(new EngineError('internal', 'Could not read request body.', 500)));
  });
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function handleRequest(req, res) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/health') {
    // Provider state is reportable: it holds counters and circuit status, no keys.
    sendJson(res, 200, { ok: true, contract: CONTRACT, search: searchHealth() });
    return;
  }
  if (req.method !== 'POST' || !Object.hasOwn(LIMITS, url.pathname)) {
    sendJson(res, 404, { error: { code: 'not_found', message: 'Unknown endpoint or method.' } });
    return;
  }

  let body;
  try {
    const raw = await readBody(req);
    try {
      body = JSON.parse(raw);
    } catch {
      throw new EngineError('unsupported', 'Request body must be valid JSON.', 400);
    }

    if (url.pathname === '/find') {
      const params = validateFind(body);
      const response = await findPage(
        params.query,
        params.role,
        params.freshness,
        params.source,
        params.account
      );
      const fitted = fitFind(response, LIMITS['/find']);
      safeLog({ path: '/find', query: params.query, role: params.role, hasSource: !!params.source, results: fitted.results.map((r) => ({ url: safeUrl(r.url), title: r.title, date: r.date, why: r.why })) });
      sendJson(res, 200, fitted);
      return;
    }

    if (url.pathname === '/inspect') {
      const params = validateInspect(body);
      const response = await inspectPage(params.url, params.query, params.account);
      const fitted = fitInspect(response, LIMITS['/inspect']);
      safeLog({ path: '/inspect', url: safeUrl(params.url), query: params.query, hasAccount: !!params.account, outline: fitted.outline, warnings: fitted.warnings });
      sendJson(res, 200, fitted);
      return;
    }

    if (url.pathname === '/open') {
      const params = validateOpen(body);
      const response = await openPage(params.url, params.sliceId, params.account);
      if (Buffer.byteLength(response.content, 'utf8') > LIMITS['/open'] - 4096) {
        response.content = Buffer.from(response.content, 'utf8')
          .subarray(0, LIMITS['/open'] - 4096)
          .toString('utf8');
      }
      safeLog({ path: '/open', url: safeUrl(params.url), sliceId: params.sliceId, hasAccount: !!params.account, content: response.content, date: response.date, warnings: response.warnings });
      sendJson(res, 200, response);
      return;
    }
  } catch (error) {
    if (error instanceof EngineError) {
      safeLog({ path: url.pathname, error: error.code, message: error.message });
      sendJson(res, error.status || 400, { error: { code: error.code, message: error.message } });
      return;
    }
    safeLog({ path: url.pathname, error: 'internal', message: String(error?.message || '') });
    sendJson(res, 500, { error: { code: 'internal', message: 'The engine could not complete the request.' } });
  }
}

const port = parsePort();
const server = http.createServer((req, res) => {
  void handleRequest(req, res).catch(() => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: { code: 'internal', message: 'The engine could not complete the request.' } });
    } else {
      res.end();
    }
  });
});

server.requestTimeout = 19000;
server.headersTimeout = 19000;
server.keepAliveTimeout = 20000;

server.listen(port, '127.0.0.1', () => {
  // Intentionally log no request data or credentials.
  console.log(`eta engine listening on http://127.0.0.1:${port}`);
});
