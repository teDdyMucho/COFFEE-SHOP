'use strict';

const { getDb } = require('../database/db');
const settingsService = require('./settings.service');
const { Validator } = require('../middleware/validation');
const { AppError } = require('../utils/errors');
const { timeToMinutes, minutesToTime, zonedToUtc, formatTime12h, weekdayOf, WEEKDAY_NAMES } = require('../utils/time');

/** Reservation statuses that occupy a table. */
const BLOCKING_STATUSES = ['pending', 'confirmed'];
const BLOCKING_SQL = BLOCKING_STATUSES.map((status) => `'${status}'`).join(', ');

const SLOT_INTERVAL_MINUTES = 30;
const MAX_GUESTS_INPUT = 100;

function slotError(code, field, message) {
  return new AppError(400, code, message, { fields: { [field]: message } });
}

/** Message for a date on which the café is closed, or null when it is open. */
function closedDayMessage(date, rules = settingsService.getOperatingRules()) {
  const weekday = weekdayOf(date);
  if (!rules.closedDays.includes(weekday)) return null;
  return `The café is closed on ${WEEKDAY_NAMES[weekday]}s. Please choose another date.`;
}

/** Largest party a single active table can seat (0 when no table is active). */
function maxPartySize(db = getDb()) {
  return db.prepare('SELECT COALESCE(MAX(capacity), 0) AS n FROM tables WHERE is_active = 1').get().n;
}

/**
 * Turns a requested date + time into a concrete UTC slot and enforces every
 * time-based business rule: not in the past, not on a closed weekday, starts
 * at or after opening, and ends at or before closing.
 *
 * @returns {{ date, time, endTime, startAt, endAt, durationMinutes }}
 */
function resolveSlot({ date, time }, now = new Date()) {
  const rules = settingsService.getOperatingRules();
  const startMinutes = timeToMinutes(time);
  const endMinutes = startMinutes + rules.durationMinutes;
  const hours = `${formatTime12h(rules.openingTime)} to ${formatTime12h(rules.closingTime)}`;

  if (startMinutes < rules.openingMinutes || startMinutes >= rules.closingMinutes) {
    throw slotError('OUTSIDE_OPERATING_HOURS', 'time', `Reservations are available during opening hours, ${hours}.`);
  }
  if (endMinutes > rules.closingMinutes) {
    const lastStart = minutesToTime(rules.closingMinutes - rules.durationMinutes);
    throw slotError(
      'EXCEEDS_CLOSING_TIME',
      'time',
      `Reservations last ${rules.durationMinutes} minutes and must end by closing time. ` +
        `The latest start time is ${formatTime12h(lastStart)}.`
    );
  }

  const start = zonedToUtc(date, startMinutes);
  const end = zonedToUtc(date, endMinutes);
  if (start.getTime() <= now.getTime()) {
    throw slotError('PAST_DATETIME', 'date', 'Reservations cannot be made for a past date or time.');
  }
  const closedMessage = closedDayMessage(date, rules);
  if (closedMessage) throw slotError('CLOSED_DAY', 'date', closedMessage);

  return {
    date,
    time,
    endTime: minutesToTime(endMinutes),
    startAt: start.toISOString(),
    endAt: end.toISOString(),
    durationMinutes: rules.durationMinutes,
  };
}

/** Throws when no single active table could ever seat the party. */
function assertPartyFits(guests, db = getDb()) {
  const max = maxPartySize(db);
  if (guests > max) {
    throw slotError(
      'PARTY_TOO_LARGE',
      'guests',
      max > 0
        ? `Online reservations can seat up to ${max} guests. Please contact us for larger groups.`
        : 'Online reservations are currently unavailable. Please contact us.'
    );
  }
}

/**
 * Active tables that can seat the party and have no blocking reservation
 * overlapping [startAt, endAt). Smallest suitable table first, so large
 * tables stay free for large parties.
 *
 * Two intervals overlap when each one starts before the other ends; a booking
 * that ends exactly when another starts does not overlap.
 */
function findAvailableTables(db, startAt, endAt, guests, { ignoreReservationId = 0 } = {}) {
  return db
    .prepare(
      `SELECT t.id, t.table_number, t.capacity
         FROM tables t
        WHERE t.is_active = 1
          AND t.capacity >= ?
          AND NOT EXISTS (
                SELECT 1 FROM reservations r
                 WHERE r.table_id = t.id
                   AND r.id <> ?
                   AND r.status IN (${BLOCKING_SQL})
                   AND r.start_at < ?
                   AND r.end_at > ?)
        ORDER BY t.capacity, t.table_number`
    )
    .all(guests, ignoreReservationId, endAt, startAt);
}

/** Validates the query string of the availability endpoints. */
function parseQuery(query) {
  const v = new Validator(query);
  v.date('date', { label: 'Reservation date' });
  v.time('time', { label: 'Reservation time', required: false });
  v.integer('guests', { label: 'Number of guests', min: 1, max: MAX_GUESTS_INPUT });
  return v.result();
}

/** Availability of one specific slot. */
function checkSlot({ date, time, guests }) {
  const db = getDb();
  assertPartyFits(guests, db);
  const closedMessage = closedDayMessage(date);
  if (closedMessage) {
    return { date, time, guests, available: false, availableTables: 0, closed: true, message: closedMessage };
  }
  const slot = resolveSlot({ date, time });
  const tables = findAvailableTables(db, slot.startAt, slot.endAt, guests);
  return {
    date,
    time,
    endTime: slot.endTime,
    guests,
    durationMinutes: slot.durationMinutes,
    available: tables.length > 0,
    availableTables: tables.length,
    message:
      tables.length > 0
        ? `A table for ${guests} is available on ${date} at ${formatTime12h(time)}.`
        : `No table for ${guests} is available on ${date} at ${formatTime12h(time)}.`,
  };
}

/** Every bookable start time on a date, each flagged available or not. */
function listSlots({ date, guests }, now = new Date()) {
  const db = getDb();
  assertPartyFits(guests, db);
  const rules = settingsService.getOperatingRules();
  const closedMessage = closedDayMessage(date, rules);
  if (closedMessage) {
    return {
      date,
      guests,
      durationMinutes: rules.durationMinutes,
      openingTime: rules.openingTime,
      closingTime: rules.closingTime,
      closed: true,
      message: closedMessage,
      slots: [],
      availableCount: 0,
    };
  }
  const slots = [];
  const lastStart = rules.closingMinutes - rules.durationMinutes;

  for (let minutes = rules.openingMinutes; minutes <= lastStart; minutes += SLOT_INTERVAL_MINUTES) {
    const time = minutesToTime(minutes);
    const start = zonedToUtc(date, minutes);
    const end = zonedToUtc(date, minutes + rules.durationMinutes);
    const inPast = start.getTime() <= now.getTime();
    const available =
      !inPast && findAvailableTables(db, start.toISOString(), end.toISOString(), guests).length > 0;
    slots.push({ time, label: formatTime12h(time), available });
  }

  return {
    date,
    guests,
    durationMinutes: rules.durationMinutes,
    openingTime: rules.openingTime,
    closingTime: rules.closingTime,
    slots,
    availableCount: slots.filter((slot) => slot.available).length,
  };
}

const MAX_CALENDAR_DAYS = 62;

/**
 * Day-by-day availability for a calendar: for each date from `from` to `to`
 * (inclusive) one status for the given party size —
 *   past      the date, or every start time on it, has already passed
 *   closed    the café is closed that weekday (Sundays by default)
 *   full      open, but no table can seat the party at any start time
 *   available at least one start time can be booked
 */
function calendar(rawQuery, now = new Date()) {
  const v = new Validator(rawQuery);
  v.date('from', { label: 'From date' });
  v.date('to', { label: 'To date' });
  v.integer('guests', { label: 'Number of guests', min: 1, max: MAX_GUESTS_INPUT });
  const { from, to, guests } = v.result();

  const fromMs = Date.parse(`${from}T00:00:00Z`);
  const toMs = Date.parse(`${to}T00:00:00Z`);
  const span = Math.round((toMs - fromMs) / 86400000) + 1;
  if (span < 1 || span > MAX_CALENDAR_DAYS) {
    throw slotError('INVALID_RANGE', 'to', `The date range must cover 1 to ${MAX_CALENDAR_DAYS} days.`);
  }

  const db = getDb();
  assertPartyFits(guests, db);
  const rules = settingsService.getOperatingRules();
  const lastStart = rules.closingMinutes - rules.durationMinutes;
  const days = [];

  for (let i = 0; i < span; i += 1) {
    const date = new Date(fromMs + i * 86400000).toISOString().slice(0, 10);
    if (rules.closedDays.includes(weekdayOf(date))) {
      days.push({ date, status: 'closed', availableSlots: 0 });
      continue;
    }
    let future = 0;
    let available = 0;
    for (let minutes = rules.openingMinutes; minutes <= lastStart; minutes += SLOT_INTERVAL_MINUTES) {
      const start = zonedToUtc(date, minutes);
      if (start.getTime() <= now.getTime()) continue;
      future += 1;
      const end = zonedToUtc(date, minutes + rules.durationMinutes);
      if (findAvailableTables(db, start.toISOString(), end.toISOString(), guests).length > 0) available += 1;
    }
    const status = future === 0 ? 'past' : available === 0 ? 'full' : 'available';
    days.push({ date, status, availableSlots: available });
  }

  return { from, to, guests, days };
}

/** GET /api/availability handler body: one slot when `time` is given, else the whole day. */
function query(rawQuery) {
  const params = parseQuery(rawQuery);
  return params.time ? checkSlot(params) : listSlots(params);
}

module.exports = {
  BLOCKING_STATUSES,
  BLOCKING_SQL,
  MAX_GUESTS_INPUT,
  resolveSlot,
  assertPartyFits,
  findAvailableTables,
  maxPartySize,
  checkSlot,
  listSlots,
  calendar,
  query,
};
