jest.mock('../../src/core/services/prismaClient', () => ({
  user: { findUnique: jest.fn(), update: jest.fn(), create: jest.fn(), delete: jest.fn() },
  tour: { findUnique: jest.fn(), findMany: jest.fn(), findFirst: jest.fn() },
  wishlistItem: { findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn(), delete: jest.fn(), deleteMany: jest.fn() },
  restaurantWishlistItem: { findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn(), deleteMany: jest.fn() },
  restaurantVenue: { findFirst: jest.fn() },
  placeWishlistItem: { findMany: jest.fn(), findUnique: jest.fn(), upsert: jest.fn(), deleteMany: jest.fn() },
  attraction: { findFirst: jest.fn() },
  media: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
}));

jest.mock('../../src/core/services/cloudinaryHelper', () => ({ deleteCloudinaryImage: jest.fn(), isValidCloudinaryUrl: jest.fn((url) => typeof url === 'string' && url.startsWith('https://res.cloudinary.com/')) }));
jest.mock('../../src/core/services/auditLogger', () => ({ logActivity: jest.fn() }));
jest.mock('../../src/core/services/imageOptimizer', () => ({ cloudinaryUrl: jest.fn((url, size) => `https://cdn.example.com/${size}/${url}`) }));
jest.mock('../../middleware/authMiddleware', () => ({ invalidateUserCache: jest.fn() }));
const prisma = require('../../src/core/services/prismaClient');
const { deleteCloudinaryImage } = require('../../src/core/services/cloudinaryHelper');
const { logActivity } = require('../../src/core/services/auditLogger');
const { cloudinaryUrl } = require('../../src/core/services/imageOptimizer');
const controller = require('../../src/core/domain/userController');

describe('userController', () => {
  let req, res, next;

  const mockUser = {
    id: 'u-1',
    name: 'John Doe',
    email: 'john@test.com',
    photoURL: 'photo.jpg',
    phone: '+1234567890',
    language: 'en',
    timezone: 'UTC',
    roles: ['customer'],
    wishlist: [],
    likes: [],
    active: true,
    logoUrl: null,
    lastLoginAt: new Date(),
    createdAt: new Date(),
  };

  // A venue row as the wishlist read path loads it: every scalar field
  // toPublicVenue() reads, plus the listings/offers includes.
  const mockVenueRow = (over = {}) => ({
    id: 'v1',
    slug: 'vixies',
    name: "Vixie's Delicacies",
    status: 'ACTIVE',
    city: 'Accra',
    region: 'Greater Accra',
    country: 'Ghana',
    neighbourhood: 'Dzorwulu',
    addressLine: '2 Odotei Tsui Avenue',
    latitude: 5.5,
    longitude: -0.2,
    cuisines: ['ghanaian'],
    dietary: [],
    priceBand: 2,
    amenities: [],
    hours: null,
    timezone: 'Africa/Accra',
    phone: null,
    website: null,
    photos: ['a.jpg'],
    coverPhoto: 'a.jpg',
    averageRating: 4.6,
    reviewCount: 21,
    recentRating: 4.8,
    recentReviewCount: 5,
    highDemand: true,
    externalSource: null,
    externalRating: null,
    externalReviewCount: 0,
    verifiedReviewCount: 3,
    distribution: null,
    rankInCity: 1,
    cityVenueCount: 12,
    listings: [{ isFeatured: true, displayOrder: 1 }],
    offers: [],
    ...over,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    req = { query: {}, params: {}, body: {}, user: { id: 'u-1', ...mockUser }, file: null };
    res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    next = jest.fn();

    prisma.user.findUnique.mockResolvedValue(mockUser);
    prisma.user.update.mockResolvedValue(mockUser);
    prisma.user.create.mockResolvedValue(mockUser);
    prisma.user.delete.mockResolvedValue(mockUser);
    prisma.restaurantWishlistItem.findMany.mockResolvedValue([]);
    prisma.placeWishlistItem.findMany.mockResolvedValue([]);
    deleteCloudinaryImage.mockResolvedValue();
    logActivity.mockResolvedValue();
    cloudinaryUrl.mockImplementation((url, size) => `https://cdn.example.com/${size}/${url}`);
  });

  // ============================
  // getMe
  // ============================
  describe('getMe', () => {
    it('returns optimized user', async () => {
      await controller.getMe(req, res, next);
      expect(res.status).toHaveBeenCalledWith(200);
      const body = res.json.mock.calls[0][0];
      expect(body.data.user.photoURL).toBe('photo.jpg');
    });

    it('returns 404 when no user', async () => {
      req.user = null;
      await controller.getMe(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
    });

    it('handles null photoURL', async () => {
      req.user = { ...mockUser, photoURL: null };
      await controller.getMe(req, res, next);
      const body = res.json.mock.calls[0][0];
      expect(body.data.user.photoURL).toBeNull();
    });
  });

  // ============================
  // updateMe
  // ============================
  describe('updateMe', () => {
    it('returns 400 when trying to update email', async () => {
      req.body = { email: 'new@email.com' };
      await controller.updateMe(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    });

    it('returns existing user when no updates provided', async () => {
      await controller.updateMe(req, res, next);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ data: { user: expect.any(Object) } })
      );
    });

    it('updates text fields', async () => {
      const updated = { ...mockUser, name: 'Jane', phone: '+1111111111' };
      prisma.user.update.mockResolvedValue(updated);
      req.body = { name: 'Jane', phone: '+1111111111', language: 'fr', timezone: 'Europe/Paris', logoUrl: '/logo.png' };

      await controller.updateMe(req, res, next);

      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ name: 'Jane', phone: '+1111111111', language: 'fr', timezone: 'Europe/Paris', logoUrl: '/logo.png' }),
        })
      );
      expect(logActivity).toHaveBeenCalledWith(expect.objectContaining({ action: 'user.profile_updated' }));
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('handles file upload and deletes old photo', async () => {
      req.file = { path: 'https://res.cloudinary.com/dfpagrtoy/image/upload/v12345/user-photos/new-photo.jpg' };

      await controller.updateMe(req, res, next);

      expect(deleteCloudinaryImage).toHaveBeenCalledWith('photo.jpg', 3, { userId: 'u-1' });
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ photoURL: 'https://res.cloudinary.com/dfpagrtoy/image/upload/v12345/user-photos/new-photo.jpg' }) })
      );
    });

    it('skips deleteCloudinaryImage when no existing photo', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...mockUser, photoURL: null });
      req.file = { path: 'https://res.cloudinary.com/dfpagrtoy/image/upload/v12345/user-photos/new-photo.jpg' };

      await controller.updateMe(req, res, next);

      expect(deleteCloudinaryImage).not.toHaveBeenCalled();
    });
  });

  // ============================
  // deleteMe
  // ============================
  describe('deleteMe', () => {
    it('soft-deletes user and returns 204', async () => {
      await controller.deleteMe(req, res, next);
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'u-1' }, data: { active: false } })
      );
      expect(logActivity).toHaveBeenCalledWith(expect.objectContaining({ action: 'user.account_deleted' }));
      expect(res.status).toHaveBeenCalledWith(204);
    });
  });

  // ============================
  // deleteUser (admin)
  // ============================
  describe('deleteUser', () => {
    it('deletes user by id and returns 204', async () => {
      req.params = { id: 'u-2' };
      await controller.deleteUser(req, res, next);
      expect(prisma.user.delete).toHaveBeenCalledWith({ where: { id: 'u-2' } });
      expect(logActivity).toHaveBeenCalledWith(expect.objectContaining({ action: 'user.deleted_by_admin' }));
      expect(res.status).toHaveBeenCalledWith(204);
    });

    it('returns 404 when user not found', async () => {
      req.params = { id: 'nonexistent' };
      prisma.user.delete.mockRejectedValue(new Error('Not found'));
      await controller.deleteUser(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
    });

    it('refuses to hard-delete a supplier account', async () => {
      req.params = { id: 'supplier-user' };
      prisma.user.findUnique.mockResolvedValue({
        ...mockUser,
        id: 'supplier-user',
        supplierProfile: { id: 'sp-1', status: 'ACTIVE' },
      });
      await controller.deleteUser(req, res, next);
      expect(prisma.user.delete).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
    });
  });

  // ============================
  // getWishlist
  // ============================
  describe('getWishlist', () => {
    it('returns wishlisted tours with real addedAt dates', async () => {
      const added1 = new Date('2026-01-02T10:00:00Z');
      const added2 = new Date('2026-01-01T10:00:00Z');
      const mockItems = [
        { id: 'wi1', addedAt: added1, tour: { id: 't1', title: 'Tour A', slug: 'tour-a', status: 'ACTIVE', coverPhoto: 'a.jpg', city: 'Accra', country: 'Ghana', averageRating: 4.5, reviewCount: 10, totalBookings: 50, schedulesAndPricing: {}, productContent: {}, bookingAndTickets: {}, supplier: { id: 's1', name: 'Supplier 1', photoURL: 's.jpg' } } },
        { id: 'wi2', addedAt: added2, tour: { id: 't2', title: 'Tour B', slug: 'tour-b', status: 'ACTIVE', coverPhoto: 'b.jpg', city: 'Kumasi', country: 'Ghana', averageRating: 4.0, reviewCount: 5, totalBookings: 20, schedulesAndPricing: {}, productContent: {}, bookingAndTickets: {}, supplier: { id: 's2', name: 'Supplier 2', photoURL: null } } },
      ];
      prisma.wishlistItem.findMany.mockResolvedValue(mockItems);

      await controller.getWishlist(req, res, next);

      expect(prisma.wishlistItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ userId: 'u-1', tour: { status: { not: 'DRAFT' } } }),
          orderBy: { addedAt: 'desc' },
        })
      );
      expect(res.status).toHaveBeenCalledWith(200);
      const body = res.json.mock.calls[0][0];
      expect(body.results).toBe(2);
      expect(body.data.tours[0]).toEqual(expect.objectContaining({ id: 't1', addedAt: added1 }));
      expect(body.data.tours[1]).toEqual(expect.objectContaining({ id: 't2', addedAt: added2 }));
      expect(body.data.restaurants).toEqual([]);
      expect(body.data.places).toEqual([]);
    });

    it('returns saved restaurants shaped like venue rows, newest first', async () => {
      const addedAt = new Date('2026-01-02T10:00:00Z');
      prisma.wishlistItem.findMany.mockResolvedValue([]);
      prisma.restaurantWishlistItem.findMany.mockResolvedValue([
        { id: 'rwi1', addedAt, venue: mockVenueRow() },
      ]);

      await controller.getWishlist(req, res, next);

      expect(prisma.restaurantWishlistItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'u-1', venue: expect.objectContaining({ status: 'ACTIVE' }) },
          orderBy: { addedAt: 'desc' },
        })
      );
      const body = res.json.mock.calls[0][0];
      expect(body.results).toBe(1);
      expect(body.data.restaurants[0]).toEqual(expect.objectContaining({
        id: 'v1',
        slug: 'vixies',
        name: "Vixie's Delicacies",
        highDemand: true,
        addedAt,
      }));
    });

    it('counts tours and restaurants together in results', async () => {
      prisma.wishlistItem.findMany.mockResolvedValue([
        { id: 'wi1', addedAt: new Date(), tour: { id: 't1', title: 'Tour A', slug: 'tour-a', status: 'ACTIVE', coverPhoto: 'a.jpg', city: 'Accra', country: 'Ghana', averageRating: 4.5, reviewCount: 10, totalBookings: 50, schedulesAndPricing: {}, productContent: {}, bookingAndTickets: {}, supplier: null } },
      ]);
      prisma.restaurantWishlistItem.findMany.mockResolvedValue([
        { id: 'rwi1', addedAt: new Date(), venue: mockVenueRow() },
      ]);

      await controller.getWishlist(req, res, next);

      const body = res.json.mock.calls[0][0];
      expect(body.results).toBe(2);
      expect(body.data.tours).toHaveLength(1);
      expect(body.data.restaurants).toHaveLength(1);
    });

    it('drops saved restaurants whose venue is missing', async () => {
      prisma.wishlistItem.findMany.mockResolvedValue([]);
      prisma.restaurantWishlistItem.findMany.mockResolvedValue([
        { id: 'rwi1', addedAt: new Date(), venue: null },
      ]);

      await controller.getWishlist(req, res, next);

      const body = res.json.mock.calls[0][0];
      expect(body.data.restaurants).toEqual([]);
    });

    it('returns empty array when wishlist is empty', async () => {
      prisma.wishlistItem.findMany.mockResolvedValue([]);

      await controller.getWishlist(req, res, next);

      expect(res.json).toHaveBeenCalledWith({
        status: 'success',
        results: 0,
        data: { tours: [], restaurants: [], places: [] }
      });
    });

    it('returns saved places shaped like place cards', async () => {
      const addedAt = new Date('2026-01-02T10:00:00Z');
      prisma.wishlistItem.findMany.mockResolvedValue([]);
      prisma.placeWishlistItem.findMany.mockResolvedValue([
        {
          id: 'pwi1',
          addedAt,
          place: {
            id: 'p1',
            name: 'Cape Coast Castle',
            slug: 'cape-coast-castle',
            town: 'Cape Coast',
            region: 'Central',
            category: 'Heritage & History',
            placeType: 'Attraction',
            about: 'A UNESCO-listed castle.',
            heroImage: 'https://cdn.example.com/castle.jpg',
            latitude: 5.1,
            longitude: -1.2,
            tourCount: 2,
            avgRating: 4.9,
            startingPrice: 110,
          },
        },
      ]);

      await controller.getWishlist(req, res, next);

      const body = res.json.mock.calls[0][0];
      expect(body.results).toBe(1);
      expect(body.data.places[0]).toEqual(expect.objectContaining({
        id: 'p1',
        slug: 'cape-coast-castle',
        addedAt,
      }));
    });

    it('drops wishlist items whose tour is missing', async () => {
      prisma.wishlistItem.findMany.mockResolvedValue([
        { id: 'wi1', addedAt: new Date(), tour: null },
      ]);

      await controller.getWishlist(req, res, next);

      const body = res.json.mock.calls[0][0];
      expect(body.data.tours).toEqual([]);
      expect(body.results).toBe(0);
    });
  });

  // ============================
  // restaurant wishlist
  // ============================
  describe('addRestaurantWishlist', () => {
    it('adds a live venue to the wishlist', async () => {
      req.params = { venueId: 'v1' };
      prisma.restaurantVenue.findFirst.mockResolvedValue({ id: 'v1' });
      prisma.restaurantWishlistItem.findUnique.mockResolvedValue(null);
      prisma.restaurantWishlistItem.create.mockResolvedValue({ id: 'rwi1' });

      await controller.addRestaurantWishlist(req, res, next);

      expect(prisma.restaurantVenue.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'v1', status: 'ACTIVE' }),
        })
      );
      expect(prisma.restaurantWishlistItem.create).toHaveBeenCalledWith({
        data: { userId: 'u-1', venueId: 'v1' },
      });
      expect(logActivity).toHaveBeenCalledWith(expect.objectContaining({
        action: 'user.restaurant_wishlist_added',
        metadata: { venueId: 'v1' },
      }));
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        status: 'success',
        data: { isWishlisted: true },
      });
    });

    it('404s when no live venue matches', async () => {
      req.params = { venueId: 'gone' };
      prisma.restaurantVenue.findFirst.mockResolvedValue(null);

      await controller.addRestaurantWishlist(req, res, next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
      expect(prisma.restaurantWishlistItem.create).not.toHaveBeenCalled();
    });

    it('is idempotent when the venue is already saved', async () => {
      req.params = { venueId: 'v1' };
      prisma.restaurantVenue.findFirst.mockResolvedValue({ id: 'v1' });
      prisma.restaurantWishlistItem.findUnique.mockResolvedValue({ id: 'rwi1' });

      await controller.addRestaurantWishlist(req, res, next);

      expect(prisma.restaurantWishlistItem.create).not.toHaveBeenCalled();
      expect(logActivity).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({
        status: 'success',
        data: { isWishlisted: true },
      });
    });
  });

  describe('removeRestaurantWishlist', () => {
    it('removes a saved venue and logs it', async () => {
      req.params = { venueId: 'v1' };
      prisma.restaurantWishlistItem.deleteMany.mockResolvedValue({ count: 1 });

      await controller.removeRestaurantWishlist(req, res, next);

      expect(prisma.restaurantWishlistItem.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'u-1', venueId: 'v1' },
      });
      expect(logActivity).toHaveBeenCalledWith(expect.objectContaining({
        action: 'user.restaurant_wishlist_removed',
        metadata: { venueId: 'v1' },
      }));
      expect(res.json).toHaveBeenCalledWith({
        status: 'success',
        data: { isWishlisted: false },
      });
    });

    it('succeeds without logging when the item is already gone', async () => {
      req.params = { venueId: 'v1' };
      prisma.restaurantWishlistItem.deleteMany.mockResolvedValue({ count: 0 });

      await controller.removeRestaurantWishlist(req, res, next);

      expect(logActivity).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        status: 'success',
        data: { isWishlisted: false },
      });
    });
  });

  // ============================
  // toggleWishlist
  // ============================
  describe('toggleWishlist', () => {
    beforeEach(() => {
      prisma.tour.findFirst.mockResolvedValue({ id: 't1' });
    });

    it('adds tour to wishlist when not present', async () => {
      req.params = { tourId: 't1' };
      prisma.wishlistItem.findUnique.mockResolvedValue(null);
      prisma.wishlistItem.create.mockResolvedValue({ id: 'wi1' });

      await controller.toggleWishlist(req, res, next);

      expect(prisma.tour.findFirst).toHaveBeenCalledWith({
        where: { id: 't1', status: { not: 'DRAFT' } },
        select: { id: true },
      });
      expect(prisma.wishlistItem.create).toHaveBeenCalledWith({
        data: { userId: 'u-1', tourId: 't1' },
      });
      expect(logActivity).toHaveBeenCalledWith(expect.objectContaining({ action: 'user.wishlist_added' }));
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: { isWishlisted: true } });
    });

    it('removes tour from wishlist when present', async () => {
      req.params = { tourId: 't1' };
      prisma.wishlistItem.findUnique.mockResolvedValue({ id: 'wi1' });
      prisma.wishlistItem.delete.mockResolvedValue({ id: 'wi1' });

      await controller.toggleWishlist(req, res, next);

      expect(prisma.wishlistItem.delete).toHaveBeenCalledWith({ where: { id: 'wi1' } });
      expect(prisma.wishlistItem.create).not.toHaveBeenCalled();
      expect(logActivity).toHaveBeenCalledWith(expect.objectContaining({ action: 'user.wishlist_removed' }));
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: { isWishlisted: false } });
    });

    it('returns 404 when tour not found or DRAFT', async () => {
      req.params = { tourId: 'nonexistent' };
      prisma.tour.findFirst.mockResolvedValue(null);
      await controller.toggleWishlist(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404, message: 'Tour not found' }));
    });
  });

  // ============================
  // addWishlist
  // ============================
  describe('addWishlist', () => {
    it('creates a wishlist item idempotently', async () => {
      req.params = { tourId: 't1' };
      prisma.tour.findFirst.mockResolvedValue({ id: 't1' });
      prisma.wishlistItem.findUnique.mockResolvedValue({ id: 'wi1' });

      await controller.addWishlist(req, res, next);

      expect(prisma.tour.findFirst).toHaveBeenCalledWith({
        where: { id: 't1', status: { not: 'DRAFT' } },
        select: { id: true },
      });
      expect(prisma.wishlistItem.create).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: { isWishlisted: true } });
    });

    it('creates when not already wishlisted', async () => {
      req.params = { tourId: 't1' };
      prisma.tour.findFirst.mockResolvedValue({ id: 't1' });
      prisma.wishlistItem.findUnique.mockResolvedValue(null);
      prisma.wishlistItem.create.mockResolvedValue({ id: 'wi1' });

      await controller.addWishlist(req, res, next);

      expect(prisma.wishlistItem.create).toHaveBeenCalledWith({
        data: { userId: 'u-1', tourId: 't1' },
      });
      expect(logActivity).toHaveBeenCalledWith(expect.objectContaining({ action: 'user.wishlist_added' }));
    });

    it('returns 404 when tour is DRAFT or missing', async () => {
      req.params = { tourId: 'draft-1' };
      prisma.tour.findFirst.mockResolvedValue(null);
      await controller.addWishlist(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
    });
  });

  // ============================
  // removeWishlist
  // ============================
  describe('removeWishlist', () => {
    it('deletes the wishlist item', async () => {
      req.params = { tourId: 't1' };
      prisma.wishlistItem.deleteMany.mockResolvedValue({ count: 1 });

      await controller.removeWishlist(req, res, next);

      expect(prisma.wishlistItem.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'u-1', tourId: 't1' },
      });
      expect(logActivity).toHaveBeenCalledWith(expect.objectContaining({ action: 'user.wishlist_removed' }));
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: { isWishlisted: false } });
    });

    it('stays idempotent and does not log when nothing was removed', async () => {
      req.params = { tourId: 't1' };
      prisma.wishlistItem.deleteMany.mockResolvedValue({ count: 0 });

      await controller.removeWishlist(req, res, next);

      expect(logActivity).not.toHaveBeenCalled();
    });
  });

  // ============================
  // toggleLike
  // ============================
  describe('toggleLike', () => {
    it('adds like to tour', async () => {
      req.params = { tourId: 't1' };
      prisma.user.findUnique.mockResolvedValue({ ...mockUser, likes: [] });
      prisma.user.update.mockResolvedValue({ ...mockUser, likes: ['t1'] });

      await controller.toggleLike(req, res, next);

      expect(logActivity).toHaveBeenCalledWith(expect.objectContaining({ action: 'user.like_added' }));
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('removes like from tour', async () => {
      req.params = { tourId: 't1' };
      prisma.user.findUnique.mockResolvedValue({ ...mockUser, likes: ['t1'] });
      prisma.user.update.mockResolvedValue({ ...mockUser, likes: [] });

      await controller.toggleLike(req, res, next);

      expect(logActivity).toHaveBeenCalledWith(expect.objectContaining({ action: 'user.like_removed' }));
    });

    it('returns 404 when user not found', async () => {
      req.params = { tourId: 't1' };
      prisma.user.findUnique.mockResolvedValue(null);
      await controller.toggleLike(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
    });
  });

  // ============================
  // createMe
  // ============================
  describe('createMe', () => {
    it('returns the authenticated user', async () => {
      await controller.createMe(req, res, next);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'success',
          data: { user: expect.objectContaining({ id: 'u-1' }) },
        })
      );
    });
  });

  // ============================
  // syncMe
  // ============================
  describe('syncMe', () => {
    it('updates lastLoginAt and returns user', async () => {
      await controller.syncMe(req, res, next);

      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'u-1' },
          data: { lastLoginAt: expect.any(Date) },
        })
      );
      expect(logActivity).toHaveBeenCalledWith(expect.objectContaining({ action: 'user.synced' }));
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });
});
