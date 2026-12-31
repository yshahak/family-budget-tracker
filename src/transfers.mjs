import { getDb } from './firestore.mjs';
import { detectTransfersInTransit } from './transfer-transit.mjs';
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
      // 31/12/2026: Psagot reduced from ₪6,150 to ₪500 starting January 2027.
      // ₪3,100 = Psagot ₪500 + transfer to Leumi ₪2,400 + IBI ₪200.
      { day: 1, amount: 8750, label: 'הוראות קבע 1 לחודש', changes: [{ from: '2027-01-01', amount: 3100 }], psagot: true },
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
      out.push({ kind: o.incoming ? 'incoming' : 'fixed', date, amount: obligationAmount(o, date), label: o.label,
        ...(o.psagot && date >= '2027-01-01' ? { psagotReduced: true } : {}) });
    }
  }
  return out;
}

function obligationAmount(o, date) {
  let amount = o.amount;
  for (const c of o.changes ?? []) if (date >= c.from) amount = c.amount;
  return amount;
}

const recurringKind = text => {
  const s = String(text ?? '');
  if (/הוראת[-־ ]?קבע|הוראות קבע/.test(s)) return 'standing';
  if (/מנורה/.test(s)) return 'menora';
  if (/טפחות|משכנתא/.test(s)) return 'mortgage';
  return null;
};

// Hapoalim's reported balance already deducts pending future-dated bank rows.
// Count each recurring obligation once, using the expected amount for its date.
function reconcilePending(company, a, items, txns, today, cfg) {
  if (company !== 'hapoalim' || !a) return items;
  let pending;
  if (Array.isArray(a.includedPending)) {
    pending = a.includedPending;
  } else {
    const balanceAt = toDate(a.updatedAt);
    pending = (txns ?? []).filter(t => {
      if (t.status !== 'pending' || !a.accountNumber || String(t.accountNumber ?? '') !== String(a.accountNumber)) return false;
      if (a.owner && t.owner && t.owner !== a.owner) return false;
      const created = toDate(t.createdAt);
      if (created && balanceAt && created > balanceAt) return false;
      const d = toDate(t.date);
      const date = d ? keyOf(d) : null;
      return date && (date > today || (balanceAt && date > keyOf(balanceAt)));
    });
  }

  const obligations = [
    ...(cfg.obligations[company] ?? []),
    ...(cfg.mortgageBank === company ? [{ day: cfg.mortgageDay, amount: cfg.mortgageAmount, label: 'משכנתא טפחות' }] : []),
  ].filter(o => !o.incoming && recurringKind(o.label));

  const groups = new Map();
  for (const t of pending) {
    const d = toDate(t.date);
    const amount = Number(t.chargedAmount);
    if (!d || !Number.isFinite(amount) || amount >= 0) continue;
    const date = keyOf(d);
    const kind = recurringKind(t.description);
    if (!kind) continue;
    // Banks may move a recurring charge a few days forward/backward around weekends.
    const candidates = obligations.filter(o => recurringKind(o.label) === kind);
    let match = null;
    for (const o of candidates) {
      const scheduled = date.slice(0, 8) + String(o.day).padStart(2, '0');
      const distance = Math.abs(new Date(date + 'T00:00:00Z') - new Date(scheduled + 'T00:00:00Z')) / DAY_MS;
      if (distance <= 5 || (kind === 'standing' && Number(date.slice(8, 10)) <= 6)) {
        match = { o, scheduled };
        break;
      }
    }
    if (!match) continue;
    const k = kind + '|' + match.scheduled;
    const g = groups.get(k) ?? { ...match, included: 0 };
    g.included += -amount;
    groups.set(k, g);
  }

  for (const g of groups.values()) {
    const included = round2(g.included);
    const item = items.find(i => (i.kind === 'fixed') && i.label === g.o.label && i.date === g.scheduled);
    if (item) {
      item.includedAmount = included;
      continue;
    }
    const expected = obligationAmount(g.o, g.scheduled);
    if (g.scheduled <= today) {
      // The saved balance predates this due date and its pending rows are still outstanding.
      // Only correct the difference caused by the reduced Psagot orders.
      if (g.o.psagot && g.scheduled >= '2027-01-01' && included !== expected && g.included === g.o.amount) {
        items.push({ kind: 'adjustment', date: g.scheduled, amount: round2(expected - included), label: 'תיקון לתחזית הישנה של פסגות' });
      }
    } else {
      // Already deducted by the bank, but due after this horizon.
      items.push({ kind: 'adjustment', date: g.scheduled, amount: -included, label: 'ניכוי עתידי שכבר כלול ביתרה, אחרי תקופת התחזית' });
    }
  }
  return items.sort(byDate);
}

const sumItems = items => round2(items.reduce((s, i) => s + i.amount - (i.includedAmount ?? 0), 0));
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
  reconcilePending('hapoalim', byCompany.hapoalim, items, cardTxns, today, cfg);
  items.sort(byDate);
  const upcomingTotal = sumItems(items);
  const transfersIn = mizrahi.transferToHapoalim + leumi.transferToHapoalim;
  const transfersInTransit = detectTransfersInTransit(byCompany, cardTxns, now);
  const inTransitTotal = round2(transfersInTransit.reduce((sum, t) => sum + t.amount, 0));
  const buffer = cfg.buffers.hapoalim;
  // Shortfalls on Mizrahi/Leumi are topped up from Hapoalim, so reserve them before recommending the money-market fund.
  const topUpsOut = mizrahi.shortfall + leumi.shortfall;
  const projectedAvailable = hInfo.balance === null ? null : round2(hInfo.balance + transfersIn + inTransitTotal - topUpsOut - upcomingTotal - buffer);
  // A Hapoalim balance older than moneyMarketPushMaxAgeHours (or missing) never yields a money-market recommendation.
  const hUpdDate = hInfo.updatedAt ? new Date(hInfo.updatedAt) : null;
  const moneyMarketSkippedStale = hInfo.missing || !hUpdDate
    || now.getTime() - hUpdDate.getTime() > cfg.moneyMarketPushMaxAgeHours * HOUR_MS;
  // Do not recommend investing money that has not yet arrived in Hapoalim.
  const availableForInvestment = projectedAvailable === null ? null : round2(projectedAvailable - inTransitTotal);
  const moneyMarketRecommendation = !moneyMarketSkippedStale && availableForInvestment !== null && availableForInvestment >= cfg.moneyMarketMin
    ? Math.floor(availableForInvestment / 1000) * 1000 : 0;
  const hapoalim = {
    ...hInfo, salaryDate: salaries.household, horizon, items, upcomingTotal, transfersIn, topUpsOut, buffer,
    projectedAvailable, moneyMarketRecommendation, moneyMarketSkippedStale,
    transfersInTransit, inTransitTotal,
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
  if (a.kind === 'to_hapoalim') return '<b>➡️ להעביר עכשיו: ' + ils(a.amount) + ' מ' + LABEL[a.bank] + ' לפועלים</b>';
  if (a.kind === 'money_market') return '<b>➡️ להעביר עכשיו: ' + ils(a.amount) + ' מפועלים לקרן כספית</b>' + (a.stale ? ' (יתרת פועלים לא עדכנית)' : '');
  return '<b>⚠️ להעביר עכשיו: ' + ils(a.amount) + ' מפועלים ל' + LABEL[a.bank] + ' לפני החיוב הקרוב</b>';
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

// Compute the displayed remainder using only the actions actually shown in this message.
function accountForecast(plan, c, actions) {
  const a = plan.accounts[c];
  if (a.missing) return null;
  let incoming = 0, outgoing = 0;
  for (const x of actions) {
    if (x.kind === 'to_hapoalim') {
      if (c === 'hapoalim') incoming += x.amount;
      if (c === x.bank) outgoing += x.amount;
    } else if (x.kind === 'shortfall') {
      if (c === 'hapoalim') outgoing += x.amount;
      if (c === x.bank) incoming += x.amount;
    } else if (x.kind === 'money_market' && c === 'hapoalim') {
      outgoing += x.amount;
    }
  }
  const inTransit = c === 'hapoalim' ? (a.inTransitTotal ?? 0) : 0;
  const balance = round2(a.balance + incoming + inTransit - outgoing - a.upcomingTotal);
  return { incoming, outgoing, inTransit, balance, free: round2(balance - a.buffer) };
}

function selectedActions(plan, { push = false, omitMoneyMarket = false } = {}) {
  return transfersActions(plan).filter(a => !(omitMoneyMarket && a.kind === 'money_market'))
    .filter(a => !(push && (a.bank === 'mizrahi' || a.bank === 'leumi') && salaryBankTooOld(plan.accounts[a.bank], new Date(plan.generatedAt))));
}

function staleText(a, plan) {
  const updated = toDate(a.updatedAt);
  const now = toDate(plan.generatedAt) ?? new Date();
  if (!updated) return ' (אין מועד עדכון)';
  return now.getTime() - updated.getTime() > DAY_MS ? ' (יתרה מ־' + stamp(a.updatedAt) + ')' : '';
}

function forecastText(a, f) {
  if (f.balance < 0) return { icon: '⚠️', text: 'צפוי מינוס ' + ils(-f.balance) };
  if (f.free < 0) {
    const gap = ils(-f.free);
    if (a.company !== 'hapoalim') {
      const base = a.items.length ? 'מספיק לחיובים' : 'אין חיובים צפויים';
      return { icon: '⚠️', text: base + ', אך ' + gap + ' מתחת לכרית' };
    }
    return { icon: '⚠️', text: 'מספיק לחיובים, אך חסרים ' + gap + ' לכרית' };
  }
  if (Math.round(f.free) === 0) return { icon: '✅', text: 'נשארת בדיוק הכרית' };
  return { icon: '✅', text: ils(f.free) + ' מעל הכרית' };
}

const transitLine = t => '⏳ ' + ils(t.amount) + ' מ' + LABEL[t.from] + ' בדרך ל' + LABEL[t.to];

function deficitHeadline(plan, actions) {
  const deficits = [];
  for (const c of ['hapoalim', 'mizrahi', 'leumi']) {
    const a = plan.accounts[c];
    const f = accountForecast(plan, c, actions);
    if (f && f.free <= -0.5) deficits.push({ a, f });
  }
  if (!deficits.length) return null;
  if (deficits.length === 1) {
    const { a, f } = deficits[0];
    return '<b>⚠️ חסרים ב' + a.label + ' ' + ils(-f.free) + ' להשלמת הכרית' + '</b>';
  }
  return '<b>⚠️ חסר להשלמת הכרית: ' +
    deficits.map(({ a, f }) => 'ב' + a.label + ' ' + ils(-f.free)).join(', ') + '</b>';
}

// Same compact message for /transfers and automatic pushes.
export function formatTransfersMessage(plan, options = {}) {
  const actions = selectedActions(plan, options);
  const warning = deficitHeadline(plan, actions);
  const transit = (plan.accounts.hapoalim?.transfersInTransit ?? []).map(transitLine);
  const lines = actions.map(actionLine);
  if (warning) lines.push(warning);
  lines.push(...transit);
  if (!lines.length) {
    const missing = Object.values(plan.accounts).some(a => a.missing);
    lines.push(missing ? '<b>⚠️ חסרים נתונים על אחד החשבונות</b>' : '<b>✅ אין צורך בהעברות</b>');
  }
  if (lines.length < 3) lines.push('');

  for (const c of ['hapoalim', 'mizrahi', 'leumi']) {
    const a = plan.accounts[c];
    if (a.missing) { lines.push('⚠️ <b>' + a.label + '</b>: אין נתון על היתרה'); continue; }
    const f = accountForecast(plan, c, actions);
    const d = forecastText(a, f);
    lines.push(d.icon + ' <b>' + a.label + '</b>: כעת ' + ils(a.balance) + staleText(a, plan) +
      ' ← עד ' + dm(a.horizon) + ': ' + d.text);
  }

  const unmet = (plan.cardMinimums ?? []).filter(m => !m.met);
  if (unmet.length) {
    lines.push('💳 חסר למינימום: ' + unmet.map(m => esc(m.label) + ' ' + ils(m.remaining)).join(', '));
  }
  lines.push('לפירוט: /transfers_details');
  return lines.join('\n').trim();
}

export function formatTransfersDetails(plan) {
  const actions = selectedActions(plan);
  const lines = ['💸 <b>פירוט תחזית העברות</b>'];
  for (const c of ['hapoalim', 'mizrahi', 'leumi']) {
    const a = plan.accounts[c];
    lines.push('', '<b>' + a.label + '</b> — תחזית עד ' + dm(a.horizon));
    if (a.missing) { lines.push('אין יתרה שמורה'); continue; }
    lines.push('יתרה בבנק: ' + ils(a.balance) + staleText(a, plan));
    if (!a.items.length) lines.push('אין חיובים צפויים בתקופה הזו');
    for (const i of a.items) {
      lines.push('• ' + itemText(i));
      if (i.psagotReduced) lines.push('   כולל פסגות ₪500, לאומי ₪2,400 ו־IBI ‏₪200');
      if (i.includedAmount) lines.push('   היתרה בבנק כבר מנוכה בחיובים הממתינים האלה: ' + ils(i.includedAmount));
    }
    const f = accountForecast(plan, c, actions);
    for (const t of (c === 'hapoalim' ? (a.transfersInTransit ?? []) : [])) lines.push(transitLine(t));
    if (f.incoming) lines.push('נכנס מהעברות מומלצות: +' + ils(f.incoming));
    if (f.outgoing) lines.push('יוצא מהעברות מומלצות: -' + ils(f.outgoing));
    lines.push('יתרה צפויה בבנק: ' + ils(f.balance));
    lines.push('כרית רצויה: ' + ils(a.buffer));
    const d = forecastText(a, f);
    lines.push(d.icon + ' ' + d.text);
  }
  if (plan.accounts.hapoalim.moneyMarketSkippedStale) {
    lines.push('', 'יתרת פועלים ישנה או חסרה, לכן אין המלצה לקרן כספית');
  }
  if (plan.cardMinimums?.length) {
    lines.push('', '<b>💳 מינימום כרטיסים</b>');
    for (const m of plan.cardMinimums) {
      lines.push('• ' + esc(m.label) + ': ' + ils(m.spent) + ' מתוך ' + ils(m.target) +
        (m.met ? ' ✅' : ' — חסרים ' + ils(m.remaining)));
    }
  }
  if (plan.mortgageBank !== 'hapoalim') lines.push('', 'ℹ️ המשכנתא מחושבת על ' + (BANK_LABELS[plan.mortgageBank] ?? plan.mortgageBank));
  return lines.join('\n');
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
