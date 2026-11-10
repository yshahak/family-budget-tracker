import crypto from 'node:crypto';
import { getDb } from './firestore.mjs';

// Relay of the Bank Hapoalim OTP SMS from Yaakov's phone (SMSCodesShare Android app) straight into
// Firestore otp_cache/hapoalim — the same doc /otp writes and hapoalim-otp.mjs polls.

const HAPOALIM_SENDER = /hapoalim|poalim|הפועלים/i;

export function isHapoalimSender(sender) {
  return typeof sender === 'string' && HAPOALIM_SENDER.test(sender);
}

// Returns the OTP digits from the SMS text, or null. Prefers a standalone 6-digit run, then any 4-8 digit run.
export function extractOtp(text) {
  if (typeof text !== 'string') return null;
  const runs = text.match(/(?<![\d.,])\d{4,8}(?![\d])/g) ?? [];
  return runs.find(r => r.length === 6) ?? runs[0] ?? null;
}

export function tokenMatches(provided, expected) {
  if (!expected || typeof provided !== 'string' || !provided) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function bearer(req) {
  const h = req.headers.authorization ?? '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

// Express middleware: 401 unless the bearer token equals SMS_RELAY_TOKEN (disabled -> always 401).
export function requireRelayToken(req, res, next) {
  if (!tokenMatches(bearer(req), process.env.SMS_RELAY_TOKEN)) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  next();
}

// POST /sms-otp  { sender, text }  (or { sender, code })
export async function handleSmsOtp(req, res) {
  const { sender, text, code: rawCode } = req.body ?? {};
  if (!isHapoalimSender(sender)) {
    return res.status(400).json({ ok: false, error: 'sender not accepted' });
  }
  const code = typeof rawCode === 'string' && /^\d{4,8}$/.test(rawCode) ? rawCode : extractOtp(text);
  if (!code) return res.status(400).json({ ok: false, error: 'no code found' });
  try {
    await getDb().collection('otp_cache').doc('hapoalim').set({ code, createdAt: new Date(), source: 'sms' });
    console.log('[sms-relay] Hapoalim OTP relayed from phone'); // never log the code or text
    res.json({ ok: true });
  } catch (e) {
    console.error('[sms-relay] firestore error:', e.message);
    res.status(500).json({ ok: false, error: 'storage failed' });
  }
}

// POST /sms-heartbeat  { deviceId, appVersion? }  -> sms_relay_devices/{deviceId}.lastSeen
export async function handleSmsHeartbeat(req, res) {
  const { deviceId, appVersion } = req.body ?? {};
  if (typeof deviceId !== 'string' || !/^[\w.-]{1,64}$/.test(deviceId)) {
    return res.status(400).json({ ok: false, error: 'bad deviceId' });
  }
  try {
    await getDb().collection('sms_relay_devices').doc(deviceId).set({
      lastSeen: new Date(),
      appVersion: typeof appVersion === 'string' ? appVersion.slice(0, 32) : null,
    }, { merge: true });
    res.json({ ok: true });
  } catch (e) {
    console.error('[sms-heartbeat] firestore error:', e.message);
    res.status(500).json({ ok: false, error: 'storage failed' });
  }
}

// /smstoken: the token is only ever sent to the group's creator (Yaakov), by direct message to his
// user id — never to msg.chat.id, so a command typed in the group (or a forged update) can't redirect it.
export async function handleSmsTokenCommand(bot, groupChatId, msg) {
  const reply = (chatId, text) => bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
  try {
    const admins = await bot.getChatAdministrators(groupChatId);
    const creator = admins.find(a => a.status === 'creator');
    if (!creator || msg.from?.id !== creator.user.id) return; // silently ignore everyone else
    const token = process.env.SMS_RELAY_TOKEN;
    if (!token) return reply(creator.user.id, '⚠️ SMS_RELAY_TOKEN לא מוגדר בשרת');
    if (msg.chat.type !== 'private') {
      await reply(msg.chat.id, '🔒 שלחתי לך את הטוקן בהודעה פרטית. אם לא הגיע — פתח צ׳אט פרטי עם הבוט ושלח /smstoken');
    }
    await reply(creator.user.id,
      `🔑 <b>SMS relay token</b> (לאפליקציית SMS Codes Share, מכשיר שלך בלבד)\n<code>${token}</code>`);
  } catch (e) {
    console.error('[smstoken] error:', e.message);
  }
}
