'use strict';

const { AppError } = require('../utils/errors');
const logger = require('../utils/logger');

/** JSON 404 for unknown API routes. */
function apiNotFound(req, res, next) {
  next(new AppError(404, 'NOT_FOUND', 'Resource not found'));
}

/**
 * Final error handler. Known AppErrors are returned as-is; anything else is
 * logged with a request id and reported as a generic 500 so that stack traces,
 * SQL and file paths never reach a client.
 */
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  let error = err;

  if (!(error instanceof AppError)) {
    if (error && error.type === 'entity.too.large') {
      error = new AppError(413, 'PAYLOAD_TOO_LARGE', 'The request is too large.');
    } else if (error && (error.type === 'entity.parse.failed' || error instanceof SyntaxError)) {
      error = new AppError(400, 'INVALID_JSON', 'The request body is not valid JSON.');
    } else if (error && error.status >= 400 && error.status < 500 && error.expose) {
      error = new AppError(error.status, 'BAD_REQUEST', 'The request could not be processed.');
    } else {
      logger.error('request.unhandled_error', err, { requestId: req.id, method: req.method, route: req.path });
      error = new AppError(500, 'INTERNAL_ERROR', 'Something went wrong on our side. Please try again.');
    }
  }

  if (res.headersSent) return;

  const wantsJson = req.originalUrl.startsWith('/api/');
  if (!wantsJson) {
    res.status(error.status).type('text/plain').send(error.status === 404 ? 'Page not found' : error.message);
    return;
  }

  const body = {
    success: false,
    message: error.message,
    error: { code: error.code },
  };
  if (error.details) Object.assign(body.error, error.details);
  if (error.status >= 500) body.error.requestId = req.id;
  res.status(error.status).json(body);
}

module.exports = { apiNotFound, errorHandler };
