import { config } from 'dotenv';
import { fileURLToPath } from 'url';
import path from 'path';

config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.env') });

function required(name) {
  const val = process.env[name];
  if (!val) throw new Error(`Missing required env var: ${name}`);
  return val;
}

export const TELEGRAM_BOT_TOKEN = required('TELEGRAM_BOT_TOKEN');
export const TELEGRAM_CHAT_ID = required('TELEGRAM_CHAT_ID');
export const GEMINI_API_KEY = process.env.GEMINI_API_KEY || null;
export const WEBHOOK_URL = process.env.WEBHOOK_URL || null;
export const PORT = parseInt(process.env.PORT || '8080', 10);
export const HAPOALIM_TOKEN_SECRET = process.env.HAPOALIM_TOKEN_SECRET || 'HAPOALIM_PERSISTENT_OTP_TOKEN';

// Per-bank scraper engine switch ('new' = @sergienko4/israeli-bank-scrapers, 'legacy' = local Puppeteer v1.0.4).
// Can be overridden at runtime without a rebuild via SCRAPER_ENGINE_<COMPANY>=legacy|new (e.g. SCRAPER_ENGINE_HAPOALIM=legacy).
export function resolveEngine(company, defaultEngine = 'legacy', env = process.env) {
  const key = `SCRAPER_ENGINE_${String(company).toUpperCase()}`;
  const raw = env?.[key];
  if (typeof raw === 'string') {
    const val = raw.trim().toLowerCase();
    if (val === 'new' || val === 'legacy') return val;
  }
  return defaultEngine;
}

// Each entry with credentials present becomes an active scrape profile.
// Add/remove entries to match the bank accounts you want to track.
// PROFILE1_NAME / PROFILE2_NAME control the internal owner key stored in Firestore —
// set them to stable values and never change them after the first run.
const P1 = process.env.PROFILE1_NAME || 'owner1';
const P2 = process.env.PROFILE2_NAME || 'owner2';

const profiles = [
  {
    name: P1,
    displayName: process.env.OWNER1_DISPLAY || 'Owner 1',
    company: 'isracard',
    engine: resolveEngine('isracard', 'legacy'),
    credentials: { id: process.env.ISRACARD_ID, card6Digits: process.env.ISRACARD_DIGITS, password: process.env.ISRACARD_PASS },
  },
  {
    name: `${P1}-max`,
    displayName: process.env.OWNER1_DISPLAY || 'Owner 1',
    company: 'max',
    engine: resolveEngine('max', 'legacy'),
    credentials: { username: process.env.MAX_ID, password: process.env.MAX_PASS },
  },
  {
    name: P2,
    displayName: process.env.OWNER2_DISPLAY || 'Owner 2',
    company: 'isracard',
    engine: resolveEngine('isracard', 'legacy'),
    credentials: { id: process.env.OWNER2_ISRACARD_ID, card6Digits: process.env.OWNER2_ISRACARD_DIGITS, password: process.env.OWNER2_ISRACARD_PASS },
  },
  {
    name: P1,
    displayName: process.env.OWNER1_DISPLAY || 'Owner 1',
    company: 'hapoalim',
    engine: resolveEngine('hapoalim', 'new'),
    credentials: { userCode: process.env.HAPOALIM_USER, password: process.env.HAPOALIM_PASS },
  },
  // Balance-only: saves the balance to bank_accounts, never writes transactions to budget_transactions
  // (Mizrahi is a salary pass-through account; its transfers are already seen in Hapoalim).
  {
    name: P1 + '-mizrahi',
    displayName: process.env.OWNER1_DISPLAY || 'Owner 1',
    company: 'mizrahi',
    engine: resolveEngine('mizrahi', 'legacy'),
    balanceOnly: true,
    credentials: { username: process.env.MIZRAHI_USER, password: process.env.MIZRAHI_PASS },
  },
  // Balance-only: Esther's Leumi salary account - balance to bank_accounts only, never budget_transactions.
  {
    name: P2 + '-leumi',
    displayName: process.env.OWNER2_DISPLAY || 'Owner 2',
    company: 'leumi',
    engine: resolveEngine('leumi', 'legacy'),
    balanceOnly: true,
    credentials: { username: process.env.LEUMI_USER, password: process.env.LEUMI_PASS },
  },
];
export const SCRAPE_PROFILES = profiles.filter(p => Object.values(p.credentials).every(Boolean));

// Map from profile name → display name for use in Telegram messages
export const DISPLAY_NAME = Object.fromEntries(SCRAPE_PROFILES.map(p => [p.name, p.displayName]));

if (SCRAPE_PROFILES.length === 0) throw new Error('No valid scrape profiles found in .env');
