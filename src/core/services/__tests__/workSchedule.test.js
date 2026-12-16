const {
  DAY_KEYS,
  evaluateWorkSchedule,
  normalizeDays,
  serializeWorkSchedule,
  validateScheduleInput,
} = require('../workSchedule');

// Helper: build a Date that is the given local wall-clock time in Accra (UTC+0).
function accra(iso) {
  return new Date(`${iso}Z`);
}

function schedule(days, overrides = {}) {
  const full = Object.fromEntries(DAY_KEYS.map((key) => [key, []]));
  return {
    agentUid: 'agent-1',
    enabled: true,
    timezone: 'Africa/Accra',
    days: { ...full, ...days },
    ...overrides,
  };
}

describe('workSchedule validation', () => {
  it('accepts a split-shift schedule', () => {
    const { value, errors } = validateScheduleInput({
      enabled: true,
      timezone: 'Africa/Accra',
      days: {
        tue: [
          { start: '04:30', end: '08:00' },
          { start: '16:30', end: '22:00' },
        ],
      },
    });
    expect(errors).toEqual([]);
    expect(value.days.tue).toHaveLength(2);
    expect(value.days.mon).toEqual([]);
  });

  it('rejects invalid times, reversed ranges, overlaps and bad timezones', () => {
    expect(
      validateScheduleInput({ days: { mon: [{ start: '9:00', end: '17:00' }] } }).errors[0],
    ).toMatch(/invalid time/i);
    expect(
      validateScheduleInput({ days: { mon: [{ start: '17:00', end: '08:00' }] } }).errors[0],
    ).toMatch(/after the start/i);
    expect(
      validateScheduleInput({
        days: {
          mon: [
            { start: '08:00', end: '12:00' },
            { start: '11:00', end: '15:00' },
          ],
        },
      }).errors[0],
    ).toMatch(/overlap/i);
    expect(validateScheduleInput({ timezone: 'Mars/Olympus' }).errors[0]).toMatch(/timezone/i);
  });

  it('normalizes bad stored ranges away', () => {
    const days = normalizeDays({
      mon: [
        { start: '17:00', end: '08:00' },
        { start: '08:00', end: '12:00' },
        { start: 'bad', end: '12:00' },
      ],
    });
    expect(days.mon).toEqual([{ start: '08:00', end: '12:00' }]);
    expect(days.tue).toEqual([]);
  });
});

describe('evaluateWorkSchedule', () => {
  it('imposes no restriction without a schedule or when disabled', () => {
    expect(evaluateWorkSchedule(null, accra('2026-12-16T10:00:00'))).toMatchObject({
      restricted: false,
      withinHours: true,
      reason: null,
    });
    expect(
      evaluateWorkSchedule(schedule({ mon: [{ start: '09:00', end: '17:00' }] }, { enabled: false }), accra('2026-12-14T23:00:00')),
    ).toMatchObject({ restricted: false, withinHours: true });
  });

  it('is inside hours at the start, outside at the end (end exclusive)', () => {
    const row = schedule({ mon: [{ start: '15:15', end: '21:30' }] });
    expect(evaluateWorkSchedule(row, accra('2026-12-14T15:15:00'))).toMatchObject({
      restricted: true,
      withinHours: true,
      dayKey: 'mon',
    });
    expect(evaluateWorkSchedule(row, accra('2026-12-14T21:30:00'))).toMatchObject({
      withinHours: false,
    });
    expect(evaluateWorkSchedule(row, accra('2026-12-14T21:29:00')).withinHours).toBe(true);
  });

  it('treats a day off as outside hours with a clear reason', () => {
    const row = schedule({ mon: [{ start: '08:00', end: '17:00' }] });
    const result = evaluateWorkSchedule(row, accra('2026-12-15T10:00:00'));
    expect(result.withinHours).toBe(false);
    expect(result.reason).toContain('Tuesday is a day off');
    expect(result.reason).toContain('Africa/Accra');
  });

  it('supports split shifts and flags the gap between them', () => {
    const row = schedule({
      tue: [
        { start: '04:30', end: '08:00' },
        { start: '16:30', end: '22:00' },
      ],
    });
    expect(evaluateWorkSchedule(row, accra('2026-12-15T05:00:00')).withinHours).toBe(true);
    expect(evaluateWorkSchedule(row, accra('2026-12-15T18:00:00')).withinHours).toBe(true);
    const gap = evaluateWorkSchedule(row, accra('2026-12-15T12:00:00'));
    expect(gap.withinHours).toBe(false);
    expect(gap.reason).toContain('04:30–08:00, 16:30–22:00');
  });

  it('evaluates in the schedule timezone', () => {
    const row = schedule({ mon: [{ start: '09:00', end: '17:00' }] }, { timezone: 'Africa/Accra' });
    // 08:30 UTC is 08:30 in Accra (outside); a UTC-day boundary must not shift the weekday.
    expect(evaluateWorkSchedule(row, accra('2026-12-14T08:30:00')).withinHours).toBe(false);
    expect(evaluateWorkSchedule(row, accra('2026-12-14T09:00:00')).withinHours).toBe(true);
    // Sunday 23:30 UTC is still Sunday in Accra (day off).
    expect(evaluateWorkSchedule(row, accra('2026-12-13T23:30:00')).dayKey).toBe('sun');
  });

  it('serializes the default when there is no row', () => {
    const out = serializeWorkSchedule('agent-2', null);
    expect(out).toMatchObject({
      agentUid: 'agent-2',
      enabled: false,
      timezone: 'Africa/Accra',
      configured: false,
    });
    expect(out.current.restricted).toBe(false);
    expect(Object.keys(out.days)).toEqual(DAY_KEYS);
  });
});
