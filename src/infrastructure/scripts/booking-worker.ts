import { SandboxProvider } from '../adapters/bus/sandbox.ts';
import { setTimeout as sleep } from 'node:timers/promises';
if (process.env.BUS_WORKER_ENV !== 'dev-sandbox') throw Error('DEV_ONLY');
const worker = new SandboxProvider('/app/bus-sandbox/trips.sqlite');
const role = process.argv[2];
if (role === 'settle') {
  const { receipt, actor, evidence } = JSON.parse(process.env.BUS_TEST_SETTLEMENT || '{}');
  worker.engine.settle(receipt, actor, evidence);
  worker.close();
} else {
  if (role !== 'confirmation' && role !== 'booking') throw Error('INVALID_ROLE');
  if (
    role === 'booking' &&
    (!process.env.BUS_DEV_FRAPPE_URL || process.env.ERPNEXT_URL !== process.env.BUS_DEV_FRAPPE_URL)
  )
    throw Error('DEV_FRAPPE_REQUIRED');
  for (;;) {
    try {
      if (role === 'confirmation') await worker.deliverPending();
      else await worker.process();
    } catch {
      console.warn('Worker cycle failed; retry scheduled');
    }
    await sleep(role === 'confirmation' ? 2000 : 5000);
  }
}
