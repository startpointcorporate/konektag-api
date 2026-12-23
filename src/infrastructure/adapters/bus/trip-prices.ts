import type { BusTrips } from '../../../application/bus/contracts.ts';
import { majorToMinor } from '../../../application/services/pay/money-unit.ts';
import { valuePointsK } from '../../../application/services/points-k-valuation-service.ts';

type Snapshot = { booking: string; amount: string; currency: string; quantity_k: string };

async function snapshots(ids: string[]): Promise<Snapshot[]> {
  const { default: pool } = await import('../../database/pool.ts');
  return (await pool.query<Snapshot>(
    `SELECT nl.collection_source->>'orderId' AS booking, ci.amount, ci.currency, ci.quantity_k
       FROM konektag.link_pay_network_links nl
       JOIN konektag.checkout_intents ci ON ci.id=nl.checkout_intent_id
      WHERE nl.collection_source_type='sandbox_booking'
        AND nl.collection_source->>'orderId'=ANY($1::text[])
      ORDER BY (ci.status='CONSUMED') DESC, ci.expiration DESC`, [ids])).rows;
}

export async function priceTrips(trips: BusTrips, read = snapshots, value = valuePointsK) {
  const all = [...trips.pending, ...trips.upcoming, ...trips.history];
  const ids = all.flatMap(t => t.orderReference ? [t.orderReference] : []);
  const frozen = new Map<string, Snapshot>();
  if (ids.length) {
    for (const row of await read(ids).catch(() => [])) {
      if (!frozen.has(row.booking)) frozen.set(row.booking, row);
    }
  }
  const quotes = new Map<string, Promise<number>>();
  for (const { departure, orderReference } of all) {
    try {
      const currency = departure.currency;
      const amount = majorToMinor(String(departure.totalPrice), currency);
      const row = orderReference && frozen.get(orderReference);
      let points: number;
      if (row) {
        if (row.currency !== currency || Number(row.amount) !== amount) continue;
        points = Number(row.quantity_k);
      } else {
        const key = currency + ':' + amount;
        if (!quotes.has(key)) quotes.set(key, value({ sourceCurrency: currency, sourceAmountMinor: amount })
          .then(q => q.quantityK));
        points = await quotes.get(key)!;
      }
      if (Number.isSafeInteger(points) && points > 0) departure.quantityK = points;
    } catch { /* Keep tickets accessible if no approved rate is available. */ }
  }
  return trips;
}
