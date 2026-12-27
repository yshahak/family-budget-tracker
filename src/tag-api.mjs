import { getDb } from './firestore.mjs';
import { tokenMatches } from './sms-relay.mjs';
import { CATEGORIES } from './categories.mjs';
import { BUDGET_BUCKETS } from './budget.mjs';

// Narrow write endpoint for tagging "black hole" transactions (בהצדעה, Bit, PayBox).
// Separate from the read-only budget API: authenticated with per-agent write tokens from
// TAG_WRITE_TOKENS (JSON map {"tagger-<name>": "<token>"}), never with BUDGET_READ_TOKEN.
// Only category / tagNote / tagSource may be set, and only on allowlisted descriptions.
// Not listed in any public docs on purpose.

export const TAG_SOURCES = new Set(['order-email', 'spouse-answer', 'owner-chat']);
export const ALLOWED_BODY_KEYS = new Set(['category', 'tagNote', 'tagSource', 'force']);
export const TAG_NOTE_MAX = 200;
export const RATE_LIMIT_MAX = 30;
export const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
export const TAGGED_CATEGORY_SOURCE = 'muse-tag';

// Description allowlist, matched against the real descriptions in budget_transactions:
//   'בהצדעה', 'כרטיס נטען בהצדעה'
//   'BIT', 'העברה בBIT', 'העברה ב BIT בנה"פ'
//   'PAYBOX', 'PAYBOX ... TEL AVIV IL'
// Bit must be a standalone token: not 'ביטוח', 'מוביט', 'bit.ly', 'BITCOIN'.
const BEHATZDAA = /בהצדעה/;
const PAYBOX = /פייבוקס|paybox/i;
const BIT_LATIN = /(^|[^A-Za-z0-9.])bit(?![A-Za-z0-9]|\.[A-Za-z0-9])/i;
const BIT_HEBREW = /(^|[^א-ת])ביט($|[^א-ת])/;

export function isTaggableDescription(description) {
  if (typeof description !== 'string') return false;
  const d = description.trim();
  return BEHATZDAA.test(d) || PAYBOX.test(d) || BIT_LATIN.test(d) || BIT_HEBREW.test(d);
}

// Closed category list: the transaction categories the app assigns (CATEGORIES), plus any
// category that belongs to a budget bucket. Budget bucket names that are not themselves
// transaction categories (e.g. 'אוכל', 'שונות', 'חופשות') are rejected, because a transaction
// stored under a bucket name would not be counted in any bucket.
export function allowedCategories() {
  const set = new Set(CATEGORIES);
  for (const b of BUDGET_BUCKETS) for (const c of b.categories ?? []) set.add(c);
  set.delete('התעלם');
  set.delete('ignore');
  return set;
}

function providedToken(req) {
  const h = req.headers.authorization ?? '';
  if (/^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim();
  return '';
}

const OTHER_TOKEN_ENVS = [
  'BUDGET_READ_TOKEN', 'SMS_RELAY_TOKEN', 'SMS_READ_TOKEN', 'SCHEDULER_TOKEN', 'TELEGRAM_WEBHOOK_SECRET',
];

// Usable write tokens [{ agent, token }]. A write token that collides with another service
// token (notably the read token), or that is shared by two agents, is dropped.
export function loadWriteTokens(env = process.env) {
  const raw = (env.TAG_WRITE_TOKENS ?? '').trim();
  if (!raw) return [];
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const others = OTHER_TOKEN_ENVS.map(k => env[k]).filter(Boolean);
  const counts = new Map();
  for (const token of Object.values(parsed)) counts.set(token, (counts.get(token) ?? 0) + 1);
  const out = [];
  for (const [agent, token] of Object.entries(parsed)) {
    if (!agent || typeof token !== 'string' || !token) continue;
    if (others.includes(token)) continue;
    if (counts.get(token) !== 1) continue;
    out.push({ agent, token });
  }
  return out;
}

// Agent name is derived only from the matched token.
export function agentForToken(provided, env = process.env) {
  let agent = null;
  for (const t of loadWriteTokens(env)) {
    if (tokenMatches(provided, t.token)) agent = t.agent;
  }
  return agent;
}

export function validateTagBody(body, categories = allowedCategories()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'body must be a JSON object' };
  for (const k of Object.keys(body)) {
    if (!ALLOWED_BODY_KEYS.has(k)) return { error: 'field not allowed: ' + k };
  }
  const { category, tagNote, tagSource, force } = body;
  if (typeof category !== 'string' || !categories.has(category)) return { error: 'unknown category' };
  if (typeof tagNote !== 'string') return { error: 'tagNote must be a string' };
  const note = tagNote.trim();
  if (!note) return { error: 'tagNote must not be empty' };
  if ([...note].length > TAG_NOTE_MAX) return { error: 'tagNote too long (max ' + TAG_NOTE_MAX + ')' };
  if (typeof tagSource !== 'string' || !TAG_SOURCES.has(tagSource)) return { error: 'invalid tagSource' };
  if (force !== undefined && typeof force !== 'boolean') return { error: 'force must be a boolean' };
  return { value: { category, tagNote: note, tagSource, force: force === true } };
}

// In-memory sliding window per agent (Cloud Run max instances = 1).
export function createRateLimiter({ max = RATE_LIMIT_MAX, windowMs = RATE_LIMIT_WINDOW_MS, now = () => Date.now() } = {}) {
  const hits = new Map();
  const recent = agent => {
    const t = now();
    const arr = (hits.get(agent) ?? []).filter(x => t - x < windowMs);
    hits.set(agent, arr);
    return arr;
  };
  return {
    exceeded(agent) { return recent(agent).length >= max; },
    record(agent) { recent(agent).push(now()); },
  };
}

export function createTagHandler({ db = null, limiter = createRateLimiter(), getEnv = () => process.env } = {}) {
  return async (req, res) => {
    try {
      const env = getEnv();
      if (loadWriteTokens(env).length === 0) {
        return res.status(503).json({ ok: false, error: 'tagging not configured' });
      }
      const agent = agentForToken(providedToken(req), env);
      if (!agent) return res.status(401).json({ ok: false, error: 'unauthorized' });

      const v = validateTagBody(req.body);
      if (v.error) return res.status(400).json({ ok: false, error: v.error });
      const { category, tagNote, tagSource, force } = v.value;

      const docId = String(req.params.docId ?? '');
      if (!docId || docId.includes('/')) return res.status(404).json({ ok: false, error: 'not found' });

      const d = db ?? getDb();
      const ref = d.collection('budget_transactions').doc(docId);

      const pre = await ref.get();
      if (!pre.exists) return res.status(404).json({ ok: false, error: 'not found' });
      if (!isTaggableDescription(pre.data()?.description)) {
        return res.status(403).json({ ok: false, error: 'description not allowed' });
      }

      const limited = limiter.exceeded(agent);

      const result = await d.runTransaction(async tx => {
        const snap = await tx.get(ref);
        if (!snap.exists) return { status: 404, body: { ok: false, error: 'not found' } };
        const cur = snap.data() ?? {};
        if (!isTaggableDescription(cur.description)) {
          return { status: 403, body: { ok: false, error: 'description not allowed' } };
        }
        const previousCategory = cur.category ?? null;
        if (cur.category === category && cur.tagNote === tagNote && cur.tagSource === tagSource) {
          return { status: 200, body: { ok: true, docId, category, previousCategory, changed: false } };
        }
        const manual = cur.categorySource === 'manual';
        if (manual && !force) {
          return { status: 409, body: { ok: false, error: 'manual category exists', docId, category: previousCategory } };
        }
        if (limited) return { status: 429, body: { ok: false, error: 'rate limit exceeded' } };
        const now = new Date();
        tx.update(ref, {
          category,
          tagNote,
          tagSource,
          categorySource: TAGGED_CATEGORY_SOURCE,
          taggedAt: now,
        });
        tx.set(d.collection('tag_audit').doc(), {
          docId,
          previousCategory,
          category,
          tagNote,
          tagSource,
          agent,
          forced: manual && force,
          timestamp: now,
        });
        return { status: 200, wrote: true, body: { ok: true, docId, category, previousCategory, changed: true } };
      });

      if (result.wrote) limiter.record(agent);
      return res.status(result.status).json(result.body);
    } catch (e) {
      console.error('[tag-api] error:', e.message);
      return res.status(500).json({ ok: false, error: 'write failed' });
    }
  };
}

export function mountTagApi(app, db = null, opts = {}) {
  app.patch('/api/transactions/:docId/tag', createTagHandler({ db, ...opts }));
}
