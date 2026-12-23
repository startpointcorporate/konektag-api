import { ConfirmationService } from '../../../application/booking/confirmation.ts';
import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { sendEmail } from '../../../application/services/resend-service.ts';
import { BusFailure, type BusOrder, type Buyer, type Delivery } from '../../../application/bus/contracts.ts';
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const escape = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
export function ticketMessage(
  order: BusOrder,
  reference: string,
  token: string,
  language: 'fr' | 'en' = 'fr',
) {
  const d = order.departure;
  const local = new Intl.DateTimeFormat(language === 'fr' ? 'fr-FR' : 'en-GB', {
    timeZone: 'Africa/Brazzaville',
    dateStyle: 'long',
    timeStyle: 'short',
  }).format(new Date(d.departureTime));
  const href = 'https://dev.konektag.eu/marketplace/bus/billets/#' + token;
  if (language === 'en')
    return {
      subject: 'Konektag · Test booking ' + reference,
      html: `<div lang="en"><h1>Test booking confirmed</h1><p>${escape(reference)}</p><p>${escape(order.query.origin)} → ${escape(order.query.destination)} · ${local} · ${order.tickets.length} passengers</p><a href="${href}">View tickets</a><p>Private link valid until 24 hours after arrival. Test tickets are not valid for travel.</p></div>`,
    };
  return {
    subject: 'Konektag · Confirmation de test ' + reference,
    html: `<div lang="fr" style="max-width:560px;margin:16px auto;font:16px/1.6 Arial;color:#241743">
 <p style="color:#5630a8;font-weight:bold">KONEKTAG · BILLETS DE BUS</p>
 <h1 style="font-size:24px">Commande de test confirmée</h1>
 <p>Référence de commande<br><strong>${escape(reference)}</strong></p>
 <h2 style="font-size:20px">${escape(order.query.origin)} → ${escape(order.query.destination)}</h2>
 <p>Départ le ${local} (heure du Congo)<br>${escape(d.carrier)}<br>Nombre de voyageurs : ${order.query.travelers}</p>
 <p><a href="${href}" style="display:inline-block;background:#50259a;color:white;border-radius:10px;padding:12px 20px;text-decoration:none">Voir mes billets</a></p>
 <p>Ce lien personnel expire 24 heures après l’arrivée. Ne le transférez pas.</p>
 <small>Démonstration Konektag · Paiement de test. Ces billets ne permettent pas de voyager.</small></div>`,
  };
}
export class TicketMail {
  constructor(
    private db: DatabaseSync,
    private now: () => number,
    private send: typeof sendEmail = sendEmail,
  ) {
    db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE IF NOT EXISTS bus_mail(
 hold TEXT PRIMARY KEY REFERENCES bookings(reference) ON DELETE CASCADE,
 recipient TEXT, recipient_hash TEXT NOT NULL, account INTEGER NOT NULL,
 digest TEXT NOT NULL UNIQUE, pending_token TEXT, expires INTEGER NOT NULL,
 status TEXT NOT NULL, created INTEGER NOT NULL, attempted INTEGER, attempts INTEGER NOT NULL DEFAULT 0
 );
 CREATE INDEX IF NOT EXISTS mail_created ON bus_mail(created);`);
    if (
      !db
        .prepare('PRAGMA table_info(bus_mail)')
        .all()
        .some((col) => col.name === 'language')
    )
      db.exec("ALTER TABLE bus_mail ADD COLUMN language TEXT DEFAULT 'fr'");
  }
  // Enqueue in the same SQLite transaction as the immutable order and its tickets.
  enqueue(order: BusOrder, buyer: Buyer) {
    const token = randomBytes(32).toString('base64url');
    const count = this.db
      .prepare('SELECT count(*) AS n FROM bus_mail WHERE recipient_hash=? AND created>?')
      .get(digest(buyer.email.toLowerCase()), this.now() - 3600000);
    const limited = Number(count!.n) >= 8;
    this.db
      .prepare(
        'INSERT INTO bus_mail(hold,recipient,recipient_hash,account,digest,pending_token,expires,status,created,language) VALUES(?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        order.holdReference,
        buyer.email,
        digest(buyer.email.toLowerCase()),
        Number(buyer.account),
        digest(token),
        token,
        Date.parse(order.departure.arrivalTime) + 86400000,
        limited ? 'failed' : 'pending',
        this.now(),
        buyer.language || 'fr',
      );
  }
  state(hold: string): Delivery | undefined {
    const row = this.db.prepare('SELECT status,attempted,created FROM bus_mail WHERE hold=?').get(hold);
    if (!row) return;
    if (row.status === 'sent') return 'sent';
    if (row.status === 'failed' || Number(row.attempted ?? row.created) < this.now() - 60000) return 'failed';
    return 'pending';
  }
  async deliver(owner: string, hold: string, provider: string, retry = false) {
    const row = this.db
      .prepare(
        'SELECT b.confirmed,m.* FROM bookings b JOIN bus_mail m ON m.hold=b.reference WHERE b.owner=? AND m.hold=?',
      )
      .get(owner, hold);
    if (!row) throw new BusFailure(404, 'ORDER_NOT_FOUND');
    const now = this.now();
    if (retry && this.state(hold) !== 'failed') return this.state(hold)!;
    if (row.status === 'sent') return 'sent' as const;
    if (Number(row.expires) <= now) throw new BusFailure(410, 'LINK_EXPIRED');
    if (
      retry &&
      Number(
        this.db
          .prepare('SELECT count(*) AS n FROM bus_mail WHERE recipient_hash=? AND attempted>?')
          .get(row.recipient_hash, now - 3600000)!.n,
      ) >= 8
    )
      throw new BusFailure(429, 'MAIL_LIMIT');
    if (retry && Number(row.attempts) >= 5) throw new BusFailure(429, 'MAIL_LIMIT');
    if (retry) {
      // A retry only requeues the original immutable event. Only the worker sends.
      this.db
        .prepare(
          `UPDATE bus_mail SET status='pending',attempted=? WHERE hold=? AND
    (status='failed' OR (status IN ('pending','sending') AND coalesce(attempted,created)<?))`,
        )
        .run(now, hold, now - 60000);
      return this.state(hold)!;
    }
    const claimed = this.db
      .prepare(
        "UPDATE bus_mail SET status='sending',attempted=?,attempts=attempts+1 WHERE hold=? AND status='pending'",
      )
      .run(now, hold);
    if (!claimed.changes) return this.state(hold)!;
    const order: BusOrder = JSON.parse(String(row.confirmed));
    const ref = provider + '~' + order.orderReference;
    let sent = false;
    try {
      const service = new ConfirmationService(
        { bus: (e) => ticketMessage(order, e.reference, e.access, e.language) },
        this.send,
      );
      sent = await service.handle({
        product: 'bus',
        reference: ref,
        recipient: String(row.recipient),
        language: row.language === 'en' ? 'en' : 'fr',
        access: provider + '~' + String(row.pending_token),
      });
    } catch {
      sent = false;
    }
    this.db
      .prepare(
        `UPDATE bus_mail SET status=?,recipient=CASE WHEN ? THEN NULL ELSE recipient END,
 pending_token=CASE WHEN ? THEN NULL ELSE pending_token END WHERE hold=? AND attempted=? AND status='sending'`,
      )
      .run(sent ? 'sent' : 'failed', Number(sent), Number(sent), hold, now);
    return this.state(hold)!;
  }
  read(owner: string, token: string): BusOrder {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new BusFailure(404, 'TICKETS_NOT_FOUND');
    const row = this.db
      .prepare(
        `SELECT b.owner,b.confirmed,m.account FROM bus_mail m JOIN bookings b ON b.reference=m.hold
 WHERE m.digest=? AND m.expires>? AND b.confirmed IS NOT NULL`,
      )
      .get(digest(token), this.now());
    if (!row) throw new BusFailure(404, 'TICKETS_NOT_FOUND');
    if (row.account && row.owner !== owner) throw new BusFailure(403, 'ACCOUNT_REQUIRED');
    return JSON.parse(String(row.confirmed)) as BusOrder;
  }
}
