/**
 * Place review rules that must hold even if every route and UI is bypassed:
 * provenance via a booking proof, the visit rules, corrections-as-archive,
 * moderation crossings and report triage.
 */

jest.mock('../../src/core/services/prismaClient', () => ({
  $transaction: jest.fn(),
  attraction: { findUnique: jest.fn() },
  tour: { findMany: jest.fn() },
  booking: { findFirst: jest.fn() },
  placeReview: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  placeReviewReport: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
}));

jest.mock('../../src/core/services/cacheHelper', () => ({
  invalidateKeys: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../src/core/services/queue', () => ({
  enqueueNotification: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../src/core/services/auditLogger', () => ({
  logActivity: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../src/core/services/adminNotificationService', () => ({
  notifyAdmin: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../src/core/services/cloudinaryHelper', () => ({
  isValidCloudinaryUrl: jest.fn((url) => String(url).includes('res.cloudinary.com')),
}));

jest.mock('../../src/core/services/placeReviewRatings', () => ({
  addApprovedRating: jest.fn(() => Promise.resolve()),
  removeApprovedRating: jest.fn(() => Promise.resolve()),
}));

const prisma = require('../../src/core/services/prismaClient');
const ratings = require('../../src/core/services/placeReviewRatings');
const { notifyAdmin } = require('../../src/core/services/adminNotificationService');
const { enqueueNotification } = require('../../src/core/services/queue');
const write = require('../../src/core/services/placeReviewWriteService');

const PLACE = { id: 'p1', name: 'Kakum National Park', slug: 'kakum-national-park', aliases: null };
const AUTHOR = { id: 'u1', name: 'Ama', email: 'ama@example.com' };
const REQ = { headers: { 'user-agent': 'jest' }, ip: '127.0.0.1' };

function daysAgo(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function reviewInput(over = {}) {
  return {
    rating: 5,
    title: 'Worth the canopy walk',
    body: 'The canopy walkway is breathtaking and the guides know every bird by name.',
    companions: ['COUPLES'],
    visitedAt: daysAgo(3),
    ...over,
  };
}

describe('placeReviewWriteService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.$transaction.mockImplementation((fn) => fn(prisma));
    prisma.tour.findMany.mockResolvedValue([]);
    prisma.booking.findFirst.mockResolvedValue(null);
    prisma.placeReview.findFirst.mockResolvedValue(null);
    prisma.placeReview.findUnique.mockResolvedValue(null);
    prisma.placeReview.create.mockImplementation((args) =>
      Promise.resolve({ ...args.data, id: 'r1', createdAt: new Date() }),
    );
    prisma.placeReview.update.mockImplementation((args) => Promise.resolve({ ...args.data }));
    prisma.placeReviewReport.findFirst.mockResolvedValue(null);
    prisma.placeReviewReport.create.mockImplementation((args) =>
      Promise.resolve({ ...args.data, id: 'rep1', status: 'OPEN' }),
    );
    prisma.placeReviewReport.update.mockImplementation((args) => Promise.resolve({ ...args.data }));
  });

  describe('createReview', () => {
    it('starts a community review as PENDING without touching the aggregate', async () => {
      const result = await write.createReview({
        attraction: PLACE,
        author: AUTHOR,
        input: reviewInput(),
        req: REQ,
      });

      const data = prisma.placeReview.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        attractionId: 'p1',
        authorId: 'u1',
        source: 'TRAVIO_COMMUNITY',
        status: 'PENDING',
        proofRef: null,
        proofMethod: null,
        visitKey: daysAgo(3).slice(0, 7),
        companions: ['COUPLES'],
        sceneryRating: null,
      });
      expect(data.ipHash).toMatch(/^[0-9a-f]{64}$/);
      expect(data.ipHash).not.toBe('127.0.0.1');
      expect(ratings.addApprovedRating).not.toHaveBeenCalled();
      expect(result.status).toBe('PENDING');
      expect(notifyAdmin).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'PLACE_REVIEW_NEEDS_MODERATION' }),
      );
    });

    it('approves a booking-proof review and moves the aggregate in the same transaction', async () => {
      prisma.tour.findMany.mockResolvedValue([{ id: 't1' }]);
      prisma.booking.findFirst.mockResolvedValue({
        id: 'b1',
        travelDate: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000),
      });

      const result = await write.createReview({
        attraction: PLACE,
        author: AUTHOR,
        input: reviewInput({ visitedAt: '2020-01-01' }),
        req: REQ,
      });

      const data = prisma.placeReview.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        source: 'TRAVIO_VERIFIED',
        proofMethod: 'BOOKING',
        proofRef: 'booking:b1',
        status: 'APPROVED',
      });
      // The booking decides the visit date; the body's own date is ignored.
      expect(data.visitedAt).toEqual(prisma.booking.findFirst.mock.results[0].value.travelDate ?? expect.anything());
      expect(ratings.addApprovedRating).toHaveBeenCalledWith(
        prisma,
        'p1',
        { rating: 5, verified: true },
      );
      expect(notifyAdmin).not.toHaveBeenCalled();
      expect(result.status).toBe('APPROVED');
    });

    it('enforces the 30-day cooldown from the last submission', async () => {
      prisma.placeReview.findFirst.mockResolvedValue({ createdAt: new Date() });
      await expect(
        write.createReview({ attraction: PLACE, author: AUTHOR, input: reviewInput(), req: REQ }),
      ).rejects.toMatchObject({ errorCode: 'REVIEW_COOLDOWN' });
    });

    it('rejects visits in the future and older than a year', async () => {
      await expect(
        write.createReview({
          attraction: PLACE,
          author: AUTHOR,
          input: reviewInput({ visitedAt: '2999-01-01' }),
          req: REQ,
        }),
      ).rejects.toMatchObject({ errorCode: 'VISIT_IN_FUTURE' });

      await expect(
        write.createReview({
          attraction: PLACE,
          author: AUTHOR,
          input: reviewInput({ visitedAt: '2020-01-01' }),
          req: REQ,
        }),
      ).rejects.toMatchObject({ errorCode: 'VISIT_TOO_OLD' });
    });

    it('refuses photos that were not uploaded to Cloudinary and over five photos', async () => {
      await expect(
        write.createReview({
          attraction: PLACE,
          author: AUTHOR,
          input: reviewInput({ photos: ['https://example.com/a.jpg'] }),
          req: REQ,
        }),
      ).rejects.toMatchObject({ errorCode: 'INVALID_PHOTOS' });

      const six = Array.from({ length: 6 }, (_, i) => `https://res.cloudinary.com/demo/image/upload/v${i}.jpg`);
      await expect(
        write.createReview({
          attraction: PLACE,
          author: AUTHOR,
          input: reviewInput({ photos: six }),
          req: REQ,
        }),
      ).rejects.toMatchObject({ errorCode: 'TOO_MANY_PHOTOS' });
    });

    it('translates a duplicate visit into a readable conflict', async () => {
      prisma.placeReview.create.mockRejectedValue({ code: 'P2002', meta: { target: ['attractionId', 'authorId', 'visitKey'] } });
      await expect(
        write.createReview({ attraction: PLACE, author: AUTHOR, input: reviewInput(), req: REQ }),
      ).rejects.toMatchObject({ errorCode: 'REVIEW_ALREADY_EXISTS' });
    });
  });

  describe('corrections', () => {
    const approved = {
      id: 'r1',
      attractionId: 'p1',
      authorId: 'u1',
      rating: 5,
      status: 'APPROVED',
      source: 'TRAVIO_VERIFIED',
      visitKey: '2026-11',
      proofRef: 'booking:b1',
      proofMethod: 'BOOKING',
      visitedAt: new Date('2026-11-10'),
    };

    it('archives on delete, releases the visit slot and removes the rating', async () => {
      await write.deleteOwnReview({ review: approved, author: AUTHOR });

      expect(ratings.removeApprovedRating).toHaveBeenCalledWith(
        prisma,
        'p1',
        { rating: 5, verified: true },
      );
      const data = prisma.placeReview.update.mock.calls[0][0].data;
      expect(data.status).toBe('ARCHIVED');
      expect(data.visitKey).toBe('2026-11:a:r1');
    });

    it('replaces via archive + new PENDING row, consuming the proof', async () => {
      await write.replaceOwnReview({ review: approved, author: AUTHOR, input: reviewInput() });

      const archive = prisma.placeReview.update.mock.calls[0][0].data;
      expect(archive.status).toBe('ARCHIVED');
      expect(archive.visitKey).toBe('2026-11:u:r1');
      expect(archive.proofRef).toBe('booking:b1:u:r1');

      const replacement = prisma.placeReview.create.mock.calls[0][0].data;
      expect(replacement).toMatchObject({
        status: 'PENDING',
        source: 'TRAVIO_VERIFIED',
        proofRef: null,
        visitKey: '2026-11',
      });
      expect(ratings.removeApprovedRating).toHaveBeenCalled();
      expect(ratings.addApprovedRating).not.toHaveBeenCalled();
      expect(notifyAdmin).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'PLACE_REVIEW_NEEDS_MODERATION' }),
      );
    });

    it('refuses to touch a review that is already archived', async () => {
      await expect(
        write.deleteOwnReview({ review: { ...approved, status: 'ARCHIVED' }, author: AUTHOR }),
      ).rejects.toMatchObject({ errorCode: 'REVIEW_NOT_ACTIVE' });
    });
  });

  describe('moderation', () => {
    const pending = {
      id: 'r1',
      attractionId: 'p1',
      authorId: 'u1',
      rating: 4,
      status: 'PENDING',
      source: 'TRAVIO_COMMUNITY',
    };

    it('adds the rating on the APPROVED crossing and notifies the author', async () => {
      await write.moderateReview({ review: pending, action: 'approve', adminId: 'admin1' });

      expect(ratings.addApprovedRating).toHaveBeenCalledWith(prisma, 'p1', { rating: 4, verified: false });
      expect(prisma.placeReview.update.mock.calls[0][0].data).toMatchObject({
        status: 'APPROVED',
        moderatedBy: 'admin1',
      });
      expect(enqueueNotification).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'u1', type: 'REVIEW_STATUS_UPDATE' }),
      );
    });

    it('removes the rating when an approved review is rejected', async () => {
      await write.moderateReview({
        review: { ...pending, status: 'APPROVED' },
        action: 'reject',
        reason: 'Not a visit',
      });

      expect(ratings.removeApprovedRating).toHaveBeenCalledWith(prisma, 'p1', { rating: 4, verified: false });
      expect(prisma.placeReview.update.mock.calls[0][0].data).toMatchObject({
        status: 'REJECTED',
        flagReason: 'Not a visit',
      });
    });

    it('never resurrects an archived review', async () => {
      await expect(
        write.moderateReview({ review: { ...pending, status: 'ARCHIVED' }, action: 'approve' }),
      ).rejects.toMatchObject({ errorCode: 'REVIEW_NOT_ACTIVE' });
    });

    it('moves the aggregate for imported and sample reviews like any approved review', async () => {
      const imported = {
        ...pending,
        status: 'APPROVED',
        source: 'IMPORTED',
        isSample: false,
      };
      await write.moderateReview({ review: imported, action: 'reject' });
      expect(ratings.removeApprovedRating).toHaveBeenCalledWith(prisma, 'p1', { rating: 4, verified: false });

      const sample = {
        ...pending,
        status: 'PENDING',
        source: 'IMPORTED',
        isSample: true,
      };
      await write.moderateReview({ review: sample, action: 'approve' });
      expect(ratings.addApprovedRating).toHaveBeenCalledWith(prisma, 'p1', { rating: 4, verified: false });
    });
  });

  describe('reports', () => {
    const visible = {
      id: 'r1',
      attractionId: 'p1',
      authorId: 'u1',
      rating: 5,
      status: 'APPROVED',
      source: 'TRAVIO_COMMUNITY',
    };

    it('reports only published reviews, never your own', async () => {
      await expect(
        write.submitReport({ review: { ...visible, status: 'PENDING' }, reporter: AUTHOR, reason: 'fake' }),
      ).rejects.toMatchObject({ errorCode: 'REVIEW_NOT_REPORTABLE' });

      await expect(
        write.submitReport({ review: visible, reporter: AUTHOR, reason: 'fake' }),
      ).rejects.toMatchObject({ errorCode: 'OWN_REVIEW' });
    });

    it('refuses duplicate open reports from the same person', async () => {
      prisma.placeReviewReport.findFirst.mockResolvedValue({ id: 'rep0' });
      await expect(
        write.submitReport({ review: visible, reporter: { id: 'u2' }, reason: 'fake' }),
      ).rejects.toMatchObject({ errorCode: 'REPORT_ALREADY_EXISTS' });
    });

    it('removes a review only for an upheld FAKE report', async () => {
      prisma.placeReview.findUnique.mockResolvedValue({ ...visible, status: 'APPROVED', verified: false });
      const outcome = await write.resolveReport({
        report: { id: 'rep1', reviewId: 'r1', status: 'OPEN' },
        classification: 'FAKE',
        outcome: 'UPHELD',
        adminId: 'admin1',
      });

      expect(outcome.removed).toBe(true);
      expect(ratings.removeApprovedRating).toHaveBeenCalled();
      expect(prisma.placeReview.update.mock.calls[0][0].data).toMatchObject({ status: 'REMOVED' });
    });

    it('keeps the review when a CONTESTED report is upheld', async () => {
      const outcome = await write.resolveReport({
        report: { id: 'rep2', reviewId: 'r1', status: 'OPEN' },
        classification: 'CONTESTED',
        outcome: 'UPHELD',
      });

      expect(outcome.removed).toBe(false);
      expect(ratings.removeApprovedRating).not.toHaveBeenCalled();
    });
  });
});
