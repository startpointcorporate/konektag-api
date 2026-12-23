import { fixture, buyer } from './booking-fixture.ts';
import { describe, it, expect } from 'vitest';
import { BusProviders } from '../../src/application/bus/providers.ts';
import { isDevRelay } from '../../src/infrastructure/adapters/bus/registry.ts';
import { BusSearchService } from '../../src/application/bus/search-service.ts';
import { journey } from '../../src/api/bus-journey.ts';
import { createContext } from '../../src/api/http.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const q = {
  origin: 'Pointe-Noire',
  destination: 'Brazzaville',
  date: '2099-12-29',
  travelers: 3,
  scenario: 'success' as const,
};
const owner = 'a'.repeat(64);
const names = ['Alice Test', 'Bob Test', 'Camille Test'];
describe('sandbox journeys', () => {
  it('routes identical native references to the selected carrier only, tolerates partial downtime', async () => {
    const p = fixture(':memory:', Date.now, async () => true);
    const other = fixture(':memory:');
    Object.defineProperty(other, 'id', { value: 'other' });
    const registry = new BusProviders([p, other]);
    const service = new BusSearchService(registry, true);
    const results = await service.search(q);
    expect(results.departures).toHaveLength(4);
    const selected = results.departures.find((d) => d.reference.startsWith('other~'))!;
    const hold = await registry.hold(owner, q, selected.reference, false);
    expect(hold.departure).toEqual(selected);
    const order = await registry.confirm(owner, hold.holdReference, names, buyer);
    expect(order.orderReference).toMatch(/^other~/);
    expect(order.tickets.every((t) => t.reference.startsWith('other~'))).toBe(true);
    expect((await p.trips(owner)).upcoming).toHaveLength(0);
    other.search = async () => {
      throw new Error('offline');
    };
    expect((await service.search(q)).status).toBe('partial');
    await expect(registry.hold(owner, q, 'missing~X', false)).rejects.toMatchObject({ status: 404 });
    expect(() => new BusProviders([p, p])).toThrow();
    p.close();
    other.close();
  });
  it('prevents overbooking, releases expired seats and reuses a confirmed hold after restart', async () => {
    const dir = mkdtempSync(tmpdir() + '/bus-test-');
    let now = Date.now();
    let p = fixture(
      dir + '/db',
      () => now,
      async () => true,
    );
    const ref = (await p.search(q)).departures[1].reference;
    const results = await Promise.allSettled([p.hold(owner, q, ref, true), p.hold('b', q, ref, true)]);
    expect(results.map((x) => x.status)).toEqual(['fulfilled', 'rejected']);
    const h = (results[0] as PromiseFulfilledResult<any>).value;
    await expect(p.confirm('b', h.holdReference, names, buyer)).rejects.toMatchObject({ status: 404 });
    await expect(p.confirm(owner, h.holdReference, ['One'], buyer)).rejects.toMatchObject({ status: 400 });
    now += 5100;
    await expect(p.confirm(owner, h.holdReference, names, buyer)).rejects.toMatchObject({ status: 410 });
    const h2 = await p.hold(owner, q, ref, false);
    await p.confirm(owner, h2.holdReference, names, buyer);
    await p.deliverPending();
    const order = await p.confirm(owner, h2.holdReference, names, buyer);
    p.close();
    p = fixture(
      dir + '/db',
      () => now,
      async () => true,
    );
    now += 700000;
    expect(await p.confirm(owner, h2.holdReference, names, buyer)).toEqual(order);
    expect((await p.trips(owner)).upcoming).toEqual([order]);
    expect((await p.trips('b')).upcoming).toEqual([]);
    now = Date.parse(order.departure.arrivalTime) + 1;
    expect((await p.trips(owner)).history).toEqual([order]);
    p.close();
    rmSync(dir, { recursive: true });
  });
  it('requires a verified Dev service peer and ignores forged public headers', async () => {
    const peer = '10.42.1.139';
    const name = '10-42-1-139.konektag-web-dev.konektag-web-dev.svc.cluster.local';
    expect(await isDevRelay(peer, async () => [name], (async () => [peer]) as any)).toBe(true);
    expect(await isDevRelay(peer, async () => [name], (async () => ['10.42.2.1']) as any)).toBe(false);
    const ctx = createContext(
      new Request('https://api.konektag.eu/api/public/bus/trips', {
        headers: { 'X-Bus-Owner': owner, 'X-Forwarded-For': peer, Origin: 'https://dev.konektag.eu' },
      }),
      {},
      '127.0.0.1',
    );
    expect((await journey('trips')(ctx)).status).toBe(503);
  });
  it('validates the HTTP contract from hold to trip list', async () => {
    const p = fixture(':memory:', Date.now, async () => true);
    const r = new BusProviders([p]);
    const call = (op: 'holds' | 'orders' | 'trips', body?: unknown) =>
      journey(
        op,
        async () => r,
      )(
        createContext(
          new Request('https://api.test/api/public/bus/' + op, {
            headers: { 'x-bus-owner': owner },
            method: body ? 'POST' : 'GET',
            body: JSON.stringify(body),
          }),
        ),
      );
    const d = (await r.search(q)).departures;
    expect((await call('holds', { ...q, reference: d[2].reference })).status).toBe(409);
    const h = await call('holds', { ...q, reference: d[0].reference });
    expect(h.status).toBe(201);
    const hold = (await h.json()) as any;
    const data = { holdReference: hold.holdReference, passengers: names, email: 'guest@example.invalid' };
    const order = (await (await call('orders', data)).json()) as any;
    expect(order.tickets).toHaveLength(3);
    expect(order.departure.totalPrice).toBe(45000);
    expect(await (await call('orders', data)).json()).toEqual(order);
    expect(await (await call('trips')).json()).toMatchObject({ upcoming: [order] });
    p.close();
  });
});
