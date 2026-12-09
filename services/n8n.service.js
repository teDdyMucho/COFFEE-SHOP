'use strict';

const config = require('../config');
const logger = require('../utils/logger');
const { AppError } = require('../utils/errors');

/**
 * Current café information sent with every chat message, so the assistant can
 * answer menu, price, hours and contact questions straight from live data
 * without calling back into this website. Read fresh from the database for
 * each message. Contains no customer data.
 */
function buildChatContext() {
  // Required lazily: these services pull in the database.
  const settingsService = require('./settings.service');
  const menuService = require('./menu.service');
  const { maxPartySize } = require('./availability.service');
  const info = settingsService.getPublicInfo();
  return {
    generatedAt: new Date().toISOString(),
    cafe: {
      name: info.name,
      tagline: info.tagline,
      description: info.description,
      address: info.address,
      phone: info.phone,
      email: info.email,
      hours: info.hoursLabel,
      openingTime: info.openingTime,
      closingTime: info.closingTime,
      closedDays: info.closedDaysLabel || 'none',
      reservationDurationMinutes: info.reservationDurationMinutes,
      maxGuestsPerReservation: maxPartySize(),
      timezone: info.timezone,
      social: info.social,
    },
    menu: menuService.listItems().map((item) => ({
      name: item.name,
      category: item.category.name,
      price: item.priceFormatted,
      available: item.isAvailable,
      bestseller: item.isBestseller,
      description: item.description,
    })),
  };
}

const FALLBACK_MESSAGE = 'Our assistant is temporarily unavailable. Please try again or use our reservation form.';
const MAX_OUTPUT_LENGTH = 8000;

/** Every chatbot failure carries the same customer-facing fallback message. */
function chatError(status, code) {
  return new AppError(status, code, FALLBACK_MESSAGE);
}

/**
 * Extracts the reply from an n8n response body.
 * Expected: { "output": "…", "sessionId": "…" }. n8n's "Respond to Webhook"
 * node can also wrap that object in a one-element array, which is accepted.
 * @returns {string|null} the reply text, or null when the structure is invalid
 */
function extractOutput(payload) {
  const candidate = Array.isArray(payload) && payload.length === 1 ? payload[0] : payload;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  if (typeof candidate.output !== 'string') return null;
  const output = candidate.output.trim();
  return output.length > 0 ? output.slice(0, MAX_OUTPUT_LENGTH) : null;
}

/**
 * Forwards one customer message to the n8n webhook and returns the AI reply.
 * This function never produces a reply of its own: if n8n is not configured,
 * unreachable, slow or returns something unexpected, it throws.
 *
 *   503 CHAT_NOT_CONFIGURED   N8N_WEBHOOK_URL is empty
 *   503 CHAT_UNAVAILABLE      network failure / connection refused
 *   504 CHAT_TIMEOUT          no response within N8N_TIMEOUT_MS
 *   502 CHAT_UPSTREAM_ERROR   n8n answered with a non-2xx status
 *   502 CHAT_INVALID_RESPONSE body was not the expected JSON structure
 *
 * @param {{ sessionId: string, chatInput: string }} message
 * @returns {Promise<{ output: string, sessionId: string }>}
 */
async function sendChatMessage({ sessionId, chatInput }) {
  const { webhookUrl, authToken, authHeader, timeoutMs } = config.n8n;
  if (!webhookUrl) throw chatError(503, 'CHAT_NOT_CONFIGURED');

  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (authToken) headers[authHeader] = authToken;

  let response;
  try {
    response = await fetch(webhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId,
        chatInput,
        source: 'coffee-shop-website',
        timestamp: new Date().toISOString(),
        // Where the AI Agent's tools reach this website's automation API.
        ...(config.publicBaseUrl ? { apiBaseUrl: config.publicBaseUrl } : {}),
        context: buildChatContext(),
      }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
  } catch (error) {
    if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      logger.warn('n8n.timeout', { timeoutMs });
      throw chatError(504, 'CHAT_TIMEOUT');
    }
    logger.warn('n8n.unreachable', { reason: (error && error.cause && error.cause.code) || error.name });
    throw chatError(503, 'CHAT_UNAVAILABLE');
  }

  if (!response.ok) {
    logger.warn('n8n.bad_status', { status: response.status });
    throw chatError(502, 'CHAT_UPSTREAM_ERROR');
  }

  let payload;
  try {
    payload = JSON.parse(await response.text());
  } catch (error) {
    if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw chatError(504, 'CHAT_TIMEOUT');
    }
    logger.warn('n8n.invalid_json', {});
    throw chatError(502, 'CHAT_INVALID_RESPONSE');
  }

  const output = extractOutput(payload);
  if (output === null) {
    logger.warn('n8n.invalid_structure', {});
    throw chatError(502, 'CHAT_INVALID_RESPONSE');
  }
  return { output, sessionId };
}

/**
 * Sends one reservation event payload to N8N_RESERVATION_WEBHOOK_URL.
 * Used by services/webhook-outbox.service.js, which queues and retries.
 * Never throws; logs nothing (the outbox logs the outcome).
 *
 * @param {object} payload
 * @returns {Promise<{ delivered: boolean, status?: number, reason?: string, body?: string }>}
 */
async function sendReservationWebhook(payload) {
  const { reservationWebhookUrl, reservationWebhookSendAuth, authToken, authHeader, timeoutMs } = config.n8n;
  if (!reservationWebhookUrl) return { delivered: false, reason: 'not_configured' };

  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (reservationWebhookSendAuth && authToken) headers[authHeader] = authToken;

  try {
    const response = await fetch(reservationWebhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await response.text()).slice(0, 500);
    if (!response.ok) return { delivered: false, status: response.status, reason: 'bad_status', body };
    return { delivered: true, status: response.status, body };
  } catch (error) {
    const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    const reason = timedOut ? 'timeout' : (error && error.cause && error.cause.code) || 'unreachable';
    return { delivered: false, reason };
  }
}

module.exports = { buildChatContext, sendChatMessage, extractOutput, sendReservationWebhook, FALLBACK_MESSAGE };
