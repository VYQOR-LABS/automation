import { config } from '../../../config.js';

export type CalendarLookupPeriod =
  | 'yesterday'
  | 'today'
  | 'this_morning'
  | 'this_afternoon'
  | 'tonight'
  | 'tomorrow'
  | 'this_week'
  | 'this_weekend'
  | 'next_week'
  | 'last_week'
  | 'this_month'
  | 'last_month'
  | 'next_month'
  | 'upcoming';

export type CalendarLookupOptions = {
  period?: CalendarLookupPeriod;
  timeZone?: string;
  now?: Date;
  q?: string;
  startDate?: string;
  endDate?: string;
};

type DateParts = { year: number; month: number; day: number };

function getZonedDateParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);

  return Object.fromEntries(
    parts.map(({ type, value }) => [type, Number(value)]),
  ) as {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
  };
}

function addCalendarDays(
  date: DateParts,
  days: number,
): DateParts {
  const value = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return {
    year: value.getUTCFullYear(),
    month: value.getUTCMonth() + 1,
    day: value.getUTCDate(),
  };
}

function addCalendarMonths(date: DateParts, months: number): DateParts {
  const value = new Date(Date.UTC(date.year, date.month - 1 + months, 1));
  return {
    year: value.getUTCFullYear(),
    month: value.getUTCMonth() + 1,
    day: 1,
  };
}

function zonedDateTime(
  date: DateParts,
  hour: number,
  timeZone: string,
  minute = 0,
) {
  const target = Date.UTC(date.year, date.month - 1, date.day, hour, minute);
  let timestamp = target;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const local = getZonedDateParts(new Date(timestamp), timeZone);
    const represented = Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
      local.second,
    );
    timestamp += target - represented;
  }

  return new Date(timestamp).toISOString();
}

function parseDate(value: string, field: string): DateParts {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new Error(`Calendar ${field} must use YYYY-MM-DD format.`);
  const date = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  const check = new Date(Date.UTC(date.year, date.month - 1, date.day));
  if (
    check.getUTCFullYear() !== date.year ||
    check.getUTCMonth() + 1 !== date.month ||
    check.getUTCDate() !== date.day
  ) {
    throw new Error(`Calendar ${field} must be a valid date.`);
  }
  return date;
}

function formatDateParts(date: DateParts) {
  return `${String(date.year).padStart(4, '0')}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`;
}

export function getRelativeCalendarDateRange(
  message: string,
  timeZone: string,
  now = new Date(),
) {
  const match = /\b(tomorrow|today)\s+and\s+(?:the\s+)?following\s+(one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\s+days?\b/i
    .exec(message);
  if (!match?.[1] || !match[2]) return undefined;
  const dayCounts: Record<string, number> = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
  };
  const followingDays = dayCounts[match[2].toLowerCase()] ?? Number(match[2]);
  if (!Number.isSafeInteger(followingDays) || followingDays < 1 || followingDays > 30) {
    return undefined;
  }
  const today = getZonedDateParts(now, timeZone);
  const firstDay = addCalendarDays(today, match[1].toLowerCase() === 'tomorrow' ? 1 : 0);
  return {
    startDate: formatDateParts(firstDay),
    endDate: formatDateParts(addCalendarDays(firstDay, followingDays)),
  };
}

export function getCalendarLookupTimeRange(
  {
    period = 'upcoming',
    timeZone = config.appTimeZone,
    now = new Date(),
    startDate,
    endDate,
  }: CalendarLookupOptions = {},
) {
  if (!Number.isFinite(now.getTime())) {
    throw new Error('Calendar lookup time must be a valid date.');
  }
  new Intl.DateTimeFormat('en', { timeZone }).format(now);

  const today = getZonedDateParts(now, timeZone);
  if (startDate !== undefined) {
    const firstDay = parseDate(startDate, 'startDate');
    const lastDay = endDate === undefined ? firstDay : parseDate(endDate, 'endDate');
    const firstValue = Date.UTC(firstDay.year, firstDay.month - 1, firstDay.day);
    const lastValue = Date.UTC(lastDay.year, lastDay.month - 1, lastDay.day);
    if (lastValue < firstValue) {
      throw new Error('Calendar endDate must not be before startDate.');
    }
    const dayCount = Math.round((lastValue - firstValue) / 86_400_000) + 1;
    return {
      timeMin: zonedDateTime(firstDay, 0, timeZone),
      timeMax: zonedDateTime(addCalendarDays(firstDay, dayCount), 0, timeZone),
    };
  }
  if (endDate !== undefined) {
    throw new Error('Calendar endDate requires startDate.');
  }
  if (period === 'upcoming') {
    return { timeMin: now.toISOString() };
  }

  let firstDay: DateParts;
  let dayCount: number;
  let monthRange = false;
  if (period === 'yesterday') {
    firstDay = addCalendarDays(today, -1);
    dayCount = 1;
  } else if (
    period === 'today' ||
    period === 'this_morning' ||
    period === 'this_afternoon' ||
    period === 'tonight'
  ) {
    firstDay = today;
    dayCount = 1;
  } else if (period === 'tomorrow') {
    firstDay = addCalendarDays(today, 1);
    dayCount = 1;
  } else if (period === 'this_month') {
    firstDay = { ...today, day: 1 };
    dayCount = 0;
    monthRange = true;
  } else if (period === 'last_month') {
    firstDay = addCalendarMonths({ ...today, day: 1 }, -1);
    dayCount = 0;
    monthRange = true;
  } else if (period === 'next_month') {
    firstDay = addCalendarMonths({ ...today, day: 1 }, 1);
    dayCount = 0;
    monthRange = true;
  } else if (period === 'this_weekend') {
    const weekday = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
    firstDay = addCalendarDays(today, (6 - weekday + 7) % 7);
    dayCount = 2;
  } else {
    const weekday = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
    const mondayOffset = (weekday + 6) % 7;
    firstDay = addCalendarDays(today, period === 'last_week'
      ? -mondayOffset - 7
      : period === 'next_week'
        ? -mondayOffset + 7
        : -mondayOffset);
    dayCount = 7;
  }

  if (monthRange) {
    const nextMonth = addCalendarMonths(firstDay, 1);
    return {
      timeMin: zonedDateTime(firstDay, 0, timeZone),
      timeMax: zonedDateTime(nextMonth, 0, timeZone),
    };
  }

  return {
    timeMin: period === 'this_afternoon'
      ? zonedDateTime(firstDay, 12, timeZone)
      : period === 'tonight'
        ? zonedDateTime(firstDay, 18, timeZone)
        : zonedDateTime(firstDay, 0, timeZone),
    timeMax: period === 'this_morning'
      ? zonedDateTime(firstDay, 12, timeZone)
      : period === 'this_afternoon'
        ? zonedDateTime(firstDay, 18, timeZone)
        : zonedDateTime(addCalendarDays(firstDay, dayCount), 0, timeZone),
  };
}

export function resolveWeekdayCalendarDate(
  message: string,
  timeZone: string,
  now = new Date(),
) {
  const weekdayMatch = /\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i.exec(message);
  const weekMatch = /\b(next|this|last)\s+week\b/i.exec(message);
  if (!weekdayMatch?.[1] || !weekMatch?.[1]) return undefined;

  const period = `${weekMatch[1].toLowerCase()}_week` as Extract<
    CalendarLookupPeriod,
    'last_week' | 'this_week' | 'next_week'
  >;
  const range = getCalendarLookupTimeRange({ period, timeZone, now });
  if (!range.timeMin || !range.timeMax) return undefined;

  const dateInTimeZone = (value: string) => new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(value));
  const startDate = dateInTimeZone(range.timeMin);
  const endDate = dateInTimeZone(new Date(Date.parse(range.timeMax) - 1).toISOString());
  const requestedWeekday = [
    'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday',
  ].indexOf(weekdayMatch[1]!.charAt(0).toUpperCase() + weekdayMatch[1]!.slice(1).toLowerCase());
  const cursor = new Date(`${startDate}T12:00:00.000Z`);
  const end = new Date(`${endDate}T12:00:00.000Z`);
  while (cursor <= end) {
    if (cursor.getUTCDay() === requestedWeekday) {
        return cursor.toISOString().slice(0, 10);
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return undefined;
}
