import { getDb } from './firestore.mjs';
let LOCAL_BUCKETS = null;
try { ({ BUDGET_BUCKETS: LOCAL_BUCKETS } = await import('./local-config.mjs')); } catch {}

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
  { name: 'חסכונות',      amount: 500,  categories: ['חסכונות'] },
  { name: 'תרומות',      amount: 200,  categories: ['תרומות'] },
  { name: 'בידור',       amount: 200,  categories: ['בידור'] },
];

// Monthly budget buckets — amounts in ILS
export const BUDGET_BUCKETS = LOCAL_BUCKETS ?? DEFAULT_BUDGET_BUCKETS;

export function getBucket(category) {
  return BUDGET_BUCKETS.find(b => b.categories.includes(category)) ?? null;
}

const bucketDocId = name => name.replace(/\//g, '_');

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
  return BUDGET_BUCKETS.map(b => ({ ...b, amount: overrides[bucketDocId(b.name)] ?? overrides[b.name] ?? b.amount }));
}

// Israel-midnight of the 1st of (year, monthIndex0), as a UTC ISO string (DST-aware).
// Stored txn dates are Israel-midnight written as UTC ISO, so bounds must be too.
function israelMonthStart(year, m0) {
  const utcGuess = Date.UTC(year, m0, 1);
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', timeZoneName: 'shortOffset' });
  const tz = fmt.formatToParts(new Date(utcGuess)).find(p => p.type === 'timeZoneName').value; // GMT+2 / GMT+3
  const offsetH = Number(tz.replace('GMT', '') || 0);
  return new Date(utcGuess - offsetH * 3600000).toISOString();
}

// 'YYYY-MM' of a stored txn date in Israel time (slice(0,7) on the UTC string gives the previous month for the 1st).
export function txnMonthOf(iso) {
  const d = new Date(iso);
  if (!iso || isNaN(d)) return null;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit' }).formatToParts(d);
  return `${parts.find(p => p.type === 'year').value}-${parts.find(p => p.type === 'month').value}`;
}

// Returns { start, end } ISO strings (Israel-midnight bounds) for 'YYYY-MM' or the current Israel month
function monthBounds(month) {
  let year, m0;
  if (month) {
    [year, m0] = month.split('-').map(Number);
    m0 -= 1;
  } else {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit' }).formatToParts(new Date());
    year = Number(parts.find(p => p.type === 'year').value);
    m0 = Number(parts.find(p => p.type === 'month').value) - 1;
  }
  return { start: israelMonthStart(year, m0), end: israelMonthStart(year, m0 + 1) };
}

export async function getAllBucketsStatus(month = null) {
  const { start, end } = monthBounds(month);

  const snap = await getDb()
    .collection('budget_transactions')
    .where('date', '>=', start)
    .where('date', '<', end)
    .get();

  const byCategory = {};
  for (const doc of snap.docs) {
    const t = doc.data();
    if (t.chargedAmount < 0 && t.category && !t.ignored) {
      byCategory[t.category] = (byCategory[t.category] || 0) + Math.abs(t.chargedAmount);
    }
  }

  const buckets = await bucketsWithAmounts();
  return buckets.map(bucket => ({
    ...bucket,
    spent: bucket.categories.reduce((sum, cat) => sum + (byCategory[cat] || 0), 0),
  }));
}

export async function getMonthlyTransactionsForBucket(bucketName, month = null) {
  const bucket = BUDGET_BUCKETS.find(b => b.name === bucketName);
  if (!bucket) return [];

  const { start, end } = monthBounds(month);

  const snap = await getDb()
    .collection('budget_transactions')
    .where('date', '>=', start)
    .where('date', '<', end)
    .orderBy('date', 'desc')
    .get();

  return snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .filter(t => bucket.categories.includes(t.category) && t.chargedAmount < 0 && !t.ignored);
}

export async function getMonthlyBudgetInfo(category, month = null) {
  const bucket = getBucket(category);
  if (!bucket) return null;

  const { start, end } = monthBounds(month);

  const snap = await getDb()
    .collection('budget_transactions')
    .where('date', '>=', start)
    .where('date', '<', end)
    .get();

  let spent = 0;
  for (const doc of snap.docs) {
    const t = doc.data();
    if (bucket.categories.includes(t.category) && t.chargedAmount < 0 && !t.ignored) {
      spent += Math.abs(t.chargedAmount);
    }
  }

  const overrides = await getAmountOverrides();
  const amount = overrides[bucket.name] ?? bucket.amount;
  return { name: bucket.name, spent, budget: amount };
}
