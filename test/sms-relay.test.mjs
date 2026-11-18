import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractOtp, isHapoalimSender, isHapoalimMessage, tokenMatches } from '../src/sms-relay.mjs';

describe('isHapoalimSender', () => {
  test('accepts Hapoalim sender ids', () => {
    for (const s of ['BHapoalim', 'Hapoalim', 'bhapoalim', 'הפועלים', 'Bank Poalim']) assert.ok(isHapoalimSender(s), s);
  });
  test('rejects others', () => {
    for (const s of ['Leumi', '+972501234567', '', null, undefined, 42]) assert.ok(!isHapoalimSender(s), String(s));
  });
});

const POALIM_SAMPLE = '♦️ שלום יעקב ישעיהו,\nקוד האימות לביצוע כניסה לחשבונך ממכשיר לא מוכר מופיע בסוף ההודעה.\nחשוב שלא להעביר אותו לאף אחד אחר, גם לא למי שמציג את עצמו כנציג הבנק.\nקוד האימות הוא: 74660\n@login.bankhapoalim.co.il #74660';

describe('isHapoalimMessage', () => {
  test('accepts web UI sender names', () => {
    for (const s of ['BHapoalim', 'בנק הפועלים', 'Hapoalim']) assert.ok(isHapoalimMessage(s, 'x'), s);
  });
  test('accepts any sender when text has the bank domain', () => {
    assert.ok(isHapoalimMessage('Unknown', POALIM_SAMPLE));
    assert.ok(isHapoalimMessage(undefined, POALIM_SAMPLE));
  });
  test('rejects others', () => {
    assert.ok(!isHapoalimMessage('Leumi', 'code 123456'));
    assert.ok(!isHapoalimMessage('Leumi', '@login.leumi.co.il #123456'));
  });
});

describe('extractOtp', () => {
  test('real Poalim SMS -> 5-digit code', () => {
    assert.equal(extractOtp(POALIM_SAMPLE), '74660');
  });
  test('WebOTP suffix beats a 6-digit run', () => {
    assert.equal(extractOtp('ref 123456\n@login.bankhapoalim.co.il #74660'), '74660');
  });
  test('Hebrew label beats a 6-digit run', () => {
    assert.equal(extractOtp('אסמכתא 123456 קוד האימות הוא: 74660'), '74660');
  });
  test('finds a 6-digit code', () => {
    assert.equal(extractOtp('קוד האימות שלך לבנק הפועלים: 123456'), '123456');
    assert.equal(extractOtp('Your code is 987654. Do not share.'), '987654');
  });
  test('prefers 6 digits over other runs', () => {
    assert.equal(extractOtp('Ref 4521 code 123456'), '123456');
  });
  test('falls back to a 4-8 digit run', () => {
    assert.equal(extractOtp('code 4821'), '4821');
  });
  test('null when none', () => {
    assert.equal(extractOtp('hello'), null);
    assert.equal(extractOtp(undefined), null);
    assert.equal(extractOtp('12 and 123456789012'), null);
  });
});

describe('tokenMatches', () => {
  test('exact match only', () => {
    assert.ok(tokenMatches('abc', 'abc'));
    assert.ok(!tokenMatches('abd', 'abc'));
    assert.ok(!tokenMatches('', 'abc'));
    assert.ok(!tokenMatches('abc', undefined));
    assert.ok(!tokenMatches('', ''));
  });
});
