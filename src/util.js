import crypto from 'node:crypto';

export const CONTRACT = 'agent-search/1';
export const LIMITS = {
  find: 65536,
  inspect: 65536,
  open: 262144,
};

export function squash(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function clip(value, maxChars = 300) {
  const s = squash(value);
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

export function clipBytes(value, maxBytes) {
  const s = String(value ?? '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const suffix = '\n[truncated]';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > budget) break;
    out += ch;
    bytes += n;
  }
  return out + suffix;
}

export function tokenCount(text) {
  const n = Math.ceil(String(text ?? '').length / 4);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function shortHash(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 16);
}

export function toIsoDate(value) {
  if (!value) return null;
  const s = String(value).trim();
  const direct = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (direct) {
    const [, y, m, d] = direct;
    if (+m >= 1 && +m <= 12 && +d >= 1 && +d <= 31) return `${y}-${m}-${d}`;
  }
  const parsed = Date.parse(s);
  if (!Number.isNaN(parsed)) return new Date(parsed).toISOString().slice(0, 10);
  return null;
}

export function isHttpUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function firstSentence(text, maxChars = 220) {
  const s = squash(text);
  if (!s) return '';
  const m = s.match(/^(.{20,}?[.!?])(?:\s|$)/);
  return clip(m ? m[1] : s, maxChars);
}

export function roleBucket(role) {
  const r = String(role ?? '').toLowerCase();
  if (!r) return null;
  if (/financ|cost|budget|pricing|billing/.test(r)) return 'finance';
  if (/security|secure|risk|threat|compliance/.test(r)) return 'security';
  if (/engineer|develop|architect|ops|platform|technical/.test(r)) return 'engineering';
  if (/disaster|relief|crisis|emergency/.test(r)) return 'disaster';
  if (/festival|event|open.?air|planner/.test(r)) return 'festival';
  if (/community|local official|cooking course|course|education/.test(r)) return 'community';
  return null;
}

export function normalizeTitle(title) {
  return squash(String(title ?? '').replace(/_/g, ' '));
}
