-- Complete guest/stay details and property cover photo snapshot for Stays bookings.

ALTER TABLE "StayBooking"
  ADD COLUMN "guestFirstName" TEXT,
  ADD COLUMN "guestLastName" TEXT,
  ADD COLUMN "adults" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "children" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "childAges" JSONB,
  ADD COLUMN "rooms" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "propertyCoverPhoto" TEXT;
