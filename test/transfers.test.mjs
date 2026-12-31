import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeTransfersPlan, formatTransfersMessage, maybePushTransfersRecommendation, nextSalaryDates,
  salaryHorizon, transfersActions, transfersSignature, formatTransfersDetails,
} from '../src/transfers.mjs';

const NOW = new Date('2026-12-23T12:00:00+02:00');
const JAN1 = new Date('2027-01-01T09:00:00+02:00');
const fresh = '2026-12-23T09:00:00Z';
const freshJan = '2027-01-01T06:30:00Z';
const accounts = (h, m, l, upd = fresh) => [
  { company: 'hapoalim', accountNumber: '0464', balance: h, updatedAt: upd },
  { company: 'mizrahi', accountNumber: '5926', balance: m, updatedAt: upd },
  { company: 'leumi', accountNumber: '9173', balance: l, updatedAt: upd },
];
const card = (accountNumber, processedDate, chargedAmount, extra = {}) => ({
  accountNumber, processedDate, date: '2026-12-10T00:00:00.000Z', chargedAmount, ...extra,
});
const JAN_BILLS = [card('9923', '2027-01-02T22:00:00Z', -4133.23), card('5157', '2027-01-01T22:00:00Z', -2736.82)];

function fakeDb(data = {}) {
  const store = data;
  const col = name => (store[name] ??= []);
  const put = (name, id, v) => { store[name] = col(name).filter(d => d.id !== id); col(name).push({ ...v, id }); };
  return {
    store,
    collection: name => ({
      doc(id) {
        return {
          id, _col: name,
          async delete() { store[name] = col(name).filter(d => d.id !== id); },
          async set(v) { put(name, id, v); },
        };
      },
    }),
    async runTransaction(fn) {
      return fn({
        async get(ref) {
          const d = col(ref._col).find(x => x.id === ref.id);
          return { exists: !!d, data: () => d };
        },
        set(ref, v) { put(ref._col, ref.id, v); },
      });
    },
  };
}

describe('next salary dates and horizons', () => {
  test('Mizrahi 1st, Leumi last day of month', () => {
    assert.deepEqual(nextSalaryDates(NOW), { mizrahi: '2027-01-01', leumi: '2026-12-31', household: '2026-12-31' });
  });

  test('horizon is the day before the next salary strictly after today', () => {
    assert.equal(salaryHorizon('mizrahi', NOW), '2026-12-31');
    assert.equal(salaryHorizon('leumi', NOW), '2026-12-30');
    // on payday the salary of today is not "next": horizon jumps to the day before next month's salary
    assert.equal(salaryHorizon('leumi', new Date('2026-12-31T09:00:00+02:00')), '2027-01-30');
    assert.equal(salaryHorizon('mizrahi', JAN1), '2027-01-31');
    assert.equal(salaryHorizon('leumi', JAN1), '2027-01-30');
  });
});

describe('salary accounts', () => {
  test('surplus recommends transfer to Hapoalim rounded down to 100', () => {
    const plan = computeTransfersPlan({ accounts: accounts(10000, 9000, 500), cardTxns: [], now: NOW });
    const m = plan.accounts.mizrahi;
    // 9000 - 1500 buffer = 7500 (Jan 1 loan is on/after the 01/01 salary -> not reserved before payday)
    assert.equal(m.upcomingTotal, 0);
    assert.equal(m.net, 7500);
    assert.equal(m.transferToHapoalim, 7500);
    assert.equal(m.shortfall, 0);
  });

  test('net below 100 recommends no transfer', () => {
    const plan = computeTransfersPlan({ accounts: accounts(0, 1550, 0), cardTxns: [], now: NOW });
    assert.equal(plan.accounts.mizrahi.net, 50);
    assert.equal(plan.accounts.mizrahi.transferToHapoalim, 0);
  });

  test('(a) 23/12 pre-payday: Jan 1-3 bills/loans are not counted, no false shortfall for Mizrahi 138 / Leumi 644', () => {
    const plan = computeTransfersPlan({ accounts: accounts(7132.43, 137.5, 644.34), cardTxns: JAN_BILLS, now: NOW });
    const m = plan.accounts.mizrahi, l = plan.accounts.leumi;
    assert.equal(m.horizon, '2026-12-31');
    assert.equal(l.horizon, '2026-12-30');
    assert.equal(m.upcomingTotal, 0);
    assert.equal(l.upcomingTotal, 0);
    assert.equal(m.shortfall, 0);
    assert.equal(l.shortfall, 0);
    assert.deepEqual(transfersActions(plan), []);
    const msg = formatTransfersMessage(plan);
    assert.match(msg, /^<b>⚠️ חסר להשלמת הכרית: במזרחי ₪1,363, בלאומי ₪856<\/b>/);
    assert.doesNotMatch(msg, /⚠️ העבר/);
  });

  test('balance below the buffer alone is not a shortfall', () => {
    const plan = computeTransfersPlan({ accounts: accounts(0, 200, 300), cardTxns: [], now: NOW });
    assert.equal(plan.accounts.mizrahi.shortfall, 0);
    assert.equal(plan.accounts.leumi.shortfall, 0);
  });

  test('(b) 01/01 after salaries: Jan 1-3 charges are reserved and exact transfers to Hapoalim are recommended', () => {
    const plan = computeTransfersPlan({
      accounts: accounts(7000, 18000, 14000, freshJan),
      cardTxns: JAN_BILLS,
      now: JAN1,
    });
    const m = plan.accounts.mizrahi, l = plan.accounts.leumi;
    assert.equal(m.horizon, '2027-01-31');
    assert.equal(l.horizon, '2027-01-30');
    // Mizrahi: 18000 - 4133.23 card - 1500 buffer (01/01 loan is dated today -> assumed already debited) = 12366.77 -> 12300
    assert.equal(m.upcomingTotal, 4133.23);
    assert.equal(m.transferToHapoalim, 12300);
    // Leumi: 14000 - 2736.82 card - 1500 = 9763.18 -> 9700
    assert.equal(l.upcomingTotal, 2736.82);
    assert.equal(l.transferToHapoalim, 9700);
    assert.deepEqual(transfersActions(plan).filter(a => a.kind === 'to_hapoalim').map(a => [a.bank, a.amount]),
      [['mizrahi', 12300], ['leumi', 9700]]);
  });

  test('31/12 (Leumi payday): Leumi reserves January charges, Mizrahi (salary 01/01) still does not', () => {
    const now = new Date('2026-12-31T12:00:00+02:00');
    const plan = computeTransfersPlan({ accounts: accounts(7000, 138, 14000, '2026-12-31T09:00:00Z'), cardTxns: JAN_BILLS, now });
    assert.equal(plan.accounts.leumi.upcomingTotal, Math.round((2736.82 + 867 + 1550 - 2400) * 100) / 100);
    assert.ok(plan.accounts.leumi.items.some(i => i.kind === 'incoming' && i.amount === -2400));
    assert.equal(plan.accounts.mizrahi.upcomingTotal, 0);
  });

  test('real pre-payday shortfall: upcoming charge before the salary exceeds the balance', () => {
    const plan = computeTransfersPlan({
      accounts: accounts(30000, 100, 20000),
      cardTxns: [card('9923', '2026-12-28T22:00:00Z', -4000)],
      now: NOW,
    });
    assert.equal(plan.accounts.mizrahi.shortfall, 3900);
    assert.equal(plan.accounts.leumi.shortfall, 0);
    assert.match(formatTransfersMessage(plan), /⚠️ להעביר עכשיו: ₪3,900 מפועלים למזרחי לפני החיוב הקרוב/);
  });

  test('ignored rows and already billed rows are not upcoming', () => {
    const plan = computeTransfersPlan({
      accounts: accounts(0, 10000, 0),
      cardTxns: [
        card('9923', '2026-12-28T22:00:00Z', -100, { ignored: true }),
        card('9923', '2026-12-01T22:00:00Z', -5000),
        card('9923', '2027-02-02T22:00:00Z', -5000),
      ],
      now: NOW,
    });
    assert.equal(plan.accounts.mizrahi.upcomingTotal, 0);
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
        card('4293', '2026-12-28T22:00:00Z', -843),
        card('6279', '2027-01-09T22:00:00Z', -1600), // after horizon
        card('0046', '2026-12-30T22:00:00Z', -250),
        card('9923', '2027-01-02T22:00:00Z', -4000),
        card('5157', '2027-01-01T22:00:00Z', -2700),
      ],
      now: NOW,
    });
    const h = plan.accounts.hapoalim;
    assert.equal(h.upcomingTotal, 843);
    // transfers in: Mizrahi 6300-1500=4800, Leumi 4250-1500=2750
    assert.equal(h.transfersIn, 4800 + 2700);
    assert.equal(h.projectedAvailable, Math.round((32132.43 + 7500 - 843 - 5000) * 100) / 100);
    assert.equal(h.moneyMarketRecommendation, 33000);
    assert.match(formatTransfersMessage(plan), /➡️ להעביר עכשיו: ₪33,000 מפועלים לקרן כספית/);
  });

  test('< 5000 available -> no recommendation', () => {
    const plan = computeTransfersPlan({ accounts: accounts(9000, 1500, 1500), cardTxns: [], now: NOW });
    assert.equal(plan.accounts.hapoalim.projectedAvailable, 4000);
    assert.equal(plan.accounts.hapoalim.moneyMarketRecommendation, 0);
  });

  test('recommended transfers into Hapoalim are added', () => {
    const plan = computeTransfersPlan({ accounts: accounts(10000, 20000, 100), cardTxns: [], now: NOW });
    const m = plan.accounts.mizrahi;
    assert.equal(m.transferToHapoalim, 18500);
    assert.equal(plan.accounts.hapoalim.transfersIn, m.transferToHapoalim);
  });

  test('Hapoalim projected available reserves shortfall top-ups for Mizrahi/Leumi', () => {
    const plan = computeTransfersPlan({
      accounts: accounts(32132.43, 100, 644.34),
      cardTxns: [card('9923', '2026-12-28T22:00:00Z', -4000)],
      now: NOW,
    });
    const h = plan.accounts.hapoalim;
    const topUps = plan.accounts.mizrahi.shortfall + plan.accounts.leumi.shortfall;
    assert.equal(topUps, 3900);
    assert.equal(h.topUpsOut, topUps);
    assert.equal(h.projectedAvailable, Math.round((32132.43 - topUps - h.upcomingTotal - 5000) * 100) / 100);
  });
});

describe('(c) action-first message layout', () => {
  test('starts with actions, then one line per account, for manual and push messages', () => {
    const plan = computeTransfersPlan({ accounts: accounts(7000, 18000, 14000, freshJan), cardTxns: JAN_BILLS, now: JAN1 });
    for (const push of [false, true]) {
      const msg = formatTransfersMessage(plan, { push });
      const lines = msg.split('\n');
      assert.equal(lines[0], '<b>➡️ להעביר עכשיו: ₪12,300 ממזרחי לפועלים</b>');
      assert.equal(lines[1], '<b>➡️ להעביר עכשיו: ₪9,700 מלאומי לפועלים</b>');
      assert.equal(lines[2], '<b>➡️ להעביר עכשיו: ₪15,000 מפועלים לקרן כספית</b>');
      for (const name of ['פועלים', 'מזרחי', 'לאומי']) {
        assert.equal(lines.filter(l => l.includes('<b>' + name + '</b>: כעת')).length, 1);
      }
      assert.ok(lines.length <= 8);
      assert.doesNotMatch(msg, /כרטיס \d+ \d\d\/\d\d/);
      assert.doesNotMatch(msg, /יתרה מ־/);
      assert.match(lines.at(-1), /\/transfers_details/);
    }
    const details = formatTransfersDetails(plan);
    assert.match(details, /• כרטיס 5157 02\/01 ₪2,737/);
    assert.match(details, /<b>💳 מינימום כרטיסים<\/b>/);
  });

  test('no actions -> "אין צורך בהעברות" (manual and push)', () => {
    const plan = computeTransfersPlan({ accounts: accounts(6000, 1600, 1600), cardTxns: [], now: NOW });
    assert.match(formatTransfersMessage(plan), /^<b>✅ אין צורך בהעברות<\/b>/);
    assert.equal(formatTransfersMessage(plan, { push: true }), formatTransfersMessage(plan));
  });

  test('Mizrahi below its cushion but able to pay is explained plainly', () => {
    const plan = computeTransfersPlan({ accounts: accounts(6000, 127, 1600), cardTxns: [], now: NOW });
    assert.match(formatTransfersMessage(plan), /⚠️ <b>מזרחי<\/b>: כעת ₪127 ← עד 31\/12: אין חיובים צפויים, אך ₪1,373 מתחת לכרית/);
  });

  test('transfers below 500 are not listed as actions', () => {
    // Mizrahi net 400 -> transfer 400 < 500
    const plan = computeTransfersPlan({ accounts: accounts(6000, 1900, 1400), cardTxns: [], now: NOW });
    assert.equal(plan.accounts.mizrahi.transferToHapoalim, 400);
    assert.deepEqual(transfersActions(plan), []);
  });

  test('card minimums for 9923 and 5157 are included', () => {
    const plan = computeTransfersPlan({
      accounts: accounts(1, 1, 1),
      cardTxns: [card('9923', '2027-01-02T22:00:00Z', -2100, { date: '2026-12-05T10:00:00Z', originalCurrency: 'ILS' })],
      now: NOW,
    });
    assert.deepEqual(plan.cardMinimums.map(c => c.accountNumber), ['9923', '5157']);
    assert.equal(plan.cardMinimums[0].spent, 2100);
    const msg = formatTransfersMessage(plan);
    assert.match(msg, /💳 חסר למינימום: ישראכרט 5157 ₪3,000/);
    assert.doesNotMatch(msg, /מקס 9923/);
    const met = computeTransfersPlan({
      accounts: accounts(6000, 1600, 1600),
      cardTxns: [
        card('9923', '2027-01-02T22:00:00Z', -2100, { date: '2026-12-05T10:00:00Z' }),
        card('5157', '2027-01-02T22:00:00Z', -3100, { date: '2026-12-05T10:00:00Z' }),
      ],
      now: NOW,
    });
    assert.doesNotMatch(formatTransfersMessage(met), /💳/);
  });
});

describe('(d) automatic push dedup', () => {
  const post = (m, l, upd = freshJan) => computeTransfersPlan({ accounts: accounts(7000, m, l, upd), cardTxns: JAN_BILLS, now: JAN1 });

  test('pushes on a new action, skips the same signature, pushes when amount grows >= 500 or a bank is added', async () => {
    const db = fakeDb({});
    const sent = [];
    const send = async t => { sent.push(t); };
    const plan = post(18000, 14000);
    let r = await maybePushTransfersRecommendation({ plan, now: JAN1, db, send });
    assert.equal(r.pushed, true);
    assert.equal(db.store.budget_alerts[0].id, 'transfers_push_state');
    assert.match(sent[0], /^<b>➡️ להעביר עכשיו:/);
    assert.match(sent[0], /₪12,300 ממזרחי לפועלים/);

    // same day again -> duplicate
    r = await maybePushTransfersRecommendation({ plan, now: new Date('2027-01-01T12:00:00+02:00'), db, send });
    assert.equal(r.reason, 'duplicate');
    // next day, +200 (same 500-rounding bucket) -> still duplicate
    r = await maybePushTransfersRecommendation({ plan: post(18200, 14000, '2027-01-02T06:30:00Z'), now: new Date('2027-01-02T09:00:00+02:00'), db, send });
    assert.equal(r.reason, 'duplicate');
    assert.equal(sent.length, 1);

    // Mizrahi grows by 1000 -> new signature -> push
    r = await maybePushTransfersRecommendation({ plan: post(19000, 14000, '2027-01-02T06:30:00Z'), now: new Date('2027-01-02T10:00:00+02:00'), db, send });
    assert.equal(r.pushed, true);
    assert.equal(sent.length, 2);

    // after 7 days the same signature may be pushed again
    r = await maybePushTransfersRecommendation({ plan: post(19000, 14000, '2027-01-10T06:30:00Z'), now: new Date('2027-01-10T10:00:00+02:00'), db, send });
    assert.equal(r.pushed, true);
    assert.equal(sent.length, 3);
  });

  test('adding another bank changes the signature', async () => {
    const db = fakeDb({});
    const sent = [];
    const send = async t => { sent.push(t); };
    await maybePushTransfersRecommendation({ plan: post(18000, 1400), now: JAN1, db, send });
    const r = await maybePushTransfersRecommendation({ plan: post(18000, 14000), now: JAN1, db, send });
    assert.equal(r.pushed, true);
    assert.equal(sent.length, 2);
  });

  test('silent when there are no actions (e.g. 23/12, or after Yaakov transferred)', async () => {
    const db = fakeDb({});
    const sent = [];
    const plan = computeTransfersPlan({ accounts: accounts(7132.43, 137.5, 644.34), cardTxns: JAN_BILLS, now: NOW });
    const r = await maybePushTransfersRecommendation({ plan, now: NOW, db, send: async t => { sent.push(t); } });
    assert.deepEqual([r.pushed, r.reason], [false, 'no_actions']);
    assert.equal(sent.length, 0);
    assert.equal((db.store.budget_alerts ?? []).length, 0);
  });

  test('stale Hapoalim balance -> money-market action is not pushed', async () => {
    const db = fakeDb({});
    const sent = [];
    const acc = accounts(40000, 1400, 1400);
    acc[0].updatedAt = '2026-12-20T00:00:00Z';
    const plan = computeTransfersPlan({ accounts: acc, cardTxns: [], now: NOW });
    assert.equal(plan.accounts.hapoalim.moneyMarketRecommendation, 0);
    const r = await maybePushTransfersRecommendation({ plan, now: NOW, db, send: async t => { sent.push(t); } });
    assert.equal(r.reason, 'no_actions');
    assert.equal(sent.length, 0);
  });

  test('Hapoalim balance 25h old -> money-market recommendation is not pushed; 23h old -> pushed', async () => {
    const ageIso = hours => new Date(NOW.getTime() - hours * 3600 * 1000).toISOString();
    const run = async hours => {
      const db = fakeDb({});
      const sent = [];
      const acc = accounts(40000, 1400, 1400);
      acc[0].updatedAt = ageIso(hours);
      const plan = computeTransfersPlan({ accounts: acc, cardTxns: [], now: NOW });
      const r = await maybePushTransfersRecommendation({ plan, now: NOW, db, send: async t => { sent.push(t); } });
      return { r, sent, plan };
    };
    const old = await run(25);
    assert.equal(old.plan.accounts.hapoalim.moneyMarketRecommendation, 0);
    assert.match(formatTransfersMessage(old.plan), /<b>פועלים<\/b>: כעת ₪40,000 \(יתרה מ־22\/12/);
    assert.match(formatTransfersDetails(old.plan), /אין המלצה לקרן כספית/);
    assert.doesNotMatch(formatTransfersMessage(old.plan), /מפועלים לקרן כספית/);
    assert.deepEqual([old.r.pushed, old.r.reason], [false, 'no_actions']);
    assert.equal(old.sent.length, 0);
    const ok = await run(23);
    assert.ok(ok.plan.accounts.hapoalim.moneyMarketRecommendation >= 5000);
    assert.doesNotMatch(formatTransfersMessage(ok.plan), /יתרה מ־/);
    assert.equal(ok.r.pushed, true);
    assert.equal(ok.sent.length, 1);
    assert.match(ok.sent[0], /מפועלים לקרן כספית/);
  });

  test('fresh balances -> recommendation and push as usual', async () => {
    const db = fakeDb({});
    const sent = [];
    const plan = post(18000, 14000);
    assert.ok(transfersActions(plan).some(a => a.kind === 'to_hapoalim' && a.bank === 'mizrahi'));
    const r = await maybePushTransfersRecommendation({ plan, now: JAN1, db, send: async t => { sent.push(t); } });
    assert.equal(r.pushed, true);
    assert.match(sent[0], /ממזרחי לפועלים/);
  });

  test('Mizrahi balance 49h old -> no transfer push; 47h old -> pushes', async () => {
    const ageIso = hours => new Date(JAN1.getTime() - hours * 3600 * 1000).toISOString();
    const run = async hours => {
      const db = fakeDb({});
      const sent = [];
      // Hapoalim low so no money-market action; Leumi low so only the Mizrahi transfer is an action.
      const acc = accounts(1000, 18000, 4300, freshJan);
      acc[1].updatedAt = ageIso(hours);
      const plan = computeTransfersPlan({ accounts: acc, cardTxns: JAN_BILLS, now: JAN1 });
      assert.ok(plan.accounts.mizrahi.transferToHapoalim >= 500);
      assert.equal(plan.accounts.hapoalim.moneyMarketRecommendation, 0);
      const r = await maybePushTransfersRecommendation({ plan, now: JAN1, db, send: async t => { sent.push(t); } });
      return { r, sent, plan };
    };
    const old = await run(49);
    assert.deepEqual([old.r.pushed, old.r.reason], [false, 'no_actions']);
    assert.equal(old.sent.length, 0);
    const ok = await run(47);
    assert.equal(ok.r.pushed, true);
    assert.match(ok.sent[0], /ממזרחי לפועלים/);
  });

  test('49h-old Leumi is dropped from a push that still goes out for fresh Mizrahi', async () => {
    const db = fakeDb({});
    const sent = [];
    const acc = accounts(1000, 18000, 14000, freshJan);
    acc[2].updatedAt = new Date(JAN1.getTime() - 49 * 3600 * 1000).toISOString();
    const plan = computeTransfersPlan({ accounts: acc, cardTxns: JAN_BILLS, now: JAN1 });
    const r = await maybePushTransfersRecommendation({ plan, now: JAN1, db, send: async t => { sent.push(t); } });
    assert.equal(r.pushed, true);
    assert.match(sent[0], /ממזרחי לפועלים/);
    assert.doesNotMatch(sent[0], /מלאומי לפועלים/);
  });

  test('failed send restores the previous state', async () => {
    const db = fakeDb({});
    await assert.rejects(maybePushTransfersRecommendation({ plan: post(18000, 14000), now: JAN1, db, send: async () => { throw new Error('tg'); } }));
    assert.equal((db.store.budget_alerts ?? []).length, 0);
  });

  test('signature rounds each action to the nearest 500', () => {
    const p1 = post(18000, 14000), p2 = post(18200, 14000);
    assert.equal(transfersSignature(transfersActions(p1), p1), transfersSignature(transfersActions(p2), p2));
  });
});
