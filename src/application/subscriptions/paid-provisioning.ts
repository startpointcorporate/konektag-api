import type { FrappeSite } from '../marketplace-transactions/frappe-site.ts';

export interface PaidInvoice {
  transactionId: string;
  operationId: string;
  invoice: string;
  invoiceCompany: string;
  linkId: string;
  paidAt: string;
  currency: string;
}

/** Runs under the delivery transaction lock after the signed beneficiary acknowledged payment. */
export async function provisionPaidSubscription(
  site: FrappeSite,
  event: PaidInvoice,
  beneficiaryState: string,
  settledEntry?: { paymentEntry: string },
) {
  const invoice = await site.get('Sales Invoice', event.invoice);
  if (!/^KONEKTAG-SAAS-[a-f0-9]{64}$/.test(invoice?.po_no ?? '')) return;
  if (beneficiaryState !== 'Paid') throw new Error('SAAS_PAYMENT_NOT_RECONCILED');
  if (invoice.name !== event.invoice || invoice.company !== event.invoiceCompany
    || invoice.currency !== event.currency || invoice.docstatus !== 1 || Number(invoice.outstanding_amount) !== 0
    || !invoice.customer) {
    throw new Error('SAAS_PAYMENT_INVOICE_NOT_SETTLED');
  }
  const planName = /^Konektag SaaS — (.+)$/.exec(invoice.remarks ?? '')?.[1];
  if (!planName || planName.includes(' → ')) return; // A plan change does not provision another site.

  if (settledEntry) {
    const entries = await site.list('Payment Entry', [
      ['reference_no', '=', settledEntry.paymentEntry], ['party', '=', invoice.customer], ['docstatus', '=', 1],
    ], ['name'], 2);
    if (entries.length !== 1) throw new Error('SAAS_PAYMENT_ENTRY_NOT_CONFIRMED');
  } else {
    const payments = await site.list('Payment Request', [
      ['reference_doctype', '=', 'Sales Invoice'], ['reference_name', '=', invoice.name],
      ['k360_api_link_id', '=', event.linkId], ['k360_api_operation_id', '=', event.operationId],
      ['k360_link_pay_state', '=', 'Paid'],
    ], ['name'], 2);
    if (payments.length !== 1) throw new Error('SAAS_PAYMENT_REQUEST_NOT_CONFIRMED');
  }
  const plan = await site.get('Subscription Plan', planName);
  if (plan?.name !== planName || plan.currency !== invoice.currency
    || invoice.items?.length !== 1 || invoice.items[0].item_code !== plan.item) {
    throw new Error('SAAS_PAID_PLAN_MISMATCH');
  }
  const subscriptions = await site.list('Subscription', [['k360_access_invoice', '=', invoice.name]], ['name'], 2);
  if (subscriptions.length > 1) throw new Error('SAAS_PAID_SUBSCRIPTION_AMBIGUOUS');
  const subscription = subscriptions.length === 1
    ? await site.get('Subscription', subscriptions[0].name)
    : await site.insert('Subscription', {
      party_type: 'Customer', party: invoice.customer, company: invoice.company,
      k360_access_mode: 'Prepaid', k360_access_invoice: invoice.name,
      start_date: invoice.posting_date, plans: [{ plan: planName, qty: 1 }],
    });
  if (!subscription?.name || subscription.party_type !== 'Customer' || subscription.party !== invoice.customer
    || subscription.k360_access_mode !== 'Prepaid' || subscription.k360_access_invoice !== invoice.name
    || subscription.plans?.[0]?.plan !== planName) throw new Error('SAAS_PAID_SUBSCRIPTION_MISMATCH');

  // Recover the existing local request if its creation succeeded before the API response was lost.
  const requests = await site.list('Merchant Request', [
    ['k360_it_context', 'like', '%' + subscription.name + '%'],
  ], ['name', 'k360_it_context']);
  const existing = requests.find(row => {
    try {
      const context = typeof row.k360_it_context === 'string' ? JSON.parse(row.k360_it_context) : row.k360_it_context;
      return context?.customer === invoice.customer && context.subscription === subscription.name;
    } catch { return false; }
  });
  if (existing) return;
  const customer = await site.get('Customer', invoice.customer);
  if (customer?.name !== invoice.customer || !customer.industry) throw new Error('SAAS_IT_CUSTOMER_INVALID');
  await site.call('konektag_360.ticketing.it.create', {
    customer: customer.name, activity: customer.industry,
    description: 'Souscription SaaS payée — ' + invoice.name,
  });
}

