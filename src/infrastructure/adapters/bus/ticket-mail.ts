import { bookingOrigin } from '../../../application/bus/web-origin.ts';
import { carrierUrl, downloadPdf, localDossier, tripDetails, type CarrierDocument } from './dossier.ts';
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
type CarrierResult = { travelCode: string; document?: CarrierDocument };
export function ticketMessage(
  order: BusOrder,
  reference: string,
  token: string,
  language: 'fr' | 'en' = 'fr',
  page = false,
) {
  const fr = language === 'fr';
  const trip = tripDetails(order, language);
  const n = order.tickets.length;
  const href = bookingOrigin(order) + '/marketplace/bus/billets/' + (order.query.country ? '?country='+encodeURIComponent(order.query.country) : '') + '#' + token;
  const heading = order.publicWeb ? (fr ? 'Votre simulation de voyage' : 'Your travel simulation') : fr
    ? n === 1
      ? 'Votre billet de bus est confirmé'
      : 'Vos billets de bus sont confirmés'
    : n === 1
      ? 'Your bus ticket is confirmed'
      : 'Your bus tickets are confirmed';
  const attached = page
    ? fr
      ? 'Votre récapitulatif est joint. Ouvrez votre dossier pour générer vos documents sur le site du transporteur.'
      : 'Your summary is attached. Open your booking to generate documents on the carrier’s website.'
    : fr
      ? 'Votre dossier de voyage est en pièce jointe.'
      : 'Your travel documents are attached.';
  return {
    subject: (order.publicWeb ? '' : '[TEST] ') + 'Konektag · ' + heading + ' · ' + reference,
    html: `<div lang="${language}" style="max-width:560px;margin:16px auto;font:16px/1.6 Arial;color:#241743">
 <strong style="color:#5630a8">KONEKTAG · BUS${order.publicWeb ? '' : ' · TEST'}</strong>
 <h1 style="font-size:23px">${heading}</h1>
 <p>${fr ? 'Commande' : 'Order'} <strong>${escape(reference)}</strong><br>${escape(order.departure.carrier)}</p>
 <p>${fr ? 'Départ' : 'Departure'} · <strong>${escape(trip.from)}</strong><br>${trip.departure}</p>
 <p>${fr ? 'Arrivée' : 'Arrival'} · <strong>${escape(trip.to)}</strong><br>${trip.arrival}</p>
 <p>${order.query.country ? (fr ? 'Heure locale' : 'Local time') : fr ? 'Heure du Congo' : 'Congo time'}<br>${fr ? 'Nombre de voyageurs : ' : 'Passengers: '}${n}<br>${fr ? 'Total de la commande' : 'Order total'} · <strong>${escape(trip.total)}</strong></p>
 <p>${attached}</p>
 <p><a href="${href}" style="display:inline-block;background:#50259a;color:white;border-radius:10px;padding:12px 20px;text-decoration:none">${fr ? 'Voir mes billets' : 'View tickets'}</a></p>
 <p>${fr ? 'Ce lien personnel expire 24 heures après l’arrivée. Ne le transférez pas.' : 'This private link expires 24 hours after arrival. Do not forward it.'}</p>
 <small>${order.publicWeb ? (fr ? 'Aucun débit réel. Ces billets ne permettent pas de voyager.' : 'No real charge. These tickets are not valid for travel.') : fr ? 'Paiement de test. Ces billets ne permettent pas de voyager.' : 'Test payment. These tickets are not valid for travel.'}</small></div>`,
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
 CREATE INDEX IF NOT EXISTS mail_created ON bus_mail(created);
 CREATE TABLE IF NOT EXISTS bus_documents(
 hold TEXT PRIMARY KEY REFERENCES bus_mail(hold) ON DELETE CASCADE,
 travel_code TEXT UNIQUE, source TEXT, attachment BLOB, format TEXT
 );`);
    if (
      !db
        .prepare('PRAGMA table_info(bus_mail)')
        .all()
        .some((col) => col.name === 'language')
    )
      db.exec("ALTER TABLE bus_mail ADD COLUMN language TEXT DEFAULT 'fr'");
  }
  // Enqueue in the same SQLite transaction as the immutable order and its tickets.
  enqueue(order: BusOrder, buyer: Buyer, result?: CarrierResult) {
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
    this.db
      .prepare('INSERT INTO bus_documents(hold,travel_code,source) VALUES(?,?,?)')
      .run(
        order.holdReference,
        result?.travelCode ?? null,
        result?.document ? JSON.stringify(result.document) : null,
      );
  }
  state(hold: string): Delivery | undefined {
    const row = this.db.prepare('SELECT status,attempted,created FROM bus_mail WHERE hold=?').get(hold);
    if (!row) return;
    if (row.status === 'sent') return 'sent';
    if (row.status === 'failed' || Number(row.attempted ?? row.created) < this.now() - 60000) return 'failed';
    return 'pending';
  }
  private async attachment(provider: string, order: BusOrder, reference: string, language: 'fr' | 'en') {
    const hold = order.holdReference;
    const saved = this.db.prepare('SELECT * FROM bus_documents WHERE hold=?').get(hold);
    const source: CarrierDocument | undefined = saved?.source ? JSON.parse(String(saved.source)) : undefined;
    const page = source?.kind === 'page';
    const make = async () => {
      if (source) {
        const url = carrierUrl(provider, source, String(saved!.travel_code), this.now());
        if (source.kind === 'pdf') return { format: 'pdf', bytes: await downloadPdf(url) };
      }
      return localDossier(order, reference, language);
    };
    const artifact = saved?.attachment
      ? { format: String(saved.format), bytes: Buffer.from(saved.attachment as Uint8Array) }
      : await make();
    if (!saved?.attachment)
      this.db
        .prepare(
          'INSERT INTO bus_documents(hold,attachment,format) VALUES(?,?,?) ON CONFLICT(hold) DO UPDATE SET attachment=excluded.attachment,format=excluded.format',
        )
        .run(hold, artifact.bytes, artifact.format);
    const filename = 'Konektag-' + order.orderReference + '.' + artifact.format;
    return {
      page,
      attachment: {
        filename,
        contentType: artifact.format === 'pdf' ? 'application/pdf' : 'text/plain',
        content: artifact.bytes.toString('base64'),
      },
    };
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
        {
          bus: async (e) => {
            const { page, attachment } = await this.attachment(provider, order, e.reference, e.language);
            return {
              ...ticketMessage(order, e.reference, e.access, e.language, page),
              attachments: [attachment],
            };
          },
        },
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
    if (sent) this.db.prepare('UPDATE bus_documents SET attachment=NULL WHERE hold=?').run(hold);
    return this.state(hold)!;
  }
  read(owner: string, token: string, provider: string): BusOrder {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new BusFailure(404, 'TICKETS_NOT_FOUND');
    const row = this.db
      .prepare(
        `SELECT b.owner,b.confirmed,m.account FROM bus_mail m JOIN bookings b ON b.reference=m.hold
 WHERE m.digest=? AND m.expires>? AND b.confirmed IS NOT NULL`,
      )
      .get(digest(token), this.now());
    if (!row) throw new BusFailure(404, 'TICKETS_NOT_FOUND');
    if (row.account && row.owner !== owner) throw new BusFailure(403, 'ACCOUNT_REQUIRED');
    const order = JSON.parse(String(row.confirmed)) as BusOrder;
    const saved = this.db
      .prepare('SELECT travel_code,source FROM bus_documents WHERE hold=?')
      .get(order.holdReference);
    if (saved?.source) {
      const doc: CarrierDocument = JSON.parse(String(saved.source));
      if (doc.kind === 'page') {
        try {
          order.carrierPage = carrierUrl(provider, doc, String(saved.travel_code), this.now()).href;
        } catch {
          /* Expired carrier access does not revoke the Konektag tickets. */
        }
      }
    }
    return order;
  }
}
