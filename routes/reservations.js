'use strict';

const express = require('express');
const availabilityService = require('../services/availability.service');
const reservationService = require('../services/reservation.service');
const webhookOutbox = require('../services/webhook-outbox.service');
const { createLimiter } = require('../middleware/rateLimiter');
const { ok, created } = require('../utils/respond');
const { AppError } = require('../utils/errors');

/** Sends the result of reservationService.createReservation(). Shared with the automation API. */
function sendCreateResult(res, { reservation, created: isNew }) {
  if (isNew) {
    const message =
      reservation.status === 'confirmed'
        ? 'Your reservation is confirmed.'
        : 'Your reservation request has been received and is awaiting confirmation.';
    return created(res, { reservation }, message);
  }
  return ok(res, { reservation, duplicateRequest: true }, 'This reservation was already created.');
}

/**
 * Creates a reservation and, when N8N_RESERVATION_WEBHOOK_MODE=wait, holds the
 * response until n8n's Respond to Webhook node has answered. If n8n fails or
 * times out, the new reservation is removed again (freeing the table) and the
 * client receives 503 RESERVATION_NOT_RECORDED, so a confirmation is never
 * shown for a booking that is missing from the sheet.
 */
async function createAndRecord(req, res, source) {
  const result = reservationService.createReservation(req.body, {
    source,
    idempotencyKey: req.get('Idempotency-Key'),
  });

  if (result.created && webhookOutbox.waitsForWebhook()) {
    const delivery = await webhookOutbox.deliverNow('reservation.created', result.record);
    if (!delivery.delivered) {
      reservationService.discardReservation(result.record.id);
      throw new AppError(
        503,
        'RESERVATION_NOT_RECORDED',
        'We could not complete your reservation right now. Nothing was booked — please try again in a moment.'
      );
    }
    return sendCreateResult(res, result);
  }

  sendCreateResult(res, result);
  // Background mode: deliver afterwards with retries. Never throws.
  if (result.created) webhookOutbox.notify('reservation.created', result.record);
  return undefined;
}

function createReservationsRouter() {
  const router = express.Router();

  // GET /api/availability/calendar?from=YYYY-MM-DD&to=YYYY-MM-DD&guests=N
  router.get('/availability/calendar', (req, res) => {
    ok(res, availabilityService.calendar(req.query));
  });

  // GET /api/availability?date=YYYY-MM-DD&guests=N[&time=HH:MM]
  router.get('/availability', (req, res) => {
    ok(res, availabilityService.query(req.query));
  });

  // POST /api/reservations
  router.post('/reservations', createLimiter('reservationCreate'), (req, res) => createAndRecord(req, res, 'website'));

  // POST /api/reservations/lookup
  router.post('/reservations/lookup', createLimiter('reservationLookup'), (req, res) => {
    ok(res, { reservation: reservationService.lookupReservation(req.body) });
  });

  return router;
}

module.exports = createReservationsRouter;
module.exports.sendCreateResult = sendCreateResult;
module.exports.createAndRecord = createAndRecord;
