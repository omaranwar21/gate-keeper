import { PassType } from '../generated/prisma/enums';
import { cairoDateKey, cairoLocalMinutes } from '../shared/utils/cairo-time';

export interface PassOccurrenceInput {
  type: PassType;
  validFrom: Date;
  validUntil: Date;
  // Recurring only; ignored for one-time passes.
  daysOfWeek: number[];
}

const DAY_MS = 24 * 60 * 60_000;

/** The Cairo-local calendar days a pass actually occupies. A one-time pass
 * occupies exactly the day of validFrom (the app always creates one-time
 * passes with validFrom/validUntil on the same Cairo day). A recurring pass
 * occupies every matching weekday between validFrom and validUntil — both
 * of which the app always sets to Cairo-local midnight, so stepping by
 * exactly 24h lands on each subsequent Cairo midnight. */
export function passOccurrenceDays(pass: PassOccurrenceInput): Set<string> {
  if (pass.type === PassType.one_time) {
    return new Set([cairoDateKey(pass.validFrom)]);
  }

  const totalDays = (pass.validUntil.getTime() - pass.validFrom.getTime()) / DAY_MS;
  const instants = Array.from(
    { length: totalDays },
    (_, i) => new Date(pass.validFrom.getTime() + i * DAY_MS),
  );

  return new Set(
    instants
      .filter((instant) => pass.daysOfWeek.includes(cairoLocalMinutes(instant).weekday))
      .map(cairoDateKey),
  );
}

// A pass expressed as the Cairo-calendar days it spans plus the weekdays it
// occupies within that span — e.g. a two-week Thursdays-only recurring pass
// starting on a Thursday becomes {fromDay: 100, untilDay: 114, fromWeekday:
// 4, weekdays: [4]}. `fromDay`/`untilDay` are calendar-day counters, not
// timestamps, so comparing two spans costs the same whether they're a week
// or a decade apart.
interface PassSpan {
  fromDay: number;
  untilDay: number; // exclusive
  fromWeekday: number; // weekday of fromDay
  weekdays: number[];
}

function dayIndex(date: Date): number {
  const [year, month, day] = cairoDateKey(date).split('-').map(Number);
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

function dayIndexToKey(day: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC' }).format(new Date(day * DAY_MS));
}

function toPassSpan(pass: PassOccurrenceInput): PassSpan {
  const fromDay = dayIndex(pass.validFrom);
  const fromWeekday = cairoLocalMinutes(pass.validFrom).weekday;

  if (pass.type === PassType.one_time) {
    return { fromDay, untilDay: fromDay + 1, fromWeekday, weekdays: [fromWeekday] };
  }
  return { fromDay, untilDay: dayIndex(pass.validUntil), fromWeekday, weekdays: pass.daysOfWeek };
}

// The earliest Cairo day in [rangeStart, rangeEnd) landing on `weekday`
// where the number of `intervals` covering it is already >= limit. Found by
// sweeping interval boundaries rather than walking each day, so the cost
// depends on intervals.length, not on how far apart rangeStart/rangeEnd are.
function earliestCrowdedDay(
  weekday: number,
  rangeStart: number,
  rangeEnd: number,
  rangeStartWeekday: number,
  intervals: { start: number; end: number }[],
  limit: number,
): number | undefined {
  const deltaByPoint = new Map<number, number>([[rangeStart, 0]]);
  for (const { start, end } of intervals) {
    deltaByPoint.set(start, (deltaByPoint.get(start) ?? 0) + 1);
    deltaByPoint.set(end, (deltaByPoint.get(end) ?? 0) - 1);
  }

  const points = [...deltaByPoint.keys()].sort((a, b) => a - b);
  const offset = ((weekday - rangeStartWeekday) % 7 + 7) % 7;
  const firstMatch = rangeStart + offset;

  let active = 0;
  for (let i = 0; i < points.length; i++) {
    active += deltaByPoint.get(points[i])!;
    if (active + 1 <= limit) continue;

    const segmentStart = points[i];
    const segmentEnd = i + 1 < points.length ? points[i + 1] : rangeEnd;
    const day =
      segmentStart <= firstMatch
        ? firstMatch
        : firstMatch + 7 * Math.ceil((segmentStart - firstMatch) / 7);

    if (day < segmentEnd) return day;
  }
  return undefined;
}

/** The first Cairo-local day (if any) where adding `candidate` to a unit
 * that already has `existing` (its other non-revoked passes) would push
 * that day's count of active passes past `limit`. Returns undefined when
 * every day stays within the limit.
 *
 * Reasons from validFrom/validUntil/daysOfWeek boundaries alone (see
 * earliestCrowdedDay) instead of walking individual days, so a pass
 * spanning years costs the same as one spanning a week. */
export function findDayOverLimit(
  candidate: PassOccurrenceInput,
  existing: PassOccurrenceInput[],
  limit: number,
): string | undefined {
  const candidateSpan = toPassSpan(candidate);
  const existingSpans = existing.map(toPassSpan);

  let earliest: number | undefined;
  for (const weekday of candidateSpan.weekdays) {
    const intervals = existingSpans
      .filter((span) => span.weekdays.includes(weekday))
      .map((span) => ({
        start: Math.max(span.fromDay, candidateSpan.fromDay),
        end: Math.min(span.untilDay, candidateSpan.untilDay),
      }))
      .filter(({ start, end }) => start < end);

    const day = earliestCrowdedDay(
      weekday,
      candidateSpan.fromDay,
      candidateSpan.untilDay,
      candidateSpan.fromWeekday,
      intervals,
      limit,
    );
    if (day !== undefined && (earliest === undefined || day < earliest)) {
      earliest = day;
    }
  }

  return earliest === undefined ? undefined : dayIndexToKey(earliest);
}
