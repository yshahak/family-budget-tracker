import {
  getAllBucketsStatus,
  getMonthlyTransactionsForBucket,
  getLatestScrapeLog,
  BUDGET_BUCKETS,
  currentMonth,
  monthPace,
} from './budget.mjs';
import { CATEGORY_EMOJI } from './categories.mjs';
import { DISPLAY_NAME } from './config.mjs';
import { formatTxnDate, formatNumber } from './notifier.mjs';
import { classifySeverity, getBucketKind } from './severity.mjs';
import { buildAccountsStatusLines } from './accounts.mjs';
import { getMonthlyEpisodicSummary, formatMonthlyEpisodicLine } from './projects.mjs';

export { currentMonth };

const MAX_TXN_LINES = 25;
const TZ = 'Asia/Jerusalem';

function esc(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function bucketEmoji(bucket) {
  return CATEGORY_EMOJI[bucket.categories[0]] ?? '📦';
}

function fmtIls(n) {
  return Math.round(n).toLocaleString('he-IL');
}

export function monthLabel(month) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleString('he-IL', { month: 'long', year: 'numeric', timeZone: TZ });
}

export function monthShortLabel(month) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleString('he-IL', { month: 'long', timeZone: TZ });
}

export function prevMonth(month) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 15));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function nextMonth(month) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 15));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function toTimestampDate(v) {
  if (!v) return null;
  if (typeof v.toDate === 'function') return v.toDate();
  if (v instanceof Date) return v;
  if (typeof v === 'object' && typeof v._seconds === 'number') return new Date(v._seconds * 1000);
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatFreshnessLine(latestLog, now = new Date()) {
  if (!latestLog) return '⚠️ <i>לא נמצא תיעוד סריקה אחרונה</i>';
  const ts = toTimestampDate(latestLog.createdAt ?? latestLog.id);
  if (!ts) return '⚠️ <i>לא נמצא תיעוד סריקה אחרונה</i>';

  const ageMs = Math.max(0, now.getTime() - ts.getTime());
  const ageMin = Math.round(ageMs / 60000);
  const ageHours = ageMs / 3600000;

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(ts);
  const p = t => parts.find(x => x.type === t)?.value ?? '';
  const stamp = `${p('day')}/${p('month')} ${p('hour')}:${p('minute')}`;

  let rel;
  if (ageMin < 60) {
    rel = `לפני ${ageMin} דק׳`;
  } else if (ageHours < 48) {
    rel = `לפני ${Math.round(ageHours)} שע׳`;
  } else {
    rel = `לפני ${Math.round(ageHours / 24)} ימים`;
  }

  // Scrapers don't run on Shabbat (Fri 16:00 -> Sun 10:00 is ~42h).
  const nowParts = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ,
    weekday: 'short',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const weekday = nowParts.find(x => x.type === 'weekday')?.value;
  const hour = Number(nowParts.find(x => x.type === 'hour')?.value ?? 12);
  const postShabbatWindow = weekday === 'Sat' || (weekday === 'Sun' && hour < 12);
  const staleThresholdHours = postShabbatWindow ? 44 : 24;
  const isStale = ageHours > staleThresholdHours;

  const errNote = Array.isArray(latestLog.errors) && latestLog.errors.length > 0
    ? ` (עם ${latestLog.errors.length} שגיאות)`
    : '';

  if (isStale) {
    return `⚠️ <b>נתונים ישנים</b> — סריקה אחרונה: ${stamp} (${rel})${errNote}`;
  }
  return `🕒 עודכן: ${stamp} (${rel})${errNote}`;
}

function formatBucketRow(b) {
  const sev = classifySeverity({ spent: b.spent, budget: b.amount, kind: b.kind });
  const pct = Math.round(sev.pct);
  const remPart = sev.kind === 'savings'
    ? (sev.over > 0 ? `+₪${fmtIls(sev.over)} מעל היעד` : `נותרו ₪${fmtIls(sev.remaining)}`)
    : (sev.over > 0 ? `חריגה ₪${fmtIls(sev.over)}` : `נותרו ₪${fmtIls(sev.remaining)}`);
  const futurePart = b.futureSpent > 0 ? ` (+₪${fmtIls(b.futureSpent)} צפוי)` : '';
  return `${sev.emoji} <b>${esc(b.name)}</b>  ₪${fmtIls(b.spent)} / ₪${fmtIls(b.amount)} (${pct}%) — ${remPart}${futurePart}`;
}

function sortBySeverity(items) {
  return [...items].sort((a, b) => {
    if (b.sev.rank !== a.sev.rank) return b.sev.rank - a.sev.rank;
    if (b.sev.over !== a.sev.over) return b.sev.over - a.sev.over;
    return b.sev.pct - a.sev.pct;
  });
}

// ── Summary ──────────────────────────────────────────────────────────────────

export async function buildSummaryMessage(month = null, { buckets: injectedBuckets, latestLog: injectedLog, episodicSummary: injectedEpisodic, now = new Date(), extraLines } = {}) {
  const m = month ?? currentMonth(now);
  const isCurrent = m === currentMonth(now);
  const [buckets, latestLog, episodicSummary] = await Promise.all([
    injectedBuckets ? Promise.resolve(injectedBuckets) : getAllBucketsStatus(m, { now }),
    injectedLog !== undefined
      ? Promise.resolve(injectedLog)
      : (isCurrent ? getLatestScrapeLog() : Promise.resolve(null)),
    injectedEpisodic !== undefined
      ? Promise.resolve(injectedEpisodic)
      : (injectedBuckets ? Promise.resolve(null) : getMonthlyEpisodicSummary(m, { now })),
  ]);

  const enriched = buckets.map(b => {
    const kind = b.kind ?? getBucketKind(b.name);
    const futureSpent = b.futureSpent ?? 0;
    const sev = classifySeverity({ spent: b.spent, budget: b.amount, kind });
    return { ...b, kind, futureSpent, sev };
  });

  const variable = enriched.filter(b => b.kind === 'variable');
  const fixed    = enriched.filter(b => b.kind === 'fixed');
  const episodic = enriched.filter(b => b.kind === 'episodic');
  const savings  = enriched.filter(b => b.kind === 'savings');

  const sumSpent  = arr => arr.reduce((s, b) => s + b.spent, 0);
  const sumBudget = arr => arr.reduce((s, b) => s + b.amount, 0);
  const sumFuture = arr => arr.reduce((s, b) => s + b.futureSpent, 0);

  const varSpent  = sumSpent(variable),  varBudget  = sumBudget(variable);
  const fixSpent  = sumSpent(fixed),     fixBudget  = sumBudget(fixed);
  const savSpent  = sumSpent(savings),   savBudget  = sumBudget(savings);
  const epiSpent  = sumSpent(episodic),  epiBudget  = sumBudget(episodic);
  const totalSpent  = varSpent + fixSpent + epiSpent + savSpent;
  const totalBudget = varBudget + fixBudget + epiBudget + savBudget;
  const totalFuture = sumFuture(enriched);

  const pctOf = (s, b) => (b > 0 ? Math.round((s / b) * 100) : 0);
  const pace = monthPace(m, now);

  const lines = [
    `📊 <b>סטטוס תקציב — ${esc(monthLabel(m))}</b>`,
  ];

  if (isCurrent) {
    lines.push(formatFreshnessLine(latestLog, now));
  }

  lines.push('');
  lines.push(
    `📌 <b>משתנות:</b> ₪${fmtIls(varSpent)} / ₪${fmtIls(varBudget)} (${pctOf(varSpent, varBudget)}%)` +
    (pace.isCurrentMonth ? `  |  קצב חודש: ${pace.pct}% (יום ${pace.day}/${pace.daysInMonth})` : '')
  );
  lines.push(`🏠 <b>קבועות:</b> ₪${fmtIls(fixSpent)} / ₪${fmtIls(fixBudget)} (${pctOf(fixSpent, fixBudget)}%)`);
  if (episodic.length > 0) {
    lines.push(`🧳 <b>תקופתיות:</b> ₪${fmtIls(epiSpent)} / ₪${fmtIls(epiBudget)} (${pctOf(epiSpent, epiBudget)}%)`);
  }
  if (savings.length > 0) {
    lines.push(`🔵 <b>חסכונות:</b> ₪${fmtIls(savSpent)} / ₪${fmtIls(savBudget)} (${pctOf(savSpent, savBudget)}%)`);
  }
  lines.push(`💰 <b>סה"כ שולם:</b> ₪${fmtIls(totalSpent)} / ₪${fmtIls(totalBudget)} (${pctOf(totalSpent, totalBudget)}%)`);
  if (totalFuture > 0) {
    lines.push(`⏳ <b>צפוי בהמשך החודש:</b> ₪${fmtIls(totalFuture)}`);
    lines.push(`📊 <b>סה"כ שולם + צפוי עד סוף החודש:</b> ₪${fmtIls(totalSpent + totalFuture)}`);
  }
  const epiLine = formatMonthlyEpisodicLine(episodicSummary);
  if (epiLine) lines.push(epiLine);

  // Variable section: attention first, healthy folded
  const varAttention = sortBySeverity(variable.filter(b => b.sev.level !== 'green'));
  const varHealthy   = variable.filter(b => b.sev.level === 'green');

  lines.push('', '<b>משתנות</b>');
  for (const b of varAttention) {
    lines.push(formatBucketRow(b));
  }
  if (varHealthy.length > 0) {
    lines.push(`🟢 תקינות (${varHealthy.length}):`);
    for (const b of varHealthy) lines.push(`• ${esc(b.name)} ${Math.round(b.sev.pct)}%`);
  }

  // Fixed section: any overrun shown in full, healthy folded
  const fixAttention = sortBySeverity(fixed.filter(b => b.sev.level !== 'green'));
  const fixHealthy   = fixed.filter(b => b.sev.level === 'green');

  lines.push('', '<b>קבועות</b>');
  for (const b of fixAttention) {
    lines.push(formatBucketRow(b));
  }
  if (fixHealthy.length > 0) {
    lines.push(`🟢 בתקציב (${fixHealthy.length}):`);
    for (const b of fixHealthy) lines.push(`• ${esc(b.name)} ${Math.round(b.sev.pct)}%`);
  }

  // Episodic section: attention first, healthy folded (no 85% mid-month warning)
  if (episodic.length > 0) {
    const epiAttention = sortBySeverity(episodic.filter(b => b.sev.level !== 'green'));
    const epiHealthy   = episodic.filter(b => b.sev.level === 'green');
    lines.push('', '<b>תקופתיות</b>');
    for (const b of epiAttention) {
      lines.push(formatBucketRow(b));
    }
    if (epiHealthy.length > 0) {
      lines.push(`🟢 בתקציב (${epiHealthy.length}):`);
      for (const b of epiHealthy) lines.push(`• ${esc(b.name)} ${Math.round(b.sev.pct)}%`);
    }
  }

  // Savings section
  if (savings.length > 0) {
    lines.push('', '<b>חסכונות</b>');
    for (const b of savings) {
      lines.push(formatBucketRow(b));
    }
  }

  // Bank balances + card minimum progress (current month only). Tests inject buckets and skip live reads.
  if (isCurrent) {
    const extra = extraLines ?? (injectedBuckets ? [] : await buildAccountsStatusLines({ now }));
    if (extra.length) lines.push('', ...extra);
  }

  return lines.join('\n');
}

export function buildSummaryKeyboard(month = null) {
  const m = month ?? currentMonth();
  const isCurrent = m === currentMonth();
  const prev = prevMonth(m);
  const next = nextMonth(m);

  const navRow = [
    { text: `← ${monthShortLabel(prev)}`, callback_data: `status_month|${prev}` },
    { text: monthLabel(m), callback_data: `status_month|${m}` },
  ];
  if (!isCurrent) {
    navRow.push({ text: `${monthShortLabel(next)} →`, callback_data: `status_month|${next}` });
  }

  const rows = [navRow];
  for (let i = 0; i < BUDGET_BUCKETS.length; i += 3) {
    rows.push(
      BUDGET_BUCKETS.slice(i, i + 3).map(b => ({
        text: `${bucketEmoji(b)} ${b.name}`,
        callback_data: `status_bucket|${b.name}|${m}`,
      }))
    );
  }
  rows.push([{ text: '📊 גרף', callback_data: `status_chart|${m}` }]);
  return { inline_keyboard: rows };
}

// ── Bucket detail ─────────────────────────────────────────────────────────────

export async function buildBucketMessage(bucketName, month = null) {
  const m = month ?? currentMonth();
  const bucket = BUDGET_BUCKETS.find(b => b.name === bucketName);
  if (!bucket) return { text: `לא נמצא קטגוריה: ${bucketName}`, txns: [] };

  const buckets = await getAllBucketsStatus(m);
  const b = buckets.find(b => b.name === bucketName);
  const sev = classifySeverity({ spent: b.spent, budget: b.amount, kind: b.kind });
  const pct = Math.round(sev.pct);
  const remText = sev.kind === 'savings'
    ? (sev.over > 0 ? `+₪${fmtIls(sev.over)} מעל היעד` : `נותרו ₪${fmtIls(sev.remaining)}`)
    : (sev.over > 0 ? `חריגה ₪${fmtIls(sev.over)}` : `נותרו ₪${fmtIls(sev.remaining)}`);

  const txns = await getMonthlyTransactionsForBucket(bucketName, m);

  const lines = [
    `${sev.emoji} ${bucketEmoji(bucket)} <b>${esc(bucketName)}</b> — ₪${fmtIls(b.spent)} / ₪${fmtIls(b.amount)} (${pct}%) — ${remText}`,
  ];
  if (b.futureSpent > 0) {
    lines.push(`⏳ צפוי בהמשך החודש: ₪${fmtIls(b.futureSpent)}`);
  }
  lines.push('');

  if (txns.length === 0) {
    lines.push('אין עסקאות החודש.');
  } else {
    const shown = txns.slice(0, MAX_TXN_LINES);
    for (const t of shown) {
      const date = formatTxnDate(t.date);
      const sign = t.chargedAmount > 0 ? '+' : '';
      const amount = formatNumber(t.chargedAmount);
      const ownerFull = DISPLAY_NAME[t.owner] || t.owner || '';
      const owner = ownerFull ? ownerFull.slice(0, 1) + '׳' : '';
      const inst = t.installments ? ` (${t.installments.number}/${t.installments.total})` : '';
      const futureBadge = t.isFuture ? ' ⏳' : '';
      const splitBadge = t.isSplit
        ? ` <i>(פיצול${t.splitLabel ? ': ' + esc(t.splitLabel) : ''} מתוך ₪${formatNumber(Math.abs(t.originalChargedAmount))})</i>`
        : '';
      lines.push(`${date}  ${esc(t.description.slice(0, 28))}  <b>${sign}₪${amount}</b>${inst}${futureBadge} ${owner}${splitBadge}`);
    }
    if (txns.length > MAX_TXN_LINES) {
      lines.push(`\n<i>... ועוד ${txns.length - MAX_TXN_LINES} עסקאות</i>`);
    }
  }

  return { text: lines.join('\n'), txns };
}

export function buildBucketKeyboard(bucketName, txns = [], month = null) {
  const m = month ?? currentMonth();
  const rows = [];

  const prev = prevMonth(m);
  const next = nextMonth(m);
  const navRow = [{ text: `← ${monthShortLabel(prev)}`, callback_data: `status_bucket|${bucketName}|${prev}` }];
  if (m !== currentMonth()) {
    navRow.push({ text: `${monthShortLabel(next)} →`, callback_data: `status_bucket|${bucketName}|${next}` });
  }
  rows.push(navRow);

  for (const t of txns.slice(0, MAX_TXN_LINES)) {
    const date = formatTxnDate(t.date);
    const sign = t.chargedAmount > 0 ? '+' : '';
    const amount = formatNumber(t.chargedAmount);
    const desc = t.description.slice(0, 22);
    const splitTag = t.isSplit ? ` (פיצול${t.splitLabel ? ': ' + t.splitLabel.slice(0, 14) : ''})` : '';
    rows.push([{
      text: `${date}  ${desc}  ${sign}₪${amount}${splitTag}`,
      callback_data: `txn_detail|${t.id}|${bucketName}|${m}`,
    }]);
  }

  rows.push([{ text: '← חזרה לסטטוס', callback_data: `status_back|${m}` }]);
  return { inline_keyboard: rows };
}
