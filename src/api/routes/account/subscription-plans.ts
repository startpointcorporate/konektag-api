import type { RouteHandler } from '../../http';
import { countryCodeFromInput, konektagFrappeSite, KonektagSiteError, konektagSiteErrorStatus, routeKonektagFlow } from '../../../application/shared/konektag-site.ts';
import pool from '../../../infrastructure/database/pool.ts';
import type { Filter } from '../../../application/marketplace-transactions/frappe-site.ts';

const headers = { 'Cache-Control': 'no-store' };
const fields = ['name', 'plan_name', 'currency', 'price_determination', 'cost', 'billing_interval', 'billing_interval_count'];
const pageSize = 100;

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

    return Response.json({ country: route.paymentCountry, plans }, { headers });
  } catch (error) {
    if (error instanceof KonektagSiteError) {
      return Response.json({ error: error.code }, { status: konektagSiteErrorStatus(error), headers });
    }
    console.error('[account/subscription-plans]', error instanceof Error ? error.name : 'UnknownError');
    return Response.json({ error: 'SUBSCRIPTION_PLANS_UNAVAILABLE' }, { status: 503, headers });
  }
};
