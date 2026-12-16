import { createInterface } from 'node:readline';
import pool from '../../database/pool.ts';
import { frappeSite } from '../../../application/marketplace-transactions/frappe-site.ts';
import { preview } from '../../../application/subscriptions/network-trial.ts';
import { runNext, queueNextReady } from '../../../application/subscriptions/trial-worker.ts';

// Only the operator process has Bench access. This job sends a scoped request
// over its private stdin/stdout channel. There is no HTTP approval endpoint.
async function main() {
  const key = process.env.SAAS_TRIAL_SITE_KEY || '';
  const site = frappeSite(key);
  if (!preview(site) || new URL(process.env[`MARKETPLACE_FRAPPE_${key}_URL`]!).origin !== 'https://' + site.host)
    throw new Error('Invalid network origin');
  const input = createInterface({ input: process.stdin });
  const lines = input[Symbol.asyncIterator]();
  async function ask(mode: 'DOMAIN' | 'READY' | 'WINDOW', row: object) {
    process.stdout.write(mode + ' ' + JSON.stringify(row) + '\n');
    const timer = setTimeout(() => input.close(), 50_000);
    try {
      const reply = await lines.next();
      return reply.done ? '' : reply.value;
    } finally { clearTimeout(timer); }
  }
  try {
    for (let i = 0; i < 20; i++) {
      const result = await runNext(site, async row => await ask('DOMAIN', row) === 'CONFIRMED');
      if (result === 'empty') break;
      if (result === 'failed') process.exitCode = 1;
    }
    for (let i = 0; i < 10; i++) {
      const result = await queueNextReady(site, row => ask('READY', row), row => ask('WINDOW', row));
      if (result === 'empty') break;
      if (result === 'failed') process.exitCode = 1;
    }
  } finally { input.close(); process.stdin.pause(); }
}
main().catch(() => {
  console.error('SaaS trial worker unavailable');
  process.exitCode = 1;
}).finally(() => pool.end());
