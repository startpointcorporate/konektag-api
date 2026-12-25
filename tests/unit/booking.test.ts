import { bookingPolicy } from '../../src/application/booking/routing.ts';
import { recordFrappeSale } from '../../src/application/booking/close.ts';
import { it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHmac, randomBytes } from 'node:crypto';
import { SandboxProvider } from '../../src/infrastructure/adapters/bus/sandbox.ts';
import { supplier, konektag } from '../../src/infrastructure/adapters/bus/payments.ts';
import { buyer, policy } from './booking-fixture.ts';
import type { FrappeProjectionEvent } from '../../src/infrastructure/adapters/frappe-integration-client.ts';
const q = {
  origin: 'Pointe-Noire',
  destination: 'Brazzaville',
  date: '2099-12-29',
  travelers: 3,
  scenario: 'success' as const,
};
const names = ['Alice', 'Basile', 'Carine'];
const owner = 'a'.repeat(64);
const checkout = vi.hoisted(() => ({ terms: vi.fn(), create: vi.fn(), query: vi.fn(), paid: vi.fn() }));
vi.mock('../../src/application/link-pay/network-link-service.ts', () => ({
  networkLinkService: { create: checkout.create, sandboxBookingState: checkout.query, paidSandboxBookings: checkout.paid },
}));
vi.mock('../../src/application/link-pay/frappe-site-routing.ts', () => ({
  beneficiaryTerms: checkout.terms,
  originKey: (site: string, key: string) => site + ':' + key,
}));
vi.mock('../../src/infrastructure/database/pool.ts', () => ({ default: { query: checkout.query } }));
for (const mode of ['supplier', 'konektag'] as const)
  it(mode + ' validates payment, survives restart, issues once and reconciles', async () => {
    const dir = mkdtempSync(tmpdir() + '/booking-');
    const secret = randomBytes(32).toString('hex');
    vi.stubEnv('BUS_SANDBOX_WEBHOOK_SECRET', secret);
    vi.stubEnv('PUBLIC_SITE_URL', 'https://checkout.example.invalid');
    let ready = false;
    let now = Date.now();
    const send = vi.fn(async (_: any) => true);
    const site = 'CONGO';
    vi.clearAllMocks();
    const country = 'CG';
    const prefix = 'MARKETPLACE_FRAPPE_' + site + '_';
    vi.stubEnv('ERPNEXT_URL', 'https://wrong.invalid');
    vi.stubEnv(
      'MARKETPLACE_TRANSACTION_MERCHANTS',
      JSON.stringify({ ['konektag-' + country.toLowerCase()]: { site } }),
    );
    for (const [suffix, value] of Object.entries({
      URL: 'https://' + site.toLowerCase() + '.invalid',
      API_KEY: 'fixture',
      API_SECRET: 'fixture',
      INTEGRATION_SECRET: 'secret-' + site,
      LEGAL_ENTITY: 'entity-' + site,
      REGULATORY_PROFILE: 'test',
    }))
      vi.stubEnv(prefix + suffix, value);
    const database = {
      query: async (_: string, args?: unknown[]) => ({
        rows: args?.[0] === country ? [{ payment_country: country }] : [],
      }),
    };
    await expect(
      bookingPolicy(mode, 'commission', { ...policy().contract, providerCountry: 'LB' }, { database }),
    ).rejects.toThrow('UNSUPPORTED_SANDBOX_CARRIER');
    const config = await bookingPolicy(
      mode,
      mode === 'supplier' ? 'commission' : 'free_price',
      policy().contract,
      { database },
    );
    expect(config.route.site).toBe(site);

    const internal = { ...konektag };
    if (mode === 'supplier') internal.pendingLinkPay = vi.fn(async () => null);
    const open = () =>
      new SandboxProvider(
        dir + '/db',
        () => now,
        send,
        () => ({ ...config }),
        { supplier, konektag: internal },
        async () => ready,
      );
    let p = open();
    try {
      const h = await p.hold(owner, q, (await p.search(q)).departures[0].reference, false);
      const start = () =>
        p.checkout(owner, h.holdReference, names, { ...buyer, account: mode === 'supplier', language: 'en' });
      const order = {
        booking: '',
        quantity_k: 69,
        service_description: '',
        network_site: site,
        beneficiary_site: site,
        currency: 'XAF',
        amount: 45000,
        expiration: h.expiresAt,
        status: 'ISSUED',
        transaction_id: '',
        operation: '',
        invoice: '',
        gross_minor: 45000,
        paid_network: site,
        paid_beneficiary: site,
        paid_currency: 'XAF',
        paid_at: new Date(now),
      };
      checkout.query.mockImplementation(async () => order);
      checkout.terms.mockResolvedValue({
        country,
        currency: 'XAF',
        networkSite: site,
        beneficiarySite: site,
      });
      checkout.create.mockImplementation(async (x) => {
        order.booking = x.sandboxBooking.orderId;
        order.service_description = x.description;
        return { url_slug: '1234567890abcdef' };
      });
      if (mode === 'konektag') {
        checkout.terms.mockResolvedValueOnce({ beneficiarySite: 'OTHER' });
        await expect(start()).rejects.toThrow('CHECKOUT_BENEFICIARY_MISMATCH');
        expect(checkout.create).not.toHaveBeenCalled();
      }
      const [initial, replay] = await Promise.all([start(), start()]);
      expect(replay).toEqual(initial);
      if (mode === 'konektag') expect(checkout.create).toHaveBeenCalledTimes(1);
      if (!('status' in initial)) throw Error('premature issuance');
      expect(initial.status).toBe('awaiting_payment');
      expect(new URL(initial.checkoutUrl!).pathname).toBe(
        mode === 'supplier' ? '/api/public/bus/sandbox/' : '/en/pay/l/1234567890abcdef/',
      );
      if (mode === 'konektag') {
        expect(checkout.terms).toHaveBeenCalledWith(site, site);
        const request = checkout.create.mock.calls[0][0];
        expect(request).toMatchObject({
          site,
          sandboxBooking: { orderId: initial.orderReference },
          invoice: { amountMajor: '45000', currency: 'XAF' },
        });
        expect(request).not.toHaveProperty('userId');
        expect(JSON.stringify(request)).not.toContain(buyer.email);
      } else expect(checkout.create).not.toHaveBeenCalled();
      const id = initial.orderReference;
      checkout.paid.mockResolvedValue([]);
      const active = (await p.trips(owner)).pending;
      expect(active).toMatchObject([{status:'awaiting_payment',checkoutUrl:initial.checkoutUrl}]);
      expect(JSON.stringify(active)).not.toContain('Alice');
      expect(JSON.stringify(active)).not.toContain(buyer.email);
      if (mode === 'konektag') {
        p.rememberPayment('viewer', '1234567890abcdef');
        p.rememberPayment('viewer', '1234567890abcdef');
        expect((await p.trips('viewer')).pending).toEqual([]);
        expect((await p.trips('other', true)).pending).toEqual([]);
      }
      Object.assign(config, {
        route: { ...config.route, site: 'OTHER' },
        mode: mode === 'supplier' ? 'konektag' : 'supplier',
        commercial: 'free_price',
      });
      p.close();
      p = open();
      expect(await start()).toEqual(initial);
      if (mode === 'konektag') {
        const viewed = (await p.trips('viewer', true)).pending;
        expect(viewed).toMatchObject([{status:'awaiting_payment',checkoutUrl:initial.checkoutUrl}]);
        expect(viewed[0]).not.toHaveProperty('orderReference');
        expect(viewed[0]).not.toHaveProperty('holdReference');
      }

      if (mode === 'konektag') {
        order.status = 'EXPIRED';
        await p.deliverPending();
        expect(send).not.toHaveBeenCalled();
        order.status = 'ISSUED';
        now += 31000;
        send.mockResolvedValueOnce(false);
        await Promise.all([p.deliverPending(), p.deliverPending()]);
        expect(send).toHaveBeenCalledTimes(1);
        now += 31000;
        p.close();
        p = open();
      }
      await Promise.all([p.deliverPending(), p.deliverPending()]);
      await p.deliverPending();
      if (mode === 'konektag') {
        expect(send).toHaveBeenCalledTimes(2);
        const mail = send.mock.calls[0][0];
        expect(mail).toEqual(send.mock.calls[1][0]);
        expect(mail).toMatchObject({ to: buyer.email, idempotencyKey: 'bus-payment-' + id });
        expect(mail.html).toContain('href="' + initial.checkoutUrl + '"');
        expect(mail.html).not.toContain('/billets/');
        expect(mail.html).not.toContain(id);
        expect(mail.html).toContain(order.service_description);
        expect(mail.html).toContain('Pointe-Noire → Brazzaville');
        expect(mail.html).toContain('3 travellers · Équateur Express (démo)');
        expect(mail.html).toContain('45,000 FCFA · 69 Points K');
        expect(mail.attachments).toBeUndefined();
      } else {
        expect(internal.pendingLinkPay).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      }
      send.mockClear();
      expect((await p.trips(owner)).upcoming).toHaveLength(0);
      await expect(p.resume('other', id)).rejects.toThrow('OWNER');
      const receipt = { id, amount: 45000, currency: 'XAF', reference: 'TEST-' + id, timestamp: Date.now() };
      const notify = (patch = {}, key = secret) => {
        const body = JSON.stringify({ ...receipt, ...patch });
        return p.webhook(
          body,
          createHmac('sha256', key)
            .update('paid:' + body)
            .digest('hex'),
        );
      };
      await expect(notify({}, 'wrong')).rejects.toThrow('SIGNATURE');
      for (const patch of [{ amount: 1 }, { currency: 'EUR' }, { id: 'missing' }, { timestamp: 0 }])
        await expect(notify(patch)).rejects.toThrow();
      if (mode === 'supplier') {
        await notify();
        await notify();
        await expect(notify({ reference: 'TEST-other' })).rejects.toThrow();
      } else {
        await expect(notify()).rejects.toThrow('MISMATCH');
        order.beneficiary_site = 'OTHER';
        await expect(start()).rejects.toThrow('MISMATCH');
        order.beneficiary_site = site;
        order.status = 'CONSUMED';
        order.transaction_id = 'test-payment';
        expect(await start()).toMatchObject({ status: 'awaiting_payment' });
        order.operation = 'completed';
        order.invoice = 'another';
        await expect(start()).rejects.toThrow('MISMATCH');
        order.invoice = id;
        order.gross_minor = 1;
        await expect(start()).rejects.toThrow('MISMATCH');
        order.gross_minor = 45000;
        order.paid_currency = 'EUR';
        await expect(start()).rejects.toThrow('MISMATCH');
        order.paid_currency = 'XAF';
        now += 610000;
      }
      expect(await start()).toMatchObject({ status: 'paid_pending_confirmation' });
      expect((await p.trips(owner)).pending).toMatchObject([{status:'paid_pending_confirmation'}]);
      expect((await p.trips(owner)).pending[0]).not.toHaveProperty('checkoutUrl');
      expect((await p.trips('viewer', true)).pending).toEqual([]);
      await p.deliverPending();
      expect(send).not.toHaveBeenCalled();
      now += 700000;
      ready = true;
      await Promise.all([start(), start()]);
      await Promise.all([p.deliverPending(), p.deliverPending()]);
      if (mode === 'supplier') await notify();
      await p.deliverPending();
      expect(send).toHaveBeenCalledTimes(1);
      const token = send.mock.calls[0][0].html.split('/billets/#sandbox~')[1].split('"')[0];
      if (mode === 'supplier') await expect(p.tickets('other', token)).rejects.toMatchObject({ status: 403 });
      const folder = await p.tickets(mode === 'konektag' ? 'other' : owner, token);
      expect(folder.tickets.map((t) => t.passenger)).toEqual(names);
      expect((await p.trips(owner)).pending).toEqual([]);
      expect((await p.trips(owner)).upcoming[0].tickets).toEqual(folder.tickets);
      const payer = 'b'.repeat(64);
      const proof = { booking: id, receipt: mode === 'konektag' ? 'test-payment' : receipt.reference };
      checkout.paid.mockImplementation(async subject => subject === payer ? [proof] : []);
      expect((await p.trips(payer)).upcoming).toHaveLength(0);
      expect((await p.trips('other', true)).upcoming).toHaveLength(0);
      checkout.paid.mockResolvedValueOnce([{ ...proof, booking: 'wrong' }]);
      expect((await p.trips(payer, true)).upcoming).toHaveLength(0);
      checkout.paid.mockResolvedValueOnce([{ ...proof, receipt: 'wrong' }]);
      expect((await p.trips(payer, true)).upcoming).toHaveLength(0);
      p.close();
      p = open();
      const linked = await p.trips(payer, true);
      expect(linked.upcoming).toHaveLength(mode === 'konektag' ? 1 : 0);
      if (mode === 'konektag') expect(linked.upcoming[0].tickets).toEqual(folder.tickets);
      let unacknowledged = '';
      await expect(
        p.engine.flush(async (event) => {
          unacknowledged = event.event_id;
          throw Error('offline');
        }),
      ).rejects.toThrow('offline');
      const events: FrappeProjectionEvent[] = [];
      vi.stubEnv('BUS_SANDBOX_COMPANY', 'konektag congo');
      const notes: any[] = [];
      const post = vi.fn(async (target: URL, init: RequestInit) => {
        expect(target.hostname).toBe('congo.invalid');
        expect(new Headers(init.headers).get('Authorization')).toBe('token fixture:fixture');
        if (target.pathname.endsWith('/Company'))
          return Response.json({
            data: [{ name: 'konektag congo', country: 'Congo', default_currency: 'XAF' }],
          });
        if (target.pathname.endsWith('/Note/TEST-1')) return Response.json({ data: notes[0] });
        expect(target.pathname).toBe('/api/resource/Note');
        if (init.method === 'GET') return Response.json({ data: notes });
        const note = JSON.parse(String(init.body));
        expect(note.public).toBe(0);
        notes.push({ ...note, name: 'TEST-1' });
        return Response.json({ data: notes[0] });
      });
      vi.stubGlobal('fetch', post);
      await p.engine.flush(async (event, route) => {
        await recordFrappeSale(event, route);
        throw Error('SALE_ROUTE_REVIEW');
      });
      const [blocked] = p.engine.blockedProjections();
      expect(blocked.eventId).toBe(unacknowledged);
      const retry = () => p.engine.retryProjection(Number(blocked.seq), unacknowledged, 'operator', 'route verified');
      retry();
      expect(retry).toThrow('PROJECTION_STATE_CHANGED');
      const flush = () =>
        p.engine.flush(async (event, route) => {
          events.push(event);
          await recordFrappeSale(event, route);
          await recordFrappeSale(event, route);
        });
      await flush();
      await flush();

      expect(p.engine.blockedProjections()).toEqual([]);
      expect(p.engine.projectionHistory(Number(blocked.seq)).map(r => r.action)).toEqual(['blocked', 'retry', 'sent']);
      expect(notes).toHaveLength(1);
      expect(notes[0].content).toContain(unacknowledged);

      expect(events).toHaveLength(1);
      expect(events[0].event_id).toBe(unacknowledged);
      expect(events[0].payload).toMatchObject({
        Gross: 45000,
        Commercial: mode === 'supplier' ? 'commission' : 'free_price',
        ContractCompany: 'konektag congo',
        ProviderCountry: 'CG',
        Collector: mode,
        Lines: Array.from({ length: 3 }, () => ({ gross: 12000, paid: 15000 })),
      });
      p.close();
      p = open();
      now = Date.parse(folder.departure.arrivalTime) + 1;
      expect((await p.trips(owner)).history[0].tickets).toEqual(folder.tickets);
      if (mode === 'konektag') expect((await p.trips(payer, true)).history[0].tickets).toEqual(folder.tickets);
    } finally {
      p.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true });
    }
  });

it('renews expired account purchases once, preserves names and rechecks the offer before payment', async () => {
  checkout.paid.mockResolvedValue([]);
  let now = Date.now();
  const gateway = { open: async () => ({ key:'demo', url:'https://example.test/pay' }), read: async () => null };
  const p = new SandboxProvider(':memory:', () => now, async () => true, policy, { supplier, konektag: gateway });
  try {
    const d = (await p.search(q)).departures[0];
    const h = await p.hold(owner,q,d.reference,true);
    const order = await p.checkout(owner,h.holdReference,names,{...buyer,account:true});
    const id = order.orderReference;
    await expect(p.renew(owner,id)).rejects.toThrow();
    now += 6000;
    expect((await p.trips(owner,true)).pending).toMatchObject([{status:'expired',orderReference:id}]);
    expect((await p.trips('other',true)).pending).toEqual([]);
    await expect(p.renew('other',id)).rejects.toThrow();
    const [a,b] = await Promise.all([p.renew(owner,id),p.renew(owner,id)]);
    expect(a).toEqual(b);
    expect(a.passengers).toEqual(names);
    expect(a.holdReference).not.toBe(h.holdReference);
    expect((await p.trips(owner,true)).pending).toMatchObject([{status:'awaiting_passengers',passengers:names}]);
    const next = await p.checkout(owner,a.holdReference,names,{...buyer,account:true});
    expect(next.orderReference).not.toBe(id);
    await expect(p.renew(owner,id)).rejects.toThrow();
    expect((await p.trips(owner,true)).pending).toMatchObject([{status:'awaiting_payment',orderReference:next.orderReference}]);
  } finally { p.close(); }
});

it('requires a new date once departure has passed, retaining the same service and passengers', async () => {
  checkout.paid.mockResolvedValue([]);
  let now = Date.parse(q.date+'T05:55:00Z');
  const gateway = { open: async () => ({ key:'demo', url:'https://example.test/pay' }), read: async () => null };
  const p = new SandboxProvider(':memory:', () => now, async () => true, policy, { supplier, konektag: gateway });
  try {
    const d = (await p.search(q)).departures[0];
    const h = await p.hold(owner,q,d.reference,true);
    const {orderReference:id} = await p.checkout(owner,h.holdReference,names,{...buyer,account:true});
    now = Date.parse(d.departureTime);
    expect((await p.trips(owner,true)).pending).toMatchObject([{status:'expired'}]);
    await expect(p.renew(owner,id)).rejects.toMatchObject({code:'NEW_DATE_REQUIRED'});
    await expect(p.renew(owner,id,q.date)).rejects.toMatchObject({code:'NEW_DATE_REQUIRED'});
    const fresh = await p.renew(owner,id,'2099-12-30');
    expect(fresh.passengers).toEqual(names);
    expect(fresh.departure.departureTime).toBe('2099-12-30T07:00:00+01:00');
    await expect(p.renew(owner,id,'2099-12-31')).rejects.toMatchObject({code:'ORDER_REPLACED'});
  } finally { p.close(); }
});
