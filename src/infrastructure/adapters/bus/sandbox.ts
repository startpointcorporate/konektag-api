import { TicketMail } from './ticket-mail.ts';
import type { sendEmail } from '../../../application/services/resend-service.ts';
import type { Buyer } from '../../../application/bus/contracts.ts';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DemoBusSearchProvider } from './demo-provider.ts';
import {
  BusFailure,
  type BusProvider,
  type BusSearchRequest,
  type BusHold,
  type BusOrder,
  type BusTrips,
} from '../../../application/bus/contracts.ts';

const ref = (prefix: string) => prefix + '-' + randomUUID();
const iso = (ms: number) => new Date(ms).toISOString();
const inventory = (q: BusSearchRequest, departure: string) =>
  q.origin.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase() + ':' + departure;

export class SandboxProvider implements BusProvider {
  readonly id = 'sandbox';
  private readonly timetable = new DemoBusSearchProvider();
  private readonly mail: TicketMail;
  private readonly db: DatabaseSync;
  constructor(
    file: string,
    private now = Date.now,
    send?: typeof sendEmail,
  ) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS bookings (
        reference TEXT PRIMARY KEY, owner TEXT NOT NULL, departure TEXT NOT NULL,
        seats INTEGER NOT NULL, expiry INTEGER NOT NULL, hold TEXT NOT NULL,
        confirmed TEXT, purge INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS by_owner ON bookings(owner);
      CREATE INDEX IF NOT EXISTS by_departure ON bookings(departure);`);
    this.mail = new TicketMail(this.db, this.now, send);
  }
  close() {
    this.db.close();
  }
  private atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM bookings WHERE purge < ?').run(this.now());
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private used(key: string) {
    const row = this.db
      .prepare(
        'SELECT coalesce(sum(seats),0) AS n FROM bookings WHERE departure=? AND (confirmed IS NOT NULL OR expiry>?)',
      )
      .get(key, this.now());
    return Number(row!.n);
  }
  async search(q: BusSearchRequest) {
    const result = await this.timetable.search(q);
    result.departures = result.departures.filter((d) => Date.parse(d.departureTime) > this.now());
    for (const d of result.departures) d.availableSeats -= this.used(inventory(q, d.reference));
    return result;
  }
  async hold(owner: string, q: BusSearchRequest, reference: string, short: boolean) {
    const schedule = await this.timetable.search(q);
    const d = schedule.departures.find((x) => x.reference === reference);
    if (!d || Date.parse(d.departureTime) <= this.now()) throw new BusFailure(404, 'DEPARTURE_NOT_FOUND');
    return this.atomic(() => {
      const key = inventory(q, reference);
      const n = d.availableSeats - this.used(key);
      if (n < q.travelers) throw new BusFailure(409, 'INSUFFICIENT_SEATS');
      const now = this.now();
      const expiry = this.timetable.holdDeadline(d, now, short);
      if (expiry <= now) throw new BusFailure(410, 'HOLD_EXPIRED');
      const { unitPrice, ...info } = d;
      const { scenario, ...query } = q;
      const hold: BusHold = {
        holdReference: ref('H'),
        expiresAt: iso(expiry),
        query,
        departure: { ...info, availableSeats: n, totalPrice: q.travelers * unitPrice },
      };
      this.db
        .prepare('INSERT INTO bookings VALUES(?,?,?,?,?,?,NULL,?)')
        .run(hold.holdReference, owner, key, q.travelers, expiry, JSON.stringify(hold), expiry + 86400000);
      return hold;
    });
  }
  async confirm(owner: string, hold: string, passengers: string[], buyer?: Buyer) {
    let created = false;
    const result = this.atomic(() => {
      const row = this.db.prepare('SELECT * FROM bookings WHERE reference=? AND owner=?').get(hold, owner);
      if (!row) throw new BusFailure(404, 'HOLD_NOT_FOUND');
      if (row.confirmed) return JSON.parse(String(row.confirmed)) as BusOrder;
      if (Number(row.expiry) <= this.now()) throw new BusFailure(410, 'HOLD_EXPIRED');
      if (row.seats !== passengers.length) throw new BusFailure(400, 'PASSENGER_COUNT');
      const data: BusHold = JSON.parse(String(row.hold));
      const order: BusOrder = {
        ...data,
        orderReference: ref('O'),
        confirmedAt: iso(this.now()),
        tickets: passengers.map((passenger) => ({ reference: ref('T'), passenger })),
      };
      this.db
        .prepare('UPDATE bookings SET confirmed=?, purge=? WHERE reference=?')
        .run(JSON.stringify(order), Date.parse(data.departure.arrivalTime) + 30 * 86400000, hold);
      if (buyer) this.mail.enqueue(order, buyer);
      created = true;
      return order;
    });
    const status = created && buyer ? await this.mail.deliver(owner, hold, this.id) : this.mail.state(hold);
    return status ? { ...result, emailStatus: status } : result;
  }
  async tickets(owner: string, token: string) {
    return this.mail.read(owner, token);
  }
  async retry(owner: string, hold: string) {
    return this.mail.deliver(owner, hold, this.id, true);
  }
  async trips(owner: string) {
    const result: BusTrips = { upcoming: [], history: [] };
    for (const row of this.db
      .prepare(
        'SELECT confirmed FROM bookings WHERE owner=? AND confirmed IS NOT NULL AND purge>? ORDER BY rowid DESC',
      )
      .all(owner, this.now())) {
      const order = JSON.parse(String(row.confirmed)) as BusOrder;
      const status = this.mail.state(order.holdReference);
      if (status) order.emailStatus = status;
      (Date.parse(order.departure.arrivalTime) <= this.now() ? result.history : result.upcoming).push(order);
    }
    // A fixed historical fixture for the isolated sandbox, never a real order.
    if (!result.history.length && result.upcoming.length) {
      const prefix = 'EXAMPLE-' + owner.slice(0, 16);
      result.history.push({
        orderReference: prefix,
        holdReference: prefix + '-H',
        confirmedAt: '2025-01-03T08:00:00Z',
        expiresAt: '2025-01-03T08:09:00Z',
        query: { origin: 'Brazzaville', destination: 'Pointe-Noire', date: '2025-01-04', travelers: 1 },
        departure: {
          reference: 'DEMO-FL-20250104-0930',
          carrier: 'Fleuve Voyages (démo)',
          departureTime: '2025-01-04T09:30:00+01:00',
          arrivalTime: '2025-01-04T18:15:00+01:00',
          availableSeats: 4,
          totalPrice: 17500,
          currency: 'XAF',
        },
        tickets: [{ reference: prefix + '-T', passenger: 'Exemple historique' }],
      });
    }
    return result;
  }
}
