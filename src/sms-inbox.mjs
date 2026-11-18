import crypto from 'node:crypto';
import { getDb } from './firestore.mjs';
import { tokenMatches } from './sms-relay.mjs';

// Short-lived inbox of verification-code SMS seen in Yaakov's Google Messages for Web tab
// (MessagesOtpRelay extension), so his assistant can fetch sign-in codes.
//   POST /sms-inbox  (bearer SMS_RELAY_TOKEN — write only)
//   GET  /sms-inbox  (bearer SMS_READ_TOKEN  — read only)
// Docs live in sms_otp_inbox with expireAt = createdAt + 1h (Firestore TTL policy on expireAt; TTL
// deletion can lag ~24h, so reads also filter expireAt > now and both paths prune expired docs).

export const COLLECTION = 'sms_otp_inbox';
export const TTL_MS = 60 * 60 * 1000;

const KEYWORD = /קוד|סיסמ|אימות|הזדהות|code|otp|verif|passcode|password|\bpin\b|one[- ]?time|2fa|authenticat/i;
const WEBOTP = /@[\w.-]+\.[a-z]{2,}\s+#(\d{4,8})(?!\d)/i;

// Returns the code in a verification SMS, or null when the text doesn't look like one.
// A WebOTP "@domain #123456" suffix is enough on its own; otherwise a code keyword plus a 4-8 digit code.
export function extractInboxCode(text) {
  if (typeof text !== 'string' || !text) return null;
  const web = text.match(WEBOTP);
  if (web) return web[1];
  if (!KEYWORD.test(text)) return null;
  // Prefer a number right after a keyword ("קוד האימות הוא: 74660", "Your code is 123456", "G-123456 is your code").
  const near = text.match(/(?:קוד|סיסמ[הא]?|אימות|code|otp|passcode|password|\bpin\b)[^\d\n]{0,25}?(?<![\d.,])(\d{4,8})(?![\d.,]\d)(?!\d)/i);
  if (near) return near[1];
  const runs = text.match(/(?<![\d.,:/])\d{4,8}(?![\d]|[.,:/]\d)/g) ?? [];
  return runs.find(r => r.length === 6) ?? runs[0] ?? null;
}

function bearer(req) {
  const h = req.headers.authorization ?? '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

// Read token only. Refuses if it is unset or equal to the write token (so one secret can never do both).
export function requireReadToken(req, res, next) {
  const read = process.env.SMS_READ_TOKEN;
  if (!read || read === process.env.SMS_RELAY_TOKEN || !tokenMatches(bearer(req), read)) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  next();
}

export function docIdFor(sender, code) {
  return crypto.createHash('sha256').update(`${sender}|${code}`).digest('hex').slice(0, 32);
}

export function parseSince(v) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v);
  const d = /^\d+$/.test(s) ? new Date(Number(s)) : new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

const toDate = v => (v && typeof v.toDate === 'function' ? v.toDate() : v instanceof Date ? v : v ? new Date(v) : null);

// Fire-and-forget cleanup of expired docs (TTL backstop).
export async function pruneExpired(db = getDb(), now = new Date()) {
  try {
    const snap = await db.collection(COLLECTION).where('expireAt', '<=', now).limit(100).get();
    if (snap.empty) return 0;
    const batch = db.batch();
    snap.docs.forEach(d => batch.delete(d.ref));
    await batch.commit();
    return snap.size;
  } catch (e) {
    console.error('[sms-inbox] prune error:', e.message);
    return 0;
  }
}

// POST /sms-inbox { sender, text, receivedAt?, source? }
export async function handleSmsInboxPost(req, res) {
  const { sender, text, receivedAt, source: rawSource } = req.body ?? {};
  if (typeof text !== 'string' || !text.trim()) return res.status(400).json({ ok: false, error: 'text required' });
  const code = extractInboxCode(text);
  if (!code) return res.json({ ok: true, stored: false, reason: 'not a verification code' });
  const db = getDb();
  const now = new Date();
  const senderStr = typeof sender === 'string' && sender.trim() ? sender.trim().slice(0, 100) : 'unknown';
  const received = parseSince(receivedAt);
  const ref = db.collection(COLLECTION).doc(docIdFor(senderStr, code));
  try {
    const existing = await ref.get();
    if (existing.exists && toDate(existing.get('expireAt')) > now) {
      pruneExpired(db, now);
      return res.json({ ok: true, stored: false, reason: 'duplicate' });
    }
    await ref.set({
      sender: senderStr,
      text: text.slice(0, 1000),
      code,
      createdAt: now,
      receivedAt: received instanceof Date && received <= now ? received : null,
      expireAt: new Date(now.getTime() + TTL_MS),
      source: rawSource === 'web' || rawSource === 'sms' ? rawSource : 'web',
    });
    console.log('[sms-inbox] stored a verification SMS'); // never log sender/text/code
    pruneExpired(db, now);
    res.json({ ok: true, stored: true });
  } catch (e) {
    console.error('[sms-inbox] firestore error:', e.message);
    res.status(500).json({ ok: false, error: 'storage failed' });
  }
}

// GET /sms-inbox?since=<ISO|ms>&sender=<substring>&limit=<n>  -> unexpired docs, newest first
export async function handleSmsInboxGet(req, res) {
  const since = parseSince(req.query.since);
  if (since === undefined) return res.status(400).json({ ok: false, error: 'bad since' });
  const senderQ = typeof req.query.sender === 'string' ? req.query.sender.toLowerCase() : '';
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const db = getDb();
  const now = new Date();
  try {
    // Single-field range query (no composite index); the collection only holds ~1h of codes.
    const snap = await db.collection(COLLECTION).where('expireAt', '>', now).get();
    const items = snap.docs.map(d => {
      const x = d.data();
      return {
        id: d.id,
        sender: x.sender,
        code: x.code,
        text: x.text,
        source: x.source,
        createdAt: toDate(x.createdAt)?.toISOString() ?? null,
        receivedAt: toDate(x.receivedAt)?.toISOString() ?? null,
        expireAt: toDate(x.expireAt)?.toISOString() ?? null,
      };
    })
      .filter(i => !since || new Date(i.createdAt) >= since)
      .filter(i => !senderQ || String(i.sender).toLowerCase().includes(senderQ))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, limit);
    pruneExpired(db, now);
    res.json({ ok: true, items });
  } catch (e) {
    console.error('[sms-inbox] read error:', e.message);
    res.status(500).json({ ok: false, error: 'read failed' });
  }
}
