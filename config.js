'use strict';

/**
 * Central configuration. Every environment variable is read here and nowhere
 * else, so nothing in /public can ever see a secret.
 */

const path = require('node:path');
const crypto = require('node:crypto');

require('dotenv').config({ quiet: true });

const env = process.env;
const nodeEnv = env.NODE_ENV || 'development';
const isProduction = nodeEnv === 'production';
const isTest = nodeEnv === 'test';

function intFromEnv(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Environment variable ${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function resolveDatabasePath(raw) {
  if (raw === ':memory:') return raw;
  return path.resolve(__dirname, raw);
}

function validateTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    throw new Error(`APP_TIMEZONE "${tz}" is not a valid IANA timezone.`);
  }
}

const problems = [];

let sessionSecret = env.SESSION_SECRET || '';
if (!sessionSecret) {
  if (isProduction) {
    problems.push('SESSION_SECRET is required in production.');
  } else {
    // Development convenience only: a random per-process secret. Admin
    // sessions will not survive a restart until SESSION_SECRET is set.
    sessionSecret = crypto.randomBytes(32).toString('hex');
  }
} else if (isProduction && sessionSecret.length < 32) {
  problems.push('SESSION_SECRET must be at least 32 characters in production.');
}

const automationApiKey = env.AUTOMATION_API_KEY || '';
if (isProduction && automationApiKey && automationApiKey.length < 24) {
  problems.push('AUTOMATION_API_KEY must be at least 24 characters in production.');
}

const webhookUrl = (env.N8N_WEBHOOK_URL || '').trim();
if (webhookUrl) {
  try {
    const parsed = new URL(webhookUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('bad protocol');
  } catch {
    problems.push('N8N_WEBHOOK_URL must be a valid http(s) URL.');
  }
}

const reservationWebhookUrl = (env.N8N_RESERVATION_WEBHOOK_URL || '').trim();
if (reservationWebhookUrl) {
  try {
    const parsed = new URL(reservationWebhookUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('bad protocol');
  } catch {
    problems.push('N8N_RESERVATION_WEBHOOK_URL must be a valid http(s) URL.');
  }
}

const RESERVATION_WEBHOOK_EVENTS = ['created', 'status_changed', 'updated'];
const reservationWebhookEvents = (env.N8N_RESERVATION_WEBHOOK_EVENTS || 'created,status_changed,updated')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
for (const value of reservationWebhookEvents) {
  if (!RESERVATION_WEBHOOK_EVENTS.includes(value)) {
    problems.push(`N8N_RESERVATION_WEBHOOK_EVENTS may only contain: ${RESERVATION_WEBHOOK_EVENTS.join(', ')}.`);
  }
}

const reservationWebhookMode = (env.N8N_RESERVATION_WEBHOOK_MODE || 'wait').trim();
if (!['wait', 'background'].includes(reservationWebhookMode)) {
  problems.push('N8N_RESERVATION_WEBHOOK_MODE must be "wait" or "background".');
}

const publicBaseUrl = (env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
if (publicBaseUrl) {
  try {
    const parsed = new URL(publicBaseUrl);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.pathname !== '/') throw new Error('bad');
  } catch {
    problems.push('PUBLIC_BASE_URL must be an http(s) origin such as https://cafe.example.com (no path).');
  }
}

if (problems.length) {
  throw new Error(`Invalid configuration:\n - ${problems.join('\n - ')}`);
}

const config = {
  env: nodeEnv,
  isProduction,
  isTest,
  port: intFromEnv('PORT', 3000, { min: 0, max: 65535 }),
  timezone: validateTimezone(env.APP_TIMEZONE || 'Asia/Manila'),
  databasePath: resolveDatabasePath(env.DATABASE_PATH || './database/coffee-shop.sqlite'),
  trustProxy: intFromEnv('TRUST_PROXY', 0, { min: 0, max: 10 }),
  corsAllowedOrigins: (env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/$/, ''))
    .filter(Boolean),

  n8n: {
    webhookUrl,
    // Optional: every reservation made with the website form is also sent here.
    reservationWebhookUrl,
    reservationWebhookSendAuth: env.N8N_RESERVATION_WEBHOOK_SEND_AUTH === 'true',
    // 'created' = new bookings; 'status_changed' = staff confirm / cancel / complete / no-show.
    reservationWebhookEvents,
    // 'wait': a new booking is confirmed only after n8n's Respond to Webhook node
    //   answers; if n8n fails, the booking is removed and the customer asked to retry.
    // 'background': confirm immediately and deliver to n8n afterwards (with retries).
    reservationWebhookMode,
    authToken: env.N8N_WEBHOOK_AUTH_TOKEN || '',
    authHeader: env.N8N_WEBHOOK_AUTH_HEADER || 'X-Webhook-Token',
    timeoutMs: intFromEnv('N8N_TIMEOUT_MS', 30000, { min: 100, max: 120000 }),
  },

  automationApiKey,

  // Public address of this website, sent to the n8n chatbot so its tools can
  // call /api/automation/*. Empty = not sent (tools cannot reach the site).
  publicBaseUrl,

  session: {
    secret: sessionSecret,
    ttlMinutes: intFromEnv('SESSION_TTL_MINUTES', 120, { min: 5, max: 1440 }),
    cookieName: 'dbc.sid',
  },

  // Used only while provisioning the first administrator account.
  adminBootstrap: {
    username: env.ADMIN_USERNAME || '',
    email: env.ADMIN_EMAIL || '',
    initialPassword: env.ADMIN_INITIAL_PASSWORD || '',
  },

  defaultReservationDurationMinutes: intFromEnv('RESERVATION_DURATION_MINUTES', 90, {
    min: 15,
    max: 480,
  }),

  // Requests allowed per window. Overridable from tests.
  rateLimits: {
    api: { windowMs: 15 * 60 * 1000, limit: 600 },
    reservationCreate: { windowMs: 60 * 60 * 1000, limit: 20 },
    reservationLookup: { windowMs: 15 * 60 * 1000, limit: 10 },
    chat: { windowMs: 60 * 1000, limit: 20 },
    login: { windowMs: 15 * 60 * 1000, limit: 5 },
    automation: { windowMs: 60 * 1000, limit: 120 },
  },
};

module.exports = config;
