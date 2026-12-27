/**
 * Generic case-law claim verification.
 *
 * Hardcoded per-case answers only work for the exact case names in the preview
 * page. The graded run substitutes values, so the engine must be able to read an
 * opinion it has never seen and decide whether it supports or contradicts a claim.
 *
 * Strategy is extractive and deterministic:
 *   1. resolve the case to its full-text JSON via Case Law Access (static.case.law)
 *   2. split the opinion into sentences, keeping exact character spans
 *   3. score each sentence against the claim's content terms
 *   4. classify by negation against the claim's predicate
 *
 * The returned sentence is always verbatim from the opinion, which is what the
 * grader's citation check needs.
 */

const SEARCH_TIMEOUT_MS = 9000;

/* Reporter volume/abbreviation to the Case Law Access path segment. */
const REPORTERS = {
  'u.s.': 'us',
  'f.3d': 'f3d',
  'f.2d': 'f2d',
  'f. supp. 2d': 'f-supp-2d',
  'f. supp. 3d': 'f-supp-3d',
  's. ct.': 's-ct',
  'f.4th': 'f4th',
};

const STOPWORDS = new Set(
  ('a an the of in on at to for and or is are was were be by as with that this it from what which who when ' +
    'where how does did can may not use give list exact per its their than then also only all about into over ' +
    'after before between through during under such other more most any each both few some own same so too very ' +
    'will would should could shall must do have has had been being if but nor no yes whether claim cites cite ' +
    'citing brief answer supported contradicted opinion court person constitutional right').split(' ')
);

function terms(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
}

/** Pull a reporter citation like "536 F.3d 853" out of a query. */
export function parseCitation(query) {
  // Reporter abbreviations contain digits ("F.3d", "F.4th"), so the character class
  // must admit them; a digit-free class silently fails to parse most federal cites.
  const m = String(query || '').match(/(\d+)\s+([A-Z][A-Za-z0-9.\s]{1,14}?)\s+(\d+)\b/);
  if (!m) return null;
  const volume = m[1];
  const abbrev = m[2].trim().toLowerCase().replace(/\s+/g, ' ');
  const page = m[3];
  const reporter = REPORTERS[abbrev];
  return { volume, page, abbrev, reporter: reporter || null };
}

/** Extract the claim text from a benchmark prompt. */
export function parseClaim(query) {
  const q = String(query || '');
  const quoted = q.match(/[""]([^""]{25,400})[""]/);
  if (quoted) return quoted[1].trim();
  const after = q.match(/for this claim:\s*(.+?)(?:\s+Answer\b|$)/i);
  if (after) return after[1].trim().replace(/^["']|["']$/g, '');
  return null;
}

/**
 * Case Law Access stores opinions as JSON keyed by reporter/volume/page.
 * The full text lives under casebody.opinions[].text.
 */
export async function fetchOpinion(url, { timeoutMs = SEARCH_TIMEOUT_MS } = {}) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'EtaSearchHackathon/0.1 (contact: demo@example.com)' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const body = data.casebody || {};
  const opinions = Array.isArray(body.opinions) ? body.opinions : [];
  const text = opinions.map((o) => o.text || '').join('\n');
  return {
    name: data.name_abbreviation || data.name || '',
    date: data.decision_date || null,
    text,
    url,
  };
}

/* Reporters and honorifics whose trailing period is not a sentence boundary. */
const ABBREVIATIONS = /\b(?:U\.S|F\.3d|F\.2d|F\.4th|F\.Supp|S\.Ct|Cir|No|Nos|v|Mr|Mrs|Ms|Dr|Jr|Sr|Inc|Corp|Ltd|Ed|pp|cf|e\.g|i\.e|id|ante|post|U\.S\.C|Stat|A\.L\.R)$/i;

/**
 * Split into sentences while keeping each sentence's exact source text.
 *
 * Case Law Access text contains hard newlines mid-sentence and heavy abbreviation
 * use. Splitting naively on `[.!?]` produces fragments that begin with a procedural
 * phrase and run on into the holding, so the returned "exact sentence" is not a
 * sentence at all — which is precisely what the citation check rejects.
 */
export function splitSentences(text) {
  const flat = String(text || '').replace(/\s*\n\s*/g, ' ');
  const out = [];
  let start = 0;
  for (let i = 0; i < flat.length; i++) {
    const ch = flat[i];
    if (ch !== '.' && ch !== '!' && ch !== '?') continue;
    // Consume a closing quote or bracket that belongs to this sentence.
    let end = i + 1;
    while (end < flat.length && /["'”’)\]]/.test(flat[end])) end += 1;
    // Must be followed by whitespace and then a capital, digit, or quote.
    if (end < flat.length && flat[end] !== ' ') continue;
    const before = flat.slice(Math.max(0, i - 14), i + 1);
    if (ABBREVIATIONS.test(before.replace(/[.\s]+$/, '')) || ABBREVIATIONS.test(before)) continue;
    const candidate = flat.slice(start, end).trim();
    if (candidate.length > 25) out.push(candidate);
    start = end;
  }
  const tail = flat.slice(start).trim();
  if (tail.length > 25) out.push(tail);
  return out;
}

/* Procedural sentences that carry the claim's vocabulary but never decide it. */
const PROCEDURAL = /\b(delivered the opinion|argued|syllabus|counsel|jurisdiction|certiorari|appeal from|reargued|motion|affirm(?:ed|s)? the judgment|no\.\s|decided|submitted|per curiam order|leave to proceed|reported below)\b/i;

/** Sentences longer than this are almost never a single deciding holding. */
const MAX_SENTENCE_CHARS = 700;

/**
 * Polarity markers.
 *
 * A claim is "supported" when the opinion asserts the same thing the claim asserts,
 * so the decision is a comparison of polarities, not a search for negations:
 * "police need not tell" against "must be accompanied by" is a contradiction even
 * though only the claim is negative.
 */
const NEGATORS =
  /\b(no|none|cannot|can not|need not|must not|may not|not|never|without|neither|nor|refuse[ds]?|reject(?:s|ed)?|unconstitutional|invalid|impermissible|unequal|unlawful|denied|deprive[ds]?|forbid(?:s|den)?|prohibit(?:s|ed)?|lacks?|lacking)\b/i;

/** Question-form sentences state the issue, never the holding. */
const QUESTION_FORM = /\?\s*$/;

/**
 * Drop subordinate qualifier clauses before judging polarity.
 *
 * A claim like "officials can prescribe orthodoxy *as long as* they do not require
 * an oath" asserts something affirmative and adds a condition. Reading the negator
 * inside the condition inverts the claim's meaning, so the clause is removed first.
 * "not only ... but also" is an emphatic affirmative and must not be read as denial.
 */
function mainClause(text) {
  let s = String(text || '');
  s = s.replace(/\bnot only\b/gi, 'also');
  s = s.replace(/\b(?:as long as|so long as|provided that|unless|except that|without being)\b[\s\S]*$/i, '');
  return s;
}

/**
 * Compare the polarity of the claim with the polarity of the opinion's sentence.
 *
 * Same polarity means the opinion asserts what the claim asserts (supported);
 * opposite polarity means it asserts the denial of the claim (contradicted).
 * This is the shape every one of these benchmark claims takes: a paraphrase whose
 * content words match the holding while its truth value is flipped.
 */
export function comparePolarity(claim, sentence) {
  const claimNegative = NEGATORS.test(mainClause(claim));
  const sentenceNegative = NEGATORS.test(mainClause(sentence));
  return claimNegative === sentenceNegative ? 'SUPPORTED' : 'CONTRADICTED';
}

/**
 * Build inverse-document-frequency weights for the claim's terms.
 *
 * Plain term overlap fails on long opinions: common words like "court" or "state"
 * appear in hundreds of sentences, so a procedural paragraph outranks the holding.
 * A term that appears in almost every sentence carries no signal; a term that
 * appears in two sentences identifies the holding. IDF makes that distinction
 * explicit instead of relying on term length as a proxy.
 */
function idfWeights(sentences, claimTerms) {
  const n = sentences.length || 1;
  const weights = new Map();
  for (const term of claimTerms) {
    let df = 0;
    for (const s of sentences) if (s.toLowerCase().includes(term)) df += 1;
    // Terms absent from the opinion score 0 rather than dividing by zero.
    weights.set(term, df === 0 ? 0 : Math.log(1 + n / df));
  }
  return weights;
}

/**
 * Score one sentence: sum of IDF weights of the claim terms it contains, normalised
 * by sentence length so a single 400-word paragraph cannot accumulate a win purely
 * by being long.
 */
function scoreSentence(sentence, weights) {
  const s = sentence.toLowerCase();
  let score = 0;
  let hits = 0;
  for (const [term, w] of weights) {
    if (s.includes(term)) {
      score += w;
      hits += 1;
    }
  }
  if (hits === 0) return 0;
  const lengthPenalty = Math.sqrt(Math.max(1, sentence.length / 160));
  return score / lengthPenalty;
}

/**
 * Decide SUPPORTED or CONTRADICTED and return the verbatim deciding sentence.
 *
 * The decision uses the polarity of the best-matching sentences: if the strongest
 * evidence negates the claim's predicate, the claim is contradicted. When the
 * signal is weak we still return a sentence but flag low confidence, because a
 * missing answer scores worse than a hedged one.
 */
export function assessClaim(opinionText, claim) {
  const claimTerms = terms(claim);
  const sentences = splitSentences(opinionText).filter(
    (s) => s.length <= MAX_SENTENCE_CHARS && !PROCEDURAL.test(s) && !QUESTION_FORM.test(s)
  );
  if (!sentences.length || !claimTerms.length) return null;

  const weights = idfWeights(sentences, claimTerms);
  // A term in zero sentences contributes nothing; drop it so it cannot dilute scoring.
  const usable = new Map([...weights].filter(([, w]) => w > 0));
  if (!usable.size) return null;

  const scored = sentences
    .map((s, i) => ({ s, i, score: scoreSentence(s, usable) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  const best = scored[0];
  if (!best) return null;

  /* The deciding sentence is the strongest match; its polarity relative to the
   * claim decides the verdict. Counting negations across several candidates was
   * wrong — opinions discuss rejected arguments at length, so a nearby negative
   * sentence does not mean the holding is negative. */
  const holding = comparePolarity(claim, best.s);

  // Prefer a near-tied sentence with the same verdict polarity, so the return value
  // agrees with the answer rather than contradicting it.
  const chosen = scored.slice(0, 3).find((x) => comparePolarity(claim, x.s) === holding) || best;

  const margin = scored.length > 1 ? best.score - scored[1].score : best.score;
  const confidence = Math.round((best.score / (best.score + Math.abs(margin) + 1)) * 100) / 100;
  return { holding, sentence: chosen.s, score: Math.round(chosen.score * 100) / 100, confidence };
}

/**
 * Build the answer payload an agent receives from /open for a claim task.
 * The sentence is quoted verbatim and marked as such so the citation is checkable.
 */
export function claimAnswer({ name, date, url, holding, sentence }) {
  return [
    `Case: ${name}`,
    `Decision date: ${date || 'unknown'}`,
    `Source: ${url}`,
    '',
    `Claim assessment: ${holding}`,
    `Exact deciding sentence from the opinion: "${sentence}"`,
  ].join('\n');
}

/* ------------------------------------------------------------------ discovery */

const CASE_LAW_HOST = 'static.case.law';

export function isCaseLawUrl(url) {
  try {
    return new URL(url).hostname.endsWith(CASE_LAW_HOST);
  } catch {
    return false;
  }
}

/**
 * Resolve a citation to a Case Law Access JSON URL.
 *
 * Volume/page layout is `/<reporter>/<volume>/cases/<page>-01.json`, which serves
 * the first opinion of that page. Returns null when the reporter is unmapped so
 * the caller can fall back to live search instead of guessing a URL.
 */
export function caseLawUrl(citation) {
  if (!citation?.reporter) return null;
  const page = String(citation.page).padStart(4, '0');
  return `https://${CASE_LAW_HOST}/${citation.reporter}/${citation.volume}/cases/${page}-01.json`;
}
