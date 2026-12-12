jest.mock('../../src/core/services/prismaClient', () => ({
  notification: { create: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn(), groupBy: jest.fn(), update: jest.fn(), updateMany: jest.fn(), deleteMany: jest.fn() },
  user: { findUnique: jest.fn(), findMany: jest.fn() },
  review: { findUnique: jest.fn() },
  supplierProfile: { findFirst: jest.fn() },
  teamMember: { findMany: jest.fn() },
}));

jest.mock('../../src/core/services/emailService', () => ({
  sendEmail: jest.fn(),
  resolveEmailBrand: jest.fn(() => 'africa'),
  buildReviewEmailData: jest.fn(() => ({ preheader: 'A traveller rated your experience 5 out of 5.' })),
}));

let mockIo;
jest.mock('../../src/core/services/dataChangeEmitter', () => {
  mockIo = { to: jest.fn().mockReturnThis(), emit: jest.fn() };
  return {
    getIO: jest.fn(() => mockIo),
    setIO: jest.fn(),
    emitDataChange: jest.fn(),
    setupPrismaMiddleware: jest.fn(),
  };
});

const prisma = require('../../src/core/services/prismaClient');
const { sendEmail } = require('../../src/core/services/emailService');
const { getIO } = require('../../src/core/services/dataChangeEmitter');

const {
  sendNotification,
  sendWebSocketNotification,
  fanOutToTeamMembers,
  getUserNotifications,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  deleteNotification,
  deleteAllNotifications,
  sendBulkNotifications,
  cleanupOldNotifications,
  getNotificationStats,
} = require('../../src/core/services/notificationService');

beforeEach(() => {
  jest.clearAllMocks();
});

// ---------------------------------------------------------------------------
// sendNotification
// ---------------------------------------------------------------------------
describe('sendNotification', () => {
  const mockNotif = { id: 'n1', type: 'BOOKING_CONFIRMED', title: 'Booking Confirmed', message: 'Your booking is confirmed', data: {}, createdAt: new Date(), read: false };
  const mockUser = { id: 'u-1', name: 'John', email: 'john@test.com', language: 'en' };

  beforeEach(() => {
    prisma.notification.create.mockResolvedValue(mockNotif);
    prisma.user.findUnique.mockResolvedValue(mockUser);
    prisma.notification.update.mockResolvedValue({ ...mockNotif, emailSent: true, emailSentAt: new Date() });
  });

  it('creates notification and returns success', async () => {
    const result = await sendNotification({ userId: 'u-1', type: 'BOOKING_CONFIRMED', title: 'Booking Confirmed', message: 'msg' });
    expect(prisma.notification.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ userId: 'u-1', type: 'BOOKING_CONFIRMED' }) })
    );
    expect(result.success).toBe(true);
    expect(result.notificationId).toBe('n1');
  });

  it('returns error when user not found', async () => {
    prisma.user.findUnique.mockResolvedValue(null);
    const result = await sendNotification({ userId: 'u-1', type: 'BOOKING_CONFIRMED', title: 'T', message: 'M' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('User not found');
  });

  it('sends WebSocket notification', async () => {
    await sendNotification({ userId: 'u-1', type: 'BOOKING_CONFIRMED', title: 'T', message: 'M' });
    expect(mockIo.to).toHaveBeenCalledWith('user:u-1');
    expect(mockIo.emit).toHaveBeenCalledWith('notification', expect.objectContaining({ type: 'BOOKING_CONFIRMED' }));
  });

  it('persists the STAYS domain and carries it to the realtime payload', async () => {
    await sendNotification({
      userId: 'u-1',
      type: 'BOOKING_CREATED_BY_SUPPLIER',
      title: 'New stay booking',
      message: 'M',
      domain: 'STAYS',
    });

    expect(prisma.notification.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ domain: 'STAYS', userId: 'u-1' }),
    }));
    expect(mockIo.emit).toHaveBeenCalledWith(
      'notification',
      expect.objectContaining({ domain: 'STAYS' }),
    );
  });

  it('sends email notification when shouldSendEmail is true', async () => {
    await sendNotification({ userId: 'u-1', type: 'BOOKING_CONFIRMED', title: 'T', message: 'M', sendEmail: true });
    expect(sendEmail).toHaveBeenCalled();
    expect(prisma.notification.update).toHaveBeenCalled();
  });

  it('skips email when user has no email', async () => {
    prisma.user.findUnique.mockResolvedValue({ ...mockUser, email: null });
    await sendNotification({ userId: 'u-1', type: 'BOOKING_CONFIRMED', title: 'T', message: 'M', sendEmail: true });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('handles email send failure gracefully', async () => {
    sendEmail.mockRejectedValue(new Error('SMTP error'));
    await sendNotification({ userId: 'u-1', type: 'BOOKING_CONFIRMED', title: 'T', message: 'M', sendEmail: true });
  });

  it('uses custom template when provided', async () => {
    await sendNotification({ userId: 'u-1', type: 'BOOKING_CONFIRMED', title: 'T', message: 'M', sendEmail: true, emailTemplate: 'custom-template' });
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ template: 'custom-template' }));
  });

  it('sends the review document for a new supplier review', async () => {
    prisma.review.findUnique.mockResolvedValue({
      id: 'r-1',
      rating: 5,
      tour: { id: 't-1', title: 'Accra Walking Tour', supplierId: 'u-1', coverPhoto: null, photos: [] },
      customer: { id: 'c-1', name: 'Ada Mensah' },
      booking: null,
    });

    await sendNotification({
      userId: 'u-1',
      type: 'REVIEW_RECEIVED',
      title: 'New Review Received',
      message: 'You received a 5-star review',
      data: { reviewId: 'r-1' },
      sendEmail: true,
    });

    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      template: 'supplier-review-received',
      subject: expect.stringContaining('5-star review'),
    }));
  });

  it('deduplicates a retried notification before creating another row', async () => {
    prisma.notification.findUnique.mockResolvedValue({ id: 'n-existing' });

    const result = await sendNotification({
      userId: 'u-1',
      type: 'PAYMENT_ACTION_REQUIRED',
      title: 'Payment not confirmed',
      message: 'msg',
      dedupeKey: 'booking:b1:payment-action',
      sendEmail: true,
    });

    expect(prisma.notification.findUnique).toHaveBeenCalledWith({
      where: { userId_dedupeKey: { userId: 'u-1', dedupeKey: 'booking:b1:payment-action' } },
      select: { id: true },
    });
    expect(prisma.notification.create).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(result).toEqual({ success: true, deduplicated: true, notification: { id: 'n-existing' } });
  });

  it('deduplicates when a concurrent request wins the unique index race', async () => {
    prisma.notification.findUnique.mockResolvedValue(null);
    const conflict = new Error('duplicate key');
    conflict.code = 'P2002';
    prisma.notification.create.mockRejectedValue(conflict);

    const result = await sendNotification({
      userId: 'u-1',
      type: 'PAYMENT_ACTION_REQUIRED',
      title: 'Payment not confirmed',
      message: 'msg',
      dedupeKey: 'booking:b1:payment-action',
    });

    expect(result).toEqual({ success: true, deduplicated: true });
  });

  it('does not query dedupe state when no key is supplied', async () => {
    await sendNotification({
      userId: 'u-1',
      type: 'BOOKING_CONFIRMED',
      title: 'Booking Confirmed',
      message: 'msg',
    });

    expect(prisma.notification.findUnique).not.toHaveBeenCalled();
    expect(prisma.notification.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.not.objectContaining({ dedupeKey: expect.anything() }),
    }));
  });

  it('handles prisma error gracefully', async () => {
    prisma.notification.create.mockRejectedValue(new Error('DB error'));
    const result = await sendNotification({ userId: 'u-1', type: 'BOOKING_CONFIRMED', title: 'T', message: 'M' });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// sendWebSocketNotification
// ---------------------------------------------------------------------------
describe('sendWebSocketNotification', () => {
  it('sends notification to user room', async () => {
    await sendWebSocketNotification('u-1', { type: 'TEST', title: 'Test' });
    expect(mockIo.to).toHaveBeenCalledWith('user:u-1');
    expect(mockIo.emit).toHaveBeenCalledWith('notification', { type: 'TEST', title: 'Test' });
  });

  it('does not mirror per-user important types to the admin room', async () => {
    // Admins receive their own durable AdminNotification rows for these events;
    // mirroring the per-user event to admin-room produced invisible socket-only
    // notifications (no row), so the mirror was removed.
    for (const type of ['SUPPLIER_APPROVED', 'BOOKING_CONFIRMED', 'REVIEW_RECEIVED']) {
      jest.clearAllMocks();
      await sendWebSocketNotification('u-1', { type });
      expect(mockIo.to).toHaveBeenCalledWith('user:u-1');
      expect(mockIo.to).not.toHaveBeenCalledWith('admin-room');
      expect(mockIo.emit).not.toHaveBeenCalledWith('admin-notification', expect.objectContaining({ type }));
    }
  });

  it('does not send to admin room for other types', async () => {
    jest.clearAllMocks();
    await sendWebSocketNotification('u-1', { type: 'GENERIC' });
    expect(mockIo.to).not.toHaveBeenCalledWith('admin-room');
  });

  it('handles missing io gracefully', async () => {
    getIO.mockReturnValueOnce(null);
    await sendWebSocketNotification('u-1', { type: 'TEST' });
  });

  it('handles error gracefully', async () => {
    getIO.mockImplementationOnce(() => { throw new Error('realtime error'); });
    await sendWebSocketNotification('u-1', { type: 'TEST' });
  });
});

// ---------------------------------------------------------------------------
// getUserNotifications
// ---------------------------------------------------------------------------
describe('fanOutToTeamMembers — domain isolation', () => {
  it('copies the STAYS domain onto team-member notifications', async () => {
    prisma.supplierProfile.findFirst.mockResolvedValue({ id: 'sp-1' });
    prisma.teamMember.findMany.mockResolvedValue([
      { email: 'staff@example.com', notificationCategories: [], customRoles: [] },
    ]);
    prisma.user.findMany.mockResolvedValue([{ id: 'staff-1', email: 'staff@example.com' }]);
    prisma.notification.create.mockResolvedValue({ id: 'n-staff', createdAt: new Date() });

    await fanOutToTeamMembers({
      userId: 'u-1',
      type: 'BOOKING_CONFIRMED',
      title: 'T',
      message: 'M',
      data: {},
      domain: 'STAYS',
    });

    expect(prisma.notification.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ userId: 'staff-1', domain: 'STAYS' }),
    }));
  });
});

describe('fanOutToTeamMembers — category routing', () => {
  function teamOf(categories) {
    prisma.supplierProfile.findFirst.mockResolvedValue({ id: 'sp-1' });
    prisma.teamMember.findMany.mockResolvedValue([
      { email: 'staff@example.com', notificationCategories: categories, customRoles: [] },
    ]);
    prisma.user.findMany.mockResolvedValue([{ id: 'staff-1', email: 'staff@example.com' }]);
    prisma.notification.create.mockResolvedValue({ id: 'n-staff', createdAt: new Date() });
  }

  it('delivers a booking cancellation to a role that only ticks "Cancellations"', async () => {
    teamOf(['cancellations']);
    await fanOutToTeamMembers({
      userId: 'u-1', type: 'BOOKING_CANCELLED', title: 'T', message: 'M', data: {},
    });
    expect(prisma.notification.create).toHaveBeenCalledTimes(1);
  });

  it('delivers a booking cancellation to a role that only ticks "Bookings"', async () => {
    teamOf(['bookings']);
    await fanOutToTeamMembers({
      userId: 'u-1', type: 'BOOKING_CANCELLED', title: 'T', message: 'M', data: {},
    });
    expect(prisma.notification.create).toHaveBeenCalledTimes(1);
  });

  it('withholds a payment failure from a role with no payments category', async () => {
    teamOf(['bookings', 'cancellations']);
    await fanOutToTeamMembers({
      userId: 'u-1', type: 'BOOKING_PAYMENT_FAILED', title: 'T', message: 'M', data: {},
    });
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });

  it('delivers a payment failure to a role that includes payments', async () => {
    teamOf(['bookings', 'payments']);
    await fanOutToTeamMembers({
      userId: 'u-1', type: 'BOOKING_PAYMENT_FAILED', title: 'T', message: 'M', data: {},
    });
    expect(prisma.notification.create).toHaveBeenCalledTimes(1);
  });

  it('treats an empty category list as "no filter"', async () => {
    teamOf([]);
    await fanOutToTeamMembers({
      userId: 'u-1', type: 'BOOKING_PAYMENT_FAILED', title: 'T', message: 'M', data: {},
    });
    expect(prisma.notification.create).toHaveBeenCalledTimes(1);
  });
});

describe('getUserNotifications', () => {
  it('returns notifications with pagination', async () => {
    const notifs = [{ id: 'n1', type: 'BOOKING_CONFIRMED', read: false, createdAt: new Date() }];
    prisma.notification.findMany.mockResolvedValue(notifs);
    prisma.notification.count.mockResolvedValueOnce(1).mockResolvedValueOnce(1);

    const result = await getUserNotifications('u-1', { page: 1, limit: 20 });
    expect(result.notifications).toEqual(notifs);
    expect(result.pagination.unreadCount).toBe(1);
    expect(result.pagination.totalCount).toBe(1);
  });

  it('filters unread only', async () => {
    prisma.notification.findMany.mockResolvedValue([]);
    prisma.notification.count.mockResolvedValue(0);

    await getUserNotifications('u-1', { page: 1, limit: 20, unreadOnly: true });
    expect(prisma.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'u-1', read: false, domain: { not: 'STAYS' } },
      })
    );
  });

  it('asks for STAYS only when the Stays bell requests it', async () => {
    prisma.notification.findMany.mockResolvedValue([]);
    prisma.notification.count.mockResolvedValue(0);

    await getUserNotifications('u-1', { domain: 'STAYS' });

    expect(prisma.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ domain: 'STAYS' }) })
    );
  });
});

// ---------------------------------------------------------------------------
// markNotificationAsRead
// ---------------------------------------------------------------------------
describe('markNotificationAsRead', () => {
  it('marks notification as read', async () => {
    prisma.notification.updateMany.mockResolvedValue({ count: 1 });
    const result = await markNotificationAsRead('n1', 'u-1');
    expect(result.success).toBe(true);
  });

  it('returns error when notification not found', async () => {
    prisma.notification.updateMany.mockResolvedValue({ count: 0 });
    const result = await markNotificationAsRead('n1', 'u-1');
    expect(result.success).toBe(false);
  });

  it('handles prisma error', async () => {
    prisma.notification.updateMany.mockRejectedValue(new Error('DB error'));
    const result = await markNotificationAsRead('n1', 'u-1');
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// markAllNotificationsAsRead
// ---------------------------------------------------------------------------
describe('markAllNotificationsAsRead', () => {
  it('marks all notifications as read', async () => {
    prisma.notification.updateMany.mockResolvedValue({ count: 5 });
    const result = await markAllNotificationsAsRead('u-1');
    expect(result.success).toBe(true);
    expect(result.count).toBe(5);
  });

  it('handles error gracefully', async () => {
    prisma.notification.updateMany.mockRejectedValue(new Error('DB error'));
    const result = await markAllNotificationsAsRead('u-1');
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// deleteNotification
// ---------------------------------------------------------------------------
describe('deleteNotification', () => {
  it('deletes notification', async () => {
    prisma.notification.deleteMany.mockResolvedValue({ count: 1 });
    const result = await deleteNotification('n1', 'u-1');
    expect(result.success).toBe(true);
  });

  it('returns error when not found', async () => {
    prisma.notification.deleteMany.mockResolvedValue({ count: 0 });
    const result = await deleteNotification('n1', 'u-1');
    expect(result.success).toBe(false);
  });

  it('handles error gracefully', async () => {
    prisma.notification.deleteMany.mockRejectedValue(new Error('DB error'));
    const result = await deleteNotification('n1', 'u-1');
    expect(result.success).toBe(false);
  });
});

describe('deleteAllNotifications', () => {
  it('deletes the domain and reports the count', async () => {
    prisma.notification.deleteMany.mockResolvedValue({ count: 7 });
    const result = await deleteAllNotifications('u-1', 'STAYS');
    expect(prisma.notification.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u-1', domain: 'STAYS' },
    });
    expect(result).toEqual({ success: true, count: 7 });
  });

  it('excludes Stays rows when no domain is supplied', async () => {
    prisma.notification.deleteMany.mockResolvedValue({ count: 2 });
    await deleteAllNotifications('u-1');
    expect(prisma.notification.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u-1', domain: { not: 'STAYS' } },
    });
  });

  it('handles error gracefully', async () => {
    prisma.notification.deleteMany.mockRejectedValue(new Error('DB error'));
    const result = await deleteAllNotifications('u-1', 'STAYS');
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// sendBulkNotifications
// ---------------------------------------------------------------------------
describe('sendBulkNotifications', () => {
  it('sends multiple notifications', async () => {
    prisma.notification.create.mockResolvedValue({ id: 'n1', type: 'TEST', createdAt: new Date() });
    prisma.user.findUnique.mockResolvedValue({ id: 'u-1', name: 'John', email: 'john@test.com', language: 'en' });

    const result = await sendBulkNotifications([
      { userId: 'u-1', type: 'TEST', title: 'T1', message: 'M1' },
      { userId: 'u-1', type: 'TEST', title: 'T2', message: 'M2' },
    ]);
    expect(result.success).toBe(true);
    expect(result.total).toBe(2);
  });

  it('reports failed individual notifications', async () => {
    prisma.notification.create.mockRejectedValue(new Error('DB error'));
    const result = await sendBulkNotifications([{ userId: 'u-1', type: 'TEST', title: 'T', message: 'M' }]);
    expect(result.success).toBe(true);
    expect(result.failed).toBe(1);
    expect(result.successful).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// cleanupOldNotifications
// ---------------------------------------------------------------------------
describe('cleanupOldNotifications', () => {
  it('deletes old read notifications', async () => {
    prisma.notification.deleteMany.mockResolvedValue({ count: 10 });
    const result = await cleanupOldNotifications(90);
    expect(result.success).toBe(true);
    expect(result.deletedCount).toBe(10);
  });

  it('handles error gracefully', async () => {
    prisma.notification.deleteMany.mockRejectedValue(new Error('DB error'));
    const result = await cleanupOldNotifications(90);
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// getNotificationStats
// ---------------------------------------------------------------------------
describe('getNotificationStats', () => {
  it('returns notification stats', async () => {
    prisma.notification.count.mockResolvedValueOnce(100).mockResolvedValueOnce(20);
    prisma.notification.groupBy.mockResolvedValue([{ type: 'BOOKING_CONFIRMED', _count: 50 }]);
    prisma.notification.findMany.mockResolvedValue([{ id: 'n1', user: { name: 'John', email: 'j@t.com' } }]);

    const result = await getNotificationStats();
    expect(result.totalNotifications).toBe(100);
    expect(result.unreadNotifications).toBe(20);
    expect(result.notificationsByType).toHaveLength(1);
    expect(result.recentActivity).toHaveLength(1);
  });

  it('throws error on failure', async () => {
    prisma.notification.count.mockRejectedValue(new Error('DB error'));
    await expect(getNotificationStats()).rejects.toThrow('DB error');
  });
});
