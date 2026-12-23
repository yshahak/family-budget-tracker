import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeTransfersPlan, formatTransfersMessage, maybeSendLowBalanceAlert, nextSalaryDates,
} from '../src/transfers.mjs';

const NOW = new Date('2026-12-23T12:00:00+02:00');
const fresh = '2026-12-23T09:00:00Z';
const accounts = (h, m, l) => [
  { company: 'hapoalim', accountNumber: '0464', balance: h, updatedAt: fresh },
  { company: 'mizrahi', accountNumber: '5926', balance: m, updatedAt: fresh },
  { company: 'leumi', accountNumber: '9173', balance: l, updatedAt: fresh },
];
const card = (accountNumber, processedDate, chargedAmount, extra = {}) => ({
  accountNumber, processedDate, date: '2026-12-10T00:00:00.000Z', chargedAmount, ...extra,
});

function fakeDb(data = {}) {
  const store = data;
  const col = name => (store[name] ??= []);
  return {
    store,
    collection: name => ({
      doc(id) {
        return { id, _col: name, async delete() { store[name] = col(name).filter(d => d.id !== id); } };
      },
    }),
    async runTransaction(fn) {
      return fn({
        async get(ref) { const d = col(ref._col).find(x => x.id === ref.id); return { exists: !!d }; },
        set(ref, v) { col(ref._col).push({ ...v, id: ref.id }); },
      });
    },
  };
}

describe('next salary dates', () => {
  test('Mizrahi 1st, Leumi last day of month', () => {
    assert.deepEqual(nextSalaryDates(NOW), { mizrahi: '2027-01-01', leumi: '2026-12-31', household: '2026-12-31' });
  });
});

describe('salary accounts', () => {
  test('surplus recommends transfer to Hapoalim rounded down to 100', () => {
    const plan = computeTransfersPlan({
      accounts: accounts(10000, 9000, 500),
      cardTxns: [card('9923', '2027-01-02T22:00:00Z', -3000)],
      now: NOW,
    });
    const m = plan.accounts.mizrahi;
    // 9000 - (3000 card + 784 loan) - 1500 buffer = 3716 -> 3700
    assert.equal(m.upcomingTotal, 3784);
    assert.equal(m.net, 3716);
    assert.equal(m.transferToHapoalim, 3700);
    assert.equal(m.shortfall, 0);
  });

  test('net below 100 recommends no transfer', () => {
    const plan = computeTransfersPlan({ accounts: accounts(0, 3784 + 1500 + 50, 0), cardTxns: [card('9923', '2027-01-02T22:00:00Z', -3000)], now: NOW });
    assert.equal(plan.accounts.mizrahi.net, 50);
    assert.equal(plan.accounts.mizrahi.transferToHapoalim, 0);
  });

  test('shortfall before debit is flagged', () => {
    const plan = computeTransfersPlan({
      accounts: accounts(10000, 137.5, 644.34),
      cardTxns: [card('9923', '2027-01-02T22:00:00Z', -4133.23), card('5157', '2027-01-01T22:00:00Z', -2736.82)],
      now: NOW,
    });
    const m = plan.accounts.mizrahi;
    assert.equal(m.shortfall, Math.ceil(4133.23 + 784 + 1500 - 137.5));
    assert.equal(m.transferToHapoalim, 0);
    const l = plan.accounts.leumi;
    // Leumi loans 867 + 1550 minus 2400 standing order from Hapoalim
    assert.equal(l.upcomingTotal, Math.round((2736.82 + 867 + 1550 - 2400) * 100) / 100);
    assert.ok(l.items.some(i => i.kind === 'incoming' && i.amount === -2400));
    assert.ok(l.shortfall > 0);
    const msg = formatTransfersMessage(plan);
    assert.match(msg, /חוסר של/);
  });

  test('ignored rows and already billed rows are not upcoming', () => {
    const plan = computeTransfersPlan({
      accounts: accounts(0, 10000, 0),
      cardTxns: [
        card('9923', '2027-01-02T22:00:00Z', -100, { ignored: true }),
        card('9923', '2026-12-01T22:00:00Z', -5000),
        card('9923', '2027-02-02T22:00:00Z', -5000),
      ],
      now: NOW,
    });
    assert.equal(plan.accounts.mizrahi.upcomingTotal, 784);
  });

  test('missing and stale balances are flagged', () => {
    const acc = accounts(1000, 1000, 1000);
    acc[1].updatedAt = '2026-12-21T00:00:00Z'; // > 36h
    acc.pop();
    const plan = computeTransfersPlan({ accounts: acc, cardTxns: [], now: NOW });
    assert.equal(plan.accounts.mizrahi.stale, true);
    assert.equal(plan.accounts.leumi.missing, true);
    assert.equal(plan.accounts.leumi.shortfall, 0);
    assert.match(formatTransfersMessage(plan), /אין נתון/);
  });
});

describe('mortgage bank switch', () => {
  const txns = [];
  test('mortgage on Hapoalim by default (15th is after the next salary on 23/12 -> not in window)', () => {
    const plan = computeTransfersPlan({ accounts: accounts(20000, 5000, 5000), cardTxns: txns, now: NOW });
    assert.equal(plan.mortgageBank, 'hapoalim');
    assert.ok(!plan.accounts.mizrahi.items.some(i => i.label.includes('משכנתא')));
  });

  test('on 05/01 the 15th mortgage counts on Hapoalim, and moves to Mizrahi when switched', () => {
    const now = new Date('2027-01-05T12:00:00+02:00');
    const a = computeTransfersPlan({ accounts: accounts(20000, 5000, 5000), cardTxns: txns, now });
    assert.ok(a.accounts.hapoalim.items.some(i => i.label.includes('משכנתא') && i.amount === 6980));
    assert.ok(a.accounts.hapoalim.items.some(i => i.label.includes('מנורה')));
    assert.ok(!a.accounts.mizrahi.items.some(i => i.label.includes('משכנתא')));
    const b = computeTransfersPlan({ accounts: accounts(20000, 5000, 5000), cardTxns: txns, now, config: { mortgageBank: 'mizrahi' } });
    assert.ok(!b.accounts.hapoalim.items.some(i => i.label.includes('משכנתא')));
    assert.ok(b.accounts.mizrahi.items.some(i => i.label.includes('משכנתא') && i.amount === 6980));
    assert.equal(a.accounts.hapoalim.upcomingTotal - b.accounts.hapoalim.upcomingTotal, 6980);
  });
});

describe('Hapoalim money-market recommendation', () => {
  test('>= 5000 rounds down to nearest 1000; Hapoalim cards exclude 9923/5157/0046', () => {
    const plan = computeTransfersPlan({
      accounts: accounts(32132.43, 6300, 4250),
      cardTxns: [
        card('4293', '2027-01-01T22:00:00Z', -843),
        card('6279', '2027-01-09T22:00:00Z', -1600), // after horizon
        card('0046', '2026-12-30T22:00:00Z', -250),
        card('9923', '2027-01-02T22:00:00Z', -4000),
        card('5157', '2027-01-01T22:00:00Z', -2700),
      ],
      now: NOW,
    });
    const h = plan.accounts.hapoalim;
    assert.equal(h.upcomingTotal, 843 + 8750);
    assert.equal(h.transfersIn, 0);
    assert.equal(h.projectedAvailable, Math.round((32132.43 - 9593 - 5000) * 100) / 100);
    assert.equal(h.moneyMarketRecommendation, 17000);
    assert.match(formatTransfersMessage(plan), /אפשר להכניס ₪17,000 לקרן כספית/);
  });

  test('< 5000 available -> no recommendation', () => {
    const plan = computeTransfersPlan({ accounts: accounts(15000, 2300, 1550), cardTxns: [], now: NOW });
    assert.equal(plan.accounts.hapoalim.projectedAvailable, 15000 - 8750 - 5000);
    assert.equal(plan.accounts.hapoalim.moneyMarketRecommendation, 0);
  });

  test('recommended transfers into Hapoalim are added', () => {
    const plan = computeTransfersPlan({ accounts: accounts(10000, 20000, 100), cardTxns: [], now: NOW });
    const m = plan.accounts.mizrahi;
    assert.equal(m.transferToHapoalim, Math.floor((20000 - 784 - 1500) / 100) * 100);
    assert.equal(plan.accounts.hapoalim.transfersIn, m.transferToHapoalim);
  });
});

describe('card minimums and message', () => {
  test('plan includes card minimums for 9923 and 5157', () => {
    const plan = computeTransfersPlan({
      accounts: accounts(1, 1, 1),
      cardTxns: [card('9923', '2027-01-02T22:00:00Z', -2100, { date: '2026-12-05T10:00:00Z', originalCurrency: 'ILS' })],
      now: NOW,
    });
    assert.deepEqual(plan.cardMinimums.map(c => c.accountNumber), ['9923', '5157']);
    assert.equal(plan.cardMinimums[0].spent, 2100);
    assert.match(formatTransfersMessage(plan), /מינימום כרטיסים/);
  });
});

describe('low-balance alert', () => {
  test('alerts once per bank per day on shortfall only', async () => {
    const db = fakeDb({});
    const sent = [];
    const plan = computeTransfersPlan({
      accounts: accounts(30000, 100, 20000),
      cardTxns: [card('9923', '2027-01-02T22:00:00Z', -4000)],
      now: NOW,
    });
    assert.ok(plan.accounts.mizrahi.shortfall > 0);
    assert.equal(plan.accounts.leumi.shortfall, 0);
    const send = async t => { sent.push(t); };
    assert.deepEqual(await maybeSendLowBalanceAlert({ plan, now: NOW, db, send }), ['mizrahi']);
    assert.deepEqual(await maybeSendLowBalanceAlert({ plan, now: NOW, db, send }), []);
    assert.equal(sent.length, 1);
    assert.equal(db.store.budget_alerts[0].id, 'low_balance_mizrahi_2026-12-23');
    // next day -> allowed again
    const tomorrow = new Date('2026-12-24T12:00:00+02:00');
    assert.deepEqual(await maybeSendLowBalanceAlert({ plan, now: tomorrow, db, send }), ['mizrahi']);
  });

  test('failed send releases the dedup doc', async () => {
    const db = fakeDb({});
    const plan = computeTransfersPlan({ accounts: accounts(0, 0, 0), cardTxns: [], now: NOW });
    await assert.rejects(maybeSendLowBalanceAlert({ plan, now: NOW, db, send: async () => { throw new Error('tg'); } }));
    assert.equal((db.store.budget_alerts ?? []).length, 0);
  });
});

test('Hapoalim projected available reserves shortfall top-ups for Mizrahi/Leumi', () => {
  const plan = computeTransfersPlan({
    accounts: accounts(32132.43, 137.5, 644.34),
    cardTxns: [card('9923', '2027-01-02T22:00:00Z', -4133.23), card('5157', '2027-01-01T22:00:00Z', -2736.82)],
    now: NOW,
  });
  const h = plan.accounts.hapoalim;
  const topUps = plan.accounts.mizrahi.shortfall + plan.accounts.leumi.shortfall;
  assert.ok(topUps > 0);
  assert.equal(h.topUpsOut, topUps);
  assert.equal(h.projectedAvailable, Math.round((32132.43 - topUps - h.upcomingTotal - 5000) * 100) / 100);
});
