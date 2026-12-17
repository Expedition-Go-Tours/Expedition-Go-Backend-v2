const {
  HERO_TOUR_IDS,
  COMBO_DUPLICATE_DATE_MESSAGE,
  TIERS,
  classifyCombo,
  findDuplicateComboDate,
  computeComboDiscount,
  campaignState,
  getDecemberDealsConfig,
  tourRequiresPickup,
  isExpeditionGoSupplier,
  normalizeSupplierName,
} = require('../../src/brands/ghana/decemberDeals');

const [capeCoast, accraCity, shaiHills, botiFalls] = HERO_TOUR_IDS;
const OTHER_TOUR = 'some-other-tour-id';

const items = (...tourIds) => tourIds.map((tourId) => ({ tourId }));

describe('December Deals combo rules', () => {
  it('classifies any two hero tours as Combo Deal with no extra discount', () => {
    const result = classifyCombo(items(capeCoast, accraCity));
    expect(result.ok).toBe(true);
    expect(result.tier.key).toBe('COMBO');
    expect(result.tier.name).toBe('Combo Deal');

    const discount = computeComboDiscount(result, [
      { tourId: capeCoast, afterOfferTotal: 75 },
      { tourId: accraCity, afterOfferTotal: 25 },
    ]);
    expect(discount.discount).toBe(0);
    expect(discount.shares).toEqual({ [capeCoast]: 0, [accraCity]: 0 });
  });

  it('classifies any three heroes plus one chosen tour as TravioGhana Special (1.5% off only the extra tour)', () => {
    const result = classifyCombo(items(capeCoast, accraCity, botiFalls, OTHER_TOUR));
    expect(result.ok).toBe(true);
    expect(result.tier.key).toBe('SPECIAL');
    expect(result.tier.name).toBe('TravioGhana Special');
    expect(result.extraTourId).toBe(OTHER_TOUR);

    const discount = computeComboDiscount(result, [
      { tourId: capeCoast, afterOfferTotal: 75 },
      { tourId: accraCity, afterOfferTotal: 25 },
      { tourId: botiFalls, afterOfferTotal: 65 },
      { tourId: OTHER_TOUR, afterOfferTotal: 200 },
    ]);
    expect(discount.discount).toBe(3); // 1.5% of $200
    expect(discount.shares[OTHER_TOUR]).toBe(3);
    expect(discount.shares[capeCoast]).toBe(0);
    expect(discount.shares[accraCity]).toBe(0);
    expect(discount.shares[botiFalls]).toBe(0);
  });

  it('classifies all four heroes as TravioGhana Super Sale with no discount on the four — it unlocks a 3% next-tour reward', () => {
    const result = classifyCombo(items(capeCoast, accraCity, shaiHills, botiFalls));
    expect(result.ok).toBe(true);
    expect(result.tier.key).toBe('SUPER_SALE');
    expect(result.tier.name).toBe('TravioGhana Super Sale');
    expect(result.tier.discountPct).toBe(0);
    expect(result.tier.nextTourDiscountPct).toBe(3);

    const discount = computeComboDiscount(result, [
      { tourId: capeCoast, afterOfferTotal: 74.7 },
      { tourId: accraCity, afterOfferTotal: 25.2 },
      { tourId: shaiHills, afterOfferTotal: 64.8 },
      { tourId: botiFalls, afterOfferTotal: 64.8 },
    ]);
    expect(discount.discount).toBe(0);
    expect(discount.shares).toEqual({
      [capeCoast]: 0,
      [accraCity]: 0,
      [shaiHills]: 0,
      [botiFalls]: 0,
    });
  });

  it('promotes a three-hero + fourth-hero selection to Super Sale', () => {
    const result = classifyCombo(items(capeCoast, accraCity, shaiHills, botiFalls));
    expect(result.ok).toBe(true);
    expect(result.tier.key).toBe('SUPER_SALE');
  });

  it('classifies three heroes alone as TravioGhana Special with no extra discount', () => {
    const result = classifyCombo(items(capeCoast, accraCity, shaiHills));
    expect(result.ok).toBe(true);
    expect(result.tier.key).toBe('SPECIAL');
    expect(result.tier.name).toBe('TravioGhana Special');
    expect(result.extraTourId).toBeUndefined();

    const discount = computeComboDiscount(result, [
      { tourId: capeCoast, afterOfferTotal: 74.7 },
      { tourId: accraCity, afterOfferTotal: 25.2 },
      { tourId: shaiHills, afterOfferTotal: 64.8 },
    ]);
    expect(discount.discount).toBe(0);
    expect(discount.shares).toEqual({ [capeCoast]: 0, [accraCity]: 0, [shaiHills]: 0 });
  });

  it('rejects duplicates and undefined mixes', () => {
    expect(classifyCombo(items(capeCoast, capeCoast)).ok).toBe(false);
    expect(classifyCombo(items(capeCoast, accraCity, OTHER_TOUR)).ok).toBe(false);
    expect(classifyCombo(items(capeCoast)).ok).toBe(false);
    expect(classifyCombo(items(capeCoast, accraCity, shaiHills, botiFalls, OTHER_TOUR)).ok).toBe(false);
  });

  it('recognises only Expedition-Go Tours as the discount-eligible supplier', () => {
    expect(normalizeSupplierName('Expedition-Go Tours Limited')).toBe('expedition go tours ltd');
    expect(isExpeditionGoSupplier('Expedition-Go Tours LTD')).toBe(true);
    expect(isExpeditionGoSupplier('Expedition Go Tours Limited')).toBe(true);
    expect(isExpeditionGoSupplier('  expedition-go   tours LTD  ')).toBe(true);
    expect(isExpeditionGoSupplier({ supplier: { name: 'Expedition-Go Tours Ltd' } })).toBe(true);
    expect(isExpeditionGoSupplier({ supplierName: 'Expedition-Go Tours LTD' })).toBe(true);
    expect(isExpeditionGoSupplier('Kadelo Travels')).toBe(false);
    expect(isExpeditionGoSupplier('Expedition-Go Tours Ltd Ghana')).toBe(false);
    expect(isExpeditionGoSupplier('')).toBe(false);
    expect(isExpeditionGoSupplier(null)).toBe(false);
  });

  it('defensively skips the Special 1.5% discount for a non-Expedition-Go fourth tour', () => {
    const result = classifyCombo(items(capeCoast, accraCity, botiFalls, OTHER_TOUR));
    const discount = computeComboDiscount(result, [
      { tourId: capeCoast, afterOfferTotal: 75, expeditionGo: true },
      { tourId: accraCity, afterOfferTotal: 25, expeditionGo: true },
      { tourId: botiFalls, afterOfferTotal: 65, expeditionGo: true },
      { tourId: OTHER_TOUR, afterOfferTotal: 200, expeditionGo: false },
    ]);
    expect(discount.discount).toBe(0);
    expect(discount.shares[OTHER_TOUR]).toBe(0);
  });

  it('detects duplicate travel dates across combo items', () => {
    expect(COMBO_DUPLICATE_DATE_MESSAGE).toMatch(/different date/i);
    expect(findDuplicateComboDate([
      { tourId: capeCoast, travelDate: '2026-12-20' },
      { tourId: accraCity, travelDate: '2026-12-21' },
    ])).toBeNull();
    expect(findDuplicateComboDate([
      { tourId: capeCoast, travelDate: '2026-12-20T00:00:00.000Z' },
      { tourId: accraCity, travelDate: '2026-12-20' },
    ])).toBe('2026-12-20');
    expect(findDuplicateComboDate([
      { tourId: capeCoast, travelDate: '2026-12-20' },
      { tourId: accraCity, travelDate: '2026-12-21' },
      { tourId: shaiHills, travelDate: '2026-12-20' },
    ])).toBe('2026-12-20');
  });

  it('uses the confirmed campaign window ending 10 January 2027', () => {
    expect(campaignState(new Date('2026-12-16T12:00:00Z')).active).toBe(true);
    expect(campaignState(new Date('2027-01-10T23:59:00Z')).active).toBe(true);
    expect(campaignState(new Date('2027-01-11T00:00:01Z')).active).toBe(false);
    const config = getDecemberDealsConfig(new Date('2026-12-16T12:00:00Z'));
    expect(config.heroTourIds).toEqual(HERO_TOUR_IDS);
    expect(config.tiers.map((tier) => tier.name)).toEqual([
      TIERS.COMBO.name,
      TIERS.SPECIAL.name,
      TIERS.SUPER_SALE.name,
    ]);
    expect(config.pickupForWholeCombo).toBe(true);
  });

  it('detects pickup-enabled tours vs meeting-point tours', () => {
    expect(tourRequiresPickup({ bookingAndTickets: { pickupProvided: true, pickupType: 'area' } })).toBe(true);
    expect(tourRequiresPickup({ bookingAndTickets: { pickupAvailable: true } })).toBe(true);
    expect(tourRequiresPickup({ bookingAndTickets: { meetingMode: 'pickup' } })).toBe(true);
    expect(tourRequiresPickup({ bookingAndTickets: { meetingMode: 'meeting_point', pickupProvided: true } })).toBe(false);
    expect(tourRequiresPickup({ bookingAndTickets: { meetingMode: 'none' } })).toBe(false);
    expect(tourRequiresPickup({ bookingAndTickets: JSON.stringify({ pickupProvided: true }) })).toBe(true);
  });
});
