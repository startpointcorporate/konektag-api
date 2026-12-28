import { processNetworkJourneys } from '../adapters/bus/network-journey.ts';
import { SandboxProvider } from '../adapters/bus/sandbox.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { initSales } from '../../application/booking/sales.ts';
import { adjust, openLead, closePeriod, recordTestPayment, period } from '../../application/booking/close.ts';
import { frappeSite } from '../../application/marketplace-transactions/frappe-site.ts';
if (process.env.BUS_SANDBOX_ENABLED !== '1') throw Error('SANDBOX_DISABLED');
const path = '/app/bus-sandbox/trips.sqlite';
const role = process.argv[2];
if (['blocked', 'retry-projection', 'projection-history'].includes(role)) {
  const worker = new SandboxProvider(path);
  try {
    const input = JSON.parse(process.env.BUS_CLOSE_INPUT || '{}');
    if (role === 'retry-projection')
      worker.engine.retryProjection(input.seq, input.eventId, input.actor, input.reason);
    console.log(JSON.stringify(role === 'blocked' ? worker.engine.blockedProjections()
      : worker.engine.projectionHistory(input.seq)));
  } finally { worker.close(); }
} else if (['open-lead', 'adjust', 'close', 'payment'].includes(role)) {
  const input = JSON.parse(process.env.BUS_CLOSE_INPUT || '{}');
  // A separate SQLite lock file serializes all closing jobs across processes.
  const lock = new DatabaseSync(path + '.close-lock');
  lock.exec('BEGIN EXCLUSIVE');
  const db = new DatabaseSync(path, { open: true });
  try {
    db.exec('PRAGMA busy_timeout=3000');
    initSales(db);
    if (role === 'adjust') adjust(db, input);
    else {
      if (process.env.BUS_SANDBOX_FRAPPE_WRITES !== '1') throw Error('WRITES_DISABLED');
      // Replays consult the booked site, never the current country mapping.
      const key =
        role === 'payment'
          ? db.prepare('SELECT site FROM supplier_closes WHERE key=?').get(input.key)?.site
          : period.parse(input.period).site;
      if (key !== 'CONGO') throw Error('ROUTE_REVIEW_REQUIRED');
      const site = frappeSite(key);
      if (role === 'payment') {
        const doc = await recordTestPayment(db, site, input.key, input.proof);
        console.log(JSON.stringify({ reference: doc.name }));
      } else {
        const p = period.parse(input.period);
        if (p.company !== 'konektag congo') throw Error('COMPANY_NOT_VERIFIED');
        if (role === 'open-lead') {
          const lead = await openLead(site, p, input.terms);
          console.log(JSON.stringify({ lead: lead.name }));
        } else {
          const { key, document, report, payable } = await closePeriod(db, site, p);
          console.log(
            JSON.stringify({
              key,
              document,
              amount: payable,
              net: report.due,
              currency: p.currency,
              lines: report.lines.length,
            }),
          );
        }
      }
    }
  } finally {
    db.close();
    lock.close();
  }
} else {
  if (role !== 'confirmation' && role !== 'booking') throw Error('INVALID_ROLE');
  const worker = new SandboxProvider(path);
  if (process.env.BUS_NETWORK_WORKER === '1') {
    const networkRole = role;
    void (async () => {
      for (;;) {
        try { await processNetworkJourneys(networkRole); }
        catch { console.warn('Network worker cycle deferred'); }
        await sleep(15000);
      }
    })();
  }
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
