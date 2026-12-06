const prisma = require('../services/prismaClient');
const catchAsync = require('../services/catchAsync');
const { clearCache: clearMaintCache } = require('../../../middleware/maintenanceMode');
const { logActivity } = require('../services/auditLogger');

exports.getSystemHealth = catchAsync(async (req, res, next) => {
  const checks = {
    api: { status: 'operational' },
    database: { status: 'unknown' },
  };

  try {
    await prisma.$queryRawUnsafe('SELECT 1');
    checks.database.status = 'connected';
  } catch {
    checks.database.status = 'disconnected';
  }

  res.status(200).json({
    status: 'success',
    data: {
      checks,
      serverTime: new Date().toISOString(),
      uptime: process.uptime(),
    },
  });
});

exports.clearSystemCache = catchAsync(async (req, res, next) => {
  clearMaintCache();

  logActivity({
    userId: req.user?.id,
    userEmail: req.user?.email,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
    action: 'system.cache_cleared',
    resource: 'SystemConfig',
  });

  res.status(200).json({
    status: 'success',
    message: 'Application cache cleared',
  });
});

/**
 * GET /admin/system/errors — deduped backend-error incidents.
 * Supports ?severity=critical|error, ?domain=payment|booking|…, ?status=open|acknowledged|resolved|ignored.
 */
exports.getSystemErrors = catchAsync(async (req, res) => {
  const severity = ['critical', 'error'].includes(req.query.severity) ? req.query.severity : null;
  const status = ['open', 'acknowledged', 'resolved', 'ignored'].includes(req.query.status) ? req.query.status : null;
  const domain = typeof req.query.domain === 'string' && req.query.domain.trim() ? req.query.domain.trim() : null;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));

  const where = {
    ...(severity ? { severity } : {}),
    ...(status ? { status } : {}),
    ...(domain ? { domain } : {}),
  };

  const [rows, total] = await Promise.all([
    prisma.systemError.findMany({
      where,
      orderBy: [{ severity: 'desc' }, { lastSeenAt: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.systemError.count({ where }),
  ]);

  res.status(200).json({
    status: 'success',
    data: { incidents: rows, pagination: { page, limit, total } },
  });
});

/**
 * GET /admin/system/errors/stats — the dashboard card: open critical/error
 * counts plus the most recent incidents.
 */
exports.getSystemErrorStats = catchAsync(async (req, res) => {
  const day = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [openCritical, openErrors, resolvedToday, latest] = await Promise.all([
    prisma.systemError.count({ where: { status: 'open', severity: 'critical' } }),
    prisma.systemError.count({ where: { status: 'open', severity: 'error' } }),
    prisma.systemError.count({ where: { resolvedAt: { gte: day } } }),
    prisma.systemError.findMany({ orderBy: { lastSeenAt: 'desc' }, take: 5 }),
  ]);

  res.status(200).json({
    status: 'success',
    data: { openCritical, openErrors, resolvedToday, latest },
  });
});

/**
 * PATCH /admin/system/errors/:id/status — acknowledge / resolve / ignore / reopen.
 */
exports.updateSystemErrorStatus = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { status } = req.body || {};
  if (!['open', 'acknowledged', 'resolved', 'ignored'].includes(status)) {
    return res.status(400).json({ status: 'fail', message: 'Invalid status' });
  }

  const now = new Date();
  const data = { status };
  if (status === 'acknowledged') {
    data.acknowledgedAt = now;
    data.acknowledgedBy = req.user?.id || null;
  }
  if (status === 'resolved') {
    data.resolvedAt = now;
    data.resolvedBy = req.user?.id || null;
  }

  const result = await prisma.systemError.updateMany({ where: { id }, data });

  logActivity({
    userId: req.user?.id,
    userEmail: req.user?.email,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
    action: `system.error_${status}`,
    resource: 'SystemError',
    resourceId: id,
  });

  res.status(200).json({ status: 'success', data: { updated: result.count } });
});