-- Cash sales recorded by agents: a manager approves them before commission is
-- payable. Booking- and Stripe-backed sales keep these columns null.
ALTER TABLE "Sale" ADD COLUMN "approvalStatus" TEXT;
ALTER TABLE "Sale" ADD COLUMN "approvedByUid" TEXT;
ALTER TABLE "Sale" ADD COLUMN "approvedAt" TIMESTAMP(3);
ALTER TABLE "Sale" ADD COLUMN "approvalNote" TEXT;
