/**
 * Notification Service - Production Ready
 * Handles real-time notifications via WebSocket and database storage
 * 
 * Features:
 * - Real-time WebSocket notifications
 * - Database notification storage
 * - Email notification integration
 * - Push notification support (future)
 * 
 * @author Tour Platform Team
 * @version 1.0.0
 */

const prisma = require('./prismaClient');
const { getIO } = require('./dataChangeEmitter');
const { notificationCategoriesForType } = require('../../../config/permissions');
const { sendEmail, resolveEmailBrand, buildReviewEmailData } = require('./emailService');
const { categoryForType } = require('./notificationCategories');
const { resolveRecipients } = require('./notificationRecipientService');

/**
 * Send notification to user
 * Supports WebSocket real-time delivery and database storage
 */
/**
 * Copy an operational notification into the inbox of every accepted team
 * member whose role includes the notification category. The owner keeps the
 * canonical row and the email; member copies are in-app only, so a role filter
 * cannot silently stop an email to the business.
 *
 * The category IS the assignment — `RoleEditor` describes it as "which
 * notification categories appear in this role's inbox" — so `notifications.view`
 * (the permission to open your own inbox) must not gate delivery here too.
 * Requiring both refused a custom role that had categories assigned and no
 * view key: nothing arrived, and the bell looked broken rather than empty.
 */
async function fanOutToTeamMembers({ userId, type, title, message, data, dedupeKey, domain = null }) {
  try {
    if (!prisma.supplierProfile || !prisma.teamMember || !prisma.user) return;
    const profile = await prisma.supplierProfile.findFirst({
      where: { userId },
      select: { id: true },
    });
    if (!profile) return;

    const members = await prisma.teamMember.findMany({
      where: { supplierId: userId, status: 'ACCEPTED' },
      select: {
        email: true,
        notificationCategories: true,
        customRoles: {
          select: {
            role: {
              select: { permissions: true, notificationCategories: true, isArchived: true },
            },
          },
        },
      },
    });
    if (!members.length) return;

    const emails = members.map((member) => member.email).filter(Boolean);
    const users = await prisma.user.findMany({
      where: { email: { in: emails } },
      select: { id: true, email: true },
    });
    const userByEmail = new Map(users.map((user) => [user.email, user]));

    // Delivery accepts any category the type belongs to. `BOOKING_CANCELLED`
    // is both a booking and a cancellation, and a member whose role ticks only
    // one of them has to receive it.
    const deliveryCategories = notificationCategoriesForType(type);
    for (const member of members) {
      const user = userByEmail.get(member.email);
      if (!user) continue;

      const customRoles = (member.customRoles || [])
        .map((link) => link.role)
        .filter((role) => role && !role.isArchived);

      const roleCategories = customRoles.flatMap((role) => role.notificationCategories || []);
      const allowed = (member.notificationCategories || []).length
        ? member.notificationCategories
        : roleCategories;
      if (allowed.length && !deliveryCategories.some((c) => allowed.includes(c))) continue;

      try {
        const copy = await prisma.notification.create({
          data: {
            userId: user.id,
            type,
            title,
            message,
            data,
            ...(domain ? { domain } : {}),
            ...(dedupeKey ? { dedupeKey } : {}),
            emailSent: false,
            pushSent: false,
          },
        });
        await sendWebSocketNotification(user.id, {
          id: copy.id,
          type,
          title,
          message,
          data,
          ...(domain ? { domain } : {}),
          createdAt: copy.createdAt,
        });
      } catch (error) {
        if (error?.code !== 'P2002') {
          console.error('[Notification] Team fan-out failed:', error?.message);
        }
      }
    }
  } catch (error) {
    console.error('[Notification] Team fan-out lookup failed:', error?.message);
  }
}

async function sendNotification({
  userId,
  type,
  title,
  message,
  data = {},
  domain = null,
  sendEmail: shouldSendEmail = false,
  emailTemplate = null,
  dedupeKey = null,
}) {
  try {
    // Dedupe retries from the sweep/webhook before creating a second in-app
    // notification. The unique index is the final race guard.
    if (dedupeKey) {
      const existing = await prisma.notification.findUnique({
        where: { userId_dedupeKey: { userId, dedupeKey } },
        select: { id: true },
      });
      if (existing) return { success: true, deduplicated: true, notification: existing };
    }

    // Create notification in database
    let notification;
    try {
      notification = await prisma.notification.create({
        data: {
          userId,
          type,
          title,
          message,
          data,
          ...(domain ? { domain } : {}),
          ...(dedupeKey ? { dedupeKey } : {}),
          emailSent: false,
          pushSent: false
        }
      });
    } catch (createErr) {
      if (dedupeKey && createErr?.code === 'P2002') {
        return { success: true, deduplicated: true };
      }
      throw createErr;
    }

    // Get user details for WebSocket and email
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        language: true,
        roles: true
      }
    });

    if (!user) {
      console.error(`❌ User not found for notification: ${userId}`);
      return { success: false, error: 'User not found' };
    }

    // Send real-time notification via WebSocket
    await sendWebSocketNotification(userId, {
      id: notification.id,
      type,
      title,
      message,
      data,
      ...(domain ? { domain } : {}),
      createdAt: notification.createdAt
    });

    // In-app copies for teammates whose role allows this category.
    await fanOutToTeamMembers({ userId, type, title, message, data, dedupeKey, domain });

    // Send email notification if requested
    if (shouldSendEmail && user.email) {
      try {
        const category = categoryForType(type);
        const recipients = await resolveRecipients(userId, category);
        await sendNotificationEmail(user, {
          type,
          title,
          message,
          data,
          template: emailTemplate,
          recipients,
        });

        // Update notification as email sent
        await prisma.notification.update({
          where: { id: notification.id },
          data: {
            emailSent: true,
            emailSentAt: new Date()
          }
        });

        console.log(`📧 Email notification sent to ${recipients.map((r) => r.email).join(', ')}`);
      } catch (emailError) {
        console.error('❌ Email notification failed:', emailError);
      }
    }

    console.log(`🔔 Notification sent to user ${userId}: ${title}`);
    return { success: true, notificationId: notification.id };

  } catch (error) {
    console.error('❌ Notification service error:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Send real-time notification via WebSocket
 */
async function sendWebSocketNotification(userId, notificationData) {
  try {
    // Socket.IO lives in the Platform API. Stays has no io and must not load
    // the platform composition root just to discover that.
    const io = getIO();

    if (!io) {
      console.warn('⚠️ Socket.IO not available for real-time notifications');
      return;
    }

    // Send to user's room
    io.to(`user:${userId}`).emit('notification', notificationData);

    console.log(`📡 WebSocket notification sent to user:${userId}`);
  } catch (error) {
    console.error('❌ WebSocket notification failed:', error);
  }
}

/**
 * Send email notification
 */
async function sendNotificationEmail(user, { type, title, message, data, template, recipients }) {
  // Brand identity for shell + From: — resolves from the recipient's roles
  // (Ghana / Expedition / TravioAfrica) so notification emails never fall
  // back to the default brand.
  const brandKey = resolveEmailBrand({ user });
  const audience = Array.isArray(recipients) && recipients.length
    ? recipients
    : [{ email: user.email, recipientId: null }];
  const to = audience.map((r) => r.email);
  const tagsByRecipient = {};
  for (const r of audience) {
    if (r.recipientId) {
      tagsByRecipient[r.email] = [{ name: 'notification_recipient', value: r.recipientId }];
    }
  }

  const emailTemplates = {
    BOOKING_CONFIRMED: { subject: 'Booking Confirmation' },
    BOOKING_CANCELLED: { subject: 'Booking Cancelled' },
    REVIEW_RECEIVED: { subject: 'New Review Received' },
    SUPPLIER_APPROVED: { subject: 'Supplier Application Approved' },
    SUPPLIER_REJECTED: { subject: 'Supplier Application Update' },
    PAYMENT_RECEIVED: { subject: 'Payment Received' },
    PAYOUT_PROCESSED: { subject: 'Payout Processed' },
    PAYOUT_APPROVED: { subject: 'Payout Approved' },
    CANCELLATION_REQUEST_APPROVED: { subject: 'Cancellation Request Approved' },
    CANCELLATION_REQUEST_REJECTED: { subject: 'Cancellation Request Needs Changes' },
  };

  const emailConfig = emailTemplates[type] || {
    subject: title,
  };

  // New-review emails to suppliers use the GYG-style review document: the
  // score, the traveller's own words, the experience and one primary action.
  // The branch is guarded to the supplier who owns the tour so a review
  // *response* notification to the customer can never borrow this template.
  if (type === 'REVIEW_RECEIVED' && data?.reviewId) {
    const review = await prisma.review.findUnique({
      where: { id: data.reviewId },
      include: {
        customer: { select: { id: true, name: true } },
        tour: { select: { id: true, title: true, supplierId: true, coverPhoto: true, photos: true } },
        booking: { select: { bookingNumber: true } },
      },
    });
    if (review && review.tour?.supplierId === user.id) {
      const emailData = buildReviewEmailData(review, user);
      return sendEmail({
        to,
        tagsByRecipient,
        subject: `New ${review.rating}-star review for ${review.tour.title || 'your experience'}`,
        template: 'supplier-review-received',
        opts: { brandKey, text: emailData.textBody },
        data: emailData,
      });
    }
  }

  // Rich booking emails are sent by their dedicated typed functions (see
  // emailService). This generic path renders the inline "generic-notification"
  // document — guaranteed to resolve, unlike the legacy SendGrid names.
  await sendEmail({
    to,
    tagsByRecipient,
    subject: emailConfig.subject,
    template: template || 'generic-notification',
    opts: { brandKey },
    data: {
      userName: user.name,
      title,
      message,
      ...data
    }
  });
}

/**
 * Get user notifications with pagination
 */
async function getUserNotifications(userId, { page = 1, limit = 20, unreadOnly = false, domain = null }) {
  const where = {
    userId,
    // Default excludes Stays rows; the Stays bell explicitly asks for them.
    domain: domain || { not: 'STAYS' },
  };
  if (unreadOnly) {
    where.read = false;
  }

  const skip = (parseInt(page) - 1) * parseInt(limit);

  const [notifications, totalCount, unreadCount] = await Promise.all([
    prisma.notification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: parseInt(limit)
    }),
    prisma.notification.count({ where }),
    prisma.notification.count({
      where: { ...where, read: false }
    })
  ]);

  const totalPages = Math.ceil(totalCount / parseInt(limit));

  return {
    notifications,
    pagination: {
      currentPage: parseInt(page),
      totalPages,
      totalCount,
      unreadCount,
      limit: parseInt(limit)
    }
  };
}

/**
 * Mark notification as read
 */
async function markNotificationAsRead(notificationId, userId, domain = null) {
  try {
    const notification = await prisma.notification.updateMany({
      where: {
        id: notificationId,
        userId,
        ...(domain ? { domain } : {}),
      },
      data: {
        read: true,
        readAt: new Date()
      }
    });

    if (notification.count === 0) {
      throw new Error('Notification not found or access denied');
    }

    return { success: true };
  } catch (error) {
    console.error('❌ Mark notification as read failed:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Mark all notifications as read for user
 */
async function markAllNotificationsAsRead(userId, types = null, domain = null) {
  try {
    const result = await prisma.notification.updateMany({
      where: {
        userId,
        read: false,
        domain: domain || { not: 'STAYS' },
        ...(Array.isArray(types) && types.length ? { type: { in: types } } : {}),
      },
      data: {
        read: true,
        readAt: new Date()
      }
    });

    console.log(`✅ Marked ${result.count} notifications as read for user ${userId}`);
    return { success: true, count: result.count };
  } catch (error) {
    console.error('❌ Mark all notifications as read failed:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Delete notification
 */
async function deleteNotification(notificationId, userId, domain = null) {
  try {
    const result = await prisma.notification.deleteMany({
      where: {
        id: notificationId,
        userId,
        ...(domain ? { domain } : {}),
      }
    });

    if (result.count === 0) {
      throw new Error('Notification not found or access denied');
    }

    return { success: true };
  } catch (error) {
    console.error('❌ Delete notification failed:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Delete every notification for one user within a product domain.
 *
 * The Stays bell uses this for "clear all" so the page does not fan out one
 * DELETE per row. Without a domain the default matches the other reads and
 * writes and leaves Stays notifications untouched.
 */
async function deleteAllNotifications(userId, domain = null) {
  try {
    const result = await prisma.notification.deleteMany({
      where: {
        userId,
        domain: domain || { not: 'STAYS' },
      },
    });

    return { success: true, count: result.count };
  } catch (error) {
    console.error('❌ Delete all notifications failed:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Send bulk notifications to multiple users
 */
async function sendBulkNotifications(notifications) {
  try {
    const results = [];

    for (const notification of notifications) {
      const result = await sendNotification(notification);
      results.push(result);
    }

    const successCount = results.filter(r => r.success).length;
    console.log(`📢 Bulk notifications: ${successCount}/${notifications.length} sent successfully`);

    return {
      success: true,
      total: notifications.length,
      successful: successCount,
      failed: notifications.length - successCount
    };
  } catch (error) {
    console.error('❌ Bulk notifications failed:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Clean up old notifications (run periodically)
 */
async function cleanupOldNotifications(daysOld = 90) {
  try {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - daysOld);

    const result = await prisma.notification.deleteMany({
      where: {
        createdAt: {
          lt: cutoffDate
        },
        read: true
      }
    });

    console.log(`🧹 Cleaned up ${result.count} old notifications`);
    return { success: true, deletedCount: result.count };
  } catch (error) {
    console.error('❌ Notification cleanup failed:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Get notification statistics for admin dashboard
 */
async function getNotificationStats() {
  try {
    const [
      totalNotifications,
      unreadNotifications,
      notificationsByType,
      recentActivity
    ] = await Promise.all([
      prisma.notification.count(),
      prisma.notification.count({ where: { read: false } }),
      prisma.notification.groupBy({
        by: ['type'],
        _count: true,
        orderBy: { _count: { type: 'desc' } }
      }),
      prisma.notification.findMany({
        take: 10,
        orderBy: { createdAt: 'desc' },
        include: {
          user: {
            select: {
              name: true,
              email: true
            }
          }
        }
      })
    ]);

    return {
      totalNotifications,
      unreadNotifications,
      notificationsByType,
      recentActivity
    };
  } catch (error) {
    console.error('❌ Get notification stats failed:', error);
    throw error;
  }
}

module.exports = {
  sendNotification,
  sendWebSocketNotification,
  // Exported for its own unit test: the category filter is the whole
  // permission story for team notification delivery.
  fanOutToTeamMembers,
  getUserNotifications,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  deleteNotification,
  deleteAllNotifications,
  sendBulkNotifications,
  cleanupOldNotifications,
  getNotificationStats
};