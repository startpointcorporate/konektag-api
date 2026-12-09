import { z } from 'zod';
import type { RouteHandler } from '../../http';
import { countryCodeFromInput, konektagFrappeSite, KonektagSiteError, konektagSiteErrorStatus, routeKonektagFlow } from '../../../application/shared/konektag-site.ts';
import { LinkPaySiteError, loadLinkPaySites } from '../../../application/link-pay/frappe-site-routing.ts';
import { createSubscriptionCheckout, SubscriptionInvoiceError } from '../../../application/subscriptions/invoice-checkout.ts';
import { SubscriptionCustomerError } from '../../../application/subscriptions/customer.ts';
import pool from '../../../infrastructure/database/pool.ts';

const body = z.object({
  purchaseId: z.string().uuid(),
  planName: z.string().trim().min(1).max(140),
  companyDetails: z.object({
    name: z.string().trim().min(1).max(140),
    industry: z.string().trim().regex(/^(restaurants?|transport|transportation|commerce|commerciale?|retail( & wholesale)?|service|manufacturing|services et industries)$/i),
    email: z.string().trim().email().max(140),
    address: z.object({
      line1: z.string().trim().min(1).max(140),
      city: z.string().trim().min(1).max(140),
      country: z.string().trim().min(1).max(140),
    }).strict(),
    siteAlias: z.string().trim().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/).optional(),
  }).strict(),
}).strict();
const json = (value: unknown, status: number) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

export const POST: RouteHandler = async ({ locals, request }) => {
  const account = locals.user?.id;
  if (!account) return json({ error: 'UNAUTHORIZED' }, 401);
  const validated = body.safeParse(await request.json().catch(() => null));
  if (!validated.success) return json({ error: 'SUBSCRIPTION_CHECKOUT_INVALID' }, 400);
  const input = validated.data;

  try {
    const { rows: [profile] } = await pool.query('SELECT country FROM konektag.users WHERE id = $1 AND deleted_at IS NULL', [account]);
    const country = countryCodeFromInput(profile?.country);
    if (!country) return json({ error: 'RESIDENCE_COUNTRY_INVALID' }, 422);
    const route = await routeKonektagFlow('subscription-checkout', country);
    if (countryCodeFromInput(input.companyDetails.address.country) !== route.paymentCountry) {
      return json({ error: 'COMPANY_COUNTRY_NETWORK_MISMATCH' }, 422);
    }
    const { rows: companies } = await pool.query(
      `SELECT frappe_company FROM konektag.legal_entities
       WHERE country_code=$1 AND status='APPROVED' AND deleted_at IS NULL AND frappe_company IS NOT NULL`,
      [route.paymentCountry],
    );
    const linkPayConfig = loadLinkPaySites()[route.site];
    if (companies.length !== 1 || !linkPayConfig) return json({ error: 'SUBSCRIPTION_NETWORK_BILLING_UNAVAILABLE' }, 503);
    const site = konektagFrappeSite(route);
    const checkout = await createSubscriptionCheckout({ key: site.key, config: linkPayConfig }, site, {
      purchaseId: JSON.stringify([account, input.purchaseId]),
      company: companies[0].frappe_company,
      planName: input.planName,
      companyDetails: input.companyDetails,
    });
    return json(checkout, 201);
  } catch (error) {
    if (error instanceof KonektagSiteError) return json({ error: error.code }, konektagSiteErrorStatus(error));
    if (error instanceof LinkPaySiteError) return json({ error: error.code }, error.status);
    if (error instanceof SubscriptionCustomerError || error instanceof SubscriptionInvoiceError) {
      return json({ error: error.message }, 422);
    }
    console.error('[account/subscription-checkout]', error instanceof Error ? error.name : 'UnknownError');
    return json({ error: 'SUBSCRIPTION_CHECKOUT_UNAVAILABLE' }, 503);
  }
};
