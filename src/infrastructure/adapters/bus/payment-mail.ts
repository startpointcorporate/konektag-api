import type { DatabaseSync } from 'node:sqlite';
import type { Charge, Gateway, Session } from '../../../application/booking/engine.ts';
import { escapeHtml } from '../../../application/public-forms/guards.ts';
import { sendEmail } from '../../../application/services/resend-service.ts';

// The saved checkout session is the queue. Never copy a token or address into the delivery log.
export class PaymentMail {
  constructor(
    private db: DatabaseSync,
    private now: () => number,
    private gateway: Gateway,
    private send: typeof sendEmail = sendEmail,
  ) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS bus_payment_mail(
 purchase TEXT PRIMARY KEY,status TEXT NOT NULL,attempts INTEGER NOT NULL, retry INTEGER NOT NULL, sent INTEGER)`);
  }
  async deliverPending(provider: string) {
    // A merchant checkout token and a carrier URL are never Link Pay identifiers.
    if (!this.gateway.pendingLinkPay) return;
    const rows = this.db
      .prepare(
        `SELECT p.id,p.charge,p.session,p.input FROM purchases p
 LEFT JOIN bus_payment_mail m ON m.purchase=p.id
 WHERE p.provider=? AND p.session IS NOT NULL AND p.receipt IS NULL
 AND json_extract(p.charge,'$.mode')='konektag' AND json_extract(p.charge,'$.expires')>?
 AND (m.purchase IS NULL OR (m.sent IS NULL AND m.retry<=?)) ORDER BY p.rowid LIMIT 20`,
      )
      .all(provider, this.now(), this.now());
    for (const row of rows) {
      const claim = this.db
        .prepare(
          `INSERT INTO bus_payment_mail VALUES(?,'sending',1,?,NULL)
 ON CONFLICT(purchase) DO UPDATE SET status='sending',attempts=attempts+1,retry=excluded.retry
 WHERE sent IS NULL AND retry<=? RETURNING attempts`,
        )
        .get(row.id, this.now() + 60000, this.now());
      if (!claim) continue;
      let sent = false;
      let status = 'failed';
      try {
        const c: Charge = JSON.parse(String(row.charge));
        const session: Session = JSON.parse(String(row.session));
        const payment = await this.gateway.pendingLinkPay(c, session.key);
        if (!payment || !/^[a-zA-Z0-9_-]+$/.test(payment.slug)) {
          status = 'deferred';
          continue;
        }
        const deadline = Math.min(c.expires, payment.expires);
        if (
          !deadline ||
          deadline <= this.now() ||
          !this.db
            .prepare('SELECT 1 FROM purchases WHERE id=? AND receipt IS NULL AND session=?')
            .get(row.id, row.session)
        ) {
          status = 'deferred';
          continue;
        }
        const fr = c.language === 'fr';
        const time = new Intl.DateTimeFormat(fr ? 'fr-FR' : 'en-GB', {
          dateStyle: 'medium',
          timeStyle: 'medium',
          timeZone: 'Africa/Brazzaville',
        }).format(deadline);
        const link = 'https://dev.konektag.eu' + (fr ? '' : '/en') + '/pay/l/' + payment.slug + '/';
        if (link !== session.url) throw Error('MISMATCH');
        const number = new Intl.NumberFormat(fr ? 'fr-FR' : 'en-GB');
        const currency = ['XAF', 'XOF'].includes(c.currency) ? 'FCFA' : c.currency;
        const description = payment.description || c.description || (fr ? 'Billets de bus (démo)' : 'Bus tickets (demo)');
        const title = fr ? 'Paiement en attente' : 'Payment pending';
        sent = await this.send({
          to: JSON.parse(String(row.input)).buyer.email,
          subject: fr
            ? 'Konektag · Paiement de votre réservation de bus (test)'
            : 'Konektag · Pay for your bus booking (test)',
          idempotencyKey: 'bus-payment-' + c.id,
          html: `<h2>${title}</h2><p>${escapeHtml(description)}</p>
 <p><strong>${number.format(c.amount)} ${escapeHtml(currency)} · ${number.format(payment.quantityK)} Points K</strong></p>
 <p>${fr ? 'Payez avant le' : 'Pay before'} ${time} (${fr ? 'heure du Congo' : 'Congo time'}).</p>
 <p><a href="${link}">${fr ? 'Payer ma réservation' : 'Pay for my booking'}</a></p>
 <p>${fr ? 'Lien personnel. Ne le transférez pas. Les billets sont fictifs. Confirmer débite votre solde de Points K. Utilisez un solde de test. Les billets seront envoyés après paiement et confirmation du transporteur.' : 'Private link. Do not forward it. Tickets are simulated. Confirming payment debits your Points K balance. Use test funds only. Tickets will follow after payment and carrier confirmation.'}</p>`,
        });
      } catch {
        /* Retry without logging checkout URLs or buyer details. */
      } finally {
        this.db
          .prepare('UPDATE bus_payment_mail SET status=?,sent=?,retry=? WHERE purchase=? AND attempts=?')
          .run(sent ? 'sent' : status, sent ? this.now() : null, this.now() + 30000, row.id, claim.attempts);
      }
    }
  }
}
