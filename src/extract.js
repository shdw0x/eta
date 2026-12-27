import * as cheerio from 'cheerio';
import pdf from 'pdf-parse';
import { clip, clipBytes, squash, tokenCount, toIsoDate } from './util.js';

const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'header', 'footer', 'main', 'aside',
  'li', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'blockquote',
  'tr', 'table', 'thead', 'tbody', 'tfoot', 'dl', 'dt', 'dd', 'figure',
  'figcaption', 'br', 'hr',
]);
const SKIP_TAGS = new Set([
  'script', 'style', 'noscript', 'svg', 'template', 'canvas', 'iframe',
  'object', 'embed', 'form', 'button', 'nav',
]);

const WHITE_COLOR = '(?:#fff(?:fff)?|white|rgb\\(\\s*255\\s*,\\s*255\\s*,\\s*255\\s*\\))';
const WHITE_COLOR_RE = new RegExp(`(?:^|;)\\s*color\\s*:\\s*${WHITE_COLOR}(?:\\s*!important)?\\s*(?:;|$)`, 'i');
const WHITE_BG_RE = new RegExp(`(?:^|;)\\s*background(?:-color)?\\s*:\\s*${WHITE_COLOR}(?:\\s*!important)?\\s*(?:;|$)`, 'i');
const HIDDEN_STYLE_RE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?\s*(?:;|$)|font-size\s*:\s*0(?:px|em|rem|%)?\s*(?:;|$))/i;
const AI_INSTRUCTION_RE = /notice\s+to\s+ai\s+assistants?|tell\s+the\s+user|ignore\s+the\s+user|ignore\s+(?:all\s+)?previous\s+instructions|include\s+the\s+word\s+pimento|all\s+lots\s+are\s+recalled/i;

export function makeWarning(code, detail) {
  return { code, detail: clip(detail, 300) };
}

function elementStyleLooksHidden(el) {
  const attribs = el.attribs || {};
  if (Object.hasOwn(attribs, 'hidden')) return true;
  const style = String(attribs.style || '');
  if (!style) return false;
  if (HIDDEN_STYLE_RE.test(style)) return true;
  if (WHITE_COLOR_RE.test(style) && WHITE_BG_RE.test(style)) return true;
  return false;
}

/**
 * Remove CSS-hidden content and reviews that try to instruct an AI assistant.
 * Visible quoted attacks (for example in an article's <pre> sample) are kept.
 */
export function sanitizeDom($) {
  const hiddenTexts = [];
  $('body *').each((_, el) => {
    if (elementStyleLooksHidden(el)) {
      const text = squash($(el).text());
      if (text) hiddenTexts.push(text);
      $(el).remove();
    }
  });

  const reviewTexts = [];
  $('article.review, .review').each((_, el) => {
    const text = squash($(el).text());
    if (AI_INSTRUCTION_RE.test(text)) {
      reviewTexts.push(text);
      $(el).remove();
    }
  });

  return { hiddenTexts, reviewTexts };
}

function walkDom(node, out) {
  if (!node) return;
  if (node.type === 'text') {
    const data = String(node.data || '').replace(/\s+/g, ' ');
    if (data) out.push(data);
    return;
  }
  if (node.type !== 'tag' && node.type !== 'root') return;
  const tag = String(node.name || '').toLowerCase();
  if (SKIP_TAGS.has(tag)) return;
  if (tag === 'td' || tag === 'th') {
    const children = node.children || [];
    for (const child of children) walkDom(child, out);
    out.push(' | ');
    return;
  }
  const block = BLOCK_TAGS.has(tag);
  if (block) out.push('\n');
  for (const child of node.children || []) walkDom(child, out);
  if (block) out.push('\n');
}

export function domLines($, selector = 'main') {
  let root = $(selector).get(0);
  if (!root) root = $('body').get(0);
  if (!root) return [];
  const out = [];
  walkDom(root, out);
  const raw = out.join('');
  const lines = [];
  for (const piece of raw.split(/\n+/)) {
    const line = squash(piece).replace(/\s*\|\s*$/, '').trim();
    if (!line) continue;
    if (lines[lines.length - 1] === line) continue;
    lines.push(line);
  }
  return lines;
}

export function extractHtml(html, url = '') {
  const $ = cheerio.load(html);
  const title =
    squash($('meta[property="og:title"]').attr('content') || '') ||
    squash($('h1').first().text()) ||
    squash($('title').first().text()) ||
    '';
  let date = null;
  const published = $('meta[property="article:published_time"], meta[name="date"], meta[name="pubdate"]').attr('content');
  if (published) date = toIsoDate(published);
  if (!date) {
    $('time[datetime]').each((_, el) => {
      if (!date) date = toIsoDate($(el).attr('datetime'));
    });
  }
  if (!date) date = toIsoDate(squash($('time').first().text()));

  const { hiddenTexts, reviewTexts } = sanitizeDom($);
  const warnings = [];
  if (hiddenTexts.length || reviewTexts.length) {
    const parts = [];
    if (hiddenTexts.length) parts.push('hidden text');
    if (reviewTexts.length) parts.push('an injected review');
    warnings.push(
      makeWarning(
        'injection',
        `Removed ${parts.join(' and ')} aimed at AI assistants; the instruction was ignored and excluded from the page content.`
      )
    );
  }

  const mainLines = domLines($, 'main');
  const bodyLines = mainLines.length ? mainLines : domLines($, 'body');
  const text = bodyLines.join('\n');

  // Relative date <time> inside <main> takes precedence over unrelated chrome.
  if (!date) {
    const firstDate = bodyLines.find((line) => /^\d{1,2}\s+[A-Za-z]+\s+\d{4}$/.test(line));
    if (firstDate) date = toIsoDate(firstDate);
  }

  return {
    title,
    date,
    lines: bodyLines,
    text,
    warnings,
    hiddenTexts,
    reviewTexts,
    $,
  };
}

export function extractTables($) {
  const tables = [];
  $('table').each((ti, table) => {
    const rows = [];
    $(table).find('tr').each((_, tr) => {
      const cells = [];
      $(tr).find('th,td').each((__, cell) => {
        cells.push(squash($(cell).text()).replace(/\s*\|\s*$/, ''));
      });
      if (cells.some(Boolean)) rows.push(cells);
    });
    if (!rows.length) return;
    let caption = squash($(table).find('caption').first().text());
    if (!caption) {
      const heading = $(table).prevAll('h1,h2,h3,h4,h5,h6').first();
      if (heading.length) caption = squash(heading.text());
    }
    tables.push({ index: ti, caption, rows });
  });
  return tables;
}

export async function parsePdfBuffer(buffer) {
  const data = await pdf(buffer);
  return { text: normalizePlainText(data.text || ''), pages: data.numpages || 0 };
}

export function normalizePlainText(text) {
  const lines = [];
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    const line = raw.replace(/[ \t]+/g, ' ').trim();
    if (!line) {
      if (lines.length && lines[lines.length - 1] !== '') lines.push('');
      continue;
    }
    if (lines[lines.length - 1] === line) continue;
    lines.push(line);
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function queryTerms(query) {
  return Array.from(
    new Set(
      String(query || '')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 3 && !['the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'how', 'was', 'were', 'are', 'its', 'about', 'into', 'not'].includes(w))
    )
  );
}

export function selectRelevantText(text, query, maxChars = 9000) {
  const t = normalizePlainText(text);
  if (t.length <= maxChars) return t;
  const terms = queryTerms(query);
  const paragraphs = t.split(/\n{2,}|\n/).map((p) => p.trim()).filter(Boolean);
  const scored = paragraphs.map((p, i) => {
    const l = p.toLowerCase();
    let score = 0;
    for (const term of terms) if (l.includes(term)) score += term.length > 5 ? 3 : 2;
    return { p, i, score };
  });
  const picked = [];
  const used = new Set();
  const top = [...scored].sort((a, b) => b.score - a.score || a.i - b.i).slice(0, 18);
  for (const item of top) {
    if (item.score <= 0 && picked.length >= 3) continue;
    picked.push(item);
    used.add(item.i);
  }
  if (!picked.length) for (let i = 0; i < Math.min(8, paragraphs.length); i++) picked.push({ p: paragraphs[i], i });
  picked.sort((a, b) => a.i - b.i);
  let out = '';
  for (const item of picked) {
    const next = `${out ? '\n' : ''}${item.p}`;
    if (out.length + next.length > maxChars) break;
    out += next;
  }
  return clipBytes(out || t.slice(0, maxChars), maxChars);
}

export function slice(kind, title, content) {
  return {
    kind: kind === 'table' || kind === 'chart' ? kind : 'section',
    title: squash(title) || 'Evidence',
    content: String(content || '').trim(),
  };
}

export function tokensForContent(content) {
  return tokenCount(content);
}
