import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { logger } from '../../lib/logger.js';
import { config } from '../../config.js';
import { GoogleAuthError } from '../../modules/google/google.service.js';
import { getGoogleRequestUrl } from '../../modules/google/google-api-logger.js';
import { googleFailure } from './shared.js';
import type { AppRouteContext } from './types.js';

export async function registerGoogleCalendarRoute(api: FastifyInstance, context: AppRouteContext) {
  const {
    calendarService,
  } = context;
  api.get(
    '/api/google/calendar/events',
    {
      schema: {
        tags: ['Google'],
        summary: 'List events from the primary Google Calendar',
        description:
          `Reads Calendar events using Vico AI’s connected Google account. Supports relative periods and inclusive YYYY-MM-DD date ranges; defaults to upcoming events and ${config.appTimeZone} timezone.`,
        querystring: {
          type: 'object',
          properties: {
            period: {
              type: 'string',
              enum: [
                'yesterday', 'today', 'this_morning', 'this_afternoon', 'tonight',
                'tomorrow', 'this_week', 'this_weekend', 'next_week', 'last_week', 'this_month',
                'last_month', 'next_month', 'upcoming',
              ],
              default: 'upcoming',
            },
            timeZone: {
              type: 'string',
              default: config.appTimeZone,
              example: config.appTimeZone,
            },
            startDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
            endDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean', example: true },
              tool: { type: 'string', example: 'calendar_lookup' },
              data: {
                type: 'object',
                properties: {
                  events: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string', example: 'abc123' },
                        summary: { type: 'string', example: 'Project review' },
                        description: { type: 'string', example: 'Weekly project review.' },
                        start: { type: 'string', example: '2026-11-21T09:00:00+03:00' },
                        end: { type: 'string', example: '2026-11-21T10:00:00+03:00' },
                        location: { type: 'string', example: 'Nairobi' },
                        status: { type: 'string', example: 'confirmed' },
                        organizer: { type: 'string', example: 'Project Lead' },
                        attendeeCount: { type: 'integer', example: 3 },
                        myResponseStatus: { type: 'string', example: 'accepted' },
                      },
                      required: ['id'],
                      additionalProperties: false,
                    },
                  },
                },
                required: ['events'],
              },
            },
            required: ['success', 'tool', 'data'],
          },
          '4xx': {
            type: 'object',
            properties: {
              success: { type: 'boolean', example: false },
              tool: { type: 'string', example: 'calendar_lookup' },
              error: {
                type: 'object',
                properties: {
                  code: { type: 'string', example: 'GOOGLE_AUTHENTICATION_ERROR' },
                  message: { type: 'string', example: 'Google authorization failed.' },
                },
                required: ['code', 'message'],
              },
            },
            required: ['success', 'tool', 'error'],
          },
          502: {
            type: 'object',
            properties: {
              success: { type: 'boolean', example: false },
              tool: { type: 'string', example: 'calendar_lookup' },
              error: {
                type: 'object',
                properties: {
                  code: { type: 'string', example: 'GOOGLE_CALENDAR_ERROR' },
                  message: { type: 'string', example: 'Unable to retrieve calendar events.' },
                },
                required: ['code', 'message'],
              },
            },
            required: ['success', 'tool', 'error'],
          },
        },
      },
    },
    async (request, reply) => {
      const queryResult = z.object({
        period: z.enum([
          'yesterday', 'today', 'this_morning', 'this_afternoon', 'tonight',
          'tomorrow', 'this_week', 'this_weekend', 'next_week', 'last_week', 'this_month',
          'last_month', 'next_month', 'upcoming',
        ]).default('upcoming'),
        timeZone: z.string().min(1).default(config.appTimeZone),
        startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      }).superRefine((value, context) => {
        const validDate = (date: string) => {
          const parsed = new Date(`${date}T00:00:00.000Z`);
          return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
        };
        if (value.startDate && !validDate(value.startDate)) {
          context.addIssue({ code: 'custom', path: ['startDate'], message: 'Invalid start date.' });
        }
        if (value.endDate && !validDate(value.endDate)) {
          context.addIssue({ code: 'custom', path: ['endDate'], message: 'Invalid end date.' });
        }
        if (value.endDate && !value.startDate) {
          context.addIssue({ code: 'custom', path: ['endDate'], message: 'endDate requires startDate.' });
        }
        if (value.startDate && value.endDate && value.endDate < value.startDate) {
          context.addIssue({ code: 'custom', path: ['endDate'], message: 'endDate must not precede startDate.' });
        }
      }).safeParse(request.query);
      if (!queryResult.success) {
        return reply.code(400).send({
          success: false,
          tool: 'calendar_lookup',
          error: {
            code: 'INVALID_CALENDAR_QUERY',
            message: 'Calendar query parameters are invalid.',
          },
        });
      }
      const query = queryResult.data;
      try {
        new Intl.DateTimeFormat('en', { timeZone: query.timeZone }).format(new Date());
      } catch (error) {
        if (!(error instanceof RangeError)) {
          throw error;
        }
        return reply.code(400).send({
          success: false,
          tool: 'calendar_lookup',
          error: {
            code: 'INVALID_TIME_ZONE',
            message: 'The requested time zone is not valid.',
          },
        });
      }
      try {
        const events = await calendarService.listEvents(query);
        return {
          success: true,
          tool: 'calendar_lookup',
          data: { events },
        };
      } catch (error) {
        const failure = googleFailure(error, 'calendar_lookup');
        const requestUrl = getGoogleRequestUrl(error);
        logger.error(
          {
            operation: 'calendar.events.list',
            failureCode: failure.result.error.code,
            statusCode: failure.statusCode,
            failureSource: error instanceof GoogleAuthError
              ? 'local_auth'
              : requestUrl
                ? 'google_api'
                : 'unknown',
            failureMessage: error instanceof Error ? error.message : String(error),
            googleRequestSent: requestUrl !== undefined,
            requestUrl: requestUrl ?? null,
          },
          'Google Calendar lookup failed',
        );
        return reply.code(failure.statusCode).send(failure.result);
      }
    },
  );

}
