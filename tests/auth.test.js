'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  startServer, shutdown, getDb, config, TEST_ADMIN, loginAsAdmin, reservationBody, futureDate,
} = require('./helpers');
const { anonymiseExpiredReservations } = require('../services/retention.service');

let request;

before(async () => {
  ({ request } = await startServer());
});
after(shutdown);

const login = (username, password, target = request) =>
  target('POST', '/api/admin/login', { body: { username, password } });

test('the administrator is provisioned from the environment with a bcrypt hash', () => {
  const admins = getDb().prepare('SELECT * FROM admins').all();
  assert.equal(admins.length, 1);
  assert.equal(admins[0].username, TEST_ADMIN.username);
  assert.match(admins[0].password_hash, /^\$2[aby]\$\d{2}\$.{53}$/);
  assert.ok(!admins[0].password_hash.includes(TEST_ADMIN.password));
});

test('QA-020 every admin endpoint rejects unauthenticated requests', async () => {
  const endpoints = [
    ['GET', '/api/admin/session'],
    ['GET', '/api/admin/dashboard'],
    ['GET', '/api/admin/reservations'],
    ['PATCH', '/api/admin/reservations/1'],
    ['POST', '/api/admin/menu'],
    ['PATCH', '/api/admin/menu/1'],
    ['DELETE', '/api/admin/menu/1'],
    ['GET', '/api/admin/tables'],
    ['POST', '/api/admin/tables'],
    ['PATCH', '/api/admin/tables/1'],
    ['DELETE', '/api/admin/tables/1'],
    ['GET', '/api/admin/tables/1/reservations'],
    ['GET', '/api/admin/settings'],
    ['PATCH', '/api/admin/settings'],
    ['POST', '/api/admin/logout'],
  ];
  for (const [method, url] of endpoints) {
    const res = await request(method, url, { body: method === 'GET' || method === 'DELETE' ? undefined : {} });
    assert.equal(res.status, 401, `${method} ${url}`);
    assert.equal(res.body.error.code, 'UNAUTHORIZED');
    assert.equal(res.body.data, undefined);
  }
  // A forged cookie is not a session.
  const forged = await request('GET', '/api/admin/dashboard', { headers: { Cookie: `${config.session.cookieName}=s%3Aforged.signature` } });
  assert.equal(forged.status, 401);
});

test('the admin page redirects to the sign-in page without a session', async () => {
  for (const url of ['/admin', '/admin.html']) {
    const res = await request('GET', url);
    assert.equal(res.status, 302, url);
    assert.equal(res.headers.get('location'), '/login');
  }
  assert.equal((await request('GET', '/login')).status, 200);
});

test('there is no public administrator registration', async () => {
  for (const url of ['/api/admin/register', '/api/admin/signup', '/api/admin/admins', '/api/register']) {
    const res = await request('POST', url, { body: { username: 'evil', email: 'evil@example.com', password: 'longenoughpassword' } });
    assert.ok([401, 404].includes(res.status), `${url} → ${res.status}`);
  }
  assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM admins').get().n, 1);
});

test('invalid credentials are rejected with one generic message', async () => {
  const wrongPassword = await login(TEST_ADMIN.username, 'wrong-password');
  const unknownUser = await login('nobody', TEST_ADMIN.password);
  const injection = await login("' OR '1'='1' --", "' OR '1'='1");
  const empty = await login(TEST_ADMIN.username, '');
  for (const res of [wrongPassword, unknownUser, injection, empty]) {
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'INVALID_CREDENTIALS');
    assert.equal(res.headers.getSetCookie().length, 0);
  }
  assert.deepEqual(wrongPassword.body, unknownUser.body);
});

test('QA-019 valid credentials open an authenticated session', async () => {
  const res = await login(TEST_ADMIN.username, TEST_ADMIN.password);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.admin.username, TEST_ADMIN.username);
  assert.match(res.body.data.csrfToken, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(res.body).includes('password'));

  const [cookie] = res.headers.getSetCookie();
  assert.match(cookie, new RegExp(`^${config.session.cookieName.replace('.', '\\.')}=`));
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.match(cookie, /Expires=/i); // sessions expire

  const headers = { Cookie: cookie.split(';')[0] };
  const dashboard = await request('GET', '/api/admin/dashboard', { headers });
  assert.equal(dashboard.status, 200);
  const page = await request('GET', '/admin', { headers });
  assert.equal(page.status, 200);
  assert.match(page.body, /Business Settings/);

  // Email works as the identifier too.
  assert.equal((await login(TEST_ADMIN.email.toUpperCase(), TEST_ADMIN.password)).status, 200);
});

test('state-changing admin requests require the CSRF token', async () => {
  const auth = await loginAsAdmin(request);
  const cookieOnly = { Cookie: auth.Cookie };

  const missing = await request('PATCH', '/api/admin/settings', { headers: cookieOnly, body: { tagline: 'CSRF' } });
  assert.equal(missing.status, 403);
  assert.equal(missing.body.error.code, 'CSRF_TOKEN_INVALID');
  const wrong = await request('PATCH', '/api/admin/settings', { headers: { ...cookieOnly, 'X-CSRF-Token': 'f'.repeat(64) }, body: { tagline: 'CSRF' } });
  assert.equal(wrong.status, 403);
  const deleteAttempt = await request('DELETE', '/api/admin/menu/1', { headers: cookieOnly });
  assert.equal(deleteAttempt.status, 403);
  assert.equal(getDb().prepare("SELECT setting_value AS v FROM business_settings WHERE setting_key = 'tagline'").get().v, 'Good Coffee. Better Moments.');

  // Cross-site HTML forms cannot send JSON.
  const form = await request('POST', '/api/admin/logout', { headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' }, raw: 'a=b' });
  assert.equal(form.status, 400);

  assert.equal((await request('GET', '/api/admin/settings', { headers: cookieOnly })).status, 200);
  const ok = await request('PATCH', '/api/admin/settings', { headers: auth, body: { tagline: 'Good Coffee. Better Moments.' } });
  assert.equal(ok.status, 200);
});

test('logging out invalidates the session on the server', async () => {
  const auth = await loginAsAdmin(request);
  assert.equal((await request('GET', '/api/admin/session', { headers: auth })).status, 200);
  const sessionsBefore = getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get().n;

  const out = await request('POST', '/api/admin/logout', { headers: auth, body: {} });
  assert.equal(out.status, 200);
  assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get().n, sessionsBefore - 1);

  // Replaying the old cookie no longer works.
  assert.equal((await request('GET', '/api/admin/session', { headers: auth })).status, 401);
  assert.equal((await request('GET', '/admin', { headers: auth })).status, 302);
});

test('sessions expire and deactivated administrators lose access', async () => {
  const auth = await loginAsAdmin(request);
  const sid = decodeURIComponent(auth.Cookie.split('=')[1]).slice(2).split('.')[0];
  assert.ok(getDb().prepare('SELECT 1 AS ok FROM sessions WHERE sid = ?').get(sid), 'session is persisted in SQLite');

  getDb().prepare('UPDATE admins SET is_active = 0').run();
  assert.equal((await request('GET', '/api/admin/dashboard', { headers: auth })).status, 401);
  assert.equal((await login(TEST_ADMIN.username, TEST_ADMIN.password)).status, 401);
  getDb().prepare('UPDATE admins SET is_active = 1').run();
  assert.equal((await request('GET', '/api/admin/dashboard', { headers: auth })).status, 200);

  getDb().prepare('UPDATE sessions SET expires_at = ? WHERE sid = ?').run(Date.now() - 1000, sid);
  assert.equal((await request('GET', '/api/admin/dashboard', { headers: auth })).status, 401);
});

test('login attempts are rate-limited', async () => {
  const limited = await startServer({ rateLimits: { login: 3 } });
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await login(TEST_ADMIN.username, 'bad-password', limited.request)).status, 401);
  }
  const blocked = await login(TEST_ADMIN.username, TEST_ADMIN.password, limited.request);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error.code, 'RATE_LIMITED');
});

test('FR-009 dashboard statistics reflect current records', async () => {
  const auth = await loginAsAdmin(request);
  const stats = async () => (await request('GET', '/api/admin/dashboard', { headers: auth })).body.data.statistics;
  const before = await stats();
  assert.equal(before.totalMenuItems, getDb().prepare('SELECT COUNT(*) AS n FROM menu_items').get().n);
  assert.equal(before.soldOutProducts, getDb().prepare('SELECT COUNT(*) AS n FROM menu_items WHERE is_available = 0').get().n);
  assert.equal(before.availableTables, 10);

  const booked = await request('POST', '/api/reservations', { body: reservationBody({ date: futureDate(4) }) });
  assert.equal(booked.status, 201);
  const afterBooking = await stats();
  assert.equal(afterBooking.totalReservations, before.totalReservations + 1);
  assert.equal(afterBooking.upcomingReservations, before.upcomingReservations + 1);
  assert.equal(afterBooking.confirmedReservations, before.confirmedReservations + 1);

  const id = getDb().prepare('SELECT id FROM reservations WHERE reference_number = ?').get(booked.body.data.reservation.referenceNumber).id;
  await request('PATCH', `/api/admin/reservations/${id}`, { headers: auth, body: { status: 'cancelled' } });
  const afterCancel = await stats();
  assert.equal(afterCancel.cancelledReservations, before.cancelledReservations + 1);
  assert.equal(afterCancel.upcomingReservations, before.upcomingReservations);
});

test('FR-011 reservations can be listed, searched, filtered and moved through valid statuses only', async () => {
  const auth = await loginAsAdmin(request);
  getDb().exec('DELETE FROM reservations');
  const date = futureDate(5);
  const a = await request('POST', '/api/reservations', { body: reservationBody({ date, firstName: 'Andres', lastName: 'Bonifacio', email: 'andres@example.com', time: '10:00' }) });
  const b = await request('POST', '/api/reservations', { body: reservationBody({ date: futureDate(6), firstName: 'Gabriela', lastName: 'Silang', time: '11:00' }) });
  const refA = a.body.data.reservation.referenceNumber;

  const all = await request('GET', '/api/admin/reservations', { headers: auth });
  assert.equal(all.body.data.pagination.total, 2);
  assert.equal(all.body.data.reservations[0].email.includes('@'), true);

  for (const [query, expected] of [
    ['search=bonifacio', 1], ['search=andres%40example.com', 1], [`search=${refA}`, 1], ['search=%2B63%20917', 2],
    [`date=${date}`, 1], ['status=confirmed', 2], ['status=cancelled', 0], [`date=${date}&status=confirmed&search=Silang`, 0],
  ]) {
    const res = await request('GET', `/api/admin/reservations?${query}`, { headers: auth });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.pagination.total, expected, query);
  }
  assert.equal((await request('GET', '/api/admin/reservations?status=bogus', { headers: auth })).status, 400);

  const idA = all.body.data.reservations.find((r) => r.referenceNumber === refA).id;
  const patch = (id, status) => request('PATCH', `/api/admin/reservations/${id}`, { headers: auth, body: { status } });

  // Not started yet → cannot be completed or marked no-show.
  for (const status of ['completed', 'no_show', 'pending']) {
    const res = await patch(idA, status);
    assert.equal(res.status, 409, status);
    assert.equal(res.body.error.code, 'INVALID_STATUS_TRANSITION');
  }
  assert.equal((await patch(idA, 'archived')).status, 400);
  assert.equal((await patch(999999, 'cancelled')).status, 404);

  // Pending → Confirmed.
  getDb().prepare("UPDATE reservations SET status = 'pending' WHERE id = ?").run(idA);
  const confirmed = await patch(idA, 'confirmed');
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.data.reservation.status, 'confirmed');

  // Once the reservation has started it can be completed / marked no-show.
  getDb().prepare('UPDATE reservations SET start_at = ?, end_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 3600e3).toISOString(), new Date(Date.now() + 1800e3).toISOString(), idA);
  assert.equal((await patch(idA, 'completed')).status, 200);
  // Final statuses cannot change again.
  for (const status of ['confirmed', 'cancelled', 'no_show']) {
    assert.equal((await patch(idA, status)).status, 409, `completed → ${status}`);
  }

  const idB = getDb().prepare('SELECT id FROM reservations WHERE reference_number = ?').get(b.body.data.reservation.referenceNumber).id;
  assert.equal((await patch(idB, 'cancelled')).status, 200);
  assert.equal((await patch(idB, 'confirmed')).status, 409);
  assert.equal(getDb().prepare('SELECT status FROM reservations WHERE id = ?').get(idB).status, 'cancelled');
});

test('FR-012 table management protects existing reservations', async () => {
  const auth = await loginAsAdmin(request);
  getDb().exec('DELETE FROM reservations');
  const send = (method, url, body) => request(method, url, { headers: auth, body });

  const created = await send('POST', '/api/admin/tables', { tableNumber: 'Patio 01', capacity: 10 });
  assert.equal(created.status, 201);
  const table = created.body.data.table;
  assert.equal((await send('POST', '/api/admin/tables', { tableNumber: 'Patio 01', capacity: 4 })).status, 409);
  for (const body of [{ tableNumber: '', capacity: 2 }, { tableNumber: 'Bad', capacity: 0 }, { tableNumber: 'Bad', capacity: 'many' }, { capacity: 2 }]) {
    assert.equal((await send('POST', '/api/admin/tables', body)).status, 400, JSON.stringify(body));
  }

  // The new table immediately raises the bookable party size.
  const booked = await request('POST', '/api/reservations', { body: reservationBody({ guests: 10, date: futureDate(3) }) });
  assert.equal(booked.status, 201);
  assert.equal(booked.body.data.reservation.tableNumber, 'Patio 01');

  const assigned = await send('GET', `/api/admin/tables/${table.id}/reservations`);
  assert.equal(assigned.body.data.reservations.length, 1);
  assert.equal((await send('GET', '/api/admin/tables')).body.data.tables.find((t) => t.id === table.id).upcomingReservations, 1);

  // Capacity cannot drop below an existing party; the table cannot be deleted.
  const shrink = await send('PATCH', `/api/admin/tables/${table.id}`, { capacity: 8 });
  assert.equal(shrink.status, 409);
  assert.equal(shrink.body.error.code, 'CAPACITY_BELOW_EXISTING_RESERVATION');
  assert.equal((await send('PATCH', `/api/admin/tables/${table.id}`, { capacity: 12, tableNumber: 'Patio A' })).status, 200);
  const del = await send('DELETE', `/api/admin/tables/${table.id}`);
  assert.equal(del.status, 409);
  assert.equal(del.body.error.code, 'TABLE_HAS_UPCOMING_RESERVATIONS');

  // Deactivating keeps the reservation but blocks new ones.
  assert.equal((await send('PATCH', `/api/admin/tables/${table.id}`, { isActive: false })).status, 200);
  assert.equal(getDb().prepare("SELECT status FROM reservations WHERE table_id = ?").get(table.id).status, 'confirmed');
  const blocked = await request('POST', '/api/reservations', { body: reservationBody({ guests: 10, date: futureDate(4) }) });
  assert.equal(blocked.status, 400);

  // Once the reservation is resolved and removed from history, deletion works.
  const id = getDb().prepare('SELECT id FROM reservations WHERE table_id = ?').get(table.id).id;
  await send('PATCH', `/api/admin/reservations/${id}`, { status: 'cancelled' });
  const history = await send('DELETE', `/api/admin/tables/${table.id}`);
  assert.equal(history.body.error.code, 'TABLE_HAS_RESERVATION_HISTORY');
  getDb().exec('DELETE FROM reservations');
  assert.equal((await send('DELETE', `/api/admin/tables/${table.id}`)).status, 200);
});

test('FR-013 business settings are validated and reflected publicly', async () => {
  const auth = await loginAsAdmin(request);
  const patch = (body) => request('PATCH', '/api/admin/settings', { headers: auth, body });

  const saved = await patch({ shop_name: 'Brew & Co.', phone: '+63 2 8123 4567', opening_time: '09:00', closing_time: '21:00', reservation_duration_minutes: 60, instagram_url: 'https://www.instagram.com/brewco' });
  assert.equal(saved.status, 200);
  const info = (await request('GET', '/api/business-info')).body.data;
  assert.equal(info.name, 'Brew & Co.');
  assert.equal(info.openingTime, '09:00');
  assert.equal(info.closingTime, '21:00');
  assert.equal(info.reservationDurationMinutes, 60);
  assert.equal(info.social.instagram, 'https://www.instagram.com/brewco');

  // New rules apply to bookings at once.
  getDb().exec('DELETE FROM reservations');
  assert.equal((await request('POST', '/api/reservations', { body: reservationBody({ time: '08:00' }) })).status, 400);
  const lastSeating = await request('POST', '/api/reservations', { body: reservationBody({ time: '20:00' }) });
  assert.equal(lastSeating.status, 201);
  assert.equal(lastSeating.body.data.reservation.endTime, '21:00');

  // Manual confirmation mode produces Pending reservations.
  await patch({ auto_confirm_reservations: false });
  const pending = await request('POST', '/api/reservations', { body: reservationBody({ time: '12:00' }) });
  assert.equal(pending.body.data.reservation.status, 'pending');

  for (const body of [
    { opening_time: '22:00' }, { closing_time: '08:30' }, { reservation_duration_minutes: 5 }, { reservation_duration_minutes: 900 },
    { email: 'nope' }, { shop_name: '' }, { facebook_url: 'javascript:alert(1)' }, { opening_time: '9am' }, { unknown_key: 'x' },
  ]) {
    assert.equal((await patch(body)).status, 400, JSON.stringify(body));
  }
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM business_settings WHERE setting_key = 'unknown_key'").get().n, 0);

  await patch({ shop_name: 'The Daily Brew Café', opening_time: '08:00', closing_time: '22:00', reservation_duration_minutes: 90, auto_confirm_reservations: true });
});

test('customer details are anonymised after the configured retention period', async () => {
  getDb().exec('DELETE FROM reservations');
  const booked = await request('POST', '/api/reservations', { body: reservationBody({ email: 'old.guest@example.com' }) });
  const recent = await request('POST', '/api/reservations', { body: reservationBody({ time: '15:00' }) });
  const ref = booked.body.data.reservation.referenceNumber;
  getDb().prepare("UPDATE reservations SET start_at = '2020-01-01T04:00:00.000Z', end_at = '2020-01-01T05:30:00.000Z', status = 'completed' WHERE reference_number = ?").run(ref);

  assert.equal(anonymiseExpiredReservations(), 1);
  const row = getDb().prepare('SELECT * FROM reservations WHERE reference_number = ?').get(ref);
  assert.equal(row.first_name, 'Removed');
  assert.ok(!row.email.includes('old.guest'));
  assert.equal(row.phone, '');
  assert.equal(row.guest_count, 2);
  const kept = getDb().prepare('SELECT email FROM reservations WHERE reference_number = ?').get(recent.body.data.reservation.referenceNumber);
  assert.match(kept.email, /^guest\d+@example\.com$/);
  assert.equal(anonymiseExpiredReservations(), 0);

  getDb().prepare("UPDATE business_settings SET setting_value = '0' WHERE setting_key = 'data_retention_days'").run();
  getDb().prepare("UPDATE reservations SET start_at = '2020-01-01T04:00:00.000Z', end_at = '2020-01-01T05:30:00.000Z'").run();
  assert.equal(anonymiseExpiredReservations(), 0, 'retention of 0 disables the job');
});
