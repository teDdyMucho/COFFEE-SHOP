'use strict';

const { getDb, nowIso } = require('../database/db');
const settingsService = require('./settings.service');
const { SqliteSessionStore } = require('../middleware/auth');
const logger = require('../utils/logger');
const { pruneDelivered } = require('./webhook-outbox.service');

const ANONYMISED_EMAIL = 'removed@anonymised.invalid';
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Configurable customer-data retention. Reservations that ended more than
 * `data_retention_days` ago have their personal details removed; the row
 * itself (date, table, party size, status) is kept so statistics stay intact.
 * A value of 0 disables the job.
 *
 * @returns {number} reservations anonymised
 */
function anonymiseExpiredReservations(now = new Date()) {
  const { dataRetentionDays } = settingsService.getOperatingRules();
  if (!Number.isInteger(dataRetentionDays) || dataRetentionDays <= 0) return 0;

  const cutoff = new Date(now.getTime() - dataRetentionDays * DAY_MS).toISOString();
  return getDb()
    .prepare(
      `UPDATE reservations
          SET first_name = 'Removed', last_name = '(retention policy)', email = ?, phone = '',
              special_requests = NULL, idempotency_key = NULL, updated_at = ?
        WHERE end_at < ? AND email <> ?`
    )
    .run(ANONYMISED_EMAIL, nowIso(), cutoff, ANONYMISED_EMAIL).changes;
}

function runOnce() {
  try {
    const anonymised = anonymiseExpiredReservations();
    const sessions = SqliteSessionStore.prune();
    pruneDelivered();
    if (anonymised || sessions) logger.info('retention.completed', { anonymised, expiredSessions: sessions });
  } catch (error) {
    logger.error('retention.failed', error);
  }
}

/** Runs the job now and then once a day. Returns a function that stops it. */
function startRetentionJob() {
  runOnce();
  const timer = setInterval(runOnce, DAY_MS);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { anonymiseExpiredReservations, startRetentionJob, ANONYMISED_EMAIL };
