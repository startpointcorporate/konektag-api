import { describe, expect, it, vi } from 'vitest';
import { publishedMarketplace } from '../../src/application/services/published-marketplace.ts';
import {
  marketplaceIndexability,
  toPublicProfile,
  type MarketplaceClassification,
  type ProjectionRow,
} from '../../src/application/marketplace-transactions/published-profiles.ts';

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

describe('Marketplace indexability contract', () => {
  it.each([
    ['merchant', true],
    ['test', false],
    ['demo', true],
    ['draft', false],
    ['unknown', false],
  ] satisfies [MarketplaceClassification, boolean][])('%s classification has explicit indexability %s', (classification, isIndexable) => {
    expect(marketplaceIndexability(projection(classification).snapshot)).toEqual({ classification, isIndexable });
  });

  it.each([
    [{}, 'missing'],
    [{ indexability: {} }, 'missing classification'],
    [{ indexability: { classification: 'future-value' } }, 'unsupported classification'],
    [null, 'null snapshot'],
  ])('maps %s (%s) conservatively to unknown', (snapshot, _label) => {
    expect(marketplaceIndexability(snapshot)).toEqual({ classification: 'unknown', isIndexable: false });
  });

  it('preserves the published-only wire format when neither projection has metadata', async () => {
    const row = projection('merchant');
    const legacy = { ...row, snapshot: { establishment_name: 'Fixture', activities: [] } };
    const query = vi.fn(async () => ({ rows: [{ total: 1, items: [{ ...legacy, name: 'Fixture', lat: null, lng: null }] }] }));
    const listing = await publishedMarketplace(query).list({ sort: 'name', page: 1, limit: 24 });
    for (const profile of [listing.items[0], toPublicProfile(legacy)]) {
      expect(JSON.parse(JSON.stringify(profile))).not.toHaveProperty('indexability');
    }
    for (const indexability of [null, {}, { classification: 'unknown' }, { classification: 'future' }]) {
      expect(toPublicProfile({ ...row, snapshot: { ...row.snapshot, indexability } }).indexability)
        .toEqual({ classification: 'unknown', isIndexable: false });
    }
  });

  it('does not infer classification from false-positive names or slugs', () => {
    expect(toPublicProfile(projection('merchant')).indexability).toEqual({ classification: 'merchant', isIndexable: true });
    expect(toPublicProfile(projection('demo', 'Recette du Marché', 'draft-test-recette')).indexability)
      .toEqual({ classification: 'demo', isIndexable: true });
  });

  it('publishes the identical DTO on listing and detail mapping', async () => {
    const row = projection('test');
    const detail = toPublicProfile(row);
    const query = vi.fn(async () => ({ rows: [{ total: 1, items: [{ ...row, name: row.snapshot.establishment_name, lat: null, lng: null }] }] }));
    const listing = await publishedMarketplace(query).list({ sort: 'name', page: 1, limit: 24 });
    expect(listing.items[0].indexability).toEqual(detail.indexability);
    expect(listing.items[0].indexability).toEqual({ classification: 'test', isIndexable: false });
  });
});
