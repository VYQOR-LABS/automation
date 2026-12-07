import { z } from 'zod';

export const gmailSearchArgumentsSchema = z.object({
  query: z.string().max(500).optional()
    .describe('Gmail search query. Prefer a concise query with relevant search operators.'),
  searchQueries: z.array(z.string().min(1).max(500)).max(8).optional()
    .describe('Independent focused Gmail queries, with a separate query for each important topic when needed.'),
  searchTerms: z.array(z.string().min(1).max(100)).max(8).optional(),
  requestedTopics: z.array(z.string().min(1).max(100)).max(8).optional()
    .describe('User-requested subjects to use for relevance evaluation.'),
  requestedEntities: z.array(z.string().min(1).max(100)).max(8).optional()
    .describe('Named people and organizations explicitly relevant to the request.'),
  maxResults: z.number().int().min(1).max(10).optional(),
  requiresFullContent: z.boolean().optional(),
}).strict();

export const gmailSearchParameters = z.toJSONSchema(gmailSearchArgumentsSchema);
