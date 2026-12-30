import test from 'node:test';
import assert from 'node:assert/strict';
import { catchUpStartDate } from '../src/pipeline.mjs';

const now = new Date('2026-10-10T20:30:00+03:00');

test('keeps the 30-day lookback when every card login succeeded recently', () => {
  const logs = [
    { createdAt: '2026-12-29T18:00:00+02:00', profiles: ['yaakov/6279', 'yaakov-max/9798', 'ester/4293'] },
  ];
  const start = catchUpStartDate(logs, { now });
  const age = (now - start) / 86400000;
  assert.ok(age >= 29 && age <= 31, 'age ' + age);
});

test('extends the lookback to shortly before a login that has been missing for months', () => {
  const logs = [
    { createdAt: '2026-06-09T12:00:00+03:00', profiles: ['yaakov/6279', 'yaakov/2814'] },
    { createdAt: '2026-09-07T20:00:00+03:00', profiles: ['yaakov-max/9798', 'ester/4293'] },
    { createdAt: '2026-12-29T18:00:00+02:00', profiles: ['yaakov-max/9798', 'ester/4293'] },
  ];
  const start = catchUpStartDate(logs, { now });
  assert.equal(start.toISOString().slice(0, 10), '2026-06-06');
});

test('does not treat a bank-only success as a card login', () => {
  const logs = [
    { createdAt: '2026-12-29T08:30:00+02:00', profiles: ['yaakov/12-656-530464'] },
    { createdAt: '2026-12-28T18:00:00+02:00', profiles: ['yaakov/6279'] },
  ];
  const start = catchUpStartDate(logs, { now });
  const age = (now - start) / 86400000;
  assert.ok(age >= 29 && age <= 31, 'age ' + age);
});
