import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeTransfersPlan, formatTransfersMessage, formatTransfersDetails } from '../src/transfers.mjs';
import { extractBankBalances } from '../src/accounts.mjs';
import { scrapeAll } from '../src/scraper.mjs';

const NOW = new Date('2026-12-23T12:00:00+02:00');
const updatedAt = NOW.toISOString();

function accountsFor({ arrived = false, hapoalim = 1000, mizrahi = 1600, leumi = 1600, outgoing = true, date = '2026-12-22T22:00:00.000Z' } = {}) {
  const results = [
    {
      company: 'leumi', owner: 'ester-leumi', accountNumber: 'leumi1', balance: leumi, balanceOnly: true,
      txns: outgoing ? [{ date, chargedAmount: -14200, description: 'העברה', memo: 'לפועלים', status: 'completed' }] : [],
    },
    { company: 'mizrahi', owner: 'yaakov-mizrahi', accountNumber: 'mizrahi1', balance: mizrahi, txns: [], balanceOnly: true },
  ];
  const out = extractBankBalances(results, NOW);
  out.push({
    company: 'hapoalim', accountNumber: 'hapoalim1', balance: hapoalim, updatedAt,
    incomingCredits: arrived ? [{ date: '2026-12-22T22:00:00.000Z', amount: 14200 }] : [],
    includedPending: [],
  });
  return out;
}
const plan = (accounts, cardTxns = [], now = NOW) => computeTransfersPlan({ accounts, cardTxns, now });

test('outgoing Leumi transfer is counted as incoming until it arrives at Hapoalim', () => {
  const p = plan(accountsFor({ mizrahi: 1500, leumi: 1500 }));
  assert.deepEqual(p.accounts.hapoalim.transfersInTransit.map(t => [t.from, t.to, t.amount]), [['leumi', 'hapoalim', 14200]]);
  assert.equal(p.accounts.hapoalim.projectedAvailable, 1000 + 14200 - 5000);
  for (const push of [false, true]) {
    const msg = formatTransfersMessage(p, { push });
    assert.equal(msg.split('\n').filter(l => l === '⏳ ₪14,200 מלאומי בדרך לפועלים').length, 1);
    assert.match(msg, /פועלים.*10,200 מעל הכרית/);
  }
  assert.match(formatTransfersDetails(p), /⏳ ₪14,200 מלאומי בדרך לפועלים/);

  const arrived = plan(accountsFor({ arrived: true, hapoalim: 15200, mizrahi: 1500, leumi: 1500 }));
  assert.deepEqual(arrived.accounts.hapoalim.transfersInTransit, []);
  assert.equal(arrived.accounts.hapoalim.projectedAvailable, p.accounts.hapoalim.projectedAvailable);
  assert.doesNotMatch(formatTransfersMessage(arrived), /בדרך/);
});

test('one incoming credit matches only one outgoing transfer; old transfers expire', () => {
  const acc = accountsFor({ arrived: true, hapoalim: 15200 });
  acc.find(a => a.company === 'mizrahi').outgoingTransfers = [
    { date: '2026-12-22T22:00:00.000Z', amount: 14200, description: 'העברה' },
  ];
  assert.equal(plan(acc).accounts.hapoalim.transfersInTransit.length, 1);
  assert.deepEqual(plan(accountsFor({ date: '2026-12-10T10:00:00.000Z' })).accounts.hapoalim.transfersInTransit, []);
  const future = plan(accountsFor({ date: '2026-12-25T10:00:00.000Z' }));
  assert.deepEqual(future.accounts.hapoalim.transfersInTransit, []);
});

test('stored source transaction is supported as a fallback', () => {
  const acc = accountsFor({});
  delete acc.find(a => a.company === 'leumi').outgoingTransfers;
  const p = plan(acc, [{
    owner: 'ester-leumi', accountNumber: 'leumi1', date: '2026-12-22T22:00:00.000Z',
    chargedAmount: -14200, description: 'העברה', status: 'completed',
  }]);
  assert.equal(p.accounts.hapoalim.inTransitTotal, 14200);
});

test('scraper preserves incoming Hapoalim credits for matching without adding them to expenses', async () => {
  const txns = [{ date: new Date().toISOString(), chargedAmount: 14200, description: 'זיכוי מ', status: 'completed' }];
  const res = await scrapeAll(new Date(), {
    profiles: [{ name: 'yaakov', company: 'hapoalim', engine: 'legacy', credentials: {} }],
    deps: { legacyEngineFn: async () => ({ success: true, accounts: [{ accountNumber: 'hapoalim1', balance: 100, txns }] }) },
  });
  assert.deepEqual(res.results[0].txns, []);
  const saved = extractBankBalances(res.results)[0];
  assert.equal(saved.incomingCredits.length, 1);
  assert.equal(saved.incomingCredits[0].amount, 14200);
});

test('uncovered negative balance or cushion gap produces a warning headline', () => {
  for (const hapoalim of [-1000, 3000]) {
    const p = plan(accountsFor({ outgoing: false, hapoalim }));
    for (const push of [false, true]) {
      const msg = formatTransfersMessage(p, { push });
      assert.match(msg.split('\n')[0], /^<b>⚠️ חסרים בפועלים /);
      assert.ok(msg.split('\n')[0].includes(hapoalim < 0 ? '₪6,000' : '₪2,000'));
      assert.doesNotMatch(msg, /אין צורך בהעברות/);
    }
  }
  const salary = formatTransfersMessage(plan(accountsFor({ outgoing: false, hapoalim: 6000, mizrahi: 127 })));
  assert.match(salary.split('\n')[0], /⚠️ חסרים במזרחי ₪1,373/);
  assert.doesNotMatch(salary, /אין צורך בהעברות/);

  const partial = formatTransfersMessage(plan(accountsFor({ hapoalim: -12000 })));
  assert.match(partial, /⚠️ חסרים בפועלים/);
  assert.match(partial, /⏳ ₪14,200/);
  assert.doesNotMatch(partial, /אין צורך בהעברות/);

  const enough = formatTransfersMessage(plan(accountsFor({ outgoing: false, hapoalim: 6000 })));
  assert.match(enough, /^<b>✅ אין צורך בהעברות<\/b>/);
});
