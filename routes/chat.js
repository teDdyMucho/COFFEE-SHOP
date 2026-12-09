'use strict';

const express = require('express');
const n8nService = require('../services/n8n.service');
const { Validator } = require('../middleware/validation');
const { createLimiter } = require('../middleware/rateLimiter');
const { ok } = require('../utils/respond');

const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function createChatRouter() {
  const router = express.Router();

  // POST /api/chat  { sessionId, message }  →  { output, sessionId }
  router.post('/chat', createLimiter('chat'), async (req, res) => {
    const v = new Validator(req.body);
    v.string('sessionId', {
      label: 'Session ID',
      max: 64,
      pattern: SESSION_ID_RE,
      patternMessage: 'Session ID is not valid.',
    });
    v.string('message', { label: 'Message', max: 1000, multiline: true });
    const { sessionId, message } = v.result();

    const reply = await n8nService.sendChatMessage({ sessionId, chatInput: message });
    ok(res, reply);
  });

  return router;
}

module.exports = createChatRouter;
