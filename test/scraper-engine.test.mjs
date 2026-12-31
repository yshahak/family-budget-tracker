import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveEngine } from '../src/config.mjs';
import { redactSecrets } from '../src/secret-manager.mjs';
import { scrapeProfile, scrapeProfileWithNewEngine, scrapeAll, normalizeNewEngineAccount } from '../src/scraper.mjs';
import { makeTxnId, makePendingId } from '../src/dedup.mjs';

const HAPOALIM_PROFILE = {
  name: 'yaakov',
  displayName: 'יעקב',
  company: 'hapoalim',
  engine: 'new',
  credentials: { userCode: 'testuser', password: 'SecretPassword99' },
};

const MIZRAHI_PROFILE = {
  name: 'yaakov-mizrahi',
  displayName: 'יעקב',
  company: 'mizrahi',
  engine: 'legacy',
  balanceOnly: true,
  credentials: { username: 'mizuser', password: 'MizPassword99' },
};

describe('resolveEngine per-profile switch', () => {
  it('uses default when env var is unset', () => {
    assert.equal(resolveEngine('hapoalim', 'new', {}), 'new');
    assert.equal(resolveEngine('mizrahi', 'legacy', {}), 'legacy');
  });

  it('allows instant rollback via SCRAPER_ENGINE_<COMPANY>=legacy', () => {
    assert.equal(resolveEngine('hapoalim', 'new', { SCRAPER_ENGINE_HAPOALIM: 'legacy' }), 'legacy');
    assert.equal(resolveEngine('mizrahi', 'legacy', { SCRAPER_ENGINE_MIZRAHI: 'new' }), 'new');
    assert.equal(resolveEngine('hapoalim', 'new', { SCRAPER_ENGINE_HAPOALIM: '  LEGACY ' }), 'legacy');
  });

  it('ignores invalid values and falls back to default', () => {
    assert.equal(resolveEngine('hapoalim', 'new', { SCRAPER_ENGINE_HAPOALIM: 'invalid' }), 'new');
  });
});

describe('redactSecrets', () => {
  it('masks known secrets, long opaque tokens, and 6+ digit numbers', () => {
    const token = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_very_long_opaque_token_12345';
    const msg = `Auth failed for 12-656-530464 pass=SecretPassword99 tok=${token}`;
    const redacted = redactSecrets(msg, ['SecretPassword99', token]);
    assert.ok(!redacted.includes('SecretPassword99'));
    assert.ok(!redacted.includes(token));
    assert.ok(!redacted.includes('530464'));
    assert.ok(redacted.includes('…0464'));
    assert.ok(redacted.includes('[REDACTED]'));
  });

  it('masks unknown 40+ char tokens even when not in secrets list', () => {
    const raw = 'Error with header abcdefghijklmnopqrstuvwxyz0123456789ABCD_EF';
    const redacted = redactSecrets(raw, []);
    assert.ok(!redacted.includes('abcdefghijklmnopqrstuvwxyz'));
    assert.ok(redacted.includes('[REDACTED_TOKEN]'));
  });
});

describe('scrapeProfileWithNewEngine', () => {
  it('reads persistentOtpToken, scrapes, and writes refreshed token when changed', async () => {
    const oldToken = 'old_token_' + 'a'.repeat(40);
    const newToken = 'new_token_' + 'b'.repeat(40);
    const writes = [];
    let receivedCreds = null;

    const res = await scrapeProfileWithNewEngine(HAPOALIM_PROFILE, new Date('2026-12-01'), {
      readSecretFn: async () => oldToken,
      writeSecretFn: async (name, val) => { writes.push({ name, val }); },
      createScraperFn: () => ({
        scrape: async (creds) => {
          receivedCreds = creds;
          return {
            success: true,
            persistentOtpToken: newToken,
            accounts: [{ accountNumber: '12-656-530464', balance: 6942.71, txns: [] }],
          };
        },
      }),
    });

    assert.equal(res.success, true);
    assert.equal(res.tokenRefreshed, true);
    assert.equal(receivedCreds.otpLongTermToken, oldToken);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].val, newToken);
  });

  it('does not write secret version when token is unchanged', async () => {
    const sameToken = 'same_token_' + 'c'.repeat(40);
    const writes = [];

    const res = await scrapeProfileWithNewEngine(HAPOALIM_PROFILE, new Date('2026-12-01'), {
      readSecretFn: async () => sameToken,
      writeSecretFn: async (name, val) => { writes.push({ name, val }); },
      createScraperFn: () => ({
        scrape: async () => ({
          success: true,
          persistentOtpToken: sameToken,
          accounts: [{ accountNumber: '12-656-530464', balance: 100, txns: [] }],
        }),
      }),
    });

    assert.equal(res.success, true);
    assert.equal(res.tokenRefreshed, false);
    assert.equal(writes.length, 0);
  });

  it('does not fail scrape if writing refreshed token fails', async () => {
    const res = await scrapeProfileWithNewEngine(HAPOALIM_PROFILE, new Date('2026-12-01'), {
      readSecretFn: async () => 'old_token_' + 'd'.repeat(40),
      writeSecretFn: async () => { throw new Error('PERMISSION_DENIED'); },
      createScraperFn: () => ({
        scrape: async () => ({
          success: true,
          persistentOtpToken: 'new_token_' + 'e'.repeat(40),
          accounts: [{ accountNumber: '12-656-530464', balance: 500, txns: [] }],
        }),
      }),
    });
    assert.equal(res.success, true);
    assert.equal(res.tokenRefreshed, false);
  });

  it('returns MISSING_TOKEN failure when Secret Manager has no token', async () => {
    const res = await scrapeProfileWithNewEngine(HAPOALIM_PROFILE, new Date('2026-12-01'), {
      readSecretFn: async () => null,
    });
    assert.equal(res.success, false);
    assert.equal(res.errorType, 'MISSING_TOKEN');
  });
});

describe('scrapeProfile automatic fallback and engine logging', () => {
  it('uses new engine and skips legacy on success', async () => {
    let legacyCalled = false;
    const { result, engineInfo } = await scrapeProfile(HAPOALIM_PROFILE, new Date('2026-12-01'), {
      newEngineFn: async () => ({
        success: true,
        tokenRefreshed: true,
        accounts: [{ accountNumber: '12-656-530464', balance: 1000, txns: [] }],
      }),
      legacyEngineFn: async () => { legacyCalled = true; return { success: true, accounts: [] }; },
    });
    assert.equal(result.success, true);
    assert.equal(legacyCalled, false);
    assert.equal(engineInfo.configured, 'new');
    assert.equal(engineInfo.used, 'new');
    assert.equal(engineInfo.fallback, false);
    assert.equal(engineInfo.tokenRefreshed, true);
  });

  it('falls back to legacy in the same run when new engine fails and redacts secrets', async () => {
    let legacyCalled = false;
    const { result, engineInfo } = await scrapeProfile(HAPOALIM_PROFILE, new Date('2026-12-01'), {
      newEngineFn: async () => ({
        success: false,
        errorType: 'GENERIC',
        errorMessage: 'OTP requested for SecretPassword99 on 530464',
      }),
      legacyEngineFn: async () => {
        legacyCalled = true;
        return { success: true, accounts: [{ accountNumber: '12-656-530464', balance: 1000, txns: [] }] };
      },
    });
    assert.equal(result.success, true);
    assert.equal(legacyCalled, true);
    assert.equal(engineInfo.configured, 'new');
    assert.equal(engineInfo.used, 'legacy');
    assert.equal(engineInfo.fallback, true);
    assert.ok(!engineInfo.fallbackReason.includes('SecretPassword99'));
    assert.ok(!engineInfo.fallbackReason.includes('530464'));
  });

  it('falls back to legacy when new engine throws', async () => {
    let legacyCalled = false;
    const { result, engineInfo } = await scrapeProfile(HAPOALIM_PROFILE, new Date('2026-12-01'), {
      newEngineFn: async () => { throw new Error('network timeout'); },
      legacyEngineFn: async () => {
        legacyCalled = true;
        return { success: true, accounts: [{ accountNumber: '12-656-530464', balance: 200, txns: [] }] };
      },
    });
    assert.equal(result.success, true);
    assert.equal(legacyCalled, true);
    assert.equal(engineInfo.fallback, true);
    assert.equal(engineInfo.used, 'legacy');
    assert.match(engineInfo.fallbackReason, /THROWN — network timeout/);
  });

  it('scrapeAll records per-profile engines and filters Hapoalim txns identically', async () => {
    const out = await scrapeAll(new Date('2026-12-01'), {
      profiles: [HAPOALIM_PROFILE, MIZRAHI_PROFILE],
      deps: {
        newEngineFn: async () => ({
          success: true,
          tokenRefreshed: false,
          accounts: [{
            accountNumber: '12-656-530464',
            balance: 6942.71,
            txns: [
              { date: '2026-12-29T22:00:00.000Z', processedDate: '2026-12-29T22:00:00.000Z', chargedAmount: -35, originalAmount: -35, originalCurrency: 'ILS', description: 'דירקט', status: 'pending', type: 'normal', identifier: 46 },
              { date: '2026-12-29T22:00:00.000Z', processedDate: '2026-12-29T22:00:00.000Z', chargedAmount: 500, originalAmount: 500, originalCurrency: 'ILS', description: 'זיכוי מ', status: 'completed', type: 'normal', identifier: 99 },
            ],
          }],
        }),
        legacyEngineFn: async () => ({
          success: true,
          accounts: [{ accountNumber: '577-345926', balance: 127.39, txns: [] }],
        }),
      },
    });
    assert.equal(out.errors.length, 0);
    assert.equal(out.results.length, 2);
    assert.equal(out.results[0].txns.length, 1);
    assert.equal(out.results[0].txns[0].description, 'דירקט');
    assert.equal(out.engines['yaakov/hapoalim'].used, 'new');
    assert.equal(out.engines['yaakov-mizrahi/mizrahi'].used, 'legacy');
  });
});

describe('Hapoalim ID mapping compatibility (new engine vs legacy)', () => {
  it('produces identical completed and pending IDs as legacy scraper', () => {
    const legacyCompleted = {
      date: '2026-11-30T22:00:00.000Z',
      processedDate: '2026-11-30T22:00:00.000Z',
      identifier: 915513,
      chargedAmount: -1140,
      originalAmount: -1140,
      originalCurrency: 'ILS',
      status: 'completed',
      type: 'normal',
      description: 'הוראת-קבע',
    };
    const newCompleted = normalizeNewEngineAccount({
      accountNumber: '12-656-530464',
      balance: 6942.71,
      txns: [{ ...legacyCompleted }],
    }).txns[0];

    assert.equal(
      makeTxnId(newCompleted, '12-656-530464', 'yaakov', 0),
      makeTxnId(legacyCompleted, '12-656-530464', 'yaakov', 0),
    );
    assert.equal(makeTxnId(newCompleted, '12-656-530464', 'yaakov', 0), '0799b09aec6bfb93');

    const newPending = normalizeNewEngineAccount({
      accountNumber: '12-656-530464',
      balance: 6942.71,
      txns: [{
        date: '2026-12-29T22:00:00.000Z',
        chargedAmount: -35,
        description: 'דירקט',
        status: 'pending',
        identifier: 46,
      }],
    }).txns[0];
    assert.equal(newPending.processedDate, '2026-12-29T22:00:00.000Z');
    assert.equal(newPending.originalCurrency, 'ILS');
    assert.equal(
      makePendingId(newPending, '12-656-530464', 'yaakov', 0),
      makePendingId({ date: '2026-12-29T22:00:00.000Z', description: 'דירקט', chargedAmount: -35 }, '12-656-530464', 'yaakov', 0),
    );
  });
});
