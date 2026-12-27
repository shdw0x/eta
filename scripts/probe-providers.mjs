// Live provider probe. Prints PASS/FAIL + shape, never the key.
const Q = process.argv[2] || "Costco FY2021 10-K total assets August 29 2021";
const T = 20000;

async function probe(name, fn) {
  const t0 = Date.now();
  try {
    const hits = await fn();
    const ms = Date.now() - t0;
    if (!Array.isArray(hits) || hits.length === 0) {
      console.log(`FAIL ${name.padEnd(8)} ${ms}ms -> 0 results`);
      return null;
    }
    const sample = hits[0];
    const okUrl = /^https?:\/\//.test(sample.url || "");
    console.log(
      `PASS ${name.padEnd(8)} ${ms}ms -> ${hits.length} hits, url_ok=${okUrl}`
    );
    console.log(`     #1 ${sample.title?.slice(0, 70)} | ${sample.url}`);
    console.log(`     snippet: ${String(sample.snippet || "").slice(0, 110).replace(/\n/g, " ")}`);
    return hits;
  } catch (e) {
    console.log(`FAIL ${name.padEnd(8)} ${Date.now() - t0}ms -> ${e.message}`);
    return null;
  }
}

const exa = () =>
  probe("exa", async () => {
    const r = await fetch("https://api.exa.ai/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": process.env.EXA_API_KEY },
      body: JSON.stringify({ query: Q, numResults: 5, type: "auto" }),
      signal: AbortSignal.timeout(T),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 120)}`);
    const j = await r.json();
    return (j.results || []).map((x) => ({
      url: x.url, title: x.title,
      snippet: x.text || (Array.isArray(x.highlights) ? x.highlights.join(" ") : ""),
    }));
  });

const serper = () =>
  probe("serper", async () => {
    const r = await fetch("https://google.serper.dev/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-KEY": process.env.SERPER_API_KEY },
      body: JSON.stringify({ q: Q, num: 10 }),
      signal: AbortSignal.timeout(T),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 120)}`);
    const j = await r.json();
    return (j.organic || []).map((x) => ({ url: x.link, title: x.title, snippet: x.snippet }));
  });

const tavily = () =>
  probe("tavily", async () => {
    const r = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: process.env.TAVILY_API_KEY,
        query: Q, max_results: 5, search_depth: "basic", include_answer: false,
      }),
      signal: AbortSignal.timeout(T),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 120)}`);
    const j = await r.json();
    return (j.results || []).map((x) => ({ url: x.url, title: x.title, snippet: x.content }));
  });

const you = () =>
  probe("you", async () => {
    const p = new URLSearchParams({ query: Q, count: "10" });
    const r = await fetch(`https://ydc-index.io/v1/search?${p}`, {
      headers: { Accept: "application/json", "X-API-Key": process.env.YOU_API_KEY },
      signal: AbortSignal.timeout(T),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 120)}`);
    const j = await r.json();
    const web = j.results?.web || j.hits || [];
    return web.map((x) => ({
      url: x.url, title: x.title,
      snippet: Array.isArray(x.snippets) ? x.snippets.join(" ") : x.description || "",
    }));
  });

console.log(`query: ${Q}\n`);
const results = await Promise.all([exa(), serper(), tavily(), you()]);
const passed = results.filter(Boolean).length;
console.log(`\n${passed}/4 providers live`);
