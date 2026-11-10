import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractOtp, isHapoalimSender, tokenMatches } from '../src/sms-relay.mjs';

describe('isHapoalimSender', () => {
  test('accepts Hapoalim sender ids', () => {
    for (const s of ['BHapoalim', 'Hapoalim', 'bhapoalim', 'הפועלים', 'Bank Poalim']) assert.ok(isHapoalimSender(s), s);
  });
  test('rejects others', () => {
    for (const s of ['Leumi', '+972501234567', '', null, undefined, 42]) assert.ok(!isHapoalimSender(s), String(s));
  });
});

describe('extractOtp', () => {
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
