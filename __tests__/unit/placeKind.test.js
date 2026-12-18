const { placeKindFor, isAttractionKind } = require('../../src/core/services/placeKind');

describe('placeKindFor', () => {
  it('classifies destination rows as city or town', () => {
    expect(placeKindFor({ name: 'Accra', category: 'City / Town', placeType: 'Major City' })).toBe('city');
    expect(placeKindFor({ name: 'Aburi', category: 'City / Town', placeType: 'Town' })).toBe('town');
    expect(placeKindFor({ name: 'Aburi', category: 'City / Town', placeType: null })).toBe('town');
  });

  it('recognises nightlife categories', () => {
    expect(placeKindFor({ name: 'Kona Grill & Lounge', category: 'Bar & Grill' })).toBe('nightlife');
    expect(placeKindFor({ name: 'Obra Spot', category: 'Bars & Clubs' })).toBe('nightlife');
    expect(placeKindFor({ name: 'Twist Lounge', category: 'Night Club' })).toBe('nightlife');
  });

  it('classifies airports as transport', () => {
    expect(placeKindFor({ name: 'Accra International Airport', category: 'Family & Recreation' })).toBe('transport');
    expect(placeKindFor({ name: 'Yendi Airport', category: 'Family & Recreation' })).toBe('transport');
  });

  it('classifies malls, retail centres and hypermarkets as shopping', () => {
    expect(placeKindFor({ name: 'Accra Mall', category: 'Family & Recreation' })).toBe('shopping');
    expect(placeKindFor({ name: 'Achimota Retail Centre', category: 'Family & Recreation' })).toBe('shopping');
    expect(placeKindFor({ name: 'Arcadia (Melcom Mall, Spintex)', category: 'Family recreation' })).toBe('shopping');
    expect(placeKindFor({ name: 'Palace Hypermarket', category: 'Heritage & History' })).toBe('shopping');
    expect(placeKindFor({ name: 'The Shop Accra', category: 'Family & Recreation' })).toBe('shopping');
  });

  it('keeps real attractions and mall-based entertainment venues as attractions', () => {
    expect(placeKindFor({ name: 'Elmina Castle', category: 'Heritage & History' })).toBe('attraction');
    expect(placeKindFor({ name: 'Kakum National Park', category: 'Nature & Wildlife' })).toBe('attraction');
    expect(placeKindFor({ name: 'Makola Market', category: 'Arts, Crafts & Culture' })).toBe('attraction');
    expect(placeKindFor({ name: 'Game It Up • Atlantic Mall', category: 'Adventure & Surf' })).toBe('attraction');
    expect(placeKindFor({ name: 'Silverbird Cinemas Accra Mall', category: 'Family & Recreation' })).toBe('attraction');
    expect(isAttractionKind('attraction')).toBe(true);
    expect(isAttractionKind('shopping')).toBe(false);
  });
});
