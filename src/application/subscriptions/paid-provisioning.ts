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

type FrozenInvoice = { netRate: string; total: string };

export async function applyPaidSubscription(site: FrappeSite, input: {
  invoiceName: string; planName: string; operationId: string; subscription?: string; expectedEnd?: string; frozen?: FrozenInvoice; linkId?: string;
}): Promise<{ subscription: string; state: string }> {
  const result = await site.call('konektag_360.lifecycle.saas.apply', {
    invoice_name: input.invoiceName, plan_name: input.planName, operation: input.operationId,
    ...(input.linkId ? { link_id: input.linkId } : {}),
    ...(input.frozen ? { frozen_net_rate: input.frozen.netRate, frozen_total: input.frozen.total } : {}),
    ...(input.subscription ? { subscription_name: input.subscription, expected_end: input.expectedEnd } : {}),
  });
  if (typeof result?.subscription !== 'string' || typeof result.state !== 'string'
    || (input.subscription && result.subscription !== input.subscription))
    throw new Error('SAAS_PREPAID_RIGHT_INVALID');
  return result;
}

/** Runs under the delivery transaction lock after the signed beneficiary acknowledged payment. */
export async function provisionPaidSubscription(
  site: FrappeSite,
  event: PaidInvoice,
  beneficiaryState: string,
  settledEntry?: { paymentEntry: string; frozen?: FrozenInvoice; convertsTrial?: string },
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
  const access = await applyPaidSubscription(site, {
    invoiceName: invoice.name, planName, operationId: event.operationId, frozen: settledEntry?.frozen,
    linkId: settledEntry ? undefined : event.linkId,
  });
  // Conversion reuses the already provisioned environment.
  if (access.state !== 'active' && access.state !== 'scheduled') throw new Error('SAAS_PREPAID_RIGHT_NOT_ACTIVE');
  if (settledEntry?.convertsTrial) return;
  const request = await site.call('konektag_360.lifecycle.saas.request_it', {
    invoice_name: invoice.name, subscription_name: access.subscription,
  });
  if (typeof request !== 'string' || !request) throw new Error('SAAS_IT_REQUEST_INVALID');
}
