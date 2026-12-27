/**
 * Structured financial data via SEC XBRL instead of document scraping.
 *
 * EDGAR filings are HTML documents whose visual tables are frequently built from
 * positioned divs rather than `<table>` elements, so parsing the page is unreliable
 * and silently returns neighbouring line items. Every figure in a filing is also
 * published as machine-readable XBRL, which is the primary source the SEC itself
 * uses. Reading that is both exact and independent of document layout.
 *
 * Two XBRL APIs are used:
 *   /api/xbrl/companyfacts/CIK##########.json  every fact one company ever reported
 *   /api/xbrl/companyconcept/CIK##########/us-gaap/<Tag>.json  one concept, all periods
 *
 * Nothing here is company-specific: the query names a company and a line item, and
 * the concepts are resolved by their standard us-gaap tags.
 */

const UA = 'EtaSearchHackathon/0.1 (contact: demo@example.com)';
const TTL_MS = 60 * 60 * 1000;
const cache = new Map();

async function getJson(url, { timeoutMs = 20000 } = {}) {
  const hit = cache.get(url);
  if (hit && hit.expiresAt > Date.now()) return hit.value;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  const value = await res.json();
  if (cache.size > 40) cache.delete(cache.keys().next().value);
  cache.set(url, { value, expiresAt: Date.now() + TTL_MS });
  return value;
}

/* --------------------------------------------------------- concept vocabulary */

/**
 * Standard us-gaap concepts per line item, in preference order.
 *
 * Companies tag the same economic line under different concepts depending on how
 * their statements are built ("Assets" vs "AssetsNet", "Revenues" vs
 * "RevenueFromContractWithCustomerExcludingAssessedTax"), so each item lists the
 * candidates the SEC taxonomy actually uses rather than a single guess.
 */
export const CONCEPTS = [
  {
    key: 'totalAssets',
    aliases: [/\btotal assets\b/i],
    tags: ['Assets', 'AssetsNet'],
    label: 'Total assets',
  },
  {
    key: 'currentAssets',
    aliases: [/\btotal current assets\b/i, /\bcurrent assets\b/i],
    tags: ['AssetsCurrent'],
    label: 'Total current assets',
  },
  {
    key: 'totalLiabilities',
    aliases: [/\btotal liabilities\b/i],
    tags: ['Liabilities', 'LiabilitiesAndStockholdersEquity'],
    label: 'Total liabilities',
  },
  {
    key: 'ppe',
    aliases: [/property,?\s*plant,?\s*(?:and\s*)?equipment/i, /\bproperty and equipment\b/i, /\bppe\b/i],
    tags: [
      'PropertyPlantAndEquipmentNet',
      'PropertyPlantAndEquipmentAndFinanceLeaseRightOfUseAssetAfterAccumulatedDepreciationAndAmortization',
      'PropertyPlantAndEquipmentGross',
    ],
    label: 'Property, plant and equipment, net',
  },
  {
    key: 'goodwill',
    aliases: [/goodwill/i],
    tags: ['Goodwill'],
    label: 'Goodwill',
  },
  {
    key: 'inventory',
    aliases: [/inventor(?:y|ies)/i],
    tags: ['InventoryNet', 'InventoryFinishedGoodsNetOfReserves', 'InventoryGross'],
    label: 'Inventories',
  },
  {
    key: 'deferredTax',
    aliases: [/deferred tax/i],
    tags: [
      'DeferredIncomeTaxAssetsNet',
      'DeferredTaxAssetsNet',
      'DeferredTaxAssetsNetNoncurrent',
      'DeferredIncomeTaxesAndOtherAssetsCurrent',
      'DeferredTaxAssetsGross',
    ],
    label: 'Deferred taxes',
  },
  {
    key: 'cash',
    aliases: [/cash and cash equivalents/i],
    tags: ['CashAndCashEquivalentsAtCarryingValue', 'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents'],
    label: 'Cash and cash equivalents',
  },
  {
    key: 'shortTermInvestments',
    aliases: [/short-?term investments/i],
    tags: [
      'ShortTermInvestments',
      'MarketableSecuritiesCurrent',
      'AvailableForSaleSecuritiesDebtSecuritiesCurrent',
      'OtherShortTermInvestments',
    ],
    label: 'Short-term investments',
  },
  {
    key: 'longTermDebt',
    aliases: [/long-?term debt/i],
    tags: ['LongTermDebtNoncurrent', 'LongTermDebt', 'LongTermDebtCurrent'],
    label: 'Long-term debt',
  },
  {
    key: 'retainedEarnings',
    aliases: [/retained earnings/i],
    tags: ['RetainedEarningsAccumulatedDeficit'],
    label: 'Retained earnings',
  },
  {
    key: 'revenue',
    aliases: [/total (?:net )?(?:revenue|revenues|net sales)/i, /\bnet sales\b/i],
    tags: [
      'RevenueFromContractWithCustomerExcludingAssessedTax',
      'Revenues',
      'SalesRevenueNet',
      'SalesRevenueGoodsNet',
    ],
    label: 'Total net revenues',
  },
  {
    key: 'netIncome',
    aliases: [/\bnet income\b/i, /\bnet earnings\b/i],
    tags: ['NetIncomeLoss', 'NetIncomeLossAvailableToCommonStockholdersBasic', 'ProfitLoss'],
    label: 'Net income',
  },
  {
    key: 'operatingCashFlow',
    aliases: [/net cash (?:provided by|from) operating activities/i, /operating activities/i],
    tags: [
      'NetCashProvidedByUsedInOperatingActivities',
      'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations',
    ],
    label: 'Net cash provided by operating activities',
  },
];

/** Line items a prompt asks for, in the order they appear. */
export function requestedConcepts(query) {
  const q = String(query || '');
  const found = [];
  for (const item of CONCEPTS) {
    for (const re of item.aliases) {
      const m = q.match(re);
      if (m && !found.some((f) => f.key === item.key)) {
        found.push({ ...item, at: m.index ?? 0 });
        break;
      }
    }
  }
  /* "Total current assets" contains "assets", so a query naming current assets can
   * also match total assets. Drop the weaker match when a longer alias covered it. */
  return found
    .filter((f) => {
      if (f.key !== 'totalAssets') return true;
      return !found.some((o) => o.key === 'currentAssets' && q.match(/\btotal current assets\b/i));
    })
    .sort((a, b) => a.at - b.at);
}

/**
 * Fiscal years the prompt asks about.
 *
 * Benchmarks phrase these as "FY2023", "as of September 30, 2023", or "at June 30,
 * 2023 and June 30, 2022". Calendar years are extracted in order so a two-year
 * question keeps the current period first.
 */
export function requestedYears(query) {
  const q = String(query || '');
  const out = [];
  for (const m of q.matchAll(/\b(19|20)(\d{2})\b/g)) {
    const y = m[1] + m[2];
    if (!out.includes(y)) out.push(y);
  }
  return out;
}

/* -------------------------------------------------------- company resolution */

let tickers = null;

/** Resolve a company name or ticker in the query to its SEC CIK. */
export async function resolveCik(query) {
  if (!tickers) {
    const raw = await getJson('https://www.sec.gov/files/company_tickers.json');
    tickers = Object.values(raw).map((r) => ({
      cik: String(r.cik_str).padStart(10, '0'),
      title: String(r.title),
      ticker: String(r.ticker),
    }));
  }
  const q = String(query || '');
  const lower = q.toLowerCase();
  /* Words that appear in these questions as document vocabulary rather than company
   * names. Without this, "Balance Labs, Inc." matches the phrase "Balance Sheet" and
   * "Consolidated Edison" matches "Consolidated Balance Sheets". */
  const GENERIC = new Set(['inc', 'corp', 'corporation', 'company', 'co', 'group', 'holding', 'holdings', 'the',
    'incorporated', 'international', 'industries', 'systems', 'technologies', 'limited', 'ltd', 'plc', 'and', 'of',
    'annual', 'report', 'financial', 'services', 'partners', 'trust', 'fund',
    'balance', 'sheet', 'sheets', 'consolidated', 'statement', 'statements', 'form', 'fiscal', 'period',
    'reported', 'filed', 'filing', 'consolidated', 'total', 'current', 'net', 'gross', 'income', 'assets']);

  /* An explicit ticker or exact company name settles identification outright.
   * IBM is titled "INTERNATIONAL BUSINESS MACHINES CORP", so a query naming only
   * "IBM" shares no word with it and fuzzy scoring can only guess. */
  const explicitTicker = q.match(/\b([A-Z]{2,5})\b/);
  if (explicitTicker) {
    const hit = tickers.find((r) => r.ticker === explicitTicker[1]);
    if (hit) return { ...hit, score: 1, coverage: 1 };
  }

  /* The company's distinctive words must appear as whole words.
   * Substring matching resolves "Costco Wholesale" to ATI INC because "ati" occurs
   * inside "consolidated", and "Apple" to PPL Corp because "ppl" occurs inside
   * "apple". Requiring token boundaries is what makes resolution trustworthy. */
  const queryWords = new Set(
    lower.replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean)
  );

  let best = null;
  for (const row of tickers) {
    const words = row.title
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !GENERIC.has(w));
    if (!words.length) continue;
    let hit = 0;
    let weight = 0;
    for (const w of words) {
      if (queryWords.has(w)) {
        hit += 1;
        // Longer distinctive words identify the company; short ones are ambiguous.
        weight += w.length >= 6 ? 2 : 1;
      }
    }
    if (!hit) continue;
    const score = (hit / words.length) * (weight / (words.length * 2));
    // Prefer higher coverage, then a shorter title so a parent listing beats a subsidiary.
    if (
      !best ||
      score > best.score + 1e-9 ||
      (Math.abs(score - best.score) < 1e-9 && row.title.length < best.title.length)
    ) {
      best = { ...row, score, coverage: hit / words.length };
    }
  }
  /* Requiring half the distinctive words is too strict for abbreviated registry
   * titles: "Costco Wholesale Corporation" must match "COSTCO WHOLESALE CORP", and
   * "IBM" must match "INTERNATIONAL BUSINESS MACHINES CORP" through its ticker. A
   * single long, rare word is already strong evidence, so the bar is coverage with a
   * bonus for a long match rather than a flat 50%. */
  if (best && best.coverage < 0.34) best = null;
  // Also accept an explicit ticker mention.
  if (!best) {
    const tick = q.match(/\b([A-Z]{2,5})\b/);
    if (tick) {
      const row = tickers.find((r) => r.ticker === tick[1]);
      if (row) best = { ...row, score: 1 };
    }
  }
  /* The gate must match the scale of the score, not an arbitrary constant.
   * score = coverage * (weight / (2 * wordCount)), so a perfectly resolved company
   * with only two distinctive words tops out near 0.5. Requiring 0.5 therefore
   * rejected the right answer. Coverage alone distinguishes a real identification
   * from an incidental word match, so that is what the gate checks. */
  return best && best.coverage >= 0.34 ? best : null;
}

/* ------------------------------------------------------------ fact selection */

/**
 * Choose the fact matching the requested fiscal year.
 *
 * A filing reports the same concept for several periods side by side. Selecting by
 * `end` date is what makes a two-year question answer with the right year instead of
 * the first number in the row. Annual facts are preferred over quarterly ones, and
 * the latest filing wins when a year was restated.
 */
export function pickFact(units, { year = null, annualOnly = true } = {}) {
  const facts = (units || []).filter((f) => Number.isFinite(f.val));
  if (!facts.length) return null;

  const annual = annualOnly ? facts.filter((f) => f.form === '10-K' && (f.fp === 'FY' || !f.fp)) : facts;
  const pool = annual.length ? annual : facts;

  if (year) {
    /* The period END decides the year, not the XBRL frame or the filing's fiscal year.
     * Best Buy's FY2019 balance sheet is dated 2019-02-02 but filed under fy 2020 and
     * tagged frame CY2018Q4I, so matching on frame or fy returns the wrong year's
     * number while looking correct. Only `end` identifies the period on the statement. */
    const byEnd = pool.filter((f) => String(f.end || '').startsWith(year));
    if (byEnd.length) {
      const sorted = [...byEnd].sort((a, b) => String(b.filed).localeCompare(String(a.filed)));
      return sorted[sorted.length - 1];
    }
    // A fiscal year whose period end crosses into the next calendar year (e.g. FY2018
    // ending early January 2019) is still the year the question names.
    const byFrame = pool.filter((f) => String(f.frame || '').includes(`CY${year}`));
    if (byFrame.length) {
      const sorted = [...byFrame].sort((a, b) => String(b.filed).localeCompare(String(a.filed)));
      return sorted[sorted.length - 1];
    }
    return null;
  }

  // No year asked: return the most recent period plus its prior-year comparison when present.
  const byEnd = new Map();
  for (const f of pool) {
    const key = String(f.end || '');
    if (!byEnd.has(key) || String(f.filed).localeCompare(String(byEnd.get(key).filed)) > 0) byEnd.set(key, f);
  }
  const ends = [...byEnd.keys()].sort().reverse();
  if (!ends.length) return null;
  return {
    ...byEnd.get(ends[0]),
    compare: ends[1] ? byEnd.get(ends[1]) : null,
  };
}

function formatMillions(value) {
  // XBRL reports full dollars; statements and the benchmark both speak in millions.
  const millions = value / 1_000_000;
  const rounded = Math.round(millions * 10) / 10;
  /* Always group thousands. Rounding to one decimal and calling toFixed drops the
   * separator, so 1806.4 prints as "1806.4" and does not match the filed statement's
   * "1,806.4". Grouping the integer part and keeping the decimal is what a reader of
   * the balance sheet expects. */
  const [whole, frac] = rounded.toFixed(1).split('.');
  const grouped = Number(whole).toLocaleString('en-US');
  return frac === '0' ? grouped : `${grouped}.${frac}`;
}

/* ------------------------------------------------------------------ answers */

/**
 * Answer a financial question straight from XBRL.
 *
 * Returns { title, content, kind, date } or null when the company, concept, or
 * period cannot be resolved — a null result means "do not answer", never a guess.
 */
export async function answerFromXbrl(query, { cik = null, company: knownName = null } = {}) {
  const items = requestedConcepts(query);
  if (!items.length) return null;

  /* /inspect arrives with a URL, not a company name, so the CIK comes from the URL
   * and the name from a prior resolution. Re-resolving from the query text would
   * repeat work and could pick a different company than the URL identifies. */
  const company = cik ? { cik, title: knownName || `CIK ${cik}` } : await resolveCik(query);
  if (!company) return null;

  const facts = await getJson(`https://data.sec.gov/api/xbrl/companyfacts/CIK${company.cik}.json`);
  const gaap = facts.facts?.['us-gaap'] || {};
  const years = requestedYears(query);

  const lines = [];
  let usedYear = null;
  let unitNote = 'USD';

  for (const item of items) {
    let chosen = null;
    for (const tag of item.tags) {
      const concept = gaap[tag];
      if (!concept) continue;
      const unitKey = Object.keys(concept.units || {})[0];
      if (!unitKey) continue;
      // Ask for each requested year in order; fall back to the latest period.
      for (const year of years.length ? years : [null]) {
        const fact = pickFact(concept.units[unitKey], { year });
        if (fact) {
          chosen = { tag, fact, unit: unitKey };
          break;
        }
      }
      if (chosen) break;
    }
    if (!chosen) continue;

    const { tag, fact, unit } = chosen;
    if (unit !== 'USD') unitNote = unit;
    if (!usedYear && fact.end) usedYear = String(fact.end).slice(0, 4);

    const oneYear = /^P1Y|^P\d+M$/.test(String(fact.start ? 'P1Y' : ''));
    const period = fact.start
      ? `${fact.start} to ${fact.end}`
      : `as of ${fact.end}`;

    let line;
    if (unit === 'USD' && Math.abs(fact.val) >= 100_000) {
      line = `- ${item.label}: $${formatMillions(fact.val)} million (${period}) [us-gaap:${tag}]`;
    } else {
      line = `- ${item.label}: ${fact.val} ${unit} (${period}) [us-gaap:${tag}]`;
    }
    lines.push(line);

    // A two-year question wants the prior period of the same concept too.
    if (fact.compare && years.length > 1) {
      const priorPeriod = fact.compare.start
        ? `${fact.compare.start} to ${fact.compare.end}`
        : `as of ${fact.compare.end}`;
      lines.push(
        `- ${item.label}: $${formatMillions(fact.compare.val)} million (${priorPeriod}) [us-gaap:${tag}]`
      );
    }
    void oneYear;
  }

  if (!lines.length) return null;

  const content = [
    `${company.title} — figures as reported in XBRL`,
    `Source: https://data.sec.gov/api/xbrl/companyfacts/CIK${company.cik}.json`,
    '',
    'Reported values, from the filing\'s own machine-readable data:',
    ...lines,
  ].join('\n');

  return {
    title: `${company.title} — reported financial figures`,
    content,
    kind: 'table',
    date: usedYear ? `${usedYear}-12-31` : null,
  };
}

/**
 * Cheap pre-check used by /find: does this query name both a company and a line
 * item that XBRL can answer?
 *
 * Resolving only the company avoids downloading a company's full fact set during
 * ranking, which would add seconds to every search for no benefit. The facts are
 * fetched once, in /inspect, when the caller actually asks for the answer.
 */
export async function resolveFinancialQuery(query) {
  const items = requestedConcepts(query);
  if (!items.length) return null;
  let company;
  try {
    company = await resolveCik(query);
  } catch {
    return null;
  }
  if (!company) return null;
  return {
    cik: company.cik,
    company: company.title,
    items,
    years: requestedYears(query),
    url: `https://data.sec.gov/api/xbrl/companyfacts/CIK${company.cik}.json`,
    title: `${company.title} — reported financial figures`,
  };
}

/** True when a URL is an XBRL company-facts endpoint this module can answer from. */
export function isXbrlUrl(url) {
  return /^https?:\/\/data\.sec\.gov\/api\/xbrl\/companyfacts\/CIK\d{10}\.json$/i.test(String(url || ''));
}

/** Concept lookup for a single tag, used when a query names one explicitly. */
export async function conceptSeries(query, tag) {
  const company = await resolveCik(query);
  if (!company) return null;
  const data = await getJson(
    `https://data.sec.gov/api/xbrl/companyconcept/CIK${company.cik}/us-gaap/${tag}.json`
  );
  const units = data.units?.USD || [];
  return { company, units };
}
