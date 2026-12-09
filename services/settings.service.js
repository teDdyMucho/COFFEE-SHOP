'use strict';

const config = require('../config');
const { getDb, transaction, nowIso } = require('../database/db');
const { Validator } = require('../middleware/validation');
const { validationError } = require('../utils/errors');
const { timeToMinutes, formatTime12h, WEEKDAY_NAMES } = require('../utils/time');

/**
 * Every configurable business setting with its seed value. The sample values
 * are deliberately recognisable as placeholders; replace them in
 * Admin → Business Settings (no code change needed).
 */
const DEFAULT_SETTINGS = {
  shop_name: 'The Daily Brew Café',
  tagline: 'Good Coffee. Better Moments.',
  description:
    'A neighbourhood café serving carefully sourced coffee, fresh pastries and comforting meals in a warm, unhurried space.',
  address: '123 Sample Street, Sample District, Metro Manila (sample address)',
  phone: '+63 900 000 0000',
  email: 'hello@dailybrew.example',
  opening_time: '08:00',
  closing_time: '22:00',
  reservation_duration_minutes: String(config.defaultReservationDurationMinutes),
  facebook_url: 'https://www.facebook.com/',
  instagram_url: 'https://www.instagram.com/',
  tiktok_url: '',
  data_retention_days: '365',
  // 'true' → online bookings are confirmed immediately; 'false' → they wait as Pending for staff.
  auto_confirm_reservations: 'true',
  // Weekdays on which the café is closed and takes no reservations:
  // comma-separated numbers, 0 = Sunday … 6 = Saturday. Empty = open every day.
  closed_days: '0',
};

/** '0,3' → [0, 3] (sorted, unique, only 0–6). */
function parseClosedDays(value) {
  const days = String(value || '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => /^[0-6]$/.test(part))
    .map(Number);
  return [...new Set(days)].sort((a, b) => a - b);
}

/** [0] → 'Sundays'; [0, 1] → 'Sundays and Mondays'. */
function closedDaysLabel(days) {
  const names = days.map((day) => `${WEEKDAY_NAMES[day]}s`);
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function getAll() {
  const rows = getDb().prepare('SELECT setting_key, setting_value FROM business_settings').all();
  const settings = { ...DEFAULT_SETTINGS };
  for (const row of rows) settings[row.setting_key] = row.setting_value;
  return settings;
}

/** Operating rules used by the availability and reservation services. */
function getOperatingRules() {
  const settings = getAll();
  return {
    openingMinutes: timeToMinutes(settings.opening_time),
    closingMinutes: timeToMinutes(settings.closing_time),
    openingTime: settings.opening_time,
    closingTime: settings.closing_time,
    durationMinutes: Number(settings.reservation_duration_minutes),
    autoConfirm: settings.auto_confirm_reservations !== 'false',
    closedDays: parseClosedDays(settings.closed_days),
    dataRetentionDays: Number(settings.data_retention_days),
  };
}

/** Shape returned by the public and automation business-info endpoints. */
function getPublicInfo() {
  const s = getAll();
  const closedDays = parseClosedDays(s.closed_days);
  const hours = `${formatTime12h(s.opening_time)} – ${formatTime12h(s.closing_time)}`;
  return {
    name: s.shop_name,
    tagline: s.tagline,
    description: s.description,
    address: s.address,
    phone: s.phone,
    email: s.email,
    openingTime: s.opening_time,
    closingTime: s.closing_time,
    hoursLabel: closedDays.length ? `Open ${hours} · Closed ${closedDaysLabel(closedDays)}` : `Open daily, ${hours}`,
    closedDays,
    closedDaysLabel: closedDaysLabel(closedDays),
    reservationDurationMinutes: Number(s.reservation_duration_minutes),
    timezone: config.timezone,
    currency: 'PHP',
    social: {
      facebook: s.facebook_url,
      instagram: s.instagram_url,
      tiktok: s.tiktok_url,
    },
  };
}

const URL_RE = /^https:\/\/[^\s<>"']+$/i;

/** Validates and saves a partial settings update; returns the full settings. */
function update(input) {
  const v = new Validator(input);
  v.string('shop_name', { label: 'Coffee shop name', required: false, max: 80 });
  v.string('tagline', { label: 'Tagline', required: false, max: 120 });
  v.string('description', { label: 'Business description', required: false, max: 600, multiline: true });
  v.string('address', { label: 'Address', required: false, max: 200 });
  v.string('phone', {
    label: 'Contact number',
    required: false,
    max: 30,
    pattern: /^[0-9+()\-.\s]{7,30}$/,
    patternMessage: 'Contact number may contain only digits, spaces and + ( ) - .',
  });
  v.email('email', { required: false });
  v.time('opening_time', { label: 'Opening time', required: false });
  v.time('closing_time', { label: 'Closing time', required: false });
  v.integer('reservation_duration_minutes', {
    label: 'Reservation duration',
    required: false,
    min: 15,
    max: 480,
  });
  v.integer('data_retention_days', { label: 'Data retention (days)', required: false, min: 0, max: 3650 });
  v.boolean('auto_confirm_reservations', { label: 'Automatic confirmation' });
  v.string('closed_days', {
    label: 'Closed days',
    required: false,
    max: 20,
    pattern: /^[0-6](\s*,\s*[0-6])*$/,
    patternMessage: 'Closed days must be weekday numbers from 0 (Sunday) to 6 (Saturday).',
  });
  for (const key of ['facebook_url', 'instagram_url', 'tiktok_url']) {
    v.string(key, {
      label: 'Social media link',
      required: false,
      max: 300,
      pattern: URL_RE,
      patternMessage: 'Social media links must start with https://',
    });
  }
  const values = v.result();

  // Required settings cannot be blanked out.
  const fields = {};
  for (const key of ['shop_name', 'description', 'address', 'phone', 'email']) {
    if (values[key] === '') fields[key] = 'This setting cannot be empty.';
  }

  if (values.closed_days !== undefined) {
    const days = parseClosedDays(values.closed_days);
    if (days.length === 7) fields.closed_days = 'The café cannot be closed on every day of the week.';
    values.closed_days = days.join(',');
  }

  const merged = { ...getAll() };
  for (const [key, value] of Object.entries(values)) merged[key] = String(value);

  const opening = timeToMinutes(merged.opening_time);
  const closing = timeToMinutes(merged.closing_time);
  const duration = Number(merged.reservation_duration_minutes);
  if (closing <= opening) {
    fields.closing_time = 'Closing time must be later than opening time.';
  } else if (closing - opening < duration) {
    fields.reservation_duration_minutes = 'Reservation duration must fit within the opening hours.';
  }
  if (Object.keys(fields).length) {
    throw validationError('Please correct the highlighted fields.', fields);
  }

  if (Object.keys(values).length === 0) {
    throw validationError('No valid settings were provided.');
  }

  transaction((db) => {
    const upsert = db.prepare(
      `INSERT INTO business_settings (setting_key, setting_value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(setting_key) DO UPDATE SET
         setting_value = excluded.setting_value,
         updated_at = excluded.updated_at`
    );
    const now = nowIso();
    for (const [key, value] of Object.entries(values)) upsert.run(key, String(value), now);
  });

  return getAll();
}

/** Inserts any setting that does not exist yet. Existing values are untouched. */
function seedDefaults() {
  transaction((db) => {
    const insert = db.prepare(
      'INSERT OR IGNORE INTO business_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)'
    );
    const now = nowIso();
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) insert.run(key, value, now);
  });
}

module.exports = { parseClosedDays, closedDaysLabel, DEFAULT_SETTINGS, getAll, getOperatingRules, getPublicInfo, update, seedDefaults };
