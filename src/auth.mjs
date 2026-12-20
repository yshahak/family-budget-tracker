import { tokenMatches } from './sms-relay.mjs';

// Parse authorized Telegram chat IDs.
// Uses comma-separated ALLOWED_CHAT_IDS when set, otherwise defaults to TELEGRAM_CHAT_ID.
export function getAllowedChatIds(env = process.env) {
  const raw = (env.ALLOWED_CHAT_IDS ?? '').trim() || (env.TELEGRAM_CHAT_ID ?? '').trim();
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
  );
}

export function isAllowedChat(chatId, env = process.env) {
  if (chatId === undefined || chatId === null || chatId === '') return false;
  return getAllowedChatIds(env).has(String(chatId));
}

function providedSchedulerToken(req) {
  const h = req.headers.authorization ?? '';
  if (/^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim();
  const k = req.headers['x-scheduler-token'];
  return typeof k === 'string' ? k.trim() : '';
}

// Express middleware for operational endpoints (/scrape, /scrape-hapoalim, /daily-status).
// Fail closed: 503 if SCHEDULER_TOKEN is unset or collides with any other service token,
// 401 if the request token is missing or invalid.
export function createSchedulerTokenMiddleware(getEnv = () => process.env) {
  return function requireSchedulerToken(req, res, next) {
    const env = getEnv();
    const token = env.SCHEDULER_TOKEN;
    const otherTokens = [
      env.SMS_RELAY_TOKEN,
      env.SMS_READ_TOKEN,
      env.BUDGET_READ_TOKEN,
      env.TELEGRAM_WEBHOOK_SECRET,
    ].filter(Boolean);

    if (!token || otherTokens.includes(token)) {
      return res.status(503).json({ ok: false, error: 'scheduler auth not configured' });
    }
    if (!tokenMatches(providedSchedulerToken(req), token)) {
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    }
    next();
  };
}

export const requireSchedulerToken = createSchedulerTokenMiddleware();

// Express middleware for POST /webhook.
// Validates Telegram's x-telegram-bot-api-secret-token header using constant-time comparison.
// Fail closed (503) if TELEGRAM_WEBHOOK_SECRET is missing when running in webhook mode.
export function createWebhookSecretMiddleware(getEnv = () => process.env) {
  return function requireWebhookSecret(req, res, next) {
    const env = getEnv();
    const secret = env.TELEGRAM_WEBHOOK_SECRET;
    if (!secret) {
      return res.status(503).json({ ok: false, error: 'webhook secret not configured' });
    }
    const provided = req.headers['x-telegram-bot-api-secret-token'];
    if (typeof provided !== 'string' || !tokenMatches(provided, secret)) {
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    }
    next();
  };
}

export const requireWebhookSecret = createWebhookSecretMiddleware();
