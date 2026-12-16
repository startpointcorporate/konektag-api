import type { PoolClient } from 'pg';
import pool from '../../infrastructure/database/pool.ts';
import { countryCodeFromInput, resolveKonektagSite } from '../shared/konektag-site.ts';
import type { FrappeSite } from '../marketplace-transactions/frappe-site.ts';
import { accountCustomers, billablePlan, networkCompany } from './saas-trial.ts';
import { clientSite, preview, readNetwork, requestTrialSite } from './network-trial.ts';
import { provisionedActivity } from './provisioned-activity.ts';

type Request = { site_key: string; account_id: string; customer: string; plan_name: string; domain: string };
type DomainOperator = (request: Request) => Promise<boolean>;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('TRIAL_REQUEST_MISMATCH');
}

// Private job only. The operator is restricted here to the first Customer domain.
// All Subscription and IT calls use the ordinary network integration account.
export async function processTrial(site: FrappeSite, operator: DomainOperator, row: Request, db: Pick<PoolClient, 'query'>) {
  const { customer, domain, plan_name: plan, account_id: account } = row;
  const terms = preview(site);
  check(terms && site.key === row.site_key && clientSite(domain) && !domain.includes('--'));
  const { trial, all } = await accountCustomers(site, account, db);
  check(trial === customer && all.length === 1);
  const company = await networkCompany(site);
  const offer = await site.get('Subscription Plan', plan);
  const network = await site.get('Company', company);
  check(offer?.name === plan && billablePlan(offer, network?.default_currency));
  const { status } = await readNetwork(site, customer, terms.start, { contractsOnly: true });
  check(!status.disabled && (!status.site || status.site === domain) && status.contracts.length <= 1);
  const existing = status.contracts[0];
  if (existing) check(existing.mode === 'Trial' && existing.plan === plan && existing.state === 'active');
  const customerDoc = await site.get('Customer', customer);
  check(customerDoc?.industry && customerDoc.industry === provisionedActivity(offer.item, customerDoc.industry));
  check(await operator(row));
  if (!existing) {
    await site.insert('Subscription', { company, party_type: 'Customer', party: customer,
      k360_access_mode: 'Trial', plans: [{ plan, qty: 1 }] });
  }
  // Recover an insert or IT submission whose response was lost on a previous run.
  return requestTrialSite(site, customer, plan, terms.start, domain);
}

// One transaction per request. SKIP LOCKED permits several workers without
// sharing the same customer. Never keep a database lock between attempts.
export async function runNext(site: FrappeSite, operator: DomainOperator) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [row] } = await client.query<Request>(`
      SELECT site_key,account_id,customer,plan_name,domain
      FROM konektag.saas_trial_requests WHERE site_key=$1 AND it_request IS NULL
        AND attempts < 5 AND next_attempt_at <= now()
      ORDER BY next_attempt_at,created_at LIMIT 1 FOR UPDATE SKIP LOCKED`, [site.key]);
    if (!row) {
      await client.query('COMMIT');
      return 'empty';
    }
    const keys = [site.key, row.account_id];
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      ['saas-trial:' + site.key + ':' + row.account_id]);
    let ticket: string | null = null;
    try {
      const { rows: [user] } = await client.query(
        'SELECT country FROM konektag.users WHERE id=$1 AND deleted_at IS NULL', [row.account_id]);
      const country = countryCodeFromInput(user?.country);
      check(country && (await resolveKonektagSite(country, { database: client })).site === site.key);
      ticket = await processTrial(site, operator, row, client);
    } catch (error) {
      console.error('[trial-worker]', site.key, error instanceof Error ? error.name : 'Error');
    }
    await client.query(`UPDATE konektag.saas_trial_requests SET it_request=$3, attempts=attempts+1,
      next_attempt_at=now()+interval '2 minutes' WHERE site_key=$1 AND account_id=$2`, [...keys, ticket]);
    await client.query('COMMIT');
    return ticket ? 'submitted' : 'failed';
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}
