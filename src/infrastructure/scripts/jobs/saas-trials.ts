import pool from '../../database/pool.ts';
import { frappeSite } from '../../../application/marketplace-transactions/frappe-site.ts';
import { preview } from '../../../application/subscriptions/network-trial.ts';
import { runNext } from '../../../application/subscriptions/trial-worker.ts';

// Scheduled separately for each network. Operator credentials are mounted
// only into this job, never in the HTTP server or the Web application.
async function main() {
  const key = process.env.SAAS_TRIAL_SITE_KEY || '';
  const site = frappeSite(key);
  if (!preview(site) || process.env[`MARKETPLACE_FRAPPE_${key}_URL`] !== 'https://' + site.host)
    throw new Error('Invalid network origin');
  const operator = frappeSite(key, {
    [`MARKETPLACE_FRAPPE_${key}_URL`]: 'https://' + site.host,
    [`MARKETPLACE_FRAPPE_${key}_API_KEY`]: process.env.SAAS_DOMAIN_OPERATOR_KEY,
    [`MARKETPLACE_FRAPPE_${key}_API_SECRET`]: process.env.SAAS_DOMAIN_OPERATOR_SECRET,
  });
  for (let i = 0; i < 20; i++) {
    const result = await runNext(site, operator);
    if (result === 'empty') break;
    if (result === 'failed') process.exitCode = 1;
  }
}
main().catch(() => {
  console.error('SaaS trial worker unavailable');
  process.exitCode = 1;
}).finally(() => pool.end());
