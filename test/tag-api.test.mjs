import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mountBudgetApi } from '../src/budget-api.mjs';
import {
  mountTagApi, isTaggableDescription, allowedCategories, createRateLimiter, loadWriteTokens,
} from '../src/tag-api.mjs';

// In-memory Firestore stand-in supporting get/update/set and runTransaction.
function fakeDb(initial) {
  const store = structuredClone(initial);
  const audits = [];
  let auto = 0;
  const col = name => (store[name] ??= {});
  const docRef = (name, id) => ({
    id,
    async get() {
      const data = col(name)[id];
      return { exists: data !== undefined, id, data: () => (data === undefined ? undefined : structuredClone(data)) };
    },
    async update(patch) {
      if (col(name)[id] === undefined) throw new Error('missing');
      Object.assign(col(name)[id], structuredClone(patch));
    },
  });
  return {
    store,
    audits,
    collection(name) {
      return {
        doc(id) { return docRef(name, id ?? ('auto' + (++auto))); },
        async get() {
          if (name === 'tag_audit') return { docs: audits.map((a, i) => ({ id: 'a' + i, data: () => a })) };
          return { docs: Object.entries(col(name)).map(([id, data]) => ({ id, data: () => structuredClone(data) })) };
        },
      };
    },
    async runTransaction(fn) {
      const pending = [];
      const tx = {
        get: ref => ref.get(),
        update: (ref, patch) => pending.push(() => ref.update(patch)),
        set: (ref, data) => pending.push(async () => { audits.push(structuredClone(data)); }),
      };
      const result = await fn(tx);
      for (const p of pending) await p();
      return result;
    },
  };
}

const initial = () => ({
  budget_transactions: {
    beh: { description: 'בהצדעה', chargedAmount: -115, date: '2026-12-11T10:00:00.000Z', category: 'קניות אונליין', categorySource: 'rule', memo: 'x' },
    behcard: { description: 'כרטיס נטען בהצדעה', chargedAmount: -375, date: '2026-12-11T10:00:00.000Z', category: 'אחר', categorySource: 'rule' },
    bit: { description: 'העברה בBIT', chargedAmount: -200, date: '2026-12-11T10:00:00.000Z', category: 'פייבוקס/ביט', categorySource: 'rule' },
    bit2: { description: 'העברה ב BIT בנה"פ', chargedAmount: -75, date: '2026-12-18T10:00:00.000Z', category: 'פייבוקס/ביט', categorySource: 'gemini' },
    bit3: { description: 'BIT', chargedAmount: -30, date: '2026-12-11T10:00:00.000Z', category: 'אחר', categorySource: 'rule' },
    paybox: { description: 'PAYBOX                 TEL AVIV      IL', chargedAmount: -300, date: '2026-12-11T10:00:00.000Z', category: 'פייבוקס/ביט', categorySource: 'rule' },
    manual: { description: 'בהצדעה', chargedAmount: -113, date: '2026-12-11T10:00:00.000Z', category: 'נסיעות', categorySource: 'manual' },
    ins: { description: 'ליברה ביטוח חובה', chargedAmount: -100, date: '2026-12-11T10:00:00.000Z', category: 'תחבורה', categorySource: 'rule' },
    bituach: { description: 'המוסד לביטוח לאומי מוקד ט', chargedAmount: -100, date: '2026-12-11T10:00:00.000Z', category: 'חשבונות', categorySource: 'rule' },
    movit: { description: 'מ.התחבורה-פנגו מוביט', chargedAmount: -48, date: '2026-12-11T10:00:00.000Z', category: 'תחבורה', categorySource: 'rule' },
    super: { description: 'שופרסל', chargedAmount: -120, date: '2026-12-11T10:00:00.000Z', category: 'קניות לבית', categorySource: 'rule' },
  },
});

let db, server, base, clock;
before(async () => {
  db = fakeDb(initial());
  clock = { t: Date.now() };
  const app = express();
  app.use(express.json());
  mountBudgetApi(app, db);
  mountTagApi(app, db, { limiter: createRateLimiter({ now: () => clock.t }) });
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => server.close());
beforeEach(() => {
  process.env.BUDGET_READ_TOKEN = 'budget-secret';
  process.env.SMS_RELAY_TOKEN = 'relay-secret';
  process.env.SMS_READ_TOKEN = 'sms-read-secret';
  process.env.TAG_WRITE_TOKENS = JSON.stringify({ 'tagger-timi': 'write-secret-timi', 'tagger-other': 'write-secret-other' });
});

const BODY = { category: 'מסעדות', tagNote: 'בהצדעה: ארוחה', tagSource: 'order-email' };

async function patch(id, body = BODY, token = 'write-secret-timi') {
  const headers = { 'content-type': 'application/json' };
  if (token !== null) headers.authorization = 'Bearer ' + token;
  const res = await fetch(base + '/api/transactions/' + encodeURIComponent(id) + '/tag', {
    method: 'PATCH', headers, body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
const txn = id => db.store.budget_transactions[id];

describe('allowlist', () => {
  test('matches real בהצדעה / Bit / PayBox descriptions', () => {
    for (const d of ['בהצדעה', 'כרטיס נטען בהצדעה', 'BIT', 'העברה בBIT', 'העברה ב BIT בנה"פ', 'PAYBOX', 'PAYBOX                 TEL AVIV      IL', 'פייבוקס', 'bit']) {
      assert.equal(isTaggableDescription(d), true, d);
    }
  });
  test('does not match ביטוח, מוביט, bit.ly or unrelated merchants', () => {
    for (const d of ['המוסד לביטוח לאומי מוקד ט', 'טפחות ס.ביטוח-', 'כלל ביטוח חובה', 'ליברה ביטוח חובה', 'ליברה עסקות ביטוח', 'סוכני ביטוח בחינות', 'מ.התחבורה-פנגו מוביט', 'ביטול עסקה', 'bit.ly/abc', 'BITCOIN', 'PAYPAL *CHORDIFY', 'VENPAY IVS', 'שופרסל', '']) {
      assert.equal(isTaggableDescription(d), false, d);
    }
    assert.equal(isTaggableDescription(undefined), false);
  });
});

describe('categories', () => {
  test('leaf transaction categories allowed; bucket-only names rejected', () => {
    const c = allowedCategories();
    for (const x of ['קניות לבית', 'קניות אונליין', 'נסיעות', 'פייבוקס/ביט', 'אחר', 'מסעדות']) assert.ok(c.has(x), x);
    for (const x of ['אוכל', 'שונות', 'חופשות', 'פייבוקס_ביט', 'התעלם']) assert.ok(!c.has(x), x);
  });
});

describe('auth', () => {
  test('no token -> 401', async () => {
    assert.equal((await patch('beh', BODY, null)).status, 401);
  });
  test('read token -> 401', async () => {
    assert.equal((await patch('beh', BODY, 'budget-secret')).status, 401);
    assert.equal((await patch('beh', BODY, 'relay-secret')).status, 401);
  });
  test('wrong token -> 401, nothing written', async () => {
    const before = structuredClone(txn('beh'));
    assert.equal((await patch('beh', BODY, 'nope')).status, 401);
    assert.deepEqual(txn('beh'), before);
  });
  test('write token equal to read token is refused', async () => {
    process.env.TAG_WRITE_TOKENS = JSON.stringify({ 'tagger-timi': 'budget-secret' });
    assert.equal(loadWriteTokens(process.env).length, 0);
    assert.equal((await patch('beh', BODY, 'budget-secret')).status, 503);
  });
  test('write token cannot read GET endpoints', async () => {
    const r = await fetch(base + '/api/transactions?days=30', { headers: { authorization: 'Bearer write-secret-timi' } });
    assert.equal(r.status, 401);
  });
  test('not configured -> 503', async () => {
    delete process.env.TAG_WRITE_TOKENS;
    assert.equal((await patch('beh')).status, 503);
  });
});

describe('validation and guards', () => {
  test('missing doc -> 404', async () => {
    assert.equal((await patch('does-not-exist')).status, 404);
  });
  test('non-allowlisted description -> 403, no mutation', async () => {
    for (const id of ['super', 'ins', 'bituach', 'movit']) {
      const before = structuredClone(txn(id));
      const n = db.audits.length;
      assert.equal((await patch(id)).status, 403, id);
      assert.deepEqual(txn(id), before);
      assert.equal(db.audits.length, n);
    }
  });
  test('forbidden field -> 400', async () => {
    for (const k of ['chargedAmount', 'date', 'description', 'memo', 'ignored', 'splits', 'categorySource', 'agent']) {
      const before = structuredClone(txn('beh'));
      const r = await patch('beh', { ...BODY, [k]: 1 });
      assert.equal(r.status, 400, k);
      assert.deepEqual(txn('beh'), before);
    }
  });
  test('unknown category -> 400', async () => {
    assert.equal((await patch('beh', { ...BODY, category: 'לא קיים' })).status, 400);
    assert.equal((await patch('beh', { ...BODY, category: 'אוכל' })).status, 400);
    assert.equal((await patch('beh', { ...BODY, category: 5 })).status, 400);
  });
  test('bad tagSource / tagNote / force -> 400', async () => {
    assert.equal((await patch('beh', { ...BODY, tagSource: 'timi' })).status, 400);
    assert.equal((await patch('beh', { ...BODY, tagNote: 'x'.repeat(201) })).status, 400);
    assert.equal((await patch('beh', { ...BODY, tagNote: '   ' })).status, 400);
    assert.equal((await patch('beh', { ...BODY, force: 'yes' })).status, 400);
    const { tagNote, ...missing } = BODY;
    assert.equal((await patch('beh', missing)).status, 400);
  });
  test('bad body on missing doc still 400 before 404', async () => {
    assert.equal((await patch('nope', { ...BODY, chargedAmount: 1 })).status, 400);
  });
});

describe('successful tagging', () => {
  test('valid PATCH updates only tag fields, audits with agent, GET returns new fields', async () => {
    const before = structuredClone(txn('beh'));
    const n = db.audits.length;
    const r = await patch('beh');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, docId: 'beh', category: 'מסעדות', previousCategory: 'קניות אונליין', changed: true });
    const after = txn('beh');
    assert.equal(after.category, 'מסעדות');
    assert.equal(after.tagNote, BODY.tagNote);
    assert.equal(after.tagSource, 'order-email');
    assert.equal(after.categorySource, 'muse-tag');
    assert.ok(after.taggedAt);
    for (const k of ['chargedAmount', 'date', 'description', 'memo']) assert.equal(after[k], before[k]);
    assert.equal(db.audits.length, n + 1);
    const a = db.audits.at(-1);
    assert.equal(a.docId, 'beh');
    assert.equal(a.previousCategory, 'קניות אונליין');
    assert.equal(a.category, 'מסעדות');
    assert.equal(a.agent, 'tagger-timi');
    assert.equal(a.forced, false);
    assert.ok(a.timestamp);

    const g = await (await fetch(base + '/api/transactions?days=365&includeIgnored=true', { headers: { authorization: 'Bearer budget-secret' } })).json();
    const row = g.transactions.find(t => t.docId === 'beh');
    assert.equal(row.tagNote, BODY.tagNote);
    assert.equal(row.tagSource, 'order-email');
    assert.equal(typeof row.taggedAt, 'string');
  });

  test('Bit and PayBox descriptions can be tagged; agent comes from token', async () => {
    for (const id of ['bit', 'bit2', 'bit3', 'paybox', 'behcard']) {
      const r = await patch(id, { category: 'מתנות' in {} ? '' : 'ביגוד', tagNote: 'מתנה', tagSource: 'spouse-answer' }, 'write-secret-other');
      assert.equal(r.status, 200, id);
      assert.equal(r.json.changed, true);
    }
    assert.equal(db.audits.at(-1).agent, 'tagger-other');
  });

  test('identical repeat -> changed false, no extra audit', async () => {
    const n = db.audits.length;
    const taggedAt = txn('beh').taggedAt;
    const r = await patch('beh');
    assert.equal(r.status, 200);
    assert.equal(r.json.changed, false);
    assert.equal(db.audits.length, n);
    assert.equal(txn('beh').taggedAt, taggedAt);
  });

  test('manual category: 409 without force, updated with force', async () => {
    const before = structuredClone(txn('manual'));
    const n = db.audits.length;
    const r = await patch('manual', { category: 'בידור', tagNote: 'הופעה', tagSource: 'owner-chat' });
    assert.equal(r.status, 409);
    assert.deepEqual(txn('manual'), before);
    assert.equal(db.audits.length, n);
    const f = await patch('manual', { category: 'בידור', tagNote: 'הופעה', tagSource: 'owner-chat', force: true });
    assert.equal(f.status, 200);
    assert.equal(f.json.changed, true);
    assert.equal(txn('manual').category, 'בידור');
    assert.equal(txn('manual').categorySource, 'muse-tag');
    assert.equal(db.audits.length, n + 1);
    assert.equal(db.audits.at(-1).forced, true);
  });

  test('no delete route for tag_audit', async () => {
    const r = await fetch(base + '/api/tag_audit', { method: 'DELETE', headers: { authorization: 'Bearer write-secret-timi' } });
    assert.notEqual(r.status, 200);
  });
});

describe('rate limit', () => {
  test('more than 30 writes per hour per agent -> 429; no-op still 200', async () => {
    // fresh limiter window far in the future
    clock.t += 2 * 60 * 60 * 1000;
    let writes = 0;
    for (let i = 0; i < 30; i++) {
      const r = await patch('bit', { category: 'אחר', tagNote: 'n' + i, tagSource: 'owner-chat' });
      assert.equal(r.status, 200, 'write ' + i);
      writes++;
    }
    assert.equal(writes, 30);
    const over = await patch('bit', { category: 'אחר', tagNote: 'n-over', tagSource: 'owner-chat' });
    assert.equal(over.status, 429);
    assert.equal(txn('bit').tagNote, 'n29');
    const noop = await patch('bit', { category: 'אחר', tagNote: 'n29', tagSource: 'owner-chat' });
    assert.equal(noop.status, 200);
    assert.equal(noop.json.changed, false);
    // other agent unaffected
    const other = await patch('behcard', { category: 'אחר', tagNote: 'other', tagSource: 'owner-chat' }, 'write-secret-other');
    assert.equal(other.status, 200);
    // window passes
    clock.t += 61 * 60 * 1000;
    const later = await patch('bit', { category: 'אחר', tagNote: 'later', tagSource: 'owner-chat' });
    assert.equal(later.status, 200);
  });
});
