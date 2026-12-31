import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeTransfersPlan, formatTransfersDetails } from '../src/transfers.mjs';
import { extractBankBalances, saveBankBalances } from '../src/accounts.mjs';

const NOW = new Date('2026-12-31T11:00:00+02:00');
const pending = amounts => amounts.map(n => ({
  accountNumber: '046400', owner: 'yaakov', date: '2026-12-31T22:00:00.000Z',
  description: 'הוראת-קבע', chargedAmount: -n, status: 'pending',
  createdAt: '2026-12-31T07:26:00.000Z',
}));
const OLD = [2520, 1320, 1140, 620, 550, 2400, 200];

function plan(balance, txns, now = NOW, extra = {}) {
  return computeTransfersPlan({
    accounts: [
      { company: 'hapoalim', accountNumber: '046400', owner: 'yaakov', balance, updatedAt: now.toISOString(), ...extra },
      { company: 'mizrahi', balance: 0, updatedAt: now.toISOString() },
      { company: 'leumi', balance: 0, updatedAt: now.toISOString() },
    ],
    cardTxns: txns, now,
  }).accounts.hapoalim;
}

test('January 2027 standing orders use reduced Psagot amount; December keeps previous amount', () => {
  const p = plan(20000, []);
  assert.equal(p.items.find(i => i.label === 'הוראות קבע 1 לחודש').amount, 3100);
  assert.match(formatTransfersDetails(computeTransfersPlan({
    accounts: [{ company: 'hapoalim', balance: 20000, updatedAt: NOW.toISOString() }], cardTxns: [], now: NOW,
  })), /פסגות ₪500/);

  const nov = plan(20000, [], new Date('2026-11-30T11:00:00+02:00'));
  assert.equal(nov.items.find(i => i.label === 'הוראות קבע 1 לחודש').amount, 8750);
  const feb = plan(20000, [], new Date('2027-01-31T11:00:00+02:00'));
  assert.equal(feb.items.find(i => i.label === 'הוראות קבע 1 לחודש').amount, 3100);
});

test('pending future bank rows already in the balance are not deducted twice', () => {
  const none = plan(30000, []);
  const old = plan(30000 - 8750, pending(OLD));
  const updated = plan(30000 - 3100, pending([500, 2400, 200]));
  assert.equal(old.projectedAvailable, none.projectedAvailable);
  assert.equal(updated.projectedAvailable, none.projectedAvailable);

  const unrelated = pending([35]).map(t => ({ ...t, date: '2026-12-29T22:00:00.000Z', description: 'דירקט' }));
  assert.equal(plan(30000, unrelated).projectedAvailable, none.projectedAvailable);
  const other = pending(OLD).map(t => ({ ...t, accountNumber: '999999' }));
  assert.equal(plan(30000, other).projectedAvailable, none.projectedAvailable);
  const completed = pending(OLD).map(t => ({ ...t, status: 'completed' }));
  assert.equal(plan(30000, completed).projectedAvailable, none.projectedAvailable);
});

test('balance snapshot includes pending rows before transaction writes and clears on settlement', async () => {
  let stored = {};
  const db = { collection: () => ({ doc: () => ({ set: async v => { stored = { ...stored, ...v }; } }) }) };
  const txns = [...pending(OLD), { ...pending([35])[0], date: '2026-12-29T22:00:00.000Z', description: 'דירקט' }];
  const result = { owner: 'yaakov', company: 'hapoalim', accountNumber: '046400', txns, balance: -1816.14 };
  await saveBankBalances([result], { db, now: NOW });
  assert.equal(stored.balance, -1816.14);
  assert.equal(stored.includedPending.length, 7);
  assert.equal(plan(-1816.14, [], NOW, stored).projectedAvailable, plan(-1816.14 + 8750, []).projectedAvailable);

  await saveBankBalances([{ ...result, txns: [] }], { db, now: NOW });
  assert.deepEqual(stored.includedPending, []);
  assert.equal(plan(30000, pending(OLD), NOW, { includedPending: stored.includedPending }).projectedAvailable, plan(30000, []).projectedAvailable);
  assert.equal(extractBankBalances([{ ...result, balance: 0 }], NOW)[0].balance, 0);
});

test('saved pending rows retain the reduced forecast when the due date arrives', () => {
  const snapshot = extractBankBalances([{
    owner: 'yaakov', company: 'hapoalim', accountNumber: '046400', txns: pending(OLD), balance: 1000,
  }], NOW)[0];
  const jan1 = new Date('2027-01-01T08:00:00+02:00');
  const withOld = plan(1000, [], jan1, { includedPending: snapshot.includedPending, updatedAt: NOW.toISOString() });
  const base = plan(6650, [], jan1, { includedPending: [] });
  assert.equal(withOld.projectedAvailable, base.projectedAvailable);
});
