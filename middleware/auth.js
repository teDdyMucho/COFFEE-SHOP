'use strict';

const crypto = require('node:crypto');
const session = require('express-session');
const config = require('../config');
const { getDb } = require('../database/db');
const { AppError } = require('../utils/errors');

/** Absolute lifetime of an admin session, regardless of activity. */
const ABSOLUTE_SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;

/**
 * express-session store backed by the `sessions` table, so administrator
 * sessions survive restarts and are shared by every process using the
 * database (the default MemoryStore is neither persistent nor production-safe).
 */
class SqliteSessionStore extends session.Store {
  get(sid, callback) {
    try {
      const row = getDb().prepare('SELECT data, expires_at FROM sessions WHERE sid = ?').get(sid);
      if (!row) return callback(null, null);
      if (row.expires_at <= Date.now()) {
        getDb().prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
        return callback(null, null);
      }
      return callback(null, JSON.parse(row.data));
    } catch (error) {
      return callback(error);
    }
  }

  set(sid, sess, callback = () => {}) {
    try {
      getDb()
        .prepare(
          `INSERT INTO sessions (sid, data, expires_at) VALUES (?, ?, ?)
           ON CONFLICT(sid) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at`
        )
        .run(sid, JSON.stringify(sess), this.expiryOf(sess));
      callback(null);
    } catch (error) {
      callback(error);
    }
  }

  touch(sid, sess, callback = () => {}) {
    try {
      getDb().prepare('UPDATE sessions SET expires_at = ? WHERE sid = ?').run(this.expiryOf(sess), sid);
      callback(null);
    } catch (error) {
      callback(error);
    }
  }

  destroy(sid, callback = () => {}) {
    try {
      getDb().prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
      callback(null);
    } catch (error) {
      callback(error);
    }
  }

  expiryOf(sess) {
    const expires = sess && sess.cookie && sess.cookie.expires;
    return expires ? new Date(expires).getTime() : Date.now() + config.session.ttlMinutes * 60 * 1000;
  }

  /** Deletes expired sessions. Called periodically by the retention job. */
  static prune() {
    return getDb().prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now()).changes;
  }
}

let sessionMiddleware = null;

/**
 * Session middleware for administrator routes only. It is not mounted on
 * public routes, so customers never receive a session cookie.
 */
function adminSession() {
  if (!sessionMiddleware) {
    sessionMiddleware = session({
      name: config.session.cookieName,
      secret: config.session.secret,
      store: new SqliteSessionStore(),
      resave: false,
      saveUninitialized: false,
      rolling: true, // idle timeout: every request pushes expiry forward
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.isProduction,
        maxAge: config.session.ttlMinutes * 60 * 1000,
        path: '/',
      },
    });
  }
  return sessionMiddleware;
}

/** The active administrator for this session, or null. */
function currentAdmin(req) {
  const sess = req.session;
  if (!sess || !sess.adminId) return null;
  if (!sess.createdAt || Date.now() - sess.createdAt > ABSOLUTE_SESSION_LIFETIME_MS) return null;
  const admin = getDb()
    .prepare('SELECT id, username, email FROM admins WHERE id = ? AND is_active = 1')
    .get(sess.adminId);
  return admin || null;
}

/** 401 unless the request carries a valid administrator session. */
function requireAdmin(req, res, next) {
  const admin = currentAdmin(req);
  if (!admin) {
    return next(new AppError(401, 'UNAUTHORIZED', 'Please sign in to continue.'));
  }
  req.admin = admin;
  return next();
}

function safeEqual(a, b) {
  const digestA = crypto.createHash('sha256').update(String(a)).digest();
  const digestB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * CSRF protection (synchroniser token). Every state-changing admin request
 * must echo the per-session token in the X-CSRF-Token header. A cross-site
 * page cannot read the token, and cannot set a custom header without a CORS
 * preflight that this server does not allow.
 */
function requireCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const expected = req.session && req.session.csrfToken;
  const provided = req.get('X-CSRF-Token');
  if (!expected || !provided || !safeEqual(expected, provided)) {
    return next(new AppError(403, 'CSRF_TOKEN_INVALID', 'Your session could not be verified. Please reload the page.'));
  }
  return next();
}

/** API-key authentication for /api/automation/* (header: X-API-Key). */
function requireApiKey(req, res, next) {
  const expected = config.automationApiKey;
  let provided = req.get('X-API-Key');
  if (!provided) {
    const authorization = req.get('Authorization') || '';
    if (authorization.startsWith('Bearer ')) provided = authorization.slice(7);
  }
  if (!expected || !provided || !safeEqual(expected, provided)) {
    return next(new AppError(401, 'INVALID_API_KEY', 'A valid API key is required.'));
  }
  return next();
}

module.exports = {
  SqliteSessionStore,
  adminSession,
  currentAdmin,
  requireAdmin,
  requireCsrf,
  requireApiKey,
};
