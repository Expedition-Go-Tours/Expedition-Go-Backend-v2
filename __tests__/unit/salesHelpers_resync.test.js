const {
  diffSnapshots,
  repricedCommission,
} = require('../../src/core/services/salesHelpers');

describe('diffSnapshots', () => {
  it('reports only changed fields', () => {
    expect(
      diffSnapshots(
        { customerName: 'A', amountUsd: '100.00', status: 'ACTIVE' },
        { customerName: 'B', amountUsd: '100.00', status: 'ACTIVE' },
      ),
    ).toEqual({ customerName: { before: 'A', after: 'B' } });
  });

  it('treats null and undefined as equivalent', () => {
    expect(diffSnapshots({ note: null }, { note: undefined })).toEqual({});
  });

  it('returns empty object when nothing changed', () => {
    expect(diffSnapshots({ a: 1, b: 'x' }, { a: 1, b: 'x' })).toEqual({});
  });
});

describe('repricedCommission', () => {
  it('returns null commission when no rate was set', () => {
    expect(
      repricedCommission(
        { commissionRate: null, commissionAmount: null, commissionNeedsReview: false },
        200,
      ),
    ).toEqual({
      commissionRate: null,
      commissionBaseUsd: null,
      commissionAmount: null,
      commissionNeedsReview: false,
    });
  });

  it('recomputes amount from the new base for a default (agent) rate', () => {
    expect(
      repricedCommission(
        {
          commissionRate: 0.05,
          commissionAmount: '5.00',
          commissionBaseUsd: '100.00',
          commissionSetByUid: 'default',
          commissionNeedsReview: false,
          amountUsd: '100.00',
        },
        200,
      ),
    ).toEqual({
      commissionRate: 0.05,
      commissionBaseUsd: '200.00',
      commissionAmount: '10.00',
      commissionNeedsReview: false,
    });
  });

  it('flags a manager-set commission for review when the amount changes', () => {
    expect(
      repricedCommission(
        {
          commissionRate: 0.05,
          commissionAmount: '5.00',
          commissionBaseUsd: '100.00',
          commissionSetByUid: 'mgr-1',
          commissionNeedsReview: false,
          amountUsd: '100.00',
        },
        200,
      ),
    ).toEqual({
      commissionRate: 0.05,
      commissionBaseUsd: '200.00',
      commissionAmount: '10.00',
      commissionNeedsReview: true,
    });
  });

  it('does not flag review when amount is unchanged', () => {
    expect(
      repricedCommission(
        {
          commissionRate: 0.05,
          commissionAmount: '5.00',
          commissionBaseUsd: '100.00',
          commissionSetByUid: 'mgr-1',
          commissionNeedsReview: false,
          amountUsd: '100.00',
        },
        100,
      ),
    ).toEqual({
      commissionRate: 0.05,
      commissionBaseUsd: '100.00',
      commissionAmount: '5.00',
      commissionNeedsReview: false,
    });
  });

  it('preserves an existing needsReview flag', () => {
    expect(
      repricedCommission(
        {
          commissionRate: 0.05,
          commissionAmount: '5.00',
          commissionBaseUsd: '100.00',
          commissionSetByUid: 'default',
          commissionNeedsReview: true,
          amountUsd: '100.00',
        },
        100,
      ).commissionNeedsReview,
    ).toBe(true);
  });
});
