import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {
  extractBankBalances, saveBankBalances, transactionResults, formatBankBalancesLine, isBalanceStale,
  computeCardMinimums, formatCardMinimumsLine, cardMinimumAlertText, maybeSendCardMinimumAlert, CARD_MINIMUMS,
} from '../src/accounts.mjs';
import { mountBudgetApi } from '../src/budget-api.mjs';
import { buildSummaryMessage } from '../src/status.mjs';

const NOW = new Date('2026-12-22T12:00:00+02:00');

// In-memory Firestore stand-in supporting get / where / doc / runTransaction.
function fakeDb(data) {
  const store = data;
  const col = name => (store[name] ??= []);
  const collection = name => ({
    async get() { return { docs: col(name).map(({ id, ...rest }) => ({ id, data: () => rest })) }; },
    where() { return this; },
    doc(id) {
      return {
        id, _col: name,
        async set(v, opts) {
          const arr = col(name); const i = arr.findIndex(d => d.id === id);
          if (i >= 0) arr[i] = { ...(opts?.merge ? arr[i] : {}), ...v, id }; else arr.push({ ...v, id });
        },
        async delete() { store[name] = col(name).filter(d => d.id !== id); },
      };
    },
  });
  return {
    collection,
    async runTransaction(fn) {
      return fn({
        async get(ref) { const d = col(ref._col).find(x => x.id === ref.id); return { exists: !!d }; },
        set(ref, v) { col(ref._col).push({ ...v, id: ref.id }); },
      });
    },
  };
}

describe('bank balances', () => {
  test('extracts finite numeric balances from bank results only', () => {
    const out = extractBankBalances([
      { owner: 'yaakov', company: 'hapoalim', accountNumber: '12-345-0464', txns: [], balance: 31500.5 },
      { owner: 'yaakov', company: 'hapoalim', accountNumber: 'x', txns: [], balance: undefined },
      { owner: 'yaakov', company: 'hapoalim', accountNumber: 'y', txns: [], balance: NaN },
      { owner: 'yaakov', company: 'max', accountNumber: '9923', txns: [], balance: 100 },
    ], NOW);
    assert.equal(out.length, 1);
    assert.deepEqual(out[0], { id: 'hapoalim_12-345-0464', company: 'hapoalim', owner: 'yaakov', accountNumber: '12-345-0464', balance: 31500.5, updatedAt: NOW, includedPending: [] });
  });

  test('saves to bank_accounts and not to budget_transactions', async () => {
    const db = fakeDb({});
    await saveBankBalances([{ owner: 'o', company: 'hapoalim', accountNumber: '0464', balance: 100 }], { db, now: NOW });
    await saveBankBalances([{ owner: 'o', company: 'hapoalim', accountNumber: '0464', balance: 250 }], { db, now: NOW });
    assert.equal(db.collection, db.collection);
    const snap = await db.collection('bank_accounts').get();
    assert.equal(snap.docs.length, 1);
    assert.equal(snap.docs[0].data().balance, 250);
    assert.equal((await db.collection('budget_transactions').get()).docs.length, 0);
  });

  test('formats line and flags balances older than 24h', () => {
    assert.equal(isBalanceStale(new Date(NOW.getTime() - 23 * 3600e3), NOW), false);
    assert.equal(isBalanceStale(new Date(NOW.getTime() - 25 * 3600e3), NOW), true);
    const fresh = formatBankBalancesLine([{ company: 'hapoalim', balance: 31500, updatedAt: new Date(NOW.getTime() - 3600e3) }], NOW);
    assert.ok(fresh.includes('• פועלים: ₪31,500'));
    assert.ok(fresh.startsWith('🏦 <b>יתרות:</b>\n'));
    assert.ok(!fresh.includes('⚠️'));
    const stale = formatBankBalancesLine([{ company: 'hapoalim', balance: 31500, updatedAt: new Date(NOW.getTime() - 30 * 3600e3) }], NOW);
    assert.ok(stale.includes('⚠️'));
    assert.ok(stale.includes('ישן'));
    assert.equal(formatBankBalancesLine([], NOW), null);
  });
});

describe('card minimums', () => {
  const txns = [
    { accountNumber: '9923', date: '2026-12-05T10:00:00Z', chargedAmount: -1200, originalCurrency: 'ILS' },
    { accountNumber: '9923', date: '2026-12-06T10:00:00Z', chargedAmount: -300 },
    { accountNumber: '9923', date: '2026-12-07T10:00:00Z', chargedAmount: -900, originalCurrency: 'USD' }, // FX
    { accountNumber: '9923', date: '2026-12-08T10:00:00Z', chargedAmount: -500, ignored: true },
    { accountNumber: '9923', date: '2026-12-09T10:00:00Z', chargedAmount: -500, category: 'התעלם' },
    { accountNumber: '9923', date: '2026-11-20T10:00:00Z', chargedAmount: -5000 }, // previous month
    { accountNumber: '9923', date: '2026-12-28T10:00:00Z', chargedAmount: -700 }, // future-dated
    { accountNumber: '9923', date: '2026-12-10T10:00:00Z', chargedAmount: 100 }, // refund nets down
    { accountNumber: '5157', date: '2026-12-11T10:00:00Z', chargedAmount: -3200 },
    { accountNumber: '2814', date: '2026-12-11T10:00:00Z', chargedAmount: -9999 },
  ];

  test('ILS-only, ignores FX/ignored/other months/future, met vs short', () => {
    const [max, isra] = computeCardMinimums(txns, { now: NOW });
    assert.equal(max.accountNumber, '9923');
    assert.equal(max.spent, 1400);
    assert.equal(max.target, 2000);
    assert.equal(max.remaining, 600);
    assert.equal(max.met, false);
    assert.equal(max.month, '2026-12');
    assert.equal(isra.spent, 3200);
    assert.equal(isra.remaining, 0);
    assert.equal(isra.met, true);
    assert.deepEqual(CARD_MINIMUMS.map(c => c.target), [2000, 3000]);
  });

  test('progress line', () => {
    const line = formatCardMinimumsLine(computeCardMinimums(txns, { now: NOW }));
    assert.ok(line.includes('מקס 9923: ₪1,400 / ₪2,000'));
    assert.ok(line.includes('ישראכרט 5157: ₪3,200 / ₪3,000 ✅'));
  });

  test('/status appends injected extra lines', async () => {
    const text = await buildSummaryMessage('2026-12', { buckets: [], latestLog: null, now: NOW, extraLines: ['💳 <b>מינימום כרטיסים:</b> x'] });
    assert.ok(text.includes('💳 <b>מינימום כרטיסים:</b> x'));
  });
});

describe('25th-of-month alert', () => {
  const short = [
    { accountNumber: '9923', label: 'מקס 9923', target: 2000, spent: 1400, remaining: 600, met: false },
    { accountNumber: '5157', label: 'ישראכרט 5157', target: 3000, spent: 3200, remaining: 0, met: true },
  ];
  const met = short.map(m => ({ ...m, met: true, remaining: 0 }));

  test('silent before the 25th, silent when met, text when short on/after 25th', () => {
    assert.equal(cardMinimumAlertText(short, new Date('2026-12-24T21:00:00+02:00')), null);
    assert.equal(cardMinimumAlertText(met, new Date('2026-12-25T21:00:00+02:00')), null);
    const t = cardMinimumAlertText(short, new Date('2026-12-25T21:00:00+02:00'));
    assert.ok(t.includes('מקס 9923') && t.includes('חסר ₪600'));
    assert.ok(!t.includes('5157'));
    assert.ok(cardMinimumAlertText(short, new Date('2026-12-27T21:00:00+02:00')));
  });

  test('fires once per month', async () => {
    const db = fakeDb({});
    const sent = [];
    const send = async t => { sent.push(t); };
    const d25 = new Date('2026-12-25T21:00:00+02:00');
    assert.equal(await maybeSendCardMinimumAlert({ now: new Date('2026-12-24T21:00:00+02:00'), db, send, minimums: short }), null);
    assert.ok(await maybeSendCardMinimumAlert({ now: d25, db, send, minimums: short }));
    assert.equal(await maybeSendCardMinimumAlert({ now: new Date('2026-12-26T21:00:00+02:00'), db, send, minimums: short }), null);
    assert.equal(await maybeSendCardMinimumAlert({ now: d25, db, send, minimums: met }), null);
    assert.equal(sent.length, 1);
  });
});

describe('GET /api/accounts', () => {
  test('returns accounts and cardMinimums, requires token', async () => {
    process.env.BUDGET_READ_TOKEN = 'test-read-token';
    const db = fakeDb({
      bank_accounts: [{ id: 'hapoalim_0464', company: 'hapoalim', owner: 'o', accountNumber: '0464', balance: 31500, updatedAt: new Date() }],
      budget_transactions: [{ id: 'a', accountNumber: '9923', date: new Date().toISOString(), chargedAmount: -500 }],
    });
    const app = express();
    mountBudgetApi(app, db);
    const server = app.listen(0);
    const port = server.address().port;
    try {
      const unauth = await fetch('http://127.0.0.1:' + port + '/api/accounts');
      assert.equal(unauth.status, 401);
      const res = await fetch('http://127.0.0.1:' + port + '/api/accounts', { headers: { authorization: 'Bearer test-read-token' } });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(Array.isArray(body.accounts) && Array.isArray(body.cardMinimums));
      assert.equal(body.accounts[0].id, 'hapoalim_0464');
      assert.equal(body.accounts[0].balance, 31500);
      assert.equal(body.accounts[0].stale, false);
      assert.equal(body.cardMinimums.length, 2);
      for (const k of ['accountNumber', 'label', 'target', 'spent', 'remaining', 'met', 'month']) assert.ok(k in body.cardMinimums[0], k);
    } finally {
      server.close();
    }
  });
});

describe('balance-only bank profiles (Mizrahi)', () => {
  const results = [
    { owner: 'yaakov', company: 'hapoalim', accountNumber: '0464', balance: 1000, txns: [{ description: 'a' }], balanceOnly: false },
    { owner: 'yaakov-mizrahi', company: 'mizrahi', accountNumber: '123-5926', balance: 74.69,
      txns: [{ description: 'transfer' }, { description: 'salary' }], balanceOnly: true },
  ];

  test('balanceOnly results are excluded from transaction processing', () => {
    const kept = transactionResults(results);
    assert.deepEqual(kept.map(r => r.company), ['hapoalim']);
    assert.deepEqual(transactionResults(undefined), []);
  });

  test('balanceOnly Mizrahi balance is saved to bank_accounts with the Hapoalim schema, nothing to budget_transactions', async () => {
    const db = fakeDb({});
    const saved = await saveBankBalances(results, { db, now: NOW });
    assert.deepEqual(saved.map(b => b.id).sort(), ['hapoalim_0464', 'mizrahi_123-5926']);
    const snap = await db.collection('bank_accounts').get();
    const miz = snap.docs.find(d => d.id === 'mizrahi_123-5926').data();
    assert.deepEqual(miz, { company: 'mizrahi', owner: 'yaakov-mizrahi', accountNumber: '123-5926', balance: 74.69, updatedAt: NOW, outgoingTransfers: [] });
    const tx = await db.collection('budget_transactions').get();
    assert.equal(tx.docs.length, 0);
    // the pipeline only iterates non-balanceOnly results, so Mizrahi txns never reach dedup/saveTxn
    assert.equal(transactionResults(results).some(r => r.company === 'mizrahi'), false);
  });

  test('balance line shows Mizrahi next to Hapoalim', () => {
    const line = formatBankBalancesLine(extractBankBalances(results, NOW), NOW);
    assert.match(line, /פועלים/);
    assert.match(line, /מזרחי/);
  });

  test('config defines mizrahi as balanceOnly, active only with MIZRAHI_USER and MIZRAHI_PASS', async () => {
    const src = await import('node:fs').then(fs => fs.readFileSync(new URL('../src/config.mjs', import.meta.url), 'utf8'));
    assert.match(src, /company: 'mizrahi',[\s\S]*?balanceOnly: true,[\s\S]*?MIZRAHI_USER[\s\S]*?MIZRAHI_PASS/);
    const pipe = await import('node:fs').then(fs => fs.readFileSync(new URL('../src/pipeline.mjs', import.meta.url), 'utf8'));
    assert.match(pipe, /of transactionResults\(accounts\)/);
  });
});

describe('balance-only bank profiles (Leumi)', () => {
  const results = [
    { owner: 'yaakov', company: 'hapoalim', accountNumber: '0464', balance: 1000, txns: [{ description: 'a' }], balanceOnly: false },
    { owner: 'yaakov-mizrahi', company: 'mizrahi', accountNumber: '123-5926', balance: 74.69, txns: [], balanceOnly: true },
    { owner: 'ester-leumi', company: 'leumi', accountNumber: '111-2221_73', balance: 644.34,
      txns: [{ description: 'salary' }], balanceOnly: true },
  ];

  test('balanceOnly Leumi is excluded from transaction processing', () => {
    assert.deepEqual(transactionResults(results).map(r => r.company), ['hapoalim']);
  });

  test('balanceOnly Leumi balance is saved to bank_accounts, nothing to budget_transactions', async () => {
    const db = fakeDb({});
    const saved = await saveBankBalances(results, { db, now: NOW });
    assert.deepEqual(saved.map(b => b.id).sort(), ['hapoalim_0464', 'leumi_111-2221_73', 'mizrahi_123-5926']);
    const snap = await db.collection('bank_accounts').get();
    const leu = snap.docs.find(d => d.id === 'leumi_111-2221_73').data();
    assert.deepEqual(leu, { company: 'leumi', owner: 'ester-leumi', accountNumber: '111-2221_73', balance: 644.34, updatedAt: NOW, outgoingTransfers: [] });
    assert.equal((await db.collection('budget_transactions').get()).docs.length, 0);
  });

  test('balance line shows Hapoalim, Mizrahi and Leumi', () => {
    const line = formatBankBalancesLine(extractBankBalances(results, NOW), NOW);
    for (const l of ['פועלים', 'מזרחי', '• לאומי: ₪644']) assert.ok(line.includes(l), l);
    assert.ok(!line.includes('⚠️'));
  });

  test('config defines leumi as balanceOnly, active only with LEUMI_USER and LEUMI_PASS', async () => {
    const src = await import('node:fs').then(fs => fs.readFileSync(new URL('../src/config.mjs', import.meta.url), 'utf8'));
    assert.match(src, /company: 'leumi',[\s\S]*?balanceOnly: true,[\s\S]*?LEUMI_USER[\s\S]*?LEUMI_PASS/);
  });

  test('/scrape-banks and /scrape-hapoalim include leumi', async () => {
    const src = await import('node:fs').then(fs => fs.readFileSync(new URL('../src/index.mjs', import.meta.url), 'utf8'));
    assert.match(src, /companies: \[\s*'mizrahi',\s*'leumi'\s*\]/);
    assert.match(src, /companies: \[\s*'hapoalim',\s*'mizrahi',\s*'leumi'\s*\]/);
  });
});
