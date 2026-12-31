import { getDb } from './firestore.mjs';
import { currentMonth, israelDateKey, txnMonthOf } from './budget.mjs';
import { transferEvidence } from './transfer-transit.mjs';

// Phase 1: bank account balances (dedicated collection, never budget_transactions)
// + monthly card minimum-spend tracking for the interest-refunded loans.

export const BANK_ACCOUNTS_COLLECTION = 'bank_accounts';
export const ALERTS_COLLECTION = 'budget_alerts';
export const CARD_COMPANIES = new Set(['isracard', 'max', 'amex', 'visaCal', 'beyahadBishvilha']);
const TZ = 'Asia/Jerusalem';
const DAY_MS = 24 * 60 * 60 * 1000;
const IGNORED_CATEGORIES = new Set(['התעלם', 'ignore']);

// Cards that must reach a monthly non-FX spend to keep the loan interest refund.
export const CARD_MINIMUMS = [
  { accountNumber: '9923', label: 'מקס 9923', target: 2000 },
  { accountNumber: '5157', label: 'ישראכרט 5157', target: 3000 },
];
export const CARD_MINIMUM_ALERT_DAY = 25;

export const BANK_LABELS = { hapoalim: 'פועלים', mizrahi: 'מזרחי', leumi: 'לאומי' };

// ── Bank balances ───────────────────────────────────────────────────────────

// From scrapeAll results: one entry per bank account that reported a finite numeric balance.
export function extractBankBalances(results, now = new Date()) {
  const out = [];
  for (const r of results ?? []) {
    if (CARD_COMPANIES.has(r.company)) continue;
    if (typeof r.balance !== 'number' || !Number.isFinite(r.balance)) continue;
    const accountNumber = String(r.accountNumber ?? '').trim();
    if (!accountNumber) continue;
    out.push({
      id: (r.company + '_' + accountNumber).replace(/\//g, '-'),
      company: r.company,
      owner: r.owner ?? null,
      accountNumber,
      balance: r.balance,
      updatedAt: now,
    });
    // Save together with the balance, before transactions are written or a recommendation is pushed.
    // An empty array clears previously saved pending rows when they settle or disappear.
    if (r.transferEvidence) Object.assign(out[out.length - 1], r.transferEvidence);
    else if ((r.company === 'leumi' || r.company === 'mizrahi') && Array.isArray(r.txns)) {
      Object.assign(out[out.length - 1], transferEvidence(r.company, r.txns, now));
    }
    if (r.company === 'hapoalim' && Array.isArray(r.txns)) {
      const today = israelDateKey(now);
      out[out.length - 1].includedPending = r.txns.flatMap(t => {
        if (t.status !== 'pending' || !t.date) return [];
        const d = new Date(t.date);
        const amount = Number(t.chargedAmount);
        if (Number.isNaN(d.getTime()) || !Number.isFinite(amount) || amount >= 0) return [];
        return israelDateKey(d) > today ? [{ date: d.toISOString(), description: String(t.description ?? ''), chargedAmount: amount }] : [];
      });
    }
  }
  return out;
}

// Results whose profile is balance-only: their balance is saved, their transactions are never processed.
export function transactionResults(results) {
  return (results ?? []).filter(r => r.balanceOnly !== true);
}

export async function saveBankBalances(results, { db = getDb(), now = new Date() } = {}) {
  const balances = extractBankBalances(results, now);
  for (const { id, ...data } of balances) {
    await db.collection(BANK_ACCOUNTS_COLLECTION).doc(id).set(data, { merge: true });
  }
  return balances;
}

export async function loadBankAccounts(db = getDb()) {
  const snap = await db.collection(BANK_ACCOUNTS_COLLECTION).get();
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

function toDate(v) {
  if (!v) return null;
  if (typeof v.toDate === 'function') return v.toDate();
  if (v instanceof Date) return v;
  if (typeof v === 'object' && typeof v._seconds === 'number') return new Date(v._seconds * 1000);
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function isBalanceStale(updatedAt, now = new Date()) {
  const d = toDate(updatedAt);
  return !d || now.getTime() - d.getTime() > DAY_MS;
}

const fmtIls = n => Math.round(Math.abs(n)).toLocaleString('he-IL');

function stamp(d) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d);
  const p = t => parts.find(x => x.type === t)?.value ?? '';
  return p('day') + '/' + p('month') + ' ' + p('hour') + ':' + p('minute');
}

// Header line + one line per bank, e.g. "🏦 יתרות:\n• פועלים: ₪12,345 ⚠️ (ישן, עודכן 20/12 08:00)\n• מזרחי: ₪3,000"
export function formatBankBalancesLine(accounts, now = new Date()) {
  const rows = (accounts ?? []).filter(a => typeof a.balance === 'number' && Number.isFinite(a.balance));
  if (!rows.length) return null;
  const parts = rows
    .sort((a, b) => String(a.company).localeCompare(String(b.company)))
    .map(a => {
      const label = BANK_LABELS[a.company] ?? a.company;
      const sign = a.balance < 0 ? '-' : '';
      let s = '• ' + label + ': ' + sign + '₪' + fmtIls(a.balance);
      if (isBalanceStale(a.updatedAt, now)) {
        const d = toDate(a.updatedAt);
        s += ' ⚠️ (ישן' + (d ? ', עודכן ' + stamp(d) : '') + ')';
      }
      return s;
    });
  return '🏦 <b>יתרות:</b>\n' + parts.join('\n');
}

// ── Card minimums ───────────────────────────────────────────────────────────

const isIgnored = t => t.ignored === true || IGNORED_CATEGORIES.has(t.category);
const isIls = t => t.originalCurrency === null || t.originalCurrency === undefined ||
  t.originalCurrency === '' || String(t.originalCurrency).toUpperCase() === 'ILS';

function matchesCard(t, accountNumber) {
  const s = String(t.accountNumber ?? '').trim();
  return s === accountNumber || (s.length > 4 && s.slice(-4) === accountNumber);
}

// Spend = net of charges and refunds (-chargedAmount), ILS only, excluding ignored rows,
// by transaction date within the Israel calendar month, and not future-dated.
export function computeCardMinimums(txns, { now = new Date(), cards = CARD_MINIMUMS } = {}) {
  const month = currentMonth(now);
  const today = israelDateKey(now);
  return cards.map(card => {
    let spent = 0;
    for (const t of txns ?? []) {
      if (!matchesCard(t, card.accountNumber) || isIgnored(t) || !isIls(t)) continue;
      if (txnMonthOf(t.date) !== month) continue;
      const key = israelDateKey(t.date);
      if (!key || key > today) continue;
      spent += -(Number(t.chargedAmount) || 0);
    }
    spent = Math.round(spent * 100) / 100;
    const remaining = Math.max(0, Math.round((card.target - spent) * 100) / 100);
    return { accountNumber: card.accountNumber, label: card.label, target: card.target, spent, remaining, met: spent >= card.target, month };
  });
}

export async function loadMonthTransactions(now = new Date(), db = getDb()) {
  // Generous UTC window around the Israel month; computeCardMinimums filters precisely.
  const month = currentMonth(now);
  const start = new Date(month + '-01T00:00:00Z');
  start.setUTCDate(start.getUTCDate() - 1);
  const snap = await db.collection('budget_transactions')
    .where('date', '>=', start.toISOString())
    .get();
  return snap.docs.map(d => d.data());
}

export async function getCardMinimums({ now = new Date(), db = getDb() } = {}) {
  return computeCardMinimums(await loadMonthTransactions(now, db), { now });
}

export function formatCardMinimumsLine(minimums) {
  if (!minimums?.length) return null;
  const parts = minimums.map(m =>
    '• ' + m.label + ': ₪' + fmtIls(m.spent) + ' / ₪' + fmtIls(m.target) + (m.met ? ' ✅' : ' (חסר ₪' + fmtIls(m.remaining) + ')'));
  return '💳 <b>מינימום כרטיסים:</b>\n' + parts.join('\n');
}

// ── 25th-of-month alert ─────────────────────────────────────────────────────

function israelDay(now) {
  return Number(israelDateKey(now).slice(8, 10));
}

// Pure decision: alert text or null.
export function cardMinimumAlertText(minimums, now = new Date()) {
  if (israelDay(now) < CARD_MINIMUM_ALERT_DAY) return null;
  const short = (minimums ?? []).filter(m => !m.met);
  if (!short.length) return null;
  return '⚠️ <b>מינימום עסקאות בכרטיסים</b>\n' +
    short.map(m => m.label + ': ₪' + fmtIls(m.spent) + ' / ₪' + fmtIls(m.target) + ' — חסר ₪' + fmtIls(m.remaining)).join('\n');
}

// Sends at most once per Israel month (dedup doc budget_alerts/card_minimum_YYYY-MM).
// send(text) must be the Telegram sender. Returns the text if sent, else null.
export async function maybeSendCardMinimumAlert({ now = new Date(), db = getDb(), send, minimums = null } = {}) {
  if (israelDay(now) < CARD_MINIMUM_ALERT_DAY) return null;
  const mins = minimums ?? await getCardMinimums({ now, db });
  const text = cardMinimumAlertText(mins, now);
  if (!text) return null;
  const ref = db.collection(ALERTS_COLLECTION).doc('card_minimum_' + currentMonth(now));
  const claimed = await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (snap.exists) return false;
    tx.set(ref, { type: 'card_minimum', month: currentMonth(now), sentAt: now, cards: mins.filter(m => !m.met).map(m => m.accountNumber) });
    return true;
  });
  if (!claimed) return null;
  try {
    await send(text);
  } catch (e) {
    await ref.delete().catch(() => {});
    throw e;
  }
  return text;
}

// Extra lines appended to /status for the current month. Never throws.
export async function buildAccountsStatusLines({ now = new Date(), db = null } = {}) {
  const lines = [];
  try {
    const d = db ?? getDb();
    const [accounts, mins] = await Promise.all([
      loadBankAccounts(d).catch(() => []),
      getCardMinimums({ now, db: d }).catch(() => []),
    ]);
    const b = formatBankBalancesLine(accounts, now);
    if (b) lines.push(b);
    const c = formatCardMinimumsLine(mins);
    if (c) lines.push(c);
  } catch {
    // status must not fail because of the extra lines
  }
  return lines;
}
