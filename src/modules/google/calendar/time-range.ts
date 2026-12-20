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

export type ResolvedCalendarDate = {
  expression: string;
  date: string | null;
  weekday?: string;
  flags: string[];
};

export type CalendarDateResolution = {
  timeZone: string;
  asOfDate: string;
  dates: ResolvedCalendarDate[];
  times: Array<{
    expression: string;
    time: string | null;
    options?: string[];
    flags: string[];
  }>;
};

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
  apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
  aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10,
  october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

function formatCalendarDate(date: DateParts) {
  return `${String(date.year).padStart(4, '0')}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`;
}

function calendarWeekday(date: DateParts) {
  return new Intl.DateTimeFormat('en', {
    weekday: 'long',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(date.year, date.month - 1, date.day, 12)));
}

function addDays(date: DateParts, days: number): DateParts {
  const value = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return {
    year: value.getUTCFullYear(),
    month: value.getUTCMonth() + 1,
    day: value.getUTCDate(),
  };
}

function datePartsInTimeZone(date: Date, timeZone: string): DateParts {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, Number(value)]));
  return {
    year: values.year!,
    month: values.month!,
    day: values.day!,
  };
}

function easterSunday(year: number) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return { year, month, day };
}

function isKenyanPublicHoliday(date: DateParts) {
  const fixedDates = new Set([
    '01-01', '05-01', '06-01', '10-10', '10-20', '12-12', '12-25', '12-26',
  ]);
  if (fixedDates.has(`${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`)) {
    return true;
  }
  const easter = easterSunday(date.year);
  const goodFriday = addDays(easter, -2);
  const easterMonday = addDays(easter, 1);
  return formatCalendarDate(date) === formatCalendarDate(goodFriday) ||
    formatCalendarDate(date) === formatCalendarDate(easterMonday);
}

function dateFlags(date: DateParts, today: DateParts, time?: string) {
  const flags: string[] = [];
  const day = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
  if (day === 0 || day === 6) flags.push('weekend');
  if (isKenyanPublicHoliday(date)) flags.push('public_holiday');
  if ((date.month === 12 && date.day >= 24) || (date.month === 1 && date.day <= 2)) {
    flags.push('end_of_year_closure_period');
  }
  if (formatCalendarDate(date) < formatCalendarDate(today)) flags.push('past_date');
  if (
    time &&
    (
      !config.businessHours.days.includes(day as 1 | 2 | 3 | 4 | 5) ||
      time < config.businessHours.start ||
      time >= config.businessHours.end ||
      config.businessHours.lunchStart &&
        config.businessHours.lunchEnd &&
        time >= config.businessHours.lunchStart &&
        time < config.businessHours.lunchEnd
    )
  ) flags.push('outside_business_hours');
  return flags;
}

function parseClockTimes(message: string) {
  const times: CalendarDateResolution['times'] = [];
  const timePattern = /\b(?:at|around|about|by|from|until|till)?\s*(noon|midday|midnight|(?:1[0-2]|0?[1-9])(?::([0-5]\d))?\s*([ap])\.?m\.?|(?:[01]\d|2[0-3]):[0-5]\d)\b/gi;
  for (const match of message.matchAll(timePattern)) {
    const expression = match[0].trim();
    const raw = match[1]!.toLowerCase();
    let time: string | null;
    const flags: string[] = [];
    if (raw === 'noon' || raw === 'midday') {
      time = '12:00';
    } else if (raw === 'midnight') {
      time = '00:00';
    } else if (/^\d{1,2}:\d{2}$/.test(raw)) {
      time = raw.padStart(5, '0');
    } else {
      const meridiem = match[3]!.toLowerCase();
      const clock = raw.replace(/\s*[ap]\.?m\.?$/i, '');
      let hour = Number(clock.split(':')[0]) % 12;
      if (meridiem === 'p') hour += 12;
      const minutes = match[2] ?? clock.split(':')[1] ?? '00';
      time = `${String(hour).padStart(2, '0')}:${minutes}`;
    }
    if (times.some((item) => item.time === time)) continue;
    times.push({ expression, time, flags });
  }
  const ambiguousTimePattern = /\b(?:at|around|about|by)\s+(1[0-2]|0?[1-9])(?::([0-5]\d))?(?!\s*(?:a\.?m\.?|p\.?m\.?))\b/gi;
  for (const match of message.matchAll(ambiguousTimePattern)) {
    const hour = Number(match[1]);
    const minute = match[2] ?? '00';
    const options = [
      `${String(hour).padStart(2, '0')}:${minute}`,
      `${String(hour + 12).padStart(2, '0')}:${minute}`,
    ];
    if (times.some((item) => item.options?.some((option) => options.includes(option)))) continue;
    times.push({
      expression: match[0].trim(),
      time: null,
      options,
      flags: ['ambiguous_time'],
    });
  }
  return times;
}

export function resolveCalendarDateExpressions(
  message: string,
  timeZone = config.appTimeZone,
  now = new Date(),
): CalendarDateResolution {
  if (!Number.isFinite(now.getTime())) {
    throw new Error('Calendar date resolution requires a valid current time.');
  }
  new Intl.DateTimeFormat('en', { timeZone }).format(now);
  const today = datePartsInTimeZone(now, timeZone);
  const dates: ResolvedCalendarDate[] = [];
  const pushDate = (expression: string, date: DateParts | null, flags: string[] = []) => {
    if (date) {
      const value = formatCalendarDate(date);
      if (dates.some((entry) => entry.date === value)) return;
      dates.push({
        expression,
        date: value,
        weekday: calendarWeekday(date),
        flags: [...flags, ...dateFlags(date, today)],
      });
    } else {
      dates.push({ expression, date: null, flags });
    }
  };

  for (const match of message.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)) {
    const [year, month, day] = match[0].split('-').map(Number);
    const date = new Date(Date.UTC(year!, month! - 1, day));
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() + 1 !== month ||
      date.getUTCDate() !== day
    ) {
      pushDate(match[0], null, ['date_does_not_exist']);
    } else {
      pushDate(match[0], { year: year!, month: month!, day: day! });
    }
  }

  const monthDayPattern = /\b(january|february|march|april|may|june|july|august|september|sept|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/gi;
  const explicitMonthDays = [...message.matchAll(monthDayPattern)];
  const sharedYear = Number(explicitMonthDays.find((match) => match[3])?.[3] ?? today.year);
  for (const match of explicitMonthDays) {
    const month = MONTHS[match[1]!.toLowerCase()]!;
    const day = Number(match[2]);
    const year = Number(match[3] ?? sharedYear);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) {
      pushDate(match[0], null, ['date_does_not_exist']);
    } else {
      pushDate(match[0], { year, month, day });
    }
  }

  const relativeDay = /\b(today|tomorrow|day after tomorrow|yesterday)\b/i.exec(message);
  if (relativeDay) {
    const offset = relativeDay[1]!.toLowerCase() === 'tomorrow' ? 1
      : relativeDay[1]!.toLowerCase() === 'day after tomorrow' ? 2
        : relativeDay[1]!.toLowerCase() === 'yesterday' ? -1
          : 0;
    pushDate(relativeDay[0], addDays(today, offset));
  }

  const monthDayOrdinal = /\b(?:the\s+)?(\d{1,2})(st|nd|rd|th)\b/gi;
  const ordinalDates: Array<{ expression: string; date: DateParts }> = [];
  for (const match of message.matchAll(monthDayOrdinal)) {
    const day = Number(match[1]);
    if (day < 1 || day > 31) continue;
    const prefix = message.slice(Math.max(0, match.index! - 20), match.index!).toLowerCase();
    const monthContext = [...prefix.matchAll(/\b(january|february|march|april|may|june|july|august|september|sept|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\b/g)].at(-1)?.[1];
    if (monthContext) continue;
    const monthContextPattern = /\bnext\s+month\b/i.test(prefix)
      ? addCalendarMonths({ ...today, day: 1 }, 1)
      : today;
    const year = monthContextPattern.year;
    const month = monthContextPattern.month;
    const candidate = new Date(Date.UTC(year, month - 1, day));
    if (candidate.getUTCMonth() + 1 !== month || candidate.getUTCDate() !== day) {
      pushDate(match[0], null, ['date_does_not_exist']);
      continue;
    }
    const date = { year, month, day };
    ordinalDates.push({ expression: match[0], date });
    pushDate(match[0], date);
  }

  const lastWorkingDay = /\blast working day of (?:this |the )?month\b/i.exec(message);
  const lastDay = /\blast day of (?:this |the )?month\b/i.exec(message);
  if (lastWorkingDay || lastDay) {
    const lastDate = new Date(Date.UTC(today.year, today.month, 0)).getUTCDate();
    let date = { year: today.year, month: today.month, day: lastDate };
    if (lastWorkingDay) {
      while (
        [0, 6].includes(new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay()) ||
        isKenyanPublicHoliday(date)
      ) {
        date = addDays(date, -1);
      }
    }
    pushDate((lastWorkingDay ?? lastDay)![0], date);
  }

  const weekdays = [...message.matchAll(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/gi)];
  const weekdayIndexes = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  for (const match of weekdays) {
    const weekday = match[1]!.toLowerCase();
    const beforeAnchor = /\bbefore\b/i.test(message.slice(match.index! + match[0].length));
    if (beforeAnchor && ordinalDates.length > 0) {
      const anchor = ordinalDates[0]!.date;
      let date = addDays(anchor, -1);
      while (date.year === anchor.year && date.month === anchor.month &&
        weekdayIndexes[new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay()] !== weekday) {
        date = addDays(date, -1);
      }
      if (weekdayIndexes[new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay()] === weekday) {
        pushDate(match[0], date);
      } else {
        pushDate(match[0], null, ['date_expression_ambiguous']);
      }
      continue;
    }
    if (dates.some((entry) => entry.weekday?.toLowerCase() === weekday)) continue;
    const prefix = message.slice(Math.max(0, match.index! - 12), match.index!);
    const weekMode = /\b(next|this|last)\s+week\s*$/i.exec(prefix)?.[1]?.toLowerCase();
    if (weekMode) {
      const todayDay = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
      const mondayOffset = (todayDay + 6) % 7;
      const targetWeekday = weekdayIndexes.indexOf(weekday);
      const targetOffset = (targetWeekday + 6) % 7;
      const weekAdjustment = weekMode === 'next' ? 7 : weekMode === 'last' ? -7 : 0;
      pushDate(
        `${weekMode} week ${match[0]}`,
        addDays(today, -mondayOffset + weekAdjustment + targetOffset),
      );
      continue;
    }
    const mode = /\bnext\s*$/i.test(prefix) ? 'next'
      : /\bthis\s*$/i.test(prefix) ? 'this'
        : undefined;
    const currentDay = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
    const targetDay = weekdayIndexes.indexOf(weekday);
    let offset = (targetDay - currentDay + 7) % 7;
    if (mode === 'next' || offset === 0 && mode !== 'this') offset = offset || 7;
    const date = addDays(today, offset);
    pushDate(mode ? `${mode} ${match[0]}` : match[0], date);
  }

  const timeTokens = parseClockTimes(message);
  for (const entry of dates) {
    if (entry.date && timeTokens[0]?.time) {
      const date = {
        year: Number(entry.date.slice(0, 4)),
        month: Number(entry.date.slice(5, 7)),
        day: Number(entry.date.slice(8, 10)),
      };
      entry.flags = [...new Set([...entry.flags, ...dateFlags(date, today, timeTokens[0].time)])];
    }
  }
  return {
    timeZone,
    asOfDate: formatCalendarDate(today),
    dates,
    times: timeTokens,
  };
}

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

export type ConvertedCalendarTime = {
  date: string;
  time: string;
};

export function convertCalendarTimeZone(
  date: string,
  time: string,
  sourceTimeZone: string,
  targetTimeZone: string,
): ConvertedCalendarTime {
  const dateParts = parseDate(date, 'date');
  const timeMatch = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!timeMatch) throw new Error('Calendar time must use HH:mm format.');
  const instant = new Date(zonedDateTime(
    dateParts,
    Number(timeMatch[1]),
    sourceTimeZone,
    Number(timeMatch[2]),
  ));
  const representedSourceTime = getZonedDateParts(instant, sourceTimeZone);
  if (
    representedSourceTime.year !== dateParts.year ||
    representedSourceTime.month !== dateParts.month ||
    representedSourceTime.day !== dateParts.day ||
    representedSourceTime.hour !== Number(timeMatch[1]) ||
    representedSourceTime.minute !== Number(timeMatch[2])
  ) {
    throw new Error('The requested local time does not exist in the source timezone.');
  }
  const converted = getZonedDateParts(instant, targetTimeZone);
  return {
    date: formatDateParts(converted),
    time: `${String(converted.hour).padStart(2, '0')}:${String(converted.minute).padStart(2, '0')}`,
  };
}

const CUSTOMER_TIME_ZONES: Array<{
  expression: RegExp;
  timeZone: string;
  label: string;
}> = [
  { expression: /\b(?:UK|United Kingdom|Britain|British|London|Manchester)\s+time\b|\b(?:in|from)\s+(?:the\s+)?(?:UK|United Kingdom|Britain|London|Manchester)\b/i, timeZone: 'Europe/London', label: 'UK time' },
  { expression: /\b(?:Dubai|United Arab Emirates|UAE)\s+time\b|\b(?:in|from)\s+(?:Dubai|the UAE|United Arab Emirates)\b/i, timeZone: 'Asia/Dubai', label: 'Dubai time' },
  { expression: /\b(?:New York|New York City|Eastern time|ET)\b/i, timeZone: 'America/New_York', label: 'New York time' },
  { expression: /\b(?:Los Angeles|Pacific time|PT)\b/i, timeZone: 'America/Los_Angeles', label: 'Los Angeles time' },
  { expression: /\b(?:Toronto|Eastern Canada)\b/i, timeZone: 'America/Toronto', label: 'Toronto time' },
  { expression: /\b(?:Sydney|Australia\/Sydney)\b/i, timeZone: 'Australia/Sydney', label: 'Sydney time' },
];

export type CustomerCalendarWindow = {
  date: string;
  startTime: string;
  endTime: string;
  timeZone: string;
  timeZoneLabel: string;
  nairobiDate: string;
  nairobiStartTime: string;
  nairobiEndTime: string;
};

function parseCustomerClock(hourValue: string, minuteValue?: string, suffixValue?: string) {
  let hour = Number(hourValue);
  const minute = minuteValue ?? '00';
  const suffix = suffixValue?.toLowerCase();
  if (suffix) {
    hour %= 12;
    if (suffix.startsWith('p')) hour += 12;
  } else if (hour < 1 || hour > 12) {
    return `${String(hour).padStart(2, '0')}:${minute}`;
  }
  return `${String(hour).padStart(2, '0')}:${minute}`;
}

export function resolveCustomerCalendarWindow(
  message: string,
  now = new Date(),
): CustomerCalendarWindow | undefined {
  const zone = CUSTOMER_TIME_ZONES.find(({ expression }) => expression.test(message));
  if (!zone) return undefined;
  const timeRange = /\b(?:between\s+)?(1[0-2]|0?[1-9]|[01]\d|2[0-3])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)?\s*(?:to|and|[-–])\s*(1[0-2]|0?[1-9]|[01]\d|2[0-3])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)?\b/i.exec(message);
  if (!timeRange) return undefined;

  const startSuffix = timeRange[3] ?? timeRange[6];
  const endSuffix = timeRange[6] ?? timeRange[3];
  const startTime = parseCustomerClock(timeRange[1]!, timeRange[2], startSuffix);
  const endTime = parseCustomerClock(timeRange[4]!, timeRange[5], endSuffix);
  if (startTime >= endTime) return undefined;

  const resolvedDate = resolveCalendarDateExpressions(message, zone.timeZone, now)
    .dates.find(({ date }) => date !== null)?.date;
  if (!resolvedDate) return undefined;

  const nairobiStart = convertCalendarTimeZone(resolvedDate, startTime, zone.timeZone, config.appTimeZone);
  const nairobiEnd = convertCalendarTimeZone(resolvedDate, endTime, zone.timeZone, config.appTimeZone);
  return {
    date: resolvedDate,
    startTime,
    endTime,
    timeZone: zone.timeZone,
    timeZoneLabel: zone.label,
    nairobiDate: nairobiStart.date,
    nairobiStartTime: nairobiStart.time,
    nairobiEndTime: nairobiEnd.time,
  };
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
