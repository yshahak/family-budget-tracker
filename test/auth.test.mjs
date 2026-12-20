import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {
  isAllowedChat,
  getAllowedChatIds,
  createSchedulerTokenMiddleware,
  createWebhookSecretMiddleware,
} from '../src/auth.mjs';

async function withServer(app, fn) {
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

describe('Telegram chat allowlist', () => {
  test('defaults to TELEGRAM_CHAT_ID when ALLOWED_CHAT_IDS is unset', () => {
    const env = { TELEGRAM_CHAT_ID: '-100123456' };
    assert.equal(isAllowedChat(-100123456, env), true);
    assert.equal(isAllowedChat('-100123456', env), true);
    assert.equal(isAllowedChat(-100999999, env), false);
    assert.equal(isAllowedChat(null, env), false);
  });

  test('supports comma-separated ALLOWED_CHAT_IDS', () => {
    const env = { TELEGRAM_CHAT_ID: '-100111', ALLOWED_CHAT_IDS: '-100111, 222333 , -100444' };
    assert.deepEqual([...getAllowedChatIds(env)], ['-100111', '222333', '-100444']);
    assert.equal(isAllowedChat(222333, env), true);
    assert.equal(isAllowedChat(-100444, env), true);
    assert.equal(isAllowedChat(999, env), false);
  });
});

describe('requireWebhookSecret', () => {
  test('returns 503 when secret is unset, 401 on missing/wrong header, 200 on match', async () => {
    let env = {};
    const app = express();
    app.post('/webhook', createWebhookSecretMiddleware(() => env), (_req, res) => res.json({ ok: true }));

    await withServer(app, async base => {
      let r = await fetch(`${base}/webhook`, { method: 'POST' });
      assert.equal(r.status, 503);

      env = { TELEGRAM_WEBHOOK_SECRET: 'super-secret-hook' };
      r = await fetch(`${base}/webhook`, { method: 'POST' });
      assert.equal(r.status, 401);

      r = await fetch(`${base}/webhook`, {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'wrong' },
      });
      assert.equal(r.status, 401);

      r = await fetch(`${base}/webhook`, {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'super-secret-hook' },
      });
      assert.equal(r.status, 200);
    });
  });
});

describe('requireSchedulerToken', () => {
  test('503 when unset or colliding; 401 on missing/wrong; 200 on Bearer or x-scheduler-token', async () => {
    let env = {};
    const app = express();
    app.post('/scrape', createSchedulerTokenMiddleware(() => env), (_req, res) => res.json({ ok: true }));

    await withServer(app, async base => {
      let r = await fetch(`${base}/scrape`, { method: 'POST' });
      assert.equal(r.status, 503);

      // Collision with BUDGET_READ_TOKEN must fail closed
      env = { SCHEDULER_TOKEN: 'dup', BUDGET_READ_TOKEN: 'dup' };
      r = await fetch(`${base}/scrape`, { method: 'POST', headers: { Authorization: 'Bearer dup' } });
      assert.equal(r.status, 503);

      env = { SCHEDULER_TOKEN: 'sched-secret', BUDGET_READ_TOKEN: 'other' };
      r = await fetch(`${base}/scrape`, { method: 'POST' });
      assert.equal(r.status, 401);

      r = await fetch(`${base}/scrape`, { method: 'POST', headers: { Authorization: 'Bearer wrong' } });
      assert.equal(r.status, 401);

      r = await fetch(`${base}/scrape`, { method: 'POST', headers: { Authorization: 'Bearer sched-secret' } });
      assert.equal(r.status, 200);

      r = await fetch(`${base}/scrape`, { method: 'POST', headers: { 'x-scheduler-token': 'sched-secret' } });
      assert.equal(r.status, 200);
    });
  });
});
