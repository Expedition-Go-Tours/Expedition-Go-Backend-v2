/**
 * Stays API — process entry point.
 *
 * Intentionally small. Compare with `apps/platform-api/server.js`, which also
 * boots Socket.IO, BullMQ workers, scheduled jobs, the AI cron fallback, the
 * chat email poller and the BM25 index. None of that belongs to Stays.
 *
 * What this process does:
 *   1. load `.env` (resolved from the repo root, not the cwd)
 *   2. validate the environment variables Stays actually needs
 *   3. serve the Stays router + `/health` + `/ready` on 127.0.0.1:5100
 *   4. serve the Stays-only Socket.IO channel at `/stays-socket`
 *   5. expire unpaid marketplace holds on a Stays-local timer
 *   6. shut down gracefully on SIGTERM (Docker stop) and SIGINT
 *
 * What it never does:
 *   - register a shared BullMQ worker or a Platform scheduled job
 *   - run a database migration or `prisma db push`
 *   - require the Platform API process to be running
 */

const dotenv = require('dotenv');
const http = require('http');
const path = require('path');

const ENV_FILE = path.resolve(__dirname, '../../.env');
dotenv.config({ path: ENV_FILE });

// Reuse the GA4 reconciliation? Not needed here — Stays sends no GA4 events and
// has no publish pipeline. Skipping it keeps this process free of that concern.

const { validateStaysEnv } = require('../../config/validateEnv');
validateStaysEnv();

const app = require('./app');
const prisma = require('../../src/core/services/prismaClient');
const redisClient = require('../../src/core/services/redisClient');
const logger = require('../../src/core/services/logger');
const { setupStayRealtime } = require('../../src/core/services/staysRealtime');
const { expireStayHolds } = require('../../src/brands/ghana/staysPaymentService');

const port = Number(process.env.STAYS_PORT || process.env.PORT || 5100);
const host = process.env.STAYS_HOST || process.env.HOST || '127.0.0.1';

const server = http.createServer(app);
const staysSocket = setupStayRealtime(server);

// Marketplace payment holds are Stays-owned state. This timer is deliberately
// local (not a shared Platform scheduler): only Stays knows which inventory
// hold is stale, and the update is idempotent if two instances race.
const holdSweep = setInterval(() => {
  expireStayHolds().catch((err) => console.error('[Stays] hold sweep failed:', err.message));
}, 5 * 60 * 1000);
holdSweep.unref?.();

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`[Startup] stays-api: port ${host}:${port} already in use — is another Stays container running?`);
  } else {
    console.error('[Startup] stays-api HTTP server error:', err?.message || err);
  }
  process.exit(1);
});

server.listen(port, host, () => {
  console.log(`[Startup] stays-api listening on ${host}:${port}`);
  console.log(`[Startup] Environment: ${process.env.NODE_ENV}`);
  console.log(`[Startup] Release: ${process.env.RELEASE_VERSION || 'dev'} (${process.env.RELEASE_COMMIT || 'no-commit'})`);
});

let shuttingDown = false;

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Shutdown] stays-api: ${reason}`);

  // Long-lived websocket clients would otherwise hold `server.close` open until
  // the watchdog fires. Disconnect them first; HTTP requests still drain.
  try {
    staysSocket.disconnectSockets(true);
  } catch {
    // Socket.IO may not have finished initialising during a startup failure.
  }

  // Stop accepting new connections, then let in-flight requests finish.
  server.close(async (err) => {
    if (err) console.error('[Shutdown] server.close error:', err.message);
    try {
      await prisma.$disconnect();
    } catch (e) {
      console.error('[Shutdown] prisma disconnect error:', e?.message || e);
    }
    try {
      await redisClient.quit();
    } catch (e) {
      console.error('[Shutdown] redis quit error:', e?.message || e);
    }
    logger?.flush?.();
    process.exit(0);
  });

  // Do not hang forever on a stuck connection (Docker's stop timeout is 10s by
  // default; exit before it so the container is not SIGKILLed).
  setTimeout(() => {
    console.error('[Shutdown] forced exit after timeout');
    process.exit(1);
  }, 8000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM received'));
process.on('SIGINT', () => shutdown('SIGINT received'));

process.on('unhandledRejection', (err) => {
  console.error('[stays-api] Unhandled rejection:', err?.stack || err?.message || err);
  shutdown('UNHANDLED REJECTION');
});

process.on('uncaughtException', (err) => {
  console.error('[stays-api] Uncaught exception:', err?.stack || err?.message || err);
  shutdown('UNCAUGHT EXCEPTION');
});

module.exports = server;
