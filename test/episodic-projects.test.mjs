import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { txnAllocations } from '../src/splits.mjs';
import { aggregateBucketSpend, bucketTransactionViews, BUDGET_BUCKETS } from '../src/budget.mjs';
import {
  isProjectOpenForDate,
  aggregateMonthlyEpisodic,
  aggregateProjectTotals,
  formatMonthlyEpisodicLine,
  formatProjectsSummaryMessage,
  checkProjectOverPlanAlerts,
} from '../src/projects.mjs';
import { buildSummaryMessage } from '../src/status.mjs';
import { userDecisionsFrom, carryPurgedDecisions } from '../src/dedup.mjs';
import { mountBudgetApi } from '../src/budget-api.mjs';
import { mountTagApi, createRateLimiter } from '../src/tag-api.mjs';

const NOW = new Date('2026-09-20T12:00:00Z');

describe('episodic allocations and budget exclusion', () => {
  test('whole-tx episodic is excluded from monthly bucket spend and drill-down', () => {
    const txns = [
      { id: 't1', date: '2026-09-15T10:00:00Z', description: 'שופרסל', chargedAmount: -500, category: 'קניות לבית' },
      { id: 't2', date: '2026-09-16T10:00:00Z', description: 'CAMPER2GO', chargedAmount: -3500, category: 'נסיעות', episodic: true, project: 'קרוואנים 2026' },
      { id: 't3', date: '2026-09-17T10:00:00Z', description: 'חופשה רגילה', chargedAmount: -400, category: 'נסיעות' },
    ];
    const buckets = [
      { name: 'אוכל', amount: 6600, categories: ['קניות לבית'] },
      { name: 'חופשות', amount: 1000, categories: ['נסיעות'] },
    ];
    const agg = aggregateBucketSpend(txns, buckets, { now: NOW });
    assert.equal(agg.find(b => b.name === 'אוכל').spent, 500);
    assert.equal(agg.find(b => b.name === 'חופשות').spent, 400);

    const views = bucketTransactionViews(txns, buckets[1], { now: NOW });
    assert.deepEqual(views.map(v => v.id), ['t3']);
  });

  test('mixed charge with per-split project excludes only the episodic split item', () => {
    const mixed = {
      id: 'm1',
      date: '2026-09-13T10:00:00Z',
      description: 'רמי לוי',
      chargedAmount: -1000,
      category: 'קניות לבית',
      splits: [
        { category: 'קניות לבית', amount: 600, label: 'בית שוטף' },
        { category: 'קניות לבית', amount: 400, label: 'אוכל לטיול', project: 'קרוואנים 2026' },
      ],
    };
    const allocs = txnAllocations(mixed);
    assert.equal(allocs.length, 2);
    assert.equal(allocs[0].episodic, false);
    assert.equal(allocs[0].project, null);
    assert.equal(allocs[1].episodic, true);
    assert.equal(allocs[1].project, 'קרוואנים 2026');

    const buckets = [{ name: 'אוכל', amount: 6600, categories: ['קניות לבית'] }];
    const [food] = aggregateBucketSpend([mixed], buckets, { now: NOW });
    assert.equal(food.spent, 600);

    const views = bucketTransactionViews([mixed], buckets[0], { now: NOW });
    assert.equal(views.length, 1);
    assert.equal(views[0].chargedAmount, -600);

    const epi = aggregateMonthlyEpisodic([mixed], { now: NOW });
    assert.equal(epi.total, 400);
    assert.equal(epi.byProject[0].project, 'קרוואנים 2026');
    assert.equal(epi.byProject[0].spent, 400);
  });
});

describe('Telegram status out-of-pace line & annual project summary', () => {
  test('buildSummaryMessage renders מחוץ לקצב line when episodic spend exists', async () => {
    const buckets = BUDGET_BUCKETS.map(b => ({ ...b, spent: 100, futureSpent: 0 }));
    const epi = {
      total: 4200,
      futureTotal: 0,
      byProject: [{ project: 'קרוואנים 2026', spent: 4200, futureSpent: 0, count: 5 }],
    };
    const msg = await buildSummaryMessage('2026-09', { buckets, latestLog: null, episodicSummary: epi, now: NOW, extraLines: [] });
    assert.match(msg, /מחוץ לקצב:.*4,200/);
    assert.match(msg, /קרוואנים 2026/);
  });

  test('buildSummaryMessage omits מחוץ לקצב line when no episodic spend', async () => {
    const buckets = BUDGET_BUCKETS.map(b => ({ ...b, spent: 100, futureSpent: 0 }));
    const msg = await buildSummaryMessage('2026-09', { buckets, latestLog: null, episodicSummary: { total: 0, futureTotal: 0, byProject: [] }, now: NOW, extraLines: [] });
    assert.doesNotMatch(msg, /מחוץ לקצב/);
  });

  test('formatMonthlyEpisodicLine folds >3 projects into count', () => {
    const line = formatMonthlyEpisodicLine({
      total: 10000,
      futureTotal: 0,
      byProject: [
        { project: 'א', spent: 4000, futureSpent: 0 },
        { project: 'ב', spent: 3000, futureSpent: 0 },
        { project: 'ג', spent: 2000, futureSpent: 0 },
        { project: 'ד', spent: 1000, futureSpent: 0 },
      ],
    });
    assert.match(line, /4 פרויקטים/);
  });

  test('aggregateProjectTotals includes preTrackedPayments and tolerates null plannedAmount', () => {
    const projects = [
      {
        id: 'קרוואנים 2026',
        name: 'קרוואנים 2026',
        plannedAmount: null,
        fundingSource: 'קרן חופשות',
        startDate: '2025-12-30',
        closeDate: null,
        preTrackedPayments: [{ amount: 11500, date: '2025-12-30', description: 'Camper2Go 2025' }],
      },
      {
        id: 'שטיח',
        name: 'שטיח לסלון',
        plannedAmount: 3000,
        fundingSource: 'עו"ש',
        startDate: '2026-05-01',
        closeDate: '2026-06-01',
      },
    ];
    const txns = [
      { date: '2026-09-16T10:00:00Z', chargedAmount: -2500, category: 'נסיעות', episodic: true, project: 'קרוואנים 2026' },
      { date: '2026-05-10T10:00:00Z', chargedAmount: -3800, category: 'אחר', episodic: true, project: 'שטיח לסלון' },
    ];
    const totals = aggregateProjectTotals(projects, txns, { now: NOW });
    const camper = totals.find(p => p.name === 'קרוואנים 2026');
    const rug = totals.find(p => p.name === 'שטיח לסלון');

    assert.equal(camper.preTrackedSpent, 11500);
    assert.equal(camper.txSpent, 2500);
    assert.equal(camper.totalSpent, 14000);
    assert.equal(camper.plannedAmount, null);
    assert.equal(camper.overPlan, 0);

    assert.equal(rug.totalSpent, 3800);
    assert.equal(rug.overPlan, 800);
    assert.equal(rug.pct, 127);

    const summaryText = formatProjectsSummaryMessage(totals);
    assert.match(summaryText, /קרוואנים 2026.*14,000.*ללא תקציב מתוכנן/);
    assert.match(summaryText, /שטיח לסלון.*3,800.*3,000.*חריגה/);
    assert.match(summaryText, /מימון: קרן חופשות/);
  });
});

describe('project closeDate & over-plan alerts', () => {
  test('isProjectOpenForDate enforces closeDate in Asia/Jerusalem', () => {
    const proj = { id: 'p1', name: 'קרוואנים 2026', closeDate: '2026-10-31' };
    assert.equal(isProjectOpenForDate(proj, '2026-10-31T20:00:00Z').open, true); // Oct 31 22:00 IL
    assert.equal(isProjectOpenForDate(proj, '2026-10-31T22:30:00Z').open, false); // Nov 1 00:30 IL
    assert.equal(isProjectOpenForDate(proj, '2026-11-05T10:00:00Z').open, false);
    assert.equal(isProjectOpenForDate({ id: 'p2', name: 'פתוח', closeDate: null }, '2027-01-01T10:00:00Z').open, true);
  });

  test('checkProjectOverPlanAlerts fires once per threshold crossing and skips null plannedAmount', async () => {
    const store = {
      budget_projects: {
        camper: { name: 'קרוואנים 2026', plannedAmount: 30000, fundingSource: 'חסכון' },
        unset: { name: 'ללא תכנון', plannedAmount: null },
      },
      budget_transactions: {
        t1: { date: '2026-09-16T10:00:00Z', chargedAmount: -35000, category: 'נסיעות', episodic: true, project: 'קרוואנים 2026' },
        t2: { date: '2026-09-16T10:00:00Z', chargedAmount: -99999, category: 'אחר', episodic: true, project: 'ללא תכנון' },
      },
    };
    const db = {
      collection(name) {
        return {
          async get() {
            return { docs: Object.entries(store[name]).map(([id, data]) => ({ id, data: () => structuredClone(data) })) };
          },
          doc(id) {
            return {
              async update(patch) { Object.assign(store[name][id], structuredClone(patch)); },
            };
          },
        };
      },
    };
    const sent = [];
    const r1 = await checkProjectOverPlanAlerts({ db, send: async t => sent.push(t), now: NOW });
    assert.equal(r1.alerted.length, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /קרוואנים 2026/);

    // Second run does not spam
    const r2 = await checkProjectOverPlanAlerts({ db, send: async t => sent.push(t), now: NOW });
    assert.equal(r2.alerted.length, 0);
    assert.equal(sent.length, 1);

    // Raising plannedAmount to 34000 (still exceeded by 35000) triggers one fresh alert
    store.budget_projects.camper.plannedAmount = 34000;
    const r3 = await checkProjectOverPlanAlerts({ db, send: async t => sent.push(t), now: NOW });
    assert.equal(r3.alerted.length, 1);
    assert.equal(sent.length, 2);
  });
});

describe('pending -> completed preserves episodic/project fields', () => {
  test('userDecisionsFrom and carryPurgedDecisions carry episodic, project, and split project', () => {
    const pending = {
      id: 'pend1',
      data: {
        date: '2026-09-15T10:00:00Z',
        description: 'CAMPER2GO',
        chargedAmount: -360,
        status: 'pending',
        episodic: true,
        project: 'קרוואנים 2026',
        splits: [
          { category: 'נסיעות', amount: 300, project: 'קרוואנים 2026' },
          { category: 'קניות לבית', amount: 60 },
        ],
        telegramMessageId: 777,
      },
    };
    const dec = userDecisionsFrom(pending.data);
    assert.equal(dec.episodic, true);
    assert.equal(dec.project, 'קרוואנים 2026');
    assert.equal(dec.splits[0].project, 'קרוואנים 2026');

    const settled = { date: '2026-09-17T10:00:00Z', description: 'CAMPER2GO', chargedAmount: -360, status: 'completed' };
    const carried = carryPurgedDecisions([pending], [settled]);
    assert.equal(carried.length, 1);
    assert.equal(settled._carried.episodic, true);
    assert.equal(settled._carried.project, 'קרוואנים 2026');
    assert.equal(settled._carried.splits[0].project, 'קרוואנים 2026');
  });
});

describe('tag-api & budget-api episodic project endpoints', () => {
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

  let db, server, base;
  before(async () => {
    db = fakeDb({
      budget_projects: {
        'קרוואנים 2026': { name: 'קרוואנים 2026', plannedAmount: 30000, fundingSource: 'חסכון', startDate: '2025-12-30', closeDate: '2026-10-31' },
      },
      budget_transactions: {
        c2g: { description: 'CAMPER2GO GALLARATE', chargedAmount: -360, date: '2026-09-15T10:00:00.000Z', category: 'נסיעות', categorySource: 'manual' },
        late: { description: 'CAMPER2GO LATE', chargedAmount: -200, date: '2026-11-10T10:00:00.000Z', category: 'נסיעות', categorySource: 'rule' },
        bit: { description: 'העברה בBIT', chargedAmount: -500, date: '2026-09-20T10:00:00.000Z', category: 'פייבוקס/ביט', categorySource: 'rule' },
      },
    });
    const app = express();
    app.use(express.json());
    mountBudgetApi(app, db);
    mountTagApi(app, db, { limiter: createRateLimiter() });
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = 'http://127.0.0.1:' + server.address().port;
  });
  after(() => server.close());
  beforeEach(() => {
    process.env.BUDGET_READ_TOKEN = 'read-tok';
    process.env.TAG_WRITE_TOKENS = JSON.stringify({ 'tagger-timi': 'write-tok' });
  });

  const patch = async (id, body) => {
    const res = await fetch(base + '/api/transactions/' + encodeURIComponent(id) + '/tag', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer write-tok' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  test('tags non-Bit merchant to open project and logs to tag_audit', async () => {
    const r = await patch('c2g', { project: 'קרוואנים 2026', tagNote: 'הפרש קרוואן 90 אירו', tagSource: 'owner-chat' });
    assert.equal(r.status, 200);
    assert.equal(r.json.episodic, true);
    assert.equal(r.json.project, 'קרוואנים 2026');
    assert.equal(db.store.budget_transactions.c2g.episodic, true);
    assert.equal(db.store.budget_transactions.c2g.project, 'קרוואנים 2026');
    assert.equal(db.audits.at(-1).project, 'קרוואנים 2026');
  });

  test('rejects unknown project with 400', async () => {
    const r = await patch('c2g', { project: 'לא קיים', tagNote: 'test', tagSource: 'owner-chat' });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /unknown project/);
  });

  test('rejects tagging txn dated after project closeDate with 400', async () => {
    const r = await patch('late', { project: 'קרוואנים 2026', tagNote: 'late', tagSource: 'owner-chat' });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /closed/);
    assert.equal(r.json.closeDate, '2026-10-31');
  });

  test('rejects episodic: true without project and episodic: false with project', async () => {
    const r1 = await patch('c2g', { episodic: true, tagNote: 'no proj', tagSource: 'owner-chat' });
    assert.equal(r1.status, 400);
    const r2 = await patch('c2g', { episodic: false, project: 'קרוואנים 2026', tagNote: 'bad', tagSource: 'owner-chat' });
    assert.equal(r2.status, 400);
  });

  test('allows clearing episodic/project with project: null', async () => {
    const r = await patch('c2g', { project: null, tagNote: 'clear', tagSource: 'owner-chat' });
    assert.equal(r.status, 200);
    assert.equal(r.json.episodic, false);
    assert.equal(r.json.project, null);
    assert.equal(db.store.budget_transactions.c2g.episodic, false);
    assert.equal(db.store.budget_transactions.c2g.project, null);
  });

  test('allows category + project together on allowlisted Bit description, and GET /api/projects reflects it', async () => {
    const r = await patch('bit', { category: 'נסיעות', project: 'קרוואנים 2026', tagNote: 'השתתפות קרוואן', tagSource: 'owner-chat' });
    assert.equal(r.status, 200);
    assert.equal(r.json.category, 'נסיעות');
    assert.equal(r.json.project, 'קרוואנים 2026');

    const getRes = await fetch(base + '/api/projects', { headers: { authorization: 'Bearer read-tok' } });
    assert.equal(getRes.status, 200);
    const body = await getRes.json();
    assert.equal(body.count, 1);
    assert.equal(body.projects[0].name, 'קרוואנים 2026');
    assert.equal(body.projects[0].totalSpent, 500);
  });
});
