'use strict';

const crypto = require('node:crypto');
const express = require('express');
const config = require('../config');
const adminService = require('../services/admin.service');
const dashboardService = require('../services/dashboard.service');
const reservationService = require('../services/reservation.service');
const menuService = require('../services/menu.service');
const tableService = require('../services/table.service');
const settingsService = require('../services/settings.service');
const webhookOutbox = require('../services/webhook-outbox.service');
const { adminSession, currentAdmin, requireAdmin, requireCsrf } = require('../middleware/auth');
const { createLimiter } = require('../middleware/rateLimiter');
const { parseId } = require('../middleware/validation');
const { ok, created } = require('../utils/respond');
const logger = require('../utils/logger');

const COOKIE_OPTIONS = { path: '/', httpOnly: true, sameSite: 'lax', secure: config.isProduction };

function publicAdmin(admin) {
  return { username: admin.username, email: admin.email };
}

function createAdminRouter() {
  const router = express.Router();
  router.use(adminSession());

  // ---- Authentication (no registration endpoint exists by design) ---------

  // POST /api/admin/login  { username, password }
  router.post(
    '/login',
    createLimiter('login', { skipSuccessfulRequests: true }),
    async (req, res, next) => {
      const admin = await adminService.authenticate(req.body);
      // New session id on login prevents session fixation.
      req.session.regenerate((error) => {
        if (error) return next(error);
        req.session.adminId = admin.id;
        req.session.createdAt = Date.now();
        req.session.csrfToken = crypto.randomBytes(32).toString('hex');
        return req.session.save((saveError) => {
          if (saveError) return next(saveError);
          logger.info('admin.login', { adminId: admin.id });
          return ok(res, { admin: publicAdmin(admin), csrfToken: req.session.csrfToken }, 'Signed in successfully.');
        });
      });
    }
  );

  // Everything below requires an authenticated administrator; every
  // state-changing request additionally requires the CSRF token.
  router.use(requireAdmin, requireCsrf);

  // GET /api/admin/session — current administrator and CSRF token.
  router.get('/session', (req, res) => {
    ok(res, { admin: publicAdmin(req.admin), csrfToken: req.session.csrfToken });
  });

  // POST /api/admin/logout
  router.post('/logout', (req, res, next) => {
    const adminId = req.admin.id;
    req.session.destroy((error) => {
      if (error) return next(error);
      res.clearCookie(config.session.cookieName, COOKIE_OPTIONS);
      logger.info('admin.logout', { adminId });
      return ok(res, {}, 'Signed out.');
    });
  });

  // GET /api/admin/dashboard
  router.get('/dashboard', (req, res) => {
    const upcoming = reservationService.listReservations({ scope: 'upcoming', pageSize: 8 });
    ok(res, {
      statistics: dashboardService.getStatistics(),
      upcoming: upcoming.reservations,
      sheetSync: webhookOutbox.status(),
    });
  });

  // ---- Reservations -----------------------------------------------------------

  // GET /api/admin/reservations?search=&date=&status=&scope=&tableId=&page=&pageSize=
  router.get('/reservations', (req, res) => {
    ok(res, {
      ...reservationService.listReservations(req.query),
      statuses: reservationService.STATUSES.map((value) => ({
        value,
        label: reservationService.STATUS_LABELS[value],
      })),
    });
  });

  // PATCH /api/admin/reservations/:id  { status }
  router.patch('/reservations/:id', (req, res) => {
    const reservation = reservationService.updateReservationStatus(parseId(req.params.id), req.body);
    // Keep the external record (spreadsheet) in step. Never throws.
    webhookOutbox.notify('reservation.status_changed', reservation);
    logger.info('admin.reservation_status_changed', {
      adminId: req.admin.id,
      reservationId: reservation.id,
      status: reservation.status,
    });
    ok(res, { reservation }, `Reservation marked ${reservation.statusLabel}.`);
  });

  // ---- Menu -------------------------------------------------------------------

  // POST /api/admin/menu
  router.post('/menu', (req, res) => {
    const item = menuService.createItem(req.body);
    logger.info('admin.menu_item_created', { adminId: req.admin.id, itemId: item.id });
    created(res, { item }, 'Menu item added.');
  });

  // PATCH /api/admin/menu/:id
  router.patch('/menu/:id', (req, res) => {
    const item = menuService.updateItem(parseId(req.params.id), req.body);
    logger.info('admin.menu_item_updated', { adminId: req.admin.id, itemId: item.id });
    ok(res, { item }, 'Menu item updated.');
  });

  // DELETE /api/admin/menu/:id
  router.delete('/menu/:id', (req, res) => {
    const id = parseId(req.params.id);
    menuService.deleteItem(id);
    logger.info('admin.menu_item_deleted', { adminId: req.admin.id, itemId: id });
    ok(res, {}, 'Menu item deleted.');
  });

  // ---- Tables -----------------------------------------------------------------

  // GET /api/admin/tables
  router.get('/tables', (req, res) => {
    ok(res, { tables: tableService.listTables() });
  });

  // POST /api/admin/tables
  router.post('/tables', (req, res) => {
    const table = tableService.createTable(req.body);
    logger.info('admin.table_created', { adminId: req.admin.id, tableId: table.id });
    created(res, { table }, 'Table added.');
  });

  // PATCH /api/admin/tables/:id
  router.patch('/tables/:id', (req, res) => {
    const table = tableService.updateTable(parseId(req.params.id), req.body);
    logger.info('admin.table_updated', { adminId: req.admin.id, tableId: table.id });
    ok(res, { table }, 'Table updated.');
  });

  // DELETE /api/admin/tables/:id — refused while reservations refer to the table.
  router.delete('/tables/:id', (req, res) => {
    const id = parseId(req.params.id);
    tableService.deleteTable(id);
    logger.info('admin.table_deleted', { adminId: req.admin.id, tableId: id });
    ok(res, {}, 'Table deleted.');
  });

  // GET /api/admin/tables/:id/reservations — upcoming reservations assigned to a table.
  router.get('/tables/:id/reservations', (req, res) => {
    const table = tableService.getTable(parseId(req.params.id));
    const { reservations } = reservationService.listReservations({
      tableId: table.id,
      scope: 'upcoming',
      pageSize: 100,
    });
    ok(res, { table, reservations });
  });

  // ---- Business settings ------------------------------------------------------

  // GET /api/admin/settings
  router.get('/settings', (req, res) => {
    ok(res, { settings: settingsService.getAll() });
  });

  // PATCH /api/admin/settings
  router.patch('/settings', (req, res) => {
    const settings = settingsService.update(req.body);
    logger.info('admin.settings_updated', { adminId: req.admin.id });
    ok(res, { settings }, 'Settings saved.');
  });

  return router;
}

/**
 * Protects the admin page itself: /admin and /admin.html redirect to the
 * login page unless the visitor has a valid administrator session.
 */
function adminPageGuard() {
  const router = express.Router();
  router.get(['/admin', '/admin.html'], adminSession(), (req, res, next) => {
    if (!currentAdmin(req)) return res.redirect(302, '/login');
    res.set('Cache-Control', 'no-store');
    return next();
  });
  return router;
}

module.exports = { createAdminRouter, adminPageGuard };
