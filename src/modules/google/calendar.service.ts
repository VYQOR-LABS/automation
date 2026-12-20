import { google } from 'googleapis';
import type { calendar_v3 } from 'googleapis';
import { config } from '../../config.js';
import { ApprovalService } from '../tools/approval.service.js';
import { logGoogleApiRequest } from './google-api-logger.js';
import { GoogleAuthService } from './google.service.js';
import { getCalendarLookupTimeRange } from './calendar/time-range.js';
import type { CalendarLookupOptions } from './calendar/time-range.js';

export {
  getCalendarLookupTimeRange,
  getRelativeCalendarDateRange,
  resolveCalendarDateExpressions,
  resolveWeekdayCalendarDate,
} from './calendar/time-range.js';
export type {
  CalendarDateResolution,
  CalendarLookupOptions,
  CalendarLookupPeriod,
  ResolvedCalendarDate,
} from './calendar/time-range.js';

type CalendarEventResult = {
  id: string;
  recurringEventId?: string;
  originalStartTime?: string;
  recurrence?: string[];
  summary?: string;
  description?: string;
  start?: string;
  end?: string;
  location?: string;
  status?: string;
  transparency?: string;
  organizer?: string;
  attendeeCount?: number;
  myResponseStatus?: string;
};

type CalendarListResponse = {
  data: {
    items?: calendar_v3.Schema$Event[] | null;
    nextPageToken?: string | null;
  };
  status?: number;
};

type CalendarListRequest = (
  params: calendar_v3.Params$Resource$Events$List,
) => Promise<CalendarListResponse>;

export class CalendarService {
  constructor(
    private readonly approvalService = new ApprovalService(
      config.features.approvalsEnabled,
      config.approvalTtlMs,
    ),
    private readonly googleAuthService: Pick<GoogleAuthService, 'getAuthenticatedGoogleClient'> =
      new GoogleAuthService(),
    private readonly calendarListRequest?: CalendarListRequest,
  ) {}

  async createEvent(event: calendar_v3.Schema$Event) {
    const start = event.start?.dateTime ?? event.start?.date;
    const end = event.end?.dateTime ?? event.end?.date;
    if (
      !event.summary?.trim() ||
      typeof start !== 'string' ||
      typeof end !== 'string' ||
      !Number.isFinite(Date.parse(start)) ||
      !Number.isFinite(Date.parse(end)) ||
      Date.parse(end) <= Date.parse(start)
    ) {
      throw new Error('Calendar events require a title and valid start/end times.');
    }

    const response = await logGoogleApiRequest({
      service: 'calendar',
      operation: 'events.insert',
      calendarId: 'primary',
      request: async () => (await this.getCalendar()).events.insert({
        calendarId: 'primary',
        requestBody: event,
      }),
    });

    return response.data;
  }

  async getEvent(eventId: string) {
    const response = await logGoogleApiRequest({
      service: 'calendar',
      operation: 'events.get',
      calendarId: 'primary',
      request: async () => (await this.getCalendar()).events.get({
        calendarId: 'primary',
        eventId,
      }),
    });

    return response.data;
  }

  async updateEvent(
    eventId: string,
    event: calendar_v3.Schema$Event,
    userId: string,
  ) {
    const policy = await this.approvalService.evaluate({
      userId,
      toolName: 'calendar_update',
      payload: {
        calendarId: 'primary',
        eventId,
        changes: event,
      },
    });
    if (!policy.approved) {
      return policy;
    }

    const response = await logGoogleApiRequest({
      service: 'calendar',
      operation: 'events.patch',
      calendarId: 'primary',
      request: async () => (await this.getCalendar()).events.patch({
        calendarId: 'primary',
        eventId,
        requestBody: event,
      }),
    });

    return response.data;
  }

  async deleteEvent(eventId: string, userId: string) {
    const policy = await this.approvalService.evaluate({
      userId,
      toolName: 'calendar_delete',
      payload: { calendarId: 'primary', eventId },
    });
    if (!policy.approved) {
      return policy;
    }

    await logGoogleApiRequest({
      service: 'calendar',
      operation: 'events.delete',
      calendarId: 'primary',
      request: async () => (await this.getCalendar()).events.delete({
        calendarId: 'primary',
        eventId,
      }),
    });
  }

  async listUpcomingEvents(maxResults = 5) {
    return this.listEvents(
      { period: 'upcoming' },
      maxResults,
      maxResults,
    );
  }

  async listEvents(
    options: CalendarLookupOptions = {},
    maxResults = 2500,
    maxEventCount = Number.POSITIVE_INFINITY,
  ): Promise<CalendarEventResult[]> {
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 2500) {
      throw new Error('Calendar maxResults must be between 1 and 2500.');
    }

    const { timeMin, timeMax } = getCalendarLookupTimeRange(options);
    const calendar = this.calendarListRequest
      ? undefined
      : await this.getCalendar();
    const events: CalendarEventResult[] = [];
    let pageToken: string | undefined;

    do {
      const response = await logGoogleApiRequest({
        service: 'calendar',
        operation: 'events.list',
        calendarId: 'primary',
        request: () => {
          const params = {
            calendarId: 'primary',
            timeMin,
            ...(timeMax ? { timeMax } : {}),
            timeZone: options.timeZone ?? config.appTimeZone,
            ...(options.q ? { q: options.q } : {}),
            singleEvents: true,
            orderBy: 'startTime',
            maxResults,
            ...(pageToken ? { pageToken } : {}),
          };
          return this.calendarListRequest
            ? this.calendarListRequest(params)
            : calendar!.events.list(params);
        },
        getResultCount: (data) => data.items?.length ?? 0,
      });

      for (const event of response.data.items ?? []) {
        if (!event.id) {
          continue;
        }
        const selfAttendee = event.attendees?.find((attendee) => attendee.self);
        events.push({
          id: event.id,
          ...(event.summary ? { summary: event.summary } : {}),
          ...(event.description ? { description: event.description } : {}),
          ...(event.start?.dateTime || event.start?.date
            ? { start: event.start.dateTime ?? event.start.date! }
            : {}),
          ...(event.end?.dateTime || event.end?.date
            ? { end: event.end.dateTime ?? event.end.date! }
            : {}),
          ...(event.location ? { location: event.location } : {}),
          ...(event.status ? { status: event.status } : {}),
          ...(event.transparency ? { transparency: event.transparency } : {}),
          ...(event.recurringEventId ? { recurringEventId: event.recurringEventId } : {}),
          ...(event.originalStartTime?.dateTime || event.originalStartTime?.date
            ? { originalStartTime: event.originalStartTime.dateTime ?? event.originalStartTime.date! }
            : {}),
          ...(event.recurrence ? { recurrence: event.recurrence } : {}),
          ...(event.organizer?.displayName
            ? { organizer: event.organizer.displayName }
            : {}),
          ...(event.attendees ? { attendeeCount: event.attendees.length } : {}),
          ...(selfAttendee?.responseStatus
            ? { myResponseStatus: selfAttendee.responseStatus }
            : {}),
        });
      }

      pageToken = response.data.nextPageToken ?? undefined;
    } while (pageToken && events.length < maxEventCount);

    return events;
  }

  private async getCalendar() {
    const authClient = await this.googleAuthService.getAuthenticatedGoogleClient();
    return google.calendar({ version: 'v3', auth: authClient });
  }
}
