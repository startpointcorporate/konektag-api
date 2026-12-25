import { fixture, buyer, paid } from './booking-fixture.ts';
import { describe, it, expect, vi } from 'vitest';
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
  it('describes the held departure on Link Pay without buyer or passenger details', async () => {
    const p = fixture(':memory:');
    const open = vi.spyOn(paid, 'open');
    try {
      for (const language of ['fr', 'en'] as const) {
        const query = { ...q, origin: 'pointe-noire', travelers: language === 'fr' ? 3 : 1 };
        const departure = (await p.search(query)).departures[language === 'fr' ? 0 : 1];
        const hold = await p.hold(owner, query, departure.reference, false);
        await p.checkout(owner, hold.holdReference, names.slice(0, query.travelers), { ...buyer, language });
        const description = open.mock.calls.at(-1)?.[0].description;
        expect(description).toContain('Pointe-Noire → Brazzaville');
        expect(description).toContain(language === 'fr' ? '29 décembre 2099 à 07:00' : '29 December 2099');
        expect(description).toContain(language === 'fr' ? '3 voyageurs · Équateur Express (démo)' : '1 traveller · Fleuve Voyages (démo)');
        expect(description).not.toMatch(/Alice|@|solde|balance/);
      }
    } finally {
      open.mockRestore();
      p.close();
    }
  });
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
  it('respects each carrier deadline and keeps existing holds unchanged', async () => {
    let now = Date.parse('2099-12-29T04:00:00Z');
    const p = fixture(':memory:', () => now, async () => true);
    try {
      vi.stubEnv('BUS_SANDBOX_EQ_HOLD_SECONDS', '600');
      vi.stubEnv('BUS_SANDBOX_FL_HOLD_SECONDS', '900');
      const [eq, fl] = (await p.search(q)).departures;
      const first = await p.hold(owner, q, eq.reference, false);
      const second = await p.hold(owner, q, fl.reference, false);
      expect((await p.trips(owner)).pending.map(item => item.holdReference).sort()).toEqual(
        [first.holdReference, second.holdReference].sort(),
      );
      expect((await p.trips('other')).pending).toEqual([]);
      expect(Date.parse(first.expiresAt) - now).toBe(600000);
      expect(Date.parse(second.expiresAt) - now).toBe(900000);
      vi.stubEnv('BUS_SANDBOX_EQ_HOLD_SECONDS', '1200');
      const next = await p.hold('other', q, eq.reference, false);
      expect(Date.parse(next.expiresAt) - now).toBe(1200000);
      now += 600000;
      expect((await p.trips(owner)).pending.map(item => item.holdReference)).toEqual([second.holdReference]);
      expect((await p.search(q)).departures.slice(0, 2).map(d => d.availableSeats)).toEqual([5, 1]);
      now += 300000;
      expect((await p.trips(owner)).pending).toEqual([]);
      expect((await p.search(q)).departures[1].availableSeats).toBe(4);
      now = Date.parse(eq.departureTime) - 20000;
      expect(Date.parse((await p.hold(owner, q, eq.reference, false)).expiresAt)).toBe(now + 20000);
      vi.stubEnv('BUS_SANDBOX_EQ_HOLD_SECONDS', '2');
      expect(Date.parse((await p.hold(owner, q, eq.reference, true)).expiresAt)).toBe(now + 2000);
      vi.stubEnv('BUS_SANDBOX_EQ_HOLD_SECONDS', '-1');
      await expect(p.hold(owner, { ...q, travelers: 1 }, eq.reference, false)).rejects.toThrow('Invalid carrier hold duration');
    } finally {
      vi.unstubAllEnvs();
      p.close();
    }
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
    expect(await (await call('trips')).json()).toMatchObject({pending:[{
      status:'awaiting_passengers', holdReference:hold.holdReference, contactRequired:true,
    }]});
    expect((await call('orders', {resumeLink:'1234567890abcdef'})).status).toBe(400);
    const data = { holdReference: hold.holdReference, passengers: names, email: 'guest@example.invalid' };
    const checkout = vi.spyOn(r, 'checkout');
    for (const value of [undefined, false, 1, 'true', null])
      expect((await call('orders', { ...data, checkoutRequired: value })).status).toBe(400);
    expect(checkout).not.toHaveBeenCalled();
    const order = (await (await call('orders', { ...data, checkoutRequired: true })).json()) as any;
    expect(order.tickets).toHaveLength(3);
    expect(order.departure.totalPrice).toBe(45000);
    expect(await (await call('orders', { ...data, checkoutRequired: true })).json()).toEqual(order);
    expect(await (await call('trips')).json()).toMatchObject({ pending: [], upcoming: [order] });
    p.close();
  });
});

it('finishes the explicit empty sandbox scenario without a timeout', async () => {
  const { progress } = await import('../../src/application/bus/progress.ts');
  const p = fixture(':memory:');
  try {
    const response = progress(p.carriers(), { ...q, scenario: 'empty' }, true);
    const frames = (await response.text()).trim().split('\n\n').map(s => JSON.parse(s.slice(6)));
    expect(frames.slice(1, -1).map(f => f.state)).toEqual(Array(4).fill('empty'));
    expect(frames.at(-1)).toEqual({ type: 'done', partial: false });
  } finally { p.close(); }
});
