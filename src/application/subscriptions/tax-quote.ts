import type { FrappeSite } from '../marketplace-transactions/frappe-site.ts';
import { LinkPaySiteError } from '../link-pay/frappe-site-routing.ts';
import { majorToMinor, minorDecimal } from '../services/pay/money-unit.ts';
import type { SaasPurchaseSource } from '../link-pay/network-link-service.ts';

export type SubscriptionQuote = {
  planName: string;
} & ({ subscription: string; periodEnd: string } | { customerName: string; siteAlias?: string });

export async function quoteTotal(site: FrappeSite, input: {
  company: string; currency: string; itemCode: string; quantity: number; unitMinor: number; customer?: string;
  contract?: SubscriptionQuote;
  billing?: { city: string; country: string };
}): Promise<NonNullable<SaasPurchaseSource['taxQuote']>> {
  const quote = await site.call('konektag_360.link_pay.saas_quote.total', {
    company: input.company, currency: input.currency, item_code: input.itemCode,
    quantity: input.quantity, unit_rate: minorDecimal(input.unitMinor, input.currency),
    ...(input.contract ? {
      plan_name: input.contract.planName,
      ...('subscription' in input.contract
        ? { subscription_name: input.contract.subscription, expected_end: input.contract.periodEnd }
        : { customer_name: input.contract.customerName, site_alias: input.contract.siteAlias }),
    } : {}),
    ...(input.customer ? { customer: input.customer }
      : { billing_city: input.billing?.city, billing_country: input.billing?.country }),
  });
  if (quote?.currency !== input.currency || (input.contract && quote.prepaidPlan !== input.contract.planName)
    || typeof quote.netUnitRate !== 'string'
    || !/^[0-9]+(?:\.[0-9]+)?$/.test(quote.netUnitRate) || !Array.isArray(quote.taxes)
    || quote.taxes.some((row: unknown) => !row || typeof row !== 'object' || Array.isArray(row))
    || !(quote.taxTemplate === null || typeof quote.taxTemplate === 'string')
    || !(quote.itemTaxTemplate === null || typeof quote.itemTaxTemplate === 'string')) {
    throw new LinkPaySiteError('SAAS_ERP_TAX_QUOTE_INVALID', 503);
  }
  return {
    totalMinor: majorToMinor(String(quote.grandTotal), input.currency),
    netUnitRate: quote.netUnitRate,
    taxTemplate: quote.taxTemplate, taxes: quote.taxes, itemTaxTemplate: quote.itemTaxTemplate,
  };
}

