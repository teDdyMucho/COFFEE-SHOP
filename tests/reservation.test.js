'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  startServer, shutdown, getDb, dbFile, futureDate, nextSunday, reservationBody, loginAsAdmin, TEST_API_KEY,
} = require('./helpers');
const { toZoned, zonedToUtc, timeToMinutes } = require('../utils/time');
const toUtc = (date, time, plusMinutes) => zonedToUtc(date, timeToMinutes(time) + plusMinutes).toISOString();

let request;

before(async () => {
  ({ request } = await startServer());
});
after(shutdown);
beforeEach(() => {
  getDb().exec('DELETE FROM reservations');
  getDb().exec("UPDATE tables SET is_active = 1; DELETE FROM tables WHERE table_number NOT LIKE 'Table __'");
  getDb().prepare("UPDATE business_settings SET setting_value = '0' WHERE setting_key = 'closed_days'").run();
});

const create = (overrides, headers) =>
  request('POST', '/api/reservations', { body: reservationBody(overrides), headers });
const countReservations = () => getDb().prepare('SELECT COUNT(*) AS n FROM reservations').get().n;

test('QA-005 a valid reservation is saved, confirmed and given a unique reference', async () => {
  const body = reservationBody({ specialRequests: 'Window seat, please.' });
  const res = await request('POST', '/api/reservations', { body });
  assert.equal(res.status, 201);
  assert.equal(res.body.success, true);
  const { reservation } = res.body.data;
  assert.match(reservation.referenceNumber, /^DB-[A-Z0-9]{8}$/);
  assert.equal(reservation.status, 'confirmed');
  assert.equal(reservation.customerName, 'Maria Santos');
  assert.equal(reservation.date, body.date);
  assert.equal(reservation.time, '12:00');
  assert.equal(reservation.endTime, '13:30');
  assert.equal(reservation.guests, 2);

  const row = getDb().prepare('SELECT * FROM reservations WHERE reference_number = ?').get(reservation.referenceNumber);
  assert.equal(row.source, 'website');
  assert.equal(row.special_requests, 'Window seat, please.');
  // Stored in UTC: 12:00 Asia/Manila is 04:00Z.
  assert.equal(row.start_at, `${body.date}T04:00:00.000Z`);
  assert.equal(row.end_at, `${body.date}T05:30:00.000Z`);

  const second = await create({ time: '15:00' });
  assert.notEqual(second.body.data.reservation.referenceNumber, reservation.referenceNumber);
});

test('the smallest suitable table is assigned', async () => {
  const two = await create({ guests: 2 });
  assert.ok(['Table 01', 'Table 02'].includes(two.body.data.reservation.tableNumber));
  const five = await create({ guests: 5 });
  assert.equal(five.body.data.reservation.tableNumber, 'Table 05');
  const eight = await create({ guests: 8 });
  assert.equal(eight.body.data.reservation.tableNumber, 'Table 06');
});

test('invalid input is rejected with field-level messages', async () => {
  const res = await request('POST', '/api/reservations', {
    body: { firstName: '', lastName: '<script>alert(1)</script>', email: 'not-an-email', phone: 'abc', date: '2026-02-30', time: '25:00', guests: 0 },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'VALIDATION_ERROR');
  for (const field of ['firstName', 'lastName', 'email', 'phone', 'date', 'time', 'guests']) {
    assert.ok(res.body.error.fields[field], `expected an error for ${field}`);
  }
  assert.equal(countReservations(), 0);

  const wrongTypes = await request('POST', '/api/reservations', { body: reservationBody({ firstName: { $ne: '' }, guests: '2; DROP TABLE reservations' }) });
  assert.equal(wrongTypes.status, 400);
  const notJson = await request('POST', '/api/reservations', { raw: 'firstName=x', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(notJson.status, 400);
  assert.equal(notJson.body.error.code, 'INVALID_CONTENT_TYPE');
});

test('QA-006 past dates and past times are rejected', async () => {
  const yesterday = await create({ date: futureDate(-1) });
  assert.equal(yesterday.status, 400);
  assert.equal(yesterday.body.error.code, 'PAST_DATETIME');

  // Earlier today (only testable when the shop has already opened today).
  const now = toZoned(new Date());
  if (now.time > '08:00') {
    const earlier = await create({ date: now.date, time: '08:00' });
    assert.equal(earlier.status, 400);
    assert.equal(earlier.body.error.code, 'PAST_DATETIME');
  }
  assert.equal(countReservations(), 0);
});

test('QA-025 reservations outside operating hours or running past closing are rejected', async () => {
  const early = await create({ time: '07:30' });
  assert.equal(early.status, 400);
  assert.equal(early.body.error.code, 'OUTSIDE_OPERATING_HOURS');

  const afterClose = await create({ time: '22:00' });
  assert.equal(afterClose.body.error.code, 'OUTSIDE_OPERATING_HOURS');

  const pastClosing = await create({ time: '21:00' }); // would end 22:30
  assert.equal(pastClosing.status, 400);
  assert.equal(pastClosing.body.error.code, 'EXCEEDS_CLOSING_TIME');

  const lastSeating = await create({ time: '20:30' }); // ends exactly at 22:00
  assert.equal(lastSeating.status, 201);
  const opening = await create({ time: '08:00' });
  assert.equal(opening.status, 201);
});

test('guest count above the largest table is rejected', async () => {
  const res = await create({ guests: 9 });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'PARTY_TOO_LARGE');
});

test('QA-007 / QA-008 overlapping bookings are refused once tables run out', async () => {
  // Only Table 06 seats 8.
  const first = await create({ guests: 8, time: '12:00' });
  assert.equal(first.status, 201);

  for (const time of ['11:00', '12:00', '13:00']) {
    const overlap = await create({ guests: 8, time });
    assert.equal(overlap.status, 409, `${time} overlaps 12:00–13:30`);
    assert.equal(overlap.body.error.code, 'NO_TABLE_AVAILABLE');
  }
  // Back-to-back bookings do not overlap.
  assert.equal((await create({ guests: 8, time: '10:30' })).status, 201);
  assert.equal((await create({ guests: 8, time: '13:30' })).status, 201);

  const overlapping = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM reservations a JOIN reservations b
         ON a.table_id = b.table_id AND a.id < b.id AND a.start_at < b.end_at AND a.end_at > b.start_at`
    )
    .get().n;
  assert.equal(overlapping, 0);
});

test('GET /api/availability reflects bookings in real time', async () => {
  const date = futureDate(7);
  const free = await request('GET', `/api/availability?date=${date}&time=12:00&guests=8`);
  assert.equal(free.status, 200);
  assert.equal(free.body.data.available, true);

  await create({ guests: 8, time: '12:00' });
  const taken = await request('GET', `/api/availability?date=${date}&time=12:00&guests=8`);
  assert.equal(taken.body.data.available, false);
  assert.equal(taken.body.data.availableTables, 0);

  const day = await request('GET', `/api/availability?date=${date}&guests=8`);
  const slots = Object.fromEntries(day.body.data.slots.map((s) => [s.time, s.available]));
  assert.equal(day.body.data.slots[0].time, '08:00');
  assert.equal(day.body.data.slots.at(-1).time, '20:30');
  assert.equal(slots['10:30'], true);
  assert.equal(slots['11:00'], false);
  assert.equal(slots['13:00'], false);
  assert.equal(slots['13:30'], true);

  const bad = await request('GET', '/api/availability?date=tomorrow&guests=two');
  assert.equal(bad.status, 400);
});

test('QA-009 simultaneous requests cannot double-book a table', async () => {
  const attempts = 12;
  const results = await Promise.all(
    Array.from({ length: attempts }, () => create({ guests: 8, time: '18:00' }))
  );
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(results.filter((r) => r.status === 409).length, attempts - 1);
  assert.equal(countReservations(), 1);

  // Ten tables, twenty simultaneous parties of two → exactly ten bookings, one per table.
  const many = await Promise.all(Array.from({ length: 20 }, () => create({ guests: 2, time: '09:00' })));
  assert.equal(many.filter((r) => r.status === 201).length, 10);
  assert.equal(many.filter((r) => r.status === 409).length, 10);
  const tables = getDb()
    .prepare("SELECT table_id, COUNT(*) AS n FROM reservations WHERE start_at LIKE '%T01:00:00.000Z' GROUP BY table_id")
    .all();
  assert.ok(tables.every((t) => t.n === 1), 'no table is booked twice for the same slot');
});

test('QA-009 separate processes writing to the same database cannot double-book', async () => {
  const date = futureDate(9);
  const script = `
    const { createReservation } = require(${JSON.stringify(path.join(__dirname, '..', 'services', 'reservation.service.js'))});
    const start = Number(process.argv[1]);
    while (Date.now() < start) {}
    try {
      createReservation({ firstName: 'Proc', lastName: 'Ess', email: 'p' + process.pid + '@example.com',
        phone: '0917' + String(process.pid).padStart(7, '0').slice(-7), date: ${JSON.stringify(date)}, time: '14:00', guests: 8 }, { source: 'website' });
      process.stdout.write('created');
    } catch (error) { process.stdout.write(error.code || 'ERROR:' + error.message); }`;
  const startAt = Date.now() + 1500;
  const outputs = await Promise.all(
    Array.from({ length: 4 }, () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script, String(startAt)], {
          env: { ...process.env, DATABASE_PATH: dbFile },
        });
        let out = '';
        child.stdout.on('data', (chunk) => (out += chunk));
        child.on('error', reject);
        child.on('close', () => resolve(out));
      })
    )
  );
  assert.equal(outputs.filter((o) => o === 'created').length, 1, `outputs: ${outputs.join(', ')}`);
  assert.equal(outputs.filter((o) => o === 'NO_TABLE_AVAILABLE').length, 3, `outputs: ${outputs.join(', ')}`);
});

test('QA-010 an identical request sent twice creates one reservation', async () => {
  const body = reservationBody();
  const headers = { 'Idempotency-Key': 'retry-test-key-0001' };
  const first = await request('POST', '/api/reservations', { body, headers });
  const second = await request('POST', '/api/reservations', { body, headers });
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.data.duplicateRequest, true);
  assert.equal(second.body.data.reservation.referenceNumber, first.body.data.reservation.referenceNumber);
  assert.equal(countReservations(), 1);

  // Same key sent concurrently.
  const body2 = reservationBody({ time: '16:00' });
  const headers2 = { 'Idempotency-Key': 'retry-test-key-0002' };
  const burst = await Promise.all(Array.from({ length: 5 }, () => request('POST', '/api/reservations', { body: body2, headers: headers2 })));
  assert.equal(burst.filter((r) => r.status === 201).length, 1);
  assert.equal(new Set(burst.map((r) => r.body.data.reservation.referenceNumber)).size, 1);
  assert.equal(countReservations(), 2);

  // Reusing a key for a different booking is refused.
  const reused = await request('POST', '/api/reservations', { body: reservationBody({ time: '18:00' }), headers });
  assert.equal(reused.status, 409);
  assert.equal(reused.body.error.code, 'IDEMPOTENCY_KEY_REUSED');

  // Without a key, the same customer + slot is still caught as a duplicate.
  const noKey = await request('POST', '/api/reservations', { body });
  assert.equal(noKey.status, 409);
  assert.equal(noKey.body.error.code, 'DUPLICATE_RESERVATION');
  assert.equal(countReservations(), 2);
});

test('QA-011 cancelling a reservation releases its table', async () => {
  const auth = await loginAsAdmin(request);
  const booked = await create({ guests: 8, time: '12:00' });
  assert.equal((await create({ guests: 8, time: '12:00' })).status, 409);

  const id = getDb().prepare('SELECT id FROM reservations WHERE reference_number = ?').get(booked.body.data.reservation.referenceNumber).id;
  const cancelled = await request('PATCH', `/api/admin/reservations/${id}`, { headers: auth, body: { status: 'cancelled' } });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.data.reservation.status, 'cancelled');

  const rebooked = await create({ guests: 8, time: '12:00' });
  assert.equal(rebooked.status, 201);
  assert.equal(rebooked.body.data.reservation.tableNumber, 'Table 06');
});

test('pending reservations block availability; other final statuses do not', async () => {
  const booked = await create({ guests: 8, time: '12:00' });
  const ref = booked.body.data.reservation.referenceNumber;
  const setStatus = (status) => getDb().prepare('UPDATE reservations SET status = ? WHERE reference_number = ?').run(status, ref);

  setStatus('pending');
  assert.equal((await create({ guests: 8, time: '12:00' })).status, 409);
  for (const status of ['completed', 'no_show', 'cancelled']) {
    setStatus(status);
    const check = await request('GET', `/api/availability?date=${futureDate(7)}&time=12:00&guests=8`);
    assert.equal(check.body.data.available, true, `${status} must not block the table`);
  }
});

test('deactivated tables cannot receive new reservations', async () => {
  getDb().prepare("UPDATE tables SET is_active = 0 WHERE table_number = 'Table 06'").run();
  const res = await create({ guests: 8 });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'PARTY_TOO_LARGE');
  getDb().prepare("UPDATE tables SET is_active = 0 WHERE table_number = 'Table 05'").run();
  const five = await create({ guests: 5 });
  assert.equal(five.status, 400);
});

test('QA-012 / QA-013 lookup requires the matching reference number and email', async () => {
  const body = reservationBody({ email: 'Lookup.Me@Example.com' });
  const booked = await request('POST', '/api/reservations', { body });
  const ref = booked.body.data.reservation.referenceNumber;

  const found = await request('POST', '/api/reservations/lookup', { body: { referenceNumber: ` ${ref.toLowerCase()} `, email: 'lookup.me@example.com' } });
  assert.equal(found.status, 200);
  assert.deepEqual(Object.keys(found.body.data.reservation).sort(), [
    'customerName', 'date', 'endTime', 'guests', 'referenceNumber', 'status', 'statusLabel', 'tableNumber', 'time',
  ]);
  assert.equal(found.body.data.reservation.referenceNumber, ref);

  const wrongEmail = await request('POST', '/api/reservations/lookup', { body: { referenceNumber: ref, email: 'someone.else@example.com' } });
  const wrongRef = await request('POST', '/api/reservations/lookup', { body: { referenceNumber: 'DB-ZZZZZZZZ', email: 'lookup.me@example.com' } });
  for (const res of [wrongEmail, wrongRef]) {
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'RESERVATION_NOT_FOUND');
    assert.ok(!JSON.stringify(res.body).includes('Maria'));
  }
  // Identical responses: nothing reveals whether the reference exists.
  assert.deepEqual(wrongEmail.body, wrongRef.body);

  const refOnly = await request('POST', '/api/reservations/lookup', { body: { referenceNumber: ref } });
  assert.equal(refOnly.status, 400);
  const injection = await request('POST', '/api/reservations/lookup', { body: { referenceNumber: "' OR '1'='1", email: "x@example.com' OR '1'='1" } });
  assert.ok([400, 404].includes(injection.status));
  assert.ok(!JSON.stringify(injection.body).includes('Maria'));
});

test('lookup requests are rate-limited', async () => {
  const limited = await startServer({ rateLimits: { reservationLookup: 3 } });
  const attempt = () => limited.request('POST', '/api/reservations/lookup', { body: { referenceNumber: 'DB-AAAAAAAA', email: 'a@example.com' } });
  assert.equal((await attempt()).status, 404);
  assert.equal((await attempt()).status, 404);
  assert.equal((await attempt()).status, 404);
  const blocked = await attempt();
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error.code, 'RATE_LIMITED');
});

test('QA-021 SQL injection payloads in a reservation are stored as plain text', async () => {
  const before = getDb().prepare('SELECT COUNT(*) AS n FROM tables').get().n;
  const res = await create({ specialRequests: "'); DROP TABLE reservations; --", lastName: "O'Brien" });
  assert.equal(res.status, 201);
  const row = getDb().prepare('SELECT special_requests, last_name FROM reservations').get();
  assert.equal(row.special_requests, "'); DROP TABLE reservations; --");
  assert.equal(row.last_name, "O'Brien");
  assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM tables').get().n, before);
});

test('automation API uses the same reservation service and rules', async () => {
  const headers = { 'X-API-Key': TEST_API_KEY, 'Idempotency-Key': 'chatbot-key-000001' };
  const body = reservationBody({ guests: 8, time: '12:00' });
  const viaBot = await request('POST', '/api/automation/reservations', { body, headers });
  assert.equal(viaBot.status, 201);
  assert.equal(getDb().prepare('SELECT source FROM reservations').get().source, 'chatbot');

  // The website now sees that table as taken, and vice versa.
  assert.equal((await create({ guests: 8, time: '12:30' })).status, 409);
  const retry = await request('POST', '/api/automation/reservations', { body, headers });
  assert.equal(retry.status, 200);
  const invalid = await request('POST', '/api/automation/reservations', { body: reservationBody({ time: '23:00' }), headers: { 'X-API-Key': TEST_API_KEY } });
  assert.equal(invalid.status, 400);
  assert.equal(countReservations(), 1);

  const lookup = await request('POST', '/api/automation/reservations/lookup', {
    headers: { 'X-API-Key': TEST_API_KEY },
    body: { referenceNumber: viaBot.body.data.reservation.referenceNumber, email: 'wrong@example.com' },
  });
  assert.equal(lookup.status, 404);
});

test('the café has 10 tables and seats at most 8 guests per reservation', async () => {
  const tables = getDb().prepare('SELECT capacity FROM tables WHERE is_active = 1').all();
  assert.equal(tables.length, 10);
  assert.equal(Math.max(...tables.map((t) => t.capacity)), 8);
  assert.equal((await request('GET', '/api/business-info')).body.data.maxPartySize, 8);
  assert.equal((await create({ guests: 8 })).status, 201);
  const nine = await create({ guests: 9, time: '15:00' });
  assert.equal(nine.status, 400);
  assert.equal(nine.body.error.code, 'PARTY_TOO_LARGE');
});

test('every table can be booked once per slot and the eleventh party is refused', async () => {
  const results = [];
  for (let i = 0; i < 11; i += 1) results.push(await create({ guests: 2, time: '19:00' }));
  assert.equal(results.filter((r) => r.status === 201).length, 10);
  assert.equal(results[10].status, 409);
  assert.equal(results[10].body.error.code, 'NO_TABLE_AVAILABLE');
  const used = results.slice(0, 10).map((r) => r.body.data.reservation.tableNumber);
  assert.equal(new Set(used).size, 10, 'ten different tables');
  const check = await request('GET', `/api/availability?date=${futureDate(7)}&time=19:00&guests=2`);
  assert.equal(check.body.data.available, false);
});

test('no reservations are accepted on Sundays (closed day)', async () => {
  const sunday = nextSunday();
  const website = await create({ date: sunday });
  assert.equal(website.status, 400);
  assert.equal(website.body.error.code, 'CLOSED_DAY');
  assert.match(website.body.error.fields.date, /closed on Sundays/);

  const chatbot = await request('POST', '/api/automation/reservations', { body: reservationBody({ date: sunday }), headers: { 'X-API-Key': TEST_API_KEY } });
  assert.equal(chatbot.status, 400);
  assert.equal(chatbot.body.error.code, 'CLOSED_DAY');
  assert.equal(countReservations(), 0);

  const slot = await request('GET', `/api/availability?date=${sunday}&time=12:00&guests=2`);
  assert.equal(slot.status, 200);
  assert.equal(slot.body.data.available, false);
  assert.equal(slot.body.data.closed, true);
  const day = await request('GET', `/api/availability?date=${sunday}&guests=2`);
  assert.equal(day.body.data.closed, true);
  assert.equal(day.body.data.slots.length, 0);

  const info = (await request('GET', '/api/business-info')).body.data;
  assert.deepEqual(info.closedDays, [0]);
  assert.match(info.hoursLabel, /Closed Sundays/);

  // The day before and after a Sunday remain bookable.
  const monday = new Date(new Date(`${sunday}T00:00:00Z`).getTime() + 864e5).toISOString().slice(0, 10);
  assert.equal((await create({ date: monday })).status, 201);
});

test('closed days are configurable by an administrator', async () => {
  const auth = await loginAsAdmin(request);
  const patch = (body) => request('PATCH', '/api/admin/settings', { headers: auth, body });
  const sunday = nextSunday();

  assert.equal((await patch({ closed_days: '' })).status, 200);
  assert.equal((await create({ date: sunday })).status, 201, 'open every day → Sunday bookable');
  assert.match((await request('GET', '/api/business-info')).body.data.hoursLabel, /^Open daily/);

  assert.equal((await patch({ closed_days: '1, 0,1' })).status, 200);
  const info = (await request('GET', '/api/business-info')).body.data;
  assert.deepEqual(info.closedDays, [0, 1]);
  assert.match(info.hoursLabel, /Closed Sundays and Mondays/);
  assert.equal((await create({ date: sunday, time: '15:00' })).body.error.code, 'CLOSED_DAY');

  for (const bad of ['7', 'sunday', '0,1,2,3,4,5,6', '0;1']) {
    assert.equal((await patch({ closed_days: bad })).status, 400, bad);
  }
  assert.equal((await patch({ closed_days: '0' })).status, 200);
});

test('calendar endpoint marks past, closed (Sunday), fully booked and available days', async () => {
  const sunday = nextSunday();
  const saturday = new Date(Date.parse(`${sunday}T00:00:00Z`) + 6 * 864e5).toISOString().slice(0, 10);
  const monday = new Date(Date.parse(`${sunday}T00:00:00Z`) + 864e5).toISOString().slice(0, 10);
  const yesterday = futureDate(-1);

  // Fill the only 8-seat table for the whole of Saturday (09:30 + 90 min blocks cover 08:00–22:00).
  for (const time of ['08:00', '09:30', '11:00', '12:30', '14:00', '15:30', '17:00', '18:30', '20:00']) {
    getDb().prepare(`INSERT INTO reservations (reference_number, first_name, last_name, email, phone, table_id, guest_count, start_at, end_at, status, source, created_at, updated_at)
      SELECT 'DB-FULL' || replace(?, ':', ''), 'Full', 'Day', 'full@example.com', '09170000000', id, 8, ?, ?, 'confirmed', 'website', 'x', 'x' FROM tables WHERE capacity = 8`)
      .run(time, toUtc(saturday, time, 0), toUtc(saturday, time, 90));
  }

  const query = (from, to, guests) => request('GET', `/api/availability/calendar?from=${from}&to=${to}&guests=${guests}`);
  const res = await query(yesterday, saturday, 8);
  assert.equal(res.status, 200);
  const byDate = Object.fromEntries(res.body.data.days.map((d) => [d.date, d.status]));
  assert.equal(byDate[yesterday], 'past');
  assert.equal(byDate[sunday], 'closed');
  assert.equal(byDate[saturday], 'full', 'no 8-seat table left on Saturday');
  assert.equal(byDate[monday], 'available');

  // Full only for large parties: smaller tables are still free.
  const small = await query(saturday, saturday, 2);
  assert.equal(small.body.data.days[0].status, 'available');

  assert.equal((await query(saturday, monday, 2)).status, 400, 'reversed range');
  assert.equal((await query(yesterday, futureDate(80), 2)).status, 400, 'range too long');
  assert.equal((await query(monday, monday, 9)).body.error.code, 'PARTY_TOO_LARGE');
});

test('one customer (same email or phone) cannot hold overlapping reservations', async () => {
  const base = { email: 'same.person@example.com', phone: '0917 555 0199', guests: 2 };
  assert.equal((await create({ ...base, time: '15:00' })).status, 201);

  const cases = [
    ['same email, different phone, 30 min later', { ...base, phone: '0918 000 0001', time: '15:30' }],
    ['same phone, different email and name', { ...base, email: 'other.name@example.com', firstName: 'Other', time: '15:30' }],
    ['same phone written with +63', { ...base, email: 'third@example.com', phone: '+63 917 555 0199', time: '14:00' }],
    ['same email in capitals', { ...base, email: 'SAME.PERSON@example.com', phone: '0918 000 0002', time: '16:00' }],
  ];
  for (const [label, overrides] of cases) {
    const res = await create(overrides);
    assert.equal(res.status, 409, label);
    assert.equal(res.body.error.code, 'DUPLICATE_RESERVATION', label);
  }
  assert.equal(countReservations(), 1);

  // Back-to-back (no overlap) is fine: 15:00–16:30 then 16:30.
  assert.equal((await create({ ...base, time: '16:30' })).status, 201);
  // Another day is fine.
  assert.equal((await create({ ...base, date: futureDate(8), time: '15:00' })).status, 201);
  // A different customer at the same time gets their own table.
  const other = await create({ email: 'someone.else@example.com', phone: '0920 111 2222', time: '15:00' });
  assert.equal(other.status, 201);

  // Once cancelled, the customer may book that time again.
  const auth = await loginAsAdmin(request);
  const first = getDb().prepare("SELECT id FROM reservations WHERE email = 'same.person@example.com' ORDER BY start_at LIMIT 1").get();
  assert.equal((await request('PATCH', `/api/admin/reservations/${first.id}`, { headers: auth, body: { status: 'cancelled' } })).status, 200);
  assert.equal((await create({ ...base, time: '15:00' })).status, 201);
});

test('the same rule applies to chatbot bookings', async () => {
  assert.equal((await create({ email: 'bot.user@example.com', phone: '0917 333 4444', time: '10:00' })).status, 201);
  const viaBot = await request('POST', '/api/automation/reservations', {
    body: reservationBody({ email: 'different@example.com', phone: '+639173334444', time: '10:30' }),
    headers: { 'X-API-Key': TEST_API_KEY },
  });
  assert.equal(viaBot.status, 409);
  assert.equal(viaBot.body.error.code, 'DUPLICATE_RESERVATION');
});

test('customers can cancel through the chatbot API only with the matching reference and email', async () => {
  const headers = { 'X-API-Key': TEST_API_KEY };
  const cancel = (body, h = headers) => request('POST', '/api/automation/reservations/cancel', { body, headers: h });
  const booked = await create({ email: 'cancel.me@example.com', guests: 8, time: '12:00' });
  const ref = booked.body.data.reservation.referenceNumber;
  const status = () => getDb().prepare('SELECT status FROM reservations WHERE reference_number = ?').get(ref).status;

  // Wrong email, wrong reference, missing field, no API key: nothing changes.
  const wrongEmail = await cancel({ referenceNumber: ref, email: 'someone.else@example.com' });
  const wrongRef = await cancel({ referenceNumber: 'DB-ZZZZZZZZ', email: 'cancel.me@example.com' });
  assert.equal(wrongEmail.status, 404);
  assert.deepEqual(wrongEmail.body, wrongRef.body, 'no hint whether the reference exists');
  assert.equal((await cancel({ referenceNumber: ref })).status, 400);
  assert.equal((await cancel({ referenceNumber: ref, email: 'cancel.me@example.com' }, {})).status, 401);
  assert.equal(status(), 'confirmed');
  assert.equal((await create({ guests: 8, time: '12:00' })).status, 409, 'table still held');

  // Correct details (reference in lower case, email in capitals) cancel it and free the table.
  const done = await cancel({ referenceNumber: ref.toLowerCase(), email: 'CANCEL.ME@example.com' });
  assert.equal(done.status, 200);
  assert.equal(done.body.data.reservation.status, 'cancelled');
  assert.ok(!JSON.stringify(done.body).includes('cancel.me@example.com'), 'customer view only');
  assert.equal(status(), 'cancelled');
  assert.equal((await create({ guests: 8, time: '12:00' })).status, 201, 'table released');

  const again = await cancel({ referenceNumber: ref, email: 'cancel.me@example.com' });
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, 'ALREADY_CANCELLED');

  // A reservation that has already started cannot be cancelled.
  const past = await create({ email: 'started@example.com', time: '16:00' });
  const pastRef = past.body.data.reservation.referenceNumber;
  getDb().prepare('UPDATE reservations SET start_at = ?, end_at = ? WHERE reference_number = ?')
    .run(new Date(Date.now() - 3600e3).toISOString(), new Date(Date.now() + 1800e3).toISOString(), pastRef);
  const started = await cancel({ referenceNumber: pastRef, email: 'started@example.com' });
  assert.equal(started.status, 409);
  assert.equal(started.body.error.code, 'RESERVATION_STARTED');
});

test('customers can change date, time and party size through the chatbot API', async () => {
  const headers = { 'X-API-Key': TEST_API_KEY };
  const modify = (body) => request('POST', '/api/automation/reservations/modify', { body, headers });
  const booked = await create({ email: 'move.me@example.com', guests: 2, time: '12:00' });
  const ref = booked.body.data.reservation.referenceNumber;
  const auth = { referenceNumber: ref, email: 'move.me@example.com' };
  const row = () => getDb().prepare('SELECT r.*, t.table_number, t.capacity FROM reservations r JOIN tables t ON t.id = r.table_id WHERE reference_number = ?').get(ref);

  // Both reference and email are required; a mismatch changes nothing.
  assert.equal((await modify({ referenceNumber: ref, email: 'other@example.com', newTime: '15:00' })).status, 404);
  assert.equal((await modify(auth)).status, 400, 'no change requested');

  // Time only: keeps date, guests, reference and its table.
  const table = row().table_number;
  const moved = await modify({ ...auth, newTime: '15:00' });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.data.changed, true);
  assert.equal(moved.body.data.previous.time, '12:00');
  assert.equal(moved.body.data.reservation.time, '15:00');
  assert.equal(moved.body.data.reservation.endTime, '16:30');
  assert.equal(moved.body.data.reservation.referenceNumber, ref);
  assert.equal(row().table_number, table, 'same table kept when it is free');
  assert.equal(row().status, 'confirmed');

  // Shifting into its own old slot is allowed (the booking does not block itself).
  assert.equal((await modify({ ...auth, newTime: '15:30' })).status, 200);

  // Date and guests: 2 → 7 moves to a table that seats 7 (the 8-seater).
  const newDate = futureDate(9);
  const bigger = await modify({ ...auth, newDate, newGuests: 7 });
  assert.equal(bigger.status, 200);
  assert.equal(bigger.body.data.reservation.date, newDate);
  assert.equal(bigger.body.data.reservation.guests, 7);
  assert.ok(row().capacity >= 7);

  // More than 8 guests, closed day, past, outside hours: refused, booking unchanged.
  const before = row();
  for (const [body, code] of [
    [{ newGuests: 9 }, 'PARTY_TOO_LARGE'],
    [{ newDate: nextSunday() }, 'CLOSED_DAY'],
    [{ newDate: futureDate(-1) }, 'PAST_DATETIME'],
    [{ newTime: '21:00' }, 'EXCEEDS_CLOSING_TIME'],
  ]) {
    const res = await modify({ ...auth, ...body });
    assert.equal(res.body.error.code, code, JSON.stringify(body));
  }
  assert.deepEqual([row().start_at, row().guest_count], [before.start_at, before.guest_count]);

  // A slot with no free table for the party is refused and nothing changes.
  const blocker = await create({ email: 'blocker@example.com', guests: 8, date: newDate, time: '18:00' });
  assert.equal(blocker.status, 201);
  const clash = await modify({ ...auth, newTime: '18:30' });
  assert.equal(clash.status, 409);
  assert.equal(clash.body.error.code, 'NO_TABLE_AVAILABLE');
  assert.equal(row().start_at, before.start_at);

  // Cancelled bookings cannot be changed.
  getDb().prepare("UPDATE reservations SET status = 'cancelled' WHERE reference_number = ?").run(ref);
  assert.equal((await modify({ ...auth, newTime: '10:00' })).body.error.code, 'NOT_MODIFIABLE');
});
