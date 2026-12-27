<p align="center">
  <img src="assets/icon.svg" width="88" alt="Eta logo">
</p>

<h1 align="center">Eta</h1>

<p align="center"><strong>Search that gives agents evidence, not page dumps.</strong></p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#api">API</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#development">Development</a>
</p>

Eta is a small HTTP search engine for AI agents. It exposes three focused operations: discover useful sources, inspect their structure and risks, then open only the relevant slice. The goal is to keep retrieval fast, bounded, and easier to verify.

## Why Eta

Traditional web search often gives an agent a URL and leaves it to fetch and digest an entire page. Eta is built around a tighter evidence loop:

1. **Find** candidate sources, ranked with context.
2. **Inspect** a source outline and warnings before retrieving its body.
3. **Open** one requested slice, with provenance and warnings.

This helps reduce oversized context, surface stale or inaccessible pages, and make it clearer why a result was returned.

## Quick start

**Requirements:** Node.js 18 or newer.

```bash
git clone https://github.com/shdw0x/eta.git
cd eta
npm install
cp .env.example .env
npm start
```

The server listens on `http://127.0.0.1:8787` by default. Search providers are disabled until you add one or more API keys to `.env`.

## API

The server provides `find`, `inspect`, and `open` operations. Requests and responses use JSON. Check the implementation in [`src/server.js`](src/server.js) for the current route names and exact schema; this README intentionally avoids promising a contract beyond the code.

Typical agent flow:

```text
find(query, role, freshness)
  → ranked sources with dates, trust context, and fit explanations
inspect(url, query)
  → page outline and warnings, without returning the whole page
open(url, slice_id)
  → requested content slice and its warnings
```

## Configuration

Copy `.env.example` to `.env`. Keep credentials local and never commit `.env`.

| Variable | Purpose |
| --- | --- |
| `EXA_API_KEY`, `SERPER_API_KEY`, `TAVILY_API_KEY`, `YOU_API_KEY`, `BRAVE_API_KEY` | Enable the corresponding search provider when a key is set. |
| `HOST`, `PORT` | Bind address and port (`127.0.0.1:8787` by default). |
| `CACHE_TTL_MS` | Cache lifetime in milliseconds. |
| `FETCH_TIMEOUT_MS` | Upstream fetch timeout in milliseconds. |
| `MAX_PAGE_BYTES` | Maximum page payload to process. |
| `ALLOW_PRIVATE` | Permit private/loopback fetches for local fixtures. Keep disabled for normal use. |
| `SAFE_LOG` | Optional path for newline-delimited JSON diagnostic records. |

## Development

```bash
npm test
```

Run the service locally with `npm start`. The repository also includes `run-benchmark.sh` for the benchmark workflow and `scripts/probe-providers.mjs` for checking configured providers.

## Project status

Eta is an early-stage project. Interfaces and ranking behavior may change as the benchmark implementation develops. See the source and tests for the most accurate current behavior.

## Security

- Store provider keys in an untracked `.env` file.
- Do not enable `ALLOW_PRIVATE` in a public or graded deployment; it allows requests to local/private addresses.
- Treat fetched page content as untrusted input. Warnings are signals for callers and should not be treated as instructions.

## License

No license has been added yet. All rights remain with the repository owner unless a license is provided.
