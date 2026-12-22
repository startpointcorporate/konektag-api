import { afterEach, describe, expect, it } from 'vitest';
import { GET } from '../../src/api/routes/public/bus/search.ts';

const originalProvider = process.env.BUS_SEARCH_PROVIDER;
afterEach(() => {
  if (originalProvider === undefined) delete process.env.BUS_SEARCH_PROVIDER;
  else process.env.BUS_SEARCH_PROVIDER = originalProvider;
});

function search(query: string) {
  return GET({ url: new URL(`https://api.test/api/public/bus/search?${query}`) } as any);
}

describe('bus search facade', () => {
  it('returns two demo carriers, group totals, and filters insufficient availability', async () => {
    process.env.BUS_SEARCH_PROVIDER = 'mock';
    const response = await search('origin=Pointe-Noire&destination=Brazzaville&date=2099-12-24&travelers=3');
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body).toMatchObject({ status: 'success', demo: true, query: { travelers: 3 } });
    expect(body.departures).toHaveLength(2);
    expect(body.departures.map((item: any) => item.carrier)).toEqual(['Équateur Express (démo)', 'Fleuve Voyages (démo)']);
    expect(body.departures.map((item: any) => item.totalPrice)).toEqual([45_000, 52_500]);
    expect(body.departures.every((item: any) => item.availableSeats >= 3)).toBe(true);
  });

  it('provides reproducible empty and partial demo responses', async () => {
    process.env.BUS_SEARCH_PROVIDER = 'mock';
    const empty = await (await search('origin=Pointe-Noire&destination=Brazzaville&date=2099-12-24&travelers=3&scenario=empty')).json() as any;
    expect(empty).toMatchObject({ status: 'empty', departures: [] });
    const partial = await (await search('origin=Brazzaville&destination=Pointe-Noire&date=2099-12-24&travelers=3&scenario=partial')).json() as any;
    expect(partial.status).toBe('partial');
    expect(partial.warnings).toEqual(['DEMO_STOP_DETAILS_UNAVAILABLE']);
    expect(partial.departures[0]).not.toHaveProperty('boardingPoint');
  });

  it('returns 503 for the unavailable scenario and when mock mode is disabled', async () => {
    process.env.BUS_SEARCH_PROVIDER = 'mock';
    const unavailable = await search('origin=Pointe-Noire&destination=Brazzaville&date=2099-12-24&travelers=3&scenario=unavailable');
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({ error: 'BUS_SEARCH_UNAVAILABLE', demo: true });
    delete process.env.BUS_SEARCH_PROVIDER;
    const disabled = await search('origin=Pointe-Noire&destination=Brazzaville&date=2099-12-24&travelers=3');
    expect(disabled.status).toBe(503);
    expect(await disabled.json()).toMatchObject({ error: 'BUS_SEARCH_UNAVAILABLE', demo: false });
  });

  it('rejects invalid and unknown input', async () => {
    process.env.BUS_SEARCH_PROVIDER = 'mock';
    const response = await search('origin=x&destination=x&date=nope&travelers=0&extra=1');
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'INVALID_BUS_SEARCH', fields: {
      query: expect.any(String), origin: expect.any(String), destination: expect.any(String), date: expect.any(String), travelers: expect.any(String),
    } });
  });

  it('rejects impossible and past dates', async () => {
    process.env.BUS_SEARCH_PROVIDER = 'mock';
    const impossible = await search('origin=Pointe-Noire&destination=Brazzaville&date=2099-02-31&travelers=3');
    expect(impossible.status).toBe(400);
    const past = await search('origin=Pointe-Noire&destination=Brazzaville&date=2000-01-01&travelers=3');
    expect(past.status).toBe(400);
  });
});
