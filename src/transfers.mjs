import { getDb } from './firestore.mjs';
import { israelDateKey } from './budget.mjs';
import { loadBankAccounts, computeCardMinimums, BANK_LABELS, ALERTS_COLLECTION } from './accounts.mjs';

// Phase 3: transfer recommendations between the three checking accounts (recommendations only,
// Yaakov executes the transfers himself). Pure functions + a Firestore loader.

const TZ = 'Asia/Jerusalem';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const IGNORED_CATEGORIES = new Set(['התעלם', 'ignore']);

// Which checking account the Tafahot mortgage is debited from. Moving it to Mizrahi = change this to 'mizrahi'
// (or set env MORTGAGE_BANK=mizrahi).
export const MORTGAGE_BANK = process.env.MORTGAGE_BANK || 'hapoalim';

export const TRANSFERS_CONFIG = {
  mortgageBank: MORTGAGE_BANK,
  mortgageAmount: 6980,
  mortgageDay: 15,
  buffers: { mizrahi: 1500, leumi: 1500, hapoalim: 5000 },
  moneyMarketMin: 5000,
  staleHours: 36,
  // Money-market push needs a fresher Hapoalim balance than the generic stale flag (24h, not 36h).
  moneyMarketPushMaxAgeHours: 24,
  // Mizrahi/Leumi transfer actions are not pushed when that bank's balance is older than this.
  salaryBankPushMaxAgeHours: 48,
  minTransfer: 100,
  // Cards billed to each account. Hapoalim gets every other credit card; 0046 is the Isracard Direct
  // debit card (charged immediately in Hapoalim, already reflected in the balance) and is excluded.
  cards: { mizrahi: ['9923'], leumi: ['5157'] },
  debitCards: ['0046'],
  // Fixed bank obligations: day of month, amount (negative = money coming in).
  // Loan debit days are not stored anywhere; assumed the 1st (conservative: counted before the salary).
  obligations: {
    mizrahi: [{ day: 1, amount: 784, label: 'הלוואת מזרחי' }],
    leumi: [
      { day: 1, amount: 867, label: 'הלוואת לאומי 1' },
      { day: 1, amount: 1550, label: 'הלוואת לאומי 2' },
      { day: 1, amount: -2400, label: 'הוראת קבע מפועלים', incoming: true },
    ],
    hapoalim: [
      { day: 1, amount: 8750, label: 'הוראות קבע 1 לחודש' },
      { day: 10, amount: 1524, label: 'הלוואת מנורה' },
    ],
  },
  salaryDay: { mizrahi: 1, leumi: 0 }, // 0 = last day of month
  // The horizon ends the day BEFORE the next salary (salary-day charges are covered by the salary itself).
  // actionMinTransfer: smallest Mizrahi/Leumi -> Hapoalim transfer worth instructing.
  actionMinTransfer: 500,
  pushDedupDays: 7,
};

// ── Date helpers (Israel calendar dates as 'YYYY-MM-DD') ─────────────────────

const keyOf = d => israelDateKey(d);
function addDays(key, n) { const d = new Date(key + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function daysInMonth(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
const dm = key => key.slice(8, 10) + '/' + key.slice(5, 7);

function toDate(v) {
  if (!v) return null;
  if (typeof v.toDate === 'function') return v.toDate();
  if (v instanceof Date) return v;
  if (typeof v === 'object' && typeof v._seconds === 'number') return new Date(v._seconds * 1000);
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Next salary date (>= today): Mizrahi on the 1st, Leumi on the last day of the month.
export function nextSalaryDates(now = new Date(), cfg = TRANSFERS_CONFIG) {
  const today = keyOf(now);
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  const [ny, nm] = m === 12 ? [y + 1, 1] : [y, m + 1];
  const mk = (yy, mm, day) => yy + '-' + String(mm).padStart(2, '0') + '-' + String(day === 0 ? daysInMonth(yy, mm) : day).padStart(2, '0');
  const next = day => { const cur = mk(y, m, day); return cur >= today ? cur : mk(ny, nm, day); };
  const mizrahi = next(cfg.salaryDay.mizrahi);
  const leumi = next(cfg.salaryDay.leumi);
  return { mizrahi, leumi, household: mizrahi < leumi ? mizrahi : leumi };
}

// Horizon = day before the next salary date that is strictly after today.
// Before payday (e.g. 23/12): Mizrahi -> 31/12, Leumi -> 30/12, so 01-03/01 bills/loans are NOT counted.
// On/after payday (31/12 Leumi, 01/01 Mizrahi): the next salary is next month's, so 01-03 charges are reserved.
export function salaryHorizon(company, now = new Date(), cfg = TRANSFERS_CONFIG) {
  const today = keyOf(now);
  const day = cfg.salaryDay[company];
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  const mk = (yy, mm) => yy + '-' + String(mm).padStart(2, '0') + '-' + String(day === 0 ? daysInMonth(yy, mm) : day).padStart(2, '0');
  let key = mk(y, m);
  let yy = y, mm = m;
  while (key <= today) { mm++; if (mm > 12) { mm = 1; yy++; } key = mk(yy, mm); }
  return addDays(key, -1);
}

function obligationOccurrences(day, today, horizon) {
  const out = [];
  let y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  for (let i = 0; i < 3; i++) {
    const key = y + '-' + String(m).padStart(2, '0') + '-' + String(Math.min(day, daysInMonth(y, m))).padStart(2, '0');
    if (key > today && key <= horizon) out.push(key);
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}

// ── Card charges ────────────────────────────────────────────────────────────

const last4 = v => { const s = String(v ?? '').trim(); return s.length > 4 ? s.slice(-4) : s; };
const isCardTxn = t => /^\d{4}$/.test(String(t.accountNumber ?? '').trim());
const isIgnored = t => t.ignored === true || IGNORED_CATEGORIES.has(t.category);
const round2 = n => Math.round(n * 100) / 100;

// Upcoming billings of the given cards: processedDate (billing date) after now and <= horizon, per card + date.
export function upcomingCardCharges(txns, { now = new Date(), horizon, include = null, exclude = [] }) {
  const groups = new Map();
  for (const t of txns ?? []) {
    if (!isCardTxn(t) || isIgnored(t)) continue;
    const card = last4(t.accountNumber);
    if (include && !include.includes(card)) continue;
    if (exclude.includes(card)) continue;
    const pd = toDate(t.processedDate);
    if (!pd || pd.getTime() <= now.getTime()) continue;
    const date = keyOf(pd);
    if (date > horizon) continue;
    const k = card + '|' + date;
    const g = groups.get(k) ?? { kind: 'card', card, date, amount: 0, count: 0, label: 'כרטיס ' + card };
    g.amount += -(Number(t.chargedAmount) || 0);
    g.count++;
    groups.set(k, g);
  }
  return [...groups.values()].map(g => ({ ...g, amount: round2(g.amount) })).filter(g => g.amount !== 0)
    .sort((a, b) => a.date.localeCompare(b.date) || a.card.localeCompare(b.card));
}

function fixedItems(list, today, horizon) {
  const out = [];
  for (const o of list ?? []) {
    for (const date of obligationOccurrences(o.day, today, horizon)) {
      out.push({ kind: o.incoming ? 'incoming' : 'fixed', date, amount: o.amount, label: o.label });
    }
  }
  return out;
}

const sumItems = items => round2(items.reduce((s, i) => s + i.amount, 0));
const byDate = (a, b) => a.date.localeCompare(b.date);

// ── Plan ────────────────────────────────────────────────────────────────────

export function computeTransfersPlan({ accounts, cardTxns, now = new Date(), config = {} }) {
  const cfg = { ...TRANSFERS_CONFIG, ...config, buffers: { ...TRANSFERS_CONFIG.buffers, ...(config.buffers ?? {}) } };
  const today = keyOf(now);
  const salaries = nextSalaryDates(now, cfg);
  const byCompany = {};
  for (const a of accounts ?? []) if (a?.company) byCompany[a.company] = a;

  const acctInfo = company => {
    const a = byCompany[company];
    const upd = toDate(a?.updatedAt);
    const balance = typeof a?.balance === 'number' && Number.isFinite(a.balance) ? a.balance : null;
    return {
      company, label: BANK_LABELS[company] ?? company, balance,
      updatedAt: upd ? upd.toISOString() : null,
      missing: balance === null,
      stale: balance === null || !upd || now.getTime() - upd.getTime() > cfg.staleHours * HOUR_MS,
    };
  };

  const mortgage = { day: cfg.mortgageDay, amount: cfg.mortgageAmount, label: 'משכנתא טפחות' };

  const salaryAcct = company => {
    const info = acctInfo(company);
    const salaryDate = salaries[company];
    const horizon = salaryHorizon(company, now, cfg);
    const items = [
      ...upcomingCardCharges(cardTxns, { now, horizon, include: cfg.cards[company] ?? [] }),
      ...fixedItems(cfg.obligations[company], today, horizon),
    ];
    if (cfg.mortgageBank === company) items.push(...fixedItems([mortgage], today, horizon));
    items.sort(byDate);
    const upcomingTotal = sumItems(items);
    const buffer = cfg.buffers[company];
    const out = { ...info, salaryDate, horizon, items, upcomingTotal, buffer, net: null, transferToHapoalim: 0, shortfall: 0 };
    if (info.balance !== null) {
      out.net = round2(info.balance - upcomingTotal - buffer);
      if (out.net >= cfg.minTransfer) out.transferToHapoalim = Math.floor(out.net / 100) * 100;
      // A real shortfall = upcoming charges before the salary exceed the balance (being below the buffer is not a shortfall).
      if (upcomingTotal > info.balance) out.shortfall = Math.ceil(upcomingTotal - info.balance);
    }
    return out;
  };

  const mizrahi = salaryAcct('mizrahi');
  const leumi = salaryAcct('leumi');

  const hInfo = acctInfo('hapoalim');
  // Hapoalim follows the household salary cycle: until the day before the next Leumi salary (end of month);
  // on/after it, until the day before the following one.
  const horizon = salaryHorizon('leumi', now, cfg);
  const items = [
    ...upcomingCardCharges(cardTxns, { now, horizon, exclude: [...cfg.cards.mizrahi, ...cfg.cards.leumi, ...cfg.debitCards] }),
    ...fixedItems(cfg.obligations.hapoalim, today, horizon),
  ];
  if (cfg.mortgageBank === 'hapoalim') items.push(...fixedItems([mortgage], today, horizon));
  items.sort(byDate);
  const upcomingTotal = sumItems(items);
  const transfersIn = mizrahi.transferToHapoalim + leumi.transferToHapoalim;
  const buffer = cfg.buffers.hapoalim;
  // Shortfalls on Mizrahi/Leumi are topped up from Hapoalim, so reserve them before recommending the money-market fund.
  const topUpsOut = mizrahi.shortfall + leumi.shortfall;
  const projectedAvailable = hInfo.balance === null ? null : round2(hInfo.balance + transfersIn - topUpsOut - upcomingTotal - buffer);
  // A Hapoalim balance older than moneyMarketPushMaxAgeHours (or missing) never yields a money-market recommendation.
  const hUpdDate = hInfo.updatedAt ? new Date(hInfo.updatedAt) : null;
  const moneyMarketSkippedStale = hInfo.missing || !hUpdDate
    || now.getTime() - hUpdDate.getTime() > cfg.moneyMarketPushMaxAgeHours * HOUR_MS;
  const moneyMarketRecommendation = !moneyMarketSkippedStale && projectedAvailable !== null && projectedAvailable >= cfg.moneyMarketMin
    ? Math.floor(projectedAvailable / 1000) * 1000 : 0;
  const hapoalim = {
    ...hInfo, salaryDate: salaries.household, horizon, items, upcomingTotal, transfersIn, topUpsOut, buffer,
    projectedAvailable, moneyMarketRecommendation, moneyMarketSkippedStale,
  };

  return {
    generatedAt: now.toISOString(),
    today,
    mortgageBank: cfg.mortgageBank,
    salaries,
    accounts: { hapoalim, mizrahi, leumi },
    cardMinimums: computeCardMinimums(cardTxns, { now }),
  };
}

// ── Firestore loader ────────────────────────────────────────────────────────

export async function loadTransfersPlan({ now = new Date(), db = getDb(), config = {} } = {}) {
  const since = new Date(now.getTime() - 75 * DAY_MS).toISOString();
  const [accounts, snap] = await Promise.all([
    loadBankAccounts(db),
    db.collection('budget_transactions').where('date', '>=', since).get(),
  ]);
  return computeTransfersPlan({ accounts, cardTxns: snap.docs.map(d => d.data()), now, config });
}

// ── Actions ─────────────────────────────────────────────────────────────────

// Concrete transfer instructions, in execution order. Amounts are as computed (rounded down to 100 / 1000).
export function transfersActions(plan, cfg = TRANSFERS_CONFIG) {
  const A = plan.accounts;
  const actions = [];
  for (const c of ['mizrahi', 'leumi']) {
    const a = A[c];
    if (a.missing) continue;
    if (a.shortfall > 0) actions.push({ kind: 'shortfall', bank: c, amount: a.shortfall });
    else if (a.transferToHapoalim >= cfg.actionMinTransfer) actions.push({ kind: 'to_hapoalim', bank: c, amount: a.transferToHapoalim });
  }
  const h = A.hapoalim;
  if (!h.missing && h.moneyMarketRecommendation >= cfg.moneyMarketMin) {
    actions.push({ kind: 'money_market', bank: 'hapoalim', amount: h.moneyMarketRecommendation, stale: !!h.stale });
  }
  return actions;
}

const LABEL = { hapoalim: 'פועלים', mizrahi: 'מזרחי', leumi: 'לאומי' };

export function actionLine(a) {
  if (a.kind === 'to_hapoalim') return '• העבר ' + ils(a.amount) + ' מ' + LABEL[a.bank] + ' לפועלים';
  if (a.kind === 'money_market') return '• העבר ' + ils(a.amount) + ' מפועלים לקרן כספית' + (a.stale ? ' (יתרת פועלים לא עדכנית)' : '');
  return '• ⚠️ העבר ' + ils(a.amount) + ' מפועלים ל' + LABEL[a.bank] + ' לפני החיוב הקרוב';
}

// Signature for push dedup: each action rounded to the nearest 500, plus the salary-cycle month.
export function transfersSignature(actions, plan) {
  const cycle = (plan.accounts.leumi.horizon ?? plan.today).slice(0, 7);
  const parts = actions.map(a => a.kind + ':' + a.bank + ':' + Math.round(a.amount / 500) * 500).sort();
  return cycle + '|' + parts.join(',');
}

// ── Telegram formatting ─────────────────────────────────────────────────────

const ils = n => (n < 0 ? '-' : '') + '₪' + Math.round(Math.abs(n)).toLocaleString('he-IL');
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function stamp(iso) {
  if (!iso) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(iso));
  const p = t => parts.find(x => x.type === t)?.value ?? '';
  return p('day') + '/' + p('month') + ' ' + p('hour') + ':' + p('minute');
}

const itemText = i => esc(i.label) + ' ' + dm(i.date) + ' ' + (i.amount < 0 ? '+' : '') + ils(Math.abs(i.amount));
const itemsText = items => items.length ? items.map(itemText).join(' · ') : 'אין';

// Action-first: "לביצוע עכשיו" block on top, compact breakdown below.
// opts.push = true for the automatic push (no "nothing to do" line, push title).
export function formatTransfersMessage(plan, { push = false, omitMoneyMarket = false } = {}) {
  const A = plan.accounts;
  const actions = transfersActions(plan).filter(a => !(omitMoneyMarket && a.kind === 'money_market'))
    .filter(a => !(push && (a.bank === 'mizrahi' || a.bank === 'leumi') && salaryBankTooOld(A[a.bank], new Date(plan.generatedAt))));
  const lines = [];
  if (push) lines.push('💸 <b>המלצת העברות בין חשבונות</b>', '');
  lines.push('<b>לביצוע עכשיו:</b>');
  if (actions.length) for (const a of actions) lines.push(actionLine(a));
  else if (!push) lines.push('• אין העברות לביצוע כרגע.');
  lines.push('');

  lines.push('🏦 <b>יתרות:</b> ' + ['hapoalim', 'mizrahi', 'leumi'].map(c => {
    const a = A[c];
    if (a.missing) return a.label + ' — אין נתון';
    return a.label + ' ' + ils(a.balance) + ' (' + stamp(a.updatedAt) + (a.stale ? ' ⚠️ ישן' : '') + ')';
  }).join(' · '));

  for (const c of ['mizrahi', 'leumi']) {
    const a = A[c];
    if (a.missing) { lines.push('<b>' + a.label + '</b>: אין יתרה שמורה'); continue; }
    let status;
    if (a.shortfall > 0) status = '⚠️ חסר ' + ils(a.shortfall);
    else if (a.transferToHapoalim >= TRANSFERS_CONFIG.actionMinTransfer) status = '➡️ ' + ils(a.transferToHapoalim) + ' לפועלים';
    else status = '✅';
    lines.push('<b>' + a.label + '</b> (עד ' + dm(a.horizon) + '): צפוי ' + ils(a.upcomingTotal) + ' — ' + itemsText(a.items) +
      ' · כרית ' + ils(a.buffer) + ' · נטו ' + ils(a.net) + ' ' + status);
  }

  const h = A.hapoalim;
  if (h.missing) lines.push('<b>פועלים</b>: אין יתרה שמורה', 'יתרת פועלים ישנה, לא מחשב המלצת קרן כספית');
  else {
    lines.push('<b>פועלים</b> (עד ' + dm(h.horizon) + '): צפוי ' + ils(h.upcomingTotal) + ' — ' + itemsText(h.items) +
      (h.transfersIn > 0 ? ' · נכנס מהעברות ' + ils(h.transfersIn) : '') +
      (h.topUpsOut > 0 ? ' · כיסוי חוסרים ' + ils(h.topUpsOut) : '') +
      ' · כרית ' + ils(h.buffer) + ' · פנוי ' + ils(h.projectedAvailable) +
      (h.moneyMarketRecommendation > 0 && !omitMoneyMarket ? ' · 💰 לקרן כספית ' + ils(h.moneyMarketRecommendation) : ''));
    if (h.moneyMarketSkippedStale) lines.push('יתרת פועלים ישנה, לא מחשב המלצת קרן כספית');
    if (h.stale) lines.push('⚠️ יתרת פועלים לא עודכנה מעל 36 שעות');
  }

  if (plan.cardMinimums?.length) {
    lines.push('💳 <b>מינימום כרטיסים:</b> ' + plan.cardMinimums.map(m =>
      esc(m.label) + ' ₪' + Math.round(m.spent).toLocaleString('he-IL') + ' / ₪' + m.target.toLocaleString('he-IL') +
      (m.met ? ' ✅' : ' (חסר ₪' + Math.round(m.remaining).toLocaleString('he-IL') + ')')).join(' · '));
  }
  if (plan.mortgageBank !== 'hapoalim') lines.push('ℹ️ המשכנתא מחושבת על ' + (BANK_LABELS[plan.mortgageBank] ?? plan.mortgageBank));
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ── Automatic push (deduped by action signature in budget_alerts/transfers_push_state) ──

export const PUSH_STATE_DOC = 'transfers_push_state';

export function salaryBankTooOld(a, now, cfg = TRANSFERS_CONFIG) {
  const upd = a?.updatedAt ? toDate(a.updatedAt) : null;
  return !a || a.missing || !upd || now.getTime() - upd.getTime() > cfg.salaryBankPushMaxAgeHours * HOUR_MS;
}

// Pushes the action-first message to Telegram only when there is something to do, and never repeats the same
// action signature (amounts rounded to 500) within pushDedupDays. Silent when there are no actions.
export async function maybePushTransfersRecommendation({ plan = null, now = new Date(), db = getDb(), send, cfg = TRANSFERS_CONFIG } = {}) {
  const p = plan ?? await loadTransfersPlan({ now, db });
  // Money-market is 0 when the Hapoalim balance is > 24h old/missing; Mizrahi/Leumi actions are dropped when that bank is > 48h old.
  const actions = transfersActions(p, cfg)
    .filter(a => !((a.bank === 'mizrahi' || a.bank === 'leumi') && salaryBankTooOld(p.accounts[a.bank], now, cfg)));
  if (!actions.length) return { pushed: false, reason: 'no_actions', signature: null };
  const signature = transfersSignature(actions, p);
  const ref = db.collection(ALERTS_COLLECTION).doc(PUSH_STATE_DOC);
  const claimed = await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const prev = snap.exists ? (snap.data ? snap.data() : null) : null;
    const prevAt = prev?.pushedAt ? toDate(prev.pushedAt) : null;
    if (prev?.signature === signature && prevAt && now.getTime() - prevAt.getTime() < cfg.pushDedupDays * DAY_MS) return false;
    tx.set(ref, { type: 'transfers_push', signature, actions, pushedAt: now, day: keyOf(now) });
    return { prev: prev ?? null };
  });
  if (!claimed) return { pushed: false, reason: 'duplicate', signature };
  try {
    await send(formatTransfersMessage(p, { push: true }));
  } catch (e) {
    if (claimed.prev) await ref.set(claimed.prev).catch(() => {});
    else await ref.delete().catch(() => {});
    throw e;
  }
  return { pushed: true, reason: 'pushed', signature };
}
