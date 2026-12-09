'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, shutdown, config, TEST_API_KEY, getDb, futureDate, reservationBody, loginAsAdmin } = require('./helpers');

const FALLBACK = 'Our assistant is temporarily unavailable. Please try again or use our reservation form.';
const SESSION = 'b6f0c1de-7d0a-4a55-9d7a-2f8a3c1e9f10';

let request;
let mock; // stand-in for the n8n webhook
let mockUrl;
let received = [];
let behaviour = 'ok';

before(async () => {
  ({ request } = await startServer());

  mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      const json = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
      };
      switch (behaviour) {
        case 'ok': return json(200, { output: `You said: ${body.chatInput}`, sessionId: body.sessionId });
        case 'array': return json(200, [{ output: 'Wrapped in an array', sessionId: body.sessionId }]);
        case 'html': return json(200, { output: '<img src=x onerror=alert(1)><script>alert(2)</script>', sessionId: body.sessionId });
        case 'not-json': return json(200, '<html>Workflow error</html>');
        case 'missing-output': return json(200, { message: 'Workflow was started' });
        case 'wrong-type': return json(200, { output: { text: 'object, not string' } });
        case 'empty-output': return json(200, { output: '   ' });
        case 'http-500': return json(500, { message: 'Error in workflow' });
        case 'http-403': return json(403, { message: 'Authorization data is wrong!' });
        case 'slow': return setTimeout(() => json(200, { output: 'too late' }), 1500);
        default: return json(200, {});
      }
    });
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  mockUrl = `http://127.0.0.1:${mock.address().port}/webhook/coffee-shop-chat`;
});

after(async () => {
  mock.closeAllConnections();
  await new Promise((resolve) => mock.close(resolve));
  await shutdown();
});

beforeEach(() => {
  received = [];
  behaviour = 'ok';
  Object.assign(config.n8n, { reservationWebhookUrl: '', reservationWebhookSendAuth: false });
  Object.assign(config.n8n, { webhookUrl: mockUrl, authToken: 'n8n-shared-secret', authHeader: 'X-Webhook-Token', timeoutMs: 5000 });
});

const chat = (message = 'What time do you open?', sessionId = SESSION) =>
  request('POST', '/api/chat', { body: { sessionId, message } });

function assertFallback(res, status, code) {
  assert.equal(res.status, status);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, FALLBACK);
  assert.equal(res.body.error.code, code);
}

test('QA-014 the backend forwards the message to n8n with the PRD payload and auth header', async () => {
  const res = await chat('Do you have oat milk?');
  assert.equal(res.status, 200);
  assert.equal(received.length, 1);
  const call = received[0];
  assert.equal(call.method, 'POST');
  assert.equal(call.url, '/webhook/coffee-shop-chat');
  assert.equal(call.headers['x-webhook-token'], 'n8n-shared-secret');
  assert.match(call.headers['content-type'], /application\/json/);
  assert.deepEqual(Object.keys(call.body).sort(), ['chatInput', 'context', 'sessionId', 'source', 'timestamp']);
  assert.equal(call.body.sessionId, SESSION);
  assert.equal(call.body.chatInput, 'Do you have oat milk?');
  assert.equal(call.body.source, 'coffee-shop-website');
  assert.ok(!Number.isNaN(Date.parse(call.body.timestamp)));
});

test('QA-015 the n8n output is returned to the website', async () => {
  const res = await chat('Hello');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, { output: 'You said: Hello', sessionId: SESSION });

  behaviour = 'array';
  const wrapped = await chat('Hello');
  assert.equal(wrapped.body.data.output, 'Wrapped in an array');
});

test('the configured auth header name is used', async () => {
  Object.assign(config.n8n, { authHeader: 'Authorization', authToken: 'Bearer abc123' });
  await chat();
  assert.equal(received[0].headers.authorization, 'Bearer abc123');
});

test('invalid webhook responses are handled gracefully (502)', async () => {
  for (const mode of ['not-json', 'missing-output', 'wrong-type', 'empty-output']) {
    behaviour = mode;
    assertFallback(await chat(), 502, 'CHAT_INVALID_RESPONSE');
  }
  for (const mode of ['http-500', 'http-403']) {
    behaviour = mode;
    const res = await chat();
    assertFallback(res, 502, 'CHAT_UPSTREAM_ERROR');
    assert.ok(!JSON.stringify(res.body).includes('workflow'), 'upstream error text is not leaked');
  }
});

test('a slow webhook times out with 504', async () => {
  behaviour = 'slow';
  config.n8n.timeoutMs = 200;
  assertFallback(await chat(), 504, 'CHAT_TIMEOUT');
});

test('QA-016 an unreachable webhook returns 503 and the fallback message', async () => {
  config.n8n.webhookUrl = 'http://127.0.0.1:9/webhook/coffee-shop-chat'; // nothing listens on port 9
  assertFallback(await chat(), 503, 'CHAT_UNAVAILABLE');
});

test('with no webhook configured the backend never invents an AI reply', async () => {
  config.n8n.webhookUrl = '';
  const res = await chat('What are your bestsellers?');
  assertFallback(res, 503, 'CHAT_NOT_CONFIGURED');
  assert.equal(res.body.data, undefined);
  assert.equal(received.length, 0);
});

test('the rest of the site keeps working while the chatbot is down', async () => {
  config.n8n.webhookUrl = '';
  assert.equal((await request('GET', '/api/menu')).status, 200);
  assert.equal((await request('GET', `/api/availability?date=${futureDate(3)}&guests=2`)).status, 200);
});

test('chat input is validated before anything is sent to n8n', async () => {
  const cases = [
    { sessionId: SESSION },
    { sessionId: SESSION, message: '   ' },
    { sessionId: SESSION, message: 'x'.repeat(1001) },
    { message: 'no session' },
    { sessionId: 'short', message: 'hi' },
    { sessionId: '../../etc/passwd', message: 'hi' },
    { sessionId: SESSION, message: { $gt: '' } },
  ];
  for (const body of cases) {
    const res = await request('POST', '/api/chat', { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
  }
  const huge = await request('POST', '/api/chat', { body: { sessionId: SESSION, message: 'x'.repeat(50000) } });
  assert.equal(huge.status, 413);
  assert.equal(received.length, 0);
});

test('QA-022 HTML in chat is passed through as data and never rendered as markup', async () => {
  behaviour = 'html';
  const res = await chat('<b onmouseover=alert(1)>hi</b>');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.equal(received[0].body.chatInput, '<b onmouseover=alert(1)>hi</b>');
  assert.equal(res.body.data.output, '<img src=x onerror=alert(1)><script>alert(2)</script>');

  // The widget must insert text with textContent and the page must forbid inline script.
  const widget = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chatbot.js'), 'utf8');
  assert.ok(widget.includes('bubble.textContent = message.text'));
  for (const file of ['chatbot.js', 'common.js', 'main.js', 'menu.js', 'reservation.js', 'admin.js', 'login.js']) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', file), 'utf8');
    assert.ok(!/\.innerHTML\s*=|insertAdjacentHTML|document\.write|\beval\(/.test(source), `${file} must not build HTML from strings`);
  }
  const page = await request('GET', '/');
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.ok(!csp.includes('unsafe-inline'));
});

test('webhook credentials are never exposed to the browser', async () => {
  config.n8n.authToken = 'super-secret-n8n-token';
  const files = ['/', '/js/chatbot.js', '/js/common.js', '/js/main.js', '/api/business-info', '/api/health'];
  for (const file of files) {
    const res = await request('GET', file);
    const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body);
    assert.ok(!text.includes('super-secret-n8n-token'), `${file} leaks the webhook token`);
    assert.ok(!text.includes(TEST_API_KEY), `${file} leaks the automation key`);
    assert.ok(!text.includes(mockUrl), `${file} leaks the webhook URL`);
  }
  assert.equal((await request('GET', '/.env')).status, 404);
  assert.equal((await request('GET', '/config.js')).status, 404);
  assert.equal((await request('GET', '/database/coffee-shop.sqlite')).status, 404);
});

test('chat requests are rate-limited', async () => {
  const limited = await startServer({ rateLimits: { chat: 2 } });
  const send = () => limited.request('POST', '/api/chat', { body: { sessionId: SESSION, message: 'hi' } });
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 429);
});

// ---- Automation API (the tools the n8n AI Agent calls) ----------------------

test('automation endpoints require a valid API key', async () => {
  const endpoints = [
    ['GET', '/api/automation/menu'],
    ['GET', `/api/automation/availability?date=${futureDate(3)}&guests=2`],
    ['GET', '/api/automation/business-info'],
    ['POST', '/api/automation/reservations'],
    ['POST', '/api/automation/reservations/lookup'],
  ];
  for (const [method, url] of endpoints) {
    const body = method === 'POST' ? {} : undefined;
    const none = await request(method, url, { body });
    assert.equal(none.status, 401, `${method} ${url} without key`);
    assert.equal(none.body.error.code, 'INVALID_API_KEY');
    const wrong = await request(method, url, { body, headers: { 'X-API-Key': 'wrong-key' } });
    assert.equal(wrong.status, 401, `${method} ${url} with wrong key`);
  }

  const saved = config.automationApiKey;
  config.automationApiKey = ''; // not configured → nothing is accepted, not even an empty key
  const unset = await request('GET', '/api/automation/menu', { headers: { 'X-API-Key': '' } });
  assert.equal(unset.status, 401);
  config.automationApiKey = saved;
});

test('automation tools return live menu, availability and business data', async () => {
  const headers = { 'X-API-Key': TEST_API_KEY };
  const menu = await request('GET', '/api/automation/menu', { headers });
  assert.equal(menu.status, 200);
  const dbCount = getDb().prepare('SELECT COUNT(*) AS n FROM menu_items').get().n;
  assert.equal(menu.body.data.items.length, dbCount);
  assert.deepEqual(Object.keys(menu.body.data.items[0]).sort(), [
    'available', 'bestseller', 'category', 'description', 'id', 'name', 'price', 'priceCentavos',
  ]);

  const bearer = await request('GET', '/api/automation/business-info', { headers: { Authorization: `Bearer ${TEST_API_KEY}` } });
  assert.equal(bearer.status, 200);
  assert.equal(bearer.body.data.openingTime, '08:00');

  const slot = await request('GET', `/api/automation/availability?date=${futureDate(3)}&time=10:00&guests=4`, { headers });
  assert.equal(slot.body.data.available, true);
});

test('QA-024 the automation key grants no administrative access', async () => {
  const headers = { 'X-API-Key': TEST_API_KEY, Authorization: `Bearer ${TEST_API_KEY}` };
  const attempts = [
    ['GET', '/api/admin/dashboard'],
    ['GET', '/api/admin/reservations'],
    ['GET', '/api/admin/settings'],
    ['POST', '/api/admin/menu', { name: 'Free Coffee', description: 'Injected by the agent', price: '0', categoryId: 1 }],
    ['PATCH', '/api/admin/menu/1', { price: '0' }],
    ['DELETE', '/api/admin/menu/1'],
    ['PATCH', '/api/admin/reservations/1', { status: 'cancelled' }],
    ['PATCH', '/api/admin/settings', { shop_name: 'Hacked' }],
    ['POST', '/api/admin/tables', { tableNumber: 'X', capacity: 2 }],
  ];
  for (const [method, url, body] of attempts) {
    const res = await request(method, url, { headers, body });
    assert.equal(res.status, 401, `${method} ${url}`);
  }
  // No automation route exposes admin operations either.
  for (const url of ['/api/automation/admin', '/api/automation/settings', '/api/automation/tables', '/api/automation/reservations']) {
    const res = await request('GET', url, { headers });
    assert.equal(res.status, 404, url);
  }
  assert.equal((await request('DELETE', '/api/automation/menu', { headers })).status, 404);
});

// ---- Reservation webhook (website form → n8n) --------------------------------

const waitForCalls = async (count) => {
  for (let i = 0; i < 50 && received.length < count; i += 1) await new Promise((r) => setTimeout(r, 20));
};

test('a reservation made with the website form is forwarded to the reservation webhook', async () => {
  config.n8n.reservationWebhookUrl = mockUrl.replace('coffee-shop-chat', 'form');
  behaviour = 'other';
  const body = reservationBody({ specialRequests: 'Near the window', guests: 3 });
  const headers = { 'Idempotency-Key': 'webhook-forward-0001' };
  const res = await request('POST', '/api/reservations', { body, headers });
  assert.equal(res.status, 201);
  await waitForCalls(1);

  assert.equal(received.length, 1);
  const call = received[0];
  assert.equal(call.method, 'POST');
  assert.equal(call.url, '/webhook/form');
  assert.equal(call.headers['x-webhook-token'], undefined, 'auth token is not sent unless enabled');
  assert.equal(call.body.event, 'reservation.created');
  assert.equal(call.body.referenceNumber, res.body.data.reservation.referenceNumber);
  assert.equal(call.body.firstName, 'Maria');
  assert.equal(call.body.lastName, 'Santos');
  assert.equal(call.body.email, body.email);
  assert.equal(call.body.phone, body.phone);
  assert.equal(call.body.date, body.date);
  assert.equal(call.body.time, '12:00');
  assert.equal(call.body.endTime, '13:30');
  assert.equal(call.body.guests, 3);
  assert.equal(call.body.specialRequests, 'Near the window');
  assert.equal(call.body.status, 'confirmed');
  assert.equal(call.body.source, 'website');
  // The customer response still contains no contact details.
  assert.ok(!JSON.stringify(res.body).includes(body.email));

  // A retried (idempotent) request and a rejected request are not forwarded.
  await request('POST', '/api/reservations', { body, headers });
  await request('POST', '/api/reservations', { body: reservationBody({ time: '23:00' }) });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(received.length, 1);

  // Bookings made by the chatbot are recorded too.
  await request('POST', '/api/automation/reservations', { body: reservationBody({ time: '15:00' }), headers: { 'X-API-Key': TEST_API_KEY } });
  await waitForCalls(2);
  assert.equal(received[1].body.event, 'reservation.created');
  assert.equal(received[1].body.source, 'chatbot');

  // Status changes made by staff are sent so the external record stays current.
  const auth = await loginAsAdmin(request);
  const id = getDb().prepare('SELECT id FROM reservations WHERE reference_number = ?').get(call.body.referenceNumber).id;
  const cancelled = await request('PATCH', `/api/admin/reservations/${id}`, { headers: auth, body: { status: 'cancelled' } });
  assert.equal(cancelled.status, 200);
  await waitForCalls(3);
  assert.equal(received[2].body.event, 'reservation.status_changed');
  assert.equal(received[2].body.referenceNumber, call.body.referenceNumber);
  assert.equal(received[2].body.status, 'cancelled');
  assert.equal(received[2].body.statusLabel, 'Cancelled');

  config.n8n.reservationWebhookSendAuth = true;
  await request('POST', '/api/reservations', { body: reservationBody({ time: '17:00' }) });
  await waitForCalls(4);
  assert.equal(received[3].headers['x-webhook-token'], 'n8n-shared-secret');
});

test('a failing reservation webhook never blocks or undoes a booking', async () => {
  const count = () => getDb().prepare('SELECT COUNT(*) AS n FROM reservations').get().n;
  const before = count();

  config.n8n.reservationWebhookUrl = mockUrl.replace('coffee-shop-chat', 'form');
  behaviour = 'http-500';
  assert.equal((await request('POST', '/api/reservations', { body: reservationBody({ time: '09:00' }) })).status, 201);

  config.n8n.reservationWebhookUrl = 'http://127.0.0.1:9/webhook/form'; // unreachable
  assert.equal((await request('POST', '/api/reservations', { body: reservationBody({ time: '09:30' }) })).status, 201);

  behaviour = 'slow';
  config.n8n.timeoutMs = 100;
  config.n8n.reservationWebhookUrl = mockUrl.replace('coffee-shop-chat', 'form');
  const started = Date.now();
  assert.equal((await request('POST', '/api/reservations', { body: reservationBody({ time: '10:00' }) })).status, 201);
  assert.ok(Date.now() - started < 1000, 'the customer is not kept waiting for the webhook');

  assert.equal(count(), before + 3);
  await new Promise((r) => setTimeout(r, 300));
});

test('undelivered reservation events are queued and retried until n8n accepts them', async () => {
  const outbox = require('../services/webhook-outbox.service');
  getDb().exec('DELETE FROM webhook_outbox');
  config.n8n.reservationWebhookUrl = mockUrl.replace('coffee-shop-chat', 'form');

  // n8n is down: the booking succeeds and the event waits in the queue.
  behaviour = 'http-500';
  const booked = await request('POST', '/api/reservations', { body: reservationBody({ time: '11:00' }) });
  assert.equal(booked.status, 201);
  await waitForCalls(1);
  await outbox.processQueue();
  const ref = booked.body.data.reservation.referenceNumber;
  let row = getDb().prepare('SELECT * FROM webhook_outbox').get();
  assert.equal(row.delivered_at, null);
  assert.equal(row.attempts, 1);
  assert.equal(row.last_error, 'HTTP 500');
  assert.ok(row.next_attempt_at > new Date().toISOString(), 'retry is scheduled for later');

  // A status change for the same reservation waits behind the undelivered "created" event.
  const auth = await loginAsAdmin(request);
  const id = getDb().prepare('SELECT id FROM reservations WHERE reference_number = ?').get(ref).id;
  await request('PATCH', `/api/admin/reservations/${id}`, { headers: auth, body: { status: 'cancelled' } });
  await outbox.processQueue();
  assert.equal(received.length, 1, 'no out-of-order delivery');
  assert.equal(outbox.status().pending, 2);

  const dashboard = await request('GET', '/api/admin/dashboard', { headers: auth });
  assert.equal(dashboard.body.data.sheetSync.pending, 2);
  assert.equal(dashboard.body.data.sheetSync.lastError, 'HTTP 500');

  // n8n is back: a forced run delivers both, in order.
  behaviour = 'other';
  const result = await outbox.processQueue({ force: true });
  assert.equal(result.delivered, 2);
  const events = received.slice(1).map((call) => [call.body.event, call.body.referenceNumber, call.body.status]);
  assert.deepEqual(events, [
    ['reservation.created', ref, 'confirmed'],
    ['reservation.status_changed', ref, 'cancelled'],
  ]);
  assert.equal(outbox.status().pending, 0);
  row = getDb().prepare('SELECT * FROM webhook_outbox ORDER BY id LIMIT 1').get();
  assert.ok(row.delivered_at);

  // Delivered events (which contain customer details) are pruned after a week.
  assert.equal(outbox.pruneDelivered(new Date(Date.now() + 8 * 864e5)), 2);
});

test('events queued while a delivery is in progress are sent in the same run', async () => {
  const outbox = require('../services/webhook-outbox.service');
  getDb().exec('DELETE FROM webhook_outbox');
  config.n8n.reservationWebhookUrl = mockUrl.replace('coffee-shop-chat', 'form');
  behaviour = 'other';
  const results = await Promise.all([1, 2, 3].map((n) => request('POST', '/api/reservations', { body: reservationBody({ time: `1${n + 2}:00` }) })));
  assert.ok(results.every((r) => r.status === 201));
  await waitForCalls(3);
  await outbox.processQueue();
  assert.equal(received.length, 3);
  assert.equal(outbox.status().pending, 0);
});

test('with only "created" enabled (append-only sheet) status changes are not sent', async () => {
  const outbox = require('../services/webhook-outbox.service');
  getDb().exec('DELETE FROM webhook_outbox');
  config.n8n.reservationWebhookUrl = mockUrl.replace('coffee-shop-chat', 'form');
  config.n8n.reservationWebhookEvents = ['created'];
  behaviour = 'other';
  try {
    const booked = await request('POST', '/api/reservations', { body: reservationBody({ time: '16:30' }) });
    assert.equal(booked.status, 201);
    await waitForCalls(1);
    const auth = await loginAsAdmin(request);
    const id = getDb().prepare('SELECT id FROM reservations WHERE reference_number = ?').get(booked.body.data.reservation.referenceNumber).id;
    assert.equal((await request('PATCH', `/api/admin/reservations/${id}`, { headers: auth, body: { status: 'cancelled' } })).status, 200);
    await outbox.processQueue();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(received.length, 1);
    assert.equal(received[0].body.event, 'reservation.created');
    assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM webhook_outbox').get().n, 1);
  } finally {
    config.n8n.reservationWebhookEvents = ['created', 'status_changed'];
  }
});

// ---- Wait mode: confirm only after n8n answers ----------------------------------

async function inWaitMode(fn) {
  getDb().exec('DELETE FROM webhook_outbox');
  config.n8n.reservationWebhookUrl = mockUrl.replace('coffee-shop-chat', 'form');
  config.n8n.reservationWebhookMode = 'wait';
  try {
    await fn();
  } finally {
    config.n8n.reservationWebhookMode = 'background';
  }
}
const countBookings = () => getDb().prepare('SELECT COUNT(*) AS n FROM reservations').get().n;

test('wait mode: the confirmation is returned only after n8n has responded', async () => {
  await inWaitMode(async () => {
    behaviour = 'other';
    const res = await request('POST', '/api/reservations', { body: reservationBody({ time: '20:00' }) });
    assert.equal(res.status, 201);
    // n8n was called before the response came back — no waiting needed here.
    assert.equal(received.length, 1);
    assert.equal(received[0].body.referenceNumber, res.body.data.reservation.referenceNumber);
    assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM webhook_outbox').get().n, 0, 'not queued twice');
  });
});

test('wait mode: if n8n fails or times out, nothing is booked and the table stays free', async () => {
  await inWaitMode(async () => {
    const before = countBookings();
    for (const [mode, timeout] of [['http-500', 5000], ['slow', 200]]) {
      behaviour = mode;
      config.n8n.timeoutMs = timeout;
      const body = reservationBody({ guests: 8, time: '18:30' });
      const res = await request('POST', '/api/reservations', { body, headers: { 'Idempotency-Key': `wait-mode-${mode}` } });
      assert.equal(res.status, 503, mode);
      assert.equal(res.body.error.code, 'RESERVATION_NOT_RECORDED');
      assert.equal(countBookings(), before, `${mode}: booking removed`);
    }
    config.n8n.timeoutMs = 5000;
    config.n8n.reservationWebhookUrl = 'http://127.0.0.1:9/webhook/form';
    assert.equal((await request('POST', '/api/reservations', { body: reservationBody({ guests: 8, time: '18:30' }) })).status, 503);
    assert.equal(countBookings(), before);

    // The same slot can be booked as soon as n8n works again, retrying with the same key.
    config.n8n.reservationWebhookUrl = mockUrl.replace('coffee-shop-chat', 'form');
    behaviour = 'other';
    const retry = await request('POST', '/api/reservations', { body: reservationBody({ guests: 8, time: '18:30' }), headers: { 'Idempotency-Key': 'wait-mode-http-500' } });
    assert.equal(retry.status, 201);
    assert.equal(countBookings(), before + 1);
  });
});

test('wait mode applies to chatbot bookings too', async () => {
  await inWaitMode(async () => {
    behaviour = 'http-500';
    const before = countBookings();
    const res = await request('POST', '/api/automation/reservations', { body: reservationBody({ time: '19:30' }), headers: { 'X-API-Key': TEST_API_KEY } });
    assert.equal(res.status, 503);
    assert.equal(countBookings(), before);
  });
});

test('the chat payload tells n8n where to reach the automation API when PUBLIC_BASE_URL is set', async () => {
  config.publicBaseUrl = 'https://cafe.example.com';
  try {
    assert.equal((await chat('hi')).status, 200);
    assert.equal(received[0].body.apiBaseUrl, 'https://cafe.example.com');
  } finally {
    config.publicBaseUrl = '';
  }
  received = [];
  await chat('hi');
  assert.equal('apiBaseUrl' in received[0].body, false);
});

test('every chat message carries live café info and the current menu', async () => {
  getDb().prepare("UPDATE menu_items SET is_available = 0 WHERE name = 'Matcha Latte'").run();
  try {
    assert.equal((await chat('How much is a matcha latte?')).status, 200);
    const { context } = received[0].body;
    assert.match(context.cafe.hours, /8:00 AM/);
    assert.equal(context.cafe.closedDays, 'Sundays');
    assert.equal(context.cafe.maxGuestsPerReservation, 8);
    const matcha = context.menu.find((item) => item.name === 'Matcha Latte');
    assert.deepEqual([matcha.price, matcha.available, matcha.category], ['₱180.00', false, 'Non-Coffee Drinks']);
    assert.equal(context.menu.length, getDb().prepare('SELECT COUNT(*) AS n FROM menu_items').get().n);
    assert.ok(!JSON.stringify(context).match(/@example\.com|password|api.?key/i), 'no customer data or secrets');
  } finally {
    getDb().prepare("UPDATE menu_items SET is_available = 1 WHERE name = 'Matcha Latte'").run();
  }
});

test('a chatbot cancellation is sent to the sheet webhook as a status change', async () => {
  getDb().exec('DELETE FROM webhook_outbox');
  config.n8n.reservationWebhookUrl = mockUrl.replace('coffee-shop-chat', 'form');
  behaviour = 'other';
  const body = reservationBody({ time: '09:00' });
  const booked = await request('POST', '/api/reservations', { body });
  await waitForCalls(1);
  const res = await request('POST', '/api/automation/reservations/cancel', {
    body: { referenceNumber: booked.body.data.reservation.referenceNumber, email: body.email },
    headers: { 'X-API-Key': TEST_API_KEY },
  });
  assert.equal(res.status, 200);
  await waitForCalls(2);
  assert.equal(received[1].body.event, 'reservation.status_changed');
  assert.equal(received[1].body.status, 'cancelled');
  assert.equal(received[1].body.referenceNumber, booked.body.data.reservation.referenceNumber);
});

test('a changed booking is sent to the sheet webhook as an update', async () => {
  getDb().exec('DELETE FROM webhook_outbox');
  config.n8n.reservationWebhookUrl = mockUrl.replace('coffee-shop-chat', 'form');
  config.n8n.reservationWebhookEvents = ['created', 'status_changed', 'updated'];
  behaviour = 'other';
  const body = reservationBody({ time: '10:00' });
  const booked = await request('POST', '/api/reservations', { body });
  await waitForCalls(1);
  const res = await request('POST', '/api/automation/reservations/modify', {
    body: { referenceNumber: booked.body.data.reservation.referenceNumber, email: body.email, newTime: '11:30', newGuests: 4 },
    headers: { 'X-API-Key': TEST_API_KEY },
  });
  assert.equal(res.status, 200);
  await waitForCalls(2);
  assert.equal(received[1].body.event, 'reservation.updated');
  assert.equal(received[1].body.time, '11:30');
  assert.equal(received[1].body.guests, 4);
  assert.equal(received[1].body.referenceNumber, booked.body.data.reservation.referenceNumber);
});
