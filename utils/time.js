'use strict';

/**
 * Timezone helpers. Reservations are entered and displayed in the shop's
 * timezone (APP_TIMEZONE) and stored in UTC.
 */

const config = require('../config');

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

const partsFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: config.timezone,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

function zonedParts(date) {
  const out = {};
  for (const part of partsFormatter.formatToParts(date)) {
    if (part.type !== 'literal') out[part.type] = Number(part.value);
  }
  return out;
}

/** Offset of the shop timezone from UTC, in milliseconds, at the given instant. */
function offsetMs(date) {
  const p = zonedParts(date);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** True for a real calendar date written as YYYY-MM-DD. */
function isValidDateString(value) {
  const match = typeof value === 'string' && DATE_RE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day
  );
}

/** True for a 24-hour time written as HH:MM. */
function isValidTimeString(value) {
  return typeof value === 'string' && TIME_RE.test(value);
}

function timeToMinutes(value) {
  const match = TIME_RE.exec(value);
  return Number(match[1]) * 60 + Number(match[2]);
}

function minutesToTime(total) {
  const hours = String(Math.floor(total / 60)).padStart(2, '0');
  const minutes = String(total % 60).padStart(2, '0');
  return `${hours}:${minutes}`;
}

/**
 * Converts a wall-clock date and minutes-after-midnight in the shop timezone
 * to a UTC Date. The second pass handles zones with daylight saving time.
 */
function zonedToUtc(dateString, minutesAfterMidnight) {
  const [, year, month, day] = DATE_RE.exec(dateString).map(Number);
  const wallClock = Date.UTC(year, month - 1, day, 0, minutesAfterMidnight);
  let utc = wallClock - offsetMs(new Date(wallClock));
  utc = wallClock - offsetMs(new Date(utc));
  return new Date(utc);
}

/** { date: 'YYYY-MM-DD', time: 'HH:MM' } for an instant, in the shop timezone. */
function toZoned(dateOrIso) {
  const p = zonedParts(new Date(dateOrIso));
  const pad = (n) => String(n).padStart(2, '0');
  return {
    date: `${p.year}-${pad(p.month)}-${pad(p.day)}`,
    time: `${pad(p.hour)}:${pad(p.minute)}`,
  };
}

/** Today's date (YYYY-MM-DD) in the shop timezone. */
function todayInZone(now = new Date()) {
  return toZoned(now).date;
}

/** UTC ISO bounds [start, end) of a shop-timezone calendar day. */
function dayBoundsUtc(dateString) {
  const start = zonedToUtc(dateString, 0);
  const end = zonedToUtc(dateString, 24 * 60);
  return { start: start.toISOString(), end: end.toISOString() };
}

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Day of the week (0 = Sunday … 6 = Saturday) of a YYYY-MM-DD calendar date. */
function weekdayOf(dateString) {
  const [, year, month, day] = DATE_RE.exec(dateString).map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/** "8:00 AM" style label for an HH:MM string. */
function formatTime12h(value) {
  const total = timeToMinutes(value);
  const hours24 = Math.floor(total / 60);
  const minutes = String(total % 60).padStart(2, '0');
  const suffix = hours24 >= 12 ? 'PM' : 'AM';
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  return `${hours12}:${minutes} ${suffix}`;
}

module.exports = {
  isValidDateString,
  isValidTimeString,
  timeToMinutes,
  minutesToTime,
  zonedToUtc,
  toZoned,
  todayInZone,
  dayBoundsUtc,
  formatTime12h,
  weekdayOf,
  WEEKDAY_NAMES,
};
