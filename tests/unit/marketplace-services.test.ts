import { expect, it, vi } from 'vitest';
import { marketplaceQuery, publishedMarketplace } from '../../src/application/services/published-marketplace.ts';

it('filters published service and industry establishments by the exact Services code', async () => {
  const query = vi.fn(async (_sql: string, _args: unknown[]) => ({ rows: [{ total: 0, items: [] }] }));
  await publishedMarketplace(query).list(marketplaceQuery.parse({ activity: 'Services' }));
  expect(query.mock.calls[0][1][3]).toBe('Services');
});

it('provides both Services labels in the public activity facet', async () => {
  const market = publishedMarketplace(async () => ({
    rows: [{ kind: 'activity', value: { code: 'Services', name: 'Services', count: 1 } }],
  }));
  expect((await market.facets()).activities).toEqual([{
    code: 'Services', name: 'Services et industries', count: 1,
    labels: { fr: 'Services et industries', en: 'Services and industry' },
  }]);
});
