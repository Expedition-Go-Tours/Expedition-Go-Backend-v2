const { computeCardChips } = require('../../src/core/services/placeMoods');

describe('computeCardChips', () => {
  it('derives descriptor + highlight chips from category and description', () => {
    const chips = computeCardChips({
      category: 'Castle and museum',
      name: 'Cape Coast Castle',
      about: 'A European trading stronghold that became a major point of captivity in the transatlantic slave trade.',
    });
    expect(chips[0]).toBe('Historic site');
    expect(chips).toContain('History');
    expect(chips.length).toBeLessThanOrEqual(3);
  });

  it('recognises nature categories and description highlights', () => {
    const chips = computeCardChips({
      category: 'National park',
      name: 'Kakum National Park',
      about: 'A rainforest reserve famous for its canopy walkway.',
    });
    expect(chips[0]).toBe('Nature & wildlife');
    expect(chips).toContain('Canopy walkway');
  });

  it('caps the row at three compact chips', () => {
    const chips = computeCardChips({
      category: 'Waterfall',
      name: 'Kintampo Waterfalls',
      about: 'Waterfall views and hiking trails; rated highly by visitors.',
      avgRating: 4.9,
      tourCount: 4,
    });
    expect(chips.length).toBeLessThanOrEqual(3);
    expect(chips[0]).toBe('Waterfall');
  });

  it('returns at most a signal chip when nothing descriptive matches', () => {
    const chips = computeCardChips({
      category: 'Multi-day Tours',
      name: 'Some Operator',
      about: 'Listed in Accra under Cultural Tours and Safaris.',
    });
    expect(chips.length).toBeLessThanOrEqual(1);
  });

  it('never returns duplicate labels', () => {
    const chips = computeCardChips({
      category: 'Market',
      name: 'Makola Market',
      about: 'A busy market with local produce and trading.',
    });
    expect(new Set(chips).size).toBe(chips.length);
    expect(chips).toContain('Local market');
  });
});
