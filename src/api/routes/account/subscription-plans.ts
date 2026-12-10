import type { RouteHandler } from '../../http';
import { countryCodeFromInput, konektagFrappeSite, KonektagSiteError, konektagSiteErrorStatus, routeKonektagFlow } from '../../../application/shared/konektag-site.ts';
import pool from '../../../infrastructure/database/pool.ts';
import type { Filter } from '../../../application/marketplace-transactions/frappe-site.ts';

const headers = { 'Cache-Control': 'no-store' };
const fields = ['name', 'plan_name', 'currency', 'price_determination', 'cost', 'billing_interval', 'billing_interval_count'];
const pageSize = 100;
const optionCodes = ['REST-USER', 'REST-SITE', 'REST-WEB', 'REST-SOCIAL', 'REST-SPOT', 'REST-MATERIEL', 'REST-INTEGRATION'];

export const GET: RouteHandler = async ({ locals }) => {
  if (!locals.user?.id) return Response.json({ error: 'UNAUTHORIZED' }, { status: 401, headers });

  try {
    const { rows: [profile] } = await pool.query(
      'SELECT country FROM konektag.users WHERE id = $1',
      [locals.user.id],
    );
    const country = countryCodeFromInput(profile?.country);
    if (!country) return Response.json({ error: 'RESIDENCE_COUNTRY_INVALID' }, { status: 422, headers });

    const route = await routeKonektagFlow('subscription-plans', country);
    const site = konektagFrappeSite(route);
    const plans = [];
    let lastName: string | undefined;
    while (true) {
      const filters: Filter[] = lastName === undefined ? [] : [['name', '>', lastName]];
      const page = await site.list('Subscription Plan', filters, fields, pageSize, 'name asc');
      plans.push(...page);
      if (page.length < pageSize) break;
      const nextName = page.at(-1)?.name;
      if (typeof nextName !== 'string' || nextName === lastName) throw new Error('Invalid plan pagination');
      lastName = nextName;
    }

    const [{ rows: purchases }, items, lists] = await Promise.all([
      pool.query(`
        SELECT DISTINCT COALESCE(l.collection_source->>'customer', d.payload->>'saasCustomer') AS customer
        FROM konektag.link_pay_network_links l
        JOIN konektag.link_pay_network_transactions t ON t.checkout_intent_id = l.checkout_intent_id
        JOIN konektag.k_operations k ON k.id = t.k_operation_id AND k.status = 'completed'
        LEFT JOIN konektag.link_pay_site_webhooks d ON d.transaction_id = t.id
          AND d.target_site = l.issuer_site AND d.payload @> '{"saasFulfilled":true}'::jsonb
        WHERE l.issuer_site = $1 AND l.collection_source_type = 'saas_purchase'
          AND t.payer_user_id = $2 AND l.collection_source->>'accountId' = $2::text
      `, [site.key, locals.user.id]),
      site.list('Item', [['item_code', 'in', optionCodes], ['disabled', '=', 0], ['is_sales_item', '=', 1]],
        ['item_code', 'item_name', 'description', 'stock_uom'], optionCodes.length),
      site.list('Price List', [['name', '=', 'Standard Selling'], ['enabled', '=', 1], ['selling', '=', 1]],
        ['name', 'currency'], 1),
    ]);
    const customers = purchases.map(row => row.customer).filter(Boolean);
    const subscriptions = customers.length === 0 ? [] : await site.list('Subscription', [
      ['party_type', '=', 'Customer'], ['party', 'in', customers], ['k360_access_mode', '=', 'Prepaid'],
    ], ['name', 'party', 'status', 'start_date', 'end_date', 'current_invoice_end'], 100, 'start_date desc');
    const currency = lists[0]?.currency;
    const prices = currency ? await site.list('Item Price', [
      ['item_code', 'in', optionCodes], ['price_list', '=', 'Standard Selling'], ['currency', '=', currency],
    ], ['item_code', 'price_list_rate', 'uom', 'customer', 'valid_from', 'valid_upto'], 100) : [];
    const today = new Intl.DateTimeFormat('sv-SE', {
      timeZone: route.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
    const options = items.map(item => {
      const current = prices.filter(price => price.item_code === item.item_code && !price.customer
        && price.uom === item.stock_uom && (!price.valid_from || price.valid_from <= today)
        && (!price.valid_upto || price.valid_upto >= today));
      const amount = current.length === 1 ? Number(current[0].price_list_rate) : NaN;
      const pricing = item.item_code === 'REST-SOCIAL' ? 'cpm'
        : Number.isFinite(amount) && amount > 0 ? 'fixed' : 'quote';
      return { code: item.item_code, label: item.item_name, pricing,
        amount: pricing === 'fixed' ? amount : null, currency };
    });
    return Response.json({ country: route.paymentCountry, plans, subscriptions, options }, { headers });
  } catch (error) {
    if (error instanceof KonektagSiteError) {
      return Response.json({ error: error.code }, { status: konektagSiteErrorStatus(error), headers });
    }
    console.error('[account/subscription-plans]', error instanceof Error ? error.name : 'UnknownError');
    return Response.json({ error: 'SUBSCRIPTION_PLANS_UNAVAILABLE' }, { status: 503, headers });
  }
};
