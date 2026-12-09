'use strict';

const fs = require('node:fs');
const path = require('node:path');

// node:sqlite is still flagged experimental in Node 22. Swallow only that one
// warning so the application log stays clean; everything else passes through.
const originalEmitWarning = process.emitWarning;
process.emitWarning = function patchedEmitWarning(warning, ...args) {
  const text = typeof warning === 'string' ? warning : (warning && warning.message) || '';
  if (text.includes('SQLite is an experimental feature')) return;
  return originalEmitWarning.call(process, warning, ...args);
};
const { DatabaseSync } = require('node:sqlite');
process.emitWarning = originalEmitWarning;

const config = require('../config');

let db = null;

function openDatabase() {
  if (config.databasePath !== ':memory:') {
    fs.mkdirSync(path.dirname(config.databasePath), { recursive: true });
  }
  const connection = new DatabaseSync(config.databasePath);
  connection.exec('PRAGMA busy_timeout = 5000;'); // wait for other writers instead of failing
  connection.exec('PRAGMA foreign_keys = ON;');
  connection.exec('PRAGMA journal_mode = WAL;');
  // With WAL, NORMAL cannot corrupt the database and survives application
  // crashes; only an OS crash / power cut can lose the last few commits.
  // FULL measured ~340 ms per commit on Windows versus <1 ms for NORMAL.
  connection.exec('PRAGMA synchronous = NORMAL;');
  connection.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  return connection;
}

/** Returns the shared connection, opening it and applying the schema on first use. */
function getDb() {
  if (!db) db = openDatabase();
  return db;
}

function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

let transactionDepth = 0;

/**
 * Runs `fn` inside a write transaction and returns its result.
 *
 * BEGIN IMMEDIATE takes SQLite's write lock up front, so a "check availability
 * then insert" sequence cannot interleave with another writer — in this
 * process or in any other process using the same database file.
 * Nested calls join the outer transaction.
 */
function transaction(fn) {
  const connection = getDb();
  if (transactionDepth > 0) return fn(connection);

  connection.exec('BEGIN IMMEDIATE');
  transactionDepth += 1;
  try {
    const result = fn(connection);
    connection.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      connection.exec('ROLLBACK');
    } catch {
      /* the transaction may already have been rolled back by SQLite */
    }
    throw error;
  } finally {
    transactionDepth -= 1;
  }
}

/** True when `error` is a UNIQUE / PRIMARY KEY violation raised by SQLite. */
function isUniqueViolation(error) {
  return Boolean(error) && (error.errcode === 2067 || error.errcode === 1555);
}

function nowIso() {
  return new Date().toISOString();
}

module.exports = { getDb, closeDb, transaction, isUniqueViolation, nowIso };
