/**
 * KON-147 — public SaaS catalogue, anonymous TTC quote and confirmation before Link Pay.
 * ERPNext (konektag_360.saas.quote.v1) and PostgreSQL are simulated: these tests prove the
 * API contract and its non-effects, not a live Frappe calculation.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn(), existingLink: null as any, country: 'FR' }));
vi.mock('../../src/infrastructure/database/pool.ts', () => ({ default: db }));
const route = vi.hoisted(() => ({ site: null as any, paymentCountry: 'FR' }));
vi.mock('../../src/application/shared/konektag-site.ts', async original => {
  const actual = await original<typeof import('../../src/application/shared/konektag-site.ts')>();
  return {
    ...actual,
    routeKonektagFlow: vi.fn(async (_flow: string, country: string) => {
      if (!/^[A-Z]{2}$/.test(country)) throw new actual.KonektagSiteError('RESIDENCE_COUNTRY_INVALID');
      const paymentCountry = country === 'BE' ? 'FR' : country;
      return { residenceCountry: country, paymentCountry, slug: 'konektag-' + paymentCountry.toLowerCase(),
        site: paymentCountry === 'CG' ? 'CONGO' : 'EUROPE', timezone: actual.konektagTimezones[paymentCountry as 'FR'] };
    }),
    konektagFrappeSite: vi.fn(() => route.site),
  };
});
vi.mock('../../src/infrastructure/adapters/redis-adapter.ts', () => ({ redisAdapter: { checkRateLimit: vi.fn(async () => true) } }));
const link = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../../src/application/link-pay/network-link-service.ts', () => ({ networkLinkService: link }));
const tax = vi.hoisted(() => ({ quoteTotal: vi.fn() }));
vi.mock('../../src/application/subscriptions/tax-quote.ts', () => tax);
vi.mock('../../src/application/link-pay/frappe-site-routing.ts', async original => ({
  ...await original<typeof import('../../src/application/link-pay/frappe-site-routing.ts')>(),
  beneficiaryTerms: vi.fn(async () => ({ currency: route.paymentCountry === 'CG' ? 'XAF' : 'EUR' })),
}));
vi.mock('../../src/application/services/resend-service.ts', () => ({ sendEmail: vi.fn(async () => true) }));

import { createContext } from '../../src/api/http.ts';
import { FrappeSiteError } from '../../src/application/marketplace-transactions/frappe-site.ts';
import { GET as catalog } from '../../src/api/routes/public/saas/catalog.ts';
import { POST as publicQuote } from '../../src/api/routes/public/saas/quote.ts';
import { POST as checkout } from '../../src/api/routes/account/subscription-checkout.ts';

const fp = (c: string) => c.repeat(64);
const markets = {
  FR: { company: 'Konektag Europe', currency: 'EUR', country: 'France', city: 'Paris', plan: 'Pro mensuel',
    planLine: { unitRate: '49.90', netUnitRate: '49.90', netAmount: '49.90' },
    option: { unitRate: '9.95', netUnitRate: '9.95', netAmount: '29.85' },
    planOnly: { netTotal: '49.90', taxTotal: '9.98', grandTotal: '59.88', taxes: [{ description: 'TVA 20 %', amount: '9.98' }] },
    withOption: { netTotal: '79.75', taxTotal: '15.95', grandTotal: '95.70', taxes: [{ description: 'TVA 20 %', amount: '15.95' }] } },
  CG: { company: 'Konektag Congo', currency: 'XAF', country: 'Congo', city: 'Brazzaville', plan: 'Pro mensuel',
    planLine: { unitRate: '30000', netUnitRate: '30000', netAmount: '30000' },
    option: { unitRate: '5000', netUnitRate: '5000', netAmount: '15000' },
    planOnly: { netTotal: '30000', taxTotal: '5670', grandTotal: '35670',
      taxes: [{ description: 'TVA 18 %', amount: '5400' }, { description: 'Centime additionnel 5 %', amount: '270' }] },
    withOption: { netTotal: '45000', taxTotal: '8505', grandTotal: '53505',
      taxes: [{ description: 'TVA 18 %', amount: '8100' }, { description: 'Centime additionnel 5 %', amount: '405' }] } },
} as const;

/** ERPNext v1 answer for a selection, with a fingerprint that the test controls. */
function v1(country: 'FR' | 'CG', withOption: boolean, fingerprint = fp('a')) {
  const m = markets[country];
  const totals = withOption ? m.withOption : m.planOnly;
  return {
    version: 'konektag_360.saas.quote.v1', company: m.company, currency: m.currency, plan: m.plan,
    billing: { country: m.country, city: m.city },
    lines: [{ kind: 'plan', itemCode: 'SAAS-PRO', itemName: 'Pro', quantity: 1, ...m.planLine },
      ...(withOption ? [{ kind: 'option', itemCode: 'REST-USER', itemName: 'Utilisateur', quantity: 3, ...m.option }] : [])],
    ...totals,
    settlement: { taxes: totals.taxes.map(t => ({ account_head: 'TVA - KE', cost_center: 'Main - KE', description: t.description, charge_type: 'Actual', tax_amount: t.amount })) },
    fingerprint,
  };
}

function fakeSite(country: 'FR' | 'CG', answer: () => unknown) {
  const m = markets[country];
  return {
    key: country === 'CG' ? 'CONGO' : 'EUROPE', host: 'erp.test',
    list: vi.fn(async (doctype: string) => {
      if (doctype === 'Company') return [{ name: m.company }];
      if (doctype === 'Subscription Plan') return [
        { name: 'Pro mensuel', plan_name: 'Pro', item: 'SAAS-PRO', currency: m.currency, price_determination: 'Fixed Rate', cost: m.planLine.unitRate, billing_interval: 'Month', billing_interval_count: 1 },
        { name: 'Pro annuel', plan_name: 'Pro annuel', item: 'SAAS-PRO', currency: m.currency, price_determination: 'Fixed Rate', cost: '500', billing_interval: 'Year', billing_interval_count: 1 },
        { name: 'Autre devise', plan_name: 'X', item: 'SAAS-PRO', currency: 'USD', price_determination: 'Fixed Rate', cost: '10', billing_interval: 'Month', billing_interval_count: 1 },
      ];
      if (doctype === 'Item') return [
        { item_code: 'REST-USER', item_name: 'Utilisateur', stock_uom: 'Nos' },
        { item_code: 'REST-SOCIAL', item_name: 'Social', stock_uom: 'Nos' },
        { item_code: 'REST-WEB', item_name: 'Web', stock_uom: 'Nos' },
      ];
      if (doctype === 'Price List') return [{ name: 'Standard Selling' }];
      if (doctype === 'Item Price') return [
        { item_code: 'REST-USER', price_list_rate: m.option.unitRate, uom: 'Nos' },
        { item_code: 'REST-SOCIAL', price_list_rate: '1', uom: 'Nos' },
        { item_code: 'REST-WEB', price_list_rate: '10', uom: 'Nos' }, { item_code: 'REST-WEB', price_list_rate: '12', uom: 'Nos' },
      ];
      return [];
    }),
    get: vi.fn(async (doctype: string, name: string) => {
      if (doctype === 'Company') return { name, default_currency: m.currency };
      if (doctype === 'Subscription Plan') return { name, plan_name: 'Pro', item: 'SAAS-PRO', price_determination: 'Fixed Rate',
        billing_interval: 'Month', billing_interval_count: 1, cost: m.planLine.unitRate, currency: m.currency };
      if (doctype === 'Mode of Payment') return { enabled: 1, accounts: [{ company: m.company, default_account: 'Bank - K' }] };
      return null;
    }),
    call: vi.fn(async () => answer()),
    insert: vi.fn(), update: vi.fn(),
  };
}

const writes = () => [
  ...route.site.insert.mock.calls, ...route.site.update.mock.calls, ...link.create.mock.calls, ...db.connect.mock.calls,
  ...db.query.mock.calls.filter(([sql]: any[]) => !/^\s*SELECT/i.test(sql)),
];

function use(country: 'FR' | 'CG', answer: () => unknown) {
  route.paymentCountry = country;
  db.country = country;
  route.site = fakeSite(country, answer);
}

beforeEach(() => {
  vi.clearAllMocks();
  db.existingLink = null;
  db.query.mockImplementation(async (sql: string) => {
    if (sql.includes('konektag.users')) return { rows: [{ country: db.country }] };
    if (sql.includes('origin_key')) return { rows: db.existingLink ? [db.existingLink] : [] };
    return { rows: [] };
  });
  db.connect.mockImplementation(async () => ({ query: vi.fn(async () => ({ rows: [] })), release: vi.fn() }));
  link.create.mockResolvedValue({ status: 'Active', url_slug: 'LINK1' });
});

const anonymousQuote = (body: unknown) => publicQuote(createContext(new Request('https://api.test/api/public/saas/quote', {
  method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }), {}, '203.0.113.9'));

describe('anonymous public SaaS catalogue', () => {
  it('publishes billable monthly plans and option availability without prices or writes', async () => {
    use('FR', () => { throw new Error('the catalogue never quotes'); });
    const res = await catalog(createContext(new Request('https://api.test/api/public/saas/catalog?country=fr')));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ country: 'FR', currency: 'EUR', plans: [{ id: 'Pro mensuel', label: 'Pro' }] });
    const options = Object.fromEntries(body.options.map((o: any) => [o.code, o.available]));
    expect(options).toMatchObject({ 'REST-USER': true, 'REST-SOCIAL': false, 'REST-WEB': false, 'REST-SITE': false });
    expect(body.options[0].quantity).toEqual({ min: 1, max: 1000 });
    expect(JSON.stringify(body)).not.toMatch(/amount|price|cost/i);
    expect(writes()).toEqual([]);
  });

  it('refuses a billing country that is not served by its own network', async () => {
    use('FR', () => null);
    const res = await catalog(createContext(new Request('https://api.test/api/public/saas/catalog?country=BE')));
    expect([res.status, await res.json()]).toEqual([422, { error: 'SAAS_BILLING_COUNTRY_UNSUPPORTED' }]);
    expect((await catalog(createContext(new Request('https://api.test/api/public/saas/catalog')))).status).toBe(400);
  });
});

describe('anonymous public SaaS quote', () => {
  it.each([['FR', false], ['FR', true], ['CG', false], ['CG', true]] as const)('quotes %s (options: %s) from ERPNext only, without any write', async (country, withOption) => {
    use(country, () => v1(country, withOption));
    const m = markets[country];
    const res = await anonymousQuote({ country, city: ` ${m.city} `, plan: m.plan,
      options: withOption ? [{ code: 'REST-USER', quantity: 3 }] : [] });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    const totals = withOption ? m.withOption : m.planOnly;
    expect(body).toEqual({
      version: 'konektag_360.saas.quote.v1', country, currency: m.currency, plan: m.plan,
      lines: [{ kind: 'plan', code: 'SAAS-PRO', label: 'Pro', quantity: 1, unitAmount: m.planLine.netUnitRate, netAmount: m.planLine.netAmount },
        ...(withOption ? [{ kind: 'option', code: 'REST-USER', label: 'Utilisateur', quantity: 3, unitAmount: m.option.netUnitRate, netAmount: m.option.netAmount }] : [])],
      netTotal: totals.netTotal, taxTotal: totals.taxTotal, grandTotal: totals.grandTotal,
      taxes: totals.taxes.map(t => ({ label: t.description, amount: t.amount })), fingerprint: fp('a'),
    });
    // Settlement accounts, cost centers and the ERPNext company stay server-side.
    expect(JSON.stringify(body)).not.toMatch(/account_head|cost_center|settlement|Konektag (Europe|Congo)/);
    expect(route.site.call).toHaveBeenCalledWith('konektag_360.saas.quote.v1', {
      company: m.company, billing_country: m.country, billing_city: m.city, plan: m.plan,
      lines: withOption ? [{ item_code: 'REST-USER', quantity: 3 }] : [],
    });
    expect(writes()).toEqual([]);
  });

  it('never forwards a browser price and refuses unknown fields or duplicates', async () => {
    use('FR', () => v1('FR', false));
    const base = { country: 'FR', city: 'Paris', plan: 'Pro mensuel', options: [] };
    for (const body of [{ ...base, grandTotal: '1' }, { ...base, options: [{ code: 'REST-USER', quantity: 1, rate: '0.01' }] },
      { ...base, options: [{ code: 'NOPE', quantity: 1 }] }, { ...base, options: [{ code: 'REST-USER', quantity: 0 }] }]) {
      const res = await anonymousQuote(body);
      expect([res.status, await res.json()]).toEqual([400, { error: 'SAAS_QUOTE_INVALID' }]);
    }
    const dup = await anonymousQuote({ ...base, options: [{ code: 'REST-USER', quantity: 1 }, { code: 'REST-USER', quantity: 2 }] });
    expect([dup.status, await dup.json()]).toEqual([422, { error: 'SAAS_QUOTE_INVALID', reason: 'SAAS_QUOTE_INPUT_INVALID' }]);
    expect(route.site.call).not.toHaveBeenCalled();
  });

  it('sorts options like ERPNext so the same selection gives the same call', async () => {
    use('FR', () => ({ ...v1('FR', true), lines: [v1('FR', true).lines[0],
      { kind: 'option', itemCode: 'REST-SITE', itemName: 'Site', quantity: 1, unitRate: '1', netUnitRate: '1', netAmount: '1' },
      { kind: 'option', itemCode: 'REST-USER', itemName: 'U', quantity: 3, unitRate: '1', netUnitRate: '1', netAmount: '3' }] }));
    const res = await anonymousQuote({ country: 'FR', city: 'Paris', plan: 'Pro mensuel',
      options: [{ code: 'REST-USER', quantity: 3 }, { code: 'REST-SITE', quantity: 1 }] });
    expect(res.status).toBe(200);
    expect(route.site.call.mock.calls[0][1].lines).toEqual([{ item_code: 'REST-SITE', quantity: 1 }, { item_code: 'REST-USER', quantity: 3 }]);
  });

  it.each([
    ['SAAS_QUOTE_PLAN_UNAVAILABLE', 409, 'SAAS_QUOTE_UNAVAILABLE'],
    ['SAAS_QUOTE_OPTION_PRICE_UNAVAILABLE', 409, 'SAAS_QUOTE_UNAVAILABLE'],
    ['SAAS_QUOTE_TAX_UNFREEZABLE', 409, 'SAAS_QUOTE_UNAVAILABLE'],
    ['SAAS_QUOTE_BILLING_INVALID', 422, 'SAAS_QUOTE_INVALID'],
  ])('maps ERPNext %s to a stable error without writing', async (reason, status, error) => {
    use('FR', () => { throw new FrappeSiteError('SITE_REJECTED', status === 409 ? 409 : 417, 'SaasQuoteUnavailable', reason); });
    const res = await anonymousQuote({ country: 'FR', city: 'Paris', plan: 'Pro mensuel', options: [] });
    expect([res.status, await res.json()]).toEqual([status, { error, reason }]);
    expect(writes()).toEqual([]);
  });

  it('answers 503 when ERPNext is down or returns a quote of another selection', async () => {
    use('FR', () => { throw new FrappeSiteError('SITE_UNAVAILABLE', 502); });
    let res = await anonymousQuote({ country: 'FR', city: 'Paris', plan: 'Pro mensuel', options: [] });
    expect([res.status, await res.json()]).toEqual([503, { error: 'SAAS_QUOTE_SERVICE_UNAVAILABLE' }]);
    use('FR', () => v1('FR', true));
    res = await anonymousQuote({ country: 'FR', city: 'Paris', plan: 'Pro mensuel', options: [] });
    expect([res.status, await res.json()]).toEqual([503, { error: 'SAAS_QUOTE_SERVICE_UNAVAILABLE' }]);
    use('FR', () => ({ ...v1('FR', false), settlement: { taxes: [{ charge_type: 'On Net Total' }] } }));
    res = await anonymousQuote({ country: 'FR', city: 'Paris', plan: 'Pro mensuel', options: [] });
    expect(res.status).toBe(503);
    expect(writes()).toEqual([]);
  });
});

const companyDetails = (country: 'FR' | 'CG') => ({ name: 'Ma Société', industry: 'restaurant', email: 'buyer@example.test',
  address: { line1: '1 rue', city: markets[country].city, country } });
const confirm = (body: Record<string, unknown>, user: string | null = '11111111-1111-4111-8111-111111111111') => {
  const context = createContext(new Request('https://api.test/api/account/subscription-checkout', {
    method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
  if (user) context.locals.user = { id: user };
  return checkout(context);
};
const purchase = (country: 'FR' | 'CG', extra: Record<string, unknown> = {}) => ({
  purchaseId: '22222222-2222-4222-8222-222222222222', paymentMethod: 'link_pay', locale: 'fr',
  planName: 'Pro mensuel', companyDetails: companyDetails(country), ...extra,
});
const legacyTax = (country: 'FR' | 'CG') => ({ totalMinor: country === 'FR' ? 5988 : 35670, netUnitRate: markets[country].planLine.netUnitRate,
  taxTemplate: null, taxes: [], itemTaxTemplate: null });

describe('authenticated checkout resumed from the public quote', () => {
  it('stays authenticated', async () => {
    use('FR', () => v1('FR', false));
    const res = await confirm(purchase('FR', { quoteFingerprint: fp('a') }), null);
    expect(res.status).toBe(401);
    expect(route.site.call).not.toHaveBeenCalled();
  });

  it.each(['FR', 'CG'] as const)('%s: asks for confirmation of the recalculated TTC before creating anything', async country => {
    use(country, () => v1(country, true));
    const res = await confirm(purchase(country, { options: [{ code: 'REST-USER', quantity: 3 }] }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe('SAAS_QUOTE_CONFIRMATION_REQUIRED');
    expect(body.quote).toMatchObject({ grandTotal: markets[country].withOption.grandTotal, fingerprint: fp('a'), country });
    expect(writes()).toEqual([]);
    expect(tax.quoteTotal).not.toHaveBeenCalled();
  });

  it.each(['FR', 'CG'] as const)('%s: refuses a changed amount and returns the new recap without any intent or link', async country => {
    use(country, () => v1(country, false, fp('b')));
    const res = await confirm(purchase(country, { quoteFingerprint: fp('a') }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ error: 'SAAS_QUOTE_CHANGED', quote: { fingerprint: fp('b'), grandTotal: markets[country].planOnly.grandTotal } });
    expect(JSON.stringify(body)).not.toMatch(/settlement|account_head/);
    expect(writes()).toEqual([]);
  });

  it.each(['FR', 'CG'] as const)('%s: creates a single link once the unchanged amount is confirmed', async country => {
    use(country, () => v1(country, false, fp('b')));
    tax.quoteTotal.mockResolvedValue(legacyTax(country));
    const res = await confirm(purchase(country, { quoteFingerprint: fp('b') }));
    expect([res.status, await res.json()]).toEqual([201, { url: '/pay/l/LINK1' }]);
    expect(link.create).toHaveBeenCalledTimes(1);
    const params = link.create.mock.calls[0][0];
    expect(params.invoice.amountMajor).toBe(country === 'FR' ? '59.88' : '35670');
    expect(params.saasPurchase.confirmedQuote).toEqual({ version: 'konektag_360.saas.quote.v1', fingerprint: fp('b'),
      grandTotalMinor: country === 'FR' ? 5988 : 35670 });
    expect(params.saasPurchase.companyDetails.address.country).toBe(markets[country].country);
    expect(route.site.insert).not.toHaveBeenCalled();
    expect(route.site.update).not.toHaveBeenCalled();
  });

  it('returns the same link on repetition without recalculating, and refuses another fingerprint for the purchase', async () => {
    use('FR', () => { throw new Error('a repeated confirmation never re-quotes'); });
    db.existingLink = { public_id: 'LINK1', status: 'ISSUED', expiration: new Date(Date.now() + 3600_000),
      collection_source: { confirmedQuote: { fingerprint: fp('b') } } };
    let res = await confirm(purchase('FR', { quoteFingerprint: fp('b') }));
    expect([res.status, await res.json()]).toEqual([201, { url: '/pay/l/LINK1' }]);
    res = await confirm(purchase('FR', { quoteFingerprint: fp('c') }));
    expect([res.status, await res.json()]).toEqual([409, { error: 'IDEMPOTENCY_KEY_REUSED' }]);
    db.existingLink.status = 'CONSUMED';
    res = await confirm(purchase('FR', { quoteFingerprint: fp('b') }));
    expect([res.status, await res.json()]).toEqual([409, { error: 'SAAS_LINK_NOT_ACTIVE' }]);
    expect(route.site.call).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  it('quotes and confirms plan + options but creates no link until konektag_360 activates multi-line invoices', async () => {
    use('FR', () => v1('FR', true, fp('d')));
    const res = await confirm(purchase('FR', { options: [{ code: 'REST-USER', quantity: 3 }], quoteFingerprint: fp('d') }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'SAAS_OPTIONS_CHECKOUT_UNAVAILABLE', quote: { grandTotal: '95.70' } });
    expect(writes()).toEqual([]);
  });

  it('reports an unavailable quote with a stable code and no write', async () => {
    use('CG', () => { throw new FrappeSiteError('SITE_REJECTED', 409, 'SaasQuoteUnavailable', 'SAAS_QUOTE_PRICE_LIST_UNAVAILABLE'); });
    const res = await confirm(purchase('CG', { quoteFingerprint: fp('a') }));
    expect([res.status, await res.json()]).toEqual([409, { error: 'SAAS_QUOTE_UNAVAILABLE', reason: 'SAAS_QUOTE_PRICE_LIST_UNAVAILABLE' }]);
    expect(writes()).toEqual([]);
  });

  it('creates no link when the ERPNext checkout total differs from the confirmed quote', async () => {
    use('FR', () => v1('FR', false, fp('b')));
    tax.quoteTotal.mockResolvedValue({ ...legacyTax('FR'), totalMinor: 5989 });
    const res = await confirm(purchase('FR', { quoteFingerprint: fp('b') }));
    expect([res.status, await res.json()]).toEqual([409, { error: 'SAAS_QUOTE_UNAVAILABLE' }]);
    expect(link.create).not.toHaveBeenCalled();
  });

  it('keeps the Mon compte initial purchase unchanged (no v1 quote, no confirmation step)', async () => {
    use('FR', () => { throw new Error('legacy purchase does not call v1'); });
    tax.quoteTotal.mockResolvedValue(legacyTax('FR'));
    const res = await confirm(purchase('FR'));
    expect([res.status, await res.json()]).toEqual([201, { url: '/pay/l/LINK1' }]);
    expect(route.site.call).not.toHaveBeenCalled();
    expect(link.create.mock.calls[0][0].saasPurchase).not.toHaveProperty('confirmedQuote');
  });
});
