'use strict';

/**
 * Shared test harness. Requiring this file configures an isolated environment
 * (temporary database, test credentials) BEFORE any application module loads,
 * then exposes helpers to start a real HTTP server on an ephemeral port.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const TEST_ADMIN = { username: 'test-admin', email: 'admin@test.example', password: 'correct-horse-battery-staple' };
const TEST_API_KEY = 'test-automation-key-0123456789abcdef';

const dbFile = path.join(os.tmpdir(), `daily-brew-test-${process.pid}-${crypto.randomBytes(4).toString('hex')}.sqlite`);

Object.assign(process.env, {
  NODE_ENV: 'test',
  PORT: '0',
  APP_TIMEZONE: 'Asia/Manila',
  DATABASE_PATH: dbFile,
  SESSION_SECRET: 'test-session-secret-test-session-secret',
  ADMIN_USERNAME: TEST_ADMIN.username,
  ADMIN_EMAIL: TEST_ADMIN.email,
  ADMIN_INITIAL_PASSWORD: TEST_ADMIN.password,
  AUTOMATION_API_KEY: TEST_API_KEY,
  N8N_WEBHOOK_URL: '',
  PUBLIC_BASE_URL: '',
  N8N_RESERVATION_WEBHOOK_URL: '',
  N8N_RESERVATION_WEBHOOK_SEND_AUTH: 'false',
  N8N_RESERVATION_WEBHOOK_EVENTS: 'created,status_changed,updated',
  N8N_RESERVATION_WEBHOOK_MODE: 'background',
  N8N_WEBHOOK_AUTH_TOKEN: '',
  N8N_WEBHOOK_AUTH_HEADER: 'X-Webhook-Token',
  N8N_TIMEOUT_MS: '30000',
  RESERVATION_DURATION_MINUTES: '90',
  CORS_ALLOWED_ORIGINS: '',
  TRUST_PROXY: '0',
});

const config = require('../config');
const { getDb, closeDb } = require('../database/db');
const { initialiseDatabase } = require('../database/seed');
const { createApp } = require('../app');
const { toZoned } = require('../utils/time');

// Generous limits by default; individual tests lower the one they exercise.
for (const name of Object.keys(config.rateLimits)) config.rateLimits[name].limit = 100000;

const servers = [];

/**
 * Starts the application on a random port.
 * @param {{ rateLimits?: object }} [options] per-limiter overrides, e.g. { reservationLookup: 3 }
 */
async function startServer(options = {}) {
  getDb();
  await initialiseDatabase();

  const previous = {};
  for (const [name, limit] of Object.entries(options.rateLimits || {})) {
    previous[name] = config.rateLimits[name].limit;
    config.rateLimits[name].limit = limit;
  }
  const app = createApp();
  for (const [name, limit] of Object.entries(previous)) config.rateLimits[name].limit = limit;

  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  /** Performs a request and returns { status, body, headers }. */
  async function request(method, urlPath, { body, headers = {}, raw } = {}) {
    const init = { method, headers: { ...headers }, redirect: 'manual' };
    if (raw !== undefined) {
      init.body = raw;
    } else if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(baseUrl + urlPath, init);
    const text = await response.text();
    let parsed = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: response.status, body: parsed, headers: response.headers };
  }

  return { baseUrl, request, server };
}

/** Closes every server, the database connection and the temporary files. */
async function shutdown() {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          server.closeAllConnections();
          server.close(resolve);
        })
    )
  );
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbFile + suffix, { force: true });
}

const DAY_MS = 24 * 60 * 60 * 1000;
const isSunday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay() === 0;

/**
 * YYYY-MM-DD in the shop timezone. For positive `days` this is the n-th day
 * from today on which the café is open (Sundays are skipped), so different
 * arguments always give different, bookable dates. Zero or negative values
 * are plain calendar offsets.
 */
function futureDate(days) {
  if (days <= 0) return toZoned(new Date(Date.now() + days * DAY_MS)).date;
  let offset = 0;
  for (let open = 0; open < days; ) {
    offset += 1;
    if (!isSunday(toZoned(new Date(Date.now() + offset * DAY_MS)).date)) open += 1;
  }
  return toZoned(new Date(Date.now() + offset * DAY_MS)).date;
}

/** The next Sunday strictly after today (shop timezone). */
function nextSunday() {
  for (let offset = 1; offset <= 7; offset += 1) {
    const date = toZoned(new Date(Date.now() + offset * DAY_MS)).date;
    if (isSunday(date)) return date;
  }
  throw new Error('unreachable');
}

let customerCounter = 0;

/** A valid reservation request body; override any field. */
function reservationBody(overrides = {}) {
  customerCounter += 1;
  return {
    firstName: 'Maria',
    lastName: 'Santos',
    email: `guest${customerCounter}@example.com`,
    // Unique per customer: one person (email or phone) cannot hold overlapping bookings.
    phone: `+63 917 ${String(1000000 + customerCounter).slice(1, 4)} ${String(customerCounter).padStart(4, '0')}`,
    date: futureDate(7),
    time: '12:00',
    guests: 2,
    ...overrides,
  };
}

/** Signs in as the test administrator; returns headers for authenticated requests. */
async function loginAsAdmin(request) {
  const response = await request('POST', '/api/admin/login', {
    body: { username: TEST_ADMIN.username, password: TEST_ADMIN.password },
  });
  if (response.status !== 200) throw new Error(`Admin login failed: ${response.status}`);
  const cookie = response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
  return { Cookie: cookie, 'X-CSRF-Token': response.body.data.csrfToken };
}

module.exports = {
  TEST_ADMIN,
  TEST_API_KEY,
  dbFile,
  config,
  getDb,
  startServer,
  shutdown,
  futureDate,
  nextSunday,
  reservationBody,
  loginAsAdmin,
};
