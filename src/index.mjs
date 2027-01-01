import express from 'express';
import { PORT, WEBHOOK_URL, TELEGRAM_CHAT_ID } from './config.mjs';
import { getBot, compactTransactionKeyboard, categoryKeyboard, suggestCategoriesForTxn, buildText, updateMessageText } from './notifier.mjs';
import { runPipeline } from './pipeline.mjs';
import { updateCategory, updateIgnored } from './dedup.mjs';
import { saveRule } from './categorizer.mjs';
import { getDb } from './firestore.mjs';
import { runFridayHapoalim } from './friday-hapoalim.mjs';
import { CATEGORIES } from './categories.mjs';
import { getMonthlyBudgetInfo, txnMonthOf, getAllBucketsStatus, updateBucketAmount } from './budget.mjs';
import { buildSummaryMessage, buildSummaryKeyboard, buildBucketMessage, buildBucketKeyboard, currentMonth, monthLabel } from './status.mjs';
import { renderStatusImage } from './status-image.mjs';
import { buildBudgetMessage, buildBudgetKeyboard } from './budget-ui.mjs';
import { requireRelayToken, handleSmsOtp, handleSmsHeartbeat, handleSmsTokenCommand } from './sms-relay.mjs';
import { requireReadToken, handleSmsInboxPost, handleSmsInboxGet } from './sms-inbox.mjs';
import { mountBudgetApi } from './budget-api.mjs';
import { mountTagApi } from './tag-api.mjs';
import { getProjectsSummary, formatProjectsSummaryMessage, checkProjectOverPlanAlerts } from './projects.mjs';
import { maybeSendCardMinimumAlert } from './accounts.mjs';
import { loadTransfersPlan, formatTransfersMessage, formatTransfersDetails } from './transfers.mjs';
import { isAllowedChat, requireSchedulerToken, requireWebhookSecret } from './auth.mjs';

// Memo (bank beneficiary/reference detail) only exists once a transaction settles, and is
// what tells apart standing orders/transfers sharing a generic description (e.g. "הוראת-קבע").
function ruleTextFor(txn) {
  return txn.memo ? `${txn.description} ${txn.memo}` : txn.description;
}

function checkChatAllowed(chatId, label) {
  if (isAllowedChat(chatId)) return true;
  console.warn(`[auth] Rejected unauthorized chat ${chatId} on ${label}`);
  return false;
}

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => res.json({ ok: true }));

// Cards only (isracard + max) — runs every 2h Sun-Fri via Cloud Scheduler
app.post('/scrape', requireSchedulerToken, (req, res) => {
  console.log('[server] /scrape triggered');
  res.json({ ok: true });
  runPipeline({ companies: ['isracard', 'max'] })
    .then(({ errors }) => {
      if (errors.length) {
        getBot().sendMessage(TELEGRAM_CHAT_ID, `⚠️ <b>סריקת כרטיסים נכשלה חלקית</b>\n${errors.join('\n')}`, { parse_mode: 'HTML' }).catch(() => {});
      }
    })
    .catch(e => console.error('[pipeline] unhandled error:', e))
    .then(() => runFridayHapoalim({ db: getDb(), runPipeline }))
    .then(result => {
      if (result?.ran && result.errors?.length) {
        getBot().sendMessage(TELEGRAM_CHAT_ID, ['❌ <b>סריקת פועלים נכשלה</b>', ...result.errors].join('\n'), { parse_mode: 'HTML' }).catch(() => {});
      }
    })
    .catch(e => console.error('[pipeline] Friday Hapoalim error:', e));
});

// Daily status summary — triggered by Cloud Scheduler once a day
app.post('/daily-status', requireSchedulerToken, async (req, res) => {
  console.log('[server] /daily-status triggered');
  res.json({ ok: true });
  try {
    const month = currentMonth();
    const text = await buildSummaryMessage(month);
    await getBot().sendMessage(TELEGRAM_CHAT_ID, text, { parse_mode: 'HTML', reply_markup: buildSummaryKeyboard(month) });
  } catch (e) {
    console.error('[daily-status] error:', e.message);
  }
  // Once per month, on/after the 25th: alert only if a tracked card is below its monthly minimum.
  try {
    await maybeSendCardMinimumAlert({
      send: t => getBot().sendMessage(TELEGRAM_CHAT_ID, t, { parse_mode: 'HTML' }),
    });
  } catch (e) {
    console.error('[card-minimum-alert] error:', e.message);
  }
  try {
    await checkProjectOverPlanAlerts({
      send: t => getBot().sendMessage(TELEGRAM_CHAT_ID, t, { parse_mode: 'HTML' }),
    });
  } catch (e) {
    console.error('[project-over-plan-alert] error:', e.message);
  }
});

// Hapoalim HTTP endpoint — triggered by Cloud Scheduler or authenticated manual trigger
app.post('/scrape-hapoalim', requireSchedulerToken, (req, res) => {
  console.log('[server] /scrape-hapoalim triggered via HTTP');
  res.json({ ok: true });
  runPipeline({ companies: ['hapoalim', 'mizrahi', 'leumi'] })
    .then(({ errors }) => {
      if (errors.length) {
        getBot().sendMessage(TELEGRAM_CHAT_ID, `❌ <b>סריקת פועלים נכשלה</b>\n${errors.join('\n')}`, { parse_mode: 'HTML' }).catch(() => {});
      }
    })
    .catch(e => console.error('[pipeline] unhandled error:', e));
});

// Balance-only bank scrape (Mizrahi) - no transactions written, no OTP needed
app.post('/scrape-banks', requireSchedulerToken, (req, res) => {
  console.log('[server] /scrape-banks triggered via HTTP');
  res.json({ ok: true });
  runPipeline({ companies: ['mizrahi', 'leumi'] })
    .then(({ errors }) => {
      if (errors.length) {
        getBot().sendMessage(TELEGRAM_CHAT_ID, '❌ <b>סריקת יתרות בנקים נכשלה</b>\n' + errors.join('\n'), { parse_mode: 'HTML' }).catch(() => {});
      }
    })
    .catch(e => console.error('[pipeline] unhandled error:', e));
});

// Phone -> Firestore relay for the Hapoalim OTP SMS (SMSCodesShare app, bearer token SMS_RELAY_TOKEN)
app.post('/sms-otp', requireRelayToken, handleSmsOtp);
app.post('/sms-heartbeat', requireRelayToken, handleSmsHeartbeat);
// 1-hour inbox of verification-code SMS: write with SMS_RELAY_TOKEN, read with SMS_READ_TOKEN only
app.post('/sms-inbox', requireRelayToken, handleSmsInboxPost);
app.get('/sms-inbox', requireReadToken, handleSmsInboxGet);
// Read-only budget data API for an external assistant (BUDGET_READ_TOKEN; Bearer or x-api-key)
mountBudgetApi(app);
mountTagApi(app);

if (WEBHOOK_URL) {
  app.post('/webhook', requireWebhookSecret, (req, res) => {
    getBot().processUpdate(req.body);
    res.sendStatus(200);
  });
  const webhookOpts = process.env.TELEGRAM_WEBHOOK_SECRET
    ? { secret_token: process.env.TELEGRAM_WEBHOOK_SECRET }
    : {};
  getBot().setWebHook(`${WEBHOOK_URL}/webhook`, webhookOpts);
  console.log(`[bot] Webhook set to ${WEBHOOK_URL}/webhook${webhookOpts.secret_token ? ' (with secret_token)' : ''}`);
} else {
  console.log('[bot] Polling mode (local dev)');
}

// /otp command — store OTP code for Hapoalim scraper
getBot().onText(/\/otp\s+(\d+)/, async (msg, match) => {
  if (!checkChatAllowed(msg.chat?.id, '/otp')) return;
  const code = match[1];
  try {
    await getDb().collection('otp_cache').doc('hapoalim').set({ code, createdAt: new Date() });
    await getBot().sendMessage(msg.chat.id, `✅ קוד OTP <code>${code}</code> התקבל — מזין לדפדפן...`, { parse_mode: 'HTML' });
  } catch (e) {
    console.error('[otp] error:', e.message);
  }
});

// /smstoken command — DMs the SMS relay token to the group creator only
getBot().onText(/^\/smstoken(@\w+)?\s*$/, msg => {
  if (!checkChatAllowed(msg.chat?.id, '/smstoken')) return;
  return handleSmsTokenCommand(getBot(), TELEGRAM_CHAT_ID, msg);
});

// /hapoalim command — trigger Hapoalim scrape manually (user must be ready to respond to OTP)
getBot().onText(/\/hapoalim/, async (msg) => {
  if (!checkChatAllowed(msg.chat?.id, '/hapoalim')) return;
  try {
    await getBot().sendMessage(msg.chat.id,
      '🏦 <b>מתחיל לסרוק פועלים...</b>\nהכן את הטלפון — תכף תגיע בקשת קוד SMS.',
      { parse_mode: 'HTML' }
    );
    const { totalNew, errors } = await runPipeline({ companies: ['hapoalim'] });
    if (errors.length) {
      await getBot().sendMessage(msg.chat.id,
        `❌ <b>פועלים נכשל</b>\n${errors.join('\n')}`,
        { parse_mode: 'HTML' }
      );
    } else {
      await getBot().sendMessage(msg.chat.id,
        `✅ <b>פועלים הסתיים</b> — ${totalNew} עסקאות חדשות`,
        { parse_mode: 'HTML' }
      );
    }
  } catch (e) {
    console.error('[/hapoalim] error:', e.message);
    await getBot().sendMessage(msg.chat.id, `❌ שגיאה: ${e.message}`).catch(() => {});
  }
});

// /status command
getBot().onText(/\/status/, async (msg) => {
  if (!checkChatAllowed(msg.chat?.id, '/status')) return;
  try {
    const month = currentMonth();
    const text = await buildSummaryMessage(month);
    await getBot().sendMessage(msg.chat.id, text, { parse_mode: 'HTML', reply_markup: buildSummaryKeyboard(month) });
  } catch (e) {
    console.error('[status] error:', e.message);
  }
});

// /transfers — short recommendation; /transfers_details — full breakdown
getBot().onText(/^\/(transfers(?:_details)?)(?:@\w+)?(?:\s+(פירוט|details))?\s*$/, async (msg, match) => {
  const details = match[1] === 'transfers_details' || !!match[2];
  if (!checkChatAllowed(msg.chat?.id, details ? '/transfers_details' : '/transfers')) return;
  try {
    const plan = await loadTransfersPlan();
    const text = details ? formatTransfersDetails(plan) : formatTransfersMessage(plan);
    // Split only between lines so HTML tags and individual items remain intact.
    let chunk = '';
    for (const line of text.split('\n')) {
      if (chunk && chunk.length + line.length + 1 > 4000) {
        await getBot().sendMessage(msg.chat.id, chunk, { parse_mode: 'HTML' });
        chunk = '';
      }
      chunk += (chunk ? '\n' : '') + line;
    }
    if (chunk) await getBot().sendMessage(msg.chat.id, chunk, { parse_mode: 'HTML' });
  } catch (e) {
    console.error('[transfers] error:', e.message);
    await getBot().sendMessage(msg.chat.id, '❌ שגיאה בחישוב ההעברות').catch(() => {});
  }
});

// /projects and /annual command — episodic projects summary (optionally /projects 2026)
getBot().onText(/^\/(?:projects|annual)(?:@\w+)?(?:\s+(\d{4}))?\s*$/, async (msg, match) => {
  if (!checkChatAllowed(msg.chat?.id, '/projects')) return;
  try {
    const year = match?.[1] ? Number(match[1]) : null;
    const summary = await getProjectsSummary({ year });
    await getBot().sendMessage(msg.chat.id, formatProjectsSummaryMessage(summary, { year }), { parse_mode: 'HTML' });
  } catch (e) {
    console.error('[projects] error:', e.message);
    await getBot().sendMessage(msg.chat.id, '❌ שגיאה בטעינת סיכום הפרויקטים').catch(() => {});
  }
});

// /budget command
getBot().onText(/\/budget/, async (msg) => {
  if (!checkChatAllowed(msg.chat?.id, '/budget')) return;
  try {
    const text = await buildBudgetMessage();
    await getBot().sendMessage(msg.chat.id, text, {
      parse_mode: 'HTML',
      reply_markup: buildBudgetKeyboard(),
    });
  } catch (e) {
    console.error('[budget] error:', e.message);
  }
});

// pendingEdits: messageId → { bucketName, chatId }
const pendingEdits = new Map();
// txnEditContext: txnId → { bucketName, month } — set when transaction opened from bucket detail
const txnEditContext = new Map();

// Handle text replies (budget amount editing)
getBot().on('message', async (msg) => {
  if (!msg.reply_to_message || !msg.text) return;
  if (!checkChatAllowed(msg.chat?.id, 'message')) return;
  const pending = pendingEdits.get(msg.reply_to_message.message_id);
  if (!pending) return;

  const amount = parseInt(msg.text.replace(/[^\d]/g, ''), 10);
  if (isNaN(amount) || amount <= 0) {
    await getBot().sendMessage(msg.chat.id, '❌ סכום לא תקין, נסה שוב עם מספר חיובי.');
    return;
  }

  try {
    await updateBucketAmount(pending.bucketName, amount);
    pendingEdits.delete(msg.reply_to_message.message_id);
    await getBot().sendMessage(msg.chat.id,
      `✅ תקציב <b>${pending.bucketName}</b> עודכן ל־₪${amount.toLocaleString('he-IL')}`,
      { parse_mode: 'HTML' }
    );
    // Re-send updated /budget view
    const text = await buildBudgetMessage();
    await getBot().sendMessage(msg.chat.id, text, {
      parse_mode: 'HTML',
      reply_markup: buildBudgetKeyboard(),
    });
  } catch (e) {
    console.error('[budget edit] error:', e.message);
  }
});

// Handle inline keyboard taps
getBot().on('callback_query', async (query) => {
  const chatId = query.message?.chat?.id;
  if (!checkChatAllowed(chatId, `callback:${query.data?.split('|')[0] ?? 'unknown'}`)) return;

  const parts = (query.data ?? '').split('|');

  // Budget edit: ask for new amount via ForceReply
  if (parts[0] === 'budget_edit' && parts[1]) {
    const bucketName = parts[1];
    try {
      await getBot().answerCallbackQuery(query.id);
      const sent = await getBot().sendMessage(
        chatId,
        `✏️ הזן סכום חדש עבור <b>${bucketName}</b> (בשקלים):`,
        {
          parse_mode: 'HTML',
          reply_markup: { force_reply: true, input_field_placeholder: 'לדוגמה: 1500' },
        }
      );
      pendingEdits.set(sent.message_id, { bucketName, chatId });
    } catch (e) {
      console.error('[budget_edit] error:', e.message);
    }
    return;
  }

  // Status month navigation (prev/next/refresh)
  if (parts[0] === 'status_month' && parts[1]) {
    try {
      await getBot().answerCallbackQuery(query.id);
      const month = parts[1];
      const text = await buildSummaryMessage(month);
      await getBot().editMessageText(text, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: buildSummaryKeyboard(month),
      });
    } catch (e) {
      if (!e.message?.includes('message is not modified')) console.error('[status_month] error:', e.message);
    }
    return;
  }

  // Status drill-down: bucket detail
  if (parts[0] === 'status_bucket' && parts[1]) {
    try {
      await getBot().answerCallbackQuery(query.id);
      const bucketName = parts[1];
      const month = parts[2] || currentMonth();
      const { text, txns } = await buildBucketMessage(bucketName, month);
      await getBot().editMessageText(text, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: buildBucketKeyboard(bucketName, txns, month),
      });
    } catch (e) {
      if (!e.message?.includes('message is not modified')) console.error('[status_bucket] error:', e.message);
    }
    return;
  }

  // Transaction detail from bucket drill-down
  if (parts[0] === 'txn_detail' && parts[1]) {
    const txnId = parts[1];
    const bucketName = parts[2];
    const month = parts[3] || currentMonth();
    try {
      await getBot().answerCallbackQuery(query.id);
      const doc = await getDb().collection('budget_transactions').doc(txnId).get();
      if (!doc.exists) return;
      const txn = doc.data();
      txnEditContext.set(txnId, { bucketName, month });
      const txnMonth = txnMonthOf(txn.date);
      const budgetInfo = txn.category && !txn.ignored ? await getMonthlyBudgetInfo(txn.category, txnMonth) : null;
      const text = buildText(txn, txn.accountNumber, txn.owner, txn.category, budgetInfo, txn.ignored ?? false);
      await getBot().editMessageText(text, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: categoryKeyboard(txnId, txn.category, txn.ignored ?? false, { bucketName, month }),
      });
    } catch (e) {
      if (!e.message?.includes('message is not modified')) console.error('[txn_detail] error:', e.message);
    }
    return;
  }

  // Expand full category keyboard on demand from a compact classified transaction message
  if (parts[0] === 'edit_cat' && parts[1]) {
    const txnId = parts[1];
    try {
      await getBot().answerCallbackQuery(query.id);
      const doc = await getDb().collection('budget_transactions').doc(txnId).get();
      if (!doc.exists) return;
      const txn = doc.data();
      const backContext = txnEditContext.get(txnId) ?? null;
      const kb = categoryKeyboard(
        txnId,
        txn.category ?? null,
        txn.ignored ?? false,
        backContext,
        !txn.category ? suggestCategoriesForTxn(txn) : null
      );
      await getBot().editMessageReplyMarkup(kb, {
        chat_id: chatId,
        message_id: query.message.message_id,
      });
    } catch (e) {
      if (!e.message?.includes('message is not modified')) console.error('[edit_cat] error:', e.message);
    }
    return;
  }

  // Status back: return to summary
  if (parts[0] === 'status_back') {
    try {
      await getBot().answerCallbackQuery(query.id);
      const month = parts[1] || currentMonth();
      const text = await buildSummaryMessage(month);
      await getBot().editMessageText(text, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: buildSummaryKeyboard(month),
      });
    } catch (e) {
      if (!e.message?.includes('message is not modified')) console.error('[status_back] error:', e.message);
    }
    return;
  }

  // Chart: send status image inline via sendPhoto
  if (parts[0] === 'status_chart' && parts[1]) {
    try {
      await getBot().answerCallbackQuery(query.id, { text: 'מייצר גרף...' });
      const month = parts[1];
      const buckets = await getAllBucketsStatus(month);
      const image = await renderStatusImage(buckets, monthLabel(month), { month });
      await getBot().sendPhoto(
        chatId,
        image,
        { caption: `📊 סטטוס תקציב — ${monthLabel(month)}` },
        { filename: `budget-${month}.png`, contentType: 'image/png' }
      );
    } catch (e) {
      console.error('[status_chart] error:', e.message);
    }
    return;
  }

  // Ignore / un-ignore transaction
  if (parts[0] === 'ignore' && parts[1]) {
    const txnId = parts[1];
    try {
      const doc = await getDb().collection('budget_transactions').doc(txnId).get();
      if (!doc.exists) { await getBot().answerCallbackQuery(query.id); return; }
      const txn = doc.data();
      const newIgnored = !txn.ignored;
      await updateIgnored(txnId, newIgnored);
      await getBot().answerCallbackQuery(query.id, { text: newIgnored ? '🚫 מסומן כמתעלם' : '↩️ בוטל' });
      const txnMonth = txnMonthOf(txn.date);
      const budgetInfo = txn.category && !newIgnored ? await getMonthlyBudgetInfo(txn.category, txnMonth) : null;
      const backContext = txnEditContext.get(txnId) ?? null;
      await updateMessageText(
        query.message.message_id, txn, txn.accountNumber, txn.owner,
        txnId, txn.category, budgetInfo, newIgnored, backContext
      );
    } catch (e) {
      if (!e.message?.includes('message is not modified')) console.error('[ignore] error:', e.message);
    }
    return;
  }

  // Apply category to all similar transactions
  if (parts[0] === 'apply_similar' && parts[1] && parts[2]) {
    const txnId = parts[1];
    const category = parts[2];
    try {
      await getBot().answerCallbackQuery(query.id);
      const doc = await getDb().collection('budget_transactions').doc(txnId).get();
      if (!doc.exists) return;
      // Without a memo, ruleTextFor collapses to the bare bank description (e.g. "הוראת-קבע"),
      // which every standing order shares regardless of actual recipient — bulk-applying on
      // that alone would sweep in unrelated siblings (see feedback_standing_order_bulk_bug).
      if (!doc.data().memo) return;
      const pattern = ruleTextFor(doc.data()).toLowerCase().trim();

      const allSnap = await getDb().collection('budget_transactions').get();
      const batch = getDb().batch();
      let count = 0;
      for (const d of allSnap.docs) {
        if (d.id === txnId) continue;
        const t = d.data();
        if (ruleTextFor(t).toLowerCase().includes(pattern) && t.category !== category) {
          batch.update(d.ref, { category });
          count++;
        }
      }
      if (count > 0) await batch.commit();

      const backContext = txnEditContext.get(txnId) ?? null;
      await getBot().editMessageReplyMarkup(
        compactTransactionKeyboard(txnId, false, backContext),
        { chat_id: chatId, message_id: query.message.message_id }
      );
      await getBot().sendMessage(
        chatId,
        `✅ עודכנו ${count} עסקאות דומות ל<b>${category}</b>`,
        { parse_mode: 'HTML' }
      );
    } catch (e) {
      console.error('[apply_similar] error:', e.message);
    }
    return;
  }

  // Category tap
  if (parts[0] !== 'cat' || parts.length < 3) return;
  const [, txnId, category] = parts;
  if (!CATEGORIES.includes(category)) return;

  try {
    await getBot().answerCallbackQuery(query.id, { text: `✅ ${category}` });
    await updateCategory(txnId, category);
    await updateIgnored(txnId, false);

    const doc = await getDb().collection('budget_transactions').doc(txnId).get();
    if (!doc.exists) return;
    const txn = doc.data();
    // Without a memo, ruleTextFor collapses to the bare bank description (e.g. "הוראת-קבע"),
    // which every standing order shares regardless of actual recipient — saving a rule or
    // suggesting a bulk-apply on that alone would sweep in unrelated siblings.
    if (txn.memo) await saveRule(ruleTextFor(txn), category, 'manual');

    // Check for other transactions with the same description+memo that have a different category
    let similarCount = 0;
    if (txn.memo) {
      const pattern = ruleTextFor(txn).toLowerCase().trim();
      const allSnap = await getDb().collection('budget_transactions').get();
      similarCount = allSnap.docs.filter(d =>
        d.id !== txnId &&
        ruleTextFor(d.data()).toLowerCase().includes(pattern) &&
        d.data().category !== category
      ).length;
    }

    const txnMonth = txnMonthOf(txn.date);
    const budgetInfo = await getMonthlyBudgetInfo(category, txnMonth);
    const backContext = txnEditContext.get(txnId) ?? null;
    await updateMessageText(
      query.message.message_id, txn, txn.accountNumber, txn.owner,
      txnId, category, budgetInfo, false, backContext
    );

    // If similar transactions exist, append an "apply to all" button via a separate edit
    if (similarCount > 0) {
      const kb = compactTransactionKeyboard(txnId, false, backContext);
      kb.inline_keyboard.push([{
        text: `📎 החל ל־${similarCount} עסקאות דומות`,
        callback_data: `apply_similar|${txnId}|${category}`,
      }]);
      await getBot().editMessageReplyMarkup(kb, {
        chat_id: chatId,
        message_id: query.message.message_id,
      });
    }
  } catch (e) {
    if (!e.message?.includes('message is not modified')) {
      console.error('[callback] error:', e.message);
    }
  }
});

app.listen(PORT, () => console.log(`[server] Listening on port ${PORT}`));
