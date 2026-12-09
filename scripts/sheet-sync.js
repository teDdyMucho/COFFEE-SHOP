'use strict';

/**
 * Google Sheet (n8n reservation webhook) delivery tool.
 *
 *   npm run sheet:sync            send every queued event now and print the status
 *   npm run sheet:sync -- --all   also queue EVERY reservation in the database
 *                                 (event "reservation.synced"), e.g. to fill a new
 *                                 or out-of-date sheet. Safe to repeat: the n8n
 *                                 workflow updates rows by Reference Number.
 */

const config = require('../config');
const { getDb, closeDb } = require('../database/db');
const outbox = require('../services/webhook-outbox.service');
const { listReservations } = require('../services/reservation.service');

async function main() {
  if (!config.n8n.reservationWebhookUrl) {
    throw new Error('N8N_RESERVATION_WEBHOOK_URL is not set in .env.');
  }
  process.stdout.write(`Webhook: ${config.n8n.reservationWebhookUrl}\n`);

  if (process.argv.includes('--all')) {
    if (!config.n8n.reservationWebhookEvents.includes('status_changed') && !process.argv.includes('--yes')) {
      throw new Error(
        'N8N_RESERVATION_WEBHOOK_EVENTS=created suggests the sheet uses "Append Row": --all would add a second row for every ' +
          'reservation already in the sheet. Clear the sheet first and re-run with --all --yes.'
      );
    }
    let queued = 0;
    for (let page = 1; ; page += 1) {
      const { reservations, pagination } = listReservations({ page, pageSize: 100 });
      for (const reservation of reservations.slice().reverse()) {
        if (outbox.enqueue('reservation.synced', reservation) !== null) queued += 1;
      }
      if (page >= pagination.totalPages) break;
    }
    process.stdout.write(`Queued ${queued} reservation(s).\n`);
  }

  let total = { delivered: 0, failed: 0, gaveUp: 0 };
  for (;;) {
    const result = await outbox.processQueue({ force: true });
    total = { delivered: total.delivered + result.delivered, failed: total.failed + result.failed, gaveUp: total.gaveUp + result.gaveUp };
    if (result.delivered === 0 || result.failed > 0) break; // stop on first failure or when nothing is left
  }
  const status = outbox.status();
  process.stdout.write(
    `Sent now: ${total.delivered} delivered, ${total.failed} failed.\n` +
      `Queue: ${status.pending} pending, ${status.delivered} delivered (last 7 days), ${status.gaveUp} given up.\n` +
      (status.lastError ? `Last error: ${status.lastError}\n` : '')
  );
  if (status.pending > 0) process.exitCode = 2;
}

main()
  .catch((error) => {
    process.stderr.write(`Sheet sync failed: ${error.message}\n`);
    process.exitCode = 1;
  })
  .finally(() => {
    getDb();
    closeDb();
  });
