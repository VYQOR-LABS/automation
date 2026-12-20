import { closeDatabase } from '../src/db/client.js';
import { getSafeErrorDetails } from '../src/lib/error-details.js';
import { logger } from '../src/lib/logger.js';
import { WebsiteKnowledgeCrawler } from '../src/modules/organization/website-knowledge.js';
import { WebsiteKnowledgeService } from '../src/modules/organization/website-knowledge.service.js';

try {
  const crawl = await new WebsiteKnowledgeCrawler().crawl();
  const stored = await new WebsiteKnowledgeService().saveCrawl(crawl);
  const facts = crawl.pages.flatMap(({ facts: pageFacts }) => pageFacts);
  console.log(JSON.stringify({
    pagesRead: stored.pagesRead,
    factsStored: stored.factsStored,
    shareable: facts.filter(({ status }) => status === 'shareable').length,
    needsReview: facts.filter(({ status }) => status === 'needs_review').length,
    ignoredInstructions: stored.instructionsIgnored,
    blockedByRobots: crawl.blockedUrls,
    pageLimitReached: crawl.pageLimitReached,
    facts: facts.map(({ sourceUrl, sourceTitle, category, content, status }) => ({
      sourceUrl,
      sourceTitle,
      category,
      status,
      content,
    })),
  }, null, 2));
  process.exitCode = 0;
} catch (error) {
  logger.error({
    ...getSafeErrorDetails(error),
  }, 'website_knowledge.crawl_failed');
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
