import { afterEach, describe, expect, it, vi } from "vitest";
import entries from "../../config/marketplace.dev.json";
import type { ProjectionRow } from "../../src/application/marketplace-transactions/published-profiles.ts";

const projection = (classification: unknown, name = 'Maison Test & Démo', slug = 'test-demo-market'): ProjectionRow => ({
  establishment_id: '11111111-1111-4111-8111-111111111111',
  source_site: 'congo.erp.konektag.eu',
  slug,
  publication_version: 1,
  status: 'Published',
  snapshot: {
    establishment_name: name,
    indexability: { classification },
    activities: [],
  },
  capabilities: [],
  delivered_at: '2026-12-17T00:00:00.000Z',
});

async function load(raw: string | undefined) {
  vi.resetModules();
  vi.stubEnv('MARKETPLACE_INDEXABILITY_JSON', raw);
  const profiles = await import('../../src/application/marketplace-transactions/published-profiles.ts');
  const service = await import('../../src/application/services/published-marketplace.ts');
  return { ...profiles, ...service };
}
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.resetModules(); });

describe('Marketplace API registry', () => {
  it('uses the 14 approved UUIDs on both endpoints across republication', async () => {
    const { publishedMarketplace, toPublicProfile } = await load(JSON.stringify(entries));
    const rows = entries.map(({ establishmentId }, i) => ({
      ...projection('merchant', 'Test', 'draft-demo-' + i),
      establishment_id: establishmentId, name: 'Test', lat: null, lng: null,
    }));
    const query = vi.fn(async () => ({ rows: [{ total: rows.length, items: rows }] }));
    const listing = await publishedMarketplace(query).list({ sort: 'name', page: 1, limit: 24 });
    expect(entries.map(e => e.classification).sort()).toEqual([
      'demo', 'demo', 'merchant', ...Array(10).fill('test'), 'unknown',
    ]);
    entries.forEach(({ classification }, i) => {
      const expected = { classification, isIndexable: ['merchant', 'demo'].includes(classification) };
      expect(listing.items[i].indexability).toEqual(expected);
      expect(toPublicProfile(rows[i]).indexability).toEqual(expected);
      expect(toPublicProfile({ ...rows[i], publication_version: 2, slug: 'renamed-' + i,
        snapshot: { establishment_name: 'Other', activities: [] } }).indexability).toEqual(expected);
    });
    expect(toPublicProfile(projection('merchant')).indexability).toEqual({ classification: 'unknown', isIndexable: false });
  });

  it.each([undefined, '{', '{}', JSON.stringify([entries[4], entries[4]]),
    JSON.stringify([{ ...entries[4], classification: 'future' }]),
    JSON.stringify([{ ...entries[4], establishmentId: 'slug' }])])('fails closed for missing or invalid configuration %#', async raw => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { toPublicProfile } = await load(raw);
    expect(toPublicProfile({ ...projection('merchant'), establishment_id: entries[4].establishmentId }).indexability)
      .toEqual({ classification: 'unknown', isIndexable: false });
  });

  it('keeps draft non-indexable', async () => {
    const { marketplaceIndexability } = await load(JSON.stringify([{ ...entries[0], classification: 'draft' }]));
    expect(marketplaceIndexability(entries[0].establishmentId.toUpperCase()))
      .toEqual({ classification: 'draft', isIndexable: false });
  });
});
