'use strict';

const crypto = require('node:crypto');
const { getDb, transaction, isUniqueViolation, nowIso } = require('../database/db');
const availability = require('./availability.service');
const settingsService = require('./settings.service');
const { Validator } = require('../middleware/validation');
const { AppError, validationError, notFound, conflict } = require('../utils/errors');
const { toZoned, dayBoundsUtc } = require('../utils/time');

const STATUSES = ['pending', 'confirmed', 'completed', 'cancelled', 'no_show'];
const STATUS_LABELS = {
  pending: 'Pending',
  confirmed: 'Confirmed',
  completed: 'Completed',
  cancelled: 'Cancelled',
  no_show: 'No-show',
};

/** Allowed status changes. Completed, Cancelled and No-show are final. */
const TRANSITIONS = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['completed', 'cancelled', 'no_show'],
  completed: [],
  cancelled: [],
  no_show: [],
};

const SOURCES = ['website', 'chatbot'];
const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M}\s.'’-]*$/u;
const PHONE_RE = /^\+?[0-9()\-.\s]{7,20}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const REFERENCE_RE = /^DB-[A-Z0-9]{8}$/;
// No 0/O, 1/I/L — easy to read aloud and retype.
const REFERENCE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const SELECT_RESERVATION = `
  SELECT r.*, t.table_number, t.capacity AS table_capacity
    FROM reservations r
    JOIN tables t ON t.id = r.table_id`;

/**
 * Comparable form of a phone number: digits only, with the Philippine country
 * code written as a leading 0 — "+63 917 555 0100", "63-917-555-0100" and
 * "0917 555 0100" all become "09175550100".
 */
function normalisePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('63') && digits.length === 12) return `0${digits.slice(2)}`;
  return digits;
}

function generateReference() {
  let code = '';
  for (let i = 0; i < 8; i += 1) code += REFERENCE_ALPHABET[crypto.randomInt(REFERENCE_ALPHABET.length)];
  return `DB-${code}`;
}

/** What a customer may see about their own reservation. */
function toCustomerView(row) {
  const start = toZoned(row.start_at);
  const end = toZoned(row.end_at);
  return {
    referenceNumber: row.reference_number,
    customerName: `${row.first_name} ${row.last_name}`,
    date: start.date,
    time: start.time,
    endTime: end.time,
    guests: row.guest_count,
    status: row.status,
    statusLabel: STATUS_LABELS[row.status],
    tableNumber: row.table_number,
  };
}

/** Full record for authenticated administrators. */
function toAdminView(row) {
  return {
    id: row.id,
    ...toCustomerView(row),
    firstName: row.first_name,
    lastName: row.last_name,
    email: row.email,
    phone: row.phone,
    tableId: row.table_id,
    specialRequests: row.special_requests || '',
    source: row.source,
    startAt: row.start_at,
    endAt: row.end_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    allowedTransitions: allowedTransitions(row),
  };
}

function validateCreateInput(input) {
  const v = new Validator(input);
  v.string('firstName', {
    label: 'First name',
    max: 60,
    pattern: NAME_RE,
    patternMessage: 'First name may contain only letters, spaces, hyphens and apostrophes.',
  });
  v.string('lastName', {
    label: 'Last name',
    max: 60,
    pattern: NAME_RE,
    patternMessage: 'Last name may contain only letters, spaces, hyphens and apostrophes.',
  });
  v.email('email');
  v.string('phone', {
    label: 'Phone number',
    max: 20,
    pattern: PHONE_RE,
    patternMessage: 'Phone number must be 7–20 characters: digits, spaces and + ( ) - .',
  });
  v.date('date', { label: 'Reservation date' });
  v.time('time', { label: 'Reservation time' });
  v.integer('guests', { label: 'Number of guests', min: 1, max: availability.MAX_GUESTS_INPUT });
  v.string('specialRequests', { label: 'Special requests', required: false, max: 500, multiline: true });
  v.string('idempotencyKey', {
    label: 'Idempotency key',
    required: false,
    max: 128,
    pattern: IDEMPOTENCY_KEY_RE,
    patternMessage: 'Idempotency key must be 8–128 characters: letters, digits and _ . : -',
  });
  const values = v.result();
  if ((values.phone.match(/\d/g) || []).length < 7) {
    throw validationError('Phone number must contain at least 7 digits.', {
      phone: 'Phone number must contain at least 7 digits.',
    });
  }
  return values;
}

/**
 * Creates a reservation. This is the single entry point used by both the
 * website (`source: 'website'`) and the n8n automation API (`source: 'chatbot'`).
 *
 * Everything that decides whether the booking may exist runs inside one
 * BEGIN IMMEDIATE transaction: the idempotency lookup, the duplicate check,
 * the availability re-check, the table assignment and the insert. Two
 * requests for the last free table therefore cannot both succeed.
 *
 * @param {object} input raw request body
 * @param {{ source: 'website'|'chatbot', idempotencyKey?: string }} options
 * @returns {{ reservation: object, created: boolean, record?: object }} `record` (full details, internal
 *   use only — never send it to a customer) is present for new bookings. `created` is false when
 *   an identical request with the same idempotency key already succeeded.
 */
function createReservation(input, { source, idempotencyKey } = {}) {
  if (!SOURCES.includes(source)) throw new Error(`Unknown reservation source: ${source}`);

  const body = input && typeof input === 'object' && !Array.isArray(input) ? { ...input } : {};
  if (idempotencyKey && !body.idempotencyKey) body.idempotencyKey = idempotencyKey;
  const values = validateCreateInput(body);
  const key = values.idempotencyKey || null;

  availability.assertPartyFits(values.guests);
  const slot = availability.resolveSlot({ date: values.date, time: values.time });
  const rules = settingsService.getOperatingRules();

  return transaction((db) => {
    // 1. Retried request? Return the booking that already exists.
    if (key) {
      const existing = db.prepare(`${SELECT_RESERVATION} WHERE r.idempotency_key = ?`).get(key);
      if (existing) {
        const sameRequest =
          existing.email === values.email &&
          existing.start_at === slot.startAt &&
          existing.guest_count === values.guests;
        if (!sameRequest) {
          throw conflict('IDEMPOTENCY_KEY_REUSED', 'This idempotency key was already used for a different reservation.');
        }
        return { reservation: toCustomerView(existing), created: false };
      }
    }

    // 2. One customer — matched by email OR phone number — may not hold two
    //    active reservations whose times overlap, whatever name is used.
    const phoneKey = normalisePhone(values.phone);
    const overlapping = db
      .prepare(
        `SELECT email, phone FROM reservations
          WHERE status IN (${availability.BLOCKING_SQL}) AND start_at < ? AND end_at > ?`
      )
      .all(slot.endAt, slot.startAt);
    if (overlapping.some((row) => row.email === values.email || normalisePhone(row.phone) === phoneKey)) {
      throw conflict(
        'DUPLICATE_RESERVATION',
        'You already have a reservation at an overlapping time on this date (same email address or phone number). ' +
          'Use "Find my reservation" to view it, or choose a time after it ends.'
      );
    }

    // 3. Re-check availability now that we hold the write lock, then assign the best-fit table.
    const [table] = availability.findAvailableTables(db, slot.startAt, slot.endAt, values.guests);
    if (!table) {
      throw conflict(
        'NO_TABLE_AVAILABLE',
        'Sorry, no table is available for that date, time and party size. Please choose another time.'
      );
    }

    // 4. Insert. The reference number is random, so retry on the (very unlikely) collision.
    const insert = db.prepare(
      `INSERT INTO reservations
         (reference_number, first_name, last_name, email, phone, table_id, guest_count,
          start_at, end_at, special_requests, status, source, idempotency_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const now = nowIso();
    const status = rules.autoConfirm ? 'confirmed' : 'pending';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const result = insert.run(
          generateReference(),
          values.firstName,
          values.lastName,
          values.email,
          values.phone,
          table.id,
          values.guests,
          slot.startAt,
          slot.endAt,
          values.specialRequests || null,
          status,
          source,
          key,
          now,
          now
        );
        const row = db.prepare(`${SELECT_RESERVATION} WHERE r.id = ?`).get(Number(result.lastInsertRowid));
        return { reservation: toCustomerView(row), created: true, record: toAdminView(row) };
      } catch (error) {
        if (!isUniqueViolation(error) || !String(error.message).includes('reference_number')) throw error;
      }
    }
    throw new AppError(500, 'INTERNAL_ERROR', 'Could not generate a reservation reference. Please try again.');
  });
}

/**
 * Customer lookup. Both the reference number and the email address must
 * match; any mismatch produces the same 404, so the response never reveals
 * whether a reference number exists.
 */
/**
 * Finds a reservation by reference number AND email. Any mismatch produces
 * the same 404, so callers cannot learn whether a reference number exists.
 */
function findCustomerReservation(input) {
  const v = new Validator(input);
  v.string('referenceNumber', { label: 'Reference number', max: 20 });
  v.email('email');
  const values = v.result();

  const reference = values.referenceNumber.toUpperCase().replace(/\s+/g, '');
  const row = REFERENCE_RE.test(reference)
    ? getDb()
        .prepare(`${SELECT_RESERVATION} WHERE r.reference_number = ? AND r.email = ?`)
        .get(reference, values.email)
    : null;
  if (!row) {
    throw new AppError(
      404,
      'RESERVATION_NOT_FOUND',
      'We could not find a reservation matching that reference number and email address.'
    );
  }
  return row;
}

function lookupReservation(input) {
  return toCustomerView(findCustomerReservation(input));
}

/**
 * Customer cancellation (used by the chatbot). Requires the reference number
 * and the email address used to book. Only Pending or Confirmed reservations
 * that have not started yet can be cancelled; the table is freed at once.
 *
 * @returns {{ reservation: object, record: object }} record is the full view
 *   for internal use (sheet webhook) — never send it to the customer.
 */
function cancelReservationByCustomer(input) {
  return transaction((db) => {
    const row = findCustomerReservation(input);
    if (row.status === 'cancelled') {
      throw conflict('ALREADY_CANCELLED', 'This reservation has already been cancelled.');
    }
    if (!availability.BLOCKING_STATUSES.includes(row.status)) {
      throw conflict(
        'NOT_CANCELLABLE',
        `This reservation is marked ${STATUS_LABELS[row.status]} and can no longer be cancelled.`
      );
    }
    if (new Date(row.start_at).getTime() <= Date.now()) {
      throw conflict(
        'RESERVATION_STARTED',
        'This reservation has already started, so it can no longer be cancelled online. Please contact the café.'
      );
    }
    db.prepare("UPDATE reservations SET status = 'cancelled', updated_at = ? WHERE id = ?").run(nowIso(), row.id);
    const updated = getReservationRow(row.id);
    return { reservation: toCustomerView(updated), record: toAdminView(updated) };
  });
}

/**
 * Customer change of date, start time and/or party size (used by the chatbot).
 * Requires the reference number and email. The booking keeps its reference
 * number and status. All the normal rules apply to the new slot — opening
 * hours, closed days, not in the past, party size ≤ largest table, no
 * overlap with the same customer's other bookings — and one table must be
 * free for the whole new time. The current table is kept when it still fits
 * and is free; otherwise the smallest suitable free table is assigned.
 * Everything runs in one transaction, so the change cannot double-book.
 *
 * @returns {{ reservation, record, previous, changed: boolean }}
 */
function modifyReservationByCustomer(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const v = new Validator(source);
  v.date('newDate', { label: 'New date', required: false });
  v.time('newTime', { label: 'New time', required: false });
  v.integer('newGuests', { label: 'Number of guests', required: false, min: 1, max: availability.MAX_GUESTS_INPUT });
  const changes = v.result();

  return transaction((db) => {
    const row = findCustomerReservation(source);
    if (!availability.BLOCKING_STATUSES.includes(row.status)) {
      throw conflict(
        'NOT_MODIFIABLE',
        `This reservation is ${STATUS_LABELS[row.status]} and can no longer be changed.`
      );
    }
    if (new Date(row.start_at).getTime() <= Date.now()) {
      throw conflict(
        'RESERVATION_STARTED',
        'This reservation has already started, so it can no longer be changed online. Please contact the café.'
      );
    }

    const current = toCustomerView(row);
    const date = changes.newDate || current.date;
    const time = changes.newTime || current.time;
    const guests = changes.newGuests || row.guest_count;
    if (date === current.date && time === current.time && guests === row.guest_count) {
      if (!changes.newDate && !changes.newTime && !changes.newGuests) {
        throw validationError('Tell us the new date, time or number of guests.');
      }
      return { reservation: current, record: toAdminView(row), previous: current, changed: false };
    }

    availability.assertPartyFits(guests, db);
    const slot = availability.resolveSlot({ date, time });

    // Same customer may not end up with two overlapping bookings.
    const phoneKey = normalisePhone(row.phone);
    const overlapping = db
      .prepare(
        `SELECT email, phone FROM reservations
          WHERE id <> ? AND status IN (${availability.BLOCKING_SQL}) AND start_at < ? AND end_at > ?`
      )
      .all(row.id, slot.endAt, slot.startAt);
    if (overlapping.some((other) => other.email === row.email || normalisePhone(other.phone) === phoneKey)) {
      throw conflict(
        'DUPLICATE_RESERVATION',
        'You already have another reservation at an overlapping time. Please choose a different time.'
      );
    }

    const free = availability.findAvailableTables(db, slot.startAt, slot.endAt, guests, { ignoreReservationId: row.id });
    if (free.length === 0) {
      throw conflict(
        'NO_TABLE_AVAILABLE',
        'Sorry, no table is available for that date, time and party size. Your current booking has not been changed.'
      );
    }
    const table = free.find((t) => t.id === row.table_id) || free[0];

    db.prepare(
      'UPDATE reservations SET start_at = ?, end_at = ?, guest_count = ?, table_id = ?, updated_at = ? WHERE id = ?'
    ).run(slot.startAt, slot.endAt, guests, table.id, nowIso(), row.id);
    const updated = getReservationRow(row.id);
    return { reservation: toCustomerView(updated), record: toAdminView(updated), previous: current, changed: true };
  });
}

// ---------------------------------------------------------------------------
// Administration
// ---------------------------------------------------------------------------

/** Status changes currently possible for a reservation row. */
function allowedTransitions(row, now = new Date()) {
  const started = new Date(row.start_at).getTime() <= now.getTime();
  return TRANSITIONS[row.status].filter((next) => {
    // A booking cannot be completed or missed before it has begun.
    if (next === 'completed' || next === 'no_show') return started;
    return true;
  });
}

function getReservationRow(id) {
  const row = getDb().prepare(`${SELECT_RESERVATION} WHERE r.id = ?`).get(id);
  if (!row) throw notFound('Reservation not found');
  return row;
}

/**
 * Lists reservations for the admin dashboard.
 * @param {object} query search (name, email, phone or reference), date (YYYY-MM-DD,
 *   shop timezone), status, scope ('upcoming'), tableId, page, pageSize
 */
function listReservations(query = {}) {
  const v = new Validator(query);
  v.string('search', { label: 'Search', required: false, max: 80 });
  v.date('date', { label: 'Date', required: false });
  v.oneOf('status', STATUSES, { label: 'Status', required: false });
  v.oneOf('scope', ['upcoming'], { label: 'Scope', required: false });
  v.integer('tableId', { label: 'Table', required: false, min: 1 });
  v.integer('page', { label: 'Page', required: false, min: 1, max: 100000 });
  v.integer('pageSize', { label: 'Page size', required: false, min: 1, max: 100 });
  const filters = v.result();

  const where = [];
  const params = [];
  if (filters.search) {
    const pattern = `%${filters.search.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    where.push(
      `(r.first_name || ' ' || r.last_name LIKE ? ESCAPE '\\'
        OR r.email LIKE ? ESCAPE '\\'
        OR r.phone LIKE ? ESCAPE '\\'
        OR r.reference_number LIKE ? ESCAPE '\\')`
    );
    params.push(pattern, pattern, pattern, pattern);
  }
  if (filters.date) {
    const { start, end } = dayBoundsUtc(filters.date);
    where.push('r.start_at >= ? AND r.start_at < ?');
    params.push(start, end);
  }
  if (filters.status) {
    where.push('r.status = ?');
    params.push(filters.status);
  }
  if (filters.scope === 'upcoming') {
    where.push(`r.end_at > ? AND r.status IN (${availability.BLOCKING_SQL})`);
    params.push(nowIso());
  }
  if (filters.tableId) {
    where.push('r.table_id = ?');
    params.push(filters.tableId);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const page = filters.page || 1;
  const pageSize = filters.pageSize || 25;
  const db = getDb();
  const total = db.prepare(`SELECT COUNT(*) AS n FROM reservations r ${whereSql}`).get(...params).n;
  const order = filters.scope === 'upcoming' ? 'r.start_at ASC' : 'r.start_at DESC';
  const rows = db
    .prepare(`${SELECT_RESERVATION} ${whereSql} ORDER BY ${order}, r.id DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, (page - 1) * pageSize);

  return {
    reservations: rows.map(toAdminView),
    pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
  };
}

/**
 * Changes a reservation's status, enforcing the transition table. Cancelling
 * needs no extra step to free the table: availability only counts Pending and
 * Confirmed reservations.
 */
function updateReservationStatus(id, input) {
  const v = new Validator(input);
  v.oneOf('status', STATUSES, { label: 'Status' });
  const { status } = v.result();

  return transaction((db) => {
    const row = getReservationRow(id);
    if (row.status === status) return toAdminView(row);

    if (!TRANSITIONS[row.status].includes(status)) {
      throw conflict(
        'INVALID_STATUS_TRANSITION',
        `A ${STATUS_LABELS[row.status]} reservation cannot be changed to ${STATUS_LABELS[status]}.`
      );
    }
    if (!allowedTransitions(row).includes(status)) {
      throw conflict(
        'INVALID_STATUS_TRANSITION',
        `A reservation cannot be marked ${STATUS_LABELS[status]} before its start time.`
      );
    }
    db.prepare('UPDATE reservations SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso(), id);
    return toAdminView(getReservationRow(id));
  });
}

/**
 * Removes a reservation that was just created but could not be recorded in
 * n8n (wait mode). Its table becomes available again immediately.
 */
function discardReservation(id) {
  return getDb().prepare('DELETE FROM reservations WHERE id = ?').run(id).changes === 1;
}

module.exports = {
  modifyReservationByCustomer,
  cancelReservationByCustomer,
  normalisePhone,
  discardReservation,
  STATUSES,
  STATUS_LABELS,
  TRANSITIONS,
  createReservation,
  lookupReservation,
  listReservations,
  updateReservationStatus,
  toAdminView,
};
