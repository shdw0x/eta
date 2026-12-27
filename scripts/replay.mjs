/**
 * Local replay harness: runs every practice prompt through the same
 * find -> inspect -> open chain the benchmark uses, and dumps what an agent
 * would actually receive. Used to diff behaviour after each change without
 * spending a graded practice run.
 *
 * Usage: node --env-file=.env scripts/replay.mjs [filter]
 */

import fs from 'node:fs';

const BASE = process.env.REPLAY_BASE || 'http://127.0.0.1:8899';
const TASKS_PATH = process.env.TASKS_PATH || '/home/ubuntu/.hermes/cache/scratch/tasks.json';
const tasks = JSON.parse(fs.readFileSync(TASKS_PATH, 'utf8'));
const filter = process.argv[2] || '';

async function post(path, body) {
  const r = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contract: 'agent-search/1', ...body }),
    signal: AbortSignal.timeout(30000),
  });
  const text = await r.text();
  try {
    return { status: r.status, body: JSON.parse(text) };
  } catch {
    return { status: r.status, body: { raw: text.slice(0, 300) } };
  }
}

/** Role the benchmark would pass, derived from the prompt wording. */
function roleFor(prompt) {
  const p = prompt.toLowerCase();
  if (/finance|cost|charge|price|pricing|budget/.test(p)) return 'finance';
  if (/security|isolat|encrypt|keep.*apart/.test(p)) return 'security';
  if (/memory|cpu|engineering|request use/.test(p)) return 'engineering';
  return null;
}

const rows = [];
for (const t of tasks) {
  if (filter && !t.code.toLowerCase().includes(filter.toLowerCase())) continue;
  const rec = { code: t.code, title: t.title, steps: [] };
  try {
    const f = await post('/find', { query: t.prompt, role: roleFor(t.prompt), freshness: null });
    const results = f.body.results || [];
    rec.find = { status: f.status, count: results.length, top: results[0]?.url || null,
                 topTrust: results[0]?.trust ?? null, why: results[0]?.why || null };
    if (!results.length) {
      rec.verdict = 'NO_RESULTS';
      rows.push(rec);
      continue;
    }
    const url = results[0].url;
    const ins = await post('/inspect', { url, query: t.prompt });
    const outline = ins.body.outline || [];
    rec.inspect = { status: ins.status, slices: outline.length,
                    warnings: (ins.body.warnings || []).map((w) => w.code),
                    kinds: [...new Set(outline.map((s) => s.kind))] };
    if (!outline.length) {
      rec.verdict = 'NO_SLICES';
      rows.push(rec);
      continue;
    }
    const slice = outline[0];
    const op = await post('/open', { url, slice_id: slice.slice_id });
    const content = String(op.body.content || '');
    rec.open = { status: op.status, slice: slice.slice_id, kind: op.body.kind,
                 chars: content.length, tokens: Math.ceil(content.length / 4) };
    rec.preview = content.slice(0, 700).replace(/\s+/g, ' ');
    rec.verdict = content.trim() ? 'CONTENT' : 'EMPTY';
  } catch (e) {
    rec.verdict = 'ERROR';
    rec.error = e.message;
  }
  rows.push(rec);
  process.stderr.write(`${rec.code} ${rec.verdict} ${rec.open?.tokens ?? '-'}t\n`);
}

const out = process.env.REPLAY_OUT || '/home/ubuntu/.hermes/cache/scratch/replay.json';
fs.writeFileSync(out, JSON.stringify(rows, null, 1));

const counts = {};
for (const r of rows) counts[r.verdict] = (counts[r.verdict] || 0) + 1;
console.log(JSON.stringify(counts));
const totalTok = rows.reduce((a, r) => a + (r.open?.tokens || 0), 0);
console.log('median tokens', rows.map((r) => r.open?.tokens || 0).sort((a, b) => a - b)[Math.floor(rows.length / 2)]);
console.log('wrote', out);
