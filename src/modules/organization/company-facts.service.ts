import { eq } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { verifiedCompanyFacts } from '../../db/schema.js';
import {
  validateCompanyFacts,
  type VerifiedCompanyFacts,
} from './company-facts.js';

const COMPANY_FACTS_ID = 'default';

export type CompanyFactsServiceContract = Pick<
  CompanyFactsService,
  'getFacts' | 'saveFacts'
>;

export class CompanyFactsService {
  async getFacts(): Promise<VerifiedCompanyFacts> {
    const [row] = await db.select({ facts: verifiedCompanyFacts.facts })
      .from(verifiedCompanyFacts)
      .where(eq(verifiedCompanyFacts.id, COMPANY_FACTS_ID))
      .limit(1);
    if (!row) {
      throw new Error('Verified company facts are missing; apply the company-facts migration.');
    }
    validateCompanyFacts(row.facts);
    return row.facts;
  }

  async saveFacts(facts: VerifiedCompanyFacts) {
    validateCompanyFacts(facts);
    await db.insert(verifiedCompanyFacts)
      .values({ id: COMPANY_FACTS_ID, facts, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: verifiedCompanyFacts.id,
        set: { facts, updatedAt: new Date() },
      });
  }
}
