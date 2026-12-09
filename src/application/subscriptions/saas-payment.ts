import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import pool from '../../infrastructure/database/pool.ts';
import { beneficiaryTerms, originKey } from '../link-pay/frappe-site-routing.ts';
import { networkLinkService, type SaasPurchaseSource } from '../link-pay/network-link-service.ts';
import { frappeSite, type FrappeSite } from '../marketplace-transactions/frappe-site.ts';
import { majorToMinor } from '../services/pay/money-unit.ts';
import { sendEmail } from '../services/resend-service.ts';
import { createSubscriptionCustomer, type CompanyDetails } from './customer.ts';
import { prepareSubscriptionInvoice } from './invoice-checkout.ts';
import { provisionPaidSubscription } from './paid-provisioning.ts';

const paymentMode = 'Konektag Link Pay';

async function purchaseLock<T>(key: string, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

export async function beginSaasPayment(site: FrappeSite, input: {
  accountId: string; purchaseId: string; planName: string; company: string;
  companyDetails: CompanyDetails; locale: 'fr' | 'en';
}) {
  const key = createHash('sha256').update(JSON.stringify([input.accountId, input.purchaseId])).digest('hex');
  return purchaseLock('saas-start:' + site.key + ':' + key, async client => {
    const plan = await site.get('Subscription Plan', input.planName);
    const company = await site.get('Company', input.company);
    if (plan?.name !== input.planName || !plan.item || plan.price_determination !== 'Fixed Rate'
      || !(Number(plan.cost) > 0) || plan.currency !== company?.default_currency)
      throw new Error('SAAS_PLAN_NOT_BILLABLE');
    const mode = await site.get('Mode of Payment', paymentMode);
    const accounts = (mode?.accounts ?? []).filter((row: { company: string }) => row.company === input.company);
    if (Number(mode?.enabled) !== 1 || accounts.length !== 1 || !accounts[0].default_account)
      throw new Error('SAAS_LINK_PAY_ACCOUNT_UNAVAILABLE');
    const terms = await beneficiaryTerms(site.key, site.key, client);
    if (terms.currency !== plan.currency) throw new Error('SAAS_BILLING_CURRENCY_MISMATCH');
    const customer = await createSubscriptionCustomer(site, key, input.companyDetails);
    const link = await networkLinkService.create({
      site: site.key, originKey: originKey(site.key, key),
      invoice: { name: 'SAAS-' + key, company: input.company, currency: plan.currency, amountMajor: String(plan.cost) },
      terms, description: plan.plan_name || plan.name, expiration: new Date(Date.now() + 7 * 86400_000),
      saasPurchase: { accountId: input.accountId, purchaseId: key, customer, planName: plan.name,
        paymentAccount: accounts[0].default_account, locale: input.locale },
    });
    return { url: '/pay/l/' + link.url_slug };
  });
}

async function submitted(site: FrappeSite, type: string, referenceField: string, reference: string,
  fields: Record<string, unknown>, matches: (doc: any) => boolean) {
  const found = await site.list(type, [[referenceField, '=', reference]], ['name'], 2);
  if (found.length > 1) throw new Error('SAAS_DOCUMENT_REFERENCE_AMBIGUOUS');
  const doc = found.length ? await site.get(type, found[0].name) : await site.insert(type, fields);
  if (!doc?.name || !matches(doc)) throw new Error('SAAS_DOCUMENT_REFERENCE_MISMATCH');
  const saved = doc.docstatus === 0 ? await site.call('frappe.client.submit', { doc }) : doc;
  if (saved?.docstatus !== 1) throw new Error('SAAS_DOCUMENT_NOT_SUBMITTED');
  return saved;
}

/** The delivery row is inserted in the same API transaction as the committed debit. */
export async function completePaidSaasPurchase(deliveryId: string, lease: string, env: NodeJS.ProcessEnv) {
  await purchaseLock('saas-paid:' + deliveryId, async client => {
    const { rows: [paid] } = await client.query(`
      SELECT d.target_site, t.id, t.k_operation_id, t.currency, t.gross_minor, t.paid_at,
             l.invoice_company, l.collection_source
      FROM konektag.link_pay_site_webhooks d
      JOIN konektag.link_pay_network_transactions t ON t.id = d.transaction_id
      JOIN konektag.link_pay_network_links l ON l.checkout_intent_id = t.checkout_intent_id
      JOIN konektag.k_operations k ON k.id = t.k_operation_id
      WHERE d.id=$1 AND d.processing_lease_id=$2 AND d.status='processing'
        AND l.collection_source_type='saas_purchase' AND t.payer_user_id::text=l.collection_source->>'accountId'
        AND l.issuer_site=d.target_site AND l.network_site=d.target_site AND k.status='completed'
      FOR UPDATE OF d`, [deliveryId, lease]);
    if (!paid) throw new Error('SAAS_PAYMENT_NOT_CONFIRMED');
    const source = paid.collection_source as SaasPurchaseSource;
    const site = frappeSite(paid.target_site, env);
    const plan = await site.get('Subscription Plan', source.planName);
    if (plan.name !== source.planName || plan.currency !== paid.currency
      || majorToMinor(String(plan.cost), paid.currency) !== Number(paid.gross_minor)
      || plan.price_determination !== 'Fixed Rate')
      throw new Error('SAAS_PAID_PRICE_MISMATCH');

    const date = new Date(paid.paid_at).toISOString().slice(0, 10);
    const reference = 'KONEKTAG-SAAS-' + source.purchaseId;
    const sale = await submitted(site, 'Sales Order', 'po_no', reference, {
      customer: source.customer, company: paid.invoice_company, currency: paid.currency,
      po_no: reference, transaction_date: date, delivery_date: date,
      items: [{ item_code: plan.item, qty: 1, rate: plan.cost, delivery_date: date }],
    }, doc => doc.customer === source.customer && doc.company === paid.invoice_company
      && doc.currency === paid.currency && doc.items?.length === 1 && doc.items[0].item_code === plan.item
      && majorToMinor(String(doc.grand_total), paid.currency) === Number(paid.gross_minor));

    const invoiceName = await prepareSubscriptionInvoice(site, {
      purchaseId: source.purchaseId, customer: source.customer, company: paid.invoice_company,
      planName: source.planName, salesOrder: { name: sale.name, item: sale.items[0].name },
    });
    const invoice = await site.get('Sales Invoice', invoiceName);
    if (majorToMinor(String(invoice.grand_total), paid.currency) !== Number(paid.gross_minor))
      throw new Error('SAAS_INVOICE_TOTAL_MISMATCH');

    const entryRef = 'LINKPAY-' + paid.k_operation_id;
    const entries = await site.list('Payment Entry', [['reference_no', '=', entryRef]], ['name'], 2);
    if (entries.length > 1) throw new Error('SAAS_PAYMENT_ENTRY_AMBIGUOUS');
    const entry = entries.length ? await site.get('Payment Entry', entries[0].name) : await (async () => {
      const draft = await site.call('erpnext.accounts.doctype.payment_entry.payment_entry.get_payment_entry', {
        dt: 'Sales Invoice', dn: invoiceName, party_amount: invoice.outstanding_amount,
        bank_account: source.paymentAccount, reference_date: date,
      });
      return site.insert('Payment Entry', { ...draft, mode_of_payment: paymentMode, reference_no: entryRef, reference_date: date });
    })();
    if (entry?.party !== source.customer || entry.paid_to !== source.paymentAccount
      || !entry.references?.some((row: { reference_doctype: string; reference_name: string }) =>
        row.reference_doctype === 'Sales Invoice' && row.reference_name === invoiceName))
      throw new Error('SAAS_PAYMENT_ENTRY_MISMATCH');
    if (entry.docstatus === 0) await site.call('frappe.client.submit', { doc: entry });
    else if (entry.docstatus !== 1) throw new Error('SAAS_PAYMENT_ENTRY_NOT_SUBMITTED');

    const settled = await site.get('Sales Invoice', invoiceName);
    if (Number(settled.outstanding_amount) !== 0) throw new Error('SAAS_PAYMENT_INVOICE_NOT_SETTLED');
    await provisionPaidSubscription(site, {
      transactionId: paid.id, operationId: paid.k_operation_id, invoice: invoiceName,
      invoiceCompany: paid.invoice_company, linkId: '', paidAt: date, currency: paid.currency,
    }, 'Paid', { paymentEntry: entryRef });

    const customer = await site.get('Customer', source.customer);
    const en = source.locale === 'en';
    if (!await sendEmail({
      to: customer.email_id, idempotencyKey: 'saas-confirmation-' + paid.id,
      subject: en ? 'Your Konektag subscription is confirmed' : 'Votre souscription Konektag est confirmée',
      html: en ? '<p>Your payment is confirmed. Your setup request has been submitted.</p>'
        : '<p>Votre paiement est confirmé. Votre demande de mise en service a été transmise.</p>',
    })) throw new Error('SAAS_CONFIRMATION_EMAIL_FAILED');
    await client.query(`UPDATE konektag.link_pay_site_webhooks SET status='delivered', delivered_at=now(),
       processing_lease_id=NULL, processing_started_at=NULL, last_error=NULL, updated_at=now()
       WHERE id=$1 AND processing_lease_id=$2`, [deliveryId, lease]);
  });
}
