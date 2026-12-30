import { getDb } from './firestore.mjs';
import { getBucketKind } from './severity.mjs';
import { txnAllocations } from './splits.mjs';
let LOCAL_BUCKETS = null;
try { ({ BUDGET_BUCKETS: LOCAL_BUCKETS } = await import('./local-config.mjs')); } catch {}

const TZ = 'Asia/Jerusalem';
const IGNORED_CATEGORIES = new Set(['התעלם', 'ignore']);

const DEFAULT_BUDGET_BUCKETS = [
  { name: 'אוכל',        amount: 3000, categories: ['קניות לבית', 'בית', 'מכולת'] },
  { name: 'מסעדות',      amount: 500,  categories: ['מסעדות'] },
  { name: 'הלוואות',     amount: 1000, categories: ['הלוואות'] },
  { name: 'תחבורה',      amount: 1500, categories: ['תחבורה'] },
  { name: 'שונות',       amount: 1000, categories: ['אחר', 'קניות אונליין'] },
  { name: 'פייבוקס/ביט', amount: 500,  categories: ['פייבוקס/ביט'] },
  { name: 'חשבונות',     amount: 1000, categories: ['חשבונות'] },
  { name: 'ביגוד',       amount: 500,  categories: ['ביגוד'] },
  { name: 'בריאות',      amount: 500,  categories: ['בריאות'] },
  { name: 'חינוך',       amount: 1000, categories: ['חינוך', 'ילדים'] },
  { name: 'חוגים',       amount: 500,  categories: ['חוגים'] },
  { name: 'חופשות',      amount: 500,  categories: ['נסיעות'] },
  { name: 'חסכונות',     amount: 500,  categories: ['חסכונות'] },
  { name: 'תרומות',      amount: 200,  categories: ['תרומות'] },
  { name: 'בידור',       amount: 200,  categories: ['בידור'] },
];

// Monthly budget buckets — amounts in ILS
export const BUDGET_BUCKETS = LOCAL_BUCKETS ?? DEFAULT_BUDGET_BUCKETS;

export function getBucket(category) {
  return BUDGET_BUCKETS.find(b => b.categories.includes(category)) ?? null;
}

const bucketDocId = name => name.replace(/\//g, '_');

// Current 'YYYY-MM' in Asia/Jerusalem (DST-aware, never uses server UTC clock).
export function currentMonth(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now);
  return `${parts.find(p => p.type === 'year').value}-${parts.find(p => p.type === 'month').value}`;
}

// 'YYYY-MM-DD' in Asia/Jerusalem for a Date or ISO string.
export function israelDateKey(isoOrDate) {
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (!isoOrDate || Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  return `${parts.find(p => p.type === 'year').value}-${parts.find(p => p.type === 'month').value}-${parts.find(p => p.type === 'day').value}`;
}

// True when a transaction's date in Asia/Jerusalem is strictly after today in Asia/Jerusalem.
export function isFutureTransaction(txnDateIso, now = new Date()) {
  const txnKey = israelDateKey(txnDateIso);
  const todayKey = israelDateKey(now);
  if (!txnKey || !todayKey) return false;
  return txnKey > todayKey;
}

// Month progress info for a 'YYYY-MM' month in Asia/Jerusalem.
export function monthPace(month, now = new Date()) {
  const [y, m] = month.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const cur = currentMonth(now);
  if (month < cur) {
    return { day: daysInMonth, daysInMonth, pct: 100, isCurrentMonth: false, isPastMonth: true, isFutureMonth: false };
  }
  if (month > cur) {
    return { day: 0, daysInMonth, pct: 0, isCurrentMonth: false, isPastMonth: false, isFutureMonth: true };
  }
  const todayKey = israelDateKey(now);
  const day = Number(todayKey.slice(8, 10));
  return {
    day,
    daysInMonth,
    pct: Math.round((day / daysInMonth) * 100),
    isCurrentMonth: true,
    isPastMonth: false,
    isFutureMonth: false,
  };
}

// Returns amount overrides from Firestore, falling back to BUDGET_BUCKETS defaults
export async function getAmountOverrides() {
  const snap = await getDb().collection('budget_amounts').get();
  const overrides = {};
  snap.docs.forEach(d => { overrides[d.id] = d.data().amount; });
  return overrides;
}

export async function updateBucketAmount(bucketName, amount) {
  await getDb().collection('budget_amounts').doc(bucketDocId(bucketName)).set({ amount });
}

async function bucketsWithAmounts() {
  const overrides = await getAmountOverrides();
  return BUDGET_BUCKETS.map(b => ({
    ...b,
    amount: overrides[bucketDocId(b.name)] ?? overrides[b.name] ?? b.amount,
    kind: getBucketKind(b.name),
  }));
}

// Israel-midnight of the 1st of (year, monthIndex0), as a UTC ISO string (DST-aware).
// Stored txn dates are Israel-midnight written as UTC ISO, so bounds must be too.
function israelMonthStart(year, m0) {
  const utcGuess = Date.UTC(year, m0, 1);
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'shortOffset' });
  const tz = fmt.formatToParts(new Date(utcGuess)).find(p => p.type === 'timeZoneName').value; // GMT+2 / GMT+3
  const offsetH = Number(tz.replace('GMT', '') || 0);
  return new Date(utcGuess - offsetH * 3600000).toISOString();
}

// 'YYYY-MM' of a stored txn date in Israel time (slice(0,7) on the UTC string gives the previous month for the 1st).
export function txnMonthOf(iso) {
  const d = new Date(iso);
  if (!iso || isNaN(d)) return null;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit' }).formatToParts(d);
  return `${parts.find(p => p.type === 'year').value}-${parts.find(p => p.type === 'month').value}`;
}

// Returns { start, end } ISO strings (Israel-midnight bounds) for 'YYYY-MM' or the current Israel month
export function monthBounds(month) {
  const m = month ?? currentMonth();
  const [year, m1] = m.split('-').map(Number);
  return { start: israelMonthStart(year, m1 - 1), end: israelMonthStart(year, m1) };
}

/**
 * Pure aggregation over transactions for a set of buckets:
 * - Nets positive refunds against negative expenses (-chargedAmount).
 * - Separates already-paid transactions (date <= today in Asia/Jerusalem)
 *   from future-dated scheduled transactions (date > today).
 */
export function aggregateBucketSpend(txns, buckets, { now = new Date() } = {}) {
  const paidByCat = {};
  const futureByCat = {};

  for (const t of txns) {
    if (!t || t.ignored || IGNORED_CATEGORIES.has(t.category)) continue;
    if (typeof t.chargedAmount !== 'number' || Number.isNaN(t.chargedAmount)) continue;
    // Valid splits allocate the charge across split categories; otherwise the txn's own category.
    const allocations = txnAllocations(t);
    const future = isFutureTransaction(t.date, now);
    for (const a of allocations) {
      if (!a.category || a.episodic) continue;
      const spendDelta = -a.chargedAmount; // negative chargedAmount = expense (+), positive = refund (-)
      if (future) {
        futureByCat[a.category] = (futureByCat[a.category] || 0) + spendDelta;
      } else {
        paidByCat[a.category] = (paidByCat[a.category] || 0) + spendDelta;
      }
    }
  }

  return buckets.map(bucket => {
    const rawSpent = bucket.categories.reduce((sum, cat) => sum + (paidByCat[cat] || 0), 0);
    const rawFuture = bucket.categories.reduce((sum, cat) => sum + (futureByCat[cat] || 0), 0);
    const spent = Math.max(0, rawSpent);
    const futureSpent = Math.max(0, rawFuture);
    return {
      ...bucket,
      kind: bucket.kind ?? getBucketKind(bucket.name),
      spent,
      netSpent: rawSpent,
      futureSpent,
      totalSpent: Math.max(0, rawSpent + rawFuture),
    };
  });
}

export async function getAllBucketsStatus(month = null, { now = new Date() } = {}) {
  const { start, end } = monthBounds(month);

  const snap = await getDb()
    .collection('budget_transactions')
    .where('date', '>=', start)
    .where('date', '<', end)
    .get();

  const txns = snap.docs.map(d => d.data());
  const buckets = await bucketsWithAmounts();
  return aggregateBucketSpend(txns, buckets, { now });
}

export async function getMonthlyTransactionsForBucket(bucketName, month = null, { now = new Date() } = {}) {
  const bucket = BUDGET_BUCKETS.find(b => b.name === bucketName);
  if (!bucket) return [];

  const { start, end } = monthBounds(month);

  const snap = await getDb()
    .collection('budget_transactions')
    .where('date', '>=', start)
    .where('date', '<', end)
    .orderBy('date', 'desc')
    .get();

  const txns = snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .filter(t =>
      typeof t.chargedAmount === 'number' &&
      t.chargedAmount !== 0 &&
      !t.ignored &&
      !IGNORED_CATEGORIES.has(t.category)
    );
  return bucketTransactionViews(txns, bucket, { now });
}

/**
 * Pure: rows of a bucket's drill-down list.
 * - Unsplit transactions in the bucket's categories are returned as-is.
 * - A transaction with valid splits contributes one row per split whose category is in the bucket,
 *   with `chargedAmount` = the signed split amount, `isSplit: true`, `splitLabel`, and
 *   `originalChargedAmount` = the full transaction amount. Splits never count toward the parent category.
 */
export function bucketTransactionViews(txns, bucket, { now = new Date() } = {}) {
  const rows = [];
  for (const t of txns) {
    const allocations = txnAllocations(t);
    const isSplit = allocations.some(a => a.split);
    const isFuture = isFutureTransaction(t.date, now);
    if (!isSplit) {
      if (!allocations[0]?.episodic && bucket.categories.includes(t.category)) rows.push({ ...t, isFuture });
      continue;
    }
    for (const a of allocations) {
      if (a.episodic || !bucket.categories.includes(a.category)) continue;
      rows.push({
        ...t,
        chargedAmount: a.chargedAmount,
        originalChargedAmount: t.chargedAmount,
        isSplit: true,
        splitCategory: a.category,
        splitLabel: typeof a.split.label === 'string' ? a.split.label : null,
        isFuture,
      });
    }
  }
  return rows;
}

export async function getMonthlyBudgetInfo(category, month = null, { now = new Date() } = {}) {
  const bucket = getBucket(category);
  if (!bucket) return null;

  const { start, end } = monthBounds(month);

  const snap = await getDb()
    .collection('budget_transactions')
    .where('date', '>=', start)
    .where('date', '<', end)
    .get();

  const overrides = await getAmountOverrides();
  const amount = overrides[bucketDocId(bucket.name)] ?? overrides[bucket.name] ?? bucket.amount;
  const [agg] = aggregateBucketSpend(
    snap.docs.map(d => d.data()),
    [{ ...bucket, amount, kind: getBucketKind(bucket.name) }],
    { now }
  );

  return {
    name: bucket.name,
    spent: agg.spent,
    futureSpent: agg.futureSpent,
    budget: amount,
    kind: agg.kind,
  };
}

export async function getLatestScrapeLog() {
  try {
    const snap = await getDb()
      .collection('scrape_logs')
      .orderBy('createdAt', 'desc')
      .limit(1)
      .get();
    if (snap.empty) return null;
    const doc = snap.docs[0];
    return { id: doc.id, ...doc.data() };
  } catch (e) {
    console.error('[budget] getLatestScrapeLog error:', e.message);
    return null;
  }
}
