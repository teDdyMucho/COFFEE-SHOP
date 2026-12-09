'use strict';

/** Standard success envelope (PRD §11.4). */
function ok(res, data = {}, message = 'Request completed successfully', status = 200) {
  return res.status(status).json({ success: true, message, data });
}

function created(res, data = {}, message = 'Resource created successfully') {
  return ok(res, data, message, 201);
}

module.exports = { ok, created };
