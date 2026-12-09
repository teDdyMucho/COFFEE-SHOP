'use strict';

const express = require('express');
const { getDb } = require('../database/db');
const settingsService = require('../services/settings.service');
const { maxPartySize } = require('../services/availability.service');
const { ok } = require('../utils/respond');
const { AppError } = require('../utils/errors');

const router = express.Router();

// GET /api/health — liveness plus a real database round trip.
router.get('/health', (req, res) => {
  try {
    getDb().prepare('SELECT 1 AS ok').get();
  } catch {
    throw new AppError(503, 'DATABASE_UNAVAILABLE', 'The database is not available.');
  }
  ok(res, {
    status: 'ok',
    database: 'ok',
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// GET /api/business-info — name, contact details, hours and social links.
router.get('/business-info', (req, res) => {
  ok(res, { ...settingsService.getPublicInfo(), maxPartySize: maxPartySize() });
});

module.exports = router;
