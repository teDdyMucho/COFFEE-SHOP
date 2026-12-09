'use strict';

const bcrypt = require('bcrypt');
const { getDb } = require('../database/db');
const { Validator } = require('../middleware/validation');
const { AppError } = require('../utils/errors');

// Compared against when the account does not exist, so a failed login takes
// about as long for an unknown username as for a wrong password.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

/**
 * Verifies administrator credentials.
 * @param {object} input { username (or email), password }
 * @returns {Promise<{ id: number, username: string, email: string }>}
 * @throws 401 INVALID_CREDENTIALS — identical for every failure reason
 */
async function authenticate(input) {
  const v = new Validator(input);
  v.string('username', { label: 'Username', max: 254 });
  const { username } = v.result();
  const password = input && typeof input.password === 'string' ? input.password : '';
  if (!password || Buffer.byteLength(password, 'utf8') > 72) {
    await bcrypt.compare('x', DUMMY_HASH);
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Incorrect username or password.');
  }

  const admin = getDb()
    .prepare(
      `SELECT id, username, email, password_hash, is_active
         FROM admins
        WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE`
    )
    .get(username, username.toLowerCase());

  const matches = await bcrypt.compare(password, admin ? admin.password_hash : DUMMY_HASH);
  if (!admin || !matches || admin.is_active !== 1) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Incorrect username or password.');
  }
  return { id: admin.id, username: admin.username, email: admin.email };
}

module.exports = { authenticate };
