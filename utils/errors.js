'use strict';

/**
 * An error that is safe to show to API clients. Anything that is not an
 * AppError is reported as a generic 500 by the error handler.
 */
class AppError extends Error {
  /**
   * @param {number} status  HTTP status code
   * @param {string} code    Machine-readable code, e.g. VALIDATION_ERROR
   * @param {string} message Human-readable, safe to display
   * @param {object} [details] Optional extra data, e.g. { fields: { email: '…' } }
   */
  constructor(status, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const validationError = (message, fields) =>
  new AppError(400, 'VALIDATION_ERROR', message, fields ? { fields } : undefined);

const notFound = (message = 'Resource not found') => new AppError(404, 'NOT_FOUND', message);

const conflict = (code, message) => new AppError(409, code, message);

module.exports = { AppError, validationError, notFound, conflict };
