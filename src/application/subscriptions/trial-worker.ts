import { getCorrelationId } from '../../infrastructure/correlation-id.ts';
import { OutboxRepository } from '../../infrastructure/repositories/outbox-repository.ts';
import type { PoolClient } from 'pg';
import pool from '../../infrastructure/database/pool.ts';
import { countryCodeFromInput, resolveKonektagSite } from '../shared/konektag-site.ts';
import type { FrappeSite } from '../marketplace-transactions/frappe-site.ts';
import { accountCustomers, billablePlan, environmentView, networkCompany } from './saas-trial.ts';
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

// After IT submission the same scheduling column drives readiness checks.
// Trials submitted before acknowledgement mail was introduced default to French.
export async function queueNextReady(site: FrappeSite, verify: (request: Request) => Promise<string>,
  align: (request: Request & { ticket: string }) => Promise<string>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [row] } = await client.query<Request & {
      it_request: string; locale: string; correlation_id: string | null;
    }>(`
      SELECT r.site_key,r.account_id,r.customer,r.plan_name,r.domain,r.it_request,
             COALESCE(e.payload->>'locale','fr') AS locale,e.correlation_id
      FROM konektag.saas_trial_requests r
      LEFT JOIN konektag.outbox_events e ON e.aggregate_id=r.account_id AND e.aggregate_type='User'
        AND e.event_type='SaasTrialRequested' AND e.payload->>'siteKey'=r.site_key
      WHERE r.site_key=$1 AND r.it_request IS NOT NULL AND r.next_attempt_at <= now()
      ORDER BY r.next_attempt_at,r.created_at LIMIT 1 FOR UPDATE OF r SKIP LOCKED`, [site.key]);
    if (!row) {
      await client.query('COMMIT');
      return 'empty';
    }
    const { it_request, locale, correlation_id, ...request } = row;
    let proof: string | undefined;
    let failed = false;
    let ended = false;
    try {
      const terms = preview(site);
      check(terms && clientSite(row.domain) && (locale === 'fr' || locale === 'en'));
      const { status } = await readNetwork(site, row.customer, terms.start,
        { strict: true, domain: row.domain, ticket: it_request });
      check(status.site === row.domain && status.environment_request === it_request);
      const trial = status.contracts.find(c => c.mode === 'Trial' && c.plan === row.plan_name);
      let updated = false;
      if (!status.disabled && status.contracts.length === 1 && trial?.start && trial.start < terms.start
          && (trial.state === 'active' || trial.state === 'expired')) {
        const window = await align({ ...request, ticket: it_request });
        check(window === 'UPDATED' || window === 'ALIGNED');
        updated = window === 'UPDATED';
      }
      // Re-read the authoritative dates next pass before notifying or stopping.
      ended = !updated && (trial?.state === 'expired' || trial?.state === 'revoked');
      if (!updated && environmentView(status, null)?.state === 'ready' && trial?.state === 'active') {
        const result = await verify(request);
        check(/^[a-f0-9]{64}$/.test(result));
        proof = result;
      }
    } catch {
      console.error('[trial-worker]', site.key, 'TRIAL_READY_CHECK_FAILED');
      failed = true;
    }
    if (proof) {
      await new OutboxRepository(client).insert({
        correlationId: correlation_id ?? getCorrelationId(), aggregateType: 'User', aggregateId: row.account_id,
        eventType: 'SaasTrialReady', eventVersion: 1, payload: { siteKey: site.key, locale, proof },
      });
    }
    // Stop polling atomically with enqueue. Delivery retries belong to the outbox.
    await client.query(`UPDATE konektag.saas_trial_requests
      SET next_attempt_at=CASE WHEN $3 THEN 'infinity'::timestamptz ELSE now()+interval '1 minute' END
      WHERE site_key=$1 AND account_id=$2`, [site.key, row.account_id, ended || Boolean(proof)]);
    await client.query('COMMIT');
    return failed ? 'failed' : proof ? 'queued' : ended ? 'ended' : 'waiting';
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}
