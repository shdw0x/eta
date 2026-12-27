/**
 * Convert live fused search hits into the engine's contract result shape.
 *
 * Live hits carry no trust model of their own, so trust is derived from three
 * signals that are actually observable at this layer:
 *
 *   1. provider agreement — a URL several independent engines returned is more
 *      likely to be the canonical page than one only a single engine surfaced.
 *   2. domain authority  — first-party docs, standards bodies and primary data
 *      sources beat aggregators and content farms for these task classes.
 *   3. rank quality      — earlier positions across engines, normalised by RRF.
 *
 * `why` is written from those same signals rather than restating the snippet, so
 * a caller can see why a link was chosen without re-reading the search results.
 */

import { clip, squash } from './util.js';

/* Domains whose content is the authoritative record for the task classes this
 * engine targets: regulators, standards bodies, primary statistics, first-party
 * vendor documentation, and canonical reference works. */
const PRIMARY_DOMAINS = [
  { re: /(^|\.)sec\.gov$/, score: 0.96, label: 'SEC filing' },
  { re: /(^|\.)case\.law$/, score: 0.94, label: 'court opinion' },
  { re: /(^|\.)rfc-editor\.org$/, score: 0.96, label: 'RFC' },
  { re: /(^|\.)iana\.org$/, score: 0.95, label: 'IANA registry' },
  { re: /(^|\.)peps\.python\.org$/, score: 0.95, label: 'PEP' },
  { re: /(^|\.)docs\.python\.org$/, score: 0.92, label: 'official docs' },
  { re: /(^|\.)djangoproject\.com$/, score: 0.92, label: 'official release notes' },
  { re: /(^|\.)go\.dev$/, score: 0.92, label: 'official announcement' },
  { re: /(^|\.)ruby-lang\.org$/, score: 0.92, label: 'official announcement' },
  { re: /(^|\.)sqlite\.org$/, score: 0.93, label: 'official release log' },
  { re: /(^|\.)postgresql\.org$/, score: 0.92, label: 'official manual' },
  { re: /(^|\.)aclanthology\.org$/, score: 0.93, label: 'proceedings' },
  { re: /(^|\.)census\.gov$/, score: 0.94, label: 'census table' },
  { re: /(^|\.)statcan\.gc\.ca$/, score: 0.94, label: 'statistics table' },
  { re: /(^|\.)olympics\.com$/, score: 0.9, label: 'official results' },
  { re: /(^|\.)fifa\.com$/, score: 0.9, label: 'official results' },
  { re: /(^|\.)nobelprize\.org$/, score: 0.94, label: 'prize record' },
  { re: /(^|\.)wikipedia\.org$/, score: 0.86, label: 'encyclopedia' },
  { re: /(^|\.)docs\.aws\.amazon\.com$/, score: 0.93, label: 'first-party docs' },
  { re: /(^|\.)aws\.amazon\.com$/, score: 0.9, label: 'first-party docs' },
  { re: /(^|\.)cloud\.google\.com$/, score: 0.93, label: 'first-party docs' },
  { re: /(^|\.)developers\.cloudflare\.com$/, score: 0.93, label: 'first-party docs' },
  { re: /(^|\.)developer\.mozilla\.org$/, score: 0.92, label: 'reference docs' },
  { re: /(^|\.)github\.com$/, score: 0.82, label: 'source repository' },
  { re: /(^|\.)nih\.gov$|(^|\.)cdc\.gov$|(^|\.)fda\.gov$/, score: 0.93, label: 'agency record' },
];

/* Signals that a page is a secondary restatement rather than the record itself. */
const DEMOTED = [
  { re: /\b(top|best)\s+\d+\b/, penalty: 0.18, label: 'listicle' },
  { re: /\b(review|vs\.?|alternatives|comparison|buyer'?s guide)\b/, penalty: 0.12, label: 'comparison page' },
  { re: /\b(coupon|discount|deal|promo)\b/, penalty: 0.22, label: 'promotional page' },
  { re: /\b(forum|reddit|quora|stackexchange)\b/, penalty: 0.1, label: 'discussion thread' },
];

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function primaryFor(host) {
  return PRIMARY_DOMAINS.find((d) => d.re.test(host)) || null;
}

/**
 * Score one fused hit. Returns 0..1.
 *
 * Agreement is the largest term because it is the only signal that comes from
 * independent evidence rather than our own assumptions about domains.
 */
export function scoreHit(hit) {
  const host = hostOf(hit.url);
  const primary = primaryFor(host);
  const agreement = Math.min(1, ((hit.providers?.size ?? 1) - 1) / 2); // 1 source 0, 2 -> .5, 3+ -> 1
  const authority = primary ? primary.score : 0.55;

  let score = 0.45 * agreement + 0.4 * authority + 0.15;
  for (const d of DEMOTED) {
    if (d.re.test(`${hit.title} ${host}`)) score -= d.penalty;
  }
  return Math.max(0, Math.min(1, score));
}

/** Explain the ranking in one short sentence, under the 300-char contract limit. */
export function explainHit(hit) {
  const host = hostOf(hit.url);
  const primary = primaryFor(host);
  const names = [...(hit.providers || [])].filter(Boolean);

  const parts = [];
  if (primary) parts.push(`${primary.label} on ${host}`);
  else parts.push(`page on ${host}`);

  if (names.length >= 2) {
    parts.push(`confirmed by ${names.length} engines (${names.join(', ')})`);
  } else if (names.length === 1) {
    parts.push(`returned by ${names[0]}`);
  }

  for (const d of DEMOTED) {
    if (d.re.test(`${hit.title} ${host}`)) parts.push(`downranked as ${d.label}`);
  }

  return clip(parts.join('; '), 300);
}

/**
 * Map fused hits to contract results, preserving fusion order but letting an
 * authoritative first-party page outrank a weakly-agreeing aggregator.
 */
export function toResults(fused, { limit = 10 } = {}) {
  if (!Array.isArray(fused)) return [];
  const scored = fused.map((hit) => ({ hit, score: scoreHit(hit) }));
  scored.sort((a, b) => b.score - a.score || b.hit.rrf - a.hit.rrf);
  return scored.slice(0, limit).map(({ hit, score }) =>
    ({
      url: hit.url,
      title: squash(hit.title || hostOf(hit.url)).slice(0, 500),
      date: hit.date || null,
      trust: Math.round(score * 100) / 100,
      why: explainHit(hit),
    })
  );
}
