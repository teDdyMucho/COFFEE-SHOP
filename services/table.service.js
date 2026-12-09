'use strict';

const { getDb, transaction, isUniqueViolation, nowIso } = require('../database/db');
const { BLOCKING_SQL } = require('./availability.service');
const { Validator } = require('../middleware/validation');
const { validationError, notFound, conflict } = require('../utils/errors');

function toTable(row) {
  return {
    id: row.id,
    tableNumber: row.table_number,
    capacity: row.capacity,
    isActive: row.is_active === 1,
    upcomingReservations: row.upcoming ?? 0,
    updatedAt: row.updated_at,
  };
}

const SELECT_TABLE = `
  SELECT t.*,
         (SELECT COUNT(*) FROM reservations r
           WHERE r.table_id = t.id AND r.status IN (${BLOCKING_SQL}) AND r.end_at > ?) AS upcoming
    FROM tables t`;

function listTables() {
  return getDb()
    .prepare(`${SELECT_TABLE} ORDER BY t.table_number COLLATE NOCASE`)
    .all(nowIso())
    .map(toTable);
}

function getTable(id) {
  const row = getDb().prepare(`${SELECT_TABLE} WHERE t.id = ?`).get(nowIso(), id);
  if (!row) throw notFound('Table not found');
  return toTable(row);
}

function validateInput(input, { partial }) {
  const v = new Validator(input);
  v.string('tableNumber', { label: 'Table name or number', required: !partial, max: 30 });
  v.integer('capacity', { label: 'Seating capacity', required: !partial, min: 1, max: 50 });
  v.boolean('isActive', { label: 'Active' });
  const values = v.result();
  if (values.tableNumber === '') {
    throw validationError('Table name or number is required.', { tableNumber: 'Table name or number is required.' });
  }
  return values;
}

function duplicateName() {
  return conflict('TABLE_NUMBER_TAKEN', 'Another table already uses that name or number.');
}

function createTable(input) {
  const values = validateInput(input, { partial: false });
  const now = nowIso();
  try {
    const result = getDb()
      .prepare('INSERT INTO tables (table_number, capacity, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(values.tableNumber, values.capacity, values.isActive === false ? 0 : 1, now, now);
    return getTable(Number(result.lastInsertRowid));
  } catch (error) {
    if (isUniqueViolation(error)) throw duplicateName();
    throw error;
  }
}

/**
 * Updates a table. Capacity may not drop below the largest party already
 * booked on it, so existing reservations always remain valid. Deactivating a
 * table only stops new bookings; reservations already assigned are kept.
 */
function updateTable(id, input) {
  const values = validateInput(input, { partial: true });
  if (Object.keys(values).length === 0) throw validationError('No valid fields were provided.');

  return transaction((db) => {
    getTable(id);

    if (values.capacity !== undefined) {
      const largest = db
        .prepare(
          `SELECT COALESCE(MAX(guest_count), 0) AS n FROM reservations
            WHERE table_id = ? AND status IN (${BLOCKING_SQL}) AND end_at > ?`
        )
        .get(id, nowIso()).n;
      if (values.capacity < largest) {
        throw conflict(
          'CAPACITY_BELOW_EXISTING_RESERVATION',
          `This table has an upcoming reservation for ${largest} guests. Capacity cannot be lower than ${largest}.`
        );
      }
    }

    const columns = {};
    if (values.tableNumber !== undefined) columns.table_number = values.tableNumber;
    if (values.capacity !== undefined) columns.capacity = values.capacity;
    if (values.isActive !== undefined) columns.is_active = values.isActive ? 1 : 0;
    const names = Object.keys(columns);
    try {
      db.prepare(`UPDATE tables SET ${names.map((n) => `${n} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(
        ...names.map((n) => columns[n]),
        nowIso(),
        id
      );
    } catch (error) {
      if (isUniqueViolation(error)) throw duplicateName();
      throw error;
    }
    return getTable(id);
  });
}

/**
 * Deletes a table only when nothing refers to it. Tables with upcoming
 * reservations must have those resolved first; tables with past reservations
 * are kept for the record and should be deactivated instead.
 */
function deleteTable(id) {
  return transaction((db) => {
    const table = getTable(id);
    if (table.upcomingReservations > 0) {
      throw conflict(
        'TABLE_HAS_UPCOMING_RESERVATIONS',
        `This table has ${table.upcomingReservations} upcoming reservation(s). Cancel or complete them before deleting it.`
      );
    }
    const history = db.prepare('SELECT COUNT(*) AS n FROM reservations WHERE table_id = ?').get(id).n;
    if (history > 0) {
      throw conflict(
        'TABLE_HAS_RESERVATION_HISTORY',
        'This table has past reservations on record. Deactivate it instead of deleting it.'
      );
    }
    db.prepare('DELETE FROM tables WHERE id = ?').run(id);
  });
}

module.exports = { listTables, getTable, createTable, updateTable, deleteTable };
