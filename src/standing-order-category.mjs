// Pending Hapoalim standing orders share a generic description and have no memo.
// Their bank identifier already identifies the recipient, so reuse the category of
// settled transactions from the same account instead of guessing with Gemini.
const TRUSTED = new Set(['manual', 'muse-tag', 'rule']);
const USER = new Set(['manual', 'muse-tag']);

export function isStandingOrderWithoutMemo(company, txn) {
  return company === 'hapoalim'
    && !txn?.memo
    && txn?.identifier != null
    && String(txn.identifier).trim() !== ''
    && /^(הוראת[- ]?קבע|הו"ק)/.test(String(txn.description ?? '').trim());
}

// The new Hapoalim engine reports pending identifiers as bank + branch + the last digits
// of the beneficiary account, while settled transactions can carry a shorter identifier.
// The settled memo contains the full bank-branch-account reference.
export function memoMatchesIdentifier(memo, identifier) {
  if (!memo || identifier == null) return false;
  const id = String(identifier);
  if (!/^\d{11,}$/.test(id)) return false;
  for (const m of String(memo).matchAll(/(?<!\d)(\d{2})-(\d{3})-(\d+)(?!\d)/g)) {
    const [, bank, branch, account] = m;
    const padded = account.padStart(6, '0');
    if (id === bank + branch + padded.slice(-6)) return true;
    if (id === bank + branch + account.replace(/^0+/, '')) return true;
  }
  return false;
}

export function inferStandingOrderCategory(history, txn, accountNumber, owner) {
  const matches = history.filter(h =>
    h.status === 'completed'
    && h.memo
    && h.category
    && TRUSTED.has(h.categorySource)
    && !(Array.isArray(h.splits) && h.splits.length)
    && String(h.accountNumber) === String(accountNumber)
    && h.owner === owner
    && h.description === txn.description
    && h.identifier != null
  );
  const exact = matches.filter(h => String(h.identifier) === String(txn.identifier));
  const selected = exact.length ? exact : matches.filter(h => memoMatchesIdentifier(h.memo, txn.identifier));
  matches.splice(0, matches.length, ...selected);
  if (!matches.length) return null;
  const time = h => new Date(h.date).getTime() || 0;
  const latest = Math.max(...matches.map(time));
  // Use the most recent month so a later change of category replaces old history.
  const latestDate = new Date(latest).toISOString().slice(0, 7);
  const recent = matches.filter(h => new Date(time(h)).toISOString().slice(0, 7) === latestDate);
  const categories = new Set(recent.map(h => h.category));
  if (categories.size === 1) return { category: recent[0].category, source: 'rule' };
  // Several recipients or categories can share an identifier; exact amount may disambiguate.
  const sameAmount = recent.filter(h => Number(h.chargedAmount) === Number(txn.chargedAmount));
  const amountCategories = new Set(sameAmount.map(h => h.category));
  if (amountCategories.size === 1) return { category: sameAmount[0].category, source: 'rule' };
  return null;
}

export function createStandingOrderCategorizer({ company, accountNumber, owner, getDb }) {
  const cache = new Map();
  return async function lookup(txn) {
    if (!isStandingOrderWithoutMemo(company, txn)) return null;
    const key = String(txn.description);
    if (!cache.has(key)) {
      cache.set(key, (async () => {
        const snap = await getDb().collection('budget_transactions')
          .where('description', '==', txn.description).get();
        return snap.docs.map(d => d.data());
      })());
    }
    return inferStandingOrderCategory(await cache.get(key), txn, accountNumber, owner);
  };
}

// Repair automatic categories on pending rows saved before identifier-based categorization.
export async function repairPendingStandingOrders({ db, accountNumber, owner, lookup }) {
  const snap = await db.collection('budget_transactions')
    .where('status', '==', 'pending')
    .where('accountNumber', '==', accountNumber)
    .where('owner', '==', owner)
    .get();
  let changed = 0;
  for (const doc of snap.docs) {
    const data = doc.data();
    if (USER.has(data.categorySource) || !isStandingOrderWithoutMemo('hapoalim', data)) continue;
    if (Array.isArray(data.splits) && data.splits.length) continue;
    const found = await lookup(data);
    if (!found || found.category === data.category) continue;
    const updated = await db.runTransaction(async tr => {
      const fresh = await tr.get(doc.ref);
      if (!fresh.exists) return false;
      const current = fresh.data();
      if (USER.has(current.categorySource)) return false;
      if (!['gemini', 'rule'].includes(current.categorySource) && current.categorySource != null) return false;
      if (current.status !== 'pending' || !isStandingOrderWithoutMemo('hapoalim', current)) return false;
      if (Array.isArray(current.splits) && current.splits.length) return false;
      if (current.category === found.category) return false;
      if (String(current.identifier) !== String(data.identifier) || current.description !== data.description) return false;
      tr.update(doc.ref, { category: found.category, categorySource: found.source, updatedAt: new Date() });
      return true;
    });
    if (updated) changed++;
  }
  return changed;
}
