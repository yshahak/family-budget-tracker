import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { currentMonth, isFutureTransaction, aggregateBucketSpend, monthPace } from '../src/budget.mjs';
import { buildSummaryMessage, formatFreshnessLine } from '../src/status.mjs';

describe('currentMonth (Asia/Jerusalem boundary)', () => {
  test('winter UTC+2: 21:30Z on Dec 31 is still Dec; 22:30Z is Jan 1 in Israel', () => {
    assert.equal(currentMonth(new Date('2026-12-31T21:30:00.000Z')), '2026-12');
    assert.equal(currentMonth(new Date('2026-12-31T22:30:00.000Z')), '2027-01');
  });

  test('summer DST UTC+3: 20:30Z on Jun 30 is Jun; 21:30Z is Jul 1 in Israel', () => {
    assert.equal(currentMonth(new Date('2026-06-30T20:30:00.000Z')), '2026-06');
    assert.equal(currentMonth(new Date('2026-06-30T21:30:00.000Z')), '2026-07');
  });
});

describe('aggregateBucketSpend — refund netting & future separation', () => {
  const buckets = [
    { name: 'אוכל', amount: 3000, categories: ['קניות לבית'], kind: 'variable' },
    { name: 'תחבורה', amount: 1500, categories: ['תחבורה'], kind: 'variable' },
    { name: 'תרומות', amount: 300, categories: ['תרומות'], kind: 'fixed' },
  ];
  const NOW = new Date('2026-12-20T10:00:00+02:00');

  test('nets positive refunds against negative expenses', () => {
    const txns = [
      { date: '2026-12-10T00:00:00+02:00', category: 'קניות לבית', chargedAmount: -1000 },
      { date: '2026-12-12T00:00:00+02:00', category: 'קניות לבית', chargedAmount: 250 },
      { date: '2026-12-14T00:00:00+02:00', category: 'קניות לבית', chargedAmount: -50, ignored: true },
    ];
    const [food] = aggregateBucketSpend(txns, buckets, { now: NOW });
    assert.equal(food.spent, 750);
    assert.equal(food.netSpent, 750);
    assert.equal(food.futureSpent, 0);
  });

  test('separates future-dated transactions from paid spend', () => {
    const txns = [
      { date: '2026-12-15T00:00:00+02:00', category: 'תחבורה', chargedAmount: -400 },
      { date: '2026-12-20T00:00:00+02:00', category: 'תחבורה', chargedAmount: -100 },
      { date: '2026-12-25T00:00:00+02:00', category: 'תחבורה', chargedAmount: -490 },
      { date: '2026-12-28T00:00:00+02:00', category: 'תרומות', chargedAmount: -254 },
    ];
    assert.equal(isFutureTransaction('2026-12-20T00:00:00+02:00', NOW), false);
    assert.equal(isFutureTransaction('2026-12-25T00:00:00+02:00', NOW), true);

    const [, transport, donations] = aggregateBucketSpend(txns, buckets, { now: NOW });
    assert.equal(transport.spent, 500);
    assert.equal(transport.futureSpent, 490);
    assert.equal(transport.totalSpent, 990);
    assert.equal(donations.spent, 0);
    assert.equal(donations.futureSpent, 254);
  });

  test('clamps net-negative refund category spend to 0 while keeping netSpent', () => {
    const txns = [
      { date: '2026-12-05T00:00:00+02:00', category: 'קניות לבית', chargedAmount: 300 },
    ];
    const [food] = aggregateBucketSpend(txns, buckets, { now: NOW });
    assert.equal(food.spent, 0);
    assert.equal(food.netSpent, -300);
  });
});

describe('buildSummaryMessage & formatFreshnessLine', () => {
  test('fresh vs stale freshness line', () => {
    const now = new Date('2026-12-21T15:00:00+02:00');
    const fresh = formatFreshnessLine({ createdAt: new Date('2026-12-21T14:00:00+02:00') }, now);
    assert.ok(fresh.includes('🕒'));
    assert.ok(!fresh.includes('נתונים ישנים'));

    const stale = formatFreshnessLine({ createdAt: new Date('2026-12-18T16:00:00+02:00') }, now);
    assert.ok(stale.includes('⚠️'));
    assert.ok(stale.includes('נתונים ישנים'));
  });

  test('separates fixed/variable/savings, sorts overruns first, folds healthy, shows future', async () => {
    const now = new Date('2026-12-20T12:00:00+02:00');
    const pace = monthPace('2026-12', now);
    assert.equal(pace.day, 20);
    assert.equal(pace.daysInMonth, 31);

    const mockBuckets = [
      { name: 'אוכל', amount: 3000, spent: 1500, futureSpent: 0, kind: 'variable', categories: ['קניות לבית'] },
      { name: 'בריאות', amount: 1000, spent: 2200, futureSpent: 0, kind: 'variable', categories: ['בריאות'] },
      { name: 'חשבונות', amount: 3100, spent: 3069, futureSpent: 0, kind: 'variable', categories: ['חשבונות'] },
      { name: 'תחבורה', amount: 2000, spent: 900, futureSpent: 490, kind: 'variable', categories: ['תחבורה'] },
      { name: 'הלוואות', amount: 7087, spent: 6662, futureSpent: 0, kind: 'fixed', categories: ['הלוואות'] },
      { name: 'חסכונות', amount: 1000, spent: 1150, futureSpent: 0, kind: 'savings', categories: ['חסכונות'] },
    ];
    const text = await buildSummaryMessage('2026-12', {
      buckets: mockBuckets,
      latestLog: { createdAt: new Date('2026-12-20T10:00:00+02:00'), errors: [] },
      now,
    });

    assert.ok(text.includes('קצב חודש: 65% (יום 20/31)'));
    assert.ok(text.includes('⏳ <b>צפוי בהמשך החודש:</b> ₪490'));
    assert.ok(text.indexOf('🔴 <b>בריאות</b>') < text.indexOf('🟡 <b>חשבונות</b>'));
    assert.ok(text.includes('🟢 תקינות (2):'));
    assert.ok(text.includes('אוכל 50%'));
    assert.ok(text.includes('תחבורה 45%'));
    assert.ok(text.includes('🟢 בתקציב (1):\n• הלוואות 94%'));
    assert.ok(text.includes('🟢 תקינות (2):\n• '));
    assert.ok(!text.includes(' · '));
    assert.ok(text.includes('🔵 <b>חסכונות</b>'));
  });
});
