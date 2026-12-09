import { createHash } from 'node:crypto';
import pool from '../../infrastructure/database/pool.ts';
import { beneficiaryTerms, originKey, validateRouting, verifyInvoice, type AuthenticatedSite } from '../link-pay/frappe-site-routing.ts';
import { networkLinkService } from '../link-pay/network-link-service.ts';
import type { FrappeSite } from '../marketplace-transactions/frappe-site.ts';

export interface SubscriptionInvoiceInput {
  /** Stable identifier of the purchase, assigned by the server before billing. */
  purchaseId: string;
  customer: string;
  company: string;
  planName: string;
}

export class SubscriptionInvoiceError extends Error {}

/** Call with the purchase lock held. Frappe keeps the correlation on the invoice across retries. */
export async function prepareSubscriptionInvoice(site: FrappeSite, input: SubscriptionInvoiceInput) {
  const purchaseKey = createHash('sha256')
    .update(JSON.stringify(['saas-subscription', site.key, input.purchaseId]))
    .digest('hex');
  const reference = `KONEKTAG-SAAS-${purchaseKey}`;
  const remarks = `Konektag SaaS — ${input.planName}`;
  const plan = await site.get('Subscription Plan', input.planName);
  const rate = Number(plan?.cost);
  if (plan?.name !== input.planName || !plan.item || !plan.currency
    || plan.price_determination !== 'Fixed Rate' || !Number.isFinite(rate) || rate <= 0) {
    throw new SubscriptionInvoiceError('SUBSCRIPTION_PLAN_PRICE_UNAVAILABLE');
  }

  const matches = await site.list('Sales Invoice', [['po_no', '=', reference]], ['name'], 2);
  if (matches.length > 1) throw new SubscriptionInvoiceError('SUBSCRIPTION_INVOICE_AMBIGUOUS');
  const invoice = matches.length
    ? await site.get('Sales Invoice', matches[0].name)
    : await site.insert('Sales Invoice', {
      company: input.company,
      customer: input.customer,
      currency: plan.currency,
      po_no: reference,
      remarks,
      items: [{ item_code: plan.item, qty: 1, rate }],
    });
  const line = invoice?.items?.[0];
  if (!invoice?.name || invoice.customer !== input.customer || invoice.company !== input.company
    || invoice.currency !== plan.currency || invoice.po_no !== reference || invoice.remarks !== remarks || invoice.items?.length !== 1
    || line?.item_code !== plan.item || Number(line?.qty) !== 1
    || ![0, 1].includes(invoice.docstatus)) {
    throw new SubscriptionInvoiceError('SUBSCRIPTION_INVOICE_MISMATCH');
  }
  if (invoice.docstatus === 0) {
    if (Number(line.rate) !== rate) throw new SubscriptionInvoiceError('SUBSCRIPTION_INVOICE_PRICE_CHANGED');
    await site.call('frappe.client.submit', { doc: invoice });
  }
  return { invoice: String(invoice.name), attemptKey: purchaseKey };
}


/** The caller resolves the Customer and Company on the authenticated Network before billing. */
export async function createSubscriptionCheckout(issuer: AuthenticatedSite, site: FrappeSite, input: SubscriptionInvoiceInput) {
  if (issuer.key !== site.key) throw new SubscriptionInvoiceError('SUBSCRIPTION_NETWORK_MISMATCH');
  const routing = validateRouting(issuer, site.key, site.key);
  const lock = await pool.connect();
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`saas-purchase:${site.key}:${input.purchaseId}`]);
    const terms = await beneficiaryTerms(routing.networkSite, routing.beneficiarySite, lock);
    const prepared = await prepareSubscriptionInvoice(site, input);
    const key = originKey(site.key, prepared.attemptKey);
    const previous = await networkLinkService.listForSiteInvoice(site.key, prepared.invoice);
    const existing = previous[0];
    const link = existing ?? await networkLinkService.create({
      site: site.key,
      originKey: key,
      invoice: await verifyInvoice(issuer, prepared.invoice, () => site),
      terms,
      description: `Facture ${prepared.invoice}`,
      expiration: new Date(Date.now() + 7 * 86400000),
    });
    await lock.query('COMMIT');
    return { invoice: prepared.invoice, url: `/pay/l/${link.url_slug}` };
  } catch (error) {
    await lock.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    lock.release();
  }
}
