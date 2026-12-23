import { bookingPolicy } from '../../src/application/booking/routing.ts';
import { dispatchRoutedProjection } from '../../src/infrastructure/adapters/frappe-integration-client.ts';
import { it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHmac, randomBytes } from 'node:crypto';
import { SandboxProvider } from '../../src/infrastructure/adapters/bus/sandbox.ts';
import { supplier, konektag } from '../../src/infrastructure/adapters/bus/payments.ts';
import { buyer } from './booking-fixture.ts';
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
const checkout = vi.hoisted(() => ({ getOrder: vi.fn(), createOrder: vi.fn() }));
vi.mock('../../src/application/services/pay/api-payment-checkout-service.ts', () => ({
  apiPaymentCheckoutService: checkout,
}));
for (const mode of ['supplier', 'konektag'] as const)
  it(mode + ' validates payment, survives restart, issues once and reconciles', async () => {
    const dir = mkdtempSync(tmpdir() + '/booking-');
    const secret = randomBytes(32).toString('hex');
    vi.stubEnv('BUS_SANDBOX_WEBHOOK_SECRET', secret);
    vi.stubEnv('PUBLIC_SITE_URL', 'https://checkout.example.invalid');
    let ready = false;
    let now = Date.now();
    const send = vi.fn(async (_: any) => true);
    const site = mode === 'supplier' ? 'CONGO' : 'EUROPE';
    const residence = mode === 'supplier' ? 'CG' : 'BE';
    const country = mode === 'supplier' ? 'CG' : 'FR';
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
      SANDBOX_MERCHANT: 'sandbox',
    }))
      vi.stubEnv(prefix + suffix, value);
    const database = {
      query: async (_: string, args?: unknown[]) => ({
        rows: args?.[0] === residence ? [{ payment_country: country }] : [],
      }),
    };
    await expect(bookingPolicy('LB', mode, 1000, { database })).rejects.toMatchObject({
      code: 'COUNTRY_RULE_NOT_FOUND',
    });
    const config = await bookingPolicy(residence, mode, 1000, { database });
    expect(config.route.site).toBe(site);

    const open = () =>
      new SandboxProvider(
        dir + '/db',
        () => now,
        send,
        () => ({ ...config }),
        { supplier, konektag },
        async () => ready,
      );
    let p = open();
    try {
      const h = await p.hold(owner, q, (await p.search(q)).departures[0].reference, false);
      const start = () =>
        p.checkout(owner, h.holdReference, names, { ...buyer, account: mode === 'konektag', language: 'en' });
      const order = {
        id: 'checkout-id',
        environment: 'sandbox',
        state: 'pending',
        paidAt: new Date(now).toISOString(),
        currency: 'XAF',
        subtotalAmount: 45000,
        totalAmount: 45000,
        taxAmount: 0,
        feeAmount: 0,
        merchantTransactionId: '',
      };
      checkout.createOrder.mockImplementation(async (x) => {
        order.merchantTransactionId = x.merchantTransactionId;
        return { order, checkoutToken: 'fixture' };
      });
      checkout.getOrder.mockImplementation(async () => order);
      const [initial, replay] = await Promise.all([start(), start()]);
      expect(replay).toEqual(initial);
      if (mode === 'konektag') expect(checkout.createOrder).toHaveBeenCalledTimes(1);
      if (!('status' in initial)) throw Error('premature issuance');
      expect(initial.status).toBe('awaiting_payment');
      expect(new URL(initial.checkoutUrl!).pathname).toBe(
        mode === 'supplier' ? '/api/public/bus/sandbox/' : '/en/pay/checkout/',
      );
      if (mode === 'konektag') {
        expect(initial.checkoutUrl).toBe('https://checkout.example.invalid/en/pay/checkout/?token=fixture');
        expect(checkout.createOrder.mock.calls[0][0]).toMatchObject({
          environment: 'sandbox',
          redirectUrls: {
            successUrl: 'https://dev.konektag.eu/en/account/trips/?booking=' + initial.orderReference,
          },
        });
      }
      const id = initial.orderReference;
      Object.assign(config, {
        route: { ...config.route, site: 'OTHER' },
        mode: mode === 'supplier' ? 'konektag' : 'supplier',
        bps: 2000,
      });
      p.close();
      p = open();
      expect(await start()).toEqual(initial);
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
        order.state = 'paid';
        order.totalAmount = 1;
        await expect(start()).rejects.toThrow('MISMATCH');
        order.totalAmount = 45000;
        now += 610000;
      }
      expect(await start()).toMatchObject({ status: 'paid_pending_confirmation' });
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
      if (mode === 'konektag') await expect(p.tickets('other', token)).rejects.toMatchObject({ status: 403 });
      const folder = await p.tickets(mode === 'supplier' ? 'other' : owner, token);
      expect(folder.tickets.map((t) => t.passenger)).toEqual(names);
      expect((await p.trips(owner)).upcoming[0].tickets).toEqual(folder.tickets);
      const due = mode === 'supplier' ? 4500 : 40500;
      const settle = (amount: number) =>
        p.engine.settle({ ...receipt, reference: 'TEST-settlement', amount }, 'test-actor', 'test-proof');
      expect(() => settle(due + 1)).toThrow();
      settle(due);
      settle(due);
      let unacknowledged = '';
      await expect(
        p.engine.flush(async (event) => {
          unacknowledged = event.event_id;
          throw Error('offline');
        }),
      ).rejects.toThrow('offline');
      const events: FrappeProjectionEvent[] = [];
      const post = vi.fn(async (target: URL, init: RequestInit) => {
        expect(target.hostname).toBe(site.toLowerCase() + '.invalid');
        expect(new Headers(init.headers).get('X-Konektag-Integration-Secret')).toBe('secret-' + site);
        const event = JSON.parse(String(init.body));
        expect(event.payload.LegalEntity).toBe('entity-' + site);
        events.push(event);
        return Response.json({ message: { event_id: event.event_id, status: 'Received' } });
      });
      vi.stubGlobal('fetch', post);
      const flush = () => p.engine.flush(dispatchRoutedProjection);
      await flush();
      await flush();
      expect(events).toHaveLength(4);
      expect(events[0].event_id).toBe(unacknowledged);
      expect(events[0].payload).toMatchObject({
        Gross: 45000,
        Commission: 4500,
        Outstanding: due,
        Direction: mode === 'supplier' ? 'commission_receivable' : 'net_payable',
      });
      expect(events[3].payload).toMatchObject({ Amount: due, PaymentRailReference: 'TEST-settlement' });
      p.close();
      p = open();
      now = Date.parse(folder.departure.arrivalTime) + 1;
      expect((await p.trips(owner)).history[0].tickets).toEqual(folder.tickets);
    } finally {
      p.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true });
    }
  });
