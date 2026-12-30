import { getDb } from './firestore.mjs';
import { txnAllocations } from './splits.mjs';
import { israelDateKey, isFutureTransaction, monthBounds } from './budget.mjs';

const IGNORED_CATEGORIES = new Set(['התעלם', 'ignore']);
const UNASSIGNED_PROJECT = 'ללא פרויקט';

function esc(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function fmtIls(n) {
  return Math.round(n).toLocaleString('he-IL');
}

// Normalize a date value ('YYYY-MM-DD', Date, Firestore Timestamp, or ISO string) to 'YYYY-MM-DD' in Asia/Jerusalem.
export function normalizeDateKey(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.trim())) return v.trim();
  if (typeof v?.toDate === 'function') return israelDateKey(v.toDate());
  if (typeof v === 'object' && typeof v._seconds === 'number') return israelDateKey(new Date(v._seconds * 1000));
  return israelDateKey(v);
}

// True when a transaction dated `txnDate` may be assigned to `project`.
// If `project.closeDate` is set, transactions strictly after closeDate are rejected.
export function isProjectOpenForDate(project, txnDate) {
  if (!project) return { open: false, reason: 'unknown project' };
  const closeDate = normalizeDateKey(project.closeDate);
  if (!closeDate) return { open: true, closeDate: null };
  const txnKey = normalizeDateKey(txnDate);
  if (txnKey && txnKey > closeDate) {
    return {
      open: false,
      reason: `project "${project.name ?? project.id}" is closed (closeDate ${closeDate})`,
      closeDate,
      txnDate: txnKey,
    };
  }
  return { open: true, closeDate, txnDate: txnKey };
}

export function sumPreTrackedPayments(project, { year = null } = {}) {
  const list = Array.isArray(project?.preTrackedPayments) ? project.preTrackedPayments : [];
  let sum = 0;
  for (const p of list) {
    if (!p || typeof p.amount !== 'number' || !Number.isFinite(p.amount)) continue;
    if (year !== null) {
      const k = normalizeDateKey(p.date);
      if (!k || !k.startsWith(String(year) + '-')) continue;
    }
    sum += p.amount;
  }
  return sum;
}

/**
 * Pure: aggregates episodic amounts within a set of transactions (e.g. a single month).
 * Returns { total, futureTotal, byProject: [{ project, spent, futureSpent, count }] }.
 */
export function aggregateMonthlyEpisodic(txns, { now = new Date() } = {}) {
  const byProject = new Map();
  let total = 0;
  let futureTotal = 0;

  for (const t of txns) {
    if (!t || t.ignored || IGNORED_CATEGORIES.has(t.category)) continue;
    if (typeof t.chargedAmount !== 'number' || Number.isNaN(t.chargedAmount)) continue;
    const future = isFutureTransaction(t.date, now);
    for (const a of txnAllocations(t)) {
      if (!a.episodic) continue;
      const spendDelta = -a.chargedAmount;
      const key = a.project || UNASSIGNED_PROJECT;
      const entry = byProject.get(key) ?? { project: key, spent: 0, futureSpent: 0, count: 0 };
      if (future) {
        entry.futureSpent += spendDelta;
        futureTotal += spendDelta;
      } else {
        entry.spent += spendDelta;
        total += spendDelta;
      }
      entry.count++;
      byProject.set(key, entry);
    }
  }

  const list = [...byProject.values()]
    .map(p => ({ ...p, spent: Math.max(0, p.spent), futureSpent: Math.max(0, p.futureSpent) }))
    .filter(p => p.spent > 0 || p.futureSpent > 0)
    .sort((a, b) => (b.spent + b.futureSpent) - (a.spent + a.futureSpent));

  return {
    total: Math.max(0, total),
    futureTotal: Math.max(0, futureTotal),
    byProject: list,
  };
}

/**
 * Pure: computes per-project totals across all (or a given year's) transactions + preTrackedPayments.
 * Tolerates missing/null plannedAmount (no over-plan flag when unset).
 */
export function aggregateProjectTotals(projects, txns, { now = new Date(), year = null } = {}) {
  const map = new Map();
  for (const p of projects ?? []) {
    if (!p) continue;
    const name = (typeof p.name === 'string' && p.name.trim()) ? p.name.trim() : String(p.id ?? '');
    if (!name) continue;
    const planned = (typeof p.plannedAmount === 'number' && Number.isFinite(p.plannedAmount) && p.plannedAmount > 0)
      ? p.plannedAmount
      : null;
    map.set(name, {
      id: p.id ?? name,
      name,
      plannedAmount: planned,
      fundingSource: typeof p.fundingSource === 'string' && p.fundingSource.trim() ? p.fundingSource.trim() : null,
      startDate: normalizeDateKey(p.startDate),
      closeDate: normalizeDateKey(p.closeDate),
      notes: typeof p.notes === 'string' && p.notes.trim() ? p.notes.trim() : null,
      preTrackedPayments: Array.isArray(p.preTrackedPayments) ? p.preTrackedPayments : [],
      preTrackedSpent: sumPreTrackedPayments(p, { year }),
      txSpent: 0,
      txFutureSpent: 0,
      txCount: 0,
      overPlanAlertedAt: p.overPlanAlertedAt ?? null,
      overPlanAlertedPlanned: p.overPlanAlertedPlanned ?? null,
    });
  }

  for (const t of txns ?? []) {
    if (!t || t.ignored || IGNORED_CATEGORIES.has(t.category)) continue;
    if (typeof t.chargedAmount !== 'number' || Number.isNaN(t.chargedAmount)) continue;
    if (year !== null) {
      const k = normalizeDateKey(t.date);
      if (!k || !k.startsWith(String(year) + '-')) continue;
    }
    const future = isFutureTransaction(t.date, now);
    for (const a of txnAllocations(t)) {
      if (!a.episodic) continue;
      const name = a.project || UNASSIGNED_PROJECT;
      if (!map.has(name)) {
        map.set(name, {
          id: name,
          name,
          plannedAmount: null,
          fundingSource: null,
          startDate: null,
          closeDate: null,
          notes: null,
          preTrackedPayments: [],
          preTrackedSpent: 0,
          txSpent: 0,
          txFutureSpent: 0,
          txCount: 0,
          overPlanAlertedAt: null,
          overPlanAlertedPlanned: null,
        });
      }
      const entry = map.get(name);
      const spendDelta = -a.chargedAmount;
      if (future) entry.txFutureSpent += spendDelta;
      else entry.txSpent += spendDelta;
      entry.txCount++;
    }
  }

  return [...map.values()]
    .map(p => {
      const txSpent = Math.max(0, p.txSpent);
      const txFutureSpent = Math.max(0, p.txFutureSpent);
      const totalSpent = Math.max(0, txSpent + p.preTrackedSpent);
      const totalWithFuture = Math.max(0, totalSpent + txFutureSpent);
      const overPlan = p.plannedAmount !== null && totalSpent > p.plannedAmount
        ? totalSpent - p.plannedAmount
        : 0;
      const pct = p.plannedAmount !== null ? Math.round((totalSpent / p.plannedAmount) * 100) : null;
      return {
        ...p,
        txSpent,
        txFutureSpent,
        totalSpent,
        totalWithFuture,
        overPlan,
        pct,
      };
    })
    .sort((a, b) => b.totalSpent - a.totalSpent || a.name.localeCompare(b.name, 'he'));
}

export function formatMonthlyEpisodicLine(summary) {
  if (!summary || (summary.total <= 0 && summary.futureTotal <= 0)) return null;
  const futurePart = summary.futureTotal > 0 ? ` (+₪${fmtIls(summary.futureTotal)} צפוי)` : '';
  const projs = summary.byProject ?? [];
  let detail = '';
  if (projs.length >= 1 && projs.length <= 3) {
    detail = ' (' + projs.map(p => `${esc(p.project)} ₪${fmtIls(p.spent + p.futureSpent)}`).join(', ') + ')';
  } else if (projs.length > 3) {
    detail = ` (${projs.length} פרויקטים)`;
  }
  return `🎯 <b>מחוץ לקצב:</b> ₪${fmtIls(summary.total)}${futurePart}${detail}`;
}

export function formatProjectsSummaryMessage(projectTotals, { year = null } = {}) {
  const title = year ? `🎯 <b>פרויקטים חריגים — ${year}</b>` : '🎯 <b>פרויקטים חריגים (סיכום כולל)</b>';
  if (!projectTotals || projectTotals.length === 0) {
    return `${title}\n\nאין פרויקטים חריגים מוגדרים.`;
  }
  const lines = [title, ''];
  let grandTotal = 0;
  for (const p of projectTotals) {
    grandTotal += p.totalSpent;
    const icon = p.overPlan > 0 ? '🚨' : (p.closeDate ? '🔒' : '🎯');
    const amountPart = p.plannedAmount !== null
      ? `₪${fmtIls(p.totalSpent)} / ₪${fmtIls(p.plannedAmount)} (${p.pct}%)` + (p.overPlan > 0 ? ` — חריגה ₪${fmtIls(p.overPlan)}` : '')
      : `₪${fmtIls(p.totalSpent)} (ללא תקציב מתוכנן)`;
    const meta = [];
    if (p.preTrackedSpent > 0) meta.push(`כולל ₪${fmtIls(p.preTrackedSpent)} מוקדמים`);
    if (p.txFutureSpent > 0) meta.push(`+₪${fmtIls(p.txFutureSpent)} צפוי`);
    if (p.fundingSource) meta.push(`מימון: ${esc(p.fundingSource)}`);
    if (p.closeDate) meta.push(`סגור מ־${p.closeDate}`);
    const metaStr = meta.length ? `\n   <i>${meta.join(' | ')}</i>` : '';
    lines.push(`${icon} <b>${esc(p.name)}</b>  ${amountPart}${metaStr}`);
  }
  lines.push('', `💰 <b>סה"כ פרויקטים:</b> ₪${fmtIls(grandTotal)}`);
  return lines.join('\n');
}

export function formatOverPlanAlert(project) {
  const meta = project.fundingSource ? `\nמקור מימון: ${esc(project.fundingSource)}` : '';
  return (
    `🚨 <b>חריגה מפרויקט: ${esc(project.name)}</b>\n` +
    `הוצאה מצטברת: <b>₪${fmtIls(project.totalSpent)}</b> מול תכנון ₪${fmtIls(project.plannedAmount)} (${project.pct}%, +₪${fmtIls(project.overPlan)})${meta}`
  );
}

// ── Firestore helpers ────────────────────────────────────────────────────────

export async function loadProjects(db = null) {
  const snap = await (db ?? getDb()).collection('budget_projects').get();
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

export async function findProjectByName(db, name) {
  if (!name || typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (!trimmed) return null;
  const d = db ?? getDb();
  const direct = await d.collection('budget_projects').doc(trimmed).get();
  if (direct.exists) return { id: direct.id, ...direct.data() };
  const all = await loadProjects(d);
  return all.find(p => p.name === trimmed || p.id === trimmed) ?? null;
}

export async function getMonthlyEpisodicSummary(month = null, { now = new Date(), db = null } = {}) {
  const { start, end } = monthBounds(month);
  const snap = await (db ?? getDb())
    .collection('budget_transactions')
    .where('date', '>=', start)
    .where('date', '<', end)
    .get();
  return aggregateMonthlyEpisodic(snap.docs.map(d => d.data()), { now });
}

export async function getProjectsSummary({ year = null, now = new Date(), db = null } = {}) {
  const d = db ?? getDb();
  const [projects, txnSnap] = await Promise.all([
    loadProjects(d),
    d.collection('budget_transactions').get(),
  ]);
  const txns = txnSnap.docs.map(doc => doc.data());
  return aggregateProjectTotals(projects, txns, { now, year });
}

/**
 * Checks all projects with a positive plannedAmount and alerts once per threshold crossing.
 * Never spams daily: persists overPlanAlertedAt + overPlanAlertedPlanned on the project doc.
 */
export async function checkProjectOverPlanAlerts({ db = null, send, now = new Date() } = {}) {
  const d = db ?? getDb();
  const totals = await getProjectsSummary({ now, db: d });
  const alerted = [];

  for (const p of totals) {
    if (p.plannedAmount === null || p.totalSpent <= p.plannedAmount) continue;
    const alreadyAlerted =
      Boolean(p.overPlanAlertedAt) &&
      (p.overPlanAlertedPlanned == null || p.overPlanAlertedPlanned >= p.plannedAmount);
    if (alreadyAlerted) continue;

    if (typeof send === 'function') {
      await send(formatOverPlanAlert(p));
    }
    await d.collection('budget_projects').doc(p.id).update({
      overPlanAlertedAt: now,
      overPlanAlertedPlanned: p.plannedAmount,
      overPlanAlertedSpent: p.totalSpent,
    });
    alerted.push({ id: p.id, name: p.name, totalSpent: p.totalSpent, plannedAmount: p.plannedAmount, overPlan: p.overPlan });
  }

  return { alerted };
}
