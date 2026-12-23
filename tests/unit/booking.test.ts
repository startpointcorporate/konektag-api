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
const checkout = vi.hoisted(() => ({
  resolveBeneficiaryType: vi.fn(),
  getOrder: vi.fn(),
  createOrder: vi.fn(),
}));
vi.mock('../../src/application/services/pay/api-payment-checkout-service.ts', () => ({
  apiPaymentCheckoutService: checkout,
}));
vi.mock('../../src/infrastructure/database/pool.ts', () => ({ default: {} }));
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
    checkout.resolveBeneficiaryType.mockResolvedValue('NETWORK');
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
      SANDBOX_MERCHANT: 'sandbox',
    }))
      vi.stubEnv(prefix + suffix, value);
    const database = {
      query: async (_: string, args?: unknown[]) => ({
        rows: args?.[0] === country ? [{ payment_country: country }] : [],
      }),
    };
    await expect(
      bookingPolicy(mode, 'commission', { ...policy().contract, providerCountry: 'LB' }, { database }),
    ).rejects.toMatchObject({
      code: 'COUNTRY_RULE_NOT_FOUND',
    });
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
        id: 'checkout-id',
        purpose: 'merchant_payment',
        paymentMethod: 'sandbox',
        environment: 'sandbox',
        state: 'pending',
        expiresAt: new Date(now + 600000).toISOString(),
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
      if (mode === 'konektag') {
        checkout.resolveBeneficiaryType.mockResolvedValueOnce('MERCHANT');
        await expect(start()).rejects.toThrow('CHECKOUT_BENEFICIARY_MISMATCH');
        expect(checkout.createOrder).not.toHaveBeenCalled();
      }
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
        commercial: 'free_price',
      });
      p.close();
      p = open();
      expect(await start()).toEqual(initial);
      if (mode === 'konektag') {
        await p.deliverPending();
        expect(send).not.toHaveBeenCalled();
        internal.pendingLinkPay = async (charge, key) =>
          charge.id === id && key === order.id && order.state === 'pending'
            ? { slug: 'test-link', expires: Date.parse(order.expiresAt) }
            : null;
        order.state = 'processing';
        await p.deliverPending();
        expect(send).not.toHaveBeenCalled();
        order.state = 'pending';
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
        expect(mail.html).toContain('href="https://checkout.example.invalid/en/pay/l/test-link/"');
        expect(mail.html).not.toContain(initial.checkoutUrl);
        expect(mail.html).not.toContain('/billets/');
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
        checkout.resolveBeneficiaryType.mockResolvedValueOnce('MERCHANT');
        await expect(start()).rejects.toThrow('CHECKOUT_BENEFICIARY_MISMATCH');
        expect(checkout.resolveBeneficiaryType).toHaveBeenCalledWith(expect.anything(), 'sandbox');
        order.state = 'paid';
        order.merchantTransactionId = 'another';
        await expect(start()).rejects.toThrow('MISMATCH');
        order.merchantTransactionId = id;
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
      if (mode === 'supplier') await expect(p.tickets('other', token)).rejects.toMatchObject({ status: 403 });
      const folder = await p.tickets(mode === 'konektag' ? 'other' : owner, token);
      expect(folder.tickets.map((t) => t.passenger)).toEqual(names);
      expect((await p.trips(owner)).upcoming[0].tickets).toEqual(folder.tickets);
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
      const flush = () =>
        p.engine.flush(async (event, route) => {
          events.push(event);
          await recordFrappeSale(event, route);
          await recordFrappeSale(event, route);
        });
      await flush();
      await flush();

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
    } finally {
      p.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true });
    }
  });
