import { expect, it, vi } from 'vitest';
import type { FrappeSite } from '../../src/application/marketplace-transactions/frappe-site.ts';
import { quoteTotal } from '../../src/application/subscriptions/tax-quote.ts';

vi.mock('../../src/infrastructure/database/pool.ts', () => ({ default: {} }));

const tax = { currency: 'EUR', grandTotal: '120', netUnitRate: '100',
  taxes: [{ charge_type: 'Actual', tax_amount: 20 }], taxTemplate: null, itemTaxTemplate: null };
const input = { company: 'Réseau', currency: 'EUR', itemCode: 'Restaurant', quantity: 1, unitMinor: 12000 };

it('requires ERPNext to confirm prepaid eligibility on the same RPC that calculates the TTC', async () => {
  const call = vi.fn().mockResolvedValue(tax);
  const site = { call } as unknown as FrappeSite;
  const checkout = { ...input, contract: { planName: 'Restaurant mensuel', customerName: 'Client' },
    billing: { city: 'Paris', country: 'France' } };
  await expect(quoteTotal(site, checkout)).rejects.toMatchObject({ code: 'SAAS_ERP_TAX_QUOTE_INVALID' });
  call.mockResolvedValue({ ...tax, prepaidPlan: 'Restaurant mensuel' });
  await expect(quoteTotal(site, checkout)).resolves.toMatchObject({ totalMinor: 12000, netUnitRate: '100' });
  expect(call).toHaveBeenLastCalledWith('konektag_360.link_pay.saas_quote.total', expect.objectContaining({
    plan_name: 'Restaurant mensuel', customer_name: 'Client', unit_rate: '120.00',
  }));
});

it('passes the existing subscription and the frozen deadline when quoting a renewal', async () => {
  const call = vi.fn().mockResolvedValue({ ...tax, prepaidPlan: 'Restaurant mensuel' });
  const site = { call } as unknown as FrappeSite;
  await quoteTotal(site, { ...input, customer: 'Customer-1',
    contract: { planName: 'Restaurant mensuel', subscription: 'Sub-1', periodEnd: '2026-12-31' } });
  expect(call).toHaveBeenCalledWith('konektag_360.link_pay.saas_quote.total', expect.objectContaining({
    plan_name: 'Restaurant mensuel', subscription_name: 'Sub-1', expected_end: '2026-12-31', customer: 'Customer-1',
  }));
});

it('quotes a one-off option without requiring prepaid-plan eligibility', async () => {
  const site = { call: vi.fn().mockResolvedValue(tax) } as unknown as FrappeSite;
  await expect(quoteTotal(site, input)).resolves.toMatchObject({ totalMinor: 12000 });
});
