import { randomUUID } from 'node:crypto';

export type MemoryRecord = {
  id: string;
  userId: string;
  factText: string;
  memoryDomain: 'personal' | 'work' | 'shared';
  confidence: number;
  sourceType: string;
  createdAt: string;
};

const MEMORY_SEARCH_STOP_WORDS = new Set([
  'about', 'and', 'are', 'can', 'do', 'for', 'have', 'how', 'i', 'in', 'is',
  'it', 'me', 'my', 'of', 'on', 'or', 'please', 'tell', 'that', 'the', 'this',
  'to', 'what', 'when', 'where', 'which', 'who', 'would', 'you',
]);

export class MemoryService {
  private readonly store: MemoryRecord[] = [];

  async addMemory(input: { userId: string; factText: string; memoryDomain?: MemoryRecord['memoryDomain']; sourceType?: string }) {
    const record: MemoryRecord = {
      id: randomUUID(),
      userId: input.userId,
      factText: input.factText,
      memoryDomain: input.memoryDomain ?? 'personal',
      confidence: 0.92,
      sourceType: input.sourceType ?? 'conversation',
      createdAt: new Date().toISOString(),
    };

    this.store.push(record);
    return record;
  }

  async search(userId: string, query: string) {
    const trimmed = query.trim();
    if (!trimmed) {
      return [];
    }

    const terms = [...new Set(trimmed.toLowerCase().match(/[a-z0-9]+/g) ?? [])]
      .filter((term) => term.length >= 3 && !MEMORY_SEARCH_STOP_WORDS.has(term));
    if (terms.length === 0) return [];

    return this.store
      .filter((record) => record.userId === userId)
      .map((record) => {
        const fact = record.factText.toLowerCase();
        const matchedTermCount = terms.filter((term) => fact.includes(term)).length;
        return { record, matchedTermCount };
      })
      .filter(({ matchedTermCount }) => matchedTermCount > 0)
      .sort((left, right) =>
        right.matchedTermCount - left.matchedTermCount ||
        right.record.createdAt.localeCompare(left.record.createdAt))
      .map(({ record }) => record)
      .slice(0, 5);
  }
}
