import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatTxnDate,
  formatAmount,
  formatAccountLast4,
  buildText,
  compactTransactionKeyboard,
  categoryKeyboard,
  suggestCategoriesForTxn,
} from '../src/notifier.mjs';

describe('notifier formatting (DD/MM, memo, last 4 digits, clean amounts)', () => {
  test('formatTxnDate outputs DD/MM in Asia/Jerusalem', () => {
    assert.equal(formatTxnDate('2026-11-30T22:00:00.000Z'), '01/12');
    assert.equal(formatTxnDate('2026-12-20T10:00:00+02:00'), '20/12');
  });

  test('formatAmount omits .00 for whole numbers and keeps decimals when non-zero', () => {
    assert.equal(formatAmount({ chargedAmount: -320, originalCurrency: 'ILS' }), '₪320');
    assert.equal(formatAmount({ chargedAmount: -1250.5, originalCurrency: 'ILS' }), '₪1,250.50');
    assert.equal(formatAmount({ chargedAmount: 42, originalCurrency: 'ILS' }), '+₪42');
    assert.equal(
      formatAmount({ chargedAmount: -320, originalCurrency: 'ILS', installments: { number: 1, total: 24 } }),
      '₪320 (1/24)'
    );
  });

  test('formatAccountLast4 trims bank account numbers to last 4 digits', () => {
    assert.equal(formatAccountLast4('12-656-530464'), '0464');
    assert.equal(formatAccountLast4('9923'), '9923');
  });

  test('buildText includes memo, DD/MM, last 4 digits, and plain-text remaining without emoji bars', () => {
    const txn = {
      description: 'הוראת-קבע',
      memo: 'חברת החשמל לישראל',
      date: '2026-12-19T22:00:00.000Z',
      chargedAmount: -412,
      originalCurrency: 'ILS',
    };
    const text = buildText(
      txn,
      '12-656-530464',
      'yaakov',
      'חשבונות',
      { name: 'חשבונות', spent: 3069, budget: 3100, kind: 'variable' },
      false
    );
    assert.ok(text.includes('📝 חברת החשמל לישראל'));
    assert.ok(text.includes('📅 20/12'));
    assert.ok(text.includes('💳 0464'));
    assert.ok(text.includes('₪412'));
    assert.ok(!text.includes('412.00'));
    assert.ok(text.includes('🟡 נותרו ₪31 בחשבונות (99%)'));
    assert.ok(!/[🟩🟧🟥⬜]/u.test(text));
  });

  test('classified uses compact single-button keyboard; unclassified puts suggestions first', () => {
    const compact = compactTransactionKeyboard('tx1', false);
    assert.equal(compact.inline_keyboard.length, 1);
    assert.equal(compact.inline_keyboard[0][0].callback_data, 'edit_cat|tx1');
    assert.ok(compact.inline_keyboard[0][0].text.includes('שנה קטגוריה'));

    const suggestions = suggestCategoriesForTxn({ description: 'שופרסל דיל' });
    assert.equal(suggestions[0], 'קניות לבית');
    const full = categoryKeyboard('tx2', null, false, null, suggestions);
    assert.equal(full.inline_keyboard[0][0].callback_data, 'cat|tx2|קניות לבית');
    assert.ok(full.inline_keyboard.length > 4);
  });
});
