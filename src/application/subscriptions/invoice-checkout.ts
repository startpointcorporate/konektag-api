import { createHash } from 'node:crypto';
import pool from '../../infrastructure/database/pool.ts';
import { beneficiaryTerms, originKey, validateRouting, verifyInvoice, type AuthenticatedSite } from '../link-pay/frappe-site-routing.ts';
import { majorToMinor, minorDecimal } from '../services/pay/money-unit.ts';
import { createSubscriptionCustomer, type CompanyDetails } from './customer.ts';
import { upgradeProration } from './upgrade-proration.ts';
import { networkLinkService } from '../link-pay/network-link-service.ts';
import type { FrappeSite } from '../marketplace-transactions/frappe-site.ts';

export interface SubscriptionInvoiceInput {
  /** Stable identifier of the purchase, assigned by the server before billing. */
  purchaseId: string;
  customer: string;
  company: string;
  planName: string;
  /** Resolved from the customer's current Subscription and the Network, server-side. */
  upgrade?: { currentPlanName: string; at: Date; timeZone: string };
}

export class SubscriptionInvoiceError extends Error {}

/** Call with the purchase lock held. Frappe keeps the correlation on the invoice across retries. */
export async function prepareSubscriptionInvoice(site: FrappeSite, input: SubscriptionInvoiceInput) {
  const purchaseKey = createHash('sha256')
    .update(JSON.stringify(['saas-subscription', site.key, input.purchaseId]))
    .digest('hex');
  const reference = `KONEKTAG-SAAS-${purchaseKey}`;
  const remarks = input.upgrade
    ? `Konektag SaaS — ${input.upgrade.currentPlanName} → ${input.planName}`
    : `Konektag SaaS — ${input.planName}`;
  const plan = await site.get('Subscription Plan', input.planName);
  let rate = Number(plan?.cost);
  if (plan?.name !== input.planName || !plan.item || !plan.currency
    || plan.price_determination !== 'Fixed Rate' || !Number.isFinite(rate) || rate <= 0) {
    throw new SubscriptionInvoiceError('SUBSCRIPTION_PLAN_PRICE_UNAVAILABLE');
  }

  const matches = await site.list('Sales Invoice', [['po_no', '=', reference]], ['name'], 2);
  if (matches.length > 1) throw new SubscriptionInvoiceError('SUBSCRIPTION_INVOICE_AMBIGUOUS');
  if (input.upgrade && matches.length === 0) {
    const current = await site.get('Subscription Plan', input.upgrade.currentPlanName);
    if (current?.name !== input.upgrade.currentPlanName || current.currency !== plan.currency
      || current.price_determination !== 'Fixed Rate' || current.billing_interval !== 'Month'
      || Number(current.billing_interval_count) !== 1 || plan.billing_interval !== 'Month'
      || Number(plan.billing_interval_count) !== 1) {
      throw new SubscriptionInvoiceError('SUBSCRIPTION_UPGRADE_PLAN_UNSUPPORTED');
    }
    const amount = upgradeProration({
      currentMonthlyMinor: majorToMinor(String(current.cost), plan.currency),
      targetMonthlyMinor: majorToMinor(String(plan.cost), plan.currency),
      at: input.upgrade.at,
      timeZone: input.upgrade.timeZone,
    });
    if (amount === 0) throw new SubscriptionInvoiceError('SUBSCRIPTION_UPGRADE_ZERO_DUE');
    rate = Number(minorDecimal(amount, plan.currency));
  }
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
    if ((!input.upgrade && Number(line.rate) !== rate) || !(Number(line.rate) > 0)) throw new SubscriptionInvoiceError('SUBSCRIPTION_INVOICE_PRICE_CHANGED');
    await site.call('frappe.client.submit', { doc: invoice });
  }
  return { invoice: String(invoice.name), attemptKey: purchaseKey };
}


export type SubscriptionCheckoutInput =
  | (Omit<SubscriptionInvoiceInput, 'customer' | 'upgrade'> & { companyDetails: CompanyDetails })
  | (SubscriptionInvoiceInput & { upgrade: NonNullable<SubscriptionInvoiceInput['upgrade']> });

/** New purchases create the Customer before billing. Upgrades use the existing Subscription's Customer. */
export async function createSubscriptionCheckout(issuer: AuthenticatedSite, site: FrappeSite, input: SubscriptionCheckoutInput) {
  if (issuer.key !== site.key) throw new SubscriptionInvoiceError('SUBSCRIPTION_NETWORK_MISMATCH');
  const routing = validateRouting(issuer, site.key, site.key);
  const lock = await pool.connect();
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`saas-purchase:${site.key}:${input.purchaseId}`]);
    const terms = await beneficiaryTerms(routing.networkSite, routing.beneficiarySite, lock);
    const invoiceInput = 'companyDetails' in input
      ? { ...input, customer: await createSubscriptionCustomer(site, input.purchaseId, input.companyDetails) }
      : input;
    const prepared = await prepareSubscriptionInvoice(site, invoiceInput);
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
