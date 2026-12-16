import { clientSite, preview, readNetwork } from './network-trial.ts';
import { OutboxRepository } from '../../infrastructure/repositories/outbox-repository.ts';
import { getCorrelationId } from '../../infrastructure/correlation-id.ts';
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import pool from '../../infrastructure/database/pool.ts';
import { FrappeSiteError, type FrappeSite } from '../marketplace-transactions/frappe-site.ts';
import { createSubscriptionCustomer, SubscriptionCustomerError, type CompanyDetails } from './customer.ts';
import { provisionedActivity } from './provisioned-activity.ts';

export type SaasTrialErrorCode =
  | 'SAAS_DOMAIN_UNAVAILABLE'
  | 'SAAS_PLAN_NOT_AVAILABLE'
  | 'SAAS_TRIAL_ALREADY_USED'
  | 'SAAS_TRIAL_UNAVAILABLE'
  | 'SAAS_COMPANY_DETAILS_INVALID'
  | 'SUBSCRIPTION_NOT_AVAILABLE'
  | 'SUBSCRIPTION_ALREADY_PAID'
  | 'SUBSCRIPTION_NETWORK_BILLING_UNAVAILABLE'
  | 'SAAS_ACCOUNT_STATUS_UNAVAILABLE';

export class SaasTrialError extends Error {
  constructor(readonly code: SaasTrialErrorCode, readonly status: 404 | 409 | 422 | 503,
    readonly detail?: Record<string, unknown>) {
    super(code);
    this.name = 'SaasTrialError';
  }
  body() { return { error: this.code, ...(this.detail ?? {}) }; }
}

export async function networkCompany(site: FrappeSite): Promise<string> {
  const companies = await site.list('Company', [], ['name'], 2);
  const company = companies[0]?.name;
  if (companies.length !== 1 || typeof company !== 'string' || !company.trim())
    throw new SaasTrialError('SUBSCRIPTION_NETWORK_BILLING_UNAVAILABLE', 503);
  return company;
}

/** Monthly fixed-rate plan billed in the network company currency (same rule as Link Pay checkout). */
export function billablePlan(plan: any, currency: string | undefined) {
  return !!plan?.name && !!plan.item && plan.price_determination === 'Fixed Rate'
    && plan.billing_interval === 'Month' && Number(plan.billing_interval_count) === 1
    && Number(plan.cost) > 0 && !!currency && plan.currency === currency;
}

/** Public catalogue: eligible plans, monthly price and the trial rule effective in Frappe today. */
export async function saasTrialCatalog(site: FrappeSite) {
  const company = await networkCompany(site);
  const { default_currency: currency } = await site.get('Company', company) ?? {};
  const plans = (await site.list('Subscription Plan', [
    ['price_determination', '=', 'Fixed Rate'], ['billing_interval', '=', 'Month'],
    ['billing_interval_count', '=', 1], ['currency', '=', currency ?? ''],
  ], ['name', 'plan_name', 'item', 'currency', 'cost', 'price_determination', 'billing_interval', 'billing_interval_count'],
  100, 'name asc')).filter(plan => billablePlan(plan, currency));
  const trial = preview(site);
  if (!trial) throw new SaasTrialError('SAAS_TRIAL_UNAVAILABLE', 503);
  return {
    currency: currency ?? null,
    plans: plans.map(plan => ({
      id: plan.name,
      label: plan.plan_name || plan.name,
      activity: provisionedActivity(plan.item, '') || null,
      price: { amount: String(plan.cost), currency: plan.currency, interval: 'month', taxIncluded: false },
      trial,
    })),
  };
}

/** Stable link between a Konektag account and its trial Customer, verified server-side only. */
export const trialPurchaseId = (accountId: string) => 'trial:' + accountId;
export const customerReference = (siteKey: string, purchaseId: string) =>
  'Konektag SaaS ' + createHash('sha256').update(JSON.stringify([siteKey, purchaseId])).digest('hex');

async function trialCustomer(site: FrappeSite, accountId: string): Promise<string | null> {
  const found = await site.list('Customer', [['customer_details', '=', customerReference(site.key, trialPurchaseId(accountId))]], ['name'], 2);
  if (found.length > 1) throw new SaasTrialError('SAAS_ACCOUNT_STATUS_UNAVAILABLE', 503);
  return found[0]?.name ?? null;
}

/** Customers of SaaS purchases this account paid itself through Link Pay (existing rule of Mon compte). */
async function paidCustomers(db: Pick<PoolClient, 'query'>, siteKey: string, accountId: string): Promise<string[]> {
  const { rows } = await db.query(`
    SELECT DISTINCT COALESCE(l.collection_source->>'customer', d.payload->>'saasCustomer') AS customer
    FROM konektag.link_pay_network_links l
    JOIN konektag.link_pay_network_transactions t ON t.checkout_intent_id = l.checkout_intent_id
    JOIN konektag.k_operations k ON k.id = t.k_operation_id AND k.status = 'completed'
    LEFT JOIN konektag.link_pay_site_webhooks d ON d.transaction_id = t.id
      AND d.target_site = l.issuer_site AND d.payload @> '{"saasFulfilled":true}'::jsonb
    WHERE l.issuer_site = $1 AND l.collection_source_type = 'saas_purchase'
      AND t.payer_user_id = $2 AND l.collection_source->>'accountId' = $2::text`, [siteKey, accountId]);
  return rows.map(row => row.customer).filter((name): name is string => typeof name === 'string' && !!name);
}

export async function accountCustomers(site: FrappeSite, accountId: string, db: Pick<PoolClient, 'query'> = pool) {
  const [trial, paid] = await Promise.all([trialCustomer(site, accountId), paidCustomers(db, site.key, accountId)]);
  return { trial, all: [...new Set([...(trial ? [trial] : []), ...paid])] };
}

type Contract = {
  subscription: string; plan: string | null; mode: 'Trial' | 'Prepaid' | 'Project Included'; status: string;
  trial_start: string | null; trial_end: string | null; start: string | null; end: string | null;
  state: 'active' | 'scheduled' | 'expired' | 'revoked' | 'pending';
};
export type AccountStatus = {
  customer: string; disabled: boolean; site: string | null;
  environment_request: string | null; environment_request_status: string | null; contracts: Contract[];
};

async function pendingPlan(db: Pick<PoolClient, 'query'>, site: FrappeSite, id: string, customer: string) {
  const { rows } = await db.query(
    'SELECT plan_name, domain, attempts, it_request FROM konektag.saas_trial_requests WHERE site_key=$1 AND account_id=$2 AND customer=$3',
    [site.key, id, customer]);
  return rows[0] as { plan_name: string; domain: string; attempts: number; it_request: string | null } | undefined;
}

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400_000);

export function localToday(timeZone: string, at = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

export type SubscriptionView = ReturnType<typeof subscriptionView>;

/** Mon abonnement: state, deadline and allowed action, only from Frappe contract data. */
export function subscriptionView(status: AccountStatus, plans: Map<string, any>, today: string) {
  const contracts = status.contracts;
  const trial = contracts.find(c => c.mode === 'Trial') ?? null;
  const paid = contracts.filter(c => c.mode !== 'Trial');
  const live = paid.filter(c => c.state === 'active' || c.state === 'scheduled');
  const current = paid.find(c => c.state === 'active') ?? null;
  const prepaid = contracts.filter(c => c.mode === 'Prepaid');
  let state: 'trial' | 'trial_expired' | 'active' | 'payment_processing' | 'expired' | 'suspended';
  let end: string | null;
  if (status.disabled || (trial?.state === 'revoked' && !paid.length) || (paid.length > 0 && paid.every(c => c.state === 'revoked'))) {
    state = 'suspended'; end = null;
  } else if (current) {
    state = 'active';
    end = live.map(c => c.end).filter((d): d is string => !!d).sort().at(-1) ?? null;
  } else if (trial && trial.state === 'active') {
    state = 'trial'; end = trial.trial_end ?? trial.end;
  } else if (trial?.state === 'pending' || trial?.state === 'scheduled' || paid.some(c => c.state === 'pending' || c.state === 'scheduled')) {
    state = 'payment_processing'; end = null;
  } else if (paid.length === 0 && trial) {
    state = 'trial_expired'; end = trial.trial_end ?? trial.end;
  } else {
    state = 'expired'; end = paid.map(c => c.end).filter((d): d is string => !!d).sort().at(-1) ?? null;
  }
  // A paid period already scheduled after the trial: no second payment is offered.
  const next = trial && trial.state === 'active' ? live.find(c => c.state === 'scheduled') ?? null : null;
  const reference = current ?? next ?? prepaid.at(-1) ?? trial;
  const actions: { action: 'subscribe' | 'reactivate' | 'renew'; subscription: string }[] = [];
  if (state === 'trial_expired' && trial && status.site && clientSite(status.site)
      && ['Resolved', 'Closed'].includes(status.environment_request_status ?? '') && prepaid.length === 0 && !next)
    actions.push({ action: 'subscribe', subscription: trial.subscription });
  const renewable = prepaid.filter(c => c.state !== 'pending' && c.state !== 'revoked').at(-1);
  if (state === 'active' && renewable) actions.push({ action: 'renew', subscription: renewable.subscription });
  if (state === 'expired' && renewable) actions.push({ action: 'reactivate', subscription: renewable.subscription });
  const plan = reference?.plan ? plans.get(reference.plan) : null;
  return {
    subscription: reference?.subscription ?? null,
    siteUrl: environmentView(status, null)?.url ?? null,
    offer: plan ? { id: plan.name, label: plan.plan_name || plan.name,
      price: billablePlan(plan, plan.currency)
        ? { amount: String(plan.cost), currency: plan.currency, interval: 'month', taxIncluded: false } : null } : null,
    state,
    mode: reference?.mode ?? null,
    trial: trial ? { start: trial.trial_start, end: trial.trial_end ?? trial.end } : null,
    end,
    daysRemaining: end && end >= today ? daysBetween(today, end) + 1 : end ? 0 : null,
    nextPeriod: next ? { start: next.start, end: next.end } : null,
    actions,
  };
}

/** Mon environnement: readiness of the site, without access before it is ready and allowed. */
export function environmentView(status: AccountStatus, email: string | null) {
  if (!status.site) return null;
  const allowed = !status.disabled && status.contracts.some(c => c.state === 'active');
  const valid = clientSite(status.site);
  const request = status.environment_request_status;
  const provisioning = !status.environment_request || !valid ? 'unavailable'
    : request === 'Resolved' || request === 'Closed' ? 'ready'
      : request === 'On Hold' ? 'attention' : 'preparing';
  const state = provisioning === 'ready' && !allowed
    ? (status.contracts.some(c => c.state === 'revoked') || status.disabled ? 'suspended' : 'expired')
    : provisioning;
  const ready = state === 'ready';
  return {
    site: status.site,
    state,
    url: ready ? `https://${status.site}/` : null,
    login: ready ? email : null,
    connect: ready ? { url: `https://${status.site}/login`, target: '_blank' } : null,
  };
}

async function plansOf(site: FrappeSite, statuses: AccountStatus[]) {
  const names = [...new Set(statuses.flatMap(s => s.contracts.map(c => c.plan)).filter((n): n is string => !!n))];
  const plans = await Promise.all(names.map(name => site.get('Subscription Plan', name).catch(() => null)));
  return new Map(plans.filter(Boolean).map(plan => [plan.name, plan]));
}

/** Mon abonnement and Mon environnement of the account on its network. */
export async function saasAccountOverview(site: FrappeSite, input: { accountId: string; email: string | null; timeZone: string }) {
  const { all, trial } = await accountCustomers(site, input.accountId);
  const today = localToday(input.timeZone);
  const choice = trial ? await pendingPlan(pool, site, input.accountId, trial) : undefined;
  const statuses = await Promise.all(all.map(async customer =>
    (await readNetwork(site, customer, today, customer === trial
      ? { domain: choice?.domain, ticket: choice?.it_request } : {})).status));
  const pending = statuses.find(s => s.customer === trial && !s.disabled && !s.environment_request &&
    (!s.contracts.length || (s.contracts.length === 1 && s.contracts[0].mode === 'Trial' && s.contracts[0].state === 'active')));
  const request = pending && !choice?.it_request ? choice : undefined;
  const plans = await plansOf(site, statuses);
  return {
    today, trialBlocked: !!request && request.attempts >= 5, pendingTrial: request?.plan_name ?? null, pendingDomain: request?.domain ?? null,
    subscriptions: statuses.filter(s => s.contracts.length).map(status => subscriptionView(status, plans, today)),
    environments: statuses.filter(status => status !== pending).map(status => environmentView(status, input.email)).filter(Boolean),
  };
}

async function lock<T>(key: string, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

/** Submit the customer's choice. Only the network automation can start a trial. */
export async function startSaasTrial(site: FrappeSite, input: {
  accountId: string; email: string | null; planName: string; company: string;
  companyDetails?: CompanyDetails; locale: 'fr' | 'en'; operationId: string; timeZone: string;
}) {
  return lock('saas-trial:' + site.key + ':' + input.accountId, async client => {
    const { trial, all } = await accountCustomers(site, input.accountId, client);
    if (all.some(id => id !== trial)) {
      // The account already holds a paid contract on this network: no trial is offered.
      throw new SaasTrialError('SAAS_TRIAL_ALREADY_USED', 409);
    }
    const plan = await site.get('Subscription Plan', input.planName).catch((error: unknown) => {
      if (error instanceof FrappeSiteError && error.code === 'SITE_REJECTED') return null;
      throw error;
    });
    const company = await site.get('Company', input.company);
    if (!preview(site) || plan?.name !== input.planName || !billablePlan(plan, company?.default_currency))
      throw new SaasTrialError('SAAS_PLAN_NOT_AVAILABLE', 422);
    let customer = trial;
    const requested = customer ? await pendingPlan(client, site, input.accountId, customer) : undefined;
    let domain = requested?.domain;
    if (!customer || !requested) {
      if (!input.companyDetails) throw new SaasTrialError('SAAS_COMPANY_DETAILS_INVALID', 422);
      const alias = input.companyDetails.siteAlias;
      domain = alias + '.erp.konektag.eu';
      if (!alias || alias.includes('--') || !clientSite(domain))
        throw new SaasTrialError('SAAS_DOMAIN_UNAVAILABLE', 409);
      // Serialize requests for a shared hostname across all API networks.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['saas-domain:' + domain]);
      const reserved = await client.query('SELECT 1 FROM konektag.saas_trial_requests WHERE domain=$1', [domain]);
      if (reserved.rows.length)
        throw new SaasTrialError('SAAS_DOMAIN_UNAVAILABLE', 409);
      try {
        customer = await createSubscriptionCustomer(site, trialPurchaseId(input.accountId), {
          ...input.companyDetails, industry: provisionedActivity(plan.item, input.companyDetails.industry),
        });
      } catch (error) {
        if (error instanceof SubscriptionCustomerError) throw new SaasTrialError('SAAS_COMPANY_DETAILS_INVALID', 422);
        throw error;
      }
      await client.query('INSERT INTO konektag.saas_trial_requests(site_key,account_id,customer,plan_name,domain) VALUES($1,$2,$3,$4,$5)',
        [site.key, input.accountId, customer, plan.name, domain]);
      // Same transaction as the first insert. Replays and rolled-back requests never enqueue mail.
      await new OutboxRepository(client).insert({
        correlationId: getCorrelationId(), aggregateType: 'User', aggregateId: input.accountId,
        eventType: 'SaasTrialRequested', eventVersion: 1,
        payload: { siteKey: site.key, locale: input.locale },
      });
    } else if (requested.plan_name !== input.planName ||
        (input.companyDetails && domain !== input.companyDetails.siteAlias + '.erp.konektag.eu')) {
      throw new SaasTrialError('SAAS_TRIAL_ALREADY_USED', 409);
    }
    if (!domain) throw new SaasTrialError('SAAS_DOMAIN_UNAVAILABLE', 409);
    const today = localToday(input.timeZone);
    const { status } = await readNetwork(site, customer, today, { domain, ticket: requested?.it_request });
    if (status.disabled || (status.site && status.site !== domain)
        || status.contracts.some(c => c.mode !== 'Trial' || c.plan !== plan.name))
      throw new SaasTrialError('SAAS_TRIAL_ALREADY_USED', 409);
    if (!status.contracts.length || !status.environment_request)
      return { created: false, pendingTrial: plan.name, subscription: null, environment: null };
    return { created: false, subscription: subscriptionView(status, await plansOf(site, [status]), today),
      environment: environmentView(status, input.email) };
  });
}

/** Ownership of a trial contract the account converts to a paid subscription. */
export async function ownedTrial(site: FrappeSite, accountId: string, subscription: string) {
  const customer = await trialCustomer(site, accountId);
  if (!customer) throw new SaasTrialError('SUBSCRIPTION_NOT_AVAILABLE', 404);
  const terms = preview(site);
  if (!terms) throw new SaasTrialError('SAAS_ACCOUNT_STATUS_UNAVAILABLE', 503);
  const choice = await pendingPlan(pool, site, accountId, customer);
  const { status } = await readNetwork(site, customer, terms.start, { domain: choice?.domain, ticket: choice?.it_request });
  const trial = status.contracts.find(c => c.mode === 'Trial' && c.subscription === subscription);
  if (!trial || status.disabled) throw new SaasTrialError('SUBSCRIPTION_NOT_AVAILABLE', 404);
  if (status.contracts.some(c => c.mode !== 'Trial')) throw new SaasTrialError('SUBSCRIPTION_ALREADY_PAID', 409);
  // The installed apply() rejects a scheduled entitlement. Never collect money before it can activate.
  if (trial.state !== 'expired' || !status.site || !clientSite(status.site)
      || !['Resolved', 'Closed'].includes(status.environment_request_status ?? ''))
    throw new SaasTrialError('SAAS_TRIAL_UNAVAILABLE', 409);
  if (!trial.plan) throw new SaasTrialError('SUBSCRIPTION_NOT_AVAILABLE', 404);
  return { customer, plan: trial.plan };
}
