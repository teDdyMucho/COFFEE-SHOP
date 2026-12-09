'use strict';

const config = require('../config');

/**
 * Minimal structured logger: one JSON object per line on stdout/stderr.
 * Callers must pass identifiers and codes only — never names, emails, phone
 * numbers, chat text or request bodies.
 */
function write(level, event, fields) {
  if (config.isTest && level !== 'error') return;
  const line = JSON.stringify({ time: new Date().toISOString(), level, event, ...fields });
  if (level === 'error') process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
}

function serializeError(error) {
  if (!error) return undefined;
  return {
    name: error.name,
    message: error.message,
    code: error.code,
    stack: config.isProduction ? undefined : error.stack,
  };
}

module.exports = {
  info: (event, fields = {}) => write('info', event, fields),
  warn: (event, fields = {}) => write('warn', event, fields),
  error: (event, error, fields = {}) => {
    if (config.isTest && process.env.LOG_TEST_ERRORS !== '1') return;
    write('error', event, { ...fields, error: serializeError(error) });
  },
};
