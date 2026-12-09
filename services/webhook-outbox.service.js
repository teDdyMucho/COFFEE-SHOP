'use strict';

/**
 * Reliable delivery of reservation events to the n8n reservation webhook
 * (N8N_RESERVATION_WEBHOOK_URL), which keeps the Google Sheet record.
 *
 * Every event is first written to the `webhook_outbox` table and then sent.
 * If n8n cannot be reached or answers with an error, the event stays in the
 * table and is retried with increasing delays (1, 5, 15, 30 minutes, then
 * hourly) for up to 7 days. Events for the same reservation are delivered in
 * order, so an old "created" event can never overwrite a newer status.
 *
 * Nothing here can block or undo a booking: the reservation is saved before
 * an event is queued, and these functions never throw.
 */

const config = require('../config');
const { getDb, nowIso } = require('../database/db');
const logger = require('../utils/logger');
const { sendReservationWebhook } = require('./n8n.service');

const RETRY_DELAYS_MINUTES = [1, 5, 15, 30, 60];
const GIVE_UP_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const BATCH_SIZE = 25;
const KEEP_DELIVERED_DAYS = 7;

let processing = null;
let rerunRequested = false;

function buildPayload(event, record) {
  return {
    event,
    referenceNumber: record.referenceNumber,
    firstName: record.firstName,
    lastName: record.lastName,
    customerName: record.customerName,
    email: record.email,
    phone: record.phone,
    date: record.date,
    time: record.time,
    endTime: record.endTime,
    guests: record.guests,
    specialRequests: record.specialRequests || '',
    status: record.status,
    statusLabel: record.statusLabel,
    tableNumber: record.tableNumber,
    source: record.source,
    startAt: record.startAt,
    endAt: record.endAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    timezone: config.timezone,
  };
}

function isConfigured() {
  return Boolean(config.n8n.reservationWebhookUrl);
}

/** Adds one event to the queue. Returns the outbox row id, or null when not configured. */
function enqueue(event, record) {
  if (!isConfigured()) return null;
  // 'reservation.created' → 'created'. 'reservation.synced' (backfill) is always allowed.
  const kind = event.replace(/^reservation\./, '');
  if (kind !== 'synced' && !config.n8n.reservationWebhookEvents.includes(kind)) return null;
  try {
    const now = nowIso();
    const result = getDb()
      .prepare(
        `INSERT INTO webhook_outbox (reservation_id, event, payload, attempts, next_attempt_at, created_at)
         VALUES (?, ?, ?, 0, ?, ?)`
      )
      .run(record.id, event, JSON.stringify(buildPayload(event, record)), now, now);
    return Number(result.lastInsertRowid);
  } catch (error) {
    logger.error('webhook_outbox.enqueue_failed', error, { reservationId: record.id });
    return null;
  }
}

function retryDelayMs(attempts) {
  const minutes = RETRY_DELAYS_MINUTES[Math.min(attempts - 1, RETRY_DELAYS_MINUTES.length - 1)];
  return minutes * 60 * 1000;
}

async function processBatch(now) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT * FROM webhook_outbox
        WHERE delivered_at IS NULL AND gave_up_at IS NULL
        ORDER BY id
        LIMIT ?`
    )
    .all(BATCH_SIZE * 4);

  const summary = { delivered: 0, failed: 0, gaveUp: 0, waiting: 0 };
  const blocked = new Set(); // reservations with an earlier undelivered event
  let sent = 0;

  for (const row of rows) {
    if (blocked.has(row.reservation_id)) {
      summary.waiting += 1;
      continue;
    }
    if (row.next_attempt_at > now.toISOString() || sent >= BATCH_SIZE) {
      blocked.add(row.reservation_id);
      summary.waiting += 1;
      continue;
    }

    sent += 1;
    const result = await sendReservationWebhook(JSON.parse(row.payload));
    const attempts = row.attempts + 1;
    const logFields = { webhookEvent: row.event, reservationId: row.reservation_id, attempts };

    if (result.delivered) {
      db.prepare('UPDATE webhook_outbox SET attempts = ?, delivered_at = ?, last_error = NULL WHERE id = ?').run(
        attempts,
        nowIso(),
        row.id
      );
      logger.info('n8n.reservation_webhook_delivered', { ...logFields, status: result.status });
      summary.delivered += 1;
      continue;
    }

    const error = result.status ? `HTTP ${result.status}` : result.reason;
    blocked.add(row.reservation_id);
    if (now.getTime() - new Date(row.created_at).getTime() > GIVE_UP_AFTER_MS) {
      db.prepare('UPDATE webhook_outbox SET attempts = ?, last_error = ?, gave_up_at = ? WHERE id = ?').run(
        attempts,
        error,
        nowIso(),
        row.id
      );
      logger.warn('n8n.reservation_webhook_gave_up', { ...logFields, error });
      summary.gaveUp += 1;
    } else {
      const next = new Date(now.getTime() + retryDelayMs(attempts)).toISOString();
      db.prepare('UPDATE webhook_outbox SET attempts = ?, last_error = ?, next_attempt_at = ? WHERE id = ?').run(
        attempts,
        error,
        next,
        row.id
      );
      logger.warn('n8n.reservation_webhook_failed', { ...logFields, error, nextAttemptAt: next });
      summary.failed += 1;
    }
    // n8n could not be reached at all: the rest would fail the same way, so
    // leave them for the next retry instead of waiting on every connection.
    if (!result.status) break;
  }
  return summary;
}

/**
 * Sends every queued event that is due. Only one run at a time: a call made
 * while a run is in progress waits for it, and that run then goes round once
 * more so events queued in the meantime are not left until the next tick.
 * @param {{ force?: boolean }} [options] force: ignore retry delays (send everything now)
 */
function processQueue({ force = false } = {}) {
  if (!isConfigured()) return Promise.resolve({ delivered: 0, failed: 0, gaveUp: 0, waiting: 0 });
  if (processing) {
    rerunRequested = true;
    return processing;
  }
  processing = (async () => {
    try {
      if (force) {
        getDb()
          .prepare('UPDATE webhook_outbox SET next_attempt_at = ? WHERE delivered_at IS NULL AND gave_up_at IS NULL')
          .run(nowIso());
      }
      const total = { delivered: 0, failed: 0, gaveUp: 0, waiting: 0 };
      do {
        rerunRequested = false;
        const summary = await processBatch(new Date());
        total.delivered += summary.delivered;
        total.failed += summary.failed;
        total.gaveUp += summary.gaveUp;
        total.waiting = summary.waiting;
      } while (rerunRequested);
      return total;
    } catch (error) {
      logger.error('webhook_outbox.process_failed', error);
      return { delivered: 0, failed: 0, gaveUp: 0, waiting: 0, error: error.message };
    } finally {
      processing = null;
    }
  })();
  return processing;
}

/**
 * Queues a reservation event and starts sending straight away (without
 * delaying the caller). Never throws.
 * @param {'reservation.created'|'reservation.status_changed'|'reservation.synced'} event
 * @param {object} record full reservation (reservation.service toAdminView)
 */
function notify(event, record) {
  if (enqueue(event, record) === null) return Promise.resolve(null);
  return processQueue();
}

/** Counts for monitoring. */
function status() {
  const db = getDb();
  const count = (where) => db.prepare(`SELECT COUNT(*) AS n FROM webhook_outbox WHERE ${where}`).get().n;
  const lastError = db
    .prepare(
      `SELECT last_error, next_attempt_at FROM webhook_outbox
        WHERE delivered_at IS NULL AND gave_up_at IS NULL AND last_error IS NOT NULL
        ORDER BY id LIMIT 1`
    )
    .get();
  return {
    configured: isConfigured(),
    pending: count('delivered_at IS NULL AND gave_up_at IS NULL'),
    delivered: count('delivered_at IS NOT NULL'),
    gaveUp: count('gave_up_at IS NOT NULL'),
    lastError: lastError ? lastError.last_error : null,
    nextAttemptAt: lastError ? lastError.next_attempt_at : null,
  };
}

/** Deletes delivered events (they hold customer details) after a few days. */
function pruneDelivered(now = new Date()) {
  const cutoff = new Date(now.getTime() - KEEP_DELIVERED_DAYS * 24 * 60 * 60 * 1000).toISOString();
  return getDb()
    .prepare('DELETE FROM webhook_outbox WHERE (delivered_at IS NOT NULL AND delivered_at < ?) OR (gave_up_at IS NOT NULL AND gave_up_at < ?)')
    .run(cutoff, cutoff).changes;
}

/** Retries due events every minute. Returns a function that stops the timer. */
function startOutboxWorker(intervalMs = 60 * 1000) {
  if (!isConfigured()) return () => {};
  processQueue();
  const timer = setInterval(() => processQueue(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Wait mode: sends a new-booking event straight to n8n and waits for the
 * Respond to Webhook node. Not queued — the caller decides what to do when
 * delivery fails.
 * @returns {Promise<{ delivered: boolean, status?: number, reason?: string }>}
 */
async function deliverNow(event, record) {
  if (!isConfigured()) return { delivered: true, skipped: true };
  const result = await sendReservationWebhook(buildPayload(event, record));
  const fields = { webhookEvent: event, reservationId: record.id, mode: 'wait' };
  if (result.delivered) logger.info('n8n.reservation_webhook_delivered', { ...fields, status: result.status });
  else logger.warn('n8n.reservation_webhook_failed', { ...fields, error: result.status ? `HTTP ${result.status}` : result.reason });
  return result;
}

/** True when new bookings must wait for n8n before being confirmed. */
function waitsForWebhook() {
  return isConfigured() && config.n8n.reservationWebhookMode === 'wait' && config.n8n.reservationWebhookEvents.includes('created');
}

module.exports = { deliverNow, waitsForWebhook, buildPayload, enqueue, notify, processQueue, status, pruneDelivered, startOutboxWorker };
