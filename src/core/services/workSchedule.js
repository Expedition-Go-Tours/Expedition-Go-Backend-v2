/**
 * Agent working hours.
 *
 * Each agent has a weekly schedule in a chosen IANA timezone. Every weekday can
 * have zero (day off) or more time ranges, so split shifts such as
 * 04:30–08:00 and 16:30–22:00 are first-class.
 *
 * A schedule that is missing or disabled imposes no restriction. When enabled,
 * a sale recorded outside the current day's ranges is still accepted but must
 * be approved by a manager before its commission becomes payable.
 */

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_LABELS = {
  sun: 'Sunday',
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
};
const WEEKDAY_TO_KEY = {
  Sun: 'sun',
  Mon: 'mon',
  Tue: 'tue',
  Wed: 'wed',
  Thu: 'thu',
  Fri: 'fri',
  Sat: 'sat',
};
const DEFAULT_TIMEZONE = 'Africa/Accra';
const MAX_RANGES_PER_DAY = 4;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

function emptyDays() {
  return Object.fromEntries(DAY_KEYS.map((key) => [key, []]));
}

function toMinutes(value) {
  const [hours, minutes] = String(value).split(':').map(Number);
  return hours * 60 + minutes;
}

/** Defensive coercion of stored JSON into the canonical schedule shape. */
function normalizeDays(raw) {
  const days = emptyDays();
  if (!raw || typeof raw !== 'object') return days;
  for (const key of DAY_KEYS) {
    const list = Array.isArray(raw[key]) ? raw[key] : [];
    days[key] = list
      .filter(
        (range) =>
          range &&
          typeof range === 'object' &&
          TIME_PATTERN.test(String(range.start || '')) &&
          TIME_PATTERN.test(String(range.end || '')) &&
          toMinutes(range.start) < toMinutes(range.end),
      )
      .map((range) => ({ start: String(range.start), end: String(range.end) }))
      .sort((a, b) => toMinutes(a.start) - toMinutes(b.start))
      .slice(0, MAX_RANGES_PER_DAY);
  }
  return days;
}

function isValidTimezone(timezone) {
  if (typeof timezone !== 'string' || !timezone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate a PUT body. Returns the canonical value and a list of human
 * readable errors (empty when valid).
 */
function validateScheduleInput(input) {
  const errors = [];
  const body = input && typeof input === 'object' ? input : {};

  let enabled = false;
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') errors.push('enabled must be true or false');
    else enabled = body.enabled;
  }

  let timezone = DEFAULT_TIMEZONE;
  if (body.timezone !== undefined) {
    if (!isValidTimezone(body.timezone)) errors.push('Choose a valid timezone (for example Africa/Accra)');
    else timezone = String(body.timezone).trim();
  }

  const days = emptyDays();
  const rawDays = body.days;
  if (rawDays !== undefined && rawDays !== null) {
    if (typeof rawDays !== 'object' || Array.isArray(rawDays)) {
      errors.push('days must be an object keyed by weekday');
    } else {
      for (const key of DAY_KEYS) {
        const list = rawDays[key];
        if (list === undefined || list === null) continue;
        if (!Array.isArray(list)) {
          errors.push(`${DAY_LABELS[key]} must be a list of time ranges`);
          continue;
        }
        if (list.length > MAX_RANGES_PER_DAY) {
          errors.push(`${DAY_LABELS[key]} can have at most ${MAX_RANGES_PER_DAY} shifts`);
          continue;
        }
        const parsed = [];
        for (const range of list) {
          const start = range && typeof range === 'object' ? String(range.start || '') : '';
          const end = range && typeof range === 'object' ? String(range.end || '') : '';
          if (!TIME_PATTERN.test(start) || !TIME_PATTERN.test(end)) {
            errors.push(`${DAY_LABELS[key]} has an invalid time (use HH:mm, 24-hour)`);
            continue;
          }
          if (toMinutes(start) >= toMinutes(end)) {
            errors.push(`${DAY_LABELS[key]} end time must be after the start time`);
            continue;
          }
          parsed.push({ start, end });
        }
        parsed.sort((a, b) => toMinutes(a.start) - toMinutes(b.start));
        for (let index = 1; index < parsed.length; index += 1) {
          if (toMinutes(parsed[index - 1].end) > toMinutes(parsed[index].start)) {
            errors.push(`${DAY_LABELS[key]} shifts cannot overlap`);
            break;
          }
        }
        days[key] = parsed;
      }
    }
  }

  return { value: { enabled, timezone, days }, errors };
}

/** Current weekday key and minutes-since-midnight in the given timezone. */
function localTimeParts(now, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const part = (type) => parts.find((entry) => entry.type === type)?.value || '';
  const dayKey = WEEKDAY_TO_KEY[part('weekday')] || 'sun';
  const hour = Number(part('hour')) % 24;
  const minute = Number(part('minute'));
  return { dayKey, minutes: hour * 60 + minute };
}

function formatRanges(ranges) {
  return ranges.map((range) => `${range.start}–${range.end}`).join(', ');
}

/**
 * Evaluate a stored schedule row at `now`.
 *
 * Returns `restricted: true` only when the agent has an enabled schedule. If
 * enabled and the current local time is outside today's ranges (or today is a
 * day off), `withinHours` is false and `reason` explains why in plain words.
 */
function evaluateWorkSchedule(row, now = new Date()) {
  const timezone = row && isValidTimezone(row.timezone) ? row.timezone : DEFAULT_TIMEZONE;
  const days = row ? normalizeDays(row.days) : emptyDays();
  const enabled = Boolean(row && row.enabled);
  const { dayKey } = localTimeParts(now, timezone);
  const dayLabel = DAY_LABELS[dayKey];
  const ranges = days[dayKey] || [];

  if (!enabled) {
    return {
      configured: Boolean(row),
      enabled: false,
      timezone,
      dayKey,
      dayLabel,
      ranges,
      restricted: false,
      withinHours: true,
      reason: null,
    };
  }

  const { minutes } = localTimeParts(now, timezone);
  const withinHours = ranges.some(
    (range) => minutes >= toMinutes(range.start) && minutes < toMinutes(range.end),
  );

  let reason = null;
  if (!withinHours) {
    reason =
      ranges.length === 0
        ? `Recorded outside working hours: ${dayLabel} is a day off (${timezone}).`
        : `Recorded outside working hours: ${dayLabel} hours are ${formatRanges(ranges)} ${timezone}.`;
  }

  return {
    configured: true,
    enabled: true,
    timezone,
    dayKey,
    dayLabel,
    ranges,
    restricted: true,
    withinHours,
    reason,
  };
}

/** API shape for a stored schedule row (or the unrestricted default). */
function serializeWorkSchedule(agentUid, row) {
  const timezone = row && isValidTimezone(row.timezone) ? row.timezone : DEFAULT_TIMEZONE;
  const days = row ? normalizeDays(row.days) : emptyDays();
  return {
    agentUid,
    enabled: Boolean(row && row.enabled),
    timezone,
    days,
    configured: Boolean(row),
    updatedByUid: row?.updatedByUid || null,
    updatedAt: row?.updatedAt || null,
    current: evaluateWorkSchedule(row),
  };
}

module.exports = {
  DAY_KEYS,
  DAY_LABELS,
  DEFAULT_TIMEZONE,
  MAX_RANGES_PER_DAY,
  emptyDays,
  normalizeDays,
  isValidTimezone,
  validateScheduleInput,
  evaluateWorkSchedule,
  serializeWorkSchedule,
};
