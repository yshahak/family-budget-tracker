import { getDb } from './firestore.mjs';
import { tokenMatches } from './sms-relay.mjs';
import { txnMonthOf } from './budget.mjs';
import { txnMatchesCategory } from './splits.mjs';
import { loadTransfersPlan } from './transfers.mjs';
import { loadBankAccounts, loadMonthTransactions, computeCardMinimums, isBalanceStale } from './accounts.mjs';
import { getProjectsSummary } from './projects.mjs';

// Read-only JSON API over the ShahakBudget Firestore data, for an external assistant (Muse) that
// can't use a GCP service-account key. Protected by its own token, BUDGET_READ_TOKEN, which must be
// set and different from SMS_RELAY_TOKEN / SMS_READ_TOKEN. Send it as "Authorization: Bearer <token>"
// or "x-api-key: <token>". GET only; nothing here writes to Firestore.
//   GET /api/transactions?month=YYYY-MM | days=N | since=<ISO>  [&includeIgnored=true] [&account=] [&category=] [&limit=]
//   GET /api/budgets
//   GET /api/rules
//   GET /api/scrape-logs?limit=N

const TZ = 'Asia/Jerusalem';
const IGNORED_CATEGORIES = new Set(['התעלם', 'ignore']);
const DAY_MS = 24 * 60 * 60 * 1000;

function providedToken(req) {
  const h = req.headers.authorization ?? '';
  if (/^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim();
  const k = req.headers['x-api-key'];
  return typeof k === 'string' ? k.trim() : '';
}

// Fail closed: 503 if BUDGET_READ_TOKEN is unset/empty or reuses an SMS token, 401 on a bad/missing token.
export function requireBudgetReadToken(req, res, next) {
  const token = process.env.BUDGET_READ_TOKEN;
  if (!token || token === process.env.SMS_RELAY_TOKEN || token === process.env.SMS_READ_TOKEN) {
    return res.status(503).json({ ok: false, error: 'budget api not configured' });
  }
  if (!tokenMatches(providedToken(req), token)) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  next();
}

// Firestore Timestamp | Date | ISO string | epoch ms -> Date (null if missing/invalid)
export function toDate(v) {
  if (v === null || v === undefined || v === '') return null;
  let d;
  if (typeof v.toDate === 'function') d = v.toDate();
  else if (v instanceof Date) d = v;
  else if (typeof v === 'object' && typeof v._seconds === 'number') d = new Date(v._seconds * 1000);
  else if (typeof v === 'number' || /^\d{11,}$/.test(String(v))) d = new Date(Number(v));
  else d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

const isTimestampLike = v => v && typeof v === 'object' && (typeof v.toDate === 'function' ||
  (typeof v._seconds === 'number' && typeof v._nanoseconds === 'number'));

// Deep-copy a Firestore value, turning Timestamps/Dates into ISO-8601 strings.
export function serialize(v) {
  if (v === null || v === undefined) return v ?? null;
  if (isTimestampLike(v) || v instanceof Date) return toDate(v)?.toISOString() ?? null;
  if (Array.isArray(v)) return v.map(serialize);
  if (typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = serialize(x);
    return out;
  }
  return v;
}

function intParam(v, def, min, max) {
  if (v === undefined || v === '') return def;
  if (!/^\d+$/.test(String(v))) return undefined;
  const n = Number(v);
  return n < min ? undefined : Math.min(n, max);
}

export function isIgnored(t) {
  return t.ignored === true || IGNORED_CATEGORIES.has(t.category);
}

// Parses /api/transactions query into a filter, or returns { error }.
export function parseTransactionQuery(q, now = new Date()) {
  const given = ['month', 'days', 'since'].filter(k => q[k] !== undefined && q[k] !== '');
  if (given.length > 1) return { error: 'use only one of month, days, since' };
  let range; // { start: Date, end: Date|null, field: 'date'|'createdAt', mode }
  if (q.month !== undefined && q.month !== '') {
    const m = String(q.month);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) return { error: 'bad month (expected YYYY-MM)' };
    range = { month: m, mode: 'month' };
  } else if (q.since !== undefined && q.since !== '') {
    const s = toDate(q.since);
    if (!s) return { error: 'bad since (expected ISO-8601)' };
    range = { start: s, end: null, mode: 'since' };
  } else {
    const days = intParam(q.days, 30, 1, 365);
    if (days === undefined) return { error: 'bad days (1-365)' };
    range = { start: new Date(now.getTime() - days * DAY_MS), end: null, days, mode: 'days' };
  }
  let includeIgnored = false;
  if (q.includeIgnored !== undefined && q.includeIgnored !== '') {
    if (!['true', 'false', '1', '0'].includes(String(q.includeIgnored))) return { error: 'bad includeIgnored' };
    includeIgnored = ['true', '1'].includes(String(q.includeIgnored));
  }
  const limit = intParam(q.limit, 5000, 1, 5000);
  if (limit === undefined) return { error: 'bad limit' };
  return {
    range, includeIgnored, limit,
    account: q.account !== undefined && q.account !== '' ? String(q.account) : null,
    category: q.category !== undefined && q.category !== '' ? String(q.category) : null,
  };
}

export function filterTransactions(docs, f) {
  const { range } = f;
  const inRange = t => {
    if (range.mode === 'month') {
      const d = toDate(t.date);
      return d ? txnMonthOf(d.toISOString()) === range.month : false;
    }
    // days / since: by transaction date, so future-dated installment rows are included too
    const d = toDate(t.date) ?? toDate(t.createdAt);
    return d ? d >= range.start : false;
  };
  return docs
    .filter(t => inRange(t))
    .filter(t => f.includeIgnored || !isIgnored(t))
    .filter(t => !f.account || String(t.accountNumber ?? '') === f.account)
    // category matches the transaction's own category or any category in its valid splits
    .filter(t => !f.category || txnMatchesCategory(t, f.category))
    .sort((a, b) => (toDate(b.date)?.getTime() ?? 0) - (toDate(a.date)?.getTime() ?? 0));
}

const wrap = (name, fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    console.error('[budget-api] ' + name + ' error:', e.message);
    res.status(500).json({ ok: false, error: 'read failed' });
  }
};

async function readAll(db, name) {
  const snap = await db.collection(name).get();
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

export const handleTransactions = (db = null) => wrap('transactions', async (req, res) => {
  const f = parseTransactionQuery(req.query ?? {});
  if (f.error) return res.status(400).json({ ok: false, error: f.error });
  const all = await readAll(db ?? getDb(), 'budget_transactions');
  const matched = filterTransactions(all, f);
  const items = matched.slice(0, f.limit).map(t => ({ docId: t.id, ...serialize(t) }));
  res.json({
    ok: true,
    timezone: TZ,
    filter: {
      mode: f.range.mode,
      ...(f.range.month ? { month: f.range.month } : {}),
      ...(f.range.days ? { days: f.range.days } : {}),
      ...(f.range.start ? { from: f.range.start.toISOString() } : {}),
      includeIgnored: f.includeIgnored, account: f.account, category: f.category,
    },
    count: items.length,
    totalMatched: matched.length,
    truncated: matched.length > items.length,
    note: 'chargedAmount is in ILS; negative = expense, positive = credit/refund',
    transactions: items,
  });
});

export const handleBudgets = (db = null) => wrap('budgets', async (_req, res) => {
  const docs = await readAll(db ?? getDb(), 'budget_amounts');
  const budgets = {};
  for (const d of docs) budgets[d.id] = serialize(d.amount ?? null);
  res.json({ ok: true, budgets });
});

export const handleRules = (db = null) => wrap('rules', async (_req, res) => {
  const docs = await readAll(db ?? getDb(), 'budget_rules');
  const rules = docs.map(d => ({
    ...serialize(d),
    id: d.id,
    pattern: d.pattern ?? null,
    category: d.category ?? null,
    createdBy: d.createdBy ?? null,
    updatedAt: serialize(d.updatedAt ?? null),
  })).sort((a, b) => String(a.pattern).localeCompare(String(b.pattern), 'he'));
  res.json({ ok: true, count: rules.length, rules });
});

export const handleScrapeLogs = (db = null) => wrap('scrape-logs', async (req, res) => {
  const limit = intParam(req.query?.limit, 20, 1, 100);
  if (limit === undefined) return res.status(400).json({ ok: false, error: 'bad limit (1-100)' });
  const docs = await readAll(db ?? getDb(), 'scrape_logs');
  const ts = d => toDate(d.createdAt)?.getTime() ?? toDate(d.id)?.getTime() ?? 0;
  const logs = docs.sort((a, b) => ts(b) - ts(a)).slice(0, limit).map(d => ({ ...serialize(d), id: d.id }));
  res.json({ ok: true, count: logs.length, logs });
});

//   GET /api/accounts -> { accounts: bank_accounts docs, cardMinimums: [...] }
export const handleAccounts = (db = null) => wrap('accounts', async (_req, res) => {
  const d = db ?? getDb();
  const now = new Date();
  const [accounts, txns] = await Promise.all([loadBankAccounts(d), loadMonthTransactions(now, d)]);
  res.json({
    ok: true,
    timezone: TZ,
    accounts: accounts
      .sort((a, b) => String(a.id).localeCompare(String(b.id)))
      .map(a => ({ ...serialize(a), id: a.id, stale: isBalanceStale(a.updatedAt, now) })),
    cardMinimums: computeCardMinimums(txns, { now }),
  });
});

//   GET /api/transfers -> transfers plan (balances, upcoming charges, recommendations)
export const handleTransfers = (db = null) => wrap('transfers', async (_req, res) => {
  const plan = await loadTransfersPlan({ db: db ?? getDb() });
  res.json({ ok: true, timezone: TZ, ...plan });
});

//   GET /api/projects[?year=YYYY] -> episodic projects with totals, plannedAmount, fundingSource, closeDate
export const handleProjects = (db = null) => wrap('projects', async (req, res) => {
  let year = null;
  if (req.query?.year !== undefined && req.query.year !== '') {
    if (!/^\d{4}$/.test(String(req.query.year))) return res.status(400).json({ ok: false, error: 'bad year (expected YYYY)' });
    year = Number(req.query.year);
  }
  const projects = await getProjectsSummary({ year, db: db ?? getDb() });
  res.json({ ok: true, timezone: TZ, year, count: projects.length, projects: projects.map(serialize) });
});

// Mounts the read-only /api routes on an Express app.
export function mountBudgetApi(app, db = null) {
  const paths = {
    '/api/transactions': handleTransactions(db),
    '/api/budgets': handleBudgets(db),
    '/api/rules': handleRules(db),
    '/api/scrape-logs': handleScrapeLogs(db),
    '/api/accounts': handleAccounts(db),
    '/api/transfers': handleTransfers(db),
    '/api/projects': handleProjects(db),
  };
  for (const [p, h] of Object.entries(paths)) {
    app.get(p, requireBudgetReadToken, h);
    app.all(p, requireBudgetReadToken, (_req, res) => res.status(405).json({ ok: false, error: 'method not allowed' }));
  }
}
