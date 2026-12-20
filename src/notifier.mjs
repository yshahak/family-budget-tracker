import TelegramBot from 'node-telegram-bot-api';
import { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, WEBHOOK_URL, DISPLAY_NAME } from './config.mjs';
import { CATEGORIES, CATEGORY_EMOJI } from './categories.mjs';
import { classifySeverity, getBucketKind } from './severity.mjs';

let bot = null;

// Stored dates are Israel-midnight expressed in UTC (e.g. 2026-10-31T22:00Z == Nov 1 in Israel),
// so slicing the ISO string shows the previous day. Format in Asia/Jerusalem as DD/MM instead.
// Display only — never change the stored date: it is part of the dedup hash.
export function formatTxnDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    const s = String(iso || '');
    const m = s.match(/(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[3]}/${m[2]}` : s.slice(5, 10).replace('-', '/');
  }
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jerusalem',
    day: '2-digit',
    month: '2-digit',
  }).formatToParts(d);
  return `${parts.find(x => x.type === 'day').value}/${parts.find(x => x.type === 'month').value}`;
}

export function formatAccountLast4(accountNumber) {
  const s = String(accountNumber ?? '').trim();
  if (!s) return '';
  return s.length > 4 ? s.slice(-4) : s;
}

export function formatNumber(n) {
  const abs = Math.abs(Number(n) || 0);
  const rounded = Math.round(abs * 100) / 100;
  const isWhole = Math.abs(rounded - Math.round(rounded)) < 1e-9;
  return rounded.toLocaleString('he-IL', {
    minimumFractionDigits: isWhole ? 0 : 2,
    maximumFractionDigits: isWhole ? 0 : 2,
  });
}

export function formatAmount(txn) {
  const sign = txn.chargedAmount > 0 ? '+' : '';
  const ilsStr = formatNumber(txn.chargedAmount);
  const currency = txn.originalCurrency || 'ILS';
  const base = currency === 'ILS'
    ? `${sign}₪${ilsStr}`
    : `${sign}${currency} ${formatNumber(txn.originalAmount ?? txn.chargedAmount)} (₪${ilsStr})`;
  return txn.installments ? `${base} (${txn.installments.number}/${txn.installments.total})` : base;
}

export function getBot() {
  if (bot) return bot;
  if (WEBHOOK_URL) {
    bot = new TelegramBot(TELEGRAM_BOT_TOKEN);
  } else {
    bot = new TelegramBot(TELEGRAM_BOT_TOKEN, { polling: true });
  }
  return bot;
}

// Heuristic ordering for unclassified transactions: place the 3 most likely categories first.
const KEYWORD_SUGGESTIONS = [
  { re: /שופרסל|רמי לוי|ויקטורי|יוחננוף|אושר עד|מכולת|סופר|מאפיה|ירקן|קרפור|am:pm|yellow/i, cat: 'קניות לבית' },
  { re: /וולט|wolt|מסעד|פיצה|קפה|ארומה|בורגר|סושי|פלאפל|שווארמה|גליד|מקדונלד/i, cat: 'מסעדות' },
  { re: /דלק|סונול|פז|דור אלון|כביש 6|פנגו|רב קו|רכבת|מונית|גט|uber|אגד|דן|חניון|ביטוח רכב/i, cat: 'תחבורה' },
  { re: /פארם|סופר-פארם|מכבי|כללית|מאוחדת|לאומית|רופא|שיניים|מרפא|אופטיק/i, cat: 'בריאות' },
  { re: /חשמל|מים|ארנונה|גז|ועד בית|בזק|פרטנר|סלקום|פלאפון|הוט|יס|ביטוח/i, cat: 'חשבונות' },
  { re: /זארה|פוקס|קסטרו|הודיס|נייק|אדידס|ביגוד|נעליים|h&m|next|shein/i, cat: 'ביגוד' },
  { re: /ביט|פייבוקס|paybox|bit/i, cat: 'פייבוקס/ביט' },
  { re: /בוקינג|booking|wizz|אל על|טיס|מלון|airbnb|השכרת רכב/i, cat: 'נסיעות' },
  { re: /אמזון|amazon|אליאקספרס|aliexpress|temu|ksp|אייבורי/i, cat: 'קניות אונליין' },
  { re: /תרומ|עמות|צדק|ישיב/i, cat: 'תרומות' },
];

const DEFAULT_TOP_SUGGESTIONS = ['קניות לבית', 'אחר', 'תחבורה'];

export function suggestCategoriesForTxn(txn) {
  const haystack = `${txn?.description ?? ''} ${txn?.memo ?? ''}`;
  const picks = [];
  for (const { re, cat } of KEYWORD_SUGGESTIONS) {
    if (re.test(haystack) && CATEGORIES.includes(cat) && !picks.includes(cat)) {
      picks.push(cat);
    }
  }
  for (const cat of DEFAULT_TOP_SUGGESTIONS) {
    if (picks.length >= 3) break;
    if (CATEGORIES.includes(cat) && !picks.includes(cat)) picks.push(cat);
  }
  return picks.slice(0, 3);
}

export function compactTransactionKeyboard(txnId, ignored = false, backContext = null) {
  const rows = [
    [{ text: ignored ? '✏️ ערוך / בטל התעלמות' : '✏️ שנה קטגוריה', callback_data: `edit_cat|${txnId}` }],
  ];
  if (backContext) {
    rows.push([{ text: '← חזרה', callback_data: `status_bucket|${backContext.bucketName}|${backContext.month}` }]);
  }
  return { inline_keyboard: rows };
}

export function categoryKeyboard(txnId, selectedCategory = null, ignored = false, backContext = null, suggestedCategories = null) {
  const ordered = Array.isArray(suggestedCategories) && suggestedCategories.length > 0
    ? [
        ...suggestedCategories.filter(c => CATEGORIES.includes(c)),
        ...CATEGORIES.filter(c => !suggestedCategories.includes(c)),
      ]
    : CATEGORIES;

  const rows = [];
  for (let i = 0; i < ordered.length; i += 3) {
    rows.push(
      ordered.slice(i, i + 3).map(cat => ({
        text: `${CATEGORY_EMOJI[cat] ?? '📦'} ${cat}${cat === selectedCategory ? ' ✓' : ''}`,
        callback_data: `cat|${txnId}|${cat}`,
      }))
    );
  }
  rows.push([{
    text: ignored ? '↩️ בטל התעלמות' : '🚫 התעלם',
    callback_data: `ignore|${txnId}`,
  }]);
  if (backContext) {
    rows.push([{ text: '← חזרה', callback_data: `status_bucket|${backContext.bucketName}|${backContext.month}` }]);
  }
  return { inline_keyboard: rows };
}

function esc(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function budgetLine(budgetInfo) {
  if (!budgetInfo) return '';
  const { name, spent, budget } = budgetInfo;
  const kind = budgetInfo.kind ?? getBucketKind(name);
  const sev = classifySeverity({ spent, budget, kind });
  const pct = Math.round(sev.pct);
  const spentFmt = Math.round(sev.spent).toLocaleString('he-IL');
  const budgetFmt = Math.round(sev.budget).toLocaleString('he-IL');

  if (kind === 'savings') {
    return `\n${sev.emoji} ${esc(name)}: ₪${spentFmt} / ₪${budgetFmt} (${pct}%)`;
  }
  if (sev.over > 0) {
    const overFmt = Math.round(sev.over).toLocaleString('he-IL');
    return `\n${sev.emoji} חריגה של ₪${overFmt} ב${esc(name)} (${pct}%)`;
  }
  const remFmt = Math.round(sev.remaining).toLocaleString('he-IL');
  return `\n${sev.emoji} נותרו ₪${remFmt} ב${esc(name)} (${pct}%)`;
}

export function buildText(txn, accountNumber, owner, category, budgetInfo = null, ignored = false) {
  const amount = formatAmount(txn);
  const date = formatTxnDate(txn.date);
  const last4 = formatAccountLast4(accountNumber);
  const ownerLabel = DISPLAY_NAME[owner] || owner || '';
  const acctPart = last4 ? `💳 ${last4}${ownerLabel ? ` (${esc(ownerLabel)})` : ''}` : (ownerLabel ? esc(ownerLabel) : '');
  const memoClean = typeof txn.memo === 'string' ? txn.memo.trim() : '';
  const showMemo = memoClean && memoClean !== String(txn.description ?? '').trim();
  const memoLine = showMemo ? `\n📝 ${esc(memoClean)}` : '';

  if (ignored) {
    return `🚫 <s>${esc(txn.description)}</s> — ${esc(amount)}${memoLine}\n📅 ${date}${acctPart ? ` | ${acctPart}` : ''} | <i>מתעלם</i>`;
  }
  if (category) {
    const emoji = CATEGORY_EMOJI[category] ?? '📦';
    return `${emoji} <b>${esc(txn.description)}</b> — <b>${esc(amount)}</b>${memoLine}\n📂 ${esc(category)} | 📅 ${date}${acctPart ? ` | ${acctPart}` : ''}${budgetLine(budgetInfo)}`;
  }
  return `❓ <b>${esc(txn.description)}</b> — <b>${esc(amount)}</b>${memoLine}\n📅 ${date}${acctPart ? ` | ${acctPart}` : ''}\nבחר קטגוריה:`;
}

export async function sendTransaction(txn, accountNumber, owner, txnId, category, budgetInfo = null) {
  const text = buildText(txn, accountNumber, owner, category, budgetInfo, false);
  const reply_markup = category
    ? compactTransactionKeyboard(txnId, false)
    : categoryKeyboard(txnId, null, false, null, suggestCategoriesForTxn(txn));

  const msg = await getBot().sendMessage(TELEGRAM_CHAT_ID, text, {
    parse_mode: 'HTML',
    reply_markup,
  });
  return msg.message_id;
}

export async function updateMessageText(
  messageId,
  txn,
  accountNumber,
  owner,
  txnId,
  category,
  budgetInfo = null,
  ignored = false,
  backContext = null,
  { expanded = false } = {}
) {
  const text = buildText(txn, accountNumber, owner, category, budgetInfo, ignored) + (category && !ignored ? ' ✅' : '');
  const reply_markup = expanded || (!category && !ignored)
    ? categoryKeyboard(txnId, category, ignored, backContext, !category ? suggestCategoriesForTxn(txn) : null)
    : compactTransactionKeyboard(txnId, ignored, backContext);
  try {
    await getBot().editMessageText(text, {
      chat_id: TELEGRAM_CHAT_ID,
      message_id: messageId,
      parse_mode: 'HTML',
      reply_markup,
    });
  } catch (e) {
    if (!e.message?.includes('message is not modified')) throw e;
  }
}
