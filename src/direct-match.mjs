import { FieldValue } from '@google-cloud/firestore';
import { getDb } from './firestore.mjs';
import { isDirectDescription } from './rule-match.mjs';

// The Isracard Direct debit card (last 4 digits). Every purchase shows up twice: once on the card
// (with the real merchant) and once in Hapoalim as "דירקט"/"דירקט- מצטבר" a few days later. The bank
// line carries no merchant, so it is cross-matched against the card rows and ignored when matched.
export const DIRECT_CARD_ACCOUNT = process.env.DIRECT_CARD_ACCOUNT || '0046';
export const MAX_BANK_LAG_DAYS = 4;       // bank row is 0..4 days after the card row
const UNMATCHED_AFTER_DAYS = 4;           // tag a bank row as unmatched only once the card row is surely due
const MAX_SUBSET_CANDIDATES = 12;
const MAX_SUBSET_SIZE = 4;
export const UNMATCHED_NOTE = 'דירקט לא מותאם';
export const IGNORED_REASON = 'direct-card-duplicate';

const HAPOALIM_ACCOUNT_RE = /^\d{2}-\d{3}-\d+$/;
const cents = n => Math.round(Math.abs(n) * 100);
const dayDiff = (laterIso, earlierIso) => Math.round((new Date(laterIso) - new Date(earlierIso)) / 86400000);

export function isDirectBankRow(t) {
  return HAPOALIM_ACCOUNT_RE.test(t.accountNumber ?? '') && isDirectDescription(t.description) && t.chargedAmount < 0;
}

function findSubset(candidates, target) {
  const pool = candidates.slice(0, MAX_SUBSET_CANDIDATES);
  let found = null;
  const walk = (start, picked, sum) => {
    if (found) return;
    if (sum === target && picked.length >= 2) { found = [...picked]; return; }
    if (picked.length >= MAX_SUBSET_SIZE || sum >= target) return;
    for (let i = start; i < pool.length; i++) {
      picked.push(pool[i]);
      walk(i + 1, picked, sum + cents(pool[i].chargedAmount));
      picked.pop();
      if (found) return;
    }
  };
  walk(0, [], 0);
  return found;
}

// docs: [{ id, ...txn }]. Pure — returns what to change, touches nothing.
//  matches:   bank rows to ignore, with the card rows they duplicate (exact amount, or the sum of several
//             same-window card rows, since the bank aggregates a day's purchases)
//  claimOnly: bank rows the user already ignored by hand — they still claim their card rows so those
//             can't be reused for another bank line
//  unmatched: bank rows with no card row after UNMATCHED_AFTER_DAYS — kept visible and tagged
export function planDirectMatches(docs, { now = new Date(), cardAccount = DIRECT_CARD_ACCOUNT } = {}) {
  const banks = docs.filter(isDirectBankRow).filter(b => b.status === 'completed' && !b.directMatch)
    .sort((a, b) => new Date(a.date) - new Date(b.date));
  const cards = docs.filter(c => c.accountNumber === cardAccount && c.chargedAmount < 0 && c.status === 'completed')
    .sort((a, b) => new Date(a.date) - new Date(b.date));

  const claimed = new Set();
  for (const b of docs) for (const id of b.directMatch?.cardIds ?? []) claimed.add(id);

  const matches = [], claimOnly = [], unmatched = [];
  for (const bank of banks) {
    const window = cards.filter(c => !claimed.has(c.id)
      && dayDiff(bank.date, c.date) >= 0 && dayDiff(bank.date, c.date) <= MAX_BANK_LAG_DAYS);
    const target = cents(bank.chargedAmount);
    const single = window.find(c => cents(c.chargedAmount) === target);
    const picked = single ? [single] : findSubset(window, target);

    if (picked) {
      picked.forEach(c => claimed.add(c.id));
      (bank.ignored ? claimOnly : matches).push({ bank, cards: picked });
    } else if (!bank.ignored && !bank.directUnmatched && dayDiff(now, bank.date) >= UNMATCHED_AFTER_DAYS) {
      unmatched.push(bank);
    }
  }
  return { matches, claimOnly, unmatched };
}

// Reads recent rows, plans, and (unless dryRun) writes. Returns the plan.
export async function applyDirectMatches({ sinceDays = 75, dryRun = false, db = getDb(), now = new Date(), onBackup } = {}) {
  const since = new Date(now.getTime() - sinceDays * 86400000).toISOString();
  const snap = await db.collection('budget_transactions').where('date', '>=', since).get();
  const docs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  const plan = planDirectMatches(docs, { now });
  if (dryRun) return plan;

  const touched = [...plan.matches.map(m => m.bank), ...plan.unmatched];
  if (onBackup && touched.length) await onBackup(touched);

  const col = db.collection('budget_transactions');
  for (const { bank, cards } of plan.matches) {
    await col.doc(bank.id).update({
      ignored: true,
      ignoredReason: IGNORED_REASON,
      directMatch: { cardAccount: DIRECT_CARD_ACCOUNT, cardIds: cards.map(c => c.id), merchants: cards.map(c => c.description), matchedAt: new Date() },
      directUnmatched: FieldValue.delete(),
      note: FieldValue.delete(),
      updatedAt: new Date(),
    });
  }
  for (const bank of plan.unmatched) {
    const update = { directUnmatched: true, note: UNMATCHED_NOTE, updatedAt: new Date() };
    // The bank line has no merchant, so "online shopping" is only a guess — use the neutral bucket
    // unless the user picked a category by hand.
    if (bank.categorySource !== 'manual') { update.category = 'אחר'; update.categorySource = 'direct-unmatched'; }
    await col.doc(bank.id).update(update);
  }
  return plan;
}
