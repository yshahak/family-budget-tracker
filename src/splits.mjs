// Transaction splits: an optional `splits` array on a budget_transactions document that allocates one
// bank charge (e.g. the monthly Ali Zahav invoice) across several categories, without changing the
// original transaction fields (chargedAmount, date, category).
//
//   splits: [{ category: string, amount: number /* positive ILS */, label?: string }, ...]
//   splitsSource: string            e.g. 'ali-zahav-invoice-2026-11'
//   splitsUpdatedAt: Timestamp|ISO
//
// Valid only if non-empty, every item has a non-empty category and a finite positive amount, and
// sum(amount) equals abs(chargedAmount) within 0.01. Invalid splits are ignored (with a warning)
// and the transaction falls back to its own category.

const TOLERANCE = 0.01 + 1e-9;

function invalidReason(txn) {
  const splits = txn.splits;
  if (!Array.isArray(splits)) return 'splits is not an array';
  if (splits.length === 0) return null; // empty = no splits, not an error
  if (typeof txn.chargedAmount !== 'number' || !Number.isFinite(txn.chargedAmount)) return 'chargedAmount is not a finite number';
  let sum = 0;
  for (const s of splits) {
    if (!s || typeof s !== 'object') return 'split item is not an object';
    if (typeof s.category !== 'string' || s.category.trim() === '') return 'split item has no category';
    if (typeof s.amount !== 'number' || !Number.isFinite(s.amount) || s.amount <= 0) return 'split item amount is not a positive number';
    sum += s.amount;
  }
  if (Math.abs(sum - Math.abs(txn.chargedAmount)) > TOLERANCE) {
    return `splits sum ${sum.toFixed(2)} != |chargedAmount| ${Math.abs(txn.chargedAmount).toFixed(2)}`;
  }
  return null;
}

export function getValidSplits(txn) {
  if (!txn || txn.splits === undefined || txn.splits === null) return null;
  const reason = invalidReason(txn);
  if (reason === null && Array.isArray(txn.splits) && txn.splits.length === 0) return null;
  if (reason !== null) {
    const id = txn.id ?? txn.docId ?? txn.description ?? '?';
    console.warn(`[splits] ignoring invalid splits on transaction ${id}: ${reason}`);
    return null;
  }
  return txn.splits;
}

// Allocations of a transaction to categories: [{ category, chargedAmount, split|null }].
// Each allocation keeps the sign convention of chargedAmount (negative = expense, positive = refund).
// With valid splits, the parent category is NOT included (no double counting).
export function txnAllocations(txn) {
  const splits = getValidSplits(txn);
  if (!splits) return [{ category: txn.category, chargedAmount: txn.chargedAmount, split: null }];
  const sign = txn.chargedAmount < 0 ? -1 : 1;
  return splits.map(s => ({ category: s.category.trim(), chargedAmount: sign * s.amount, split: s }));
}

// True when the transaction's own category or any of its valid split categories equals `category`.
export function txnMatchesCategory(txn, category) {
  if (txn.category === category) return true;
  const splits = getValidSplits(txn);
  return !!splits && splits.some(s => s.category.trim() === category);
}
