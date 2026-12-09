'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const helmet = require('helmet');

const config = require('./config');
const logger = require('./utils/logger');
const { createLimiter } = require('./middleware/rateLimiter');
const { apiNotFound, errorHandler } = require('./middleware/errorHandler');
const { requireJsonBody } = require('./middleware/validation');

const PUBLIC_DIR = path.join(__dirname, 'public');
const LUCIDE_FILE = path.join(__dirname, 'node_modules', 'lucide', 'dist', 'umd', 'lucide.min.js');

/** Restricted CORS: same-origin by default, plus an explicit allow-list. */
function cors(req, res, next) {
  const origin = req.get('Origin');
  if (origin && config.corsAllowedOrigins.includes(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Idempotency-Key');
    res.set('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  return next();
}

/** One structured line per API request: no bodies, query strings or PII. */
function requestLogger(req, res, next) {
  req.id = crypto.randomUUID();
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    if (!req.originalUrl.startsWith('/api/')) return;
    logger.info('request', {
      requestId: req.id,
      method: req.method,
      route: req.baseUrl + (req.route ? req.route.path : req.path),
      status: res.statusCode,
      durationMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
    });
  });
  next();
}

/**
 * Builds the Express application. Kept separate from server.js so tests can
 * start isolated instances on an ephemeral port.
 */
function createApp() {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', config.trustProxy);

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:', 'https:'],
          fontSrc: ["'self'"],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
          ...(config.isProduction ? { upgradeInsecureRequests: [] } : {}),
        },
      },
      strictTransportSecurity: config.isProduction,
      crossOriginEmbedderPolicy: false,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    })
  );

  app.use(requestLogger);

  // ---- API ---------------------------------------------------------------
  const api = express.Router();
  api.use(cors);
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.use(createLimiter('api'));
  api.use(express.json({ limit: '20kb' }));
  api.use(requireJsonBody);

  api.use(require('./routes/system'));
  api.use(require('./routes/menu'));
  api.use(require('./routes/reservations')());
  api.use(require('./routes/chat')());
  api.use('/automation', require('./routes/automation')());
  api.use('/admin', require('./routes/admin').createAdminRouter());
  api.use(apiNotFound);
  app.use('/api', api);

  // ---- Pages and static assets -------------------------------------------
  app.use(require('./routes/admin').adminPageGuard());
  app.get('/vendor/lucide.min.js', (req, res) => {
    res.set('Cache-Control', 'public, max-age=86400');
    res.sendFile(LUCIDE_FILE);
  });
  app.use(
    express.static(PUBLIC_DIR, {
      extensions: ['html'],
      setHeaders(res, filePath) {
        if (filePath.includes(`${path.sep}images${path.sep}`)) {
          res.set('Cache-Control', 'public, max-age=86400');
        } else {
          res.set('Cache-Control', 'no-cache');
        }
      },
    })
  );

  app.use((req, res) => {
    res.status(404).sendFile(path.join(PUBLIC_DIR, '404.html'));
  });
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
