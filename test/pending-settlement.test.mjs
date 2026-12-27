import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  makeTxnId, makePendingId, filterNewWithDb, purgeStalePending, carryPurgedDecisions, userDecisionsFrom,
} from '../src/dedup.mjs';

const ACC = '12-000-000001';
const OWNER = 'yaakov';

// In-memory Firestore stand-in with doc get/update/delete/set and chained where().
function makeDb(docs = {}) {
  const store = new Map(Object.entries(structuredClone(docs)));
  const ref = (id) => ({
    id,
    async get() {
      const data = store.get(id);
      return { exists: data !== undefined, id, data: () => data };
    },
    async update(fields) {
      if (!store.has(id)) throw new Error('missing ' + id);
      store.set(id, { ...store.get(id), ...fields });
    },
    async delete() { store.delete(id); },
    async set(data) { store.set(id, data); },
  });
  return {
    _store: store,
    collection() {
      return {
        doc: ref,
        where(field, op, value) {
          const filters = [[field, value]];
          const q = {
            where(f, _op, v) { filters.push([f, v]); return q; },
            async get() {
              const out = [];
              for (const [id, data] of store) {
                if (filters.every(([f, v]) => data?.[f] === v)) out.push({ id, data: () => store.get(id), ref: ref(id) });
              }
              return { docs: out };
            },
          };
          return q;
        },
      };
    },
  };
}

const pendingOrder = {
  date: '2026-12-22T22:00:00.000Z', // 23/12
  description: 'ני"ע-קניה',
  chargedAmount: -25005.45,
  identifier: 5117700,
  accountNumber: ACC,
  owner: OWNER,
  status: 'pending',
  category: 'חסכונות',
  categorySource: 'rule',
  telegramMessageId: 3090,
  ignored: true,
  createdAt: new Date('2026-12-24T08:09:04Z'),
};
const completedOrder = {
  date: '2026-12-23T22:00:00.000Z', // 24/12
  description: 'ני"ע-קניה',
  chargedAmount: -25005.45,
  identifier: 5117700,
  status: 'completed',
};
const pendingId = makeTxnId(pendingOrder, ACC, OWNER);
const completedId = makeTxnId(completedOrder, ACC, OWNER);

describe('pending → completed keeps user decisions', () => {
  test('incident: pending 23/12 marked ignored settles 24/12 → carried to new doc, no duplicate notification', async () => {
    // Same hash inputs as the real docs, with the real account: pending 8acfb8514ff7fbb2, completed 10477374515e5ec5.
    assert.notEqual(pendingId, completedId);
    const db = makeDb({ [pendingId]: pendingOrder });
    const { newTxns, pendingResolved } = await filterNewWithDb([completedOrder], ACC, OWNER, db);
    assert.equal(newTxns.length, 1);
    assert.equal(newTxns[0]._id, completedId);
    assert.equal(newTxns[0]._carried.ignored, true);
    assert.equal(newTxns[0]._carried.telegramMessageId, 3090);
    assert.equal(newTxns[0]._suppressNotify, true);
    assert.equal(newTxns[0]._carriedFrom, pendingId);
    assert.equal(pendingResolved, 1);
    assert.equal(db._store.has(pendingId), false);
  });

  test('explicit ignored:false is preserved', async () => {
    const db = makeDb({ [pendingId]: { ...pendingOrder, ignored: false } });
    const { newTxns } = await filterNewWithDb([completedOrder], ACC, OWNER, db);
    assert.equal(Object.prototype.hasOwnProperty.call(newTxns[0]._carried, 'ignored'), true);
    assert.equal(newTxns[0]._carried.ignored, false);
    assert.equal(newTxns[0]._suppressNotify, true); // already announced in Telegram
  });

  test('manual category, splits and tagging fields are preserved', async () => {
    const db = makeDb({
      [pendingId]: {
        ...pendingOrder, ignored: undefined,
        category: 'חינוך', categorySource: 'manual',
        splits: [{ category: 'חינוך', amount: 25005.45 }], splitsSource: 'manual',
      },
    });
    const { newTxns } = await filterNewWithDb([completedOrder], ACC, OWNER, db);
    const c = newTxns[0]._carried;
    assert.equal(c.category, 'חינוך');
    assert.equal(c.categorySource, 'manual');
    assert.deepEqual(c.splits, [{ category: 'חינוך', amount: 25005.45 }]);
    assert.equal(c.splitsSource, 'manual');

    const db2 = makeDb({
      [pendingId]: {
        ...pendingOrder, ignored: undefined,
        category: 'קניות לבית', categorySource: 'muse-tag',
        tagNote: 'note', tagSource: 'order-email', taggedAt: 'T',
      },
    });
    const r2 = await filterNewWithDb([completedOrder], ACC, OWNER, db2);
    const c2 = r2.newTxns[0]._carried;
    assert.equal(c2.categorySource, 'muse-tag');
    assert.equal(c2.category, 'קניות לבית');
    assert.equal(c2.tagNote, 'note');
    assert.equal(c2.tagSource, 'order-email');
    assert.equal(c2.taggedAt, 'T');
  });

  test('rule category is not carried as a user decision', () => {
    const d = userDecisionsFrom({ category: 'חסכונות', categorySource: 'rule' });
    assert.equal(d.categorySource, undefined);
  });

  test('pending with identifier, same date: completed id equals pending id → flipped in place, decisions untouched', async () => {
    const same = { ...completedOrder, date: pendingOrder.date };
    const id = makeTxnId(same, ACC, OWNER);
    assert.equal(id, pendingId);
    const db = makeDb({ [pendingId]: pendingOrder });
    const { newTxns, pendingResolved } = await filterNewWithDb([same], ACC, OWNER, db);
    assert.equal(newTxns.length, 0);
    assert.equal(pendingResolved, 1);
    const d = db._store.get(pendingId);
    assert.equal(d.status, 'completed');
    assert.equal(d.ignored, true);
    assert.equal(d.telegramMessageId, 3090);
  });

  test('pending stored under identifier id, completed without identifier lookup still resolves in place via makeTxnId probe', async () => {
    // pending stored with identifier; completed has same date but the description-based id differs
    const pend = { ...pendingOrder, date: '2026-12-10T22:00:00.000Z' };
    const pid = makeTxnId(pend, ACC, OWNER);
    const done = { ...completedOrder, date: pend.date };
    assert.notEqual(makePendingId(done, ACC, OWNER), pid);
    const db = makeDb({ [pid]: pend });
    const { newTxns } = await filterNewWithDb([done], ACC, OWNER, db);
    assert.equal(newTxns.length, 0);
    assert.equal(db._store.get(pid).status, 'completed');
    assert.equal(db._store.get(pid).ignored, true);
  });

  test('shared identifier 5117700: a different securities purchase is not merged', async () => {
    const other = { ...pendingOrder, chargedAmount: -500.21, description: 'ני"ע-קניה-נט' };
    const oid = makeTxnId(other, ACC, OWNER);
    const db = makeDb({ [oid]: other });
    const { newTxns, pendingResolved } = await filterNewWithDb([completedOrder], ACC, OWNER, db);
    assert.equal(newTxns.length, 1);
    assert.equal(newTxns[0]._carried, undefined);
    assert.equal(pendingResolved, 0);
    assert.equal(db._store.has(oid), true);
    assert.equal(db._store.get(oid).ignored, true);
  });

  test('ambiguous: two identical pending candidates → no merge', async () => {
    const a = makeTxnId(pendingOrder, ACC, OWNER);
    const b = a + '-dup';
    const db = makeDb({ [a]: pendingOrder, [b]: { ...pendingOrder } });
    const { newTxns } = await filterNewWithDb([completedOrder], ACC, OWNER, db);
    assert.equal(newTxns[0]._carried, undefined);
    assert.equal(db._store.size, 2);
  });

  test('pending dated after the completed transaction is not merged', async () => {
    const later = { ...pendingOrder, date: '2026-12-24T22:00:00.000Z' };
    const lid = makeTxnId(later, ACC, OWNER);
    const db = makeDb({ [lid]: later });
    const { newTxns } = await filterNewWithDb([completedOrder], ACC, OWNER, db);
    assert.equal(newTxns[0]._carried, undefined);
    assert.equal(db._store.has(lid), true);
  });

  test('a new pending transaction does not absorb another pending', async () => {
    const db = makeDb({ [pendingId]: pendingOrder });
    const incoming = { ...completedOrder, status: 'pending' };
    const { newTxns } = await filterNewWithDb([incoming], ACC, OWNER, db);
    assert.equal(newTxns.length, 1);
    assert.equal(db._store.has(pendingId), true);
  });

  test('purge path: decisions from a purged pending are carried to the matching new completed txn only', async () => {
    const db = makeDb({ [pendingId]: { ...pendingOrder, createdAt: new Date('2026-12-24T08:09:04Z') } });
    const purged = await purgeStalePending([completedOrder], ACC, OWNER, new Date('2026-11-27'), db);
    assert.equal(purged.length, 1);
    const newTxns = [{ ...completedOrder, _id: completedId }];
    const carried = carryPurgedDecisions(purged, newTxns);
    assert.equal(carried.length, 1);
    assert.equal(newTxns[0]._carried.ignored, true);
    assert.equal(newTxns[0]._suppressNotify, true);

    const other = [{ ...completedOrder, chargedAmount: -100, _id: 'x' }];
    assert.equal(carryPurgedDecisions(purged, other).length, 0);
    assert.equal(other[0]._carried, undefined);
  });
});

describe('securities settlement with a small amount change', () => {
  test('pending -220.79 ignored on 27/10 → completed -220.82 on 28/10 carries ignored', async () => {
    const pend = { ...pendingOrder, date: '2026-10-26T22:00:00.000Z', chargedAmount: -220.79, identifier: 5140918 };
    const pid = makeTxnId(pend, ACC, OWNER);
    const done = { ...completedOrder, date: '2026-10-27T22:00:00.000Z', chargedAmount: -220.82, identifier: 5140918 };
    const db = makeDb({ [pid]: pend });
    const { newTxns } = await filterNewWithDb([done], ACC, OWNER, db);
    assert.equal(newTxns.length, 1);
    assert.equal(newTxns[0]._carried?.ignored, true);
    assert.equal(db._store.has(pid), false);
  });

  test('securities with a large amount difference is not merged', async () => {
    const pend = { ...pendingOrder, date: '2026-10-26T22:00:00.000Z', chargedAmount: -220.79, identifier: 5140918 };
    const pid = makeTxnId(pend, ACC, OWNER);
    const done = { ...completedOrder, date: '2026-10-27T22:00:00.000Z', chargedAmount: -250, identifier: 5140918 };
    const db = makeDb({ [pid]: pend });
    const { newTxns } = await filterNewWithDb([done], ACC, OWNER, db);
    assert.equal(newTxns[0]._carried, undefined);
    assert.equal(db._store.has(pid), true);
  });
});
