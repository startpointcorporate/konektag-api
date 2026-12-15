import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { PoolClient } from 'pg';
import pool from '../../infrastructure/database/pool.ts';
import { beneficiaryTerms, LinkPaySiteError, originKey } from '../link-pay/frappe-site-routing.ts';
import { networkLinkService, type SaasPurchaseSource } from '../link-pay/network-link-service.ts';
import { frappeSite, type FrappeSite } from '../marketplace-transactions/frappe-site.ts';
import { majorToMinor, minorDecimal } from '../services/pay/money-unit.ts';
import { sendEmail } from '../services/resend-service.ts';
import { createSubscriptionCustomer, type CompanyDetails } from './customer.ts';
import { prepareSubscriptionInvoice } from './invoice-checkout.ts';
import { quoteTotal } from './tax-quote.ts';
import { provisionedActivity } from './provisioned-activity.ts';
import { applyPaidSubscription, provisionPaidSubscription } from './paid-provisioning.ts';
import { billablePlan, ownedTrial } from './saas-trial.ts';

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
      || plan.billing_interval !== 'Month' || Number(plan.billing_interval_count) !== 1
      || !(Number(plan.cost) > 0) || plan.currency !== company?.default_currency)
      throw new LinkPaySiteError('SAAS_PLAN_NOT_BILLABLE', 422);
    const mode = await site.get('Mode of Payment', paymentMode);
    const accounts = (mode?.accounts ?? []).filter((row: { company: string }) => row.company === input.company);
    if (Number(mode?.enabled) !== 1 || accounts.length !== 1 || !accounts[0].default_account)
      throw new Error('SAAS_LINK_PAY_ACCOUNT_UNAVAILABLE');
    const terms = await beneficiaryTerms(site.key, site.key, client);
    if (terms.currency !== plan.currency) throw new Error('SAAS_BILLING_CURRENCY_MISMATCH');
    const unitMinor = majorToMinor(String(plan.cost), plan.currency);
    const companyDetails = {
      ...input.companyDetails,
      industry: provisionedActivity(plan.item, input.companyDetails.industry),
    };
    const taxQuote = await quoteTotal(site, { company: input.company, currency: plan.currency,
      itemCode: plan.item, quantity: 1, unitMinor, billing: input.companyDetails.address,
      contract: { planName: plan.name, customerName: input.companyDetails.name.trim(),
        siteAlias: input.companyDetails.siteAlias?.trim() } });
    const link = await networkLinkService.create({
      site: site.key, originKey: originKey(site.key, key),
      invoice: { name: 'SAAS-' + key, company: input.company, currency: plan.currency, amountMajor: minorDecimal(taxQuote.totalMinor, plan.currency) },
      terms, description: plan.plan_name || plan.name, expiration: new Date(Date.now() + 7 * 86400_000),
      saasPurchase: { accountId: input.accountId, purchaseId: key, companyDetails, planName: plan.name,
        paymentAccount: accounts[0].default_account, locale: input.locale,
        itemCode: plan.item, quantity: 1, unitMinor, taxQuote },
    });
    if (link.status !== 'Active') throw new LinkPaySiteError('SAAS_LINK_NOT_ACTIVE', 409);
    return { url: '/pay/l/' + link.url_slug };
  });
}

/**
 * Paid subscription after a free trial (KON-147). Same Customer, same site: Frappe opens a
 * Prepaid contract on payment and reuses the trial site request (no second site).
 * One payable link at a time per trial, whatever the purchaseId.
 */
export async function beginTrialConversion(site: FrappeSite, input: {
  accountId: string; purchaseId: string; company: string; subscription: string; locale: 'fr' | 'en';
}) {
  return purchaseLock('saas-existing:' + site.key + ':' + input.subscription, async client => {
    const { customer, plan: planName } = await ownedTrial(site, input.accountId, input.subscription);
    const plan = await site.get('Subscription Plan', planName);
    const company = await site.get('Company', input.company);
    if (plan?.name !== planName || !billablePlan(plan, company?.default_currency))
      throw new LinkPaySiteError('SAAS_PLAN_NOT_BILLABLE', 422);
    const mode = await site.get('Mode of Payment', paymentMode);
    const accounts = (mode?.accounts ?? []).filter((row: { company: string }) => row.company === input.company);
    if (Number(mode?.enabled) !== 1 || accounts.length !== 1 || !accounts[0].default_account)
      throw new LinkPaySiteError('SAAS_LINK_PAY_ACCOUNT_UNAVAILABLE', 503);
    const terms = await beneficiaryTerms(site.key, site.key, client);
    if (terms.currency !== plan.currency) throw new LinkPaySiteError('SAAS_BILLING_CURRENCY_MISMATCH', 409);
    const unitMinor = majorToMinor(String(plan.cost), plan.currency);
    const taxQuote = await quoteTotal(site, { company: input.company, currency: plan.currency,
      customer, itemCode: plan.item, quantity: 1, unitMinor });
    const { rows: [previous] } = await client.query(
      "SELECT ci.id, ci.public_id, ci.status, l.collection_source FROM konektag.link_pay_network_links l " +
      "JOIN konektag.checkout_intents ci ON ci.id=l.checkout_intent_id " +
      "WHERE l.issuer_site=$1 AND l.collection_source_type='saas_purchase' " +
      "AND l.collection_source->>'convertsTrial'=$2 AND l.collection_source->>'accountId'=$3 " +
      "AND (ci.status='CONSUMED' OR (ci.status='ISSUED' AND ci.expiration > now())) " +
      "ORDER BY (ci.status='CONSUMED') DESC LIMIT 1 FOR UPDATE OF ci",
      [site.key, input.subscription, input.accountId]);
    if (previous?.status === 'CONSUMED') throw new LinkPaySiteError('SUBSCRIPTION_PAYMENT_PROCESSING', 409);
    if (previous) {
      if (previous.collection_source.unitMinor === unitMinor
        && isDeepStrictEqual(previous.collection_source.taxQuote, taxQuote)) {
        return { url: '/pay/l/' + previous.public_id };
      }
      await client.query("UPDATE konektag.checkout_intents SET status='EXPIRED' WHERE id=$1", [previous.id]);
    }
    const key = createHash('sha256')
      .update(JSON.stringify(['subscribe', input.accountId, input.purchaseId])).digest('hex');
    const link = await networkLinkService.create({
      site: site.key, originKey: originKey(site.key, key),
      invoice: { name: 'SAAS-' + key, company: input.company, currency: plan.currency,
        amountMajor: minorDecimal(taxQuote.totalMinor, plan.currency) },
      terms, description: plan.plan_name || plan.name, expiration: new Date(Date.now() + 7 * 86400_000),
      saasPurchase: { accountId: input.accountId, purchaseId: key, customer, planName: plan.name,
        paymentAccount: accounts[0].default_account, locale: input.locale,
        itemCode: plan.item, quantity: 1, unitMinor, taxQuote, convertsTrial: input.subscription },
    });
    if (link.status !== 'Active') throw new LinkPaySiteError('SAAS_LINK_NOT_ACTIVE', 409);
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
      "AND t.payer_user_id=$2 AND l.collection_source->>'accountId'=$2::text " +
      "AND (l.collection_source->>'customer'=$3 OR EXISTS (" +
      "SELECT 1 FROM konektag.link_pay_site_webhooks d WHERE d.transaction_id=t.id AND d.target_site=l.issuer_site " +
      "AND d.payload @> jsonb_build_object('saasFulfilled', true, 'saasCustomer', $3::text))) LIMIT 1",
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
        || Number(plan.billing_interval_count) !== 1 || !plan.item || !(Number(plan.cost) > 0))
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

    const taxQuote = await quoteTotal(site, { company: input.company, currency: terms.currency,
      customer: subscription.party, itemCode, quantity, unitMinor,
      contract: input.action === 'renew' ? { planName, subscription: subscription.name, periodEnd } : undefined });
    if (input.action === 'renew') {
      const { rows: [previous] } = await client.query(
        "SELECT ci.id, ci.public_id, ci.status, l.collection_source FROM konektag.link_pay_network_links l " +
        "JOIN konektag.checkout_intents ci ON ci.id=l.checkout_intent_id " +
        "WHERE l.issuer_site=$1 AND l.collection_source_type='saas_purchase' " +
        "AND l.collection_source ? 'taxQuote' AND l.collection_source->>'action'='renew' AND l.collection_source->>'subscription'=$2 " +
        "AND l.collection_source->>'periodEnd'=$3 AND l.collection_source->>'accountId'=$4 " +
        "AND (ci.status='CONSUMED' OR (ci.status='ISSUED' AND ci.expiration > now())) LIMIT 1 FOR UPDATE OF ci",
        [site.key, input.subscription, periodEnd, input.accountId]);
      if (previous?.status === 'CONSUMED') throw new LinkPaySiteError('SUBSCRIPTION_RENEWAL_PROCESSING', 409);
      if (previous) {
        if (previous.collection_source.unitMinor === unitMinor
          && isDeepStrictEqual(previous.collection_source.taxQuote, taxQuote)) {
          return { url: '/pay/l/' + previous.public_id };
        }
        await client.query("UPDATE konektag.checkout_intents SET status='EXPIRED' WHERE id=$1", [previous.id]);
      }
    }
    const key = createHash('sha256')
      .update(JSON.stringify([input.action, input.accountId, input.purchaseId])).digest('hex');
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
      SELECT d.target_site, d.payload, t.id, t.k_operation_id, t.currency, t.gross_minor, t.paid_at,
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
    const customerName = source.customer ?? paid.payload.saasCustomer ?? (!source.action && source.companyDetails
      ? await createSubscriptionCustomer(site, source.purchaseId, source.companyDetails) : null);
    if (typeof customerName !== 'string' || !customerName) throw new Error('SAAS_CUSTOMER_CONTEXT_INVALID');
    if (!paid.payload.saasFulfilled) {
      const plan = source.action || source.taxQuote ? null : await site.get('Subscription Plan', source.planName);
      if (!source.action && !source.taxQuote && (plan?.name !== source.planName || plan.currency !== paid.currency
        || majorToMinor(String(plan.cost), paid.currency) !== Number(paid.gross_minor)
        || plan.price_determination !== 'Fixed Rate'))
        throw new Error('SAAS_PAID_PRICE_MISMATCH');
      const itemCode = source.itemCode ?? plan?.item;
      const quantity = source.quantity ?? 1;
      const rate = source.taxQuote?.netUnitRate ?? (source.unitMinor !== undefined
        ? minorDecimal(source.unitMinor, paid.currency) : String(plan?.cost));
      if (!itemCode || !quantity || (source.taxQuote?.totalMinor ?? majorToMinor(rate, paid.currency) * quantity) !== Number(paid.gross_minor))
        throw new Error('SAAS_PAID_PRICE_MISMATCH');

      const date = new Date(paid.paid_at).toISOString().slice(0, 10);
      const reference = 'KONEKTAG-SAAS-' + source.purchaseId;
      const taxFields = source.taxQuote ? {
        disable_rounded_total: 1,
        ignore_pricing_rule: 1,
        taxes_and_charges: source.taxQuote.netUnitRate !== undefined ? "" : source.taxQuote.taxTemplate,
        taxes: source.taxQuote.taxes,
      } : {};
      const itemTax = source.taxQuote?.netUnitRate !== undefined ? { item_tax_template: '' }
        : source.taxQuote?.itemTaxTemplate ? { item_tax_template: source.taxQuote.itemTaxTemplate } : {};
      const sale = await submitted(site, 'Sales Order', 'po_no', reference, {
        customer: customerName, company: paid.invoice_company, currency: paid.currency,
        po_no: reference, transaction_date: date, delivery_date: date, ...taxFields,
        items: [{ item_code: itemCode, qty: quantity, rate, delivery_date: date, ...itemTax }],
      }, doc => doc.customer === customerName && doc.company === paid.invoice_company
        && doc.currency === paid.currency && doc.items?.length === 1 && doc.items[0].item_code === itemCode && Number(doc.items[0].qty) === quantity
        && majorToMinor(String(doc.grand_total), paid.currency) === Number(paid.gross_minor));

      const invoiceName = source.action || source.taxQuote
        ? (await submitted(site, 'Sales Invoice', 'po_no', reference, {
          customer: customerName, company: paid.invoice_company, currency: paid.currency,
          po_no: reference, posting_date: date, ...taxFields,
          ...(source.action === 'renew' ? { remarks: `Konektag SaaS renewal — ${source.subscription}` }
            : !source.action ? { remarks: `Konektag SaaS — ${source.planName}` } : {}),
          items: [{ item_code: itemCode, qty: quantity, rate, sales_order: sale.name, so_detail: sale.items[0].name, ...itemTax }],
        }, doc => doc.customer === customerName && doc.company === paid.invoice_company && doc.currency === paid.currency
          && doc.items?.length === 1 && doc.items[0].sales_order === sale.name
          && doc.items[0].item_code === itemCode && Number(doc.items[0].qty) === quantity
          && majorToMinor(String(doc.grand_total), paid.currency) === Number(paid.gross_minor))).name
        : await prepareSubscriptionInvoice(site, {
        purchaseId: source.purchaseId, customer: customerName, company: paid.invoice_company,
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
      if (entry?.party !== customerName || entry.paid_to !== source.paymentAccount
        || !entry.references?.some((row: { reference_doctype: string; reference_name: string }) =>
          row.reference_doctype === 'Sales Invoice' && row.reference_name === invoiceName))
        throw new Error('SAAS_PAYMENT_ENTRY_MISMATCH');
      if (entry.docstatus === 0) await site.call('frappe.client.submit', { doc: entry });
      else if (entry.docstatus !== 1) throw new Error('SAAS_PAYMENT_ENTRY_NOT_SUBMITTED');

      const settled = await site.get('Sales Invoice', invoiceName);
      if (Number(settled.outstanding_amount) !== 0) throw new Error('SAAS_PAYMENT_INVOICE_NOT_SETTLED');
      const frozen = source.taxQuote?.netUnitRate === undefined ? undefined : {
        netRate: source.taxQuote.netUnitRate, total: minorDecimal(source.taxQuote.totalMinor, paid.currency),
      };
      if (source.action === 'renew') {
        if (!source.subscription || !source.periodEnd) throw new Error('SAAS_RENEWAL_CONTEXT_INVALID');
        const right = await applyPaidSubscription(site, {
          invoiceName, planName: source.planName, operationId: paid.k_operation_id,
          subscription: source.subscription, expectedEnd: source.periodEnd, frozen,
        });
        if (right.state !== 'active' && right.state !== 'scheduled') throw new Error('SAAS_RENEWAL_NOT_APPLIED');
      }
      if (!source.action) await provisionPaidSubscription(site, {
        transactionId: paid.id, operationId: paid.k_operation_id, invoice: invoiceName,
        invoiceCompany: paid.invoice_company, linkId: '', paidAt: date, currency: paid.currency,
      }, 'Paid', { paymentEntry: entryRef, frozen, convertsTrial: source.convertsTrial });

      // Commit completion before sending email. A mail retry cannot recreate business documents,
      // even if the Subscription has since been renewed against a different invoice.
      await client.query(`UPDATE konektag.link_pay_site_webhooks
        SET payload = payload || jsonb_build_object('saasFulfilled', true, 'saasCustomer', $2::text)
        WHERE id=$1`, [deliveryId, customerName]);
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
        : source.convertsTrial
          ? (en ? '<p>Your payment is confirmed. Your subscription continues on the same environment.</p>'
            : '<p>Votre paiement est confirmé. Votre abonnement se poursuit sur le même environnement.</p>')
        : en ? '<p>Your payment is confirmed. Your setup request has been submitted.</p>'
        : '<p>Votre paiement est confirmé. Votre demande de mise en service a été transmise.</p>',
    };
  });
  if (!await sendEmail(mail)) throw new Error('SAAS_CONFIRMATION_EMAIL_FAILED');
  await pool.query(`UPDATE konektag.link_pay_site_webhooks SET status='delivered', delivered_at=now(),
       processing_lease_id=NULL, processing_started_at=NULL, last_error=NULL, updated_at=now()
       WHERE id=$1 AND processing_lease_id=$2`, [deliveryId, lease]);
}
