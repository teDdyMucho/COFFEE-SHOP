'use strict';

const { rateLimit } = require('express-rate-limit');
const config = require('../config');
const { AppError } = require('../utils/errors');

const MESSAGES = {
  api: 'Too many requests. Please slow down and try again shortly.',
  reservationCreate: 'Too many reservation attempts. Please try again later.',
  reservationLookup: 'Too many lookup attempts. Please wait a few minutes and try again.',
  chat: 'You are sending messages too quickly. Please wait a moment.',
  login: 'Too many failed sign-in attempts. Please try again in 15 minutes.',
  automation: 'Automation rate limit exceeded.',
};

/**
 * Builds an in-memory, per-IP limiter from config.rateLimits[name].
 * Limits are read when the app is created so tests can lower them.
 */
function createLimiter(name, extra = {}) {
  const { windowMs, limit } = config.rateLimits[name];
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (req, res, next) => next(new AppError(429, 'RATE_LIMITED', MESSAGES[name])),
    ...extra,
  });
}

module.exports = { createLimiter };
