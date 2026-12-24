import puppeteer from 'puppeteer';
import { CATEGORY_EMOJI } from './categories.mjs';
import { classifySeverity, getBucketKind } from './severity.mjs';
import { monthPace } from './budget.mjs';

const BROWSER_ARGS = [
  '--no-sandbox', '--disable-setuid-sandbox',
  '--disable-dev-shm-usage', '--disable-gpu', '--no-zygote',
];

function bucketEmoji(bucket) {
  return CATEGORY_EMOJI[bucket.categories?.[0]] ?? '📦';
}

function fmt(n) {
  return Math.round(n).toLocaleString('he-IL');
}

function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function sortBySeverity(items) {
  return [...items].sort((a, b) => {
    if (b.sev.rank !== a.sev.rank) return b.sev.rank - a.sev.rank;
    if (b.sev.over !== a.sev.over) return b.sev.over - a.sev.over;
    return b.sev.pct - a.sev.pct;
  });
}

function renderRow(b, pacePct = null) {
  const pct = Math.round(b.sev.pct);
  const barW = Math.min(pct, 100);
  const remLabel = b.sev.kind === 'savings'
    ? (b.sev.over > 0 ? `+₪${fmt(b.sev.over)} מעל היעד` : `נותרו ₪${fmt(b.sev.remaining)}`)
    : (b.sev.over > 0 ? `חריגה ₪${fmt(b.sev.over)}` : `נותרו ₪${fmt(b.sev.remaining)}`);
  const paceMarker = pacePct !== null
    ? `<div class="pace-line" style="right:${Math.min(pacePct, 100)}%"></div>`
    : '';

  return `
    <div class="row">
      <div class="name"><span class="em">${bucketEmoji(b)}</span> ${escHtml(b.name)}</div>
      <div class="bar-wrap">
        <div class="bar-track">
          <div class="bar-fill" style="width:${barW}%;background:${b.sev.barColor}"></div>
          ${paceMarker}
        </div>
        <div class="sub-rem" style="color:${b.sev.over > 0 && b.sev.kind !== 'savings' ? b.sev.textColor : '#607d8b'}">${remLabel}</div>
      </div>
      <div class="meta">
        <span class="amounts">₪${fmt(b.spent)} / ₪${fmt(b.amount)}</span>
        <span class="pct" style="color:${b.sev.textColor}">${pct}%</span>
      </div>
    </div>`;
}

export function buildHtml(buckets, label, { month = null, now = new Date() } = {}) {
  const enriched = buckets.map(b => {
    const kind = b.kind ?? getBucketKind(b.name);
    const sev = classifySeverity({ spent: b.spent, budget: b.amount, kind });
    return { ...b, kind, futureSpent: b.futureSpent ?? 0, sev };
  });

  const variable = sortBySeverity(enriched.filter(b => b.kind === 'variable'));
  const fixed    = sortBySeverity(enriched.filter(b => b.kind === 'fixed'));
  const episodic = sortBySeverity(enriched.filter(b => b.kind === 'episodic'));
  const savings  = enriched.filter(b => b.kind === 'savings');

  const sumSpent  = arr => arr.reduce((s, b) => s + b.spent, 0);
  const sumBudget = arr => arr.reduce((s, b) => s + b.amount, 0);
  const totalFuture = enriched.reduce((s, b) => s + b.futureSpent, 0);

  const varSpent = sumSpent(variable), varBudget = sumBudget(variable);
  const fixSpent = sumSpent(fixed),    fixBudget = sumBudget(fixed);
  const savSpent = sumSpent(savings),  savBudget = sumBudget(savings);
  const epiSpent = sumSpent(episodic), epiBudget = sumBudget(episodic);
  const pctOf = (s, b) => (b > 0 ? Math.round((s / b) * 100) : 0);

  const pace = month ? monthPace(month, now) : null;
  const varPacePct = pace?.isCurrentMonth ? pace.pct : null;

  const sections = [];
  if (variable.length) {
    const paceTag = varPacePct !== null ? ` · קצב חודש ${varPacePct}%` : '';
    sections.push(`<div class="sec-hdr">משתנות — ₪${fmt(varSpent)} / ₪${fmt(varBudget)} (${pctOf(varSpent, varBudget)}%)${paceTag}</div>`);
    sections.push(variable.map(b => renderRow(b, varPacePct)).join(''));
  }
  if (fixed.length) {
    sections.push(`<div class="sec-hdr">קבועות — ₪${fmt(fixSpent)} / ₪${fmt(fixBudget)} (${pctOf(fixSpent, fixBudget)}%)</div>`);
    sections.push(fixed.map(b => renderRow(b, null)).join(''));
  }
  if (episodic.length) {
    sections.push(`<div class="sec-hdr">תקופתיות — ₪${fmt(epiSpent)} / ₪${fmt(epiBudget)} (${pctOf(epiSpent, epiBudget)}%)</div>`);
    sections.push(episodic.map(b => renderRow(b, null)).join(''));
  }
  if (savings.length) {
    sections.push(`<div class="sec-hdr">חסכונות — ₪${fmt(savSpent)} / ₪${fmt(savBudget)} (${pctOf(savSpent, savBudget)}%)</div>`);
    sections.push(savings.map(b => renderRow(b, null)).join(''));
  }

  const totalSpent  = varSpent + fixSpent + epiSpent + savSpent;
  const totalBudget = varBudget + fixBudget + epiBudget + savBudget;
  const totalPct    = pctOf(totalSpent, totalBudget);
  const totalSev    = classifySeverity({ spent: varSpent, budget: varBudget, kind: 'variable' });
  const futureBanner = totalFuture > 0
    ? `<div class="future-note">⏳ צפוי בהמשך החודש: ₪${fmt(totalFuture)} · סה"כ שולם + צפוי עד סוף החודש: ₪${fmt(totalSpent + totalFuture)}</div>`
    : '';

  return `<!DOCTYPE html>
<html dir="rtl" lang="he"><head><meta charset="UTF-8">
<link href="https://fonts.googleapis.com/css2?family=Noto+Sans+Hebrew:wght@400;600;700&display=swap" rel="stylesheet">
<style>
* { margin:0; padding:0; box-sizing:border-box }
body {
  font-family: 'Noto Sans Hebrew', -apple-system, BlinkMacSystemFont, Arial, sans-serif;
  background: #eef1f5;
  width: 560px;
  padding: 10px;
  direction: rtl;
}
#card {
  background: #fff;
  border-radius: 14px;
  overflow: hidden;
  box-shadow: 0 2px 10px rgba(0,0,0,.1);
}
.header {
  background: linear-gradient(135deg, #1a237e, #3949ab);
  color: #fff;
  padding: 13px 18px;
  text-align: center;
  font-size: 17px;
  font-weight: 700;
}
.summary-strip {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  background: #263238;
  color: #fff;
  padding: 10px 14px;
  font-size: 12px;
}
.sum-box { flex: 1; text-align: center; background: rgba(255,255,255,.07); border-radius: 8px; padding: 6px 4px; }
.sum-title { opacity: .8; font-size: 11px; margin-bottom: 2px; }
.sum-val { font-weight: 700; font-size: 13px; }
.future-note {
  background: #fff8e1;
  color: #6d4c41;
  font-size: 12px;
  padding: 6px 14px;
  text-align: center;
  border-bottom: 1px solid #ffe082;
}
.sec-hdr {
  background: #f5f7fa;
  color: #37474f;
  font-size: 12px;
  font-weight: 700;
  padding: 6px 14px;
  border-top: 1px solid #e0e6ed;
  border-bottom: 1px solid #e0e6ed;
}
.row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 14px;
  border-bottom: 1px solid #f0f0f0;
}
.row:last-child { border-bottom: none }
.name      { min-width: 112px; font-size: 13px; font-weight: 600; white-space: nowrap }
.em        { font-size: 14px }
.bar-wrap  { flex: 1 }
.bar-track { position: relative; height: 8px; background: #e8ecef; border-radius: 4px; overflow: hidden }
.bar-fill  { height: 100%; border-radius: 4px }
.pace-line { position: absolute; top: 0; bottom: 0; width: 2px; background: #263238; opacity: .55 }
.sub-rem   { font-size: 10.5px; margin-top: 2px }
.meta      { display: flex; flex-direction: column; align-items: flex-end; min-width: 112px }
.amounts   { font-size: 11px; color: #78909c; white-space: nowrap }
.pct       { font-size: 13px; font-weight: 700 }
</style></head>
<body><div id="card">
  <div class="header">📊 סטטוס תקציב — ${escHtml(label)}</div>
  <div class="summary-strip">
    <div class="sum-box"><div class="sum-title">משתנות</div><div class="sum-val" style="color:${totalSev.barColor}">${pctOf(varSpent, varBudget)}%</div><div>₪${fmt(varSpent)} / ₪${fmt(varBudget)}</div></div>
    <div class="sum-box"><div class="sum-title">קבועות</div><div class="sum-val">${pctOf(fixSpent, fixBudget)}%</div><div>₪${fmt(fixSpent)} / ₪${fmt(fixBudget)}</div></div>
    <div class="sum-box"><div class="sum-title">תקופתיות</div><div class="sum-val">${pctOf(epiSpent, epiBudget)}%</div><div>₪${fmt(epiSpent)} / ₪${fmt(epiBudget)}</div></div>
    <div class="sum-box"><div class="sum-title">חסכונות</div><div class="sum-val">${pctOf(savSpent, savBudget)}%</div><div>₪${fmt(savSpent)} / ₪${fmt(savBudget)}</div></div>
    <div class="sum-box"><div class="sum-title">סה"כ שולם</div><div class="sum-val">${totalPct}%</div><div>₪${fmt(totalSpent)} / ₪${fmt(totalBudget)}</div></div>
  </div>
  ${futureBanner}
  <div class="rows">${sections.join('')}</div>
</div></body></html>`;
}

export async function renderStatusImage(buckets, label, opts = {}) {
  const html = buildHtml(buckets, label, opts);
  const browser = await puppeteer.launch({ headless: true, args: BROWSER_ARGS });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 580, height: 1100 });
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    await Promise.race([
      page.evaluate(() => document.fonts.ready),
      new Promise(r => setTimeout(r, 4000)),
    ]);
    const el = await page.$('#card');
    return await el.screenshot({ type: 'png' });
  } finally {
    await browser.close();
  }
}
