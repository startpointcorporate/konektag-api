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

it('groups Pointe-Noire aliases in Congo and filters on all of them before pagination', async () => {
  const id = '4e2e5f42-f781-49b8-a16e-08e5c0d608d8';
  const bzv = '5b253c9c-c9db-4178-949e-e6d75c811dfe';
  const geography = (country:string,city:string,count:number) => ({
    kind:'geography', value:{country,city,name:'Pointe-noire',count},
  });
  const query = vi.fn(async (_sql:string, params:unknown[]) => params.length
    ? {rows:[{total:1,items:[{delivered_at:'2026-01-01',establishment_id:id,snapshot:{country_code:'CG',city_id:'PNR',city_name:'Pointe-noire'},slug:'example'}]}]}
    : {rows:[geography('CG','PNR',1),geography('CG',id,8),geography('CG','Pointe-noire',1),
      geography('CG',bzv,3),geography('FR','PNR',1),geography('FR','distinct',1)]});
  const market = publishedMarketplace(query);
  const { countries } = await market.facets();
  expect(countries[0]).toEqual({code:'CG',count:13,cities:[
    {id:bzv,name:'Brazzaville',count:3},{id,name:'Pointe-Noire',count:10},
  ]});
  expect(countries[1].cities).toHaveLength(2);
  for (const city of [id,'PNR','Pointe-noire']) {
    const page = await market.list(marketplaceQuery.parse({country:'CG',city,limit:1}));
    expect(query.mock.calls.at(-1)![1][2]).toEqual(expect.arrayContaining([id,'PNR','Pointe-noire']));
    expect(page.items[0].city).toEqual({id,name:'Pointe-Noire',slug:'pointe-noire'});
  }
  await market.list(marketplaceQuery.parse({country:'FR',city:'PNR'}));
  expect(query.mock.calls.at(-1)![1][2]).toEqual(['PNR']);
});
