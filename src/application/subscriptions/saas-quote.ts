/**
 * Public SaaS catalogue and tax-inclusive quote of the Konektag network (KON-147).
 *
 * Amounts, taxes and rounding come only from ERPNext through the versioned contract
 * `konektag_360.saas.quote.v1` (startpointcorporate/konektag_360#46). The browser never
 * supplies a price; this module never computes a tax. Nothing here writes to PostgreSQL
 * or ERPNext: the quote is read-only on both sides.
 */
import { FrappeSiteError, type FrappeSite } from '../marketplace-transactions/frappe-site.ts';
import { isKonektagCountry, routeKonektagFlow, type KonektagCountry, type KonektagSiteRoute } from '../shared/konektag-site.ts';
import { majorToMinor, minorDigits } from '../services/pay/money-unit.ts';

export const SAAS_QUOTE_VERSION = 'konektag_360.saas.quote.v1';

/** Options the network sells to the public; ERPNext decides whether each one is priced. */
export const saasOptionCodes = ['REST-USER', 'REST-SITE', 'REST-WEB', 'REST-SOCIAL', 'REST-SPOT', 'REST-MATERIEL', 'REST-INTEGRATION'] as const;
export type SaasOptionCode = typeof saasOptionCodes[number];
/** Usage-priced (CPM) options are never sold at a fixed quoted price. */
const usagePricedOptions: readonly string[] = ['REST-SOCIAL'];
export const saasOptionQuantity = { min: 1, max: 1000 } as const;

/** ERPNext Country names of the billing countries served by the network. */
export const saasBillingCountryNames: Record<KonektagCountry, string> = { FR: 'France', CG: 'Congo', LB: 'Lebanon' };

export type SaasQuoteErrorCode =
  | 'SAAS_QUOTE_INVALID'
  | 'SAAS_QUOTE_UNAVAILABLE'
  | 'SAAS_QUOTE_SERVICE_UNAVAILABLE'
  | 'SAAS_BILLING_COUNTRY_UNSUPPORTED'
  | 'SUBSCRIPTION_NETWORK_BILLING_UNAVAILABLE';

/** Unavailability reasons of the ERPNext contract that may be shown to the visitor. */
const unavailableReasons = [
  'SAAS_QUOTE_COMPANY_UNAVAILABLE', 'SAAS_QUOTE_PLAN_UNAVAILABLE', 'SAAS_QUOTE_PRICE_LIST_UNAVAILABLE',
  'SAAS_QUOTE_OPTION_UNAVAILABLE', 'SAAS_QUOTE_OPTION_PRICE_UNAVAILABLE',
  'SAAS_QUOTE_TAX_UNFREEZABLE', 'SAAS_QUOTE_WRITE_REFUSED',
] as const;
const invalidReasons = ['SAAS_QUOTE_INPUT_INVALID', 'SAAS_QUOTE_BILLING_INVALID'] as const;
export type SaasQuoteReason = typeof unavailableReasons[number] | typeof invalidReasons[number];

export class SaasQuoteError extends Error {
  constructor(readonly code: SaasQuoteErrorCode, readonly status: 409 | 422 | 503, readonly reason?: SaasQuoteReason) {
    super(code);
    this.name = 'SaasQuoteError';
  }
  body() { return { error: this.code, ...(this.reason ? { reason: this.reason } : {}) }; }
}

export type SaasSelection = { plan: string; options: { code: string; quantity: number }[] };

export type SaasQuoteLine = {
  kind: 'plan' | 'option'; itemCode: string; itemName: string; quantity: number;
  unitRate: string; netUnitRate: string; netAmount: string;
};

/** Full ERPNext quote, kept server-side. `settlement` must never reach the browser. */
export type SaasQuote = {
  version: typeof SAAS_QUOTE_VERSION; company: string; currency: string; plan: string;
  billing: { country: string; city: string };
  lines: SaasQuoteLine[]; netTotal: string; taxTotal: string; grandTotal: string;
  taxes: { description: string; amount: string }[];
  settlement: { taxes: Record<string, unknown>[] };
  fingerprint: string; grandTotalMinor: number;
};

const DECIMAL = /^[0-9]+(?:\.[0-9]+)?$/;
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const isDecimal = (value: unknown): value is string => typeof value === 'string' && DECIMAL.test(value);
const record = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Sorted, deduplicated selection: identical selections always produce identical ERPNext calls. */
export function normalizeSelection(selection: SaasSelection): SaasSelection {
  const codes = new Set<string>();
  for (const option of selection.options) {
    if (codes.has(option.code)) throw new SaasQuoteError('SAAS_QUOTE_INVALID', 422, 'SAAS_QUOTE_INPUT_INVALID');
    codes.add(option.code);
  }
  const options = [...selection.options].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
    .map(option => ({ code: option.code, quantity: option.quantity }));
  return { plan: selection.plan.trim(), options };
}

/**
 * Routes an anonymous billing country. The country must be served by its own network site,
 * exactly like the authenticated checkout, which bills the company in the network country.
 */
export async function routeSaasBillingCountry(flow: string, input: string): Promise<KonektagSiteRoute & { paymentCountry: KonektagCountry }> {
  const country = input.trim().toUpperCase();
  const route = await routeKonektagFlow(flow, country);
  if (!isKonektagCountry(country) || route.paymentCountry !== country)
    throw new SaasQuoteError('SAAS_BILLING_COUNTRY_UNSUPPORTED', 422);
  return route;
}

/** The single ERPNext Company of the network site; its default currency is the quote currency. */
export async function networkCompany(site: FrappeSite): Promise<string> {
  const companies = await site.list('Company', [], ['name'], 2);
  const company = companies[0]?.name;
  if (companies.length !== 1 || !isText(company))
    throw new SaasQuoteError('SUBSCRIPTION_NETWORK_BILLING_UNAVAILABLE', 503);
  return company;
}

function mapFrappeError(error: unknown): never {
  if (error instanceof SaasQuoteError) throw error;
  if (error instanceof FrappeSiteError && error.code === 'SITE_REJECTED') {
    const code = /SAAS_QUOTE_[A-Z_]+/.exec(error.serverMessage ?? '')?.[0];
    if ((invalidReasons as readonly string[]).includes(code ?? ''))
      throw new SaasQuoteError('SAAS_QUOTE_INVALID', 422, code as SaasQuoteReason);
    if ((unavailableReasons as readonly string[]).includes(code ?? ''))
      throw new SaasQuoteError('SAAS_QUOTE_UNAVAILABLE', 409, code as SaasQuoteReason);
  }
  throw new SaasQuoteError('SAAS_QUOTE_SERVICE_UNAVAILABLE', 503);
}

/** Calls ERPNext and checks that the answer is exactly the quote of the requested selection. */
export async function quoteSaas(site: FrappeSite, input: {
  company: string; country: KonektagCountry; city: string; selection: SaasSelection;
}): Promise<SaasQuote> {
  const selection = normalizeSelection(input.selection);
  const billing = { country: saasBillingCountryNames[input.country], city: input.city.trim() };
  let raw: any;
  try {
    raw = await site.call(SAAS_QUOTE_VERSION, {
      company: input.company, billing_country: billing.country, billing_city: billing.city, plan: selection.plan,
      lines: selection.options.map(option => ({ item_code: option.code, quantity: option.quantity })),
    });
  } catch (error) { mapFrappeError(error); }

  const invalid = () => new SaasQuoteError('SAAS_QUOTE_SERVICE_UNAVAILABLE', 503);
  if (!record(raw) || raw.version !== SAAS_QUOTE_VERSION || raw.company !== input.company
    || raw.plan !== selection.plan || !record(raw.billing) || raw.billing.country !== billing.country
    || raw.billing.city !== billing.city || typeof raw.currency !== 'string' || !/^[A-Z]{3}$/.test(raw.currency)
    || typeof raw.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(raw.fingerprint)
    || ![raw.netTotal, raw.taxTotal, raw.grandTotal].every(isDecimal)
    || !Array.isArray(raw.lines) || raw.lines.length !== selection.options.length + 1
    || !Array.isArray(raw.taxes) || !record(raw.settlement) || !Array.isArray(raw.settlement.taxes)) throw invalid();
  const expected = [{ kind: 'plan', quantity: 1 }, ...selection.options.map(option => ({ kind: 'option', itemCode: option.code, quantity: option.quantity }))];
  const lines: SaasQuoteLine[] = raw.lines.map((line: unknown, index: number) => {
    const want = expected[index];
    if (!record(line) || line.kind !== want.kind || line.quantity !== want.quantity
      || !isText(line.itemCode) || ('itemCode' in want && line.itemCode !== want.itemCode)
      || typeof line.itemName !== 'string' || ![line.unitRate, line.netUnitRate, line.netAmount].every(isDecimal)) throw invalid();
    return { kind: line.kind, itemCode: line.itemCode, itemName: line.itemName, quantity: line.quantity,
      unitRate: line.unitRate, netUnitRate: line.netUnitRate, netAmount: line.netAmount };
  });
  const taxes = raw.taxes.map((tax: unknown) => {
    if (!record(tax) || typeof tax.description !== 'string' || !isDecimal(tax.amount)) throw invalid();
    return { description: tax.description, amount: tax.amount };
  });
  if (raw.settlement.taxes.some((tax: unknown) => !record(tax) || tax.charge_type !== 'Actual')) throw invalid();
  let grandTotalMinor: number;
  try {
    minorDigits(raw.currency);
    grandTotalMinor = majorToMinor(raw.grandTotal, raw.currency);
  } catch { throw invalid(); }
  return {
    version: SAAS_QUOTE_VERSION, company: raw.company, currency: raw.currency, plan: raw.plan, billing,
    lines, netTotal: raw.netTotal, taxTotal: raw.taxTotal, grandTotal: raw.grandTotal, taxes,
    settlement: { taxes: raw.settlement.taxes }, fingerprint: raw.fingerprint, grandTotalMinor,
  };
}

/** Public projection: currency, lines, net, taxes (label + amount), total and fingerprint only. */
export function publicSaasQuote(quote: SaasQuote, country: KonektagCountry) {
  return {
    version: quote.version, country, currency: quote.currency, plan: quote.plan,
    lines: quote.lines.map(line => ({ kind: line.kind, code: line.itemCode, label: line.itemName, quantity: line.quantity,
      unitAmount: line.netUnitRate, netAmount: line.netAmount })),
    netTotal: quote.netTotal, taxTotal: quote.taxTotal, grandTotal: quote.grandTotal,
    taxes: quote.taxes.map(tax => ({ label: tax.description, amount: tax.amount })),
    fingerprint: quote.fingerprint,
  };
}
export type PublicSaasQuote = ReturnType<typeof publicSaasQuote>;

const planFields = ['name', 'plan_name', 'item', 'currency', 'price_determination', 'cost', 'billing_interval', 'billing_interval_count'];

/** Read-only catalogue: billable monthly plans and the public options with their availability. */
export async function saasCatalog(site: FrappeSite, timeZone: string) {
  const company = await networkCompany(site);
  const currency = (await site.get('Company', company))?.default_currency;
  if (!isText(currency)) throw new SaasQuoteError('SUBSCRIPTION_NETWORK_BILLING_UNAVAILABLE', 503);
  const plans: any[] = [];
  for (let last: string | undefined; ;) {
    const page = await site.list('Subscription Plan', last === undefined ? [] : [['name', '>', last]], planFields, 100, 'name asc');
    plans.push(...page);
    if (page.length < 100) break;
    const next = page.at(-1)?.name;
    if (!isText(next) || next === last) throw new Error('Invalid plan pagination');
    last = next;
  }
  const [items, lists] = await Promise.all([
    site.list('Item', [['item_code', 'in', [...saasOptionCodes]], ['disabled', '=', 0], ['is_sales_item', '=', 1]],
      ['item_code', 'item_name', 'stock_uom'], saasOptionCodes.length),
    site.list('Price List', [['name', '=', 'Standard Selling'], ['enabled', '=', 1], ['selling', '=', 1], ['currency', '=', currency]],
      ['name'], 1),
  ]);
  const prices = lists.length === 1 ? await site.list('Item Price', [
    ['item_code', 'in', [...saasOptionCodes]], ['price_list', '=', 'Standard Selling'], ['currency', '=', currency],
  ], ['item_code', 'price_list_rate', 'uom', 'customer', 'valid_from', 'valid_upto'], 100) : [];
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const options = saasOptionCodes.map(code => {
    const item = items.find(row => row.item_code === code);
    const current = item ? prices.filter(price => price.item_code === code && !price.customer && price.uom === item.stock_uom
      && (!price.valid_from || price.valid_from <= today) && (!price.valid_upto || price.valid_upto >= today)) : [];
    const available = !!item && !usagePricedOptions.includes(code) && current.length === 1 && Number(current[0].price_list_rate) > 0;
    return { code, label: item?.item_name || code, available, quantity: { ...saasOptionQuantity } };
  });
  return {
    currency,
    plans: plans.filter(plan => isText(plan.name) && isText(plan.item) && plan.price_determination === 'Fixed Rate'
      && plan.billing_interval === 'Month' && Number(plan.billing_interval_count) === 1 && Number(plan.cost) > 0
      && plan.currency === currency).map(plan => ({ id: plan.name as string, label: (plan.plan_name || plan.name) as string })),
    options,
  };
}
