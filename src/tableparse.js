/**
 * Generic table extraction for financial statements and reference tables.
 *
 * Curated answers only work for the exact company/year combinations written into
 * the table. The benchmark substitutes values per run, so the engine must be able
 * to read a statement it has never seen and pull the requested line and column.
 *
 * Everything here is deterministic and extractive: no value is ever synthesised,
 * and a lookup that cannot find a confident match returns null so the caller can
 * fall back instead of answering with the wrong number.
 */

import { load } from 'cheerio';

/**
 * Collapse invisible filler and whitespace so labels compare cleanly.
 *
 * EDGAR filings pad cells with zero-width spaces (U+200B) and other format
 * characters for column alignment. Left in place they sit inside the label text, so
 * "Total assets" never equals "Total assets" and every row lookup silently fails.
 * These are layout artifacts, not content, so they are removed rather than escaped.
 */
export function normalizeCell(text) {
  return String(text ?? '')
    .replace(/[\u200b-\u200f\u2028\u2029\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cellTexts($, tr) {
  return $(tr)
    .find('th,td')
    .toArray()
    .map((c) => normalizeCell($(c).text()));
}

/**
 * Expand colspan/rowspan so every logical column holds its own value.
 *
 * Financial statements rely on colspan constantly — a header row will span the
 * current and prior year, and a naive read shifts every number one column left,
 * which silently reports the wrong year's figure.
 */
function expandSpans($, table) {
  const rows = $(table).find('tr').toArray();
  const grid = [];
  const pending = new Map(); // colIndex -> remaining rowspan rows

  rows.forEach((tr, rowIndex) => {
    const out = [];
    let col = 0;
    const cells = $(tr).find('th,td').toArray();

    for (const cell of cells) {
      // Fill any columns still occupied by a rowspan from above.
      while (pending.has(col) && pending.get(col) > 0) {
        out[col] = out[col] ?? '';
        pending.set(col, pending.get(col) - 1);
        col += 1;
      }
      const text = normalizeCell($(cell).text());
      const colspan = Math.min(12, Math.max(1, Number($(cell).attr('colspan')) || 1));
      const rowspan = Math.min(40, Math.max(1, Number($(cell).attr('rowspan')) || 1));
      for (let i = 0; i < colspan; i++) {
        out[col] = text;
        if (rowspan > 1) pending.set(col, rowspan - 1);
        col += 1;
      }
    }
    // Drain trailing rowspans so later rows keep their alignment.
    while (pending.has(col) && pending.get(col) > 0) {
      out[col] = out[col] ?? '';
      pending.set(col, pending.get(col) - 1);
      col += 1;
    }
    grid.push({ rowIndex, cells: out });
  });

  return grid;
}

/** Parse every table on the page into a header row plus body rows. */
export function parseTables(html, { maxTables = 60, maxRows = 400 } = {}) {
  const $ = load(html);
  const tables = [];
  $('table').slice(0, maxTables).each((_, table) => {
    const grid = expandSpans($, table);
    if (grid.length < 2) return;
    // The header is the first row with at least two non-empty cells.
    const headerIdx = grid.findIndex((r) => r.cells.filter(Boolean).length >= 2);
    if (headerIdx < 0) return;
    const headers = grid[headerIdx].cells;
    const rows = grid
      .slice(headerIdx + 1)
      .filter((r) => r.cells.filter(Boolean).length >= 2)
      .slice(0, maxRows);
    if (!rows.length) return;
    tables.push({ headers, rows: rows.map((r) => r.cells) });
  });
  return tables;
}

/* ------------------------------------------------------------------ matching */

const STOP = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'were', 'was', 'are',
  'its', 'about', 'into', 'not', 'per', 'all', 'as', 'of', 'in', 'on', 'at', 'to',
  'by', 'is', 'be', 'an', 'a', 'or',
]);

function tokens(text) {
  return String(text ?? '')
    .toLowerCase()
    .split(/[^a-z0-9$.]+/)
    .filter((w) => w.length >= 2 && !STOP.has(w));
}

/**
 * Score how well a candidate label matches a requested line item.
 *
 * Recall of the requested tokens matters more than precision: statement rows carry
 * extra words ("net", "total", footnotes) that must not block a match, but a row
 * missing a requested word (e.g. "current" in "total assets") must not win.
 */
export function labelScore(label, wanted) {
  const have = new Set(tokens(label));
  const need = new Set(tokens(wanted));
  if (!need.size) return 0;

  let hit = 0;
  for (const t of need) {
    if (have.has(t)) hit += 1;
    else if ([...have].some((h) => h.startsWith(t) || t.startsWith(h))) hit += 0.6;
  }
  const recall = hit / need.size;

  /* Precision matters as much as recall. "Total current assets" contains every word
   * of "total assets", so pure recall scores it a perfect match and a request for
   * total assets silently returns the current-assets subtotal. Every significant word
   * in the row that the request did not ask for is therefore a real penalty — that is
   * what distinguishes a subtotal from the line above it. */
  const extra = [...have].filter((h) => !need.has(h)).length;
  return Math.max(0, recall - 0.15 * Math.min(3, extra));
}

/** True when a cell reads like a financial figure rather than prose. */
export function looksNumeric(cell) {
  const s = String(cell ?? '').replace(/[,$\s]/g, '');
  if (!s) return false;
  return /^\(?-?\d+(?:\.\d+)?\)?$/.test(s);
}

/** Parse a reported figure, keeping parentheses as negatives. */
export function parseNumber(cell) {
  const raw = String(cell ?? '').replace(/[$,\s]/g, '');
  if (!raw) return null;
  const negative = /^\(.*\)$/.test(raw);
  const n = Number(raw.replace(/[()]/g, ''));
  if (!Number.isFinite(n)) return null;
  return negative ? -n : n;
}

/**
 * Locate a column by header keywords.
 *
 * The requested date decides the column, because statements list the current period
 * first and the prior period second; picking the first numeric column would answer
 * with the wrong year on every two-year question.
 */
export function findColumnIndex(headers, { year = null, keywords = [] } = {}) {
  const scored = [];
  headers.forEach((h, i) => {
    const text = String(h ?? '');
    if (!text) return;
    let score = 0;
    if (year && text.includes(String(year))) score += 3;
    for (const k of keywords) if (text.toLowerCase().includes(k.toLowerCase())) score += 1;
    if (/\b(19|20)\d{2}\b/.test(text)) score += 0.5; // prefer dated columns
    if (score > 0) scored.push({ i, score });
  });
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  return scored.length ? scored[0].i : null;
}

/**
 * Extract one figure from parsed tables.
 *
 * Returns { value, label, column, tableIndex, rowIndex } or null. A null result is
 * meaningful: it tells the caller not to answer rather than to guess.
 */
export function extractFigure(tables, { label, year = null, keywords = [], minScore = 0.6 }) {
  let best = null;

  tables.forEach((table, ti) => {
    // Header may name the periods; some filings put years on the first body row.
    let headerYearIdx = findColumnIndex(table.headers, { year, keywords });

    table.rows.forEach((row, ri) => {
      const rowLabel = row[0] ?? '';
      const score = labelScore(rowLabel, label);
      if (score < minScore) return;

      // If the header carried no year, the year may appear in the row above this one.
      const candidateIdx =
        headerYearIdx ??
        findColumnIndex(table.headers, { keywords }) ??
        null;

      // Fall back to the first numeric column when the header gives us nothing.
      let idx = candidateIdx;
      if (idx === null || !looksNumeric(row[idx])) {
        const numericIdx = row.findIndex((c, i) => i > 0 && looksNumeric(c));
        if (numericIdx >= 0) idx = numericIdx;
      }
      if (idx === null || idx < 0) return;
      if (!looksNumeric(row[idx])) return;

      const value = parseNumber(row[idx]);
      if (value === null) return;

      const rank = score + (looksNumeric(row[0] ?? '') ? -0.2 : 0);
      if (!best || rank > best.rank) {
        best = { value, label: rowLabel, column: table.headers[idx] ?? `col ${idx}`, tableIndex: ti, rowIndex: ri, rank };
      }
    });
  });

  if (!best) return null;
  const { rank, ...rest } = best;
  return rest;
}

/**
 * Extract a whole spreadsheet-style row (two years of one line item, or several
 * line items) by returning every numeric cell with its column heading.
 */
export function extractRow(tables, { label, minScore = 0.6 }) {
  /* The best-scoring row wins, not the first one that clears the threshold: the
   * current-assets subtotal precedes total assets in every balance sheet, so a
   * first-match scan returns the wrong line on two-year questions. */
  let best = null;
  for (const [ti, table] of tables.entries()) {
    for (const [ri, row] of table.rows.entries()) {
      const score = labelScore(row[0] ?? '', label);
      if (score < minScore) continue;
      if (best && score <= best.score) continue;
      const cells = row
        .map((c, i) => ({
          column: table.headers[i] ?? `col ${i}`,
          raw: c,
          value: looksNumeric(c) ? parseNumber(c) : null,
        }))
        .filter((c) => c.value !== null);
      if (!cells.length) continue;
      best = { label: row[0], cells, tableIndex: ti, rowIndex: ri, score };
    }
  }
  if (!best) return null;
  const { score, ...rest } = best;
  return rest;
}

/** Identify the statement that carries the requested line, for the outline title. */
export function findTableWith(tables, label, minScore = 0.6) {
  for (const [ti, table] of tables.entries()) {
    for (const row of table.rows) {
      if (labelScore(row[0] ?? '', label) >= minScore) return ti;
    }
  }
  return null;
}
