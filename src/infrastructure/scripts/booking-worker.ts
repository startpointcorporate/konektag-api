import { SandboxProvider } from '../adapters/bus/sandbox.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { initSales } from '../../application/booking/sales.ts';
import { adjust, openLead, closePeriod, recordTestPayment, period } from '../../application/booking/close.ts';
import { routeKonektagFlow, konektagFrappeSite } from '../../application/shared/konektag-site.ts';
if (process.env.BUS_SANDBOX_ENABLED !== '1') throw Error('SANDBOX_DISABLED');
const path = '/app/bus-sandbox/trips.sqlite';
const role = process.argv[2];
if (['open-lead', 'adjust', 'close', 'payment'].includes(role)) {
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
      if (process.env.BUS_SANDBOX_FRAPPE_WRITES !== '1' || input.residenceCountry !== 'CG')
        throw Error('ROUTE_REVIEW_REQUIRED');
      const route = await routeKonektagFlow('booking-close', input.residenceCountry);
      if (route.site !== 'CONGO' || route.paymentCountry !== 'CG') throw Error('ROUTE_REVIEW_REQUIRED');
      const site = konektagFrappeSite(route);
      if (role === 'payment') {
        const doc = await recordTestPayment(db, site, input.key, input.proof);
        console.log(JSON.stringify({ reference: doc.name }));
      } else {
        const p = period.parse(input.period);
        if (p.company !== process.env.BUS_SANDBOX_COMPANY) throw Error('COMPANY_NOT_VERIFIED');
        if (role === 'open-lead') {
          const lead = await openLead(site, p, input.terms);
          console.log(JSON.stringify({ lead: lead.name }));
        } else {
          const { key, document, report } = await closePeriod(db, site, p);
          console.log(
            JSON.stringify({
              key,
              document,
              amount: report.due,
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
