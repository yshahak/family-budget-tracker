import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createStandingOrderCategorizer, inferStandingOrderCategory, repairPendingStandingOrders,
} from '../src/standing-order-category.mjs';
import { runFridayHapoalim } from '../src/friday-hapoalim.mjs';

function fakeDb(initial) {
  const data = structuredClone(initial);
  const ref = (col, id) => ({
    col, id,
    get: async () => snapshot(col, id),
  });
  const snapshot = (col, id) => ({
    id,
    exists: data[col]?.[id] !== undefined,
    data: () => data[col]?.[id],
    ref: ref(col, id),
  });
  const query = (col, filters = []) => ({
    doc: id => ref(col, id),
    where: (field, op, value) => query(col, [...filters, [field, value]]),
    get: async () => ({
      docs: Object.keys(data[col] ?? {})
        .filter(id => filters.every(([f, v]) => data[col][id][f] === v))
        .map(id => snapshot(col, id)),
    }),
  });
  return {
    data,
    collection: col => query(col),
    runTransaction: async fn => fn({
      get: r => r.get(),
      set: (r, value) => { data[r.col] ??= {}; data[r.col][r.id] = value; },
      update: (r, value) => { Object.assign(data[r.col][r.id], value); },
    }),
  };
}

const base = { accountNumber: 'test-account', owner: 'yaakov', description: 'הוראת-קבע' };
const completed = (identifier, category, extra = {}) => ({
  ...base, identifier, category, categorySource: 'rule', status: 'completed',
  date: '2026-11-30T22:00:00.000Z', memo: 'recipient', chargedAmount: -100, ...extra,
});
const pending = (identifier, extra = {}) => ({
  ...base, identifier, category: 'חשבונות', categorySource: 'gemini', status: 'pending',
  date: '2026-12-31T22:00:00.000Z', memo: null, chargedAmount: -50, ...extra,
});

test('pending standing orders use settled history of the same account and identifier', async () => {
  const db = fakeDb({ budget_transactions: {
    a: completed(111, 'חסכונות', { categorySource: 'manual' }),
    b: completed('222', 'הלוואות'),
    c: completed(333, 'חשבונות', { accountNumber: 'other-account' }),
    d: completed(444, 'חשבונות', { categorySource: 'gemini' }),
  } });
  const lookup = createStandingOrderCategorizer({ ...base, company: 'hapoalim', getDb: () => db });
  assert.deepEqual(await lookup(pending(111)), { category: 'חסכונות', source: 'rule' });
  assert.deepEqual(await lookup(pending(222)), { category: 'הלוואות', source: 'rule' });
  assert.equal(await lookup(pending(333)), null);
  assert.equal(await lookup(pending(444)), null);
  assert.equal(await lookup(pending(null)), null);
  assert.equal(await lookup(pending(111, { memo: 'settled memo' })), null);
  assert.equal(await lookup(pending(111, { description: 'purchase' })), null);
  const card = createStandingOrderCategorizer({ ...base, company: 'isracard', getDb: () => { throw new Error('unexpected'); } });
  assert.equal(await card(pending(111)), null);
  assert.equal((await lookup(pending(111, { chargedAmount: -50 }))).source, 'rule');
});

test('ambiguous history falls back, and the latest month replaces older categories', () => {
  const history = [
    completed(111, 'הלוואות', { date: '2026-09-30T21:00:00.000Z' }),
    completed(111, 'חסכונות'),
  ];
  assert.equal(inferStandingOrderCategory(history, pending(111), base.accountNumber, base.owner).category, 'חסכונות');
  const ambiguous = [
    completed(111, 'הלוואות', { chargedAmount: -10 }),
    completed(111, 'חסכונות', { chargedAmount: -20 }),
  ];
  assert.equal(inferStandingOrderCategory(ambiguous, pending(111), base.accountNumber, base.owner), null);
  assert.equal(inferStandingOrderCategory(ambiguous, pending(111, { chargedAmount: -10 }), base.accountNumber, base.owner).category, 'הלוואות');
});

test('repairing pending categories preserves manual, tagged, split and settled records', async () => {
  const db = fakeDb({ budget_transactions: {
    old: completed(111, 'חסכונות'),
    wrong: pending(111),
    manual: pending(111, { categorySource: 'manual' }),
    tagged: pending(111, { categorySource: 'muse-tag' }),
    split: pending(111, { splits: [{ category: 'חשבונות', amount: 50 }] }),
    settled: completed(111, 'אחר', { categorySource: 'gemini' }),
    other: pending(111, { accountNumber: 'other-account' }),
  } });
  const lookup = createStandingOrderCategorizer({ ...base, company: 'hapoalim', getDb: () => db });
  assert.equal(await repairPendingStandingOrders({ db, ...base, lookup }), 1);
  const t = db.data.budget_transactions;
  assert.equal(t.wrong.category, 'חסכונות');
  assert.equal(t.wrong.categorySource, 'rule');
  for (const id of ['manual', 'tagged', 'split', 'other']) assert.equal(t[id].category, 'חשבונות');
  assert.equal(t.settled.category, 'אחר');
});

test('Friday card scheduler syncs Hapoalim once and never on other days or near Shabbat', async () => {
  for (const iso of [
    '2026-12-31T10:00:00+02:00',
    '2027-01-02T10:00:00+02:00',
    '2027-01-03T10:00:00+02:00',
    '2027-01-01T08:30:00+02:00',
    '2027-01-01T16:00:00+02:00',
  ]) {
    const db = fakeDb({});
    const result = await runFridayHapoalim({
      db, now: () => new Date(iso),
      runPipeline: () => { throw new Error('unexpected scrape'); },
    });
    assert.equal(result.ran, false);
  }

  const db = fakeDb({ bank_accounts: { h: { company: 'hapoalim', updatedAt: '2026-12-31T10:06:00+02:00' } } });
  const calls = [];
  const args = {
    db, now: () => new Date('2027-01-01T10:01:00+02:00'),
    runPipeline: async options => { calls.push(options); return { errors: [] }; },
  };
  assert.equal((await runFridayHapoalim(args)).ran, true);
  assert.equal((await runFridayHapoalim({ ...args, now: () => new Date('2027-01-01T12:00:00+02:00') })).ran, false);
  assert.deepEqual(calls, [{ companies: ['hapoalim'] }]);

  const fresh = fakeDb({ bank_accounts: { h: { company: 'hapoalim', updatedAt: '2027-01-01T09:00:00+02:00' } } });
  assert.equal((await runFridayHapoalim({ ...args, db: fresh })).ran, false);
  assert.equal(calls.length, 1);
});

test('pending identifiers match beneficiary bank accounts recorded in settled memos', async () => {
  const db = fakeDb({ budget_transactions: {
    a: completed(123456, 'חסכונות', { memo: 'לטובת: savings. עבור: 31-150-000123456   999.' }),
    b: completed(7654321, 'הלוואות', { memo: 'לטובת: bank. עבור: החזר הלוואה 10-621-0017654321.' }),
  } });
  const lookup = createStandingOrderCategorizer({ ...base, company: 'hapoalim', getDb: () => db });
  assert.equal((await lookup(pending(31150123456))).category, 'חסכונות');
  assert.equal((await lookup(pending(10621654321))).category, 'הלוואות');
  assert.equal(await lookup(pending(12150123456)), null);
});
