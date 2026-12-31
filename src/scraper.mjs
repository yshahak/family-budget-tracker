import { createScraper, CompanyTypes } from '../israeli-bank-scrapers/lib/index.js';
import { createScraper as createNewScraper, CompanyTypes as NewCompanyTypes } from '@sergienko4/israeli-bank-scrapers';
import puppeteer from 'puppeteer';
import { SCRAPE_PROFILES, HAPOALIM_TOKEN_SECRET } from './config.mjs';
import { startOtpWatcher } from './hapoalim-otp.mjs';
import { transferEvidence } from './transfer-transit.mjs';
import { readSecret, writeSecretVersion, redactSecrets } from './secret-manager.mjs';

// Patterns that indicate internal bank transfers or credit card payments
// already captured by the card scrapers — skip to avoid double-counting.
const HAPOALIM_SKIP_PATTERNS = [
  /מסטרקרד/,
  /דיינרס/,
  /מקס איט/,
  /כרטיסי אשראי/,
  /טעינת כרטיס/,
  /החזר טעינה/,
  /ני"ע-מכירה/,    // securities sale — income, not an expense
  /^זיכוי מ/,       // incoming bank transfers (salary etc.)
  /^העברה/,         // outgoing transfers
  /^העב'/,          // outgoing transfers (short form)
  /^bit העברת/,     // BIT transfers
  /^תיקון מס/,      // tax corrections
  /^רבית$/,         // interest
  /קצבת ילדים/,     // child allowance (income)
  /חיוב מאשראי/,    // credit card bill payment — already captured via card scrapers
];

const NEW_COMPANY_TYPES = {
  hapoalim: NewCompanyTypes.Hapoalim,
  mizrahi: NewCompanyTypes.Mizrahi,
  leumi: NewCompanyTypes.Leumi,
  isracard: NewCompanyTypes.Isracard,
  max: NewCompanyTypes.Max,
};

const ISRACARD_LOGIN_ATTEMPTS = 3;
const ISRACARD_RETRY_DELAY_MS = 45_000;
function isTransientIsracardFailure(result) {
  return result.errorType === 'GENERIC' &&
    /unknown error during login|status code: 403|Navigation timeout|Target closed|net::ERR/i.test(result.errorMessage ?? '');
}

function isTransientMizrahiFailure(profile, result) {
  return profile.company === 'mizrahi' && result.errorType === 'GENERIC' && /All promises were rejected/i.test(result.errorMessage ?? '');
}

export function shouldSkipHapoalimTxn(txn) {
  return HAPOALIM_SKIP_PATTERNS.some(p => p.test(txn.description));
}

export function normalizeNewEngineAccount(account) {
  const txns = (account?.txns || []).map(t => ({
    ...t,
    processedDate: t.processedDate ?? t.date,
    originalAmount: t.originalAmount ?? t.chargedAmount,
    originalCurrency: t.originalCurrency ?? 'ILS',
    status: t.status ?? 'completed',
    type: t.type ?? 'normal',
  }));
  return {
    accountNumber: String(account?.accountNumber ?? ''),
    balance: account?.balance,
    txns,
  };
}

const inCloud = !!process.env.WEBHOOK_URL;
const BROWSER_ARGS = inCloud
  ? [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-extensions',
      '--mute-audio',
    ]
  : [];
async function launchBrowser(label = 'browser') {
  console.log(`[scraper] launchBrowser — inCloud=${inCloud} args=${JSON.stringify(BROWSER_ARGS)}`);
  console.log(`[scraper] puppeteer executablePath=${puppeteer.executablePath()}`);
  // --enable-automation (Puppeteer's default) is one of the signals Isracard/Amex's
  // bot-detection checks for — dropping it is a known community workaround for the
  // 403/"Block Automation" responses (israeli-bank-scrapers#1181).
  const browser = await puppeteer.launch({ headless: inCloud, args: BROWSER_ARGS, ignoreDefaultArgs: ['--enable-automation'] });
  console.log(`[scraper] browser launched OK`);
  attachDiagnostics(browser, label);
  return browser;
}

// Diagnostics for "Target closed" failures: logs tab lifecycle and renderer crashes so we can
// tell a bank-initiated tab swap from a Chrome crash.
function attachDiagnostics(browser, label) {
  const t0 = Date.now();
  const log = (...a) => console.log(`[diag:${label}] +${((Date.now() - t0) / 1000).toFixed(1)}s`, ...a);
  const watchPage = (page, via) => {
    if (!page) return;
    log(`page opened (${via}) url=${page.url()}`);
    page.on('close', () => log(`page closed url=${page.url()}`));
    page.on('error', e => log(`page CRASH: ${e.message}`));
    page.on('pageerror', e => log(`pageerror: ${String(e.message).slice(0, 200)}`));
    page.on('framenavigated', f => { if (f === page.mainFrame()) log(`navigated -> ${f.url()}`); });
  };
  browser.on('targetcreated', async t => { log(`target created type=${t.type()} url=${t.url()}`); if (t.type() === 'page') watchPage(await t.page().catch(() => null), 'targetcreated'); });
  browser.on('targetdestroyed', t => log(`target destroyed type=${t.type()} url=${t.url()}`));
  browser.on('disconnected', () => log('browser DISCONNECTED'));
  browser.process()?.stderr?.on('data', d => log(`chrome stderr: ${String(d).trim().slice(0, 300)}`));
  browser.pages().then(ps => ps.forEach(p => watchPage(p, 'existing'))).catch(() => {});
}

// Headless Chrome omits Accept-Language by default, another bot-detection signal
// flagged in the same upstream issue.
async function preparePage(page) {
  await page.setExtraHTTPHeaders({ 'accept-language': 'he-IL,he;q=0.9,en-US;q=0.8,en;q=0.7' });
}

function collectProfileSecrets(profile, extra = []) {
  return [...Object.values(profile?.credentials || {}), ...extra].filter(Boolean);
}

export async function scrapeProfileWithNewEngine(profile, startDate, deps = {}) {
  const {
    createScraperFn = createNewScraper,
    readSecretFn = readSecret,
    writeSecretFn = writeSecretVersion,
    tokenSecretName = HAPOALIM_TOKEN_SECRET,
  } = deps;

  const companyId = NEW_COMPANY_TYPES[profile.company];
  if (!companyId) {
    return { success: false, errorType: 'UNSUPPORTED', errorMessage: `Unsupported company for new engine: ${profile.company}` };
  }

  let token = null;
  const secrets = collectProfileSecrets(profile);
  const credentials = { ...profile.credentials };
  const options = {
    companyId,
    startDate,
    combineInstallments: false,
    showBrowser: false,
  };

  if (profile.company === 'hapoalim') {
    token = await readSecretFn(tokenSecretName);
    if (!token) {
      return { success: false, errorType: 'MISSING_TOKEN', errorMessage: `Missing ${tokenSecretName} in Secret Manager` };
    }
    secrets.push(token);
    const refuseOtp = async () => {
      throw new Error('OTP requested; refusing SMS in new engine (will fall back to legacy)');
    };
    options.otpCodeRetriever = refuseOtp;
    credentials.otpLongTermToken = token;
    credentials.otpCodeRetriever = refuseOtp;
  }

  const scraper = createScraperFn(options);
  const rawResult = await scraper.scrape(credentials);

  let tokenRefreshed = false;
  if (rawResult?.success && profile.company === 'hapoalim' && rawResult.persistentOtpToken) {
    secrets.push(rawResult.persistentOtpToken);
    if (rawResult.persistentOtpToken !== token) {
      try {
        await writeSecretFn(tokenSecretName, rawResult.persistentOtpToken);
        tokenRefreshed = true;
        console.log(`[scraper] ${profile.name} (${profile.company}): refreshed persistentOtpToken in Secret Manager`);
      } catch (err) {
        console.warn(`[scraper] ${profile.name} (${profile.company}): failed to persist refreshed token: ${redactSecrets(err.message, secrets)}`);
      }
    }
  }

  if (!rawResult?.success) {
    return {
      success: false,
      errorType: rawResult?.errorType ?? 'GENERIC',
      errorMessage: redactSecrets(rawResult?.errorMessage ?? 'unknown error', secrets),
      tokenRefreshed: false,
    };
  }

  return {
    success: true,
    accounts: (rawResult.accounts || []).map(normalizeNewEngineAccount),
    tokenRefreshed,
  };
}

export async function scrapeProfileWithLegacyEngine(profile, startDate) {
  const isHapoalim = profile.company === 'hapoalim';

  // Isracard's bot detection (Cloudflare challenge + reCAPTCHA) intermittently rejects an otherwise
  // valid login with GENERIC "unknown error during login" / 403 / navigation timeout. A fresh browser
  // a bit later usually gets through, so retry those (never INVALID_PASSWORD / CHANGE_PASSWORD).
  // Mizrahi intermittently fails after login with GENERIC "All promises were rejected" (transaction request not seen in time).
  const maxAttempts = profile.company === 'isracard' ? ISRACARD_LOGIN_ATTEMPTS : profile.company === 'mizrahi' ? 2 : 1;
  let result;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Always provide our own browser so we control launch args (especially --no-sandbox in Cloud Run)
    const browser = await launchBrowser(profile.name);

    const scraper = createScraper({
      companyId: CompanyTypes[profile.company],
      startDate,
      combineInstallments: false,
      showBrowser: !inCloud,
      timeoutMs: isHapoalim ? 120000 : 60000,
      browser,
      skipCloseBrowser: true,
      includeRawTransaction: true,
      preparePage,
      navigationRetryCount: 3,
    });

    const otpWatcher = isHapoalim ? startOtpWatcher(browser) : null;
    try {
      result = await scraper.scrape(profile.credentials);
    } finally {
      otpWatcher?.stop();
      await browser.close().catch(() => {});
    }

    if (result.success || attempt === maxAttempts || !(isTransientIsracardFailure(result) || isTransientMizrahiFailure(profile, result))) break;
    console.log('[scraper] ' + profile.name + ' transient login failure (' + result.errorType + ' — ' + result.errorMessage + '), retry ' + (attempt + 1) + '/' + maxAttempts + ' in ' + ISRACARD_RETRY_DELAY_MS / 1000 + 's');
    await new Promise(r => setTimeout(r, ISRACARD_RETRY_DELAY_MS));
  }
  return result;
}

export async function scrapeProfile(profile, startDate, deps = {}) {
  const {
    newEngineFn = scrapeProfileWithNewEngine,
    legacyEngineFn = scrapeProfileWithLegacyEngine,
  } = deps;

  const configured = profile.engine === 'new' ? 'new' : 'legacy';
  const secrets = collectProfileSecrets(profile);
  const t0 = Date.now();

  if (configured === 'new') {
    console.log(`[scraper] Scraping ${profile.name} (${profile.company}) via new engine...`);
    let newRes;
    try {
      newRes = await newEngineFn(profile, startDate, deps);
    } catch (err) {
      newRes = { success: false, errorType: 'THROWN', errorMessage: redactSecrets(err?.message ?? String(err), secrets) };
    }

    if (newRes?.success) {
      const elapsedMs = Date.now() - t0;
      console.log(`[scraper] ${profile.name} (${profile.company}) succeeded via new engine in ${elapsedMs}ms`);
      return {
        result: newRes,
        engineInfo: {
          configured: 'new',
          used: 'new',
          fallback: false,
          elapsedMs,
          ...(profile.company === 'hapoalim' ? { tokenRefreshed: Boolean(newRes.tokenRefreshed) } : {}),
        },
      };
    }

    const fallbackReason = redactSecrets(`${newRes?.errorType ?? 'GENERIC'} — ${newRes?.errorMessage ?? 'unknown error'}`, secrets);
    console.warn(`[scraper] ${profile.name} (${profile.company}) new engine failed (${fallbackReason}); falling back to legacy engine`);

    const tFallback = Date.now();
    const legacyRes = await legacyEngineFn(profile, startDate);
    return {
      result: legacyRes,
      engineInfo: {
        configured: 'new',
        used: 'legacy',
        fallback: true,
        fallbackReason,
        elapsedMs: Date.now() - tFallback,
      },
    };
  }

  console.log(`[scraper] Scraping ${profile.name} (${profile.company}) via legacy engine...`);
  const legacyRes = await legacyEngineFn(profile, startDate);
  return {
    result: legacyRes,
    engineInfo: {
      configured: 'legacy',
      used: 'legacy',
      fallback: false,
      elapsedMs: Date.now() - t0,
    },
  };
}

export async function scrapeAll(startDate, { companies, delayMs = 0, profiles: profilesOverride, deps } = {}) {
  const baseProfiles = profilesOverride ?? SCRAPE_PROFILES;
  const profiles = companies
    ? baseProfiles.filter(p => companies.includes(p.company))
    : baseProfiles;
  const results = [];
  const errors = [];
  const engines = {};

  for (const profile of profiles) {
    const profileKey = `${profile.name}/${profile.company}`;
    const secrets = collectProfileSecrets(profile);
    try {
      const { result, engineInfo } = await scrapeProfile(profile, startDate, deps);
      engines[profileKey] = engineInfo;

      if (!result?.success) {
        const msg = `${profile.name} failed: ${result?.errorType} — ${redactSecrets(result?.errorMessage ?? '', secrets)}`;
        console.error(`[scraper] ${msg}`);
        errors.push(msg);
        continue;
      }

      for (const account of result.accounts || []) {
        let txns = account.txns || [];
        if (profile.company === 'hapoalim') {
          const before = txns.length;
          txns = txns.filter(t => t.chargedAmount < 0 && !shouldSkipHapoalimTxn(t));
          console.log(`[scraper] ${profile.name} / account ${redactSecrets(account.accountNumber)}: ${txns.length} txns (${before - txns.length} income/internal skipped)`);
        } else {
          console.log(`[scraper] ${profile.name} / account ${redactSecrets(account.accountNumber)}: ${txns.length} txns`);
        }
        results.push({ owner: profile.name, company: profile.company, accountNumber: account.accountNumber, txns, balance: account.balance, balanceOnly: profile.balanceOnly === true,
          ...(['hapoalim', 'leumi', 'mizrahi'].includes(profile.company) ? { transferEvidence: transferEvidence(profile.company, account.txns || []) } : {}) });
      }
    } catch (e) {
      const safeErr = redactSecrets(e?.message ?? String(e), secrets);
      const msg = `${profile.name} threw: ${safeErr}`;
      console.error(`[scraper] ${msg}`);
      errors.push(msg);
      if (!engines[profileKey]) {
        engines[profileKey] = {
          configured: profile.engine === 'new' ? 'new' : 'legacy',
          used: 'error',
          fallback: false,
          error: safeErr,
        };
      }
    }
    if (delayMs > 0 && profile !== profiles.at(-1)) {
      console.log(`[scraper] waiting ${delayMs / 1000}s before next profile...`);
      await new Promise(r => setTimeout(r, delayMs));
    }
  }

  return { results, errors, engines };
}
