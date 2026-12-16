import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  customerReference, environmentView, ownedTrial, saasAccountOverview, saasTrialCatalog, startSaasTrial, subscriptionView, trialPurchaseId,
  type AccountStatus,
} from '../../src/application/subscriptions/saas-trial.ts';
import { processTrial, queueNextReady, runNext } from '../../src/application/subscriptions/trial-worker.ts';
import { beginTrialConversion } from '../../src/application/subscriptions/saas-payment.ts';

const plan = { name: 'Restaurant mensuel', plan_name: 'Restaurant', item: 'REST-SOCLE', currency: 'XAF', cost: 25000,
  price_determination: 'Fixed Rate', billing_interval: 'Month', billing_interval_count: 1 };
const details = { siteAlias: 'client-fictif', name: 'Client fictif', industry: 'Restaurant', email: 'client@example.test',
  address: { line1: '1 rue fictive', city: 'Brazzaville', country: 'Congo' } };
const trialContract = { subscription: 'SUB-T1', plan: plan.name, mode: 'Trial' as const, status: 'Trialing',
  trial_start: '2026-12-15', trial_end: '2026-12-24', start: '2026-12-15', end: '2026-12-24', state: 'active' as const };
const status = (over: Partial<AccountStatus> = {}): AccountStatus => ({
  customer: 'CUST-1', disabled: false, site: 'client-fictif.erp.konektag.eu',
  environment_request: 'MR-1', environment_request_status: 'Open', contracts: [trialContract], ...over,
});
const plans = new Map([[plan.name, plan]]);

type Calls = Record<string, (args: any) => any>;
function fakeSite(calls: Calls, docs: Record<string, any> = {}, customers: any[] = [], initial: Partial<AccountStatus> = {}) {
  const snapshot = status({ contracts: [], environment_request: null, ...initial });
  const call = vi.fn(async (method: string, args: any) => {
    if (method === 'konektag_360.ticketing.it.list_requests') return { source: true, own: snapshot.environment_request
      ? [{ name: snapshot.environment_request, subject: 'Provisionnement ' + snapshot.site }] : [] };
    if (method === 'konektag_360.ticketing.it.detail') return { status: snapshot.environment_request_status,
      context: { customer: snapshot.customer, domain: snapshot.site, subscription: 'SUB-T1' } };
    if (method === 'konektag_360.ticketing.it.create') return 'MR-1';
    return calls[method](args);
  });
  const list = vi.fn(async (doctype: string) => {
    if (doctype === 'Company') return [{ name: 'Réseau Congo' }];
    if (doctype === 'Customer') return customers;
    if (doctype === 'Subscription') return snapshot.contracts.map(c => ({ name: c.subscription }));
    if (doctype === 'Subscription Plan') return [plan, { ...plan, name: 'Annuel', billing_interval: 'Year' }];
    return [];
  });
  const get = vi.fn(async (doctype: string, name: string) => {
    if (doctype === 'Customer') return { name, alias: details.siteAlias, k360_client_site: snapshot.site, industry: 'Restaurant', disabled: 0 };
    if (doctype === 'Subscription') {
      const c = snapshot.contracts.find(c => c.subscription === name)!;
      return { name, party_type: 'Customer', party: snapshot.customer, status: c.status, k360_access_mode: c.mode,
        trial_period_start: c.trial_start, trial_period_end: c.trial_end, plans: [{ plan: c.plan }] };
    }
    return docs[doctype + '/' + name] ?? null;
  });
  const insert = vi.fn(async (doctype: string, doc: any) => {
    if (doctype === 'Subscription') snapshot.contracts.push(trialContract);
    return { name: doctype === 'Customer' ? 'CUST-1' : 'ADDR-1', customer_type: 'Company', disabled: 0,
      links: [{ link_doctype: 'Customer', link_name: 'CUST-1' }], ...doc };
  });
  return { site: { key: 'KONEKTAG_CG', host: 'congo.erp.konektag.eu', call, list, get, insert, update: vi.fn() } as FrappeSite, call, list, insert };
}
const docs = { 'Company/Réseau Congo': { name: 'Réseau Congo', default_currency: 'XAF' }, ['Subscription Plan/' + plan.name]: plan };

beforeEach(() => {
  db.query.mockReset().mockImplementation(async (sql: string) =>
    ({ rows: sql.includes('SELECT plan_name') ? [{ plan_name: plan.name, domain: 'client-fictif.erp.konektag.eu' }] : [] }));
  links.create.mockReset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T12:00Z'));
});
afterEach(() => { vi.useRealTimers(); });

describe('public catalogue', () => {
  it('previews the installed network rule and excludes yearly plans without a custom RPC', async () => {
    const { site, call } = fakeSite({}, docs);
    const catalog = await saasTrialCatalog(site);
    expect(catalog.plans).toHaveLength(1);
    expect(catalog.plans[0].trial).toEqual({ start: '2026-12-15', end: '2026-12-24', days: 10 });
    expect(call).not.toHaveBeenCalled();
  });
  it('fails closed outside known networks', async () => {
    const { site } = fakeSite({}, docs);
    await expect(saasTrialCatalog({ ...site, host: 'other.example' })).rejects.toMatchObject({ status: 503 });
  });
});

describe('starting the trial', () => {
  const input = { accountId: '11111111-1111-4111-8111-111111111111', email: 'client@example.test', planName: plan.name,
    company: 'Réseau Congo', companyDetails: details, locale: 'fr' as const, operationId: '22222222-2222-4222-8222-222222222222', timeZone: 'Africa/Brazzaville' };

  it.each(['', 'congo', 'liban', 'europe', 'bad--name', 'another.example', '-test', 'a'.repeat(64)])('rejects invalid or reserved alias %s', async siteAlias => {
    const { site, insert } = fakeSite({}, docs);
    await expect(startSaasTrial(site, { ...input, companyDetails: { ...details, siteAlias } }))
      .rejects.toMatchObject({ code: 'SAAS_DOMAIN_UNAVAILABLE' });
    expect(insert).not.toHaveBeenCalled();
  });

  it('refuses another account’s pending domain before any Customer write', async () => {
    db.query.mockImplementation(async (sql: string) => ({ rows: sql.includes('WHERE domain=$1') ? [{}] : [] }));
    const { site, insert } = fakeSite({}, docs);
    await expect(startSaasTrial(site, input)).rejects.toMatchObject({ code: 'SAAS_DOMAIN_UNAVAILABLE' });
    expect(insert).not.toHaveBeenCalled();
  });

  it('does not provision a different site from the one requested', async () => {
    const { site, insert } = fakeSite({}, docs, [{ name: 'CUST-1' }], { site: 'other.erp.konektag.eu' });
    await expect(startSaasTrial(site, input)).rejects.toThrow();
    expect(insert).not.toHaveBeenCalled();
  });

  const receipts = () => db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO konektag.outbox_events'));

  it('rolls back the request if its receipt cannot be queued', async () => {
    const { site } = fakeSite({}, docs, [], { site: null });
    db.query.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO konektag.outbox_events')) throw new Error('queue unavailable');
      return { rows: [] };
    });
    await expect(startSaasTrial(site, input)).rejects.toThrow('queue unavailable');
    expect(db.query).toHaveBeenLastCalledWith('ROLLBACK');
  });

  it('records a pending request without assigning a site or starting the clock', async () => {
    const { site, call, insert } = fakeSite({}, docs, [], { site: null });
    expect(await startSaasTrial(site, input)).toMatchObject({ created: false, pendingTrial: plan.name, subscription: null });
    expect(receipts()).toHaveLength(1);
    expect(receipts()[0][1].slice(1)).toEqual(['User', input.accountId, 'SaasTrialRequested', 1,
      JSON.stringify({ siteKey: site.key, locale: 'fr' })]);
    expect(db.query).toHaveBeenLastCalledWith('COMMIT');
    expect(insert).toHaveBeenCalledWith('Customer', expect.objectContaining({
      alias: 'client-fictif', customer_details: customerReference('KONEKTAG_CG', trialPurchaseId(input.accountId)) }));
    expect(insert).not.toHaveBeenCalledWith('Subscription', expect.anything());
    expect(call).not.toHaveBeenCalled();
    expect(links.create).not.toHaveBeenCalled();
  });
  it('never creates a trial even when a domain is already assigned', async () => {
    const { site, call, insert } = fakeSite({}, docs, [{ name: 'CUST-1' }]);
    const result = await startSaasTrial(site, { ...input, companyDetails: undefined });
    expect(receipts()).toHaveLength(0);
    expect(result.subscription).toBeNull();
    expect(insert).not.toHaveBeenCalled();
    expect(site.update).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });
  it('reuses the existing subscription and request on repeat', async () => {
    const { site, insert, call } = fakeSite({}, docs, [{ name: 'CUST-1' }], status());
    const result = await startSaasTrial(site, input);
    expect(insert).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalledWith('konektag_360.ticketing.it.create', expect.anything());
    expect(receipts()).toHaveLength(0);
    expect(result.created).toBe(false);
    expect(result.subscription?.subscription).toBe('SUB-T1');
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
    const { site } = fakeSite({}, docs, [{ name: 'CUST-1' }], { contracts: [paid] });
    await expect(startSaasTrial(site, input)).rejects.toMatchObject({ code: 'SAAS_TRIAL_ALREADY_USED' });
  });
});

describe('SaaS trial job', () => {
  const row = { account_id: '11111111-1111-4111-8111-111111111111', site_key: 'KONEKTAG_CG',
    customer: 'CUST-1', plan_name: plan.name, domain: 'client-fictif.erp.konektag.eu' };
  function setup(over: Partial<AccountStatus> = {}) {
    // The integration cannot read k360_client_site, even after assignment.
    const network = fakeSite({}, docs, [{ name: row.customer }], { site: null, ...over });
    const operator = vi.fn(async (_row: typeof row) => true);
    return { ...network, operator, run: () => processTrial(network.site, operator, row, db) };
  }

  it.each([
    ['Open', 'waiting'], ['On Hold', 'waiting'], ['Resolved', 'queued'], ['Closed', 'queued'],
    ['expired', 'ended'], ['wrong domain', 'failed'], ['no admin', 'failed'],
  ])('checks provisioning before notifying (%s)', async (state, expected) => {
    const { site } = setup(status({
      environment_request_status: ['Open', 'On Hold', 'Closed'].includes(state) ? state : 'Resolved',
      site: state === 'wrong domain' ? 'other.erp.konektag.eu' : status().site,
      contracts: state === 'expired' ? [{ ...trialContract, trial_start: '2026-11-22', trial_end: '2026-12-01' }] : [trialContract],
    }));
    db.query.mockImplementation(async (sql: string) => ({ rows: sql.includes('FOR UPDATE OF r')
      ? [{ ...row, it_request: 'MR-1', locale: 'en', correlation_id: 'id' }] : [] }));
    const verify = vi.fn(async () => state === 'no admin' ? 'REJECTED' : 'a'.repeat(64));
    expect(await queueNextReady(site, verify, async () => 'ALIGNED')).toBe(expected);
    const events = db.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO konektag.outbox_events'));
    expect(events).toHaveLength(expected === 'queued' ? 1 : 0);
    if (expected === 'queued') {
      expect(verify).toHaveBeenCalledWith(row);
      expect(events[0][1]).toEqual(['id', 'User', row.account_id, 'SaasTrialReady', 1,
        JSON.stringify({ siteKey: row.site_key, locale: 'en', proof: 'a'.repeat(64) })]);
    }
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('SET next_attempt_at=CASE'),
      [row.site_key, row.account_id, expected === 'queued' || expected === 'ended']);
  });

  it('rechecks a delayed trial after the operator updates its dates before notifying', async () => {
    const { site } = setup(status({ environment_request_status: 'Resolved' }));
    vi.setSystemTime(new Date('2026-12-17T12:00Z'));
    db.query.mockImplementation(async (sql: string) => ({ rows: sql.includes('FOR UPDATE OF r')
      ? [{ ...row, it_request: 'MR-1', locale: 'fr', correlation_id: null }] : [] }));
    const verify = vi.fn();
    const align = vi.fn(async () => 'UPDATED');
    expect(await queueNextReady(site, verify, align)).toBe('waiting');
    expect(align).toHaveBeenCalledWith({ ...row, ticket: 'MR-1' });
    expect(verify).not.toHaveBeenCalled();
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('SET next_attempt_at=CASE'),
      [row.site_key, row.account_id, false]);
  });

  it('locks a pending request, checks routing and records the ticket', async () => {
    const { site, operator } = setup();
    vi.stubEnv('MARKETPLACE_TRANSACTION_MERCHANTS', JSON.stringify({ 'konektag-cg': { site: row.site_key } }));
    db.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FOR UPDATE SKIP LOCKED')) return { rows: [row] };
      if (sql.includes('SELECT country')) return { rows: [{ country: 'CG' }] };
      if (sql.includes('payment_country_mappings')) return { rows: [{ payment_country: 'CG' }] };
      return { rows: [] };
    });
    try {
      expect(await runNext(site, operator)).toBe('submitted');
      expect(db.query).toHaveBeenCalledWith(expect.stringContaining('SET it_request=$3'), [row.site_key, row.account_id, 'MR-1']);
    } finally { vi.unstubAllEnvs(); }
  });

  it('keeps an unavailable worker visible without granting access to a requested domain', async () => {
    const { site } = setup();
    db.query.mockImplementation(async (sql: string) => ({ rows: sql.includes('SELECT plan_name')
      ? [{ ...row, attempts: 5, it_request: null }] : [] }));
    const overview = await saasAccountOverview(site, { accountId: row.account_id, email: details.email, timeZone: 'Africa/Brazzaville' });
    expect(overview).toMatchObject({ trialBlocked: true, pendingDomain: row.domain, environments: [], subscriptions: [] });
  });

  it('assigns and rereads the domain, creates the trial then submits IT as the integration', async () => {
    const { run, operator, insert, call } = setup();
    expect(await run()).toBe('MR-1');
    expect(operator).toHaveBeenCalledWith(row);
    expect(operator.mock.invocationCallOrder[0]).toBeLessThan(insert.mock.invocationCallOrder[0]);
    expect(insert).toHaveBeenCalledWith('Subscription', { company: 'Réseau Congo', party_type: 'Customer',
      party: row.customer, k360_access_mode: 'Trial', plans: [{ plan: row.plan_name, qty: 1 }] });
    expect(call).toHaveBeenLastCalledWith('konektag_360.ticketing.it.create', expect.objectContaining({
      customer: row.customer, subscription: 'SUB-T1', domain: row.domain, activity: 'Restaurant' }));
    expect(links.create).not.toHaveBeenCalled();
  });

  it.each(['rejected','unreachable'])('stops before subscription and IT for an operator %s', async reason => {
    const { run, operator, insert, call } = setup();
    if (reason === 'unreachable') operator.mockRejectedValueOnce(new Error('Unavailable'));
    else operator.mockResolvedValueOnce(false);
    await expect(run()).rejects.toThrow();
    expect(insert).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it('reuses the contract after an interrupted IT submission', async () => {
    const { run, insert, operator, call } = setup({ contracts: [trialContract] });
    expect(await run()).toBe('MR-1');
    expect(operator).toHaveBeenCalledWith(row);
    expect(insert).not.toHaveBeenCalled();
    expect(call).toHaveBeenLastCalledWith('konektag_360.ticketing.it.create', expect.anything());
  });

  it('reuses a verified IT ticket and never duplicates the contract', async () => {
    const { run, insert, call } = setup(status());
    expect(await run()).toBe('MR-1');
    expect(insert).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalledWith('konektag_360.ticketing.it.create', expect.anything());
  });

  it('will not provision an expired trial', async () => {
    const { run, insert, call } = setup({ contracts: [{...trialContract, trial_start:'2026-10-01', trial_end:'2026-10-10'}] });
    await expect(run()).rejects.toThrow();
    expect(insert).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });
});

describe('Mon abonnement', () => {
  const today = '2026-12-20';
  it('shows the trial end, the remaining days and defers payment until expiration', () => {
    expect(subscriptionView(status(), plans, today)).toMatchObject({ state: 'trial', end: '2026-12-24', daysRemaining: 5,
      offer: { id: plan.name, price: { amount: '25000', currency: 'XAF' } }, actions: [] });
  });
  it('offers "subscribe" after the trial expired', () => {
    const view = subscriptionView(status({ environment_request_status: 'Resolved', contracts: [{ ...trialContract, state: 'expired' }] }), plans, '2026-12-30');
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
  it('only exposes the URL of the provisioned site belonging to this subscription', () => {
    const ready = status({ environment_request_status: 'Resolved' });
    const url = (over: Partial<AccountStatus>) =>
      subscriptionView({ ...ready, ...over }, plans, '2026-12-16').siteUrl;
    expect(url({})).toBe('https://client-fictif.erp.konektag.eu/');
    expect(url({ environment_request_status: 'Closed', site: 'second.erp.konektag.eu' }))
      .toBe('https://second.erp.konektag.eu/');
    expect(url({ environment_request_status: 'Open' })).toBeNull();
    expect(url({ environment_request_status: 'On Hold' })).toBeNull();
    expect(url({ site: 'europe.erp.konektag.eu' })).toBeNull();
    expect(url({ disabled: true })).toBeNull();
    expect(url({ contracts: [{ ...trialContract, state: 'expired' }] })).toBeNull();
  });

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
    'konektag_360.link_pay.saas_quote.total': () => ({ currency: 'XAF', grandTotal: '29750', netUnitRate: '25000',
      taxes: [], taxTemplate: null, itemTaxTemplate: null }),
  }, { ...docs, 'Mode of Payment/Konektag Link Pay': { enabled: 1, accounts: [{ company: 'Réseau Congo', default_account: 'Link Pay - RC' }] } },
  [{ name: 'CUST-1' }], status({ environment_request_status: 'Resolved', contracts: [{ ...trialContract, trial_start: '2026-11-01', trial_end: '2026-11-10' }], ...over }));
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
