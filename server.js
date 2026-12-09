'use strict';

const config = require('./config');
const logger = require('./utils/logger');
const { getDb, closeDb } = require('./database/db');
const { initialiseDatabase } = require('./database/seed');
const { createApp } = require('./app');
const { startRetentionJob } = require('./services/retention.service');
const { startOutboxWorker } = require('./services/webhook-outbox.service');

async function main() {
  getDb(); // opens the database and applies schema.sql
  const { seeded, admin } = await initialiseDatabase();
  logger.info('database.ready', { ...seeded, admin });

  if (admin === 'skipped') {
    logger.warn('admin.not_provisioned', {
      hint: 'No administrator exists. Set ADMIN_USERNAME, ADMIN_EMAIL and ADMIN_INITIAL_PASSWORD in .env and restart.',
    });
  }
  if (!process.env.SESSION_SECRET) {
    logger.warn('session.ephemeral_secret', {
      hint: 'SESSION_SECRET is not set; admin sessions will be invalidated on every restart.',
    });
  }
  if (!config.n8n.webhookUrl) {
    logger.warn('chat.not_configured', {
      hint: 'N8N_WEBHOOK_URL is not set; the chatbot will show its fallback message.',
    });
  }
  if (!config.n8n.reservationWebhookUrl) {
    logger.warn('reservation_webhook.not_configured', {
      hint: 'N8N_RESERVATION_WEBHOOK_URL is not set; reservations are not sent to n8n / Google Sheets.',
    });
  }
  if (!config.automationApiKey) {
    logger.warn('automation.not_configured', {
      hint: 'AUTOMATION_API_KEY is not set; /api/automation/* rejects every request.',
    });
  }

  const app = createApp();
  const stopRetentionJob = startRetentionJob();
  const stopOutboxWorker = startOutboxWorker();

  const server = app.listen(config.port, () => {
    logger.info('server.started', {
      url: `http://localhost:${server.address().port}`,
      env: config.env,
      timezone: config.timezone,
    });
  });

  const shutdown = (signal) => {
    logger.info('server.stopping', { signal });
    stopRetentionJob();
    stopOutboxWorker();
    server.close(() => {
      closeDb();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  process.stderr.write(`Startup failed: ${error.message}\n`);
  process.exit(1);
});
