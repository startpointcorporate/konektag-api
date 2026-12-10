import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import pool from '../../infrastructure/database/pool.ts';
import { beneficiaryTerms, LinkPaySiteError, originKey } from '../link-pay/frappe-site-routing.ts';
import { networkLinkService, type SaasPurchaseSource } from '../link-pay/network-link-service.ts';
import { frappeSite, type FrappeSite } from '../marketplace-transactions/frappe-site.ts';
import { majorToMinor, minorDecimal } from '../services/pay/money-unit.ts';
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

async function quoteTotal(site: FrappeSite, input: {
  company: string; currency: string; itemCode: string; quantity: number; unitMinor: number; customer?: string;
}): Promise<NonNullable<SaasPurchaseSource['taxQuote']>> {
  const quote = await site.call('konektag_360.link_pay.saas_quote.total', {
    company: input.company, currency: input.currency, item_code: input.itemCode,
    quantity: input.quantity, unit_rate: minorDecimal(input.unitMinor, input.currency),
    ...(input.customer ? { customer: input.customer } : {}),
  });
  if (quote?.currency !== input.currency || !Array.isArray(quote.taxes)
    || quote.taxes.some((row: unknown) => !row || typeof row !== 'object' || Array.isArray(row))
    || !(quote.taxTemplate === null || typeof quote.taxTemplate === 'string')
    || !(quote.itemTaxTemplate === null || typeof quote.itemTaxTemplate === 'string')) {
    throw new LinkPaySiteError('SAAS_ERP_TAX_QUOTE_INVALID', 503);
  }
  return {
    totalMinor: majorToMinor(String(quote.grandTotal), input.currency),
    taxTemplate: quote.taxTemplate, taxes: quote.taxes, itemTaxTemplate: quote.itemTaxTemplate,
  };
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
    const unitMinor = majorToMinor(String(plan.cost), plan.currency);
    const taxQuote = await quoteTotal(site, { company: input.company, currency: plan.currency,
      itemCode: plan.item, quantity: 1, unitMinor });
    const link = await networkLinkService.create({
      site: site.key, originKey: originKey(site.key, key),
      invoice: { name: 'SAAS-' + key, company: input.company, currency: plan.currency, amountMajor: minorDecimal(taxQuote.totalMinor, plan.currency) },
      terms, description: plan.plan_name || plan.name, expiration: new Date(Date.now() + 7 * 86400_000),
      saasPurchase: { accountId: input.accountId, purchaseId: key, companyDetails: input.companyDetails, planName: plan.name,
        paymentAccount: accounts[0].default_account, locale: input.locale,
        itemCode: plan.item, quantity: 1, unitMinor, taxQuote },
    });
    return { url: '/pay/l/' + link.url_slug };
  });
}

type ExistingPayment = {
  accountId: string; purchaseId: string; company: string; subscription: string;
  locale: 'fr' | 'en'; timeZone: string;
} & ({ action: 'renew' } | { action: 'option'; itemCode: string; quantity: number });

function localDate(at: Date, timeZone: string) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(at);
}

function expiry(subscription: any) {
  const end = subscription.end_date || subscription.current_invoice_end;
  if (typeof end !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(end))
    throw new LinkPaySiteError('SUBSCRIPTION_PERIOD_UNAVAILABLE', 409);
  return end;
}

export async function beginExistingSaasPayment(site: FrappeSite, input: ExistingPayment) {
  return purchaseLock('saas-existing:' + site.key + ':' + input.subscription, async client => {
    const subscription = await site.get('Subscription', input.subscription);
    if (subscription?.name !== input.subscription || subscription.party_type !== 'Customer'
      || subscription.k360_access_mode !== 'Prepaid' || subscription.company !== input.company
      || /cancel/i.test(subscription.status ?? '') || !subscription.party) {
      throw new LinkPaySiteError('SUBSCRIPTION_NOT_AVAILABLE', 404);
    }
    const { rows } = await client.query(
      "SELECT 1 FROM konektag.link_pay_network_links l " +
      "JOIN konektag.link_pay_network_transactions t ON t.checkout_intent_id=l.checkout_intent_id " +
      "JOIN konektag.k_operations k ON k.id=t.k_operation_id AND k.status='completed' " +
      "WHERE l.issuer_site=$1 AND l.collection_source_type='saas_purchase' " +
      "AND t.payer_user_id=$2 AND l.collection_source->>'accountId'=$2::text AND l.collection_source->>'customer'=$3 LIMIT 1",
      [site.key, input.accountId, subscription.party]);
    if (rows.length === 0) throw new LinkPaySiteError('SUBSCRIPTION_NOT_AVAILABLE', 404);
    const planName = subscription.plans?.[0]?.plan;
    const plan = await site.get('Subscription Plan', planName);
    const terms = await beneficiaryTerms(site.key, site.key, client);
    if (plan?.name !== planName || plan.currency !== terms.currency)
      throw new LinkPaySiteError('SAAS_BILLING_CURRENCY_MISMATCH', 409);
    const mode = await site.get('Mode of Payment', paymentMode);
    const accounts = (mode?.accounts ?? []).filter((row: { company: string }) => row.company === input.company);
    if (Number(mode?.enabled) !== 1 || accounts.length !== 1 || !accounts[0].default_account)
      throw new LinkPaySiteError('SAAS_LINK_PAY_ACCOUNT_UNAVAILABLE', 503);

    const today = localDate(new Date(), input.timeZone);
    const periodEnd = expiry(subscription);
    let itemCode: string, quantity: number, unitMinor: number, description: string;
    if (input.action === 'renew') {
      if (plan.price_determination !== 'Fixed Rate' || plan.billing_interval !== 'Month'
        || Number(plan.billing_interval_count) !== 1 || !plan.item)
        throw new LinkPaySiteError('SUBSCRIPTION_RENEWAL_PLAN_UNSUPPORTED', 422);
      itemCode = plan.item;
      quantity = 1;
      unitMinor = majorToMinor(String(plan.cost), terms.currency);
      description = 'Renouvellement · ' + (plan.plan_name || planName);
    } else {
      if (periodEnd < today) throw new LinkPaySiteError('ACTIVE_SUBSCRIPTION_REQUIRED', 409);
      const item = await site.get('Item', input.itemCode);
      if (item?.item_code !== input.itemCode || Number(item.disabled) === 1 || Number(item.is_sales_item) !== 1)
        throw new LinkPaySiteError('SAAS_OPTION_NOT_AVAILABLE', 404);
      const lists = await site.list('Price List', [
        ['name', '=', 'Standard Selling'], ['enabled', '=', 1], ['selling', '=', 1], ['currency', '=', terms.currency],
      ], ['name'], 1);
      if (lists.length !== 1) throw new LinkPaySiteError('SAAS_OPTION_PRICE_UNAVAILABLE', 409);
      const prices = await site.list('Item Price', [
        ['item_code', '=', input.itemCode], ['price_list', '=', 'Standard Selling'], ['currency', '=', terms.currency],
        ['uom', '=', item.stock_uom],
      ], ['customer', 'valid_from', 'valid_upto', 'price_list_rate']);
      const current = prices.filter(p => !p.customer && (!p.valid_from || p.valid_from <= today)
        && (!p.valid_upto || p.valid_upto >= today));
      if (current.length !== 1 || !(Number(current[0].price_list_rate) > 0))
        throw new LinkPaySiteError('SAAS_OPTION_PRICE_UNAVAILABLE', 409);
      itemCode = input.itemCode;
      quantity = input.quantity;
      unitMinor = majorToMinor(String(current[0].price_list_rate), terms.currency);
      description = item.item_name || itemCode;
    }

    if (input.action === 'renew') {
      const { rows: [previous] } = await client.query(
        "SELECT ci.public_id, ci.status FROM konektag.link_pay_network_links l " +
        "JOIN konektag.checkout_intents ci ON ci.id=l.checkout_intent_id " +
        "WHERE l.issuer_site=$1 AND l.collection_source_type='saas_purchase' " +
        "AND l.collection_source ? 'taxQuote' AND l.collection_source->>'action'='renew' AND l.collection_source->>'subscription'=$2 " +
        "AND l.collection_source->>'periodEnd'=$3 AND l.collection_source->>'accountId'=$4 " +
        "AND (ci.status='CONSUMED' OR (ci.status='ISSUED' AND ci.expiration > now())) LIMIT 1",
        [site.key, input.subscription, periodEnd, input.accountId]);
      if (previous?.status === 'CONSUMED') throw new LinkPaySiteError('SUBSCRIPTION_RENEWAL_PROCESSING', 409);
      if (previous) return { url: '/pay/l/' + previous.public_id };
    }
    const key = createHash('sha256')
      .update(JSON.stringify([input.action, input.accountId, input.purchaseId])).digest('hex');
    const taxQuote = await quoteTotal(site, { company: input.company, currency: terms.currency,
      customer: subscription.party, itemCode, quantity, unitMinor });
    const link = await networkLinkService.create({
      site: site.key, originKey: originKey(site.key, key),
      invoice: { name: 'SAAS-' + key, company: input.company, currency: terms.currency,
        amountMajor: minorDecimal(taxQuote.totalMinor, terms.currency) },
      terms, description, expiration: new Date(Date.now() + 7 * 86400_000),
      saasPurchase: { accountId: input.accountId, purchaseId: key, customer: subscription.party, planName,
        paymentAccount: accounts[0].default_account, locale: input.locale, action: input.action,
        subscription: subscription.name, itemCode, quantity, unitMinor, taxQuote,
        ...(input.action === 'renew' ? { periodEnd } : {}) },
    });
    if (link.status !== 'Active') throw new LinkPaySiteError('SAAS_LINK_NOT_ACTIVE', 409);
    return { url: '/pay/l/' + link.url_slug };
  });
}

function renewedPeriod(previousEnd: string, paidOn: string) {
  const day = new Date(previousEnd + 'T00:00:00Z');
  day.setUTCDate(day.getUTCDate() + 1);
  const start = new Date(Math.max(day.getTime(), Date.parse(paidOn + 'T00:00:00Z')));
  const startDay = start.getUTCDate();
  const next = new Date(start);
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const last = new Date(next.getTime());
  last.setUTCMonth(last.getUTCMonth() + 1);
  last.setUTCDate(0);
  next.setUTCDate(Math.min(startDay, last.getUTCDate()));
  next.setUTCDate(next.getUTCDate() - 1);
  return { start: start.toISOString().slice(0, 10), end: next.toISOString().slice(0, 10) };
}

async function applyRenewal(site: FrappeSite, source: SaasPurchaseSource, invoice: string, paidOn: string) {
  if (!source.subscription || !source.periodEnd) throw new Error('SAAS_RENEWAL_CONTEXT_INVALID');
  const current = await site.get('Subscription', source.subscription);
  if (current?.name !== source.subscription || current.party !== source.customer
    || current.k360_access_mode !== 'Prepaid' || current.plans?.[0]?.plan !== source.planName)
    throw new Error('SAAS_RENEWAL_SUBSCRIPTION_MISMATCH');
  const { start, end } = renewedPeriod(source.periodEnd, paidOn);
  if (current.k360_access_invoice === invoice && expiry(current) === end) return;
  if (expiry(current) !== source.periodEnd) throw new Error('SAAS_RENEWAL_PERIOD_CHANGED');
  const updated = await site.update('Subscription', source.subscription, {
    end_date: end, current_invoice_start: start, current_invoice_end: end, k360_access_invoice: invoice,
  });
  if (updated?.k360_access_invoice !== invoice || expiry(updated) !== end)
    throw new Error('SAAS_RENEWAL_NOT_APPLIED');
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
  const mail = await purchaseLock('saas-paid:' + deliveryId, async client => {
    const { rows: [paid] } = await client.query(`
      SELECT d.target_site, d.payload, l.checkout_intent_id, t.id, t.k_operation_id, t.currency, t.gross_minor, t.paid_at,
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
    const customerName = source.customer ?? (!source.action && source.companyDetails
      ? await createSubscriptionCustomer(site, source.purchaseId, source.companyDetails) : null);
    if (!customerName) throw new Error('SAAS_CUSTOMER_CONTEXT_INVALID');
    source.customer = customerName;
    if (!paid.payload.saasFulfilled) {
      const plan = source.action || source.taxQuote ? null : await site.get('Subscription Plan', source.planName);
      if (!source.action && !source.taxQuote && (plan?.name !== source.planName || plan.currency !== paid.currency
        || majorToMinor(String(plan.cost), paid.currency) !== Number(paid.gross_minor)
        || plan.price_determination !== 'Fixed Rate'))
        throw new Error('SAAS_PAID_PRICE_MISMATCH');
      const itemCode = source.itemCode ?? plan?.item;
      const quantity = source.quantity ?? 1;
      const rate = source.unitMinor !== undefined
        ? minorDecimal(source.unitMinor, paid.currency) : String(plan?.cost);
      if (!itemCode || !quantity || (source.taxQuote?.totalMinor ?? majorToMinor(rate, paid.currency) * quantity) !== Number(paid.gross_minor))
        throw new Error('SAAS_PAID_PRICE_MISMATCH');

      const date = new Date(paid.paid_at).toISOString().slice(0, 10);
      const reference = 'KONEKTAG-SAAS-' + source.purchaseId;
      const taxFields = source.taxQuote ? {
        disable_rounded_total: 1,
        ignore_pricing_rule: 1,
        taxes_and_charges: source.taxQuote.taxTemplate,
        taxes: source.taxQuote.taxes,
      } : {};
      const itemTax = source.taxQuote?.itemTaxTemplate ? { item_tax_template: source.taxQuote.itemTaxTemplate } : {};
      const sale = await submitted(site, 'Sales Order', 'po_no', reference, {
        customer: source.customer, company: paid.invoice_company, currency: paid.currency,
        po_no: reference, transaction_date: date, delivery_date: date, ...taxFields,
        items: [{ item_code: itemCode, qty: quantity, rate, delivery_date: date, ...itemTax }],
      }, doc => doc.customer === source.customer && doc.company === paid.invoice_company
        && doc.currency === paid.currency && doc.items?.length === 1 && doc.items[0].item_code === itemCode && Number(doc.items[0].qty) === quantity
        && majorToMinor(String(doc.grand_total), paid.currency) === Number(paid.gross_minor));

      const invoiceName = source.action || source.taxQuote
        ? (await submitted(site, 'Sales Invoice', 'po_no', reference, {
          customer: source.customer, company: paid.invoice_company, currency: paid.currency,
          po_no: reference, posting_date: date, ...taxFields,
          ...(!source.action ? { remarks: `Konektag SaaS — ${source.planName}` } : {}),
          items: [{ item_code: itemCode, qty: quantity, rate, sales_order: sale.name, so_detail: sale.items[0].name, ...itemTax }],
        }, doc => doc.customer === source.customer && doc.company === paid.invoice_company && doc.currency === paid.currency
          && doc.items?.length === 1 && doc.items[0].sales_order === sale.name
          && doc.items[0].item_code === itemCode && Number(doc.items[0].qty) === quantity
          && majorToMinor(String(doc.grand_total), paid.currency) === Number(paid.gross_minor))).name
        : await prepareSubscriptionInvoice(site, {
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
      if (source.action === 'renew') await applyRenewal(site, source, invoiceName, date);
      if (!source.action) await provisionPaidSubscription(site, {
        transactionId: paid.id, operationId: paid.k_operation_id, invoice: invoiceName,
        invoiceCompany: paid.invoice_company, linkId: '', paidAt: date, currency: paid.currency,
      }, 'Paid', { paymentEntry: entryRef });

      // Commit completion before sending email. A mail retry cannot recreate business documents,
      // even if the Subscription has since been renewed against a different invoice.
      await client.query(`UPDATE konektag.link_pay_network_links
        SET collection_source = collection_source || jsonb_build_object('customer', $2::text)
        WHERE checkout_intent_id=$1`, [paid.checkout_intent_id, customerName]);
      await client.query(`UPDATE konektag.link_pay_site_webhooks
        SET payload = payload || '{"saasFulfilled":true}'::jsonb WHERE id=$1`, [deliveryId]);
    }

    const customer = await site.get('Customer', customerName);
    const en = source.locale === 'en';
    const subject = source.action === 'renew'
      ? (en ? 'Your Konektag subscription has been renewed' : 'Votre abonnement Konektag est renouvelé')
      : source.action === 'option'
        ? (en ? 'Your Konektag service order is confirmed' : 'Votre commande Konektag est confirmée')
        : (en ? 'Your Konektag subscription is confirmed' : 'Votre souscription Konektag est confirmée');
    return {
      to: customer.email_id, idempotencyKey: 'saas-confirmation-' + paid.id,
      subject,
      html: source.action ? (en ? '<p>Your payment is confirmed.</p>' : '<p>Votre paiement est confirmé.</p>')
        : en ? '<p>Your payment is confirmed. Your setup request has been submitted.</p>'
        : '<p>Votre paiement est confirmé. Votre demande de mise en service a été transmise.</p>',
    };
  });
  if (!await sendEmail(mail)) throw new Error('SAAS_CONFIRMATION_EMAIL_FAILED');
  await pool.query(`UPDATE konektag.link_pay_site_webhooks SET status='delivered', delivered_at=now(),
       processing_lease_id=NULL, processing_started_at=NULL, last_error=NULL, updated_at=now()
       WHERE id=$1 AND processing_lease_id=$2`, [deliveryId, lease]);
}
