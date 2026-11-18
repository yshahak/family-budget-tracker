import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractInboxCode, requireReadToken, docIdFor, parseSince } from '../src/sms-inbox.mjs';
import { requireRelayToken } from '../src/sms-relay.mjs';

const POALIM = '♦️ שלום יעקב ישעיהו,\nקוד האימות לביצוע כניסה לחשבונך ממכשיר לא מוכר מופיע בסוף ההודעה.\nחשוב שלא להעביר אותו לאף אחד אחר, גם לא למי שמציג את עצמו כנציג הבנק.\nקוד האימות הוא: 74660\n@login.bankhapoalim.co.il #74660';

describe('extractInboxCode', () => {
  test('verification SMS -> code', () => {
    assert.equal(extractInboxCode(POALIM), '74660');
    assert.equal(extractInboxCode('G-482913 is your Google verification code.'), '482913');
    assert.equal(extractInboxCode('Your Amazon OTP is 123456. Do not share it.'), '123456');
    assert.equal(extractInboxCode('קוד הכניסה שלך לאתר הוא 8841'), '8841');
    assert.equal(extractInboxCode('הסיסמה החד פעמית שלך: 553201'), '553201');
    assert.equal(extractInboxCode('Your PIN: 9921'), '9921');
    assert.equal(extractInboxCode('Wolt passcode 7712 expires in 10 minutes'), '7712');
    assert.equal(extractInboxCode('123456 is your code'), '123456');
    assert.equal(extractInboxCode('Hello!\n@shop.example.com #908172'), '908172');
  });
  test('non-OTP texts -> null', () => {
    assert.equal(extractInboxCode('Your order 123456 has shipped'), null);
    assert.equal(extractInboxCode('נתראה ב-2030?'), null);
    assert.equal(extractInboxCode('verification complete, thanks'), null);
    assert.equal(extractInboxCode('שלום מה קורה'), null);
    assert.equal(extractInboxCode(''), null);
    assert.equal(extractInboxCode(undefined), null);
  });
});

function run(mw, auth) {
  let status = 200, nextCalled = false;
  const res = { status(c) { status = c; return this; }, json() { return this; } };
  mw({ headers: auth ? { authorization: `Bearer ${auth}` } : {} }, res, () => { nextCalled = true; });
  return nextCalled ? 'next' : status;
}

describe('token separation', () => {
  test('write token writes only, read token reads only', () => {
    process.env.SMS_RELAY_TOKEN = 'write-secret';
    process.env.SMS_READ_TOKEN = 'read-secret';
    assert.equal(run(requireRelayToken, 'write-secret'), 'next');
    assert.equal(run(requireRelayToken, 'read-secret'), 401);
    assert.equal(run(requireReadToken, 'read-secret'), 'next');
    assert.equal(run(requireReadToken, 'write-secret'), 401);
    assert.equal(run(requireReadToken, ''), 401);
  });
  test('read endpoint is closed if read token unset or equal to the write token', () => {
    process.env.SMS_RELAY_TOKEN = 'same';
    process.env.SMS_READ_TOKEN = 'same';
    assert.equal(run(requireReadToken, 'same'), 401);
    delete process.env.SMS_READ_TOKEN;
    assert.equal(run(requireReadToken, 'same'), 401);
  });
});

describe('helpers', () => {
  test('docIdFor is stable per sender+code', () => {
    assert.equal(docIdFor('Google', '123456'), docIdFor('Google', '123456'));
    assert.notEqual(docIdFor('Google', '123456'), docIdFor('Amazon', '123456'));
  });
  test('parseSince', () => {
    assert.equal(parseSince(undefined), null);
    assert.equal(parseSince('1763460000000').getTime(), 1763460000000);
    assert.equal(parseSince('2026-11-18T10:00:00Z').toISOString(), '2026-11-18T10:00:00.000Z');
    assert.equal(parseSince('garbage'), undefined);
  });
});
