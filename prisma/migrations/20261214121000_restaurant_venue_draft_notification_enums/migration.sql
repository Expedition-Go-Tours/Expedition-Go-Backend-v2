-- The restaurant-owner draft pipeline emits two notification types that were
-- never added to the Prisma enums, so every enqueue was rejected (and the
-- surrounding catch left the admin/owner bells empty).
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'RESTAURANT_VENUE_PUBLISH_UPDATE';
ALTER TYPE "AdminNotificationType" ADD VALUE IF NOT EXISTS 'RESTAURANT_VENUE_DRAFT_PENDING';
