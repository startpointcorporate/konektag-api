import type { TicketCarrier } from './ticket-suppliers.ts';
import { setTimeout as delay } from 'node:timers/promises';
import type { Carrier } from '../../../application/bus/progress.ts';
import { sandboxDocument, type CarrierDocument } from './dossier.ts';
import { buySandbox, type Buy, type CarrierPurchase } from './carrier.ts';
type IssuedOrder = BusOrder & { carrierResult?: CarrierPurchase & { document?: CarrierDocument } };
import { Engine, type Charge, type Gateway, type Policy } from '../../../application/booking/engine.ts';
import { supplier, konektag, verified, policy, paidGuestBookings } from './payments.ts';
import { recordFrappeSale } from '../../../application/booking/close.ts';
type Input = { names: string[]; buyer: Buyer };
type Selection = { owner: string; q: BusSearchRequest; short: boolean; renewal?: string };
type Offer = import('../../../application/bus/contracts.ts').BusProviderDeparture;
import { PaymentMail } from './payment-mail.ts';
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

function paymentDescription({ query, departure }: BusHold, language: Buyer['language']) {
  const en = language === 'en';
  const date = new Intl.DateTimeFormat(en ? 'en-GB' : 'fr-FR', {
    dateStyle: 'long', timeStyle: 'short', timeZone: query.country==='FR'?'Europe/Paris':query.country==='LB'?'Asia/Beirut':'Africa/Brazzaville',
  }).format(new Date(departure.departureTime));
  const city = (name: string) => name.toLowerCase().replace(/(^|-)\p{L}/gu, part => part.toUpperCase());
  const travelers = (en ? 'traveller' : 'voyageur') + (query.travelers > 1 ? 's' : '');
  return [
    city(query.origin) + ' → ' + city(query.destination),
    date + (query.country ? ' ('+query.country+')' : en ? ' (Congo time)' : ' (heure du Congo)'),
    query.travelers + ' ' + travelers,
    departure.carrier,
  ].join(' · ');
}

const ref = (prefix: string) => prefix + '-' + randomUUID();
const iso = (ms: number) => new Date(ms).toISOString();
const inventory = (q: BusSearchRequest, departure: string) =>
  q.origin.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase() + ':' + departure;

export class SandboxProvider implements BusProvider {
  get id() { return this.remote?.carrier.id ?? 'sandbox'; }
  private readonly timetable = new DemoBusSearchProvider();
  private readonly paymentMail: PaymentMail;
  private readonly mail: TicketMail;
  private readonly db: DatabaseSync;
  readonly engine: Engine<
    Selection,
    Offer,
    BusHold,
    Input,
    IssuedOrder,
    BusTrips,
    import('../../../application/bus/contracts.ts').BusProviderResult
  >;
  constructor(
    file: string,
    private now = Date.now,
    send?: typeof sendEmail,
    private config: () => Policy | Promise<Policy> = policy,
    gateways: Record<Policy['mode'], Gateway> = { supplier, konektag },
    private ready: (c: Charge) => Promise<boolean> = async (c) =>
      this.now() >=
      Number(this.db.prepare('SELECT paid FROM purchases WHERE id=?').get(c.id)!.paid) +
        Number(process.env.BUS_SANDBOX_DELAY_MS || 0),
    private buy: Buy = buySandbox,
    private remote?: {country:string; carrier:TicketCarrier},
  ) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS bookings (
        reference TEXT PRIMARY KEY, owner TEXT NOT NULL, departure TEXT NOT NULL,
        seats INTEGER NOT NULL, expiry INTEGER NOT NULL, hold TEXT NOT NULL,
        confirmed TEXT, purge INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bus_renewals (
        purchase TEXT PRIMARY KEY, replacement TEXT UNIQUE NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bus_resume_links (
        owner TEXT NOT NULL, purchase TEXT NOT NULL, expiry INTEGER NOT NULL,
        PRIMARY KEY(owner, purchase)
      );
      CREATE INDEX IF NOT EXISTS by_owner ON bookings(owner);
      CREATE INDEX IF NOT EXISTS by_departure ON bookings(departure);`);
    this.paymentMail = new PaymentMail(this.db, this.now, gateways.konektag, send);
    this.mail = new TicketMail(this.db, this.now, send);
    this.engine = new Engine<
      Selection,
      Offer,
      BusHold,
      Input,
      IssuedOrder,
      BusTrips,
      import('../../../application/bus/contracts.ts').BusProviderResult
    >(
      this.db,
      {
        offers: ({ q }) => this.schedule(q),
        available: (offer) => offer.availableSeats > 0,
        hold: ({ owner, q, short, renewal }, offer) => this.reserve(owner, q, offer.reference, short, renewal),
        issue: async (c, { names }) => {
          if (!(await this.ready(c))) return null;
          // Payment can be observed after the hold expired. Never issue over capacity.
          const inventoryRow = this.db
            .prepare('SELECT departure,hold FROM bookings WHERE reference=?')
            .get(c.hold)!;
          const booked: BusHold = JSON.parse(String(inventoryRow.hold));
          if (!this.remote) {
            const original = (await this.timetable.search({...booked.query, scenario:'success'}))
              .departures.find(d=>d.reference===booked.departure.reference);
            if (!original || this.used(String(inventoryRow.departure)) > original.availableSeats) return null;
          }
          // The remote supplier owns stock and replays issuance by charge ID.
          const purchase = this.remote ? await this.remote.carrier.issue(c,booked) : await this.buy(c, booked);
          if (purchase.price.lines.length !== names.length) throw Error('INCOMPLETE_PURCHASE');
          const tickets = purchase.price.lines.map((l, i) => ({
            passenger: names[i],
            reference: l.reference,
          }));
          return {
            ...booked,
            ...(c.design && { design:true }),
            ...(c.publicWeb && { publicWeb:true }),
            orderReference: c.id,
            confirmedAt: iso(this.now()),
            tickets,
            carrierResult: { ...purchase, document: this.remote ? undefined : sandboxDocument() },
          };
        },
        save: (c, { buyer }, { carrierResult, ...docs }) => {
          this.db
            .prepare('UPDATE bookings SET confirmed=?,purge=? WHERE reference=?')
            .run(JSON.stringify(docs), Date.parse(docs.departure.arrivalTime) + 30 * 86400000, c.hold);
          if (!carrierResult) throw Error('MISSING_ISSUANCE');
          this.mail.enqueue(docs, buyer, {
            travelCode: carrierResult.travelCode,
            document: carrierResult.document,
          });
          return carrierResult.price;
        },
        folder: (id) => {
          const row = this.db
            .prepare(
              'SELECT confirmed FROM bookings JOIN purchases ON bookings.reference=purchases.hold WHERE purchases.id=?',
            )
            .get(id);
          if (!row) throw new BusFailure(404, 'ORDER_NOT_FOUND');
          const order: BusOrder = JSON.parse(String(row.confirmed));
          return { ...order, emailStatus: this.mail.state(order.holdReference) };
        },
        history: (owner, account) => this.list(owner, account),
      },
      gateways,
      this.now,
    );
  }
  close() {
    this.db.close();
  }
  private atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          'DELETE FROM bookings WHERE purge < ? AND NOT EXISTS(SELECT 1 FROM purchases p WHERE p.hold=bookings.reference AND p.receipt IS NOT NULL AND p.done IS NULL)',
        )
        .run(this.now());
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
        'SELECT coalesce(sum(seats),0) AS n FROM bookings WHERE departure=? AND (confirmed IS NOT NULL OR expiry>? OR EXISTS(SELECT 1 FROM purchases p WHERE p.hold=bookings.reference AND p.receipt IS NOT NULL))',
      )
      .get(key, this.now());
    return Number(row!.n);
  }
  ownsOrder(id:string) {
    return !!this.db.prepare('SELECT 1 FROM purchases WHERE provider=? AND id=?').get(this.id,id);
  }
  async search(q: BusSearchRequest) {
    return this.engine.offers({ owner: '', q, short: false });
  }
  carriers(): Carrier[] {
    const adapter = (id: string, name: string, latency: number): Carrier => ({
      id, name, provider: this.id, timeoutMs: 4800,
      search: async (q, signal) => {
        await delay(q.scenario === 'empty' ? Math.min(latency, 250) : latency, undefined, { signal });
        return this.schedule(q, name);
      },
    });
    return [
      adapter('eq', 'Équateur Express (démo)', 450),
      adapter('fl', 'Fleuve Voyages (démo)', 2500),
      adapter('ni', 'Niari (démo)', 1200),
      adapter('ko', 'Kouilou (démo)', 9000),
    ];
  }
  private async schedule(q: BusSearchRequest, carrier?: string) {
    if (this.remote) return this.remote.carrier.search(q,AbortSignal.timeout(3000));
    const result = await this.timetable.search(q);
    result.departures = result.departures.filter((d) => (!carrier || d.carrier === carrier) && Date.parse(d.departureTime) > this.now());
    for (const d of result.departures) d.availableSeats -= this.used(inventory(q, d.reference));
    return result;
  }
  async hold(owner: string, q: BusSearchRequest, reference: string, short: boolean) {
    const offer = (await this.engine.offers({ owner, q, short })).departures.find(
      (o) => o.reference === reference,
    );
    if (!offer) throw new BusFailure(404, 'DEPARTURE_NOT_FOUND');
    if (offer.availableSeats < q.travelers) throw new BusFailure(409, 'INSUFFICIENT_SEATS');
    return this.engine.hold({ owner, q, short }, offer);
  }
  private replacement(id: string) {
    const row = this.db.prepare(`SELECT b.hold,b.expiry,p.id FROM bus_renewals r
      JOIN bookings b ON b.reference=r.replacement LEFT JOIN purchases p ON p.hold=b.reference
      WHERE r.purchase=?`).get(id);
    if (row?.id) throw new BusFailure(409, 'ORDER_REPLACED');
    if (row && Number(row.expiry) > this.now()) return JSON.parse(String(row.hold)) as BusHold;
  }
  async renew(owner: string, id: string, date?: string) {
    const row = this.db.prepare(`SELECT b.hold,p.input FROM purchases p JOIN bookings b ON b.reference=p.hold
      WHERE p.id=? AND b.owner=? AND p.provider=? AND b.expiry<=? AND b.purge>?
      AND p.receipt IS NULL AND p.done IS NULL AND json_extract(p.input,'$.buyer.account')=1`)
      .get(id, owner, this.id, this.now(), this.now());
    if (!row) throw new BusFailure(404, 'ORDER_NOT_FOUND');
    // Reconcile Link Pay even after expiry before allocating another seat block.
    try {
      await this.engine.resume(id, owner);
      throw new BusFailure(409, 'ALREADY_PAID');
    } catch (error) {
      if (!(error instanceof Error && error.message === 'EXPIRED')) throw error;
    }
    const original: BusHold = JSON.parse(String(row.hold));
    const passengers: string[] = JSON.parse(String(row.input)).names;
    const requested = date ?? original.query.date;
    if (Date.parse(original.departure.departureTime) <= this.now() && requested <= original.query.date)
      throw new BusFailure(400, 'NEW_DATE_REQUIRED');
    const existing = this.replacement(id);
    if (existing && existing.query.date !== requested) throw new BusFailure(409, 'ORDER_REPLACED');
    if (existing) return { ...existing, passengers };
    const selection: Selection = { owner, q: { ...original.query, date: requested, scenario: 'success' }, short: false, renewal: id };
    const clock = new Intl.DateTimeFormat('fr-FR',{
      timeStyle:'medium',timeZone:this.remote?.country==='FR'?'Europe/Paris':
        this.remote?.country==='LB'?'Asia/Beirut':'Africa/Brazzaville',
    });
    const offer = (await this.engine.offers(selection)).departures.find(d =>
      d.carrier === original.departure.carrier && (this.remote
        ? clock.format(new Date(d.departureTime)) === clock.format(new Date(original.departure.departureTime))
        : d.departureTime === requested + original.departure.departureTime.slice(10)));
    if (!offer) throw new BusFailure(404, 'DEPARTURE_NOT_FOUND');
    if (offer.availableSeats < original.query.travelers) throw new BusFailure(409, 'INSUFFICIENT_SEATS');
    return { ...await this.engine.hold(selection, offer), passengers };
  }
  private async reserve(owner: string, q: BusSearchRequest, reference: string, short: boolean, renewal?: string) {
    const schedule = this.remote ? await this.schedule(q) : await this.timetable.search(q);
    const d = schedule.departures.find((x) => x.reference === reference);
    if (!d || Date.parse(d.departureTime) <= this.now()) throw new BusFailure(404, 'DEPARTURE_NOT_FOUND');
    const holdReference = ref('H');
    const remoteExpiry = this.remote && await this.remote.carrier.reserve(q,{
      ...d,totalPrice:d.unitPrice*q.travelers,
    },holdReference,short);
    return this.atomic(() => {
      if (renewal) {
        const existing = this.replacement(renewal);
        if (existing && existing.query.date !== q.date) throw new BusFailure(409, 'ORDER_REPLACED');
        if (existing) return existing;
        if (!this.db.prepare('SELECT 1 FROM purchases WHERE id=? AND receipt IS NULL AND done IS NULL').get(renewal))
          throw new BusFailure(409, 'ALREADY_PAID');
      }
      const key = inventory(q, reference);
      const n = d.availableSeats - (this.remote ? 0 : this.used(key));
      if (n < q.travelers) throw new BusFailure(409, 'INSUFFICIENT_SEATS');
      const now = this.now();
      const expiry = remoteExpiry === undefined ? this.timetable.holdDeadline(d, now, short) : Math.min(remoteExpiry,Date.parse(d.departureTime));
      if (expiry <= now) throw new BusFailure(410, 'HOLD_EXPIRED');
      const { unitPrice, ...info } = d;
      const { scenario, ...query } = q;
      const hold: BusHold = {
        holdReference,
        expiresAt: iso(expiry),
        query: this.remote ? {...query,country:this.remote.country} : query,
        departure: { ...info, availableSeats: n, totalPrice: q.travelers * unitPrice },
      };
      this.db
        .prepare('INSERT INTO bookings VALUES(?,?,?,?,?,?,NULL,?)')
        .run(hold.holdReference, owner, key, q.travelers, expiry, JSON.stringify(hold), expiry + 86400000);
      if (renewal) this.db.prepare('INSERT OR REPLACE INTO bus_renewals VALUES(?,?)').run(renewal, hold.holdReference);
      return hold;
    });
  }
  async checkout(owner: string, hold: string, names: string[], buyer: Buyer) {
    return this.engine.start(
      owner,
      this.id,
      hold,
      async () => {
        const row = this.db.prepare('SELECT * FROM bookings WHERE reference=? AND owner=?').get(hold, owner);
        if (!row || row.confirmed) throw new BusFailure(404, 'HOLD_NOT_FOUND');
        if (Number(row.expiry) <= this.now()) throw new BusFailure(410, 'HOLD_EXPIRED');
        if (row.seats !== names.length) throw new BusFailure(400, 'PASSENGER_COUNT');
        const data: BusHold = JSON.parse(String(row.hold));
        return {
          ...(await this.config()),
          ...(buyer.design && { design:true }),
          ...(buyer.publicWeb && { publicWeb:true }),
          amount: data.departure.totalPrice,
          currency: data.departure.currency,
          expires: Number(row.expiry),
          language: buyer.language || 'fr',
          description: paymentDescription(data, buyer.language),
        };
      },
      { names, buyer },
    );
  }
  async resume(owner: string, id: string) {
    return this.engine.resume(id, owner);
  }
  async webhook(body: string, sig: string) {
    await this.engine.webhook(verified(body, sig));
  }
  async process() {
    this.db.prepare('DELETE FROM bus_renewals WHERE purchase NOT IN (SELECT id FROM purchases)').run();
    this.db.prepare('DELETE FROM bus_resume_links WHERE expiry<=?').run(this.now());
    this.db
      .prepare('DELETE FROM bus_documents WHERE hold IN (SELECT hold FROM bus_mail WHERE expires<=?)')
      .run(this.now());
    this.db
      .prepare("DELETE FROM purchases WHERE receipt IS NULL AND json_extract(charge,'$.expires')<?")
      .run(this.now() - 86400000);
    this.db
      .prepare(
        'UPDATE bus_mail SET recipient=NULL,pending_token=NULL WHERE expires<=? AND pending_token IS NOT NULL',
      )
      .run(this.now());

    for (const row of this.db
      .prepare(
        'SELECT id,owner,charge,receipt FROM purchases WHERE done IS NULL AND (session IS NOT NULL OR receipt IS NOT NULL)',
      )
      .all()) {
      const c: Charge = JSON.parse(String(row.charge));
      if (row.receipt || (c.mode === 'konektag' && c.expires + 60000 > this.now()))
        await this.resume(String(row.owner), c.id).catch((error) => {
          if (error.message !== 'EXPIRED') console.warn('Booking retry deferred');
        });
    }
    if (!this.remote && process.env.BUS_SANDBOX_FRAPPE_WRITES === '1') await this.engine.flush(recordFrappeSale);
  }
  async confirm(owner: string, hold: string, names: string[], buyer?: Buyer) {
    if (!buyer) throw new BusFailure(400, 'INVALID_EMAIL');
    const result = await this.checkout(owner, hold, names, buyer);
    if (!('tickets' in result)) throw new BusFailure(409, 'PAYMENT_REQUIRED');
    return result;
  }
  async deliverPending() {
    for (const row of this.db
      .prepare(
        "SELECT b.owner,m.hold FROM bus_mail m JOIN bookings b ON m.hold=b.reference WHERE m.status='pending' AND m.expires>?",
      )
      .all(this.now())) {
      await this.mail.deliver(String(row.owner), String(row.hold), this.id);
    }
    await this.paymentMail.deliverPending(this.id);
  }
  async tickets(owner: string, token: string) {
    return this.mail.read(owner, token, this.id);
  }
  async retry(owner: string, hold: string) {
    return this.mail.deliver(owner, hold, this.id, true);
  }
  // Opening a guest link while signed in is a temporary bookmark, never proof of payment.
  rememberPayment(owner: string, slug: string) {
    this.db.prepare(`INSERT OR IGNORE INTO bus_resume_links(owner,purchase,expiry)
      SELECT ?,p.id,b.expiry FROM purchases p JOIN bookings b ON b.reference=p.hold
      WHERE p.provider=? AND b.expiry>? AND p.receipt IS NULL AND p.done IS NULL
        AND json_extract(p.input,'$.buyer.account')=0 AND json_extract(p.charge,'$.mode')='konektag'
        AND json_extract(p.session,'$.key')=?`).run(owner, this.id, this.now(), slug);
  }
  async trips(owner: string, account = false) {
    return this.engine.history(owner, account);
  }
  private async list(owner: string, account = false) {
    const paid = account && !this.remote ? await paidGuestBookings(owner) : [];
    const result: BusTrips = { pending: [], upcoming: [], history: [] };
    const now = this.now();
    const receipts = new Map(paid.map(item => [item.booking, item.receipt]));
    for (const row of this.db.prepare(`
      SELECT b.hold,b.owner,p.id,p.session,p.receipt,b.expiry,
        json_extract(source.input,'$.names') AS names, json_extract(p.input,'$.buyer.account') AS registered
      FROM bookings b
      LEFT JOIN bus_renewals renewal ON renewal.replacement=b.reference
      LEFT JOIN purchases source ON source.id=renewal.purchase AND source.owner=b.owner
      LEFT JOIN purchases p ON p.hold=b.reference AND p.provider=?
      LEFT JOIN bus_resume_links r ON r.purchase=p.id AND r.owner=? AND r.expiry>?
      WHERE b.confirmed IS NULL AND p.done IS NULL AND b.purge>?
        AND (b.owner=? OR (?=1 AND r.purchase IS NOT NULL AND p.receipt IS NULL)
          OR (p.id IN (SELECT json_extract(value,'$.booking') FROM json_each(?))
            AND json_extract(p.input,'$.buyer.account')=0))
      `).all(this.id, owner, now, now, owner, Number(account), JSON.stringify(paid))) {
      const own = row.owner === owner;
      const receipt = receipts.get(String(row.id));
      if (!own && row.receipt && receipt !== row.receipt) continue;
      const paidAlready = Boolean(row.receipt || receipt);

      const { query, departure, expiresAt, holdReference } = JSON.parse(String(row.hold)) as BusHold;
      const trip = { query, departure, expiresAt };
      if (!paidAlready && Number(row.expiry) <= now) {
        if (account && own && row.id && row.registered &&
          !this.db.prepare(`SELECT 1 FROM bus_renewals r JOIN bookings h ON h.reference=r.replacement
            LEFT JOIN purchases next ON next.hold=h.reference WHERE r.purchase=? AND (h.expiry>? OR next.id IS NOT NULL)`)
            .get(row.id, now))
          result.pending.push({ ...trip, status: 'expired', orderReference: String(row.id) });
        continue;
      }
      if (!row.id) {
        result.pending.push({ ...trip, status: 'awaiting_passengers', holdReference, contactRequired: !account,
          ...(account && own && row.names ? { passengers: JSON.parse(String(row.names)) } : {}) });
      } else if (paidAlready) {
        result.pending.push({ ...trip, status: 'paid_pending_confirmation' });
      } else {
        const session = row.session ? JSON.parse(String(row.session)) : undefined;
        result.pending.push({ ...trip, status: 'awaiting_payment',
          ...(own && { orderReference: String(row.id) }), ...(session && { checkoutUrl: session.url }) });
      }
    }
    for (const row of this.db
      .prepare(
        `WITH linked AS (
           SELECT p.hold FROM json_each(?) j
           JOIN purchases p ON p.id=json_extract(j.value,'$.booking')
             AND p.receipt=json_extract(j.value,'$.receipt')
           JOIN sale_register s ON s.id=p.id AND s.provider=p.provider
             AND json_extract(s.data,'$.paymentReference')=p.receipt
           JOIN bus_mail m ON m.hold=p.hold AND m.account=0
           WHERE p.provider=? AND p.done=1 AND json_extract(p.charge,'$.mode')='konektag'
         )
         SELECT confirmed FROM bookings WHERE (owner=? OR reference IN (SELECT hold FROM linked))
           AND confirmed IS NOT NULL AND purge>? ORDER BY rowid DESC`,
      )
      .all(JSON.stringify(paid), this.id, owner, this.now())) {
      const order = JSON.parse(String(row.confirmed)) as BusOrder;
      const status = this.mail.state(order.holdReference);
      if (status) order.emailStatus = status;
      (Date.parse(order.departure.arrivalTime) <= this.now() ? result.history : result.upcoming).push(order);
    }
    // A fixed historical fixture for the isolated sandbox, never a real order.
    if (!this.remote && !result.history.length && result.upcoming.length) {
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
