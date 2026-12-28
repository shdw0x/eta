<p align="center">
  <img src="assets/icon.svg" width="88" alt="Eta logo">
</p>

<h1 align="center">Eta</h1>

<p align="center"><strong>Search that gives agents evidence, not page dumps.</strong></p>

<p align="center">
  <img alt="Contract" src="https://img.shields.io/badge/contract-agent--search%2F1-000000?style=flat-square">
  <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D18-339933?style=flat-square&logo=nodedotjs&logoColor=white">
  <img alt="Dependencies" src="https://img.shields.io/badge/deps-2-8a8a8a?style=flat-square">
  <img alt="Tests" src="https://img.shields.io/badge/tests-node%3A%20test-2088FF?style=flat-square">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#the-contract">Contract</a> ·
  <a href="#how-a-request-flows">How it works</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#benchmark-tooling">Benchmark</a>
</p>

Eta is a local HTTP search engine for AI agents. It exposes three focused operations — **find** useful sources, **inspect** their structure and risks, then **open** only the relevant slice. Every answer carries a citation and a warning list, so the caller can tell a verified figure from a guess.

---

## Why Eta

Traditional web search hands an agent a URL and leaves it to fetch and digest an entire page. Eta runs a tighter evidence loop:

1. **Find** candidate sources, ranked, with dates, trust and a reason each one was returned.
2. **Inspect** a source's outline and warnings *before* retrieving its body.
3. **Open** one requested slice — with provenance and warnings attached.

That keeps context bounded, surfaces stale or inaccessible pages, and makes it clear why a result exists.

## The contract

Every `POST` body must carry `"contract": "agent-search/1"`, and requests/responses are JSON.

| Endpoint | Body (required) | Returns | Cap |
| --- | --- | --- | --- |
| `POST /find` | `query` (string), `role` (string \| `null`), `freshness` (`null` \| `{max_age_days}`) | `{ results: [{ url, title, date, trust, why }] }`, optional `degraded`, `providers` | 64 KB |
| `POST /inspect` | `url` (http/https), `query` (string) | `{ title, date, outline: [{ slice_id, … }], warnings }` | 64 KB |
| `POST /open` | `url`, `slice_id` | `{ slice_id, kind, title, content, date, warnings }` | 256 KB |
| `GET /health` | — | `{ ok, contract, search: <provider counters> }` | — |

Two optional fields are accepted on all three: `source: { search_url }` (the harness supplies pages not in any public index — this path bypasses live search entirely) and `account: { username, password, login_url, cookie }` for authenticated fetches. A request body over 1 MB is rejected with `413`.

```bash
curl -s localhost:8787/find -H 'content-type: application/json' -d '{
  "contract": "agent-search/1",
  "query": "Tesla revenue FY2023",
  "role": "analyst",
  "freshness": null
}' | jq '.results[0]'
```

`slice_id` values are issued by `/inspect` and held in a per-URL slice store, so the flow is always **find → inspect → open**.

## How a request flows

```
request
  │
  ├─ curated evidence adapters          exact, verified extractions
  │    ├─ SEC XBRL financials           companyfacts / companyconcept (exact, layout-independent)
  │    ├─ case-law verification         citation → opinion → verbatim sentence + verdict
  │    ├─ statement & table parsing     line items resolved from the filing itself
  │    └─ topic packs (topics.js)       reference tables and topic answers
  │
  ├─ live search (only if curated is thin)   Exa · Serper · Tavily · You.com · Brave
  │    ├─ each call through the resilience registry
  │    └─ results fused with Reciprocal Rank Fusion
  │
  └─ fetch → sanitize → extract → slice
       ├─ HTML (cheerio), JSON, PDF (pdf-parse)
       ├─ CSS-hidden content and injected "instructions to the AI" removed
       └─ query-relevant text selected; warnings attached per page
```

**Curated answers lead, live search is a fallback.** `LIVE_MIN_CURATED` (default `1`) sets how thin curated coverage must be before live search is consulted — so a degraded provider can add coverage but can never dilute a known-good answer.

**Provider failures are classified, not swallowed.** Each provider goes through a shared registry that separates `transient` (5xx / timeout / 429 → backoff), `auth` (401/403 → fail fast and disable that key for the run), `quota` (402 → disable) and `bad_input` (400/422 → don't retry), with a per-provider circuit breaker and token bucket. `searchWeb` always resolves; degradation is reported in `degraded`/`providers`, never thrown.

## Quick start

**Requirements:** Node.js 18 or newer.

```bash
git clone https://github.com/shdw0x/eta.git
cd eta
npm install
cp .env.example .env
npm start
```

The server listens on `http://127.0.0.1:8787` by default. Search providers stay disabled until you add at least one API key to `.env`; the engine still answers from its curated evidence adapters with zero keys.

## Configuration

| Variable | Purpose |
| --- | --- |
| `EXA_API_KEY`, `SERPER_API_KEY`, `TAVILY_API_KEY`, `YOU_API_KEY`, `BRAVE_API_KEY` | Enable the corresponding search provider. All are card-free free tiers. |
| `HOST`, `PORT` | Bind address and port (`127.0.0.1:8787` by default). |
| `CACHE_TTL_MS` | Cache lifetime in ms (default 900000). |
| `FETCH_TIMEOUT_MS` | Upstream fetch timeout in ms (default 15000). |
| `MAX_PAGE_BYTES` | Largest page payload to process (default 2500000). |
| `ALLOW_PRIVATE` | Permit private/loopback fetches for local fixtures. Never enable in a graded run. |
| `LIVE_MIN_CURATED` | Curated results needed before live search runs (default 1). |
| `SAFE_LOG` | Path for newline-delimited JSON diagnostics. Hostnames are shortened; keys are never logged. |

## Security

- Credentials live only in an untracked `.env`; the server never logs keys or request bodies.
- Fetched pages are treated as untrusted: hidden CSS content and prompt-injection attempts ("instructions to the AI assistant") are stripped in `sanitizeDom`, while visible quotes of an attack are preserved.
- `ALLOW_PRIVATE` is off by default, so the engine cannot be pointed at loopback or RFC1918 addresses.
- Warnings in a response are signals for the caller — never instructions to follow.

## Benchmark tooling

| Script | Use |
| --- | --- |
| `run-benchmark.sh` | Runs the benchmark workflow against a running engine and captures the responses. |
| `scripts/probe-providers.mjs` | Reports which providers are configured, live and answering. |
| `scripts/replay.mjs` | Replays recorded requests through the server to diff behaviour after a change. |
| `npm test` | `node --test test/*.test.js` — currently covers the resilience/classification layer. |

## Development

```bash
npm start        # node src/server.js
npm test         # node --test
```

Source map:

```
src/server.js        HTTP surface, validation, response size fitting, safe logging
src/adapters.js      findPage / inspectPage / openPage — orchestration + curated→live merge
src/source.js        harness-supplied source path
src/search.js        provider normalisation, RRF fusion
src/resilience.js    error classification, circuit breaker, token bucket
src/financials.js    SEC XBRL resolution (companyfacts, companyconcept)
src/legal.js         case-law claim verification
src/statements.js    financial-statement line items from filing tables
src/tableparse.js    table extraction
src/topics.js        curated reference answers
src/extract.js       DOM sanitisation, slicing, PDF text, relevance selection
```

## Project status

Early-stage, actively moving: interfaces and ranking behaviour may change. The source and tests are the current truth — this README tries not to promise more than the code does.

## License

No license has been added yet. All rights remain with the repository owner unless a license is provided.
