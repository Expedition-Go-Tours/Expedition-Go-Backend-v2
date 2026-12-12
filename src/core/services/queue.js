/**
 * Queue Infrastructure — BullMQ + Redis Background Jobs
 *
 * Decouples async work from the request-response cycle:
 *  - Email delivery (retry on failure, back-off)
 *  - WebSocket + DB notifications
 *  - Analytics event batch-processing
 *  - Scheduled aggregation refresh (materialized views, counters)
 *
 * DESIGN:
 *  - Each queue has a dedicated Redis key prefix — no namespace collisions.
 *  - Jobs are idempotent where possible (via job.id or dedup keys).
 *  - Workers start in server.js (not app.js) so the HTTP layer can fail fast
 *    while background processing continues independently.
 *
 * @author Tour Platform Team
 * @version 1.0.0
 */

const { Queue, Worker } = require('bullmq');
const { getConnection, isRedisAvailable, isReady, isLimitError, markUnavailable, probe } = require('./redisClient');


const QUEUE_NAMES = {
  EVENTS:     'analytics-events',
  NOTIFICATIONS: 'communications-notifications',
  EMAILS:     'communications-emails',
  AGGREGATIONS: 'analytics-aggregations',
  CLEANUP:    'system-cleanup',
  STRIPE:         'platform-stripe',
  WEBHOOK_RETRY:  'webhook-retry',
  CONTENT_SYNC:   'content-sync',
  HOMEPAGE_PRECOMPUTE: 'homepage-precompute',
  AI_SCORING: 'ai-scoring',
  GHANA_PUBLISH: 'ghana-publish',
  TRAVIO_AFRICA_PUBLISH: 'travioafrica-publish',
};

const DEFAULT_JOB_OPTIONS = {
  attempts: 3,                      
  backoff: { type: 'exponential', delay: 2000 },
  removeOnComplete: { age: 24 * 3600, count: 100 },  // Keep for 1 day
  removeOnFail: { age: 7 * 24 * 3600 },              
};


const queueInstances = new Map();
const workers = [];
const pausedWorkers = new Set();
/**
 * queueName -> { processor, concurrency } for every worker registerWorkers has
 * created. Recovery needs this: if a Worker dies (connection blip, uncaught
 * error) its closure is gone, and without the spec there is no way to put it
 * back — which is exactly how 12 scheduled jobs went 55 minutes without running.
 */
const workerSpecs = new Map();
let resumeMonitor = null;
let monitorStartedAt = null;
let lastMonitorTickAt = null;
let lastWorkerErrorLog = 0;
let lastMonitorLogAt = 0;
/** queueName -> last rebuild timestamp. Bounds how often one queue can be torn down. */
const rebuildCooldown = new Map();
const REBUILD_COOLDOWN_MS = 5 * 60 * 1000;
let closed = false;

function getQueue(queueName) {
  if (!queueInstances.has(queueName)) {
    queueInstances.set(
      queueName,
      new Queue(queueName, {
        connection: getConnection(),
        defaultJobOptions: DEFAULT_JOB_OPTIONS,
      })
    );
  }
  return queueInstances.get(queueName);
}

// ---------------------------------------------------------------------------
// Convenience accessors
// ---------------------------------------------------------------------------
const eventQueue       = () => getQueue(QUEUE_NAMES.EVENTS);
const notificationQueue = () => getQueue(QUEUE_NAMES.NOTIFICATIONS);
const emailQueue       = () => getQueue(QUEUE_NAMES.EMAILS);
const aggregationQueue = () => getQueue(QUEUE_NAMES.AGGREGATIONS);
const cleanupQueue     = () => getQueue(QUEUE_NAMES.CLEANUP);
const stripeQueue      = () => getQueue(QUEUE_NAMES.STRIPE);
const webhookRetryQueue = () => getQueue(QUEUE_NAMES.WEBHOOK_RETRY);
const contentSyncQueue  = () => getQueue(QUEUE_NAMES.CONTENT_SYNC);
const homepagePrecomputeQueue = () => getQueue(QUEUE_NAMES.HOMEPAGE_PRECOMPUTE);
const aiScoringQueue = () => getQueue(QUEUE_NAMES.AI_SCORING);
const ghanaPublishQueue = () => getQueue(QUEUE_NAMES.GHANA_PUBLISH);
const travioAfricaPublishQueue = () => getQueue(QUEUE_NAMES.TRAVIO_AFRICA_PUBLISH);

// ---------------------------------------------------------------------------
// Job Schedulers (single scheduling authority — BullMQ repeatable jobs)
// ---------------------------------------------------------------------------
// Cadences mirror the pre-BullMQ in-process timers exactly. Every entry is
// scheduled via queue.upsertJobScheduler with a STABLE id (sched:<jobName>), so
// re-registration on any worker/boot is idempotent — never a duplicate.
// Jobs are delivered at-least-once; business correctness lives in the
// idempotent handlers (DB status transitions + Stripe PaymentIntent semantics).
const SCHEDULES = [
  // CLEANUP — low-risk maintenance
  { jobName: 'cleanup-expired-cart',       queue: 'cleanup',      everyMs: 5 * 60 * 1000 },
  { jobName: 'cleanup-notifications',      queue: 'cleanup',      everyMs: 24 * 3600 * 1000 },
  { jobName: 'cleanup-audit-logs',         queue: 'cleanup',      everyMs: 24 * 3600 * 1000 },
  { jobName: 'purge-archived-tours',       queue: 'cleanup',      everyMs: 24 * 3600 * 1000 },
  { jobName: 'expire-special-offers',      queue: 'cleanup',      everyMs: 24 * 3600 * 1000 },
  { jobName: 'expire-supplier-documents',  queue: 'cleanup',      everyMs: 24 * 3600 * 1000 },
  { jobName: 'plan-doc-expiry-reminders',  queue: 'cleanup',      everyMs: 24 * 3600 * 1000 },
  { jobName: 'plan-doc-window-reminders',  queue: 'cleanup',      everyMs: 24 * 3600 * 1000 },
  { jobName: 'purge-stale-stripe-events',  queue: 'cleanup',      everyMs: 24 * 3600 * 1000 },
  // CLEANUP — lifecycle / money / reminders
  { jobName: 'auto-complete-bookings',      queue: 'cleanup',      everyMs: 15 * 60 * 1000 },
  { jobName: 'cancel-stale-pending-bookings', queue: 'cleanup',    everyMs: 15 * 60 * 1000 },
  { jobName: 'cleanup-stale-bookings',      queue: 'cleanup',      everyMs: 5 * 60 * 1000 },
  { jobName: 'expire-checkout-holds',       queue: 'cleanup',      everyMs: 5 * 60 * 1000 },
  { jobName: 'send-checkout-recovery',      queue: 'cleanup',      everyMs: 15 * 60 * 1000 },
  { jobName: 'check-wishlist-price-drops',  queue: 'cleanup',      everyMs: 24 * 3600 * 1000 },
  { jobName: 'notify-waitlist-open-dates',  queue: 'cleanup',      everyMs: 15 * 60 * 1000 },
  { jobName: 'expire-modify-topups',        queue: 'cleanup',      everyMs: 5 * 60 * 1000 },
  { jobName: 'charge-pay-later-bookings',   queue: 'cleanup',      everyMs: 30 * 60 * 1000 },
  { jobName: 'recover-pay-later-payments',  queue: 'cleanup',      everyMs: 30 * 60 * 1000 },
  { jobName: 'resolve-cancellation-choices', queue: 'cleanup',     everyMs: 5 * 60 * 1000 },
  { jobName: 'cancellation-request-reminder', queue: 'cleanup',    everyMs: 60 * 60 * 1000 },
  { jobName: 'earnings-eligibility-sweep',  queue: 'cleanup',      everyMs: 30 * 60 * 1000 },
  // Automated supplier invoicing (v3; replaced the v2 payout-request sweep).
  // Hourly + idempotent (runKey guard) so a run lands shortly after midnight
  // on its cadence date regardless of which cluster worker picks it up.
  // The v2 auto-request sweep (generate-payout-runs) is retired and its
  // scheduler is pruned on boot — see registerSchedules.
  { jobName: 'generate-due-invoices',       queue: 'cleanup',      everyMs: 60 * 60 * 1000 },
  { jobName: 'remind-due-invoices',         queue: 'cleanup',      everyMs: 60 * 60 * 1000 },
  { jobName: 'plan-booking-reminders',      queue: 'cleanup',      everyMs: 3600 * 1000 },
  { jobName: 'dispatch-booking-reminders',  queue: 'cleanup',      everyMs: 15 * 60 * 1000 },
  // CLEANUP — reconciles
  { jobName: 'reconcile-ghana',             queue: 'cleanup',      everyMs: 30 * 60 * 1000 },
  { jobName: 'reconcile-travioafrica',      queue: 'cleanup',      everyMs: 30 * 60 * 1000 },
  // Daily, not on the sweep cadence: every offer mutation already recounts its
  // seats under a row lock, so this is a tripwire for the paths that bypass
  // that — not a repair loop. Running it often would hide a regression.
  { jobName: 'reconcile-offer-seats',       queue: 'cleanup',      everyMs: 24 * 3600 * 1000 },
  // Money events: a settled purchase GA never confirmed is a fault, not a
  // choice — the incident that cost a week of revenue went unnoticed until a
  // human compared dashboards. Every 6h is cheap and still same-day.
  { jobName: 'check-ga4-delivery',          queue: 'cleanup',      everyMs: 6 * 3600 * 1000 },
  // AGGREGATIONS
  { jobName: 'refresh-popularity',          queue: 'aggregation', everyMs: 3600 * 1000 },
  { jobName: 'cleanup-events',              queue: 'aggregation', everyMs: 24 * 3600 * 1000 },
  { jobName: 'aggregate-daily-views',       queue: 'aggregation', everyMs: 24 * 3600 * 1000 },
  // Restaurant demand depends on every venue in a city, so it is a batch
  // concern. Runs after reviews land, never on a request path.
  { jobName: 'recompute-restaurant-rankings', queue: 'aggregation', everyMs: 24 * 3600 * 1000 },
];

// Per-schedule execution health, tracked as jobs complete/fail.
// { jobName: { lastRunAt, lastDurationMs, lastFailureAt, consecutiveFailures } }
//
// IMPORTANT: cluster-safe. The API runs as multiple PM2 workers and BullMQ
// distributes each repeatable sweep to ONE of them. If this state lived only
// in a per-process Map, /health served by a worker that had not run a given
// sweep would report it stale even though another worker ran it on time —
// flapping degraded/healthy per request. The authoritative copy therefore
// lives in Redis (`sched:exec:<jobName>`), written by whichever worker
// executed the job. The in-process Map is only a synchronous mirror so reads
// still work during a transient Redis blip.
const schedulerExecution = new Map();
const EXEC_REDIS_PREFIX = 'sched:exec:';
// TTL covers the longest cadence (24h) plus a full 2x-stale window with margin.
const EXEC_REDIS_TTL_SECONDS = 3 * 24 * 3600;

const QUEUE_BY_LABEL = { cleanup: QUEUE_NAMES.CLEANUP, aggregation: QUEUE_NAMES.AGGREGATIONS };

function schedulerId(jobName) { return `sched:${jobName}`; }
function execRedisKey(jobName) { return `${EXEC_REDIS_PREFIX}${jobName}`; }

// Best-effort merge into the shared Redis state. Any error is swallowed so a
// Redis blip during a sweep never breaks the sweep itself — the local mirror
// still holds the fresh record for this process.
//
// Uses getConnection() directly instead of the guarded set() from redisClient,
// because set() checks isReady() which may be false when the BullMQ worker's
// Redis connection hasn't fired the 'connect' event yet (lazyConnect). The
// connection object still works — ioredis buffers commands until connected.
async function persistExecution(jobName, record) {
  try {
    const conn = getConnection();
    if (!conn) return;
    const val = JSON.stringify(record);
    if (conn.status === 'ready') {
      await conn.setex(execRedisKey(jobName), EXEC_REDIS_TTL_SECONDS, val);
    } else if (conn.status === 'connecting' || conn.status === 'wait') {
      // Connection is lazy — ioredis will buffer this command until connected.
      await conn.setex(execRedisKey(jobName), EXEC_REDIS_TTL_SECONDS, val);
    }
    // If status is 'close' or 'end', silently skip — will recover on next cycle.
  } catch { /* non-fatal — local mirror covers the current process */ }
}

async function readExecution(jobName) {
  // Shared Redis state first (authoritative across workers); fall back to the
  // local mirror only when Redis is unavailable.
  try {
    const conn = getConnection();
    if (conn && (conn.status === 'ready' || conn.status === 'connecting' || conn.status === 'wait')) {
      const raw = await conn.get(execRedisKey(jobName));
      if (raw) return JSON.parse(raw);
    }
  } catch { /* fall through to local mirror */ }
  return schedulerExecution.get(jobName) || null;
}

function recordSweepStart(jobName) {
  const prev = schedulerExecution.get(jobName) || {};
  schedulerExecution.set(jobName, { ...prev, startedAt: Date.now() });
  console.log(`[Sweep] ${jobName} started`);
}

// Merge rule: remote (shared Redis) is authoritative for the persisted health
// fields (lastRunAt / lastFailureAt / consecutiveFailures) so one worker never
// clobbers another worker's record; the local copy only supplies transient
// fields that were never persisted (startedAt for duration). Spread order is
// { local, remote } so remote wins wherever both exist.
async function readLocalAndRemote(jobName) {
  const local = schedulerExecution.get(jobName) || {};
  let remote = {};
  try {
    const conn = getConnection();
    if (conn && (conn.status === 'ready' || conn.status === 'connecting' || conn.status === 'wait')) {
      const raw = await conn.get(execRedisKey(jobName));
      if (raw) remote = JSON.parse(raw);
    }
  } catch { /* fall through to local-only */ }
  return { ...local, ...remote };
}

async function recordSweepSuccess(jobName) {
  const prev = await readLocalAndRemote(jobName);
  const startedAt = prev.startedAt || Date.now();
  const durationMs = Date.now() - startedAt;
  const record = {
    lastRunAt: Date.now(),
    lastDurationMs: durationMs,
    lastFailureAt: prev.lastFailureAt || null,
    consecutiveFailures: 0,
  };
  schedulerExecution.set(jobName, record);
  await persistExecution(jobName, record);
  console.log(`[Sweep] ${jobName} done in ${durationMs}ms`);
}

async function recordSweepFailure(jobName) {
  const prev = await readLocalAndRemote(jobName);
  const record = {
    lastRunAt: prev.lastRunAt || null,
    lastDurationMs: prev.lastDurationMs || null,
    lastFailureAt: Date.now(),
    consecutiveFailures: (prev.consecutiveFailures || 0) + 1,
  };
  schedulerExecution.set(jobName, record);
  await persistExecution(jobName, record);
}

/**
 * Register every schedule in Redis via idempotent upsertJobScheduler.
 * Returns per-job results (ok:/fail:) so the caller can verify.
 *
 * Also prunes schedulers retired from SCHEDULES — upsertJobScheduler only
 * creates/updates, so an entry removed from SCHEDULES would otherwise keep
 * firing from Redis forever. (generate-payout-runs: the v2 auto-request
 * sweep, superseded by the v3 generate-due-invoices invoice job.)
 */
async function registerSchedules() {
  const results = [];
  for (const s of SCHEDULES) {
    const q = getQueue(QUEUE_BY_LABEL[s.queue]);
    try {
      await q.upsertJobScheduler(schedulerId(s.jobName), { every: s.everyMs }, {
        name: s.jobName,
        data: {},
        opts: {},
      });
      results.push(`ok:${s.jobName}`);
    } catch (e) {
      results.push(`fail:${s.jobName}:${e?.message || e}`);
    }
  }

  // Retired schedulers that must be removed from Redis so they can never fire
  // again. Guarded for queues/mocks without the method (no-op if absent).
  const RETIRED_SCHEDULER_IDS = ['sched:generate-payout-runs'];
  for (const label of Object.keys(QUEUE_BY_LABEL)) {
    const q = getQueue(QUEUE_BY_LABEL[label]);
    if (typeof q.removeJobScheduler !== 'function') continue;
    for (const id of RETIRED_SCHEDULER_IDS) {
      try {
        await q.removeJobScheduler(id);
      } catch { /* not registered — nothing to prune */ }
    }
  }

  return results;
}

/**
 * Verify every expected scheduler exists in Redis.
 * @returns {{ registered: number, expected: number, missing: string[] }}
 */
async function verifySchedules() {
  const expected = new Set(SCHEDULES.map((s) => schedulerId(s.jobName)));
  const present = new Set();
  for (const label of Object.keys(QUEUE_BY_LABEL)) {
    const q = getQueue(QUEUE_BY_LABEL[label]);
    let schedulers = [];
    try {
      schedulers = await q.getJobSchedulers();
    } catch { /* Redis down — treat as missing */ }
    for (const j of schedulers) if (j && j.key) present.add(j.key);
  }
  const missing = [...expected].filter((k) => !present.has(k));
  return { registered: present.size, expected: expected.size, missing };
}

/**
 * Jobs whose last run is older than 2x cadence — the ground truth for "this
 * schedule stopped executing". Shared by /health (reporting) and the resume
 * monitor (acting), so the two can never disagree about what is broken.
 *
 * Each entry carries its queue label; QUEUE_BY_LABEL maps that to the real
 * BullMQ queue whose Worker should be consuming it.
 */
async function getStaleJobs() {
  const out = [];
  const now = Date.now();
  const exRecords = await Promise.all(
    SCHEDULES.map((s) => readExecution(s.jobName).catch(() => schedulerExecution.get(s.jobName) || null)),
  );
  SCHEDULES.forEach((s, i) => {
    const ex = exRecords[i];
    const lastRunAt = ex?.lastRunAt;
    if (!lastRunAt) return; // never ran since state was tracked — not yet stale
    if (now - lastRunAt > s.everyMs * 2) {
      out.push({
        jobName: s.jobName,
        queueLabel: s.queue,
        cadence: s.everyMs,
        lastRunAt: new Date(lastRunAt).toISOString(),
        lastFailureAt: ex?.lastFailureAt ? new Date(ex.lastFailureAt).toISOString() : null,
        consecutiveFailures: ex?.consecutiveFailures || 0,
      });
    }
  });
  return out;
}

/**
 * Health used by /health + ops digest. Combines registration health with
 * EXECUTION health (a registered scheduler that silently stopped is the real
 * risk). Schedules whose last run is older than 2x cadence are flagged stale.
 * Execution state is read from the SHARED Redis store so every cluster worker
 * reports the same picture.
 */
async function getSchedulerHealth() {
  const out = { status: 'unknown', expected: SCHEDULES.length, registered: 0, missing: [], stale: [], lastVerifiedAt: null };
  try {
    const v = await verifySchedules();
    out.registered = v.registered;
    out.missing = v.missing;
    out.lastVerifiedAt = new Date().toISOString();
    out.status = v.missing.length === 0 ? 'healthy' : 'unhealthy';
    out.stale = await getStaleJobs();
    if (out.status === 'healthy' && out.stale.length > 0) out.status = 'degraded';

    // Worker + monitor liveness. Staleness needs 2x cadence to appear (up to
    // 30 min for an hourly job); a dead worker or a monitor that stopped
    // ticking is wrong immediately, so it degrades sooner and says why.
    const mon = getMonitorHealth();
    out.monitor = mon;
    if (out.status === 'healthy' && (mon.monitorStale || mon.workers.broken > 0)) {
      out.status = 'degraded';
    }
    return out;
  } catch (err) {
    // Redis unavailable → unknown. Recorded rather than dropped so an outage is
    // distinguishable from "the health check itself is broken".
    out.monitorError = err?.message || String(err);
    return out;
  }
}

// ---------------------------------------------------------------------------
// Enqueue helpers (typed so callers don't touch raw queue names)
// ---------------------------------------------------------------------------

/**
 * Enqueue an analytics event for batch processing.
 * The worker flushes buffered events to the Event table on a cadence.
 *
 * If Redis/BullMQ is unavailable, falls back to writing the event directly via
 * eventEmitter (same pattern as enqueueEmail / enqueueNotification) so
 * analytics can never silently vanish — a past outage dropped every queued
 * event (including `checkout_started`), which produced a "Checkout Started 0"
 * funnel. `emit` is itself fire-and-forget and never throws.
 */
async function enqueueEvent(eventData) {
  // Resolve the brand before the job crosses the queue boundary: an Express
  // req is not serializable, so the worker would otherwise lose Origin/Referer
  // and write an unattributable event.
  const { resolveEventBrand } = require('./eventBrand');
  const props = eventData.properties || {};
  const brandFromProps = ['ghana', 'africa', 'expedition'].includes(props.brand)
    ? props.brand
    : (['ghana', 'africa', 'expedition'].includes(props.source) ? props.source : null);
  const brand = eventData.brand
    || brandFromProps
    || resolveEventBrand(eventData.req)
    || null;
  const payload = brand ? { ...eventData, brand } : { ...eventData };
  delete payload.req;

  try {
    return await eventQueue().add('event', payload, {
      jobId: `evt:${eventData.name}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
    });
  } catch {
    try {
      const { emit } = require('./eventEmitter');
      emit({
        name: eventData.name,
        userId: eventData.userId,
        sessionId: eventData.sessionId,
        resource: eventData.resource,
        resourceId: eventData.resourceId,
        properties: eventData.properties,
        source: eventData.source,
        brand,
        req: eventData.req,
      });
    } catch { /* analytics is best-effort — never break the caller */ }
  }
}

/**
 * Booking include used by every booking-scoped email job so workers never
 * re-fetch the same relations per send.
 */
const EMAIL_BOOKING_INCLUDE = {
  customer: { select: { id: true, name: true, email: true, phone: true, photoURL: true } },
  tour: {
    select: {
      id: true,
      title: true,
      slug: true,
      description: true,
      photos: true,
      coverPhoto: true,
      productContent: true,
      bookingAndTickets: true,
      categorization: true,
      durationMinutes: true,
      supplier: { select: { id: true, name: true, email: true, phone: true } },
    },
  },
  review: {
    select: { id: true, supplierResponse: true, supplierResponseAt: true },
  },
};

/**
 * Map a typed email job to its send function + the payload shape it accepts.
 * Each entry is [fnName, needsBooking] — jobs pass bookingId, the worker
 * fetches the booking (with relations) and forwards job.data as extras.
 */
const EMAIL_JOB_DISPATCH = {
  // customer
  'booking-confirmed': ['sendBookingConfirmedEmail', true],
  'supplier-created-booking-confirmation': ['sendSupplierCreatedBookingEmail', true],
  'reserve-later-confirmed': ['sendReserveLaterConfirmedEmail', true],
  'payment-reminder': ['sendPaymentReminderEmail', true],
  'payment-successful': ['sendPaymentSuccessfulEmail', true],
  'pay-later-charged': ['sendPayLaterChargedEmail', true],
  'awaiting-confirmation': ['sendAwaitingConfirmationEmail', true],
  'payment-unsuccessful': ['sendPaymentUnsuccessfulEmail', true],
  'payment-link': ['sendPaymentLinkEmail', true],
  'customer-booking-changed': ['sendCustomerBookingChangedEmail', true],
  'pickup-details-updated': ['sendPickupDetailsUpdatedEmail', true],
  'pickup-location-required': ['sendPickupLocationRequiredEmail', true],
  'booking-reminder': ['sendBookingReminderEmail', true],
  'customer-cancelled-full-refund': ['sendCustomerCancelledFullRefundEmail', true],
  'customer-cancelled-unpaid': ['sendCustomerCancelledUnpaidEmail', true],
  'customer-cancelled-non-refundable': ['sendCustomerCancelledNonRefundableEmail', true],
  'customer-cancelled-no-refund': ['sendCustomerCancelledNoRefundEmail', true],
  'refund-processing': ['sendRefundProcessingEmail', true],
  'refund-completed': ['sendRefundCompletedEmail', true],
  'supplier-changed-booking': ['sendSupplierChangedBookingEmail', true],
  'supplier-cancelled-booking': ['sendSupplierCancelledBookingEmail', true],
  'supplier-cancellation-fee': ['sendSupplierCancellationFeeEmail', true],
  'review-request': ['sendReviewRequestEmail', true],
  'supplier-review-response': ['sendSupplierResponseEmail', true],
  'chat-new-message': ['sendChatMessageEmail', false],
  // supplier
  'supplier-new-booking': ['sendSupplierNewBookingEmail', true],
  'supplier-booking-recorded': ['sendSupplierBookingRecordedEmail', true],
  'supplier-reserve-later': ['sendSupplierReserveLaterEmail', true],
  'supplier-pay-later-charged': ['sendSupplierPayLaterChargedEmail', true],
  'supplier-payment-action-required': ['sendSupplierPaymentActionRequiredEmail', true],
  'supplier-booking-changed': ['sendSupplierBookingChangedEmail', true],
  'supplier-customer-contact-updated': ['sendSupplierContactUpdatedEmail', true],
  'supplier-pickup-updated': ['sendSupplierPickupUpdatedEmail', true],
  'supplier-pickup-required': ['sendSupplierPickupRequiredEmail', true],
  'supplier-booking-reminder': ['sendSupplierBookingReminderEmail', true],
  'supplier-customer-cancelled-free': ['sendSupplierCustomerCancelledFreeEmail', true],
  'supplier-customer-cancelled-unpaid': ['sendSupplierCustomerCancelledUnpaidEmail', true],
  'supplier-customer-cancelled-non-refundable': ['sendSupplierCustomerCancelledNonRefundableEmail', true],
  'supplier-customer-cancelled-late': ['sendSupplierCustomerCancelledLateEmail', true],
  'supplier-platform-cancelled': ['sendSupplierPlatformCancelledEmail', true],
  'supplier-cancellation': ['sendSupplierCancellationEmail', true],
  'supplier-cancellation-recorded': ['sendSupplierCancellationRecordedEmail', true],
  'supplier-review-invite': ['sendSupplierReviewInviteEmail', true],
};

/**
 * Persist the outcome of a payment-link email without ever claiming more than
 * the provider returned. SENT means the provider accepted the message, not
 * that it was delivered, opened, or paid.
 */
async function recordPaymentLinkSendResult(job, result, error = null) {
  // The worker hands processEmailJob the enqueued payload, where the send-row
  // id sits under `payload.data` — the same object forwarded to the template as
  // extras. Accepting only the top level returned silently here, so the row
  // stayed QUEUED until the reaper marked a delivered email
  // EMAIL_DELIVERY_TIMEOUT and told the supplier it had failed. Both shapes are
  // read: direct/fallback callers have used the flat one.
  const sendId = job?.paymentLinkSendId || job?.data?.paymentLinkSendId;
  if (!sendId) {
    if (job?.type === 'payment-link') {
      console.error('[Queue] payment-link job carries no paymentLinkSendId; delivery cannot be recorded');
    }
    return;
  }
  const prisma = require('./prismaClient');
  try {
    if (error) {
      // The queue retries. Keep QUEUED visible until the final failure is
      // reaped, but record the provider error for operations. Never expose it
      // to the customer or supplier.
      await prisma.bookingPaymentLinkSend.update({
        where: { id: sendId },
        data: {
          failureCode: 'EMAIL_PROVIDER_ERROR',
          errorMessage: String(error.message || error).slice(0, 500),
        },
      });
      return;
    }
    const rejected = result && result.success === false;
    await prisma.bookingPaymentLinkSend.update({
      where: { id: sendId },
      data: rejected
        ? {
            status: 'FAILED',
            failureCode: 'EMAIL_PROVIDER_REJECTED',
            errorMessage: String(result.reason || 'Provider did not accept the message').slice(0, 500),
          }
        : {
            status: 'SENT',
            sentAt: new Date(),
            providerMessageId: result?.messageId || null,
            failureCode: null,
            errorMessage: null,
          },
    });
  } catch (err) {
    console.error('[Queue] Could not record payment-link delivery:', err.message);
  }
}

/**
 * Process an email job directly (used by both the worker and the fallback
 * when Redis/BullMQ is unavailable).  This mirrors the logic in the EMAIL
 * WORKER section below so there is a single source of truth.
 */
async function processEmailJob(job) {
  const prisma = require('./prismaClient');
  const emailService = require('./emailService');

  // ── New 28-template dispatch ──────────────────────────────────────────
  const dispatch = EMAIL_JOB_DISPATCH[job.type];
  if (dispatch) {
    const [fnName, needsBooking] = dispatch;
    let booking = null;
    if (needsBooking) {
      booking = await prisma.booking.findUnique({
        where: { id: job.bookingId },
        include: EMAIL_BOOKING_INCLUDE,
      });
      if (!booking) throw new Error(`Booking ${job.bookingId} not found`);
    }
    // Merge brandName from job data so Ghana emails use "Travio Ghana" branding
    const emailData = { ...(job.data || {}) };
    if (job.brandName && !emailData.brandName) {
      emailData.brandName = job.brandName;
    }
    let result;
    try {
      result = await emailService[fnName](booking, emailData);
    } catch (err) {
      await recordPaymentLinkSendResult(job, null, err);
      throw err;
    }
    await recordPaymentLinkSendResult(job, result);
    return;
  }

  // ── Payout emails need booking + payout payloads ──────────────────────
  if (job.type === 'supplier-payout-scheduled') {
    const booking = await prisma.booking.findUnique({ where: { id: job.bookingId }, include: EMAIL_BOOKING_INCLUDE });
    if (!booking) throw new Error(`Booking ${job.bookingId} not found`);
    await emailService.sendSupplierPayoutScheduledEmail({ booking, ...(job.data || {}) });
    return;
  }
  if (job.type === 'supplier-payout-completed') {
    const booking = await prisma.booking.findUnique({ where: { id: job.bookingId }, include: EMAIL_BOOKING_INCLUDE });
    if (!booking) throw new Error(`Booking ${job.bookingId} not found`);
    await emailService.sendSupplierPayoutCompletedEmail({ booking, ...(job.data || {}) });
    return;
  }
  if (job.type === 'supplier-payout-failed') {
    const booking = await prisma.booking.findUnique({ where: { id: job.bookingId }, include: EMAIL_BOOKING_INCLUDE });
    if (!booking) throw new Error(`Booking ${job.bookingId} not found`);
    await emailService.sendSupplierPayoutFailedEmail({ booking, ...(job.data || {}) });
    return;
  }

  // ── Finance v2: payout request + dispute emails ───────────────────────
  // The window-open mail carries its own snapshot (booking list, deadline) so
  // a retry that lands hours later still describes the window that was open
  // when the cycle came up, rather than re-reading a table that has since
  // changed.
  if (job.type === 'payout-request-window-open') {
    await emailService.sendPayoutRequestWindowOpenEmail(job);
    return;
  }
  if (['payout-request-submitted', 'payout-request-approved', 'payout-completed'].includes(job.type)) {
    const request = await prisma.payoutRequest.findUnique({
      where: { id: job.payoutRequestId },
      include: { supplier: { select: { name: true, email: true, roles: true } } },
    });
    if (!request) throw new Error(`PayoutRequest ${job.payoutRequestId} not found`);
    await emailService.sendFinancePayoutRequestEmail(job.type, request);
    return;
  }
  if (job.type === 'dispute-opened') {
    const dispute = await prisma.dispute.findUnique({
      where: { id: job.disputeId },
      include: {
        supplier: { select: { name: true, email: true, roles: true } },
        booking: { select: { bookingNumber: true, tour: { select: { title: true } } } },
      },
    });
    if (!dispute) throw new Error(`Dispute ${job.disputeId} not found`);
    await emailService.sendDisputeOpenedEmail(dispute);
    return;
  }

  switch (job.type) {
    case 'booking-confirmation': {
      const booking = await prisma.booking.findUnique({
        where: { id: job.bookingId },
        include: {
          customer: { select: { id: true, name: true, email: true } },
          tour: {
            select: {
              id: true, title: true, description: true, photos: true,
              productContent: true, bookingAndTickets: true,
              supplier: { select: { name: true, email: true, phone: true } },
            },
          },
        },
      });
      if (!booking) throw new Error(`Booking ${job.bookingId} not found`);
      await emailService.sendBookingConfirmationEmail(booking);
      break;
    }

    case 'booking-cancellation': {
      const booking = await prisma.booking.findUnique({
        where: { id: job.bookingId },
        include: EMAIL_BOOKING_INCLUDE,
      });
      if (!booking) throw new Error(`Booking ${job.bookingId} not found`);
      // Prefer the explicit outcome context written by the cancelling endpoint
      // (origin, refund state, cancellation time). Legacy jobs only carry a
      // numeric refundAmount, which the email router still understands.
      const context = job.data && Object.keys(job.data).length ? job.data : job.refundAmount;
      await emailService.sendBookingCancellationEmail(booking, context);
      break;
    }

    case 'booking-auto-cancelled': {
      const booking = await prisma.booking.findUnique({
        where: { id: job.bookingId },
        include: EMAIL_BOOKING_INCLUDE,
      });
      if (!booking) throw new Error(`Booking ${job.bookingId} not found`);
      const context = job.data && Object.keys(job.data).length
        ? job.data
        : { cancelledBy: booking.cancellationOrigin || 'SYSTEM' };
      await emailService.sendBookingCancellationEmail(booking, context);
      break;
    }

    case 'supplier-booking-notification': {
      const booking = await prisma.booking.findUnique({
        where: { id: job.bookingId },
        include: EMAIL_BOOKING_INCLUDE,
      });
      if (!booking) throw new Error(`Booking ${job.bookingId} not found`);
      await emailService.sendSupplierBookingNotification(booking);
      break;
    }

    case 'supplier-status-email': {
      await emailService.sendSupplierStatusEmail(job.email, job.status, job.data || {});
      break;
    }

    default: {
      const { to, subject, template, data, attachments } = job;
      // Forward brandKey explicitly so raw queued emails render with the
      // producer's brand (data.brandKey also flows through after the inline
      // path hardening — belt and braces for jobs enqueued before it).
      await emailService.sendEmail({
        to, subject, template, data, attachments,
        opts: { brandKey: (data && data.brandKey) || null },
      });
    }
  }
}

/**
 * Enqueue a transactional email.
 * Worker handles rendering + SendGrid delivery with retry.
 * Supports typed jobs (worker fetches its own data) and raw emails.
 * Falls back to direct sending when Redis/BullMQ is unavailable.
 */
async function enqueueEmail(job) {
  try {
    await emailQueue().add('email', job, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
    });
  } catch {
    // Redis unavailable — send directly as fallback
    processEmailJob(job).catch((err) => {
      console.error('[Queue] Direct email fallback failed:', err.message);
    });
  }
}

/**
 * Enqueue a cleanup/maintenance job.
 * Use job name for deduplication (only one pending per type).
 */
async function enqueueCleanup(jobName, payload = {}) {
  try {
    return await cleanupQueue().add(jobName, payload, {
      jobId: `${jobName}:${Math.floor(Date.now() / 60000)}`,
    });
  } catch { /* Redis unavailable — skip cleanup */ }
}

/**
 * Enqueue a notification (DB + WebSocket).
 * Optional delivery extras (sendEmail / emailTemplate) are forwarded to the
 * worker so callers can opt into an email without the flag being dropped.
 */
async function enqueueNotification({
  userId,
  type,
  title,
  message,
  data,
  domain,
  sendEmail,
  emailTemplate,
  dedupeKey,
}) {
  const job = { userId, type, title, message, data };
  if (domain) job.domain = domain;
  if (sendEmail) job.sendEmail = sendEmail;
  if (emailTemplate) job.emailTemplate = emailTemplate;
  if (dedupeKey) job.dedupeKey = dedupeKey;
  try {
    return await notificationQueue().add('notify', job);
  } catch {
    const { sendNotification } = require('./notificationService');
    sendNotification(job).catch((err) => {
      console.error('[Queue] Fallback notification failed:', err.message);
    });
  }
}

/**
 * Enqueue an aggregation refresh (materialized view, counter recalculation, etc.).
 * Use jobId with a static name to deduplicate (e.g. hourly refresh only keeps one pending).
 */
async function enqueueAggregation(jobName, payload = {}) {
  try {
    return await aggregationQueue().add(jobName, payload, {
      jobId: `${jobName}:${Math.floor(Date.now() / 60000)}`, // Dedup per minute
    });
  } catch { /* Redis unavailable — skip aggregation */ }
}

/**
 * Enqueue a Stripe customer creation job.
 * Runs in the background so the signup response isn't blocked by Stripe's latency.
 * Retries 3 times with exponential backoff if Stripe is temporarily unavailable.
 */
async function enqueueCreateStripeCustomer(data) {
  try {
    await stripeQueue().add('create-customer', data, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
    });
  } catch {
    // Redis unavailable — create the customer inline so signups never silently
    // lose their Stripe customer (same pattern as enqueueEmail).
    const { createStripeCustomer } = require('./stripeHelpers');
    createStripeCustomer(data).catch((err) => {
      console.error('[Queue] Inline Stripe customer creation failed:', err.message);
    });
  }
}

/**
 * Enqueue a webhook event for retry.
 * Used when processStripeWebhook fails — the event is re-processed
 * with exponential backoff instead of being silently dropped.
 */
async function enqueueWebhookRetry(event) {
  try {
    await webhookRetryQueue().add('process-webhook', event, {
      attempts: 5,
      backoff: { type: 'exponential', delay: 60000 }, // 1min → 2min → 4min → 8min → 16min
      removeOnComplete: { age: 24 * 3600, count: 50 },
      removeOnFail: { age: 7 * 24 * 3600 },
    });
  } catch (err) {
    console.error('[Queue] Failed to enqueue webhook retry:', err.message);
  }
}

/**
 * PayPal retries use the same queue and backoff as Stripe but a distinct job
 * name, so the worker can route the payload to the PayPal processor. A single
 * job of `process-webhook` would be handed to processStripeWebhook and fail
 * forever on a payload it does not understand.
 */
async function enqueuePaypalWebhookRetry(event) {
  try {
    await webhookRetryQueue().add('process-paypal-webhook', event, {
      attempts: 5,
      backoff: { type: 'exponential', delay: 60000 },
      removeOnComplete: { age: 24 * 3600, count: 50 },
      removeOnFail: { age: 7 * 24 * 3600 },
    });
  } catch (err) {
    console.error('[Queue] Failed to enqueue PayPal webhook retry:', err.message);
  }
}

/**
 * Enqueue a content sync job (blog article published/unpublished).
 * Used by the Sanity webhook handler to invalidate caches asynchronously.
 */
async function enqueueContentSync(job) {
  try {
    return await contentSyncQueue().add('sync', job, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
      jobId: `content-sync:${job.action}:${job.slug || Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
    });
  } catch { /* Redis unavailable — skip content sync */ }
}

/**
 * Enqueue a homepage pre-computation job.
 * Debounced: only one pending job per 10-second window (via jobId).
 * Falls back to inline execution when Redis is unavailable.
 */
async function enqueueHomepagePrecompute() {
  try {
    await homepagePrecomputeQueue().add('precompute', {}, {
      jobId: `hp:precompute:${Math.floor(Date.now() / 10000)}`,
      attempts: 2,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: { age: 3600, count: 10 },
      removeOnFail: { age: 3600 },
    });
  } catch {
    // Redis unavailable — run inline as fallback
    try {
      const { precomputeHomepageSections } = require('./homepagePrecompute');
      precomputeHomepageSections().catch((e) =>
        console.warn(`[Queue] inline homepage precompute failed: ${e?.message || e}`),
      );
    } catch (e) {
      console.warn(`[Queue] inline homepage precompute could not start: ${e?.message || e}`);
    }
  }
}

/**
 * Enqueue an AI scoring job for a tour.
 * If Redis is unavailable, the tour stays PENDING in PostgreSQL.
 * A reconciliation process will re-enqueue when Redis recovers.
 */
async function enqueueAiScoring(tourId) {
  try {
    await aiScoringQueue().add('score-tour', { tourId }, {
      // No custom jobId — BullMQ rejects ':' in custom IDs (the previous
      // ai:score:<id>:<ts> form threw silently and jobs never landed; the
      // processor is idempotent so dedup is unnecessary).
      attempts: 3,
      backoff: { type: 'exponential', delay: 10000 },
      removeOnComplete: { age: 24 * 3600, count: 200 },
      removeOnFail: { age: 7 * 24 * 3600 },
    });
  } catch {
    // Redis unavailable — tour stays PENDING in DB
    // Reconciliation will pick it up when Redis recovers
  }
}

/**
 * Enqueue a TravioGhana auto-publish job for a tour.
 * Fire-and-forget (~1ms Redis add) — never blocks the tour create/update request.
 * No custom jobId (BullMQ forbids ':' in custom IDs); the worker is idempotent
 * (upsert), so duplicates/retries are harmless.
 * If Redis is unavailable, the periodic reconcileGhanaPublish sweep heals it.
 */
async function enqueueGhanaPublish(tourId, actorId) {
  try {
    await ghanaPublishQueue().add('publish-tour', { tourId, actorId }, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 10000 },
      removeOnComplete: { age: 24 * 3600, count: 200 },
      removeOnFail: { age: 7 * 24 * 3600 },
    });
  } catch {
    // Redis unavailable — sweep will pick it up when Redis recovers
  }
}

/**
 * Enqueue a TravioAfrica auto-publish job for a tour.
 * Fire-and-forget — never blocks the tour create/update request.
 * The worker is idempotent (upsert), so duplicates/retries are harmless.
 */
async function enqueueTravioAfricaPublish(tourId, actorId) {
  try {
    await travioAfricaPublishQueue().add('publish-tour', { tourId, actorId }, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 10000 },
      removeOnComplete: { age: 24 * 3600, count: 200 },
      removeOnFail: { age: 7 * 24 * 3600 },
    });
  } catch {
    // Redis unavailable — sweep will pick it up when Redis recovers
  }
}

/**
 * Enqueue AI scoring for all PENDING/FAILED tours (reconciliation).
 * Called periodically when Redis recovers from an outage.
 */
async function reconcilePendingAiJobs() {
  try {
    const prisma = require('./prismaClient');
    const pendingTours = await prisma.tour.findMany({
      where: {
        aiProcessingStatus: { in: ['PENDING', 'FAILED'] },
        status: 'ACTIVE',
        createdAt: { lt: new Date(Date.now() - 2 * 60 * 1000) }, // At least 2 min old
      },
      take: 50,
      select: { id: true },
    });

    for (const tour of pendingTours) {
      await enqueueAiScoring(tour.id);
    }

    if (pendingTours.length > 0) {
      console.log(`[Queue] Reconciled ${pendingTours.length} pending AI scoring jobs`);
    }
  } catch {
    // DB unavailable — will retry on next monitor cycle
  }
}

// ---------------------------------------------------------------------------
// Worker registration — called once at startup from server.js
// ---------------------------------------------------------------------------

/**
 * Register all queue processors.
 * @param {import('express').Application} app — Express app (for accessing io instance, etc.)
 */
function registerWorkers() {
  closed = false;
  const conn = getConnection();

  function createWorker(queueName, processor, concurrency = 1) {
    // Remember how to rebuild this worker. The processor only exists as a
    // closure inside registerWorkers, so once a Worker dies nothing outside it
    // can put it back — without this spec, recovery is impossible. `recreate`
    // is captured here (not called later by name) because createWorker is not
    // in scope from the module-level recovery helpers.
    workerSpecs.set(queueName, {
      processor,
      concurrency,
      recreate: () => createWorker(queueName, processor, concurrency),
    });

    // Idempotent: registering a queue twice would give two consumers racing for
    // the same jobs (double-sending email, double-charging a payout).
    const existing = workers.find((w) => w.__queueName === queueName && isWorkerUsable(w));
    if (existing) return existing;

    const worker = new Worker(queueName, processor, { connection: conn, concurrency });
    worker.__queueName = queueName;
    worker.on('error', (err) => {
      if (isLimitError(err) || !isReady()) {
        // Degraded (e.g. Upstash quota exhausted): stop the hot retry loop and
        // throttle logging to once per minute instead of ~50x/second.
        markUnavailable(err);
        if (!lastWorkerErrorLog || Date.now() - lastWorkerErrorLog > 60000) {
          console.warn(`[Queue] Worker error (${queueName}): Redis unavailable — pausing worker, using inline fallbacks (${err?.message || 'degraded'})`);
          lastWorkerErrorLog = Date.now();
        }
        if (!pausedWorkers.has(worker)) {
          pausedWorkers.add(worker);
          if (typeof worker.pause === 'function') {
            // A silent catch here hides the failure to even start the pause —
            // the worker then looks healthy while consuming nothing.
            worker.pause().catch((e) =>
              console.warn(`[Queue] failed to pause "${queueName}": ${e?.message || e}`),
            );
          }
        }
      } else {
        console.warn(`[Queue] Worker error (${queueName}):`, err?.message);
      }
    });
    workers.push(worker);
    return worker;
  }

  /* ------------------------------------------------------------------
   * NOTIFICATION WORKER (concurrency 5)
   * ------------------------------------------------------------------ */
  createWorker(QUEUE_NAMES.NOTIFICATIONS, async (job) => {
    const { sendNotification } = require('./notificationService');
    await sendNotification(job.data);
  }, 5);

  /* ------------------------------------------------------------------
   * EMAIL WORKER (concurrency 5)
   * ------------------------------------------------------------------ */
  createWorker(QUEUE_NAMES.EMAILS, async (job) => {
    await processEmailJob(job.data);
  }, 5);

  /* ------------------------------------------------------------------
   * STRIPE WORKER (concurrency 5)
   * ------------------------------------------------------------------ */
  createWorker(QUEUE_NAMES.STRIPE, async (job) => {
    // Lazily required to avoid a circular dependency (stripeHelpers requires ./queue).
    const { createStripeCustomer } = require('./stripeHelpers');

    const { userId, email, name } = job.data;
    await createStripeCustomer({ userId, email, name });
  }, 5);

  /* ------------------------------------------------------------------
   * WEBHOOK RETRY WORKER (concurrency 2)
   * Re-processes a Stripe webhook event that failed on first attempt.
   * Since processStripeWebhook now wraps everything in a single
   * $transaction, a retry is safe — the event either has
   * processed=false (rolled back) or doesn't exist yet.
   * ------------------------------------------------------------------ */
  createWorker(QUEUE_NAMES.WEBHOOK_RETRY, async (job) => {
    if (job.name === 'process-paypal-webhook') {
      const { persistAndProcess } = require('../domain/paypalWebhookController');
      await persistAndProcess(job.data);
      return;
    }
    const { processStripeWebhook } = require('./stripeHelpers');
    await processStripeWebhook(job.data);
  }, 2);

  /* ------------------------------------------------------------------
   * CONTENT SYNC WORKER (concurrency 2)
   * Handles blog content cache invalidation on Sanity webhook.
   * ------------------------------------------------------------------ */
  createWorker(QUEUE_NAMES.CONTENT_SYNC, async (job) => {
    const cache = require('./cacheHelper');
    const CACHE_PREFIX = 'blog:';
    switch (job.data.action) {
      case 'article-published':
      case 'article-unpublished':
        await cache.invalidateKeys([
          `${CACHE_PREFIX}articles:list:*`,
          `${CACHE_PREFIX}article:${job.data.slug}`,
          `${CACHE_PREFIX}sitemap`,
        ]);
        break;
      case 'sitemap-regenerate':
        await cache.invalidateKeys([`${CACHE_PREFIX}sitemap`]);
        break;
      default:
        await cache.invalidateKeys([`${CACHE_PREFIX}*`]);
    }
  }, 2);

  /* ------------------------------------------------------------------
   * ANALYTICS EVENTS WORKER (concurrency 5)
   * Persists queued analytics events to the Event table.
   * NOTE: request-derived events (tour.viewed, expedition.tour_viewed, ...)
   * are emitted via eventEmitter.emit() directly — an Express req object is
   * not JSON-serializable and cannot travel through BullMQ. This worker
   * persists any event that reaches the queue with serializable data only.
   * ------------------------------------------------------------------ */
  createWorker(QUEUE_NAMES.EVENTS, async (job) => {
    const { emit } = require('./eventEmitter');
    const { name, userId, sessionId, resource, resourceId, properties, source, brand } = job.data || {};
    if (!name) return;
    await emit({ name, userId, sessionId, resource, resourceId, properties, source, brand });
  }, 5);

  /* ------------------------------------------------------------------
   * AGGREGATION WORKER
   * ------------------------------------------------------------------ */
  createWorker(QUEUE_NAMES.AGGREGATIONS, async (job) => {
    const isScheduled = SCHEDULES.some((s) => s.jobName === job.name);
    if (isScheduled) recordSweepStart(job.name);
    try {
    switch (job.name) {
      case 'refresh-popularity':
        const cache = require('./cacheHelper');
        await cache.invalidateKeys([cache.TOUR_POPULAR_KEY]);
        break;
      case 'cleanup-events':
        const prisma = require('./prismaClient');
        const cutoff = new Date();
        cutoff.setFullYear(cutoff.getFullYear() - 2);
        await prisma.event.deleteMany({ where: { createdAt: { lt: cutoff } } });
        break;
      case 'aggregate-daily-views': {
        const prismaAgg = require('./prismaClient');
        const yesterday = new Date();
        yesterday.setDate(yesterday.getDate() - 1);
        yesterday.setHours(0, 0, 0, 0);
        const today = new Date(yesterday);
        today.setDate(today.getDate() + 1);

        // Query tour.viewed events from yesterday, grouped by tour
        const events = await prismaAgg.event.findMany({
          where: {
            name: 'tour.viewed',
            createdAt: { gte: yesterday, lt: today },
            resourceId: { not: null },
          },
          select: { resourceId: true, userId: true, properties: true },
        });

        // Group by tour
        const byTour = {};
        for (const ev of events) {
          const tourId = ev.resourceId;
          if (!byTour[tourId]) byTour[tourId] = { views: 0, users: new Set(), countries: {} };
          byTour[tourId].views++;
          if (ev.userId) byTour[tourId].users.add(ev.userId);
          const country = ev.properties?.viewerCountry || ev.properties?.country;
          if (country) byTour[tourId].countries[country] = (byTour[tourId].countries[country] || 0) + 1;
        }

        // Upsert daily stats
        for (const [tourId, data] of Object.entries(byTour)) {
          const topCountry = Object.entries(data.countries).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
          await prismaAgg.dailyTourStats.upsert({
            where: { tourId_date: { tourId, date: yesterday } },
            update: {
              totalViews: data.views,
              uniqueVisitors: data.users.size,
              topCountry,
            },
            create: {
              tourId,
              date: yesterday,
              totalViews: data.views,
              uniqueVisitors: data.users.size,
              topCountry,
            },
          });
        }
        break;
      }
      case 'recompute-restaurant-rankings': {
        const { recomputeAllRestaurantRankings } = require('./restaurantVenueStats');
        await recomputeAllRestaurantRankings();
        const restaurantCache = require('./cacheHelper');
        await restaurantCache.invalidateKeys([
          restaurantCache.RESTAURANT_LIST_PREFIX,
          restaurantCache.RESTAURANT_REVIEW_FEED_PREFIX,
          // Ranking inputs changed, so every home rail may have moved.
          restaurantCache.RESTAURANT_HOME_PREFIX,
        ]);
        break;
      }
      default:
        console.log('[Queue] Unknown aggregation job:', job.name);
    }
      if (isScheduled) await recordSweepSuccess(job.name);
    } catch (err) {
      if (isScheduled) await recordSweepFailure(job.name);
      throw err; // let BullMQ retry
    }
  });

  /* ------------------------------------------------------------------
   * CLEANUP WORKER
   * ------------------------------------------------------------------ */
  createWorker(QUEUE_NAMES.CLEANUP, async (job) => {
    const isScheduled = SCHEDULES.some((s) => s.jobName === job.name);
    if (isScheduled) recordSweepStart(job.name);
    try {
      switch (job.name) {
        case 'cleanup-audit-logs': {
          const { cleanupOldLogs } = require('./auditLogger');
          await cleanupOldLogs(365);
          break;
        }
        case 'cleanup-stale-bookings': {
          const { cancelStalePendingBookings } = require('./bookingCleanup');
          await cancelStalePendingBookings();
          break;
        }
        case 'auto-complete-bookings': {
          const { autoCompleteBookings } = require('./bookingCleanup');
          await autoCompleteBookings();
          break;
        }
        case 'cancel-stale-pending-bookings': {
          const { cancelStalePendingAfterTravelDate } = require('./bookingCleanup');
          await cancelStalePendingAfterTravelDate();
          break;
        }
        case 'expire-checkout-holds': {
          const { expireCheckoutHolds } = require('./bookingCleanup');
          await expireCheckoutHolds();
          break;
        }
        // Sprint 1 conversion sweeps. Each is flag-gated inside the service, so
        // a deploy with the flag off is a no-op rather than a mail storm.
        case 'send-checkout-recovery': {
          const { recoverAbandonedCheckouts } = require('./checkoutRecovery');
          await recoverAbandonedCheckouts();
          break;
        }
        case 'check-wishlist-price-drops': {
          const { checkWishlistPriceDrops } = require('./wishlistAlerts');
          await checkWishlistPriceDrops();
          break;
        }
        case 'notify-waitlist-open-dates': {
          const { notifyWaitlistOpenDates } = require('./waitlistService');
          await notifyWaitlistOpenDates();
          break;
        }
        case 'expire-modify-topups': {
          const { expireModifyTopUps } = require('./bookingModify');
          await expireModifyTopUps();
          break;
        }
        case 'earnings-eligibility-sweep': {
          const { sweepEarningsEligibility } = require('./payoutCycles');
          await sweepEarningsEligibility();
          break;
        }
        case 'remind-due-invoices': {
          const { remindDueInvoices } = require('./invoiceService');
          await remindDueInvoices();
          break;
        }
        case 'generate-payout-runs':
        case 'generate-due-invoices': {
          // Finance v3: automatic supplier invoicing replaced the v2 auto
          // payout sweep. The scheduler key for this cadence was renamed to
          // generate-due-invoices (the v2 scheduler is pruned on boot), but
          // keep the old case label so an in-flight job from before the prune
          // routes here and runs the same idempotent work instead of sweeping
          // v2 requests. generateDuePayoutRuns is gated off at the source —
          // the v2 auto-run can never double-pay alongside v3 invoices.
          const { sweepEarningsEligibility } = require('./payoutCycles');
          await sweepEarningsEligibility();
          const { generateDueInvoices } = require('./invoiceService');
          await generateDueInvoices();
          break;
        }
        case 'charge-pay-later-bookings': {
          const { chargePayLaterBookings } = require('./payLaterSweep');
          await chargePayLaterBookings();
          break;
        }
        case 'recover-pay-later-payments': {
          const { runPayLaterRecoverySweep } = require('./payLaterRecoveryService');
          await runPayLaterRecoverySweep();
          break;
        }
        case 'resolve-cancellation-choices': {
          // GYG closing move: expire 48h choice windows (auto-refund) +
          // execute chosen refunds + alert on stuck refunds.
          const { resolveCancellationChoices } = require('./supplierCancellation');
          await resolveCancellationChoices();
          break;
        }
        case 'cancellation-request-reminder': {
          // Admin-approval gate: escalate requests pending >24h to the admin
          // feed. Reminds forever (daily); NEVER auto-approves.
          const { remindPendingCancellationRequests } = require('./cancellationRequestService');
          await remindPendingCancellationRequests();
          break;
        }
        case 'plan-booking-reminders': {
          const { planBookingReminders } = require('./bookingReminders');
          await planBookingReminders();
          break;
        }
        case 'dispatch-booking-reminders': {
          const { dispatchDueReminders } = require('./bookingReminders');
          await dispatchDueReminders();
          break;
        }
        case 'reconcile-ghana': {
          const { reconcileGhanaPublish } = require('./autoPublishGhana');
          await reconcileGhanaPublish();
          break;
        }
        case 'reconcile-travioafrica': {
          const { reconcileTravioAfricaPublish } = require('./autoPublishTravioAfrica');
          await reconcileTravioAfricaPublish();
          break;
        }
        case 'reconcile-offer-seats': {
          const { reconcileOfferSeats } = require('./offerSeatReconcile');
          await reconcileOfferSeats();
          break;
        }
        case 'check-ga4-delivery': {
          const {
            reportUnreportedPurchases,
            reportUnreportedRefunds,
            reportBookingsGaNeverReceived,
          } = require('./ga4DeliveryCheck');
          await reportUnreportedPurchases();
          await reportUnreportedRefunds();
          // Asks GA what it actually holds, rather than trusting the 2xx we
          // recorded. Skips silently (returns skipped) when the read side is
          // not configured, so this can never fail the sweep.
          await reportBookingsGaNeverReceived().catch(() => {});
          break;
        }
      case 'cleanup-notifications': {
        const { cleanupOldNotifications } = require('./notificationService');
        await cleanupOldNotifications(90);
        break;
      }
      case 'cleanup-expired-cart': {
        const prisma = require('./prismaClient');
        const event = require('./eventEmitter');
        const expiredItems = await prisma.cartItem.findMany({
          where: { expiresAt: { lt: new Date() } },
          include: { tour: { select: { title: true, supplierId: true } } },
        });
        const result = await prisma.cartItem.deleteMany({
          where: { expiresAt: { lt: new Date() } },
        });
        for (const item of expiredItems) {
          event.emit({
            name: 'cart.abandoned',
            userId: item.customerId,
            resource: 'Tour',
            resourceId: item.tourId,
            properties: {
              tourTitle: item.tour.title,
              supplierId: item.tour.supplierId,
              total: parseFloat(item.total),
              currency: item.currency,
              expiredAt: item.expiresAt,
            },
            source: 'system',
          });
        }
        if (result.count > 0) {
          console.log(`[Queue] Cleaned ${result.count} expired cart items, emitted ${expiredItems.length} abandonment events`);
        }
        break;
      }
      case 'purge-archived-tours': {
        const { purgeArchivedTours } = require('./tourPurge');
        await purgeArchivedTours();
        break;
      }
      case 'expire-special-offers': {
        const prisma = require('./prismaClient');
        const expired = await prisma.specialOffer.findMany({
          where: { isActive: true, endDate: { lte: new Date() } },
          select: { id: true, name: true, supplierId: true, endDate: true },
        });
        if (expired.length === 0) break;
        const result = await prisma.specialOffer.updateMany({
          where: { id: { in: expired.map((o) => o.id) } },
          data: { isActive: false },
        });
        const event = require('./eventEmitter');
        for (const offer of expired) {
          event.emit({
            name: 'offer.expired',
            userId: offer.supplierId,
            resource: 'SpecialOffer',
            resourceId: offer.id,
            properties: { offerName: offer.name, endedAt: offer.endDate },
            source: 'system',
          });
        }
        console.log(`[Queue] Expired ${result.count} special offers`);
        break;
      }
      case 'expire-supplier-documents': {
        const { expireExpiredDocuments } = require('./documentExpiry');
        const { expiredDocuments } = await expireExpiredDocuments();
        if (expiredDocuments > 0) console.log(`[Queue] Expired ${expiredDocuments} supplier documents`);
        break;
      }
      case 'plan-doc-expiry-reminders': {
        const { planDocumentExpiryReminders } = require('./documentExpiry');
        await planDocumentExpiryReminders();
        break;
      }
      case 'plan-doc-window-reminders': {
        const { planDocumentationWindowReminders } = require('./documentationWindow');
        await planDocumentationWindowReminders();
        break;
      }
      case 'purge-stale-stripe-events': {
        const prisma = require('./prismaClient');
        // Strip processed Stripe event payloads (which embed PII + payment
        // details) after a retention window. Keeps the table bounded.
        const cutoff = new Date(Date.now() - 90 * 24 * 3600 * 1000);
        const result = await prisma.stripeEvent.deleteMany({
          where: { processed: true, createdAt: { lt: cutoff } },
        });
        if (result.count > 0) {
          console.log(`[Queue] Purged ${result.count} processed Stripe events older than 90 days`);
        }
        break;
      }
      default:
        console.log('[Queue] Unknown cleanup job:', job.name);
    }
      if (isScheduled) await recordSweepSuccess(job.name);
    } catch (err) {
      if (isScheduled) await recordSweepFailure(job.name);
      throw err; // let BullMQ retry
    }
  });

  /* ------------------------------------------------------------------
   * HOMEPAGE PRECOMPUTE WORKER (concurrency 1)
   * Pre-computes all 8 homepage ranking sections and stores in Redis.
   * Concurrency=1 prevents redundant parallel precomputation.
   * ------------------------------------------------------------------ */
  createWorker(QUEUE_NAMES.HOMEPAGE_PRECOMPUTE, async () => {
    const { precomputeHomepageSections } = require('./homepagePrecompute');
    await precomputeHomepageSections();
  }, 1);

  /* ------------------------------------------------------------------
   * AI SCORING WORKER (concurrency 2)
   * Processes MiMo image analysis and tour classification.
   * Concurrency=2 respects MiMo's 100 RPM rate limit.
   * ------------------------------------------------------------------ */
  createWorker(QUEUE_NAMES.AI_SCORING, async (job) => {
    const { processTourAI } = require('./aiContentAnalyzer');
    const { tourId } = job.data;
    await processTourAI(tourId);
  }, 2);

  /* ------------------------------------------------------------------
   * GHANA PUBLISH WORKER (concurrency 5)
   * Auto-publishes Ghana-based suppliers' tours to the TravioGhana
   * storefront (TravioGhanaTour upsert) and maintains the 'ghana' role.
   * ------------------------------------------------------------------ */
  createWorker(QUEUE_NAMES.GHANA_PUBLISH, async (job) => {
    const { publishTourToGhana } = require('./autoPublishGhana');
    const { tourId, actorId } = job.data;
    await publishTourToGhana(tourId, actorId);
  }, 5);

  /* ------------------------------------------------------------------
   * TRAVIOAFRICA PUBLISH WORKER (concurrency 5)
   * Auto-publishes non-Ghana African suppliers' tours to TravioAfrica
   * storefront (TravioAfricaTour upsert) and maintains the 'travioafrica' role.
   * ------------------------------------------------------------------ */
  createWorker(QUEUE_NAMES.TRAVIO_AFRICA_PUBLISH, async (job) => {
    const { publishTourToAfrica } = require('./autoPublishTravioAfrica');
    const { tourId, actorId } = job.data;
    await publishTourToAfrica(tourId, actorId);
  }, 5);

  console.log('[Queue] All workers registered');
}

// ---------------------------------------------------------------------------
// Recovery monitor
// ---------------------------------------------------------------------------

/**
 * A worker counts as usable if it is either consuming or deliberately paused.
 * `isRunning`/`isPaused` do not exist on the test double, so an unknown shape
 * is assumed healthy rather than triggering a rebuild every tick.
 */
function isWorkerUsable(worker) {
  if (!worker) return false;
  try {
    if (typeof worker.isRunning !== 'function') return true;
    if (worker.isRunning()) return true;
    if (typeof worker.isPaused === 'function' && worker.isPaused()) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Neither running nor paused: the Worker exists but its main loop is gone.
 * This is the state a connection blip leaves behind, and the one the old monitor
 * could not see — it only ever tracked workers it had paused itself, so a
 * worker that died any other way was invisible and 12 schedules stalled silently.
 */
function isWorkerBroken(worker) {
  if (!worker || pausedWorkers.has(worker)) return false;
  try {
    if (typeof worker.isRunning !== 'function') return false; // shape unknown — don't guess
    if (worker.isRunning()) return false;
    if (typeof worker.isPaused === 'function' && worker.isPaused()) return false;
    return true;
  } catch {
    return true;
  }
}

/** Within REBUILD_COOLDOWN_MS of the last rebuild for this queue? */
function inRebuildCooldown(queueName) {
  const at = rebuildCooldown.get(queueName);
  return typeof at === 'number' && Date.now() - at < REBUILD_COOLDOWN_MS;
}

/** Replace a Worker whose loop is gone, using the spec recorded at creation. */
async function rebuildWorker(worker) {
  const name = worker && worker.__queueName;
  const spec = name ? workerSpecs.get(name) : null;
  if (!name || !spec) {
    console.warn(`[Queue] cannot rebuild worker${name ? ` for "${name}"` : ''}: no spec recorded`);
    return false;
  }
  try {
    if (typeof worker.close === 'function') await worker.close();
  } catch (e) {
    console.warn(`[Queue] closing dead worker "${name}" failed: ${e?.message || e}`);
  }
  const idx = workers.indexOf(worker);
  if (idx >= 0) workers.splice(idx, 1);
  pausedWorkers.delete(worker);
  if (typeof spec.recreate !== 'function') {
    console.warn(`[Queue] cannot rebuild "${name}": no recreate() captured at registration`);
    return false;
  }
  try {
    spec.recreate();
    rebuildCooldown.set(name, Date.now());
    console.log(`[Queue] rebuilt dead worker for "${name}"`);
    return true;
  } catch (e) {
    console.error(`[Queue] FAILED to rebuild worker for "${name}": ${e?.message || e}`);
    return false;
  }
}

/** At most one recovery log per minute — a broken tick retries every 60s. */
function monitorWarn(message) {
  const now = Date.now();
  if (now - lastMonitorLogAt < 60000) return;
  lastMonitorLogAt = now;
  console.warn(message);
}

/**
 * Every 60s: verify Redis, resume anything we paused, rebuild anything whose
 * loop died, and re-assert every Job Scheduler.
 *
 * Three things this deliberately does that the previous version did not:
 *  1. It acts on workers it never paused (isWorkerBroken), so a worker killed by
 *     a connection blip is restored instead of silently missing forever.
 *  2. It records lastMonitorTickAt, so /health can tell "monitor alive, nothing
 *     to do" apart from "monitor itself is dead".
 *  3. It logs every failure. The old `catch {}` hid each attempt, which is why
 *     the last incident recovered nothing for 55 minutes and left no trace.
 */
function startResumeMonitor() {
  if (resumeMonitor) return;
  monitorStartedAt = new Date().toISOString();
  resumeMonitor = setInterval(async () => {
    try {
      if (closed) return;
      lastMonitorTickAt = new Date().toISOString();

      const paused = [...pausedWorkers];
      const broken = workers.filter((w) => isWorkerBroken(w));

      // Stale schedules are the signal that matters: whatever isRunning()
      // claims, a job past 2x cadence means its queue is not consuming. This is
      // how the incident looked from the outside — schedules registered, worker
      // "there", 12 jobs silent — so act on it directly rather than inferring.
      const stale = await getStaleJobs();
      const staleQueues = new Set(
        stale.map((s) => QUEUE_BY_LABEL[s.queueLabel]).filter(Boolean),
      );
      const stuck = workers.filter(
        (w) => staleQueues.has(w.__queueName) && !inRebuildCooldown(w.__queueName),
      );

      if (paused.length === 0 && broken.length === 0 && stuck.length === 0 && workers.length > 0) {
        return;
      }

      if (!(await isRedisAvailable())) {
        monitorWarn(
          `[Queue] resume monitor: Redis unavailable — ${paused.length} paused, ${broken.length} broken, ` +
            `${stale.length} stale job(s) still waiting`,
        );
        return;
      }

      let actioned = 0;

      // Drop from the set BEFORE resuming: if resume() throws, the worker must
      // not stay in pausedWorkers looking handled while consuming nothing.
      for (const w of paused) {
        pausedWorkers.delete(w);
        try {
          if (typeof w.resume === 'function') await w.resume();
          actioned += 1;
        } catch (e) {
          console.warn(`[Queue] resume failed for "${w.__queueName || '?'}": ${e?.message || e} — rebuilding`);
          if (await rebuildWorker(w)) actioned += 1;
        }
      }

      for (const w of broken) {
        if (await rebuildWorker(w)) actioned += 1;
      }

      // Queues whose schedules went stale: rebuild the consumer. Cooldown-guarded
      // so a job that stays stale cannot turn into a rebuild every 60s.
      for (const w of workers.filter((x) => staleQueues.has(x.__queueName))) {
        if (inRebuildCooldown(w.__queueName)) continue;
        console.warn(
          `[Queue] schedule "${stale.find((s) => QUEUE_BY_LABEL[s.queueLabel] === w.__queueName)?.jobName}" ` +
            `is stale on "${w.__queueName}" — rebuilding consumer`,
        );
        if (await rebuildWorker(w)) actioned += 1;
      }

      // registerWorkers is idempotent (it skips queues that already have a
      // usable worker), so this only backfills queues with no worker at all.
      const before = workers.length;
      registerWorkers();
      actioned += workers.length - before;

      if (actioned > 0) {
        console.log(`[Queue] Redis recovered — workers resumed (${actioned} worker(s) actioned)`);

        // Ensure every expected Job Scheduler exists after recovery (idempotent).
        await registerSchedules();
        const verify = await verifySchedules();
        if (verify.missing.length > 0) {
          console.error(`[SCHEDULER_HEALTH] CRITICAL Missing schedulers after recovery: ${verify.missing.join(', ')}`);
        } else {
          console.log(`[Queue] Schedulers verified (${verify.registered}/${verify.expected})`);
        }
        reconcilePendingAiJobs().catch((e) =>
          console.warn(`[Queue] reconcilePendingAiJobs failed after recovery: ${e?.message || e}`),
        );
        // NOTE: Ghana/TravioAfrica publish reconciles are now BullMQ
        // scheduled jobs (reconcile-ghana / reconcile-travioafrica) and are
        // re-registered above — no inline duplicate execution here.
      }
    } catch (err) {
      console.warn(`[Queue] resume monitor tick failed: ${err?.message || err}`);
    }
  }, 60 * 1000);
  if (resumeMonitor.unref) resumeMonitor.unref();
}

/** Monitor + worker liveness for /health — makes the recovery path observable. */
function getMonitorHealth() {
  const running = workers.filter((w) => {
    try {
      return typeof w.isRunning === 'function' ? w.isRunning() : true;
    } catch {
      return false;
    }
  }).length;
  const lastTickMs = lastMonitorTickAt ? Date.parse(lastMonitorTickAt) : null;
  const startedMs = monitorStartedAt ? Date.parse(monitorStartedAt) : null;
  // A monitor that never ticks is the failure this field exists to catch, so
  // the no-tick case cannot default to false. Fall back to startedAt: until the
  // first tick lands (interval is 60s) the age is measured from startup, which
  // gives a 3x-interval grace period instead of flagging a booting process.
  // Workers registered with no monitor at all is equally broken — repair exists
  // on paper only. setupQueueWorkers always starts the monitor before it
  // registers workers, so a healthy boot never trips this.
  const refMs = lastTickMs ?? startedMs;
  const monitorStale =
    workers.length > 0 &&
    (refMs !== null ? Date.now() - refMs > 3 * 60 * 1000 : monitorStartedAt === null);
  return {
    startedAt: monitorStartedAt,
    // ISO, like every other timestamp in this payload (startedAt, lastVerifiedAt,
    // stale[].lastRunAt). Emitting epoch ms here would parse as 1970-01-01 in
    // any rule that applies new Date() uniformly to /health, hiding a live
    // monitor as ancient or vice versa.
    lastTickAt: lastMonitorTickAt,
    monitorStale,
    workers: {
      registered: workers.length,
      expected: workerSpecs.size,
      running,
      paused: pausedWorkers.size,
      broken: workers.filter((w) => isWorkerBroken(w)).length,
    },
  };
}

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------
async function closeAll() {
  closed = true;
  if (resumeMonitor) {
    clearInterval(resumeMonitor);
    resumeMonitor = null;
  }
  pausedWorkers.clear();
  // Full reset: these are process-local mirrors. Leaving them populated would
  // carry a rebuild cooldown (or a seeded last-run) into the next run, which is
  // exactly the kind of "recovery ran but did nothing" state this module is
  // supposed to make impossible.
  rebuildCooldown.clear();
  schedulerExecution.clear();
  // Monitor bookkeeping is process-lifetime state: a shutdown/start must not
  // inherit the previous run's tick, or a restarted process looks like it has
  // been ticking for days when the interval has not fired once.
  monitorStartedAt = null;
  lastMonitorTickAt = null;
  const closePromises = [];
  for (const [, queue] of queueInstances) {
    closePromises.push(queue.close());
  }
  for (const worker of workers) {
    if (worker && typeof worker.close === 'function') {
      closePromises.push(worker.close());
    }
  }
  await Promise.allSettled(closePromises);
  queueInstances.clear();
  workers.length = 0;
}

module.exports = {
  QUEUE_NAMES,
  SCHEDULES,
  enqueueEmail,
  enqueueNotification,
  enqueueEvent,
  enqueueAggregation,
  enqueueCleanup,
  enqueueCreateStripeCustomer,
  enqueueWebhookRetry,
  enqueuePaypalWebhookRetry,
  enqueueContentSync,
  enqueueHomepagePrecompute,
  enqueueAiScoring,
  enqueueGhanaPublish,
  enqueueTravioAfricaPublish,
  processEmailJob,
  registerWorkers,
  registerSchedules,
  verifySchedules,
  getSchedulerHealth,
  getMonitorHealth,
  startResumeMonitor,

  /**
   * Recovery internals, exposed for unit tests only. The monitor's repair path
   * shipped untested and silently failed to recover for 55 minutes — these are
   * exported so that path has coverage rather than being verified by incident.
   */
  _test: {
    isWorkerUsable,
    isWorkerBroken,
    rebuildWorker,
    inRebuildCooldown,
    getStaleJobs,
    workerSpecs,
    getWorkers: () => workers,
    pausedWorkers,
    getMonitorState: () => ({ startedAt: monitorStartedAt, lastTickAt: lastMonitorTickAt }),
    /** Seed a job's last-run time so the stale→rebuild path can be exercised. */
    seedLastRun: (jobName, lastRunAt) => {
      const prev = schedulerExecution.get(jobName) || {};
      schedulerExecution.set(jobName, { ...prev, lastRunAt });
    },
  },
  closeAll,
  getConnection,
  isRedisAvailable,
  probe,
};
