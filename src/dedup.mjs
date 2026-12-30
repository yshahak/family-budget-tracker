import { createHash } from 'crypto';
import { getDb } from './firestore.mjs';

// occurrence=0 must produce the exact same id as before this param existed, so every
// previously-unique transaction keeps its id. Only same-day/-amount siblings that hash
// identically (e.g. several standing orders to the same counterparty reference) get a suffix.
export function makeTxnId(txn, accountNumber, owner, occurrence = 0) {
  const base = `${txn.date}|${txn.identifier ?? txn.description}|${txn.chargedAmount}|${accountNumber}|${owner}`;
  return createHash('sha256').update(occurrence > 0 ? `${base}|${occurrence}` : base).digest('hex').slice(0, 16);
}

export function makePendingId(txn, accountNumber, owner, occurrence = 0) {
  const base = `${txn.date}|${txn.description}|${txn.chargedAmount}|${accountNumber}|${owner}`;
  return createHash('sha256').update(occurrence > 0 ? `${base}|${occurrence}` : base).digest('hex').slice(0, 16);
}

function groupKey(txn, accountNumber, owner) {
  return `${txn.date}|${txn.identifier ?? txn.description}|${txn.chargedAmount}|${accountNumber}|${owner}`;
}

// Some banks (Hapoalim standing orders in particular) reuse the same reference number for
// several distinct recurring payments (e.g. multiple kids' accounts at the same institution),
// so date+identifier+amount alone doesn't uniquely identify a transaction. Disambiguate same-day
// siblings by their ledger position (rawTransaction.recordNumber, descending — higher means
// created earlier), which stays stable relative to its siblings across repeated scrapes even as
// its absolute value shifts as newer transactions accumulate. Falls back to scrape order.
function assignOccurrences(txns, accountNumber, owner) {
  const groups = new Map();
  txns.forEach((txn, index) => {
    const key = groupKey(txn, accountNumber, owner);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ txn, index });
  });

  const occurrenceByIndex = new Map();
  for (const entries of groups.values()) {
    if (entries.length <= 1) continue;
    const sorted = [...entries].sort((a, b) =>
      (b.txn.rawTransaction?.recordNumber ?? 0) - (a.txn.rawTransaction?.recordNumber ?? 0)
    );
    sorted.forEach((entry, occurrence) => occurrenceByIndex.set(entry.index, occurrence));
  }
  return occurrenceByIndex;
}

// Siblings that share a bank reference number can settle across different scrape runs
// rather than all in one batch, so the occurrence index computed from the current batch
// alone can't be trusted to reproduce the one used when the pending doc was created.
// Probe a range of occurrence values instead — which slot we land on doesn't matter since
// the memo that arrives on settlement (not the occurrence index) is what disambiguates
// the sibling; we just need to claim *some* unclaimed matching pending doc.
const MAX_OCCURRENCE_PROBE = 10;

// User decisions live on the transaction document. When a pending doc is replaced by a
// completed one stored under a different id, these must move with it, otherwise an ignore,
// a manual category, splits or a tag silently disappear (and Telegram gets a duplicate).
const USER_DECISION_FIELDS = [
  'ignored', 'ignoredReason',
  'episodic', 'project',
  'splits', 'splitsSource', 'splitsUpdatedAt',
  'tagNote', 'tagSource', 'taggedAt',
  'telegramMessageId',
];
const USER_CATEGORY_SOURCES = new Set(['manual', 'muse-tag']);

export function userDecisionsFrom(pending) {
  if (!pending) return null;
  const out = {};
  for (const f of USER_DECISION_FIELDS) {
    // `ignored: false` is an explicit decision too, so copy by presence, not truthiness.
    if (Object.prototype.hasOwnProperty.call(pending, f) && pending[f] !== undefined) out[f] = pending[f];
  }
  if (USER_CATEGORY_SOURCES.has(pending.categorySource)) {
    out.category = pending.category ?? null;
    out.categorySource = pending.categorySource;
  }
  return out;
}

export function isUserCategorized(categorySource) {
  return USER_CATEGORY_SOURCES.has(categorySource);
}

// A pending transaction already announced in Telegram (or explicitly ignored) must not be
// announced again when its completed replacement is saved.
export function shouldSuppressNotification(decisions) {
  if (!decisions) return false;
  return decisions.telegramMessageId != null || decisions.ignored === true;
}

function sameAmount(a, b) {
  return a != null && b != null && Math.abs(Number(a) - Number(b)) < 0.005;
}

function identifiersCompatible(a, b) {
  if (a == null || b == null || a === '' || b === '') return true;
  return String(a) === String(b);
}

// Bank reference numbers are NOT unique per transaction: Hapoalim reuses one identifier
// (e.g. 5117700) for many different securities purchases. A pending doc is treated as the
// same transaction as a completed one only when description and amount also agree, the
// identifiers don't contradict, the pending date is on or shortly before the completed date,
// and the match is unique on both sides. Anything ambiguous is left alone.
const SETTLEMENT_WINDOW_DAYS = 5;

// A securities order can settle at a slightly different amount (e.g. -220.79 pending →
// -220.82 completed, -5000.07 → -5001) and sometimes as "ני\"ע-קניה-נט". Allow that only for
// securities lines, within a small tolerance, and only when the shared identifier agrees.
const SECURITIES_AMOUNT_TOLERANCE = 1;
function isSecurities(desc) {
  return typeof desc === 'string' && desc.startsWith('ני"ע');
}
function isSettlementOf(pending, txn) {
  if (!pending?.date || !txn?.date) return false;
  if (!identifiersCompatible(pending.identifier, txn.identifier)) return false;
  if (pending.description === txn.description && sameAmount(pending.chargedAmount, txn.chargedAmount)) {
    // exact match
  } else if (
    isSecurities(pending.description) && isSecurities(txn.description)
    && pending.identifier != null && txn.identifier != null
    && pending.chargedAmount != null && txn.chargedAmount != null
    && Math.abs(Number(pending.chargedAmount) - Number(txn.chargedAmount)) <= SECURITIES_AMOUNT_TOLERANCE
  ) {
    // securities settlement with a small price difference
  } else {
    return false;
  }
  const diffDays = (new Date(txn.date) - new Date(pending.date)) / 86400000;
  return diffDays >= 0 && diffDays <= SETTLEMENT_WINDOW_DAYS;
}

async function loadPendingDocs(col, accountNumber, owner) {
  const snap = await col
    .where('status', '==', 'pending')
    .where('accountNumber', '==', accountNumber)
    .where('owner', '==', owner)
    .get();
  return snap.docs.map(doc => ({ id: doc.id, ref: doc.ref, data: doc.data() }));
}

async function resolvePendingInPlace(col, pendingId, pendingData, txn, claimedPendingIds, resolved) {
  // Resolve pending → completed. Memo/identifier only become available from the
  // bank once a transaction settles, so this is the first point they can be saved.
  await col.doc(pendingId).update({
    status: 'completed',
    identifier: txn.identifier ?? pendingData?.identifier ?? null,
    memo: txn.memo ?? null,
    resolvedAt: new Date(),
  });
  claimedPendingIds.add(pendingId);
  resolved.push({ id: pendingId, txn, previousCategorySource: pendingData?.categorySource ?? null });
}

export async function filterNewWithDb(txns, accountNumber, owner, db) {
  const col = db.collection('budget_transactions');
  const newTxns = [];
  const resolved = [];
  let pendingResolved = 0;
  const occurrenceByIndex = assignOccurrences(txns, accountNumber, owner);
  const claimedPendingIds = new Set();
  let pendingDocs = null; // lazily loaded once per account
  const shifted = []; // completed txns not matched in place, candidates for a date-shifted pending

  for (let i = 0; i < txns.length; i++) {
    const txn = txns[i];
    const occurrence = occurrenceByIndex.get(i) ?? 0;
    const id = makeTxnId(txn, accountNumber, owner, occurrence);

    const doc = await col.doc(id).get();
    if (doc.exists) {
      // A pending doc is saved under makeTxnId too, so when it carried an identifier and the
      // settled transaction keeps the same date/amount, the completed id IS the pending id.
      // Flip it to completed in place; user decisions on it are untouched.
      const data = doc.data();
      if (data?.status === 'pending' && txn.status !== 'pending' && !claimedPendingIds.has(id)) {
        await resolvePendingInPlace(col, id, data, txn, claimedPendingIds, resolved);
        pendingResolved++;
      }
      continue; // already known
    }

    let resolvedPending = false;
    if (txn.status !== 'pending') {
      // Pending docs may be stored under the description-based id (no identifier yet) or the
      // identifier-based id, with any occurrence suffix. Probe both.
      const probes = [];
      for (let probe = 0; probe <= MAX_OCCURRENCE_PROBE; probe++) {
        probes.push(makePendingId(txn, accountNumber, owner, probe));
        probes.push(makeTxnId(txn, accountNumber, owner, probe));
      }
      for (const pendingId of probes) {
        if (claimedPendingIds.has(pendingId)) continue;
        const pendingDoc = await col.doc(pendingId).get();
        if (pendingDoc.exists && pendingDoc.data()?.status === 'pending') {
          await resolvePendingInPlace(col, pendingId, pendingDoc.data(), txn, claimedPendingIds, resolved);
          pendingResolved++;
          resolvedPending = true;
          break;
        }
      }
    }
    if (resolvedPending) continue;

    const entry = { ...txn, _id: id };
    newTxns.push(entry);
    if (txn.status !== 'pending') shifted.push(entry);
  }

  // Settlement that changed the date (e.g. securities order on 23/12 settling on 24/12):
  // the pending doc has a different id, so it is matched by content and its user decisions
  // are carried onto the new completed doc, which keeps the id future scrapes will compute.
  if (shifted.length) {
    pendingDocs = await loadPendingDocs(col, accountNumber, owner);
    // A pending line the bank still reports as pending has not settled; never absorb it.
    const livePending = new Set(
      txns.filter(t => t.status === 'pending').map(t => `${t.date}|${t.description}|${t.chargedAmount}`)
    );
    const open = pendingDocs.filter(p => !claimedPendingIds.has(p.id)
      && !livePending.has(`${p.data.date}|${p.data.description}|${p.data.chargedAmount}`));
    const carried = [];
    for (const entry of shifted) {
      const candidates = open.filter(p => !claimedPendingIds.has(p.id) && isSettlementOf(p.data, entry));
      if (candidates.length !== 1) continue;
      const pending = candidates[0];
      const competing = shifted.filter(e => e !== entry && !e._carriedFrom && isSettlementOf(pending.data, e));
      if (competing.length) continue; // ambiguous: don't merge distinct transactions
      const decisions = userDecisionsFrom(pending.data);
      entry._carriedFrom = pending.id;
      entry._carried = decisions;
      entry._suppressNotify = shouldSuppressNotification(decisions);
      claimedPendingIds.add(pending.id);
      carried.push({ pending, entry });
    }
    for (const { pending, entry } of carried) {
      await pending.ref.delete();
      pendingResolved++;
      resolved.push({ id: entry._id, txn: entry, previousCategorySource: pending.data?.categorySource ?? null, carriedFrom: pending.id });
    }
  }

  return { newTxns, pendingResolved, resolved };
}

// A pending doc whose transaction no longer shows up as pending in a fresh scrape has settled
// (usually as a completed doc with a different date/description/amount, so the exact-match
// resolution above never claimed it) or was cancelled — either way it must not keep counting
// next to its completed twin. Only trusts a scrape that actually covers the pending doc's date
// (>= startDate) and ignores docs younger than a day, to avoid racing the bank's own lag.
const STALE_PENDING_MIN_AGE_MS = 24 * 3600 * 1000;

export async function purgeStalePending(txns, accountNumber, owner, startDate, db = getDb()) {
  const livePending = new Set(
    txns.filter(t => t.status === 'pending').map(t => `${t.date}|${t.description}|${t.chargedAmount}`)
  );
  const snap = await db.collection('budget_transactions')
    .where('status', '==', 'pending')
    .where('accountNumber', '==', accountNumber)
    .where('owner', '==', owner)
    .get();

  const purged = [];
  for (const doc of snap.docs) {
    const d = doc.data();
    if (!d.date || new Date(d.date) < startDate) continue;
    const created = d.createdAt?.toDate?.() ?? new Date(d.createdAt);
    if (Date.now() - created.getTime() < STALE_PENDING_MIN_AGE_MS) continue;
    if (livePending.has(`${d.date}|${d.description}|${d.chargedAmount}`)) continue;
    await doc.ref.delete();
    purged.push({ id: doc.id, date: d.date, description: d.description, chargedAmount: d.chargedAmount, identifier: d.identifier ?? null, data: d });
  }
  return purged;
}

// purgeStalePending deletes pending docs that vanished from the bank before their completed
// twin was saved. Carry their user decisions onto a new completed txn from the same run when
// the match is unique; returns the carried pairs. Mutates newTxns entries.
export function carryPurgedDecisions(purged, newTxns) {
  const carried = [];
  const candidatesNew = newTxns.filter(t => t.status !== 'pending' && !t._carriedFrom);
  for (const p of purged) {
    const pending = p.data ?? p;
    const matches = candidatesNew.filter(t => !t._carriedFrom && isSettlementOf(pending, t));
    if (matches.length !== 1) continue;
    const target = matches[0];
    const others = purged.filter(q => q !== p && isSettlementOf(q.data ?? q, target));
    if (others.length) continue;
    const decisions = userDecisionsFrom(pending);
    target._carriedFrom = p.id;
    target._carried = decisions;
    target._suppressNotify = shouldSuppressNotification(decisions);
    carried.push({ from: p.id, to: target._id });
  }
  return carried;
}

export async function filterNew(txns, accountNumber, owner) {
  const db = getDb();
  return filterNewWithDb(txns, accountNumber, owner, db);
}

export async function saveTxn(txn, accountNumber, owner, category, categorySource, telegramMessageId = null) {
  const id = txn._id ?? makeTxnId(txn, accountNumber, owner);
  const carried = txn._carried ?? null;
  const keepCategory = carried && USER_CATEGORY_SOURCES.has(carried.categorySource);
  const doc = {
    id,
    date: txn.date,
    processedDate: txn.processedDate,
    description: txn.description,
    chargedAmount: txn.chargedAmount,
    originalAmount: txn.originalAmount,
    originalCurrency: txn.originalCurrency,
    accountNumber,
    owner,
    status: txn.status,
    type: txn.type,
    identifier: txn.identifier ?? null,
    memo: txn.memo ?? null,
    installments: txn.installments ?? null,
    category: keepCategory ? (carried.category ?? null) : (category ?? null),
    categorySource: keepCategory ? carried.categorySource : (categorySource ?? null),
    telegramMessageId,
    createdAt: new Date(),
  };
  if (carried) {
    for (const f of USER_DECISION_FIELDS) {
      if (f === 'telegramMessageId') continue; // handled by caller
      if (Object.prototype.hasOwnProperty.call(carried, f)) doc[f] = carried[f];
    }
    doc.carriedFromPendingId = txn._carriedFrom ?? null;
  }
  await getDb().collection('budget_transactions').doc(id).set(doc);
  return id;
}

export async function updateCategory(txnId, category) {
  await getDb().collection('budget_transactions').doc(txnId).update({
    category,
    categorySource: 'manual',
    updatedAt: new Date(),
  });
}

export async function updateCategoryAuto(txnId, category, source) {
  await getDb().collection('budget_transactions').doc(txnId).update({
    category,
    categorySource: source,
    updatedAt: new Date(),
  });
}

export async function updateTelegramMessageId(txnId, messageId) {
  await getDb().collection('budget_transactions').doc(txnId).update({ telegramMessageId: messageId });
}

export async function updateIgnored(txnId, ignored) {
  await getDb().collection('budget_transactions').doc(txnId).update({
    ignored: ignored ? true : false,
    updatedAt: new Date(),
  });
}
