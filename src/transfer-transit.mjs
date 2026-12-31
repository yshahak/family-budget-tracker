import { israelDateKey } from './budget.mjs';

const DAY_MS = 86400000;
const WINDOW_DAYS = 5;

function dateKey(v) {
  if (!v) return null;
  const d = typeof v.toDate === 'function' ? v.toDate() : new Date(typeof v === 'object' && typeof v._seconds === 'number' ? v._seconds * 1000 : v);
  return Number.isNaN(d.getTime()) ? null : israelDateKey(d);
}
const daysBetween = (a, b) => (Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY_MS;

export function isTransferDebit(t) {
  if (!(Number(t?.chargedAmount) < 0)) return false;
  const desc = String(t.description ?? '');
  const text = desc + ' ' + String(t.memo ?? '');
  if (/bit|ביט|paybox|פייבוקס|מט["״']?ח|paypal/i.test(desc)) return false;
  return /העבר|העב['׳]|העברה|transfer/i.test(text) && !/הוראת[- ]קבע/.test(desc);
}

// Keep transfer evidence alongside balances. Salary accounts remain excluded from budget_transactions,
// and incoming Hapoalim credits remain excluded from expense processing.
export function transferEvidence(company, txns, now = new Date()) {
  if (!Array.isArray(txns)) return {};
  const today = israelDateKey(now);
  const recent = t => {
    const d = dateKey(t?.date);
    return d && daysBetween(d, today) <= WINDOW_DAYS + 2 && daysBetween(d, today) >= -WINDOW_DAYS;
  };
  if (company === 'leumi' || company === 'mizrahi') {
    return {
      outgoingTransfers: txns.filter(t => recent(t) && isTransferDebit(t)).map(t => ({
        date: t.date instanceof Date ? t.date.toISOString() : String(t.date),
        amount: -Number(t.chargedAmount),
        description: String(t.description ?? ''),
      })),
    };
  }
  if (company === 'hapoalim') {
    return {
      incomingCredits: txns.filter(t => recent(t) && Number(t.chargedAmount) > 0).map(t => ({
        date: t.date instanceof Date ? t.date.toISOString() : String(t.date),
        amount: Number(t.chargedAmount),
      })),
    };
  }
  return {};
}

export function detectTransfersInTransit(byCompany, txns = [], now = new Date()) {
  const dest = byCompany.hapoalim;
  if (!dest || typeof dest.balance !== 'number') return [];
  const today = israelDateKey(now);

  let incoming = Array.isArray(dest.incomingCredits) ? [...dest.incomingCredits] : [];
  if (!Array.isArray(dest.incomingCredits)) {
    incoming = (txns ?? []).filter(t => Number(t.chargedAmount) > 0 && dest.accountNumber &&
      String(t.accountNumber ?? '') === String(dest.accountNumber))
      .map(t => ({ date: t.date, amount: Number(t.chargedAmount) }));
  }
  const used = new Set();
  const outgoing = [];
  for (const from of ['mizrahi', 'leumi']) {
    const src = byCompany[from];
    if (!src) continue;
    const rows = Array.isArray(src.outgoingTransfers) ? src.outgoingTransfers :
      (txns ?? []).filter(t => isTransferDebit(t) && (
        (src.accountNumber && String(t.accountNumber ?? '') === String(src.accountNumber)) ||
        (src.owner && t.owner === src.owner && from !== 'hapoalim')
      )).map(t => ({ date: t.date, amount: -Number(t.chargedAmount), description: t.description, raw: t }));
    for (const row of rows) {
      const date = dateKey(row.date);
      const amount = Number(row.amount);
      if (!date || !(amount > 0)) continue;
      const age = daysBetween(date, today);
      // Future-dated outgoing transfers have not left the source account.
      if (age < 0 || age > WINDOW_DAYS) continue;
      outgoing.push({ from, date, amount, description: String(row.description ?? '') });
    }
  }
  outgoing.sort((a, b) => a.date.localeCompare(b.date));

  const result = [];
  for (const out of outgoing) {
    let best = -1, bestDistance = Infinity;
    incoming.forEach((inc, i) => {
      if (used.has(i)) return;
      const date = dateKey(inc.date);
      if (!date || Math.abs(Number(inc.amount) - out.amount) > 0.01) return;
      const delta = daysBetween(out.date, date);
      if (delta < -1 || delta > WINDOW_DAYS + 2) return;
      const distance = Math.abs(delta);
      if (distance < bestDistance) { best = i; bestDistance = distance; }
    });
    if (best >= 0) used.add(best);
    else result.push({ from: out.from, to: 'hapoalim', date: out.date, amount: out.amount });
  }
  return result;
}
