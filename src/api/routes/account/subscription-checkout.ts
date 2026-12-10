import { z } from 'zod';
import type { RouteHandler } from '../../http';
import { countryCodeFromInput, konektagFrappeSite, KonektagSiteError, konektagSiteErrorStatus, routeKonektagFlow } from '../../../application/shared/konektag-site.ts';
import { LinkPaySiteError } from '../../../application/link-pay/frappe-site-routing.ts';
import { beginSaasPayment, beginExistingSaasPayment } from '../../../application/subscriptions/saas-payment.ts';
import pool from '../../../infrastructure/database/pool.ts';

const common = {
  purchaseId: z.string().uuid(),
  paymentMethod: z.literal('link_pay'),
  locale: z.enum(['fr', 'en']),
};
const initial = z.object({
  ...common,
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
const renew = z.object({ ...common, action: z.literal('renew'), subscription: z.string().trim().min(1).max(140) }).strict();
const option = z.object({ ...common, action: z.literal('option'), subscription: z.string().trim().min(1).max(140),
  itemCode: z.enum(['REST-USER', 'REST-SITE', 'REST-WEB']), quantity: z.number().int().min(1).max(1000) }).strict();
const body = z.union([initial, renew, option]);
const json = (value: unknown, status: number) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

export const POST: RouteHandler = async ({ locals, request }) => {
  const account = locals.user?.id;
  if (!account) return json({ error: 'UNAUTHORIZED' }, 401);
  const validated = body.safeParse(await request.json().catch(() => null));
  if (!validated.success) return json({ error: 'SUBSCRIPTION_CHECKOUT_INVALID' }, 400);
  try {
    const { rows: [profile] } = await pool.query(
      'SELECT country FROM konektag.users WHERE id=$1 AND deleted_at IS NULL', [account]);
    const country = countryCodeFromInput(profile?.country);
    if (!country) return json({ error: 'RESIDENCE_COUNTRY_INVALID' }, 422);
    const route = await routeKonektagFlow('subscription-checkout', country);
    if ('companyDetails' in validated.data && countryCodeFromInput(validated.data.companyDetails.address.country) !== route.paymentCountry)
      return json({ error: 'COMPANY_COUNTRY_NETWORK_MISMATCH' }, 422);
    const { rows: companies } = await pool.query(
      `SELECT frappe_company FROM konektag.legal_entities
       WHERE country_code=$1 AND status='APPROVED' AND deleted_at IS NULL AND frappe_company IS NOT NULL`,
      [route.paymentCountry]);
    if (companies.length !== 1) return json({ error: 'SUBSCRIPTION_NETWORK_BILLING_UNAVAILABLE' }, 503);
    const site = konektagFrappeSite(route);
    const input = { accountId: account, company: companies[0].frappe_company };
    const data = validated.data;
    const link = 'action' in data
      ? await beginExistingSaasPayment(site, { ...data, ...input, timeZone: route.timezone })
      : await beginSaasPayment(site, { ...data, ...input });
    return json(link, 201);
  } catch (error) {
    if (error instanceof KonektagSiteError) return json({ error: error.code }, konektagSiteErrorStatus(error));
    if (error instanceof LinkPaySiteError) return json({ error: error.code }, error.status);
    console.error('[account/subscription-checkout]', error instanceof Error ? error.message : 'UnknownError');
    return json({ error: 'SUBSCRIPTION_CHECKOUT_UNAVAILABLE' }, 503);
  }
};
