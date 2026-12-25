import { it, expect, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { FrappeSite } from '../../src/application/marketplace-transactions/frappe-site.ts';
import {
  adjust,
  openLead,
  closePeriod,
  recordTestPayment,
  type Period,
} from '../../src/application/booking/close.ts';
import { SandboxProvider } from '../../src/infrastructure/adapters/bus/sandbox.ts';
import { policy, paid, buyer } from './booking-fixture.ts';
import { supplier } from '../../src/infrastructure/adapters/bus/payments.ts';
import { createHmac } from 'node:crypto';
import { bookingPolicy } from '../../src/application/booking/routing.ts';

function simulatedSite() {
  const docs = new Map<string, any[]>();
  docs.set('Company', [{ name: 'konektag congo', country: 'Congo', default_currency: 'XAF' }]);
  const site: FrappeSite = {
    key: 'CONGO',
    host: 'congo.example.invalid',
    async list(type, filters) {
      return (docs.get(type) || []).filter((d) =>
        filters.every(([field, op, v]) => op === '=' && d[field] === v),
      );
    },
    async get(type, id) {
      return docs.get(type)?.find((d) => d.name === id);
    },
    async insert(type, data) {
      const rows = docs.get(type) ?? [];
      const doc: any = { ...data, name: type + '-' + (rows.length + 1) };
      if (type === 'Sales Invoice')
        doc.grand_total = doc.items.reduce((sum: number, l: any) => sum + l.qty * l.rate, 0);
      rows.push(doc);
      docs.set(type, rows);
      return doc;
    },
    async call() {
      throw Error('UNEXPECTED');
    },
    async update() {
      throw Error('UNEXPECTED');
    },
  };
  return { site, docs };
}
const common = {
  provider: 'sandbox',
  site: 'CONGO',
  company: 'konektag congo',
  currency: 'XAF',
  start: '2026-11-01',
  end: '2026-12-01',
} as const;
for (const commercial of ['commission', 'free_price', 'suggested_price'] as const)
  it('closes ' + commercial + ' from two purchase prices, replays and traces a test payment', async () => {
    const period: Period = { ...common, commercial };
    const { site, docs } = simulatedSite();
    const mode = commercial === 'commission' ? 'supplier' : 'konektag';
    const folder = mkdtempSync(tmpdir() + '/close-');
    const file = folder + '/orders.sqlite';
    const now = Date.parse('2026-11-12T12:00:00Z');
    const secret = 'x'.repeat(48);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    vi.stubEnv('BUS_SANDBOX_WEBHOOK_SECRET', secret);
    const send = vi.fn(async () => true);
    const bus = new SandboxProvider(
      file,
      () => now,
      send,
      () => ({ ...policy(), mode, commercial }),
      { supplier, konektag: paid },
    );
    const db = new DatabaseSync(file);
    try {
      if (commercial === 'commission') {
        const lead = () => openLead(site, period, { basis: 'supplier', bps: 1000 });
        expect((await lead()).name).toBe((await lead()).name);
        expect(docs.get('Customer')).toHaveLength(1);
        expect(docs.get('Lead')).toHaveLength(1);
      }
      const q = {
        origin: 'Pointe-Noire',
        destination: 'Brazzaville',
        date: '2026-11-15',
        scenario: 'success' as const,
        travelers: 3,
      };
      const departures = (await bus.search(q)).departures;
      for (const d of departures.slice(0, 2)) {
        const hold = await bus.hold('owner', q, d.reference, false);
        const start = () => bus.checkout('owner', hold.holdReference, ['Alice', 'Bob', 'Claire'], buyer);
        const order = await start();
        if (mode === 'supplier') {
          const body = JSON.stringify({
            id: order.orderReference,
            currency: 'XAF',
            amount: d.unitPrice * 3,
            reference: 'TEST-' + order.orderReference,
            timestamp: now,
          });
          const sign = createHmac('sha256', secret)
            .update('paid:' + body)
            .digest('hex');
          await bus.webhook(body, sign);
          await bus.webhook(body, sign);
        }
        await start();
        await bus.deliverPending();
      }
      expect(send).toHaveBeenCalledTimes(2);
      const rows = db
        .prepare('SELECT data FROM sale_register ORDER BY rowid')
        .all()
        .map((row) => JSON.parse(String(row.data)));
      expect(
        rows.every((s) => !('residence' in s) && s.site === 'CONGO' && s.company === 'konektag congo'),
      ).toBe(true);
      expect(rows.map((s) => s.lines.map((l: any) => l.gross))).toEqual([
        [12000, 12000, 12000],
        [13500, 13500, 13500],
      ]);
      expect(rows.map((s) => s.paid)).toEqual([45000, 52500]);
      const a = {
        reference: 'CANCEL-1',
        kind: 'cancellation',
        sale: rows[0].id,
        line: rows[0].lines[0].reference,
        supplierDelta: -12000,
        customerDelta: -15000,
      };
      adjust(db, a);
      adjust(db, a);
      const b = {
        reference: 'REFUND-2',
        kind: 'refund',
        sale: rows[1].id,
        line: rows[1].lines[1].reference,
        supplierDelta: -500,
        customerDelta: -1000,
      };
      adjust(db, b);
      expect(() => adjust(db, { ...b, customerDelta: -1200 })).toThrow('ADJUSTMENT_CONFLICT');
      const close = () => closePeriod(db, site, period);
      await expect(close()).rejects.toThrow('PERIOD_STILL_OPEN');
      vi.setSystemTime(Date.parse('2026-12-01T00:00:00Z'));
      const first = await close();
      expect(first.report.supplierGross).toBe(64000);
      expect(first.report.clientPaid).toBe(81500);
      const amount = mode === 'supplier' ? 6400 : 64000;
      expect(first.report.due).toBe(amount);
      expect((await close()).document).toBe(first.document);
      expect(docs.get(mode === 'supplier' ? 'Sales Invoice' : 'Note')).toHaveLength(1);
      expect(() => adjust(db, { ...b, reference: 'REFUND-3' })).toThrow('CLOSED_PERIOD');
      const payment = (n: number) =>
        recordTestPayment(db, site, first.key, {
          amount: n,
          currency: 'XAF',
          reference: 'TEST-TRANSFER',
          evidence: 'TEST-RECEIPT',
        });
      await expect(payment(amount + 1)).rejects.toThrow('PAYMENT_MISMATCH');
      expect((await payment(amount)).name).toBe((await payment(amount)).name);
      if (mode === 'supplier') {
        const invoice = docs.get('Sales Invoice')![0];
        expect(invoice).toMatchObject({ docstatus: 0, grand_total: 6400 });
        Object.assign(invoice, { net_total: 6400, total_taxes_and_charges: 1209.6, grand_total: 7609.6,
          rounded_total: 7610, rounding_adjustment: 0.4 });
        await expect(close()).rejects.toThrow('CLOSE_AMOUNT_CONFLICT');
        Object.assign(invoice, { total_taxes_and_charges: 0, grand_total: 6400, rounded_total: 6400, rounding_adjustment: 0 });
        invoice.docstatus = 1;
        await expect(close()).rejects.toThrow('SUBMITTED_INVOICE_REVIEW:' + first.document);
        invoice.items[0].rate++;
        await expect(close()).rejects.toThrow('INVOICE_REVIEW');
        expect(docs.get('Sales Invoice')).toHaveLength(1);
        invoice.po_no = 'changed';
        await expect(close()).rejects.toThrow('DOCUMENT_CONFLICT');
      }
    } finally {
      db.close();
      bus.close();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      rmSync(folder, { recursive: true });
    }
  });
it('uses the carrier network without requesting buyer residence and rejects a different signing site', async () => {
  const env = {
    MARKETPLACE_TRANSACTION_MERCHANTS: JSON.stringify({
      'konektag-fr': { site: 'EUROPE' },
      'konektag-cg': { site: 'CONGO' },
    }),
    MARKETPLACE_FRAPPE_CONGO_URL: 'https://congo.invalid',
    MARKETPLACE_FRAPPE_CONGO_API_KEY: 'fixture',
    MARKETPLACE_FRAPPE_CONGO_API_SECRET: 'fixture',
  };
  const deps = {
    env,
    database: { query: async (_: string, args?: unknown[]) => ({ rows: [{ payment_country: args?.[0] }] }) },
  };
  const config = await bookingPolicy('konektag', 'free_price', policy().contract, deps);
  expect(config.route).toMatchObject({ site: 'CONGO', paymentCountry: 'CG' });
  const foreign = await bookingPolicy('konektag', 'free_price', { ...policy().contract, providerCountry: 'FR' }, deps);
  expect(foreign.contract.providerCountry).toBe('FR');
  expect(foreign.route).toEqual(config.route);
  const alias = {
    ...env,
    MARKETPLACE_TRANSACTION_MERCHANTS: JSON.stringify({ 'konektag-cg': { site: 'KONEKTAG_CG' } }),
    MARKETPLACE_FRAPPE_KONEKTAG_CG_URL: env.MARKETPLACE_FRAPPE_CONGO_URL,
    MARKETPLACE_FRAPPE_KONEKTAG_CG_API_KEY: 'fixture',
    MARKETPLACE_FRAPPE_KONEKTAG_CG_API_SECRET: 'fixture',
  };
  const resolve = () => bookingPolicy('konektag', 'free_price', policy().contract, { ...deps, env: alias });
  expect((await resolve()).route).toEqual(config.route);
  alias.MARKETPLACE_FRAPPE_KONEKTAG_CG_URL = 'https://other.invalid';
  await expect(resolve()).rejects.toThrow('CONTRACT_SITE_MISMATCH');
  await expect(
    bookingPolicy('supplier', 'commission', { ...policy().contract, site: 'EUROPE' }, deps),
  ).rejects.toThrow('CONTRACT_SITE_MISMATCH');
});
