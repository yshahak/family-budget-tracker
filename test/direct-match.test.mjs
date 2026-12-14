import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { planDirectMatches, isDirectBankRow } from '../src/direct-match.mjs';
import { pickRule, isGenericDescription, isDirectDescription } from '../src/rule-match.mjs';

const BANK = '12-656-530464';
const day = d => new Date(d + 'T00:00:00+02:00').toISOString();
const NOW = new Date('2026-12-14T12:00:00+02:00');

let n = 0;
const bank = (d, amt, o = {}) => ({ id: 'b' + ++n, accountNumber: BANK, description: 'דירקט- מצטבר', date: day(d), chargedAmount: -amt, status: 'completed', ...o });
const card = (d, amt, desc = 'MERCHANT', o = {}) => ({ id: 'c' + ++n, accountNumber: '0046', description: desc, date: day(d), chargedAmount: -amt, status: 'completed', ...o });

describe('planDirectMatches', () => {
  test('exact amount, bank 2 days after card', () => {
    const b = bank('2026-12-05', 40), c = card('2026-12-03', 40, 'לוטוס');
    const { matches, unmatched } = planDirectMatches([b, c], { now: NOW });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].bank.id, b.id);
    assert.deepEqual(matches[0].cards.map(x => x.id), [c.id]);
    assert.equal(unmatched.length, 0);
  });

  test('bank row same day as card row matches (0 lag)', () => {
    const { matches } = planDirectMatches([bank('2026-12-03', 40), card('2026-12-03', 40)], { now: NOW });
    assert.equal(matches.length, 1);
  });

  test('card row AFTER the bank row does not match', () => {
    const { matches } = planDirectMatches([bank('2026-12-03', 40), card('2026-12-05', 40)], { now: NOW });
    assert.equal(matches.length, 0);
  });

  test('more than 4 days apart does not match; old unmatched row is reported', () => {
    const { matches, unmatched } = planDirectMatches([bank('2026-12-08', 40), card('2026-12-03', 40)], { now: NOW });
    assert.equal(matches.length, 0);
    assert.equal(unmatched.length, 1);
  });

  test('bank row is the same-day sum of several card rows', () => {
    const b = bank('2026-10-21', 105), c1 = card('2026-10-19', 100), c2 = card('2026-10-20', 5);
    const { matches } = planDirectMatches([b, c1, c2], { now: NOW });
    assert.equal(matches.length, 1);
    assert.deepEqual(matches[0].cards.map(x => x.id).sort(), [c1.id, c2.id].sort());
  });

  test('a card row is never claimed by two bank rows', () => {
    const b1 = bank('2026-12-05', 50), b2 = bank('2026-12-06', 50), c = card('2026-12-04', 50);
    const { matches, unmatched } = planDirectMatches([b1, b2, c], { now: NOW });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].bank.id, b1.id);
    assert.deepEqual(unmatched.map(x => x.id), [b2.id]);
  });

  test('two same-amount purchases pair with two bank rows', () => {
    const b1 = bank('2026-12-05', 50), b2 = bank('2026-12-06', 50), c1 = card('2026-12-04', 50), c2 = card('2026-12-05', 50);
    const { matches } = planDirectMatches([b1, b2, c1, c2], { now: NOW });
    assert.equal(matches.length, 2);
  });

  test('pending bank rows and pending card rows are left alone', () => {
    const r1 = planDirectMatches([bank('2026-12-13', 34, { status: 'pending' }), card('2026-12-11', 34)], { now: NOW });
    assert.equal(r1.matches.length, 0);
    const r2 = planDirectMatches([bank('2026-12-13', 34), card('2026-12-11', 34, 'X', { status: 'pending' })], { now: NOW });
    assert.equal(r2.matches.length, 0);
  });

  test('recent unmatched bank row is not tagged yet (card row may still arrive)', () => {
    const { unmatched } = planDirectMatches([bank('2026-12-12', 87)], { now: NOW });
    assert.equal(unmatched.length, 0);
  });

  test('already matched / already tagged rows are not reprocessed', () => {
    const c = card('2026-12-03', 40);
    const done = bank('2026-12-05', 40, { ignored: true, directMatch: { cardIds: [c.id] } });
    const tagged = bank('2026-11-01', 9, { directUnmatched: true });
    const r = planDirectMatches([done, tagged, c], { now: NOW });
    assert.equal(r.matches.length, 0);
    assert.equal(r.unmatched.length, 0);
  });

  test('previously matched card rows stay claimed', () => {
    const c = card('2026-12-03', 40);
    const done = bank('2026-12-05', 40, { ignored: true, directMatch: { cardIds: [c.id] } });
    const other = bank('2026-12-06', 40);
    const r = planDirectMatches([done, other, c], { now: NOW });
    assert.equal(r.matches.length, 0);
  });

  test('a bank row ignored by hand is not modified but still claims its card row', () => {
    const c = card('2026-06-07', 50);
    const manual = bank('2026-06-08', 50, { ignored: true });
    const later = bank('2026-06-09', 50);
    const r = planDirectMatches([manual, later, c], { now: NOW });
    assert.equal(r.matches.length, 0);
    assert.equal(r.claimOnly.length, 1);
    assert.equal(r.claimOnly[0].bank.id, manual.id);
  });

  test('card rows of other cards and non-Direct bank rows are ignored', () => {
    const b = bank('2026-12-05', 40), other = card('2026-12-03', 40, 'X', { accountNumber: '6279' });
    const notDirect = bank('2026-12-05', 40, { description: 'הוראת-קבע' });
    const r = planDirectMatches([b, other, notDirect], { now: NOW });
    assert.equal(r.matches.length, 0);
  });

  test('isDirectBankRow only accepts Hapoalim debit lines named דירקט', () => {
    assert.ok(isDirectBankRow(bank('2026-12-05', 1)));
    assert.ok(isDirectBankRow(bank('2026-12-05', 1, { description: 'דירקט' })));
    assert.ok(!isDirectBankRow(card('2026-12-05', 1, 'דירקט')));
    assert.ok(!isDirectBankRow(bank('2026-12-05', 1, { description: 'PAYBOX' })));
  });
});

describe('rule matching', () => {
  const rules = [
    { pattern: 'דירקט', category: 'קניות אונליין' },
    { pattern: 'דירקט- מצטבר', category: 'קניות לבית' },
    { pattern: 'paybox', category: 'פייבוקס/ביט' },
  ];
  test('longest matching pattern wins regardless of order', () => {
    assert.equal(pickRule(rules, 'דירקט- מצטבר ').category, 'קניות לבית');
    assert.equal(pickRule([...rules].reverse(), 'דירקט- מצטבר ').category, 'קניות לבית');
    assert.equal(pickRule(rules, 'דירקט ').category, 'קניות אונליין');
  });
  test('no match returns null', () => assert.equal(pickRule(rules, 'something else'), null));
  test('generic descriptions never become rules', () => {
    for (const d of ['דירקט', 'דירקט- מצטבר', 'הוראת-קבע', 'ab', '']) assert.ok(isGenericDescription(d), d);
    for (const d of ['רמי לוי', 'כנאפה מחניודה', 'PAYBOX']) assert.ok(!isGenericDescription(d), d);
  });
  test('isDirectDescription', () => {
    assert.ok(isDirectDescription('דירקט- מצטבר'));
    assert.ok(!isDirectDescription('בני דירקט'));
  });
});
