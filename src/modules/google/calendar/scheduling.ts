import {
  getCalendarLookupTimeRange,
  type CalendarLookupPeriod,
} from './time-range.js';
import { config } from '../../../config.js';

export type SchedulingAvailabilityPeriod =
  | 'tomorrow'
  | 'this_week'
  | 'this_weekend'
  | 'next_week'
  | 'next_month';

export type SchedulingPreferences = {
  preferredTime?: string;
  dayPart?: 'morning' | 'afternoon' | 'evening';
  preferenceText?: string;
};

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export type SchedulingEvent = {
  id: string;
  recurringEventId?: string;
  recurrence?: string[];
  summary?: string;
  description?: string;
  start?: string;
  end?: string;
  status?: string;
  transparency?: string;
};

function localParts(value: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  }).formatToParts(value);
  return Object.fromEntries(parts.map(({ type, value: part }) => [type, part]));
}

function localDate(value: string, timeZone: string) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const parts = localParts(new Date(value), timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function zonedDateTime(date: string, minuteOfDay: number, timeZone: string) {
  const [year, month, day] = date.split('-').map(Number);
  const hour = Math.floor(minuteOfDay / 60);
  const minute = minuteOfDay % 60;
  const target = Date.UTC(year!, month! - 1, day!, hour, minute);
  let timestamp = target;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = localParts(new Date(timestamp), timeZone);
    const represented = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
    );
    timestamp += target - represented;
  }
  return timestamp;
}

function eventInterval(event: SchedulingEvent, timeZone: string) {
  if (!event.start || !event.end) return undefined;
  const start = /^\d{4}-\d{2}-\d{2}$/.test(event.start)
    ? zonedDateTime(event.start, 0, timeZone)
    : Date.parse(event.start);
  const end = /^\d{4}-\d{2}-\d{2}$/.test(event.end)
    ? zonedDateTime(event.end, 0, timeZone)
    : Date.parse(event.end);
  return Number.isFinite(start) && Number.isFinite(end) && end > start
    ? { start, end }
    : undefined;
}

function mostFrequent<T>(counts: Map<T, number>) {
  const max = Math.max(0, ...counts.values());
  return [...counts.entries()]
    .filter(([, count]) => count === max && max > 0)
    .map(([value]) => value);
}

function configuredMinutes(value: string) {
  const [hours, minutes] = value.split(':').map(Number);
  return hours! * 60 + minutes!;
}

export function normalizeSchedulingQuery(query: string) {
  const normalized = query
    .trim()
    .replace(/^(?:the|my)\s+/i, '')
    .replace(/\s+(?:team|group|people|members)$/i, '')
    .trim();
  return normalized || query.trim();
}

export function parseSchedulingPreferences(message: string): SchedulingPreferences {
  if (isCompoundSchedulingPreference(message)) return {};
  const time = /\b(?:around|about|near|at)?\s*(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)\b/i.exec(message);
  const preferredTime = time
    ? (() => {
        const hour = Number(time[1]) % 12 + (/p/i.test(time[3]!) ? 12 : 0);
        return `${String(hour).padStart(2, '0')}:${time[2] ?? '00'}`;
      })()
    : undefined;
  const dayPart = /\bafternoon\b/i.test(message)
    ? 'afternoon'
    : /\bmorning\b/i.test(message)
      ? 'morning'
      : /\bevening\b|\btonight\b/i.test(message)
        ? 'evening'
        : undefined;
  return {
    ...(preferredTime ? { preferredTime } : {}),
    ...(dayPart ? { dayPart } : {}),
  };
}

export function isCompoundSchedulingPreference(message: string) {
  const weekdays = new Set(
    [...message.matchAll(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/gi)]
      .map(([weekday]) => weekday!.toLowerCase()),
  );
  const dayParts = new Set(
    [...message.matchAll(/\b(morning|afternoon|evening)\b/gi)]
      .map(([dayPart]) => dayPart!.toLowerCase()),
  );
  return /\bor\b/i.test(message) && (weekdays.size > 1 || dayParts.size > 1);
}

function schedulingPreferenceClauses(preferenceText: string) {
  const excludedWeekdays = new Set(
    [...preferenceText.matchAll(/\b(?:not|except|excluding|but not)\s+(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/gi)]
      .map(([, weekday]) => weekday!.toLowerCase()),
  );
  const clauses = preferenceText.split(/\bor\b/i).flatMap((clause) => {
    const weekday = /\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i.exec(clause)?.[1];
    if (!weekday || excludedWeekdays.has(weekday.toLowerCase())) return [];
    const dayPart = /\b(morning|afternoon|evening)\b/i.exec(clause)?.[1]?.toLowerCase() as
      | 'morning'
      | 'afternoon'
      | 'evening'
      | undefined;
    const after = /\bafter\s+(\d{1,2})(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)?\b/i.exec(clause);
    const before = /\bbefore\s+(\d{1,2})(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)?\b/i.exec(clause);
    const between = /\bbetween\s+(\d{1,2})(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)?\s+(?:and|to)\s+(\d{1,2})(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)?\b/i.exec(clause);
    const clockMinute = (
      hourValue: string | undefined,
      minuteValue: string | undefined,
      suffix: string | undefined,
      defaultAfternoon: boolean,
    ) => {
      if (!hourValue) return undefined;
      let hour = Number(hourValue);
      if (hour < 1 || hour > 12) return undefined;
      const isAfternoon = /p/i.test(suffix ?? '') ||
        !suffix && defaultAfternoon && hour <= 7;
      if (suffix || isAfternoon) hour = hour % 12 + (isAfternoon ? 12 : 0);
      return hour * 60 + Number(minuteValue ?? 0);
    };
    const betweenStart = between
      ? clockMinute(between[1], between[2], between[3] ?? between[6], false)
      : undefined;
    const betweenEnd = between
      ? clockMinute(between[4], between[5], between[6] ?? between[3], false)
      : undefined;
    const start = between
      ? betweenStart
      : after
      ? clockMinute(after[1], after[2], after[3], true)
      : dayPart
        ? configuredMinutes(config.bookingTimeWindows[dayPart].start)
        : undefined;
    const end = between
      ? betweenEnd
      : before
      ? clockMinute(before[1], before[2], before[3], false)
      : dayPart
        ? configuredMinutes(config.bookingTimeWindows[dayPart].end)
        : undefined;
    return [{
      weekday: weekday.toLowerCase(),
      ...(start !== undefined ? { start } : {}),
      ...(end !== undefined ? { end } : {}),
      ...(between ? { durationBounded: true } : {}),
    }];
  });
  return { clauses, excludedWeekdays };
}

function filterSchedulingCandidates<T extends { date: string; time: string; durationMinutes?: number }>(
  candidates: T[],
  preferenceText: string | undefined,
  timeZone: string,
) {
  if (!preferenceText?.trim()) return candidates;
  const { clauses, excludedWeekdays } = schedulingPreferenceClauses(preferenceText);
  if (clauses.length === 0 && excludedWeekdays.size === 0) return candidates;
  return candidates.filter((candidate) => {
    const candidateDate = new Date(`${candidate.date}T12:00:00.000Z`);
    const weekday = new Intl.DateTimeFormat('en', { timeZone, weekday: 'long' })
      .format(candidateDate)
      .toLowerCase();
    if (excludedWeekdays.has(weekday)) return false;
    if (clauses.length === 0) return true;
    const [hour, minute] = candidate.time.split(':').map(Number);
    const candidateMinute = hour! * 60 + minute!;
    return clauses.some((clause) =>
      clause.weekday === weekday &&
      (clause.start === undefined || (clause.durationBounded
        ? candidateMinute >= clause.start
        : candidateMinute > clause.start)) &&
      (clause.end === undefined || (clause.durationBounded
        ? candidateMinute + (candidate.durationMinutes ?? 0) <= clause.end
        : candidateMinute < clause.end)));
  });
}

export function getSchedulingPeriodDateBounds(
  period: SchedulingAvailabilityPeriod,
  timeZone: string,
  now = new Date(),
) {
  const range = getCalendarLookupTimeRange({
    period: period as CalendarLookupPeriod,
    timeZone,
    now,
  });
  if (!range.timeMin || !range.timeMax) {
    throw new Error(`Calendar period ${period} must have bounded start and end dates.`);
  }
  const start = localDate(range.timeMin, timeZone);
  const endExclusive = localDate(range.timeMax, timeZone);
  const endDate = new Date(`${endExclusive}T00:00:00.000Z`);
  endDate.setUTCDate(endDate.getUTCDate() - 1);
  return { startDate: start, endDate: endDate.toISOString().slice(0, 10) };
}

export function analyzeCalendarSchedulingEvents(
  historicalEvents: SchedulingEvent[],
  availabilityEvents: SchedulingEvent[],
  timeZone: string,
  now = new Date(),
  availabilityPeriod: SchedulingAvailabilityPeriod = 'next_week',
  preferences: SchedulingPreferences = {},
  requestedDurationMinutes?: number,
  availabilityDate?: string,
) {
  const historical = [...new Map(historicalEvents.map((event) => [event.id, event])).values()]
    .filter((event) => {
      if (
        event.status === 'cancelled' ||
        (event.recurrence?.length && !event.recurringEventId) ||
        !event.start
      ) return false;
      const start = /^\d{4}-\d{2}-\d{2}$/.test(event.start)
        ? zonedDateTime(event.start, 0, timeZone)
        : Date.parse(event.start);
      return Number.isFinite(start) && start < now.getTime();
    });

  const timeCounts = new Map<number, number>();
  const weekdayCounts = new Map<string, number>();
  const durationCounts = new Map<number, number>();
  for (const event of historical) {
    if (!event.start || /^\d{4}-\d{2}-\d{2}$/.test(event.start)) continue;
    const start = new Date(event.start);
    if (!Number.isFinite(start.getTime())) continue;
    const parts = localParts(start, timeZone);
    const minute = Number(parts.hour) * 60 + Number(parts.minute);
    timeCounts.set(minute, (timeCounts.get(minute) ?? 0) + 1);
    weekdayCounts.set(parts.weekday!, (weekdayCounts.get(parts.weekday!) ?? 0) + 1);
    const interval = eventInterval(event, timeZone);
    if (interval) {
      const durationMinutes = Math.round((interval.end - interval.start) / 60_000);
      if (durationMinutes > 0 && durationMinutes <= 24 * 60) {
        durationCounts.set(durationMinutes, (durationCounts.get(durationMinutes) ?? 0) + 1);
      }
    }
  }

  const preferredMinutes = mostFrequent(timeCounts);
  const preferredWeekdays = mostFrequent(weekdayCounts);
  const commonDurations = mostFrequent(durationCounts);
  const observedDurationMinutes = commonDurations.length === 1 ? commonDurations[0] : undefined;
  const durationSampleCount = observedDurationMinutes
    ? durationCounts.get(observedDurationMinutes)
    : undefined;
  const distribution = [...timeCounts.entries()]
    .sort(([left], [right]) => left - right)
    .map(([minuteOfDay, count]) => ({
      time: `${String(Math.floor(minuteOfDay / 60)).padStart(2, '0')}:${String(minuteOfDay % 60).padStart(2, '0')}`,
      count,
    }));

  const bounds = availabilityDate
    ? { startDate: availabilityDate, endDate: availabilityDate }
    : getSchedulingPeriodDateBounds(availabilityPeriod, timeZone, now);
  const firstDate = bounds.startDate;
  const endDate = new Date(`${bounds.endDate}T00:00:00.000Z`);
  endDate.setUTCDate(endDate.getUTCDate() + 1);
  const lastDateExclusive = endDate.toISOString().slice(0, 10);
  const startDateValue = new Date(`${firstDate}T00:00:00.000Z`);
  const endDateValue = new Date(`${lastDateExclusive}T00:00:00.000Z`);
  const conflictEvents = availabilityEvents.filter((event) =>
    event.status !== 'cancelled' && event.transparency !== 'transparent')
    .map((event) => ({ event, interval: eventInterval(event, timeZone) }))
    .filter((item): item is { event: SchedulingEvent; interval: { start: number; end: number } } =>
      Boolean(item.interval));
  const candidateSlots: Array<{
    date: string;
    time: string;
    durationMinutes: number;
    matchesPreferredWeekday: boolean;
    offsetFromPreferredMinutes: number;
  }> = [];
  const preferredMinute = preferences.preferredTime
    ? Number(preferences.preferredTime.slice(0, 2)) * 60 +
      Number(preferences.preferredTime.slice(3, 5))
    : undefined;
  const dayPartBounds = preferences.dayPart
    ? {
        start: configuredMinutes(config.bookingTimeWindows[preferences.dayPart].start),
        end: configuredMinutes(config.bookingTimeWindows[preferences.dayPart].end),
      }
    : preferredMinute === undefined
      ? {
          start: configuredMinutes(config.businessHours.start),
          end: configuredMinutes(config.businessHours.end),
        }
      : {
          start: Math.max(configuredMinutes(config.businessHours.start), preferredMinute - 2 * 60),
          end: Math.min(configuredMinutes(config.businessHours.end), preferredMinute + 2 * 60 + 30),
        };

  const durationMinutes = requestedDurationMinutes ?? observedDurationMinutes ?? config.businessHours.defaultMeetingMinutes;
  if (durationMinutes) {
    const starts = [...new Set([
      ...Array.from(
        { length: Math.ceil((dayPartBounds.end - dayPartBounds.start) / 30) },
        (_, index) => dayPartBounds.start + index * 30,
      ),
      ...(preferredMinute === undefined ? preferredMinutes : [preferredMinute]),
    ])]
    .filter((minute) =>
      minute >= dayPartBounds.start &&
      minute + durationMinutes <= dayPartBounds.end)
      .sort((left, right) => left - right);
    for (let date = new Date(startDateValue); date < endDateValue; date.setUTCDate(date.getUTCDate() + 1)) {
      const dateString = date.toISOString().slice(0, 10);
      const weekdayIndex = new Date(`${dateString}T12:00:00.000Z`).getUTCDay();
      if (!config.businessHours.days.includes(weekdayIndex as 1 | 2 | 3 | 4 | 5)) continue;
      const weekday = new Intl.DateTimeFormat('en', { timeZone, weekday: 'short' })
        .format(zonedDateTime(dateString, 12 * 60, timeZone));
      for (const minuteOfDay of starts) {
        const start = zonedDateTime(dateString, minuteOfDay, timeZone);
        const end = start + durationMinutes * 60_000;
        const bufferedStart = start - config.businessHours.bufferMinutes * 60_000;
        const bufferedEnd = end + config.businessHours.bufferMinutes * 60_000;
        const lunchStart = config.businessHours.lunchStart
          ? configuredMinutes(config.businessHours.lunchStart)
          : undefined;
        const lunchEnd = config.businessHours.lunchEnd
          ? configuredMinutes(config.businessHours.lunchEnd)
          : undefined;
        const overlapsLunch = lunchStart !== undefined && lunchEnd !== undefined &&
          minuteOfDay < lunchEnd && minuteOfDay + durationMinutes > lunchStart;
        if (overlapsLunch || conflictEvents.some(({ interval }) =>
          interval.start < bufferedEnd && interval.end > bufferedStart)) {
          continue;
        }
        candidateSlots.push({
          date: dateString,
          time: `${String(Math.floor(minuteOfDay / 60)).padStart(2, '0')}:${String(minuteOfDay % 60).padStart(2, '0')}`,
          durationMinutes,
          matchesPreferredWeekday: preferredWeekdays.includes(weekday),
          offsetFromPreferredMinutes: Math.min(
            ...[...(preferredMinute === undefined ? [] : [preferredMinute]), ...preferredMinutes]
              .map((preferred) => Math.abs(preferred - minuteOfDay)),
          ),
        });
      }
    }
    candidateSlots.sort((left, right) =>
      left.offsetFromPreferredMinutes - right.offsetFromPreferredMinutes ||
      Number(right.matchesPreferredWeekday) - Number(left.matchesPreferredWeekday) ||
      left.date.localeCompare(right.date) ||
      left.time.localeCompare(right.time),
    );
  }
  const filteredCandidateSlots = filterSchedulingCandidates(
    candidateSlots,
    preferences.preferenceText,
    timeZone,
  );

  const mostFrequentStartTimes = preferredMinutes.map((minuteOfDay) =>
    `${String(Math.floor(minuteOfDay / 60)).padStart(2, '0')}:${String(minuteOfDay % 60).padStart(2, '0')}`);
  const preferredTimeConflicts = preferredMinute === undefined || !durationMinutes
    ? []
    : Array.from({ length: Math.round(
        (endDateValue.getTime() - startDateValue.getTime()) / 86_400_000,
      ) }, (_, offset) => {
        const date = new Date(startDateValue);
        date.setUTCDate(date.getUTCDate() + offset);
        const dateString = date.toISOString().slice(0, 10);
        const start = zonedDateTime(dateString, preferredMinute, timeZone);
        const end = start + durationMinutes * 60_000;
        return conflictEvents
          .filter(({ interval }) => interval.start < end && interval.end > start)
          .map(({ event }) => ({
            date: dateString,
            preferredTime: preferences.preferredTime,
            event: event.summary ?? 'Untitled event',
            start: event.start,
            end: event.end,
          }));
      }).flat();
  return {
    period: {
      start: bounds.startDate,
      end: bounds.endDate,
      timeZone,
    },
    historicalEventCount: historical.length,
    historicalEvents: historical,
    lastMeeting: historical
      .filter((event) => event.start)
      .sort((left, right) => Date.parse(right.start!) - Date.parse(left.start!))[0] ?? null,
    meetingTimeDistribution: distribution,
    mostFrequentStartTimes,
    preferredTime: preferences.preferredTime,
    preferredDayPart: preferences.dayPart,
    ...(requestedDurationMinutes ? { requestedDurationMinutes } : {}),
    ...(observedDurationMinutes ? {
      observedDurationMinutes,
      durationSampleCount,
      durationEvidence: durationSampleCount === 1 ? 'single_observation' : 'repeated_pattern',
    } : {}),
    availabilityEventCount: availabilityEvents.filter((event) => event.status !== 'cancelled').length,
    availabilityEvents,
    candidateSlots: filteredCandidateSlots.slice(0, 5),
    conflicts: preferredTimeConflicts,
    availabilityMeaning: 'No calendar event overlaps the proposed interval; participant availability and personal working hours were not checked.',
  };
}
