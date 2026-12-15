/**
 * SaaS free trial, Mon abonnement and Mon environnement (KON-147).
 *
 * Konektag 360 (Frappe) owns the contract: trial dates, first-contract rule, site
 * reservation and provisioning request (konektag_360 `lifecycle.saas.start_trial`,
 * `trial_terms`, `account_status`). This module never computes a trial duration, a
 * price or a tax: it links the Konektag account to its Customer and maps the Frappe
 * state to the Web contract.
 */
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import pool from '../../infrastructure/database/pool.ts';
import { FrappeSiteError, type FrappeSite } from '../marketplace-transactions/frappe-site.ts';
import { createSubscriptionCustomer, SubscriptionCustomerError, type CompanyDetails } from './customer.ts';
import { provisionedActivity } from './provisioned-activity.ts';

export type SaasTrialErrorCode =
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

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Customer sites are served under konektag.eu only: never redirect to another domain. */
const SITE_HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.konektag\.eu$/;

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

type TrialTerms = { start: string; end: string; days: number };

function validTerms(value: any): value is TrialTerms {
  return !!value && DATE.test(value.start) && DATE.test(value.end)
    && Number.isInteger(value.days) && value.days > 0;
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
  const terms = plans.length === 0 ? {} : await site.call('konektag_360.lifecycle.saas.trial_terms', {
    plan_names: JSON.stringify(plans.map(plan => plan.name)),
  });
  return {
    currency: currency ?? null,
    plans: plans.filter(plan => validTerms(terms?.[plan.name])).map(plan => ({
      id: plan.name,
      label: plan.plan_name || plan.name,
      activity: provisionedActivity(plan.item, '') || null,
      price: { amount: String(plan.cost), currency: plan.currency, interval: 'month', taxIncluded: false },
      trial: { days: terms[plan.name].days, start: terms[plan.name].start, end: terms[plan.name].end },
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

function validStatus(value: any, customer: string): value is AccountStatus {
  return value?.customer === customer && typeof value.disabled === 'boolean' && Array.isArray(value.contracts)
    && value.contracts.every((c: any) => typeof c?.subscription === 'string'
      && ['Trial', 'Prepaid', 'Project Included'].includes(c.mode)
      && ['active', 'scheduled', 'expired', 'revoked', 'pending'].includes(c.state)
      && (c.end === null || DATE.test(c.end)) && (c.trial_end === null || DATE.test(c.trial_end)));
}

async function accountStatus(site: FrappeSite, customer: string): Promise<AccountStatus> {
  const status = await site.call('konektag_360.lifecycle.saas.account_status', { customer_name: customer });
  if (!validStatus(status, customer)) throw new SaasTrialError('SAAS_ACCOUNT_STATUS_UNAVAILABLE', 503);
  return status;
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
  if (status.disabled || (paid.length > 0 && paid.every(c => c.state === 'revoked'))) {
    state = 'suspended'; end = null;
  } else if (current) {
    state = 'active';
    end = live.map(c => c.end).filter((d): d is string => !!d).sort().at(-1) ?? null;
  } else if (trial && trial.state === 'active') {
    state = 'trial'; end = trial.trial_end ?? trial.end;
  } else if (paid.some(c => c.state === 'pending' || c.state === 'scheduled')) {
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
  if ((state === 'trial' || state === 'trial_expired') && trial && prepaid.length === 0 && !next)
    actions.push({ action: 'subscribe', subscription: trial.subscription });
  const renewable = prepaid.filter(c => c.state !== 'pending' && c.state !== 'revoked').at(-1);
  if (state === 'active' && renewable) actions.push({ action: 'renew', subscription: renewable.subscription });
  if (state === 'expired' && renewable) actions.push({ action: 'reactivate', subscription: renewable.subscription });
  const plan = reference?.plan ? plans.get(reference.plan) : null;
  return {
    subscription: reference?.subscription ?? null,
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
  const valid = SITE_HOST.test(status.site);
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
  const { all } = await accountCustomers(site, input.accountId);
  const statuses = (await Promise.all(all.map(customer => accountStatus(site, customer))))
    .filter(status => status.contracts.length > 0);
  const plans = await plansOf(site, statuses);
  const today = localToday(input.timeZone);
  return {
    today,
    subscriptions: statuses.map(status => subscriptionView(status, plans, today)),
    environments: statuses.map(status => environmentView(status, input.email)).filter(Boolean),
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

/**
 * Starts the free trial of the account's first contract: no payment, no Link Pay link.
 * Idempotent per account and network: a repeat, a double click or a resumed journey
 * returns the same contract and never creates a second trial or a second site.
 */
export async function startSaasTrial(site: FrappeSite, input: {
  accountId: string; email: string | null; planName: string; company: string;
  companyDetails: CompanyDetails; operationId: string; timeZone: string;
}) {
  return lock('saas-trial:' + site.key + ':' + input.accountId, async client => {
    const { trial, all } = await accountCustomers(site, input.accountId, client);
    if (!trial && all.length > 0) {
      // The account already holds a paid contract on this network: no trial is offered.
      throw new SaasTrialError('SAAS_TRIAL_ALREADY_USED', 409);
    }
    let customer = trial;
    if (!customer) {
      const plan = await site.get('Subscription Plan', input.planName).catch((error: unknown) => {
        if (error instanceof FrappeSiteError && error.code === 'SITE_REJECTED') return null;
        throw error;
      });
      const company = await site.get('Company', input.company);
      if (plan?.name !== input.planName || !billablePlan(plan, company?.default_currency))
        throw new SaasTrialError('SAAS_PLAN_NOT_AVAILABLE', 422);
      try {
        customer = await createSubscriptionCustomer(site, trialPurchaseId(input.accountId), {
          ...input.companyDetails, industry: provisionedActivity(plan.item, input.companyDetails.industry),
        });
      } catch (error) {
        if (error instanceof SubscriptionCustomerError) throw new SaasTrialError('SAAS_COMPANY_DETAILS_INVALID', 422);
        throw error;
      }
    }
    let started: AccountStatus & { created?: boolean };
    try {
      started = await site.call('konektag_360.lifecycle.saas.start_trial', {
        customer_name: customer, plan_name: input.planName, company: input.company, operation: input.operationId,
      });
    } catch (error) {
      if (error instanceof FrappeSiteError && error.code === 'SITE_REJECTED')
        throw new SaasTrialError('SAAS_TRIAL_UNAVAILABLE', 409);
      throw error;
    }
    if (!validStatus(started, customer) || typeof started.created !== 'boolean')
      throw new SaasTrialError('SAAS_ACCOUNT_STATUS_UNAVAILABLE', 503);
    const plans = await plansOf(site, [started]);
    const today = localToday(input.timeZone);
    const subscription = subscriptionView(started, plans, today);
    const environment = environmentView(started, input.email);
    if (!started.created && started.contracts.some(c => c.mode !== 'Trial'))
      throw new SaasTrialError('SAAS_TRIAL_ALREADY_USED', 409, { subscription, environment });
    return { created: started.created, subscription, environment };
  });
}

/** Ownership of a trial contract the account converts to a paid subscription. */
export async function ownedTrial(site: FrappeSite, accountId: string, subscription: string) {
  const customer = await trialCustomer(site, accountId);
  if (!customer) throw new SaasTrialError('SUBSCRIPTION_NOT_AVAILABLE', 404);
  const status = await accountStatus(site, customer);
  const trial = status.contracts.find(c => c.mode === 'Trial' && c.subscription === subscription);
  if (!trial || status.disabled) throw new SaasTrialError('SUBSCRIPTION_NOT_AVAILABLE', 404);
  if (status.contracts.some(c => c.mode !== 'Trial')) throw new SaasTrialError('SUBSCRIPTION_ALREADY_PAID', 409);
  if (!trial.plan) throw new SaasTrialError('SUBSCRIPTION_NOT_AVAILABLE', 404);
  return { customer, plan: trial.plan };
}
