'use strict';

const { validationError, AppError } = require('../utils/errors');
const { isValidDateString, isValidTimeString } = require('../utils/time');

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
// Removes ASCII control characters except tab / newline / carriage return.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/**
 * Collects validated values and per-field error messages for one request.
 *
 *   const v = new Validator(req.body);
 *   v.string('firstName', { label: 'First name', max: 60 });
 *   const data = v.result();   // throws a 400 AppError listing every problem
 *
 * Only fields that were explicitly validated end up in the result, so unknown
 * properties in a request body are ignored rather than trusted.
 */
class Validator {
  constructor(source) {
    this.source = source && typeof source === 'object' && !Array.isArray(source) ? source : {};
    this.values = {};
    this.errors = {};
  }

  has(field) {
    const value = this.source[field];
    return value !== undefined && value !== null && value !== '';
  }

  fail(field, message) {
    if (!this.errors[field]) this.errors[field] = message;
    return this;
  }

  string(field, { label = field, required = true, min = 1, max = 200, pattern, patternMessage, multiline = false } = {}) {
    if (!this.has(field)) {
      if (required) this.fail(field, `${label} is required.`);
      else if (this.source[field] !== undefined) this.values[field] = '';
      return this;
    }
    const raw = this.source[field];
    if (typeof raw !== 'string') return this.fail(field, `${label} must be text.`);
    let value = raw.replace(CONTROL_CHARS_RE, '');
    if (!multiline) value = value.replace(/\s+/g, ' ');
    value = value.trim();
    if (value.length === 0) {
      if (required) this.fail(field, `${label} is required.`);
      else this.values[field] = '';
      return this;
    }
    if (value.length < min) return this.fail(field, `${label} must be at least ${min} characters.`);
    if (value.length > max) return this.fail(field, `${label} must be at most ${max} characters.`);
    if (pattern && !pattern.test(value)) {
      return this.fail(field, patternMessage || `${label} is not in a valid format.`);
    }
    this.values[field] = value;
    return this;
  }

  email(field, { label = 'Email address', required = true } = {}) {
    this.string(field, { label, required, max: 254 });
    const value = this.values[field];
    if (value) {
      if (!EMAIL_RE.test(value)) {
        delete this.values[field];
        return this.fail(field, `${label} is not a valid email address.`);
      }
      this.values[field] = value.toLowerCase();
    }
    return this;
  }

  integer(field, { label = field, required = true, min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
    if (!this.has(field)) {
      if (required) this.fail(field, `${label} is required.`);
      return this;
    }
    const raw = this.source[field];
    const value =
      typeof raw === 'number' ? raw : typeof raw === 'string' && /^-?\d+$/.test(raw.trim()) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(value)) return this.fail(field, `${label} must be a whole number.`);
    if (value < min) return this.fail(field, `${label} must be at least ${min}.`);
    if (value > max) return this.fail(field, `${label} must be at most ${max}.`);
    this.values[field] = value;
    return this;
  }

  boolean(field, { label = field, required = false } = {}) {
    const raw = this.source[field];
    if (raw === undefined || raw === null) {
      if (required) this.fail(field, `${label} is required.`);
      return this;
    }
    if (raw === true || raw === 'true' || raw === 1 || raw === '1') this.values[field] = true;
    else if (raw === false || raw === 'false' || raw === 0 || raw === '0') this.values[field] = false;
    else this.fail(field, `${label} must be true or false.`);
    return this;
  }

  oneOf(field, allowed, { label = field, required = true } = {}) {
    if (!this.has(field)) {
      if (required) this.fail(field, `${label} is required.`);
      return this;
    }
    const raw = this.source[field];
    if (typeof raw !== 'string' || !allowed.includes(raw)) {
      return this.fail(field, `${label} must be one of: ${allowed.join(', ')}.`);
    }
    this.values[field] = raw;
    return this;
  }

  date(field, { label = 'Date', required = true } = {}) {
    if (!this.has(field)) {
      if (required) this.fail(field, `${label} is required.`);
      return this;
    }
    if (!isValidDateString(this.source[field])) {
      return this.fail(field, `${label} must be a valid date in YYYY-MM-DD format.`);
    }
    this.values[field] = this.source[field];
    return this;
  }

  time(field, { label = 'Time', required = true } = {}) {
    if (!this.has(field)) {
      if (required) this.fail(field, `${label} is required.`);
      return this;
    }
    if (!isValidTimeString(this.source[field])) {
      return this.fail(field, `${label} must be a valid 24-hour time in HH:MM format.`);
    }
    this.values[field] = this.source[field];
    return this;
  }

  /** Returns the validated values, or throws a 400 listing every invalid field. */
  result() {
    const fields = Object.keys(this.errors);
    if (fields.length) {
      const message = fields.length === 1 ? this.errors[fields[0]] : 'Please correct the highlighted fields.';
      throw validationError(message, this.errors);
    }
    return this.values;
  }
}

/** Parses a positive integer route parameter or throws 404. */
function parseId(raw) {
  if (typeof raw !== 'string' || !/^\d{1,15}$/.test(raw) || Number(raw) < 1) {
    throw new AppError(404, 'NOT_FOUND', 'Resource not found');
  }
  return Number(raw);
}

/**
 * Rejects state-changing requests that are not JSON. Besides keeping parsing
 * predictable, this blocks cross-site HTML form posts (which cannot send
 * application/json without a CORS preflight).
 */
function requireJsonBody(req, res, next) {
  const contentType = (req.get('Content-Type') || '').toLowerCase();
  if (['POST', 'PUT', 'PATCH'].includes(req.method) && !contentType.startsWith('application/json')) {
    return next(new AppError(400, 'INVALID_CONTENT_TYPE', 'Requests must be sent as application/json.'));
  }
  return next();
}

module.exports = { Validator, parseId, requireJsonBody, EMAIL_RE };
