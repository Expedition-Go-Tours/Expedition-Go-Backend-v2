/**
 * Stays-only realtime channels.
 *
 * The Stays API owns this socket server. It is intentionally not the Platform
 * API's socket: supplier dashboards and the storefront both connect here for
 * property/availability/rate/offer/booking changes.
 */
const { Server } = require('socket.io');
const prisma = require('./prismaClient');
const { verifyAccessToken } = require('../../../config/jwt');
const { socketOrigins, isAllowedOrigin } = require('../../../config/corsOrigins');
const { resolveSupplierIdForUser } = require('../../../middleware/teamRoleMiddleware');

let io = null;
let middlewareInstalled = false;

const TRACKED_MODELS = new Set([
  'StayProperty',
  'StayAvailabilityOverride',
  'StayOffer',
  'StayBooking',
  'StayRestrictionRule',
  'StayValueAdd',
]);

function setStayIO(server) {
  io = server;
}

function emitStayEvent(event = {}) {
  if (!io || !event.type) return;
  try {
    // Booking lifecycle is private to the guest and supplier. Public catalogue
    // clients only need property/rate/availability changes.
    const bookingEvent = event.type.startsWith('stays.booking.')
      || (event.type === 'stays.changed' && event.model === 'StayBooking');
    if (!bookingEvent) {
      io.to('stays:public').emit(event.type, event);
      if (event.propertyId) io.to(`stays:property:${event.propertyId}`).emit(event.type, event);
    }
    if (event.supplierId) io.to(`stays:supplier:${event.supplierId}`).emit(event.type, event);
    if (event.customerId) io.to(`user:${event.customerId}`).emit(event.type, event);
    if (event.bookingId) io.to(`stays:booking:${event.bookingId}`).emit(event.type, event);
  } catch {
    // Realtime is an enhancement; a socket failure must never fail a booking.
  }
}

function emitChanged({ model, action, recordId, propertyId, supplierId, customerId }) {
  emitStayEvent({
    type: 'stays.changed',
    model,
    action,
    recordId: recordId || null,
    propertyId: propertyId || null,
    supplierId: supplierId || null,
    customerId: customerId || null,
    at: new Date().toISOString(),
  });
}

function installPrismaMiddleware() {
  if (middlewareInstalled) return;
  middlewareInstalled = true;
  prisma.$use(async (params, next) => {
    const result = await next(params);
    if (!TRACKED_MODELS.has(params.model)) return result;
    if (!['create', 'createMany', 'update', 'upsert', 'delete', 'updateMany', 'deleteMany'].includes(params.action)) {
      return result;
    }

    const recordId = result?.id
      || (typeof params.args?.where?.id === 'string' ? params.args.where.id : null)
      || null;
    const propertyId = result?.propertyId
      || params.args?.data?.propertyId
      || params.args?.where?.propertyId
      || (params.model === 'StayProperty' ? recordId : null)
      || null;
    const supplierId = result?.supplierId
      || params.args?.data?.supplierId
      || (params.model === 'StayProperty' ? result?.supplierId || null : null)
      || null;
    const customerId = result?.customerId
      || params.args?.data?.customerId
      || params.args?.where?.customerId
      || null;

    // Defer one tick so an enclosing interactive transaction has time to commit
    // before clients refetch. A missed refresh is recoverable; a refetch before
    // commit would show stale data until the next interaction.
    setTimeout(() => {
      try {
        emitChanged({
          model: params.model,
          action: params.action,
          recordId,
          propertyId,
          supplierId,
          customerId,
        });
      } catch {
        // Best-effort notification only.
      }
    }, 100).unref?.();
    return result;
  });
}

function cookieToken(header) {
  const raw = String(header || '');
  const hit = raw.split(';').map((part) => part.trim()).find((part) => part.startsWith('accessToken='));
  return hit ? decodeURIComponent(hit.slice('accessToken='.length)) : null;
}

function setupStayRealtime(httpServer) {
  const server = new Server(httpServer, {
    path: '/stays-socket',
    cors: {
      origin: (origin, callback) => callback(null, isAllowedOrigin(origin, socketOrigins())),
      credentials: true,
    },
  });

  // Optional Redis adapter; a single Stays container still works without it.
  try {
    const { createAdapter } = require('@socket.io/redis-adapter');
    const redisClient = require('./redisClient');
    const { pub, sub } = redisClient.getPubSubClients();
    server.adapter(createAdapter(pub, sub));
  } catch (err) {
    console.warn('[StaysSocket] Redis adapter unavailable:', err?.message);
  }

  server.use(async (socket, next) => {
    socket.staysAnonymous = true;
    const token = socket.handshake.auth?.token || cookieToken(socket.handshake.headers?.cookie);
    if (!token) return next();
    try {
      const decoded = verifyAccessToken(token);
      const user = await prisma.user.findUnique({
        where: { id: decoded.userId },
        select: { id: true, active: true, roles: true, name: true, email: true },
      });
      if (user?.active) {
        socket.staysAnonymous = false;
        socket.userId = user.id;
        socket.userRoles = user.roles || [];
        socket.userName = user.name || 'Guest';
        socket.userEmail = user.email || null;
        // Team members are scoped through their accepted membership, exactly
        // like the REST supplier guard.
        socket.supplierId = await resolveSupplierIdForUser(user).catch(() => null);
      }
    } catch {
      // An expired supplier token degrades to the public room. The dashboard
      // will reconnect after its normal token refresh; REST stays authoritative.
    }
    next();
  });

  server.on('connection', (socket) => {
    socket.join('stays:public');
    if (socket.userId) {
      socket.join(`user:${socket.userId}`);
      const supplierRoom = socket.supplierId
        || ((socket.userRoles || []).includes('supplier') ? socket.userId : null);
      if (supplierRoom) socket.join(`stays:supplier:${supplierRoom}`);
    }

    socket.on('stays:subscribe', (payload = {}) => {
      const propertyId = typeof payload?.propertyId === 'string' ? payload.propertyId.slice(0, 100) : null;
      if (propertyId) socket.join(`stays:property:${propertyId}`);
    });
    socket.on('stays:unsubscribe', (payload = {}) => {
      const propertyId = typeof payload?.propertyId === 'string' ? payload.propertyId.slice(0, 100) : null;
      if (propertyId) socket.leave(`stays:property:${propertyId}`);
    });
    socket.on('stays:booking:subscribe', async (payload = {}) => {
      const bookingId = typeof payload?.bookingId === 'string' ? payload.bookingId.slice(0, 100) : null;
      if (!bookingId || !socket.userId) return;
      try {
        const booking = await prisma.stayBooking.findUnique({
          where: { id: bookingId },
          select: { customerId: true, supplierId: true },
        });
        if (booking && (booking.customerId === socket.userId || booking.supplierId === socket.userId)) {
          socket.join(`stays:booking:${bookingId}`);
        }
      } catch {
        // A private booking room is an enhancement; REST remains authoritative.
      }
    });
  });

  installPrismaMiddleware();
  setStayIO(server);
  return server;
}

module.exports = { setupStayRealtime, setStayIO, emitStayEvent, installPrismaMiddleware };
