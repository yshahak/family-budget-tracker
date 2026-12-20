import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { classifySeverity, getBucketKind } from '../src/severity.mjs';

describe('classifySeverity — spec examples (Dec 2026)', () => {
  test('בריאות 190%, over ₪1,190 -> red', () => {
    const res = classifySeverity({ spent: 2512, budget: 1322, kind: getBucketKind('בריאות') });
    assert.equal(res.level, 'red');
    assert.equal(res.emoji, '🔴');
  });

  test('חופשות 187%, over ₪869 -> red', () => {
    const res = classifySeverity({ spent: 1869, budget: 1000, kind: getBucketKind('חופשות') });
    assert.equal(res.level, 'red');
  });

  test('חסכונות 102%, over ₪151 -> neutral', () => {
    const res = classifySeverity({ spent: 7701, budget: 7550, kind: getBucketKind('חסכונות') });
    assert.equal(res.level, 'neutral');
    assert.equal(res.emoji, '🔵');
  });

  test('חשבונות 99%, remaining ₪31 (fixed) -> green', () => {
    const res = classifySeverity({ spent: 3069, budget: 3100, kind: getBucketKind('חשבונות') });
    assert.equal(res.level, 'green');
    assert.equal(res.emoji, '🟢');
  });

  test('הלוואות 94% (fixed) -> green', () => {
    const res = classifySeverity({ spent: 6662, budget: 7087, kind: getBucketKind('הלוואות') });
    assert.equal(res.level, 'green');
    assert.equal(res.emoji, '🟢');
  });
});

describe('classifySeverity — proportionality & boundary cases', () => {
  test('small overrun at high % (₪20 over ₪100 = 20% over, over <= 100) -> yellow', () => {
    const res = classifySeverity({ spent: 120, budget: 100, kind: 'variable' });
    assert.equal(res.level, 'yellow');
  });

  test('tiny overrun on large budget (₪20 over ₪7,000) -> yellow', () => {
    const res = classifySeverity({ spent: 7020, budget: 7000, kind: 'variable' });
    assert.equal(res.level, 'yellow');
  });

  test('large overrun at low % (₪600 over ₪15,000 = 4% over, over > 500) -> orange', () => {
    const res = classifySeverity({ spent: 15600, budget: 15000, kind: 'variable' });
    assert.equal(res.level, 'orange');
  });

  test('very large overrun at low % (₪1,100 over ₪30,000 = 3.67% over, over >= 1000) -> red', () => {
    const res = classifySeverity({ spent: 31100, budget: 30000, kind: 'variable' });
    assert.equal(res.level, 'red');
  });

  test('moderate overrun (₪150 over ₪1,500 = 10% over) -> orange', () => {
    const res = classifySeverity({ spent: 1650, budget: 1500, kind: 'variable' });
    assert.equal(res.level, 'orange');
  });

  test('severe overrun (₪350 over ₪1,500 = 23.3% over) -> red', () => {
    const res = classifySeverity({ spent: 1850, budget: 1500, kind: 'variable' });
    assert.equal(res.level, 'red');
  });

  test('fixed at 99% within budget -> green; fixed with small overrun -> yellow', () => {
    assert.equal(classifySeverity({ spent: 990, budget: 1000, kind: 'fixed' }).level, 'green');
    assert.equal(classifySeverity({ spent: 1020, budget: 1000, kind: 'fixed' }).level, 'yellow');
  });

  test('variable 84% -> green, 85% -> yellow', () => {
    assert.equal(classifySeverity({ spent: 840, budget: 1000, kind: 'variable' }).level, 'green');
    assert.equal(classifySeverity({ spent: 850, budget: 1000, kind: 'variable' }).level, 'yellow');
  });

  test('getBucketKind supports BUCKET_KINDS_JSON override', () => {
    const env = { BUCKET_KINDS_JSON: JSON.stringify({ 'בידור': 'variable', 'אוכל': 'fixed' }) };
    assert.equal(getBucketKind('בידור', { env }), 'variable');
    assert.equal(getBucketKind('אוכל', { env }), 'fixed');
    assert.equal(getBucketKind('חסכונות', { env }), 'savings');
  });
});
