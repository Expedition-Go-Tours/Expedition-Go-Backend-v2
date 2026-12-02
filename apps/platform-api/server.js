console.log('[BOOT] server.js started');

const dotenv = require('dotenv');
const http = require('http');
const { Server } = require('socket.io');
const prisma = require('../../src/core/services/prismaClient');
const { setIO, setupPrismaMiddleware } = require('../../src/core/services/dataChangeEmitter');
const { registerWorkers, closeAll, registerSchedules, verifySchedules, enqueueNotification, enqueueEvent, startResumeMonitor } = require('../../src/core/services/queue');
const { startAiCronFallback } = require('../../src/core/services/aiCronFallback');
const redisClient = require('../../src/core/services/redisClient');
const logger = require('../../src/core/services/logger');
const { socketOrigins, isAllowedOrigin } = require('../../config/corsOrigins');

// PM2 cluster worker index. Scheduling is owned entirely by BullMQ Job
// Schedulers (utils/queue.js registerSchedules) — no in-process timers or
// per-run locks remain. isPrimaryWorker is still used for one-shot boot work
// (AI cron, BM25 index) that must run exactly once per machine.
// NOTE: NODE_APP_INSTANCE is a per-machine PM2 identity, NOT distributed
// leader election — worker 0 exists on EVERY machine.
const isPrimaryWorker = Number(process.env.NODE_APP_INSTANCE || 0) === 0;

let io;

let shuttingDown = false;

const shutdown = async (reason, err) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${reason}! Shutting down...`);

  if (err) {
    console.log(err.name, err.message);
    console.error(err.stack);
  }

  // 1) Stop the AI cron fallback worker.
  try {
    const { stopAiCronFallback } = require('../../src/core/services/aiCronFallback');
    stopAiCronFallback();
  } catch (err) {
    logger.warn('[shutdown] stopAiCronFallback failed:', err?.message);
  }

  // 2) Stop accepting NEW connections; drain in-flight requests. pm2 reload
  //    sends SIGINT then waits kill_timeout before SIGKILL, so finish fast.
  const drain = () =>
    new Promise((resolve) => {
      if (!server) return resolve();
      // Stop the listener; keep-alive idle sockets no longer hold the drain open.
      server.close(() => resolve());
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
      // Force-resolve after a short grace so a hung request can't block SIGKILL.
      setTimeout(resolve, 5000).unref?.();
    });

  try {
    if (io) {
      io.close(() => {});
    }
  } catch (e) {
    console.error('Error closing Socket.IO:', e?.message || e);
  }

  await drain();

  // 3) Tear down infra (Prisma, queue, Redis) then exit.
  try {
    await prisma.$disconnect();
    console.log('Prisma disconnected');
  } catch (e) {
    console.error('Error disconnecting Prisma:', e?.message || e);
  }

  try {
    await closeAll();
  } catch (e) {
    console.error('Error closing queue:', e?.message || e);
  }

  try {
    await redisClient.quit();
  } catch (e) {
    console.error('Error quitting Redis:', e?.message || e);
  }

  process.exit(err ? 1 : 0);
};

// Known non-fatal error classes that must never take down the process. These
// are infrastructure blips (Upstash throttling, dropped TLS sockets) that the
// app already degrades around; log-and-continue instead of shutting down.
function isNonFatalError(err) {
  if (!err || typeof err.message !== 'string') return false;
  const msg = `${err.message} ${err.stack || ''}`;
  return /Socket closed unexpectedly|Connection is closed|Connection closed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|max requests limit|@redis\/client|ioredis|Redis connection/.test(msg);
}

process.on('uncaughtException', (err) => {
  if (isNonFatalError(err)) {
    console.warn('[uncaughtException] Non-fatal error â€” continuing:', err.message);
    return;
  }
  shutdown('UNCAUGHT EXCEPTION', err);
});

// Resolve relative to this file, not the process cwd: the container starts at
// `/app`, PM2 starts at the repository root, and a local developer may start
// from anywhere. All three must load the same `.env`.
const ENV_FILE = require('path').resolve(__dirname, '../../.env');
dotenv.config({ path: ENV_FILE });

// The GA4 credentials are the one pair where a stale process environment has
// already cost a week of purchase events: pm2 keeps its own copy of the env and
// dotenv never overwrites an existing key, so `.env` (the deployed source of
// truth) must be re-applied explicitly. Required before anything can send.
require('../../src/core/services/ga4Measurement').reconcileEnvFromFile(ENV_FILE);

const { validateEnv } = require('../../config/validateEnv');
validateEnv();

// Local development against shared infrastructure (SSH tunnel to the existing
// Postgres/Redis) must never consume the production queues or run scheduled
// mutations. Set DISABLE_BACKGROUND_JOBS=1 in .env for a request-serving-only
// local process; the Stays API never starts workers at all.
// Read AFTER dotenv so the value from .env is visible here.
const backgroundJobsDisabled = process.env.DISABLE_BACKGROUND_JOBS === '1';

const app = require('./app');

const port = process.env.PORT || 5000;
// Loopback by default. Only the reverse proxy (Nginx on the host, or the
// sidecar in a bridged Compose setup) needs to reach this port; binding
// 0.0.0.0 published the API directly to every interface on the VPS. Override
// with HOST only for a local tunnelling/debug setup.
const host = process.env.HOST || '127.0.0.1';

process.on('unhandledRejection', (err) => {
  // ioredis rejects in-flight commands with "Connection is closed" when the
  // Upstash TLS socket drops (e.g. request-limit throttling). That's an
  // infrastructure blip, not an app bug â€” log it and keep serving; the
  // degraded-mode fallbacks handle the actual work. Anything else still shuts
  // down so real bugs stay loud.
  if (isNonFatalError(err)) {
    console.warn('[unhandledRejection] Non-fatal error â€” continuing:', err?.message);
    return;
  }
  shutdown('UNHANDLED REJECTION', err);
});

process.on('SIGTERM', () => {
  shutdown('SIGTERM received');
});

process.on('SIGINT', () => {
  shutdown('SIGINT received');
});

const server = http.createServer(app);

// A bind failure (EADDRINUSE) means another process/daemon already owns the
// port. Fail loudly but exit cleanly so PM2's exp_backoff_restart_delay spaces
// retries out instead of tight-looping the whole process tree.
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`[Startup] Port ${port} already in use — another process or PM2 daemon is bound to it. Exiting for PM2 backoff.`);
  } else {
    console.error('[Startup] HTTP server error:', err?.message || err);
  }
  process.exit(1);
});

// Listen immediately so health checks pass while async init completes.
// `host` is loopback by default (see the note above).
server.listen(port, host, () => {
  console.log(`[Startup] platform-api listening on ${host}:${port}`);
  console.log(`[Startup] Environment: ${process.env.NODE_ENV}`);
});

// Inbound chat email poller — independent of Resend webhooks so replies are
// ingested even if a webhook is delayed/dropped. Deduped by Message-ID.
if (process.env.RESEND_API_KEY) {
  const { pollReceivedEmails } = require('../../src/core/services/chatEmailIngest');
  const runPoll = () => pollReceivedEmails().catch((err) => console.error(`[ChatEmailIngest] poll error: ${err.message}`));
  runPoll();
  setInterval(runPoll, 15_000);
}

setupSocketIO();

// Async initialization (Prisma, Redis, queue workers) — non-blocking.
// Scheduling is fully owned by BullMQ Job Schedulers (registerSchedules in
// utils/queue.js); EVERY worker registers BullMQ consumers (each job runs once
// via Redis). AI cron + the BM25 index build are kept on the primary worker.
(async () => {
  try {
    await prisma.$connect();
    console.log('[Startup] PostgreSQL connected');
  } catch (err) {
    console.error('[Startup] PostgreSQL connection failed:', err?.message || err);
  }

  setupPrismaMiddleware(prisma);

  // Ensure the Redis client exists & a connect was attempted BEFORE queue/
  // scheduler setup — probe() (used inside setupQueueWorkers) used to run
  // before any connection existed and wrongly reported Redis "unavailable",
  // which skipped registerWorkers() at boot.
  const redisOk = await redisClient.isRedisAvailable();

  // Wire the Socket.IO Redis adapter (rooms/broadcasts across cluster workers).
  // Must run after io exists (setupSocketIO() ran above) and after Redis is
  // known-good so the adapter actually connects.
  setupRedisAdapter();

  await setupQueueWorkers(redisOk);

  if (isPrimaryWorker) {
    // AI cron fallback — processes PENDING/FAILED tours directly. Never run it
    // from a developer machine pointed at shared infrastructure.
    if (!backgroundJobsDisabled) startAiCronFallback();

    // Build BM25 search index in background (non-blocking, read-only)
    buildBm25Index().catch(err => console.warn('[BM25] Index build failed:', err.message));
  }
})();

async function buildBm25Index() {
  const bm25 = require('../../src/core/services/bm25Index');
  const prisma = require('../../src/core/services/prismaClient');
  const tours = await prisma.tour.findMany({
    where: { status: 'ACTIVE' },
    select: {
      id: true, title: true, description: true, tags: true, category: true,
      city: true, country: true, attractions: true, aiMoodTags: true, aiPrimaryCategory: true,
    },
  });
  bm25.buildIndex(tours);
}

function setupRedisAdapter() {
  if (!process.env.REDIS_URL) return;
  (async () => {
    // Gate on the shared degraded-mode state first: if Redis is already
    // quota-limited/unavailable, don't even create the pub/sub clients â€” an
    // orphaned, unguarded client is exactly what used to crash the process.
    if (!(await redisClient.isRedisAvailable())) {
      console.warn('[Socket.IO] Redis unavailable â€” using in-process adapter (single instance fallback)');
      return;
    }
    try {
      const { createAdapter } = require('@socket.io/redis-adapter');
      // Pub/sub clients share the same ioredis connection, degraded-mode state
      // and error handling as the rest of the app (no separate `redis` stack).
      const { pub, sub } = redisClient.getPubSubClients();
      await Promise.all([pub.connect(), sub.connect()]);
      io.adapter(createAdapter(pub, sub));
      console.log('[Socket.IO] Redis adapter connected');
    } catch (err) {
      console.warn('[Socket.IO] Redis adapter unavailable:', err?.message);
    }
  })();
}

async function setupQueueWorkers(redisOk = true) {
  if (backgroundJobsDisabled) {
    console.warn('[Queue] DISABLE_BACKGROUND_JOBS=1 — skipping queue workers and schedulers (local request-serving mode)');
    return;
  }
  console.log(`[Startup] worker ${process.env.NODE_APP_INSTANCE || 0} — checking Redis for queue workers...`);
  startResumeMonitor();

  // Scheduling is fully owned by BullMQ Job Schedulers (see SCHEDULES in
  // utils/queue.js + registerSchedules below) — no in-process timers remain.

  // ── Queue consumers (EVERY worker registers BullMQ workers; shared via Redis) ──
  if (!redisOk) {
    console.warn('[Queue] Redis unavailable — using inline fallback (workers will register on recovery)');
    return;
  }
  registerWorkers(app);
  console.log('[Queue] Workers registered');

  // ── Job Schedulers (BullMQ = single scheduling authority) ─────────────
  // Register + verify every schedule. Idempotent — safe to run on all workers.
  // Missing schedulers log LOUDLY but never block boot (resume monitor retries).
  await registerSchedules();
  try {
    const schedVerify = await verifySchedules();
    if (schedVerify.missing.length > 0) {
      console.error(`[SCHEDULER_HEALTH] CRITICAL Missing schedulers at boot: ${schedVerify.missing.join(', ')}`);
    } else {
      console.log(`[Queue] Schedulers verified (${schedVerify.registered}/${schedVerify.expected})`);
    }
  } catch (err) {
    console.error('[SCHEDULER_HEALTH] CRITICAL Could not verify schedulers at boot:', err?.message);
  }

  // ── One-shot boot work (PRIMARY only — global actions must not duplicate) ──
  if (!isPrimaryWorker) return;

  // Backfill: publish all existing Ghana suppliers' tours on boot (one-shot;
  // the 30-min reconcile is owned by the scheduled reconcile-ghana job).
  const { reconcileGhanaPublish } = require('../../src/core/services/autoPublishGhana');
  reconcileGhanaPublish().catch((err) => logger.warn('[scheduler] startup ghana-publish reconcile failed:', err?.message));

  // Backfill: publish all existing non-Ghana African suppliers' tours on boot
  const { reconcileTravioAfricaPublish } = require('../../src/core/services/autoPublishTravioAfrica');
  reconcileTravioAfricaPublish().catch((err) => logger.warn('[scheduler] startup travioafrica-publish reconcile failed:', err?.message));

  // NOTE: low-risk cleanup/aggregation jobs no longer get a boot catch-up —
  // their BullMQ Job Schedulers fire them on cadence (state-based recovery,
  // no interval replay). Homepage precompute stays (first-request latency).

  // Pre-compute homepage sections so the first user request is served instantly
  const { enqueueHomepagePrecompute } = require('../../src/core/services/queue');
  enqueueHomepagePrecompute().catch((err) => logger.warn('[scheduler] startup homepage-precompute failed:', err?.message));
}

function setupSocketIO() {
  io = new Server(server, {
    cors: {
      origin: (origin, callback) => {
        callback(null, isAllowedOrigin(origin, socketOrigins()));
      },
      credentials: true,
    },
    transports: ['websocket'],
    allowEIO3: true,
  });

  app.set('io', io);
  setIO(io);

  console.log('[Startup] Socket.IO configured');

  io.engine.on('connection_error', (err) => {
    console.warn('Socket.IO connection error:', err.message);
  });

  const connectionAttempts = new Map();
  const RATE_LIMIT = 10;
  const RATE_WINDOW = 60 * 1000;

  // Prevent unbounded growth of the connectionAttempts Map.
  // Every unique IP (bots, scanners, users) adds an entry that is never
  // removed. This 60s cleanup evicts entries with no recent attempts.
  const cleanupConnectionAttempts = () => {
    const now = Date.now();
    for (const [ip, attempts] of connectionAttempts) {
      const recent = attempts.filter(t => now - t < RATE_WINDOW);
      if (recent.length === 0) connectionAttempts.delete(ip);
      else connectionAttempts.set(ip, recent);
    }
  };
  setInterval(cleanupConnectionAttempts, 60_000).unref?.();

  io.use(async (socket, next) => {
    try {
      const ip = socket.handshake.address;
      const now = Date.now();
      const attempts = connectionAttempts.get(ip) || [];
      const recent = attempts.filter(t => now - t < RATE_WINDOW);
      if (recent.length >= RATE_LIMIT) {
        return next(new Error('Too many connection attempts'));
      }
      recent.push(now);
      connectionAttempts.set(ip, recent);

      const parseCookies = (h) => (h || '').split(';').reduce((o, p) => {
        const [k, ...v] = p.trim().split('=');
        if (k) o[k.trim()] = v.join('=');
        return o;
      }, {});
      const cookies = parseCookies(socket.handshake.headers.cookie);
      const token = socket.handshake.auth?.token || cookies.accessToken;

      if (!token) {
        return next(new Error('No token provided'));
      }

      let decoded;
      try {
        const { verifyAccessToken } = require('../../config/jwt');
        decoded = verifyAccessToken(token);
      } catch {
        return next(new Error('Invalid token'));
      }

      const user = await prisma.user.findUnique({
        where: { id: decoded.userId },
        select: { id: true, roles: true, active: true, name: true, email: true },
      });

      if (!user || !user.active) {
        return next(new Error('User not found or inactive'));
      }

      socket.userId = user.id;
      socket.userRoles = user.roles;
      socket.userName = user.name || 'Unknown';
      // Needed to resolve the supplier account behind a team member.
      socket.userEmail = user.email;

      const ttl = decoded.exp * 1000 - Date.now();
      if (ttl > 0) {
        setTimeout(() => {
          socket.emit('auth:expired', { message: 'Token expired, please reconnect' });
          socket.disconnect(true);
        }, ttl);
      }

      next();
    } catch {
      next(new Error('Authentication failed'));
    }
  });

  io.on('connection', (socket) => {
    console.log('Socket connected:', socket.id, { userId: socket.userId, roles: socket.userRoles });

    if (socket.userRoles.includes('admin')) {
      socket.join('admin-room');
      const chatService = require('../../src/core/services/chatService');
      chatService.getSharedAdminId().then(sharedId => {
        if (sharedId) socket.join(`user:${sharedId}`);
      });
    }

    if (socket.userRoles.includes('expedition')) {
      socket.join('expedition-room');
      const chatService = require('../../src/core/services/chatService');
      chatService.getSharedExpeditionId().then(sharedId => {
        if (sharedId) socket.join(`user:${sharedId}`);
      });
    }

    socket.join(`user:${socket.userId}`);

    // An accepted team member is a separate socket (their own account) but the
    // conversations they work belong to the supplier account, so they also join
    // the owner's user room — otherwise support agents only ever see messages
    // that arrive after a manual refresh. Resolved best-effort: a failure here
    // only costs real-time updates, never the request/response APIs.
    const { resolveChatAccessForUser } = require('../../middleware/teamRoleMiddleware');
    resolveChatAccessForUser({ id: socket.userId, roles: socket.userRoles, email: socket.userEmail })
      .then(({ supplierId, viaMembership, canChat }) => {
        if (supplierId && supplierId !== socket.userId) {
          socket.supplierId = supplierId;
          // That room carries the account's live customer messages
          // (chat:message / chat:typing / chat:delivered), so a member may only
          // join it when they may read the inbox. Refusing the events below is
          // not enough on its own: a room join is a subscription, and a
          // subscription delivers without asking.
          if (canChat) socket.join(`user:${supplierId}`);
        }
        // A member without `chat.view` (i.e. not admin/support) is refused the
        // chat events below, exactly as the HTTP routes refuse them — joining a
        // conversation room would otherwise stream the inbox to them.
        if (viaMembership) socket.chatAllowed = canChat;
      })
      .catch((err) => {
        console.warn('[socket] supplier identity lookup failed:', err?.message);
        // Unknown rights means no chat for a member; the lookup failing for the
        // owner or a customer changes nothing, since they are never restricted.
        socket.chatAllowed = socket.chatAllowed ?? true;
      });

    socket.on('review:respond', async (payload, ack) => {
      try {
        const { reviewId, response } = payload || {};
        if (!reviewId || !response || !response.trim()) {
          return ack?.({ status: 'error', message: 'reviewId and response are required' });
        }
        if (!socket.userRoles.includes('supplier')) {
          return ack?.({ status: 'error', message: 'Only suppliers can respond to reviews' });
        }

        const review = await prisma.review.findFirst({
          where: {
            id: reviewId,
            tour: { supplierId: socket.userId },
            status: 'APPROVED'
          },
          include: {
            customer: { select: { id: true, name: true } },
            tour: { select: { id: true, title: true } }
          }
        });

        if (!review) {
          return ack?.({ status: 'error', message: 'Review not found or access denied' });
        }

        if (review.supplierResponse) {
          return ack?.({ status: 'error', message: 'Response already exists for this review' });
        }

        const updated = await prisma.review.update({
          where: { id: reviewId },
          data: {
            supplierResponse: response,
            supplierResponseAt: new Date()
          },
          include: {
            customer: { select: { id: true, name: true, photoURL: true } },
            tour: { select: { id: true, title: true } }
          }
        });

        io.to(`user:${review.customerId}`).emit('review:response', {
          reviewId: updated.id,
          tourId: updated.tourId,
          tourTitle: review.tour.title,
          supplierResponse: updated.supplierResponse,
          supplierResponseAt: updated.supplierResponseAt
        });

        enqueueNotification({
          userId: review.customerId,
          type: 'REVIEW_RECEIVED',
          title: 'Supplier Responded to Your Review',
          message: `The supplier responded to your review for "${review.tour.title}"`,
          data: { reviewId: review.id, tourId: review.tourId }
        }).catch((err) => console.error('[Notification] enqueueNotification failed:', err.message));

        ack?.({ status: 'success', data: { review: updated } });

        enqueueEvent({
          name: 'review.responded',
          userId: socket.userId,
          resource: 'Review',
          resourceId: reviewId,
          properties: { tourId: review.tourId, customerId: review.customerId },
          source: 'web',
        });
      } catch (err) {
        console.error('Socket review:respond error:', err);
        ack?.({ status: 'error', message: 'Internal server error' });
      }
    });

    const chatService = require('../../src/core/services/chatService');

    /**
     * The identity every chat socket event runs its participant check against.
     *
     * Admins share one chat identity. A team member is a socket of their own but
     * the conversations they work belong to the supplier account, resolved once
     * at connect time into `socket.supplierId`. Owners and customers are simply
     * themselves.
     */
    const chatAccessId = async () => (
      socket.userRoles.includes('admin')
        ? (await chatService.getSharedAdminId()) || socket.userId
        : (socket.supplierId || socket.userId)
    );

    // Set from `resolveChatAccessForUser` at connect. A member without chat.view
    // is refused here; undefined means the lookup has not landed yet, and only a
    // member can ever be refused, so treat it as allowed until proven otherwise.
    const chatAllowed = () => socket.chatAllowed !== false;
    const chatDenied = (ack) => ack?.({ status: 'error', message: 'Access denied' });

    socket.on('chat:join', async (payload, ack) => {
      try {
        if (!chatAllowed()) return chatDenied(ack);
        const { conversationId } = payload || {};
        if (!conversationId) return ack?.({ status: 'error', message: 'conversationId required' });

        const effectiveUserId = await chatAccessId();

        const participant = await prisma.conversationParticipant.findUnique({
          where: { conversationId_userId: { conversationId, userId: effectiveUserId } }
        });

        if (!participant) return ack?.({ status: 'error', message: 'Access denied' });

        socket.join(`conversation:${conversationId}`);
        ack?.({ status: 'success' });
      } catch (err) {
        console.error('Socket chat:join error:', err);
        ack?.({ status: 'error', message: 'Internal server error' });
      }
    });

    socket.on('chat:leave', async (payload, ack) => {
      try {
        if (!chatAllowed()) return chatDenied(ack);
        const { conversationId } = payload || {};
        if (!conversationId) return ack?.({ status: 'error', message: 'conversationId required' });

        const effectiveUserId = await chatAccessId();

        const participant = await prisma.conversationParticipant.findUnique({
          where: { conversationId_userId: { conversationId, userId: effectiveUserId } }
        });

        if (!participant) return ack?.({ status: 'error', message: 'Access denied' });

        socket.leave(`conversation:${conversationId}`);
        ack?.({ status: 'success' });
      } catch (err) {
        console.error('Socket chat:leave error:', err);
        ack?.({ status: 'error', message: 'Internal server error' });
      }
    });

    socket.on('chat:message', async (payload, ack) => {
      try {
        if (!chatAllowed()) return chatDenied(ack);
        const { conversationId, content, attachmentUrl, attachmentType } = payload || {};

        if (!conversationId) return ack?.({ status: 'error', message: 'conversationId required' });
        if (!content && !attachmentUrl) return ack?.({ status: 'error', message: 'content or attachment required' });
        if (content && content.length > 5000) return ack?.({ status: 'error', message: 'Message too long (max 5000 characters)' });

        const accessId = await chatAccessId();

        const participant = await prisma.conversationParticipant.findUnique({
          where: { conversationId_userId: { conversationId, userId: accessId } }
        });

        if (!participant) return ack?.({ status: 'error', message: 'Access denied' });

        // `accessId` owns the conversation; `socket.userId` is recorded as the
        // author, so a support reply is attributed to the agent who wrote it.
        const message = await chatService.sendMessage(conversationId, accessId, socket.userId, content || '', {
          url: attachmentUrl,
          type: attachmentType,
        });

        io.to(`conversation:${conversationId}`).emit('chat:message', {
          conversationId,
          message,
        });

        // The counterpart is never a team member, so it is never the supplier
        // account either — one lookup, keyed on the account that spoke.
        const recipient = await prisma.conversationParticipant.findFirst({
          where: { conversationId, userId: { not: accessId } },
          select: { userId: true }
        });
        if (recipient) {
          io.to(`user:${recipient.userId}`).emit('chat:message', {
            conversationId,
            message,
          });
        }

        ack?.({ status: 'success', data: { message } });
      } catch (err) {
        console.error('Socket chat:message error:', err);
        ack?.({ status: 'error', message: 'Internal server error' });
      }
    });

    socket.on('chat:typing', async (payload) => {
      try {
        if (!chatAllowed()) return;
        const { conversationId, isTyping } = payload || {};
        if (!conversationId) return;

        const effectiveUserId = await chatAccessId();

        const participant = await prisma.conversationParticipant.findUnique({
          where: { conversationId_userId: { conversationId, userId: effectiveUserId } }
        });

        if (!participant) {
          console.warn(`[chat:typing] Participant not found: conv=${conversationId}, userId=${effectiveUserId}, socketUserId=${socket.userId}`);
          return;
        }

        socket.to(`conversation:${conversationId}`).emit('chat:typing', {
          conversationId,
          userId: effectiveUserId,
          isTyping: !!isTyping,
        });

        const recipient = await prisma.conversationParticipant.findFirst({
          where: { conversationId, userId: { not: effectiveUserId } },
          select: { userId: true },
        });
        if (recipient) {
          io.to(`user:${recipient.userId}`).emit('chat:typing', {
            conversationId,
            userId: effectiveUserId,
            isTyping: !!isTyping,
            userName: socket.userName || 'Someone',
          });
        }
      } catch (err) {
        console.error('Socket chat:typing error:', err);
      }
    });

    socket.on('chat:mark-read', async (payload, ack) => {
      try {
        if (!chatAllowed()) return chatDenied(ack);
        const { conversationId } = payload || {};
        if (!conversationId) return ack?.({ status: 'error', message: 'conversationId required' });

        const effectiveUserId = await chatAccessId();

        const participant = await prisma.conversationParticipant.findUnique({
          where: { conversationId_userId: { conversationId, userId: effectiveUserId } }
        });

        if (!participant) return ack?.({ status: 'error', message: 'Access denied' });

        await chatService.markAsRead(conversationId, effectiveUserId);

        socket.to(`conversation:${conversationId}`).emit('chat:mark-read', {
          conversationId,
          readBy: effectiveUserId,
          readAt: new Date().toISOString(),
        });

        ack?.({ status: 'success' });
      } catch (err) {
        console.error('Socket chat:mark-read error:', err);
        ack?.({ status: 'error', message: 'Internal server error' });
      }
    });

    socket.on('chat:delivered', async (payload) => {
      try {
        if (!chatAllowed()) return;
        const { conversationId, messageIds } = payload || {};
        if (!conversationId || !messageIds?.length) return;

        const effectiveUserId = await chatAccessId();

        const participant = await prisma.conversationParticipant.findUnique({
          where: { conversationId_userId: { conversationId, userId: effectiveUserId } }
        });

        if (!participant) return;

        socket.to(`conversation:${conversationId}`).emit('chat:delivered', {
          conversationId,
          messageIds,
          deliveredTo: effectiveUserId,
        });

        const recipient = await prisma.conversationParticipant.findFirst({
          where: { conversationId, userId: { not: effectiveUserId } },
          select: { userId: true }
        });
        if (recipient) {
          io.to(`user:${recipient.userId}`).emit('chat:delivered', {
            conversationId,
            messageIds,
            deliveredTo: effectiveUserId,
          });
        }
      } catch (err) {
        console.error('Socket chat:delivered error:', err);
      }
    });

    socket.on('error', (err) => {
      console.warn('Socket error:', socket.id, err.message);
    });

    socket.on('disconnect', (reason) => {
      console.log('Socket disconnected:', socket.id, reason);
    });
  });

  server.on('clientError', (err, socket) => {
    if (err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT') {
      return;
    }
    console.warn('HTTP client error:', err.message);
    socket.destroy(err);
  });

  // Socket.IO manages its own heartbeat (pingInterval/pingTimeout). A
  // socket-level timeout here would destroy idle long-poll and pooled
  // keep-alive connections with no HTTP response (net::ERR_EMPTY_RESPONSE).
  server.timeout = 0;
}
