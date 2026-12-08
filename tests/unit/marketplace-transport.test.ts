import { expect, it, vi } from 'vitest';
import { marketplaceQuery, publishedMarketplace } from '../../src/application/services/published-marketplace.ts';

it('filters published freight establishments by the exact Transport code', async () => {
  const query = vi.fn(async (_sql: string, _args: unknown[]) => ({ rows: [{ total: 0, items: [] }] }));
  await publishedMarketplace(query).list(marketplaceQuery.parse({ activity: 'Transport' }));
  expect(query.mock.calls[0][1][3]).toBe('Transport');
});

it('provides both Transport labels in the public activity facet', async () => {
  const market = publishedMarketplace(async () => ({
    rows: [{ kind: 'activity', value: { code: 'Transport', name: 'Transport', count: 1 } }],
  }));
  expect((await market.facets()).activities).toEqual([{
    code: 'Transport', name: 'Transport de marchandises', count: 1,
    labels: { fr: 'Transport de marchandises', en: 'Freight transport' },
  }]);
});
