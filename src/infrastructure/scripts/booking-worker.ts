import { SandboxProvider } from '../adapters/bus/sandbox.ts';
import { setTimeout as sleep } from 'node:timers/promises';
if (process.env.BUS_SANDBOX_ENABLED !== '1') throw Error('SANDBOX_DISABLED');
const worker = new SandboxProvider('/app/bus-sandbox/trips.sqlite');
const role = process.argv[2];
if (role === 'settle') {
  const { receipt, actor, evidence } = JSON.parse(process.env.BUS_TEST_SETTLEMENT || '{}');
  worker.engine.settle(receipt, actor, evidence);
  worker.close();
} else {
  if (role !== 'confirmation' && role !== 'booking') throw Error('INVALID_ROLE');
  if (role === 'booking' && (!process.env.ERPNEXT_URL || !process.env.KONEKTAG_INTEGRATION_SECRET))
    throw Error('FRAPPE_INTEGRATION_MISSING');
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
