import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FrappeSite } from '../../src/application/marketplace-transactions/frappe-site.ts';

const db = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn() }));
vi.mock('../../src/infrastructure/database/pool.ts', () => ({
  default: { query: db.query, connect: vi.fn(async () => db) },
}));
const links = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../../src/application/link-pay/network-link-service.ts', () => ({ networkLinkService: links }));
vi.mock('../../src/application/link-pay/frappe-site-routing.ts', async original => ({
  ...await original<object>(),
  beneficiaryTerms: vi.fn(async () => ({ currency: 'XAF' })),
}));

import {
  customerReference, environmentView, ownedTrial, saasTrialCatalog, startSaasTrial, subscriptionView, trialPurchaseId,
  type AccountStatus,
} from '../../src/application/subscriptions/saas-trial.ts';
import { beginTrialConversion } from '../../src/application/subscriptions/saas-payment.ts';

const plan = { name: 'Restaurant mensuel', plan_name: 'Restaurant', item: 'REST-SOCLE', currency: 'XAF', cost: 25000,
  price_determination: 'Fixed Rate', billing_interval: 'Month', billing_interval_count: 1 };
const details = { name: 'Client fictif', industry: 'Restaurant', email: 'client@example.test',
  address: { line1: '1 rue fictive', city: 'Brazzaville', country: 'Congo' } };
const trialContract = { subscription: 'SUB-T1', plan: plan.name, mode: 'Trial' as const, status: 'Trialing',
  trial_start: '2026-12-15', trial_end: '2026-12-24', start: '2026-12-15', end: '2026-12-24', state: 'active' as const };
const status = (over: Partial<AccountStatus> = {}): AccountStatus => ({
  customer: 'CUST-1', disabled: false, site: 'client-fictif.erp.konektag.eu',
  environment_request: 'MR-1', environment_request_status: 'Open', contracts: [trialContract], ...over,
});
const plans = new Map([[plan.name, plan]]);

type Calls = Record<string, (args: any) => any>;
function fakeSite(calls: Calls, docs: Record<string, any> = {}, customers: any[] = []) {
  const call = vi.fn(async (method: string, args: any) => calls[method](args));
  const list = vi.fn(async (doctype: string) => {
    if (doctype === 'Company') return [{ name: 'Réseau Congo' }];
    if (doctype === 'Customer') return customers;
    if (doctype === 'Subscription Plan') return [plan, { ...plan, name: 'Annuel', billing_interval: 'Year' }];
    if (doctype === 'Address') return [];
    return [];
  });
  const get = vi.fn(async (doctype: string, name: string) => docs[doctype + '/' + name] ?? null);
  const insert = vi.fn(async (doctype: string, doc: any) => ({ name: doctype === 'Customer' ? 'CUST-1' : 'ADDR-1',
    customer_type: 'Company', disabled: 0, links: [{ link_doctype: 'Customer', link_name: 'CUST-1' }], ...doc }));
  const update = vi.fn();
  return { site: { key: 'KONEKTAG_CG', host: 'cg.test', call, list, get, insert, update } as unknown as FrappeSite,
    call, list, insert };
}
const docs = { 'Company/Réseau Congo': { name: 'Réseau Congo', default_currency: 'XAF' }, ['Subscription Plan/' + plan.name]: plan };

beforeEach(() => {
  db.query.mockReset().mockResolvedValue({ rows: [] });
  links.create.mockReset();
});

describe('public catalogue', () => {
  it('publishes eligible plans with the trial dates computed by Frappe, never a local duration', async () => {
    const { site, call } = fakeSite({
      'konektag_360.lifecycle.saas.trial_terms': () => ({ [plan.name]: { start: '2026-12-15', end: '2026-12-21', days: 7 } }),
    }, docs);
    const catalog = await saasTrialCatalog(site);
    expect(call).toHaveBeenCalledWith('konektag_360.lifecycle.saas.trial_terms', { plan_names: JSON.stringify([plan.name]) });
    expect(catalog).toEqual({ currency: 'XAF', plans: [{ id: plan.name, label: 'Restaurant', activity: 'Restaurant',
      price: { amount: '25000', currency: 'XAF', interval: 'month', taxIncluded: false },
      trial: { days: 7, start: '2026-12-15', end: '2026-12-21' } }] });
  });

  it('hides a plan whose trial rule Frappe does not return', async () => {
    const { site } = fakeSite({ 'konektag_360.lifecycle.saas.trial_terms': () => ({}) }, docs);
    expect((await saasTrialCatalog(site)).plans).toEqual([]);
  });
});

describe('starting the trial', () => {
  const input = { accountId: '11111111-1111-4111-8111-111111111111', email: 'client@example.test', planName: plan.name,
    company: 'Réseau Congo', companyDetails: details, operationId: '22222222-2222-4222-8222-222222222222', timeZone: 'Africa/Brazzaville' };

  it('creates the Customer and the Frappe Trial without any payment link', async () => {
    const { site, call, insert } = fakeSite({
      'konektag_360.lifecycle.saas.start_trial': () => ({ ...status(), created: true }),
    }, docs);
    const result = await startSaasTrial(site, input);
    expect(insert).toHaveBeenCalledWith('Customer', expect.objectContaining({
      customer_details: customerReference('KONEKTAG_CG', trialPurchaseId(input.accountId)), industry: 'Restaurant' }));
    expect(call).toHaveBeenCalledWith('konektag_360.lifecycle.saas.start_trial', {
      customer_name: 'CUST-1', plan_name: plan.name, company: 'Réseau Congo', operation: input.operationId });
    expect(links.create).not.toHaveBeenCalled();
    expect(result.created).toBe(true);
    expect(result.subscription).toMatchObject({ state: 'trial', end: '2026-12-24',
      actions: [{ action: 'subscribe', subscription: 'SUB-T1' }] });
    expect(result.environment).toMatchObject({ state: 'preparing', url: null, login: null, connect: null });
  });

  it('returns the same contract on a repeat or a double click, without a second Customer', async () => {
    const { site, insert } = fakeSite({
      'konektag_360.lifecycle.saas.start_trial': () => ({ ...status(), created: false }),
    }, docs, [{ name: 'CUST-1' }]);
    const result = await startSaasTrial(site, { ...input, operationId: '33333333-3333-4333-8333-333333333333' });
    expect(insert).not.toHaveBeenCalled();
    expect(result.created).toBe(false);
    expect(result.subscription.subscription).toBe('SUB-T1');
  });

  it('refuses a trial to an account that already paid a SaaS contract on this network', async () => {
    db.query.mockResolvedValue({ rows: [{ customer: 'CUST-PAID' }] });
    const { site, call } = fakeSite({}, docs);
    await expect(startSaasTrial(site, input)).rejects.toMatchObject({ code: 'SAAS_TRIAL_ALREADY_USED', status: 409 });
    expect(call).not.toHaveBeenCalled();
  });

  it('refuses a plan that is not a monthly fixed-rate plan of the network currency', async () => {
    const { site } = fakeSite({}, { ...docs, ['Subscription Plan/' + plan.name]: { ...plan, currency: 'EUR' } });
    await expect(startSaasTrial(site, input)).rejects.toMatchObject({ code: 'SAAS_PLAN_NOT_AVAILABLE', status: 422 });
  });

  it('reports a Customer whose first contract is not a trial as already used', async () => {
    const paid = { ...trialContract, subscription: 'SUB-P1', mode: 'Prepaid' as const, trial_start: null, trial_end: null };
    const { site } = fakeSite({
      'konektag_360.lifecycle.saas.start_trial': () => ({ ...status({ contracts: [paid] }), created: false }),
    }, docs, [{ name: 'CUST-1' }]);
    await expect(startSaasTrial(site, input)).rejects.toMatchObject({ code: 'SAAS_TRIAL_ALREADY_USED' });
  });
});

describe('Mon abonnement', () => {
  const today = '2026-12-20';
  it('shows the trial end, the remaining days and "subscribe"', () => {
    expect(subscriptionView(status(), plans, today)).toMatchObject({ state: 'trial', end: '2026-12-24', daysRemaining: 5,
      offer: { id: plan.name, price: { amount: '25000', currency: 'XAF' } }, actions: [{ action: 'subscribe' }] });
  });
  it('offers "subscribe" after the trial expired', () => {
    const view = subscriptionView(status({ contracts: [{ ...trialContract, state: 'expired' }] }), plans, '2026-12-30');
    expect(view).toMatchObject({ state: 'trial_expired', daysRemaining: 0, actions: [{ action: 'subscribe' }] });
  });
  it('keeps the trial and announces the paid period scheduled after it, without a second payment', () => {
    const next = { ...trialContract, subscription: 'SUB-P1', mode: 'Prepaid' as const, state: 'scheduled' as const,
      start: '2026-12-25', end: '2027-01-24', trial_start: null, trial_end: null };
    expect(subscriptionView(status({ contracts: [trialContract, next] }), plans, today)).toMatchObject({
      state: 'trial', nextPeriod: { start: '2026-12-25', end: '2027-01-24' }, actions: [] });
  });
  it('shows the paid deadline and "renew", then "reactivate" once expired', () => {
    const paid = { ...trialContract, subscription: 'SUB-P1', mode: 'Prepaid' as const, start: '2026-12-25', end: '2027-01-24' };
    const expiredTrial = { ...trialContract, state: 'expired' as const };
    expect(subscriptionView(status({ contracts: [expiredTrial, paid] }), plans, '2027-01-01')).toMatchObject({
      state: 'active', end: '2027-01-24', mode: 'Prepaid', actions: [{ action: 'renew', subscription: 'SUB-P1' }] });
    expect(subscriptionView(status({ contracts: [expiredTrial, { ...paid, state: 'expired' }] }), plans, '2027-02-01'))
      .toMatchObject({ state: 'expired', actions: [{ action: 'reactivate', subscription: 'SUB-P1' }] });
  });
  it('never invents a deadline when Frappe has none', () => {
    const pending = { ...trialContract, subscription: 'SUB-P1', mode: 'Prepaid' as const, state: 'pending' as const,
      start: null, end: null, trial_start: null, trial_end: null };
    expect(subscriptionView(status({ contracts: [{ ...trialContract, state: 'expired' }, pending] }), plans, '2026-12-30'))
      .toMatchObject({ state: 'payment_processing', end: null, daysRemaining: null, actions: [] });
  });
  it('suspends a disabled Customer', () => {
    expect(subscriptionView(status({ disabled: true }), plans, today)).toMatchObject({ state: 'suspended', actions: [] });
  });
});

describe('Mon environnement', () => {
  it('has no block without a site and no access while provisioning', () => {
    expect(environmentView(status({ site: null }), 'a@example.test')).toBeNull();
    expect(environmentView(status(), 'a@example.test')).toMatchObject({ state: 'preparing', url: null, connect: null });
    expect(environmentView(status({ environment_request_status: 'On Hold' }), 'a@example.test')).toMatchObject({ state: 'attention', url: null });
  });
  it('opens the canonical HTTPS site in a new tab once ready, without credentials in the URL', () => {
    expect(environmentView(status({ environment_request_status: 'Resolved' }), 'a@example.test')).toEqual({
      site: 'client-fictif.erp.konektag.eu', state: 'ready', url: 'https://client-fictif.erp.konektag.eu/',
      login: 'a@example.test', connect: { url: 'https://client-fictif.erp.konektag.eu/login', target: '_blank' } });
  });
  it('hides the access when the right expired or the domain is not a Konektag site', () => {
    expect(environmentView(status({ environment_request_status: 'Closed', contracts: [{ ...trialContract, state: 'expired' }] }), 'a@example.test'))
      .toMatchObject({ state: 'expired', url: null, login: null, connect: null });
    expect(environmentView(status({ environment_request_status: 'Resolved', site: 'evil.example.com' }), 'a@example.test'))
      .toMatchObject({ state: 'unavailable', url: null });
  });
});

describe('paying after the trial', () => {
  const account = '11111111-1111-4111-8111-111111111111';
  const paying = (over: Partial<AccountStatus> = {}) => fakeSite({
    'konektag_360.lifecycle.saas.account_status': () => status(over),
    'konektag_360.link_pay.saas_quote.total': () => ({ currency: 'XAF', grandTotal: '29750', netUnitRate: '25000',
      taxes: [], taxTemplate: null, itemTaxTemplate: null }),
  }, { ...docs, 'Mode of Payment/Konektag Link Pay': { enabled: 1, accounts: [{ company: 'Réseau Congo', default_account: 'Link Pay - RC' }] } },
  [{ name: 'CUST-1' }]);
  const conversion = { accountId: account, purchaseId: '44444444-4444-4444-8444-444444444444', company: 'Réseau Congo',
    subscription: 'SUB-T1', locale: 'fr' as const };

  it('creates one Link Pay link for the same Customer, marked as converting the trial', async () => {
    links.create.mockResolvedValue({ status: 'Active', url_slug: 'abc' });
    const { site, call } = paying();
    await expect(beginTrialConversion(site, conversion)).resolves.toEqual({ url: '/pay/l/abc' });
    expect(call).toHaveBeenCalledWith('konektag_360.link_pay.saas_quote.total', expect.objectContaining({ customer: 'CUST-1', item_code: 'REST-SOCLE' }));
    expect(links.create).toHaveBeenCalledWith(expect.objectContaining({ saasPurchase: expect.objectContaining({
      customer: 'CUST-1', planName: plan.name, convertsTrial: 'SUB-T1', unitMinor: 25000 }) }));
  });

  it('returns the payable link again instead of a second one', async () => {
    db.query.mockImplementation(async (sql: string) => /convertsTrial/.test(sql) ? { rows: [{ id: 'ci', public_id: 'same', status: 'ISSUED',
      collection_source: { unitMinor: 25000, taxQuote: { totalMinor: 29750, netUnitRate: '25000', taxTemplate: null, taxes: [], itemTaxTemplate: null } } }] } : { rows: [] });
    const { site } = paying();
    await expect(beginTrialConversion(site, conversion)).resolves.toEqual({ url: '/pay/l/same' });
    expect(links.create).not.toHaveBeenCalled();
  });

  it('refuses a trial of another account and a trial already paid', async () => {
    const other = fakeSite({}, docs, []);
    await expect(ownedTrial(other.site, account, 'SUB-T1')).rejects.toMatchObject({ code: 'SUBSCRIPTION_NOT_AVAILABLE', status: 404 });
    const paid = { ...trialContract, subscription: 'SUB-P1', mode: 'Prepaid' as const };
    await expect(beginTrialConversion(paying({ contracts: [trialContract, paid] }).site, conversion))
      .rejects.toMatchObject({ code: 'SUBSCRIPTION_ALREADY_PAID', status: 409 });
    await expect(beginTrialConversion(paying().site, { ...conversion, subscription: 'SUB-OTHER' }))
      .rejects.toMatchObject({ code: 'SUBSCRIPTION_NOT_AVAILABLE' });
  });
});
