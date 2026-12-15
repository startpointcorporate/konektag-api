import { createInterface } from 'node:readline';
import pool from '../../database/pool.ts';
import { frappeSite } from '../../../application/marketplace-transactions/frappe-site.ts';
import { preview } from '../../../application/subscriptions/network-trial.ts';
import { runNext } from '../../../application/subscriptions/trial-worker.ts';

// Only the operator process has Bench access. This job sends a scoped request
// over its private stdin/stdout channel. There is no HTTP approval endpoint.
async function main() {
  const key = process.env.SAAS_TRIAL_SITE_KEY || '';
  const site = frappeSite(key);
  if (!preview(site) || new URL(process.env[`MARKETPLACE_FRAPPE_${key}_URL`]!).origin !== 'https://' + site.host)
    throw new Error('Invalid network origin');
  const input = createInterface({ input: process.stdin });
  const lines = input[Symbol.asyncIterator]();
  try {
    for (let i = 0; i < 20; i++) {
      const result = await runNext(site, async row => {
        process.stdout.write('DOMAIN ' + JSON.stringify(row) + '\n');
        const timer = setTimeout(() => input.close(), 50_000);
        try {
          const reply = await lines.next();
          return !reply.done && reply.value === 'CONFIRMED';
        } finally { clearTimeout(timer); }
      });
      if (result === 'empty') break;
      if (result === 'failed') process.exitCode = 1;
    }
  } finally { input.close(); process.stdin.pause(); }
}
main().catch(() => {
  console.error('SaaS trial worker unavailable');
  process.exitCode = 1;
}).finally(() => pool.end());
