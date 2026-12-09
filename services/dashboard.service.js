'use strict';

const { getDb, nowIso } = require('../database/db');
const { BLOCKING_SQL } = require('./availability.service');
const { todayInZone, dayBoundsUtc } = require('../utils/time');

/** Live statistics for the admin dashboard, computed from current records. */
function getStatistics() {
  const db = getDb();
  const now = nowIso();
  const today = todayInZone();
  const { start, end } = dayBoundsUtc(today);
  const count = (sql, ...params) => db.prepare(sql).get(...params).n;

  return {
    generatedAt: now,
    today,
    totalReservations: count('SELECT COUNT(*) AS n FROM reservations'),
    todaysReservations: count(
      "SELECT COUNT(*) AS n FROM reservations WHERE start_at >= ? AND start_at < ? AND status <> 'cancelled'",
      start,
      end
    ),
    upcomingReservations: count(
      `SELECT COUNT(*) AS n FROM reservations WHERE start_at > ? AND status IN (${BLOCKING_SQL})`,
      now
    ),
    pendingReservations: count("SELECT COUNT(*) AS n FROM reservations WHERE status = 'pending'"),
    confirmedReservations: count("SELECT COUNT(*) AS n FROM reservations WHERE status = 'confirmed'"),
    cancelledReservations: count("SELECT COUNT(*) AS n FROM reservations WHERE status = 'cancelled'"),
    // Active tables with no Pending/Confirmed reservation in progress right now.
    availableTables: count(
      `SELECT COUNT(*) AS n FROM tables t
        WHERE t.is_active = 1
          AND NOT EXISTS (
                SELECT 1 FROM reservations r
                 WHERE r.table_id = t.id AND r.status IN (${BLOCKING_SQL})
                   AND r.start_at <= ? AND r.end_at > ?)`,
      now,
      now
    ),
    activeTables: count('SELECT COUNT(*) AS n FROM tables WHERE is_active = 1'),
    totalMenuItems: count('SELECT COUNT(*) AS n FROM menu_items'),
    soldOutProducts: count('SELECT COUNT(*) AS n FROM menu_items WHERE is_available = 0'),
  };
}

module.exports = { getStatistics };
