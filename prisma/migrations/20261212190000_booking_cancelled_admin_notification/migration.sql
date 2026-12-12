-- A cancelled reservation is an operational fact the team has to act on: the
-- seat comes back, the supplier stops expecting the guest, and support may get
-- asked about the money. Every cancel path notified the supplier — some did not
-- — and none of them left a record in the admin bell, so "when did this cancel
-- and who did it" was only answerable from the audit log.
--
-- Adding the value is safe on its own: nothing emits it until the code that
-- calls bookingCancelledNotice ships with the same release.
ALTER TYPE "AdminNotificationType" ADD VALUE IF NOT EXISTS 'BOOKING_CANCELLED';
