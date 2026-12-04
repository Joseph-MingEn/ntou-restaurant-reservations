import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createServer, createWebhookListener } from '../server.mjs';

test('課程模式簽章、業主授權、重啟、推播與原資料隔離', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'course-http-'));
  const database = join(folder, 'original.json');
  const courseDataFile = join(folder, 'course.json');
  const replies = [];
  const pushes = [];
  let server, listener, password;
  async function close() {
    for (const instance of [listener, server]) {
      if (instance?.listening) await new Promise(resolve => instance.close(resolve));
    }
  }
  t.after(async () => { await close(); await rm(folder, { recursive: true, force: true }); });
  const listen = async instance => {
    instance.listen(0, '127.0.0.1');
    await once(instance, 'listening');
    return 'http://127.0.0.1:' + instance.address().port;
  };
  async function start() {
    server = createServer({
      dataFile: database, courseDataFile, adminKey: 'course-test', lineSecret: 'course-secret',
      clock: () => new Date('2026-12-04T10:00:00+08:00'), reminderIntervalMs: 15,
      replyToLine: async (_, message) => replies.push(message.text),
      pushCourse: async event => { pushes.push(event); return 'sent'; },
    });
    listener = createWebhookListener(server);
    password = await listen(server);
    return listen(listener);
  }
  let hook = await start();
  let n = 0;
  async function message(text, { id = 'event-' + ++n, sign = true, user = 'qa' } = {}) {
    const body = JSON.stringify({ events: [{
      webhookEventId: id, mode: 'active', type: 'message', replyToken: id,
      source: { type: 'user', userId: user }, message: { type: 'text', text },
    }] });
    const signature = createHmac('sha256', 'course-secret').update(body).digest('base64');
    return fetch(hook + '/line/webhook', { method: 'POST', body, headers: { 'x-line-signature': sign ? signature : 'invalid' } });
  }
  const admin = (path, body, auth = true) => fetch(password + '/api/admin/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer course-test' } : {}) },
    body: body && JSON.stringify(body),
  });
  const view = 'service?date=2026-12-24&time=18:00';
  assert.equal((await fetch(hook + '/admin')).status, 404);
  assert.equal((await admin('clock', { time: '2026-12-24T17:00' }, false)).status, 401);
  assert.equal((await message('/help', { sign: false })).status, 401);
  const booked = '訂位 12/24 18:00 2 測試01 0900-000-001';
  assert.equal((await message(booked, { id: 'same' })).status, 200);
  assert.equal((await message(booked, { id: 'same' })).status, 200);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /R0001/);
  await message('查詢 R0001', { user: 'someone-else' });
  assert.match(replies.at(-1), /查無/);
  await message('訂位 12/24 18:30 3 測試02 0900-000-002');
  await message('取消 R0002');
  assert.equal((await admin('clock', { time: '2026-12-24T16:59' })).status, 200);
  assert.equal(pushes.length, 0);
  await close();
  hook = await start();
  await message('查詢 0900000001');
  assert.match(replies.at(-1), /R0001/);
  assert.equal((await admin('clock', { time: '2026-12-24T17:00' })).status, 200);
  assert.equal(pushes.length, 1);
  assert.deepEqual([pushes[0].owner, pushes[0].bookingId], ['line:qa', 'R0001']);
  assert.match(pushes[0].text, /入座前 60 分鐘/);
  await close();
  hook = await start();
  assert.equal((await admin('clock', { time: '2026-12-24T17:30' })).status, 200);
  assert.equal(pushes.length, 1);
  const data = await (await admin(view)).json();
  assert.equal(data.simulated, true);
  assert.equal(data.bookings[0].owner, undefined);
  assert.equal(data.notifications[0].delivery, 'sent');
  await assert.rejects(import('node:fs/promises').then(fs => fs.access(database)), { code: 'ENOENT' });
});
