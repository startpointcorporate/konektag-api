import { FrappeSiteError, type FrappeSite } from '../marketplace-transactions/frappe-site.ts';
import type { AccountStatus } from './saas-trial.ts';

const networks = new Map([
  ['congo.erp.konektag.eu', 'Africa/Brazzaville'],
  ['europe.erp.konektag.eu', 'Europe/Paris'],
  ['liban.erp.konektag.eu', 'Asia/Beirut'],
]);

// The deployed SubscriptionMixin.before_insert uses J through J+9 inclusive.
// This is a preview only. Never send these dates in a Subscription write.
export function preview(site: FrappeSite, now = new Date()) {
  const timeZone = networks.get(site.host);
  if (!timeZone) return null;
  const start = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short' }).format(now);
  const end = new Date(start + 'T00:00:00Z');
  end.setUTCDate(end.getUTCDate() + 9);
  return { start, end: end.toISOString().slice(0, 10), days: 10 };
}

export function clientSite(host: string) {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.erp\.konektag\.eu$/.test(host) && !networks.has(host);
}

const unavailable = () => new FrappeSiteError('SITE_UNAVAILABLE');
const IT = 'konektag_360.ticketing.it.';
type Contract = AccountStatus['contracts'][number];

async function requestFor(site: FrappeSite, customer: string, domain: string, contracts: Contract[]) {
  const list = await site.call(IT + 'list_requests', {});
  if (!list?.source || !Array.isArray(list.own)) throw unavailable();
  for (const row of list.own) {
    if (row.subject !== 'Provisionnement ' + domain) continue;
    const detail = await site.call(IT + 'detail', { name: row.name });
    const ctx = detail?.context;
    if (ctx?.customer === customer && ctx.domain === domain &&
        contracts.some(c => c.subscription === ctx.subscription)) {
      return { name: row.name as string, status: detail.status as string };
    }
    throw unavailable();
  }
  // The installed endpoint only exposes the latest 100. Absence from a
  // truncated history is not proof that no provisioning request exists.
  if (list.own.length >= 100) throw unavailable();
  return null;
}

export async function readNetwork(site: FrappeSite, customer: string, today: string, strict = false) {
  const doc = await site.get('Customer', customer);
  if (!doc || doc.name !== customer) throw unavailable();
  const domain: string | null = doc.k360_client_site || null;
  const rows = await site.list('Subscription', [
    ['party_type', '=', 'Customer'], ['party', '=', customer],
    ['k360_access_mode', 'in', ['Trial', 'Prepaid', 'Project Included']],
  ], ['name'], 101, 'creation asc');
  if (rows.length > 100) throw unavailable();
  const contracts: Contract[] = [];
  for (const row of rows) {
    const s = await site.get('Subscription', row.name);
    if (!s || s.name !== row.name || s.party_type !== 'Customer' || s.party !== customer ||
        !['Trial', 'Prepaid', 'Project Included'].includes(s.k360_access_mode)) throw unavailable();
    const trial = s.k360_access_mode === 'Trial';
    const start = (trial && s.trial_period_start) || s.start_date || null;
    const end = (trial && s.trial_period_end) || s.end_date || null;
    let state: Contract['state'] = 'pending';
    if (s.status === 'Cancelled' || s.docstatus === 2) state = 'revoked';
    else if (start && end && /^\d{4}-\d{2}-\d{2}$/.test(start) && /^\d{4}-\d{2}-\d{2}$/.test(end) && end >= start) {
      if (end < today) state = 'expired';
      else if (start > today) state = 'scheduled';
      else if (s.status === (trial ? 'Trialing' : 'Active')) state = 'active';
    }
    contracts.push({ subscription: s.name, mode: s.k360_access_mode, status: s.status,
      plan: s.plans?.[0]?.plan || null, start, end, state,
      trial_start: trial ? start : null, trial_end: trial ? end : null });
  }
  let request = null;
  if (domain && clientSite(domain) && contracts.length) {
    try { request = await requestFor(site, customer, domain, contracts); }
    catch (error) { if (strict) throw error; }
  }
  const status: AccountStatus = { customer, disabled: Number(doc.disabled) !== 0, site: domain, contracts,
    environment_request: request?.name ?? null, environment_request_status: request?.status ?? null };
  return { status, industry: doc.industry as string };
}

export async function openNetworkTrial(site: FrappeSite, customer: string, plan: string, company: string, today: string, domain: string) {
  const { status, industry } = await readNetwork(site, customer, today, true);
  if (status.disabled || !industry) throw unavailable();
  const existing = status.contracts.find(c => c.mode === 'Trial');
  if (status.contracts.some(c => c.mode !== 'Trial') || (existing && existing.plan !== plan))
    return { status, created: false, conflict: true };
  // Only an authorised Network operator can assign the Customer's first site.
  if (!status.site) return { status, created: false, waiting: true };
  if (status.site !== domain || !clientSite(status.site)) throw unavailable();
  if (!existing) {
    await site.insert('Subscription', { company, party_type: 'Customer', party: customer,
      k360_access_mode: 'Trial', plans: [{ plan, qty: 1 }] });
    Object.assign(status, (await readNetwork(site, customer, today, true)).status);
  }
  const trial = status.contracts.find(c => c.mode === 'Trial' && c.plan === plan);
  if (!trial || status.disabled) throw unavailable();
  if (trial.state === 'active' && !status.environment_request) {
    const name = await site.call(IT + 'create', { customer, subscription: trial.subscription,
      domain: status.site, activity: industry, description: 'Essai SaaS — ' + plan });
    if (typeof name !== 'string' || !name) throw unavailable();
    status.environment_request = name;
    status.environment_request_status = 'Open';
  }
  return { status, created: !existing };
}
