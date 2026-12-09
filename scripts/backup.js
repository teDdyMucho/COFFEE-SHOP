'use strict';

/**
 * Creates a consistent snapshot of the SQLite database.
 *
 *   npm run backup                 → backups/coffee-shop-YYYYMMDD-HHMMSS.sqlite
 *   npm run backup -- D:\safe\dir  → snapshot written to that directory
 *
 * Uses VACUUM INTO, which is safe while the server is running: it reads a
 * single consistent snapshot (including data still in the WAL file) and
 * writes one self-contained database file.
 *
 * Restore: stop the server, replace DATABASE_PATH with the snapshot, delete
 * any leftover "-wal" and "-shm" files next to it, start the server.
 * See README.md → "Backup and restore".
 */

const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');
const { getDb, closeDb } = require('../database/db');

function timestamp() {
  const pad = (n) => String(n).padStart(2, '0');
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function main() {
  if (config.databasePath === ':memory:') throw new Error('An in-memory database cannot be backed up.');
  if (!fs.existsSync(config.databasePath)) throw new Error(`Database not found: ${config.databasePath}`);

  const targetDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'backups'));
  fs.mkdirSync(targetDir, { recursive: true });
  const target = path.join(targetDir, `coffee-shop-${timestamp()}.sqlite`);
  if (fs.existsSync(target)) throw new Error(`Backup file already exists: ${target}`);

  const db = getDb();
  db.prepare('VACUUM INTO ?').run(target);
  closeDb();

  const sizeKb = Math.round(fs.statSync(target).size / 1024);
  process.stdout.write(`Backup written: ${target} (${sizeKb} KB)\n`);
}

try {
  main();
} catch (error) {
  closeDb();
  process.stderr.write(`Backup failed: ${error.message}\n`);
  process.exitCode = 1;
}
