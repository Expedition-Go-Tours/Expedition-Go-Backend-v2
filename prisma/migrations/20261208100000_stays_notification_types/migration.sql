-- Marketplace Stays notifications use their own user-facing types. Both were
-- referenced by staysPublicController before this enum existed.

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'BOOKING_CREATED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'STAY_PAYMENT_DUE';
