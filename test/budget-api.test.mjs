import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { Timestamp } from '@google-cloud/firestore';
import {
  requireBudgetReadToken, mountBudgetApi, parseTransactionQuery, filterTransactions, serialize, toDate,
} from '../src/budget-api.mjs';

// Minimal in-memory stand-in for Firestore: { collection: [{ id, ...data }] }
function fakeDb(data) {
  return {
    collection(name) {
      return { async get() { return { docs: (data[name] ?? []).map(({ id, ...rest }) => ({ id, data: () => rest })) }; } };
    },
  };
}

const DATA = {
  budget_transactions: [
    // Israel-midnight 1 Dec 2026 stored as UTC (30 Nov 22:00Z) -> belongs to December
    { id: 'a', date: '2026-11-30T22:00:00.000Z', createdAt: Timestamp.fromDate(new Date('2026-12-01T10:00:00Z')), description: 'שופרסל', chargedAmount: -120, accountNumber: '9923', category: 'אוכל' },
    { id: 'b', date: '2026-12-10T22:00:00.000Z', createdAt: '2026-12-11T08:00:00.000Z', description: 'ישן', chargedAmount: -5, accountNumber: '5157', category: 'התעלם' },
    { id: 'c', date: '2026-12-12T22:00:00.000Z', createdAt: '2026-12-13T08:00:00.000Z', description: 'מוסתר', chargedAmount: -7, accountNumber: '9923', category: 'שונות', ignored: true },
    { id: 'd', date: '2026-11-15T22:00:00.000Z', createdAt: '2026-11-16T08:00:00.000Z', description: 'נובמבר', chargedAmount: -50, accountNumber: '9923', category: 'תחבורה' },
    { id: 'e', date: '2026-12-19T22:00:00.000Z', createdAt: '2026-12-20T08:00:00.000Z', description: 'ביטוח לאומי', chargedAmount: -320, accountNumber: '9923', category: 'הלוואות', type: 'installments', installments: { number: 1, total: 24 }, memo: 'תשלום 1 מתוך 24' },
    // future-dated installment
    { id: 'f', date: '2027-01-19T22:00:00.000Z', createdAt: '2026-12-20T08:00:00.000Z', description: 'עתידי', chargedAmount: -320, accountNumber: '9923', category: 'הלוואות' },
  ],
  budget_amounts: [{ id: 'הלוואות', amount: 14104 }, { id: 'אוכל', amount: 7000 }],
  budget_rules: [
    { id: 'r1', pattern: 'ביטוח לאומי', category: 'הלוואות', createdBy: 'manual', updatedAt: Timestamp.fromDate(new Date('2026-12-16T09:00:00Z')) },
    { id: 'r2', pattern: 'שופרסל', category: 'אוכל', createdBy: 'manual', updatedAt: '2026-10-10T17:34:53.395Z' },
  ],
  scrape_logs: [
    { id: '2026-12-18T08:00:00.000Z', createdAt: '2026-12-18T08:00:00.000Z', totalNew: 1, errors: [] },
    { id: '2026-12-20T08:00:00.000Z', createdAt: Timestamp.fromDate(new Date('2026-12-20T08:00:00Z')), totalNew: 3, errors: [] },
    { id: '2026-12-19T08:00:00.000Z', createdAt: '2026-12-19T08:00:00.000Z', totalNew: 2, errors: [] },
  ],
};

let server, base;
before(async () => {
  const app = express();
  app.use(express.json());
  mountBudgetApi(app, fakeDb(DATA));
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => server.close());
beforeEach(() => {
  process.env.BUDGET_READ_TOKEN = 'budget-secret';
  process.env.SMS_RELAY_TOKEN = 'write-secret';
  process.env.SMS_READ_TOKEN = 'read-secret';
});

const get = (path, headers = { authorization: 'Bearer budget-secret' }, method = 'GET') =>
  fetch(base + path, { method, headers });

describe('auth', () => {
  test('accepts Bearer and x-api-key', async () => {
    assert.equal((await get('/api/budgets')).status, 200);
    assert.equal((await get('/api/budgets', { 'x-api-key': 'budget-secret' })).status, 200);
  });
  test('rejects missing or wrong token', async () => {
    assert.equal((await get('/api/budgets', {})).status, 401);
    assert.equal((await get('/api/budgets', { authorization: 'Bearer nope' })).status, 401);
    assert.equal((await get('/api/budgets', { 'x-api-key': 'write-secret' })).status, 401);
  });
  test('fail closed when unset, empty, or colliding with an SMS token', async () => {
    delete process.env.BUDGET_READ_TOKEN;
    assert.equal((await get('/api/budgets', {})).status, 503);
    assert.equal((await get('/api/budgets')).status, 503);
    process.env.BUDGET_READ_TOKEN = '';
    assert.equal((await get('/api/budgets', { authorization: 'Bearer ' })).status, 503);
    process.env.BUDGET_READ_TOKEN = 'write-secret';
    assert.equal((await get('/api/transactions', { authorization: 'Bearer write-secret' })).status, 503);
    process.env.BUDGET_READ_TOKEN = 'read-secret';
    assert.equal((await get('/api/rules', { 'x-api-key': 'read-secret' })).status, 503);
  });
  test('GET only', async () => {
    for (const m of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      assert.equal((await get('/api/transactions', { authorization: 'Bearer budget-secret' }, m)).status, 405);
    }
    assert.equal((await get('/api/transactions', {}, 'POST')).status, 401);
  });
  test('middleware unit: next only with the right token', () => {
    let called = false, status = 200;
    const res = { status(c) { status = c; return this; }, json() { return this; } };
    requireBudgetReadToken({ headers: { 'x-api-key': 'budget-secret' } }, res, () => { called = true; });
    assert.equal(called, true);
    assert.equal(status, 200);
  });
});

describe('GET /api/transactions', () => {
  test('month uses the Asia/Jerusalem calendar month of date', async () => {
    const r = await (await get('/api/transactions?month=2026-12')).json();
    assert.equal(r.ok, true);
    assert.deepEqual(r.transactions.map(t => t.id).sort(), ['a', 'e']);
    const a = r.transactions.find(t => t.id === 'a');
    assert.equal(a.createdAt, '2026-12-01T10:00:00.000Z'); // Timestamp -> ISO
    assert.equal(a.docId, 'a');
  });
  test('includeIgnored=true returns ignored rows', async () => {
    const r = await (await get('/api/transactions?month=2026-12&includeIgnored=true')).json();
    assert.deepEqual(r.transactions.map(t => t.id).sort(), ['a', 'b', 'c', 'e']);
  });
  test('account and category filters', async () => {
    let r = await (await get('/api/transactions?month=2026-12&includeIgnored=true&account=5157')).json();
    assert.deepEqual(r.transactions.map(t => t.id), ['b']);
    r = await (await get('/api/transactions?month=2026-12&category=' + encodeURIComponent('הלוואות'))).json();
    assert.deepEqual(r.transactions.map(t => t.id), ['e']);
    assert.deepEqual(r.transactions[0].installments, { number: 1, total: 24 });
  });
  test('newest first, limit and truncated flag', async () => {
    const r = await (await get('/api/transactions?month=2026-12&limit=1')).json();
    assert.deepEqual(r.transactions.map(t => t.id), ['e']);
    assert.equal(r.totalMatched, 2);
    assert.equal(r.truncated, true);
  });
  test('days and since filter by date and keep future-dated rows', async () => {
    const since = encodeURIComponent('2026-12-01T00:00:00Z');
    let r = await (await get('/api/transactions?since=' + since)).json();
    assert.deepEqual(r.transactions.map(t => t.id), ['f', 'e']);
    r = await (await get('/api/transactions?days=365')).json();
    assert.ok(r.transactions.some(t => t.id === 'f'));
  });
  test('default is last 30 days', () => {
    const f = parseTransactionQuery({}, new Date('2026-12-20T00:00:00Z'));
    assert.equal(f.range.mode, 'days');
    assert.equal(f.range.days, 30);
    assert.equal(f.range.start.toISOString(), '2026-11-20T00:00:00.000Z');
  });
  test('bad params -> 400', async () => {
    for (const q of ['month=2026-13', 'month=dec', 'days=0', 'days=abc', 'since=garbage', 'month=2026-12&days=3', 'includeIgnored=maybe', 'limit=0']) {
      const res = await get('/api/transactions?' + q);
      assert.equal(res.status, 400, q);
    }
  });
  test('days is capped at 365', () => {
    assert.equal(parseTransactionQuery({ days: '999' }).error, undefined);
    assert.equal(parseTransactionQuery({ days: '999' }).range.days, 365);
  });
});

describe('other endpoints', () => {
  test('GET /api/budgets', async () => {
    const r = await (await get('/api/budgets')).json();
    assert.deepEqual(r.budgets, { 'הלוואות': 14104, 'אוכל': 7000 });
  });
  test('GET /api/rules serializes Timestamps', async () => {
    const r = await (await get('/api/rules')).json();
    assert.equal(r.count, 2);
    const r1 = r.rules.find(x => x.id === 'r1');
    assert.equal(r1.updatedAt, '2026-12-16T09:00:00.000Z');
    assert.equal(r1.pattern, 'ביטוח לאומי');
    assert.equal(r.rules.find(x => x.id === 'r2').updatedAt, '2026-10-10T17:34:53.395Z');
  });
  test('GET /api/scrape-logs newest first with limit', async () => {
    let r = await (await get('/api/scrape-logs')).json();
    assert.deepEqual(r.logs.map(l => l.id), ['2026-12-20T08:00:00.000Z', '2026-12-19T08:00:00.000Z', '2026-12-18T08:00:00.000Z']);
    assert.equal(r.logs[0].createdAt, '2026-12-20T08:00:00.000Z');
    r = await (await get('/api/scrape-logs?limit=1')).json();
    assert.equal(r.logs.length, 1);
    assert.equal((await get('/api/scrape-logs?limit=x')).status, 400);
  });
});

describe('helpers', () => {
  test('toDate handles Timestamp, ISO string, Date, invalid', () => {
    assert.equal(toDate(Timestamp.fromDate(new Date('2026-01-01T00:00:00Z'))).toISOString(), '2026-01-01T00:00:00.000Z');
    assert.equal(toDate('2026-01-01T00:00:00Z').toISOString(), '2026-01-01T00:00:00.000Z');
    assert.equal(toDate(new Date('2026-01-01T00:00:00Z')).toISOString(), '2026-01-01T00:00:00.000Z');
    assert.equal(toDate('nope'), null);
    assert.equal(toDate(undefined), null);
  });
  test('serialize is deep and leaves plain objects alone', () => {
    const ts = Timestamp.fromDate(new Date('2026-01-01T00:00:00Z'));
    assert.deepEqual(serialize({ a: ts, b: [{ c: ts }], d: { number: 1, total: 3 }, e: 5 }),
      { a: '2026-01-01T00:00:00.000Z', b: [{ c: '2026-01-01T00:00:00.000Z' }], d: { number: 1, total: 3 }, e: 5 });
  });
  test('filterTransactions ignores rows by flag or category', () => {
    const f = parseTransactionQuery({ month: '2026-12' });
    assert.deepEqual(filterTransactions(DATA.budget_transactions, f).map(t => t.id).sort(), ['a', 'e']);
  });
});
