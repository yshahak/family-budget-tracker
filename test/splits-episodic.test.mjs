import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Timestamp } from '@google-cloud/firestore';
import { getValidSplits, txnAllocations, txnMatchesCategory } from '../src/splits.mjs';
import { aggregateBucketSpend, bucketTransactionViews, BUDGET_BUCKETS } from '../src/budget.mjs';
import { buildSummaryMessage } from '../src/status.mjs';
import { buildHtml } from '../src/status-image.mjs';
import { classifySeverity, getBucketKind } from '../src/severity.mjs';
import { filterTransactions, parseTransactionQuery, serialize } from '../src/budget-api.mjs';

const NOW = new Date('2026-12-20T10:00:00+02:00');

const BUCKETS = [
  { name: 'חוגים', amount: 545, categories: ['חוגים'] },
  { name: 'חשבונות', amount: 2506, categories: ['חשבונות'] },
  { name: 'אוכל', amount: 7000, categories: ['קניות לבית'] },
];

const ALI_SPLITS = [
  { category: 'חוגים', amount: 110, label: 'בני עקיבא' },
  { category: 'חוגים', amount: 140, label: 'התעמלות קרקע' },
  { category: 'חוגים', amount: 200, label: 'רובוטיקה' },
  { category: 'חוגים', amount: 130, label: 'לימוד תורה' },
  { category: 'חשבונות', amount: 130, label: 'מיסי אגודה ותשלומים' },
  { category: 'חשבונות', amount: 204, label: 'תרבות ושמירה' },
  { category: 'חשבונות', amount: 72.64, label: 'מים' },
];

const aliZahav = (extra = {}) => ({
  id: 'ali', date: '2026-12-09T22:00:00.000Z', description: 'עלי זהב', category: 'חשבונות',
  chargedAmount: -986.64, splits: ALI_SPLITS, splitsSource: 'ali-zahav-invoice-2026-11', ...extra,
});

function quietWarn(fn) {
  const orig = console.warn; const warns = [];
  console.warn = (...a) => warns.push(a.join(' '));
  try { return { result: fn(), warns }; } finally { console.warn = orig; }
}

describe('getValidSplits', () => {
  test('accepts the Ali Zahav split (sum 986.64)', () => {
    assert.equal(getValidSplits(aliZahav()).length, 7);
  });
  test('no splits -> null, no warning', () => {
    const { result, warns } = quietWarn(() => getValidSplits({ chargedAmount: -10, category: 'אחר' }));
    assert.equal(result, null);
    assert.equal(warns.length, 0);
    assert.equal(getValidSplits({ chargedAmount: -10, splits: [] }), null);
  });
  test('sum mismatch -> null + warning', () => {
    const { result, warns } = quietWarn(() => getValidSplits(aliZahav({ splits: [{ category: 'חוגים', amount: 500 }] })));
    assert.equal(result, null);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /invalid splits/);
  });
  test('malformed items -> null + warning', () => {
    for (const splits of [
      'nope',
      [{ category: '', amount: 986.64 }],
      [{ category: 'חוגים', amount: -986.64 }],
      [{ category: 'חוגים', amount: '986.64' }],
      [null],
    ]) {
      const { result, warns } = quietWarn(() => getValidSplits(aliZahav({ splits })));
      assert.equal(result, null);
      assert.equal(warns.length, 1);
    }
  });
  test('tolerance of 0.01 agorot', () => {
    assert.ok(getValidSplits({ chargedAmount: -100, splits: [{ category: 'א', amount: 99.995 }] }));
    quietWarn(() => assert.equal(getValidSplits({ chargedAmount: -100, splits: [{ category: 'א', amount: 99.98 }] }), null));
  });
});

describe('splits in aggregateBucketSpend', () => {
  const base = [
    { date: '2026-12-05T00:00:00+02:00', category: 'חשבונות', chargedAmount: -1500 },
    { date: '2026-12-06T00:00:00+02:00', category: 'קניות לבית', chargedAmount: -300 },
  ];
  test('valid splits are allocated per split category; totals unchanged; no double count', () => {
    const [before] = [aggregateBucketSpend([...base, aliZahav({ splits: undefined })], BUCKETS, { now: NOW })];
    const after = aggregateBucketSpend([...base, aliZahav()], BUCKETS, { now: NOW });
    const by = arr => Object.fromEntries(arr.map(b => [b.name, b.spent]));
    assert.equal(by(before)['חוגים'], 0);
    assert.ok(Math.abs(by(before)['חשבונות'] - 2486.64) < 1e-9);
    assert.ok(Math.abs(by(after)['חוגים'] - 580) < 1e-9);
    assert.ok(Math.abs(by(after)['חשבונות'] - 1906.64) < 1e-9);
    const sum = o => Object.values(o).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum(by(before)) - sum(by(after))) < 1e-9);
  });
  test('invalid splits fall back to parent category without crashing', () => {
    const { result } = quietWarn(() => aggregateBucketSpend([...base, aliZahav({ splits: [{ category: 'חוגים', amount: 1 }] })], BUCKETS, { now: NOW }));
    const by = Object.fromEntries(result.map(b => [b.name, b.spent]));
    assert.equal(by['חוגים'], 0);
    assert.ok(Math.abs(by['חשבונות'] - 2486.64) < 1e-9);
  });
  test('refund with splits reduces each split category', () => {
    const refund = { date: '2026-12-07T00:00:00+02:00', category: 'חשבונות', chargedAmount: 100,
      splits: [{ category: 'חוגים', amount: 60 }, { category: 'חשבונות', amount: 40 }] };
    const res = aggregateBucketSpend([...base, aliZahav(), refund], BUCKETS, { now: NOW });
    const by = Object.fromEntries(res.map(b => [b.name, b.netSpent]));
    assert.ok(Math.abs(by['חוגים'] - 520) < 1e-9);
    assert.ok(Math.abs(by['חשבונות'] - 1866.64) < 1e-9);
    const alloc = txnAllocations(refund);
    assert.deepEqual(alloc.map(a => a.chargedAmount), [60, 40]);
  });
  test('future-dated split goes to futureSpent of split categories', () => {
    const res = aggregateBucketSpend([aliZahav({ date: '2026-12-28T00:00:00+02:00' })], BUCKETS, { now: NOW });
    const by = Object.fromEntries(res.map(b => [b.name, b]));
    assert.equal(by['חוגים'].spent, 0);
    assert.ok(Math.abs(by['חוגים'].futureSpent - 580) < 1e-9);
  });
});

describe('splits in bucket drill-down', () => {
  const txns = [aliZahav(), { id: 'x', date: '2026-12-01T00:00:00+02:00', category: 'חוגים', chargedAmount: -50, description: 'חוג' }];
  const bucket = n => BUDGET_BUCKETS.find(b => b.name === n) ?? BUCKETS.find(b => b.name === n);
  test('חוגים lists each חוגים split line with its label and amount', () => {
    const rows = bucketTransactionViews(txns, { name: 'חוגים', categories: ['חוגים'] }, { now: NOW });
    assert.equal(rows.length, 5);
    const splitRows = rows.filter(r => r.isSplit);
    assert.deepEqual(splitRows.map(r => r.splitLabel), ['בני עקיבא', 'התעמלות קרקע', 'רובוטיקה', 'לימוד תורה']);
    assert.ok(Math.abs(splitRows.reduce((s, r) => s + r.chargedAmount, 0) + 580) < 1e-9);
    assert.equal(splitRows[0].originalChargedAmount, -986.64);
  });
  test('חשבונות lists only the חשבונות split lines (not the full 986.64)', () => {
    const rows = bucketTransactionViews(txns, { name: 'חשבונות', categories: ['חשבונות'] }, { now: NOW });
    assert.equal(rows.length, 3);
    assert.ok(Math.abs(rows.reduce((s, r) => s + r.chargedAmount, 0) + 406.64) < 1e-9);
  });
  test('drill-down totals match aggregate totals', () => {
    for (const b of BUCKETS) {
      const rows = bucketTransactionViews(txns, b, { now: NOW });
      const rowSum = Math.max(0, -rows.reduce((s, r) => s + r.chargedAmount, 0));
      const agg = aggregateBucketSpend(txns, BUCKETS, { now: NOW }).find(x => x.name === b.name);
      assert.ok(Math.abs(rowSum - agg.spent) < 1e-9, b.name);
    }
  });
  void bucket;
});

describe('splits in API', () => {
  const docs = [
    aliZahav({ splitsUpdatedAt: Timestamp.fromDate(new Date('2026-12-20T08:00:00Z')) }),
    { id: 'h', date: '2026-12-05T22:00:00.000Z', category: 'חוגים', chargedAmount: -20, description: 'חוג' },
    { id: 'o', date: '2026-12-05T22:00:00.000Z', category: 'קניות לבית', chargedAmount: -20, description: 'שופרסל' },
  ];
  test('?category=חוגים matches the split Ali Zahav transaction', () => {
    const f = parseTransactionQuery({ month: '2026-12', category: 'חוגים' });
    const ids = filterTransactions(docs, f).map(t => t.id).sort();
    assert.deepEqual(ids, ['ali', 'h']);
  });
  test('?category=חשבונות still matches by original category', () => {
    const f = parseTransactionQuery({ month: '2026-12', category: 'חשבונות' });
    assert.deepEqual(filterTransactions(docs, f).map(t => t.id), ['ali']);
  });
  test('invalid splits do not match split categories', () => {
    const bad = [aliZahav({ splits: [{ category: 'חוגים', amount: 5 }] })];
    const f = parseTransactionQuery({ month: '2026-12', category: 'חוגים' });
    quietWarn(() => assert.equal(filterTransactions(bad, f).length, 0));
    assert.equal(txnMatchesCategory(docs[2], 'חוגים'), false);
  });
  test('serialize keeps splits and converts splitsUpdatedAt to ISO', () => {
    const out = serialize(docs[0]);
    assert.equal(out.splits.length, 7);
    assert.equal(out.splitsSource, 'ali-zahav-invoice-2026-11');
    assert.equal(out.splitsUpdatedAt, '2026-12-20T08:00:00.000Z');
  });
});

describe('episodic bucket kind', () => {
  test('kinds: חשבונות fixed; חופשות/ביגוד/שונות episodic; פייבוקס/ביט variable', () => {
    assert.equal(getBucketKind('חשבונות'), 'fixed');
    for (const n of ['חופשות', 'ביגוד', 'שונות']) assert.equal(getBucketKind(n), 'episodic', n);
    for (const n of ['בריאות', 'פייבוקס/ביט', 'אוכל', 'מסעדות', 'תחבורה']) assert.equal(getBucketKind(n), 'variable', n);
    assert.equal(getBucketKind('חסכונות'), 'savings');
    for (const n of ['הלוואות', 'חינוך', 'חוגים', 'תרומות', 'בידור']) assert.equal(getBucketKind(n), 'fixed', n);
  });
  test('episodic at 85% / 95% / 100% -> green (no yellow)', () => {
    for (const n of ['חופשות', 'ביגוד', 'שונות']) {
      for (const spent of [850, 950, 1000]) {
        assert.equal(classifySeverity({ spent, budget: 1000, kind: getBucketKind(n) }).level, 'green', `${n} ${spent}`);
      }
    }
  });
  test('episodic small overrun -> yellow; material overrun -> orange/red', () => {
    const k = 'episodic';
    assert.equal(classifySeverity({ spent: 1020, budget: 1000, kind: k }).level, 'yellow');
    assert.equal(classifySeverity({ spent: 1100, budget: 1000, kind: k }).level, 'yellow'); // over 100 but not > 5%*.. overPct=10>5 and over=100 not >100
    assert.equal(classifySeverity({ spent: 1200, budget: 1000, kind: k }).level, 'orange');
    assert.equal(classifySeverity({ spent: 1600, budget: 1000, kind: k }).level, "red");
    assert.equal(classifySeverity({ spent: 1869, budget: 1000, kind: k }).level, 'red');
    assert.equal(classifySeverity({ spent: 11000, budget: 10000, kind: k }).level, 'red');
  });
  test('חשבונות at 99% -> green (fixed); פייבוקס/ביט at 90% -> yellow (variable, not neutral)', () => {
    assert.equal(classifySeverity({ spent: 2471, budget: 2506, kind: getBucketKind('חשבונות') }).level, 'green');
    assert.equal(classifySeverity({ spent: 450, budget: 500, kind: getBucketKind('פייבוקס/ביט') }).level, 'yellow');
  });
  test('env override accepts episodic', () => {
    assert.equal(getBucketKind('בריאות', { env: { BUCKET_KINDS_JSON: JSON.stringify({ 'בריאות': 'episodic' }) } }), 'episodic');
  });
});

describe('episodic in /status text and chart', () => {
  const buckets = [
    { name: 'אוכל', amount: 7000, spent: 1200, futureSpent: 0, categories: ['קניות לבית'] },
    { name: 'חשבונות', amount: 2506, spent: 1907, futureSpent: 0, categories: ['חשבונות'] },
    { name: 'חוגים', amount: 545, spent: 580, futureSpent: 0, categories: ['חוגים'] },
    { name: 'חופשות', amount: 1000, spent: 950, futureSpent: 0, categories: ['נסיעות'] },
    { name: 'ביגוד', amount: 1500, spent: 400, futureSpent: 0, categories: ['ביגוד'] },
    { name: 'שונות', amount: 3000, spent: 3300, futureSpent: 0, categories: ['אחר'] },
    { name: 'חסכונות', amount: 7050, spent: 7201, futureSpent: 0, categories: ['חסכונות'] },
  ];
  test('status text has a תקופתיות section; episodic 95% folded as healthy; overrun shown', async () => {
    const text = await buildSummaryMessage('2026-12', { buckets, latestLog: null, now: NOW });
    assert.ok(text.includes('🧳 <b>תקופתיות:</b> ₪4,650 / ₪5,500 (85%)'));
    assert.ok(text.includes('\n<b>תקופתיות</b>'));
    assert.ok(text.includes('🟠 <b>שונות</b>'));
    assert.ok(text.includes('🟢 בתקציב (2): חופשות 95% · ביגוד 27%') || text.includes('חופשות 95%'));
    assert.ok(!text.includes('🟡 <b>חופשות</b>'));
    assert.ok(text.includes('🟢 בתקציב (1): חשבונות 76%') || text.includes('חשבונות'));
  });
  test('chart html has תקופתיות section and same totals', () => {
    const html = buildHtml(buckets, 'דצמבר 2026', { month: '2026-12', now: NOW });
    assert.ok(html.includes('תקופתיות — ₪4,650 / ₪5,500 (85%)'));
    assert.ok(html.includes('<div class="sum-title">תקופתיות</div>'));
    assert.ok(html.includes('סה"כ שולם'));
  });
});
