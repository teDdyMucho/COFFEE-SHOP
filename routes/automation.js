'use strict';

/**
 * Automation API — the only surface the n8n AI Agent can call.
 *
 * It exposes exactly five customer-level operations. There is no route here
 * (and no shared credential) that reaches administrative functions, so the
 * agent cannot be talked into performing one.
 */

const express = require('express');
const menuService = require('../services/menu.service');
const availabilityService = require('../services/availability.service');
const reservationService = require('../services/reservation.service');
const settingsService = require('../services/settings.service');
const { requireApiKey } = require('../middleware/auth');
const { createLimiter } = require('../middleware/rateLimiter');
const { createAndRecord } = require('./reservations');
const webhookOutbox = require('../services/webhook-outbox.service');
const { ok } = require('../utils/respond');

function createAutomationRouter() {
  const router = express.Router();
  router.use(createLimiter('automation'));
  router.use(requireApiKey);

  // GET /api/automation/menu — compact menu for the AI agent.
  router.get('/menu', (req, res) => {
    const filters = menuService.parseListQuery(req.query);
    const items = menuService.listItems(filters).map((item) => ({
      id: item.id,
      name: item.name,
      description: item.description,
      category: item.category.name,
      price: item.priceFormatted,
      priceCentavos: item.priceCentavos,
      available: item.isAvailable,
      bestseller: item.isBestseller,
    }));
    ok(res, { items, count: items.length });
  });

  // GET /api/automation/availability/calendar?from=&to=&guests=
  router.get('/availability/calendar', (req, res) => {
    ok(res, availabilityService.calendar(req.query));
  });

  // GET /api/automation/availability?date=&guests=[&time=]
  router.get('/availability', (req, res) => {
    ok(res, availabilityService.query(req.query));
  });

  // POST /api/automation/reservations — same service as the website form.
  router.post('/reservations', (req, res) => createAndRecord(req, res, 'chatbot'));

  // POST /api/automation/reservations/lookup — reference number AND email required.
  router.post('/reservations/lookup', (req, res) => {
    ok(res, { reservation: reservationService.lookupReservation(req.body) });
  });

  // POST /api/automation/reservations/cancel — reference number AND email required.
  router.post('/reservations/cancel', (req, res) => {
    const { reservation, record } = reservationService.cancelReservationByCustomer(req.body);
    // Keep the Google Sheet in step (background, retried). Never throws.
    webhookOutbox.notify('reservation.status_changed', record);
    ok(res, { reservation }, 'The reservation has been cancelled.');
  });

  // POST /api/automation/reservations/modify — reference number AND email required;
  // newDate (YYYY-MM-DD), newTime (HH:MM) and/or newGuests.
  router.post('/reservations/modify', (req, res) => {
    const { reservation, record, previous, changed } = reservationService.modifyReservationByCustomer(req.body);
    if (changed) webhookOutbox.notify('reservation.updated', record);
    ok(
      res,
      { reservation, previous, changed },
      changed ? 'The reservation has been updated.' : 'Nothing to change: the reservation already has those details.'
    );
  });

  // GET /api/automation/business-info
  router.get('/business-info', (req, res) => {
    ok(res, settingsService.getPublicInfo());
  });

  return router;
}

module.exports = createAutomationRouter;
