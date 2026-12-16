import { z } from 'zod';
import type { RouteHandler } from '../../http';
import { countryCodeFromInput, konektagFrappeSite, KonektagSiteError, konektagSiteErrorStatus, routeKonektagFlow } from '../../../application/shared/konektag-site.ts';
import { networkCompany, SaasTrialError, startSaasTrial } from '../../../application/subscriptions/saas-trial.ts';
import pool from '../../../infrastructure/database/pool.ts';

const billingCountryNames = { FR: 'France', CG: 'Congo', LB: 'Lebanon' } as const;
const body = z.object({
  /** Client operation id; a repeat with any id returns the same trial. */
  purchaseId: z.string().uuid(),
  planName: z.string().trim().min(1).max(140),
  locale: z.enum(['fr', 'en']),
  companyDetails: z.object({
    name: z.string().trim().min(1).max(140),
    industry: z.string().trim().regex(/^(restaurants?|transport|transportation|commerce|commerciale?|retail( & wholesale)?|service|manufacturing|services et industries)$/i),
    email: z.string().trim().email().max(140),
    address: z.object({
      line1: z.string().trim().min(1).max(140),
      city: z.string().trim().min(1).max(140),
      country: z.string().trim().min(1).max(140),
    }).strict(),
    siteAlias: z.string().trim().toLowerCase().min(1).max(63),
  }).strict().optional(),
}).strict();
const json = (value: unknown, status: number) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

/** KON-147: requests a trial site through IT. No payment, no Link Pay link. */
export const POST: RouteHandler = async ({ locals, request }) => {
  const account = locals.user?.id;
  if (!account) return json({ error: 'UNAUTHORIZED' }, 401);
  const validated = body.safeParse(await request.json().catch(() => null));
  if (!validated.success) return json({ error: 'SUBSCRIPTION_TRIAL_INVALID' }, 400);
  const data = validated.data;
  try {
    const { rows: [profile] } = await pool.query(
      'SELECT country FROM konektag.users WHERE id=$1 AND deleted_at IS NULL', [account]);
    const country = countryCodeFromInput(profile?.country);
    if (!country) return json({ error: 'RESIDENCE_COUNTRY_INVALID' }, 422);
    const route = await routeKonektagFlow('subscription-trial', country);
    if (data.companyDetails && countryCodeFromInput(data.companyDetails.address.country) !== route.paymentCountry)
      return json({ error: 'COMPANY_COUNTRY_NETWORK_MISMATCH' }, 422);
    const email = (locals.user as { email?: string }).email;
    if (data.companyDetails && (!email || data.companyDetails.email.toLowerCase() !== email.toLowerCase()))
      return json({ error: 'SAAS_COMPANY_DETAILS_INVALID' }, 422);
    const site = konektagFrappeSite(route);
    const enabled = (process.env.SAAS_TRIAL_NETWORKS ?? '').split(',').map(key => key.trim());
    if (!enabled.includes(site.key)) return json({ error: 'SAAS_TRIAL_UNAVAILABLE' }, 503);
    const company = await networkCompany(site);
    const result = await startSaasTrial(site, {
      accountId: account, email: email ?? null,
      planName: data.planName, locale: data.locale, company, operationId: data.purchaseId, timeZone: route.timezone,
      companyDetails: data.companyDetails && { ...data.companyDetails,
        address: { ...data.companyDetails.address, country: billingCountryNames[route.paymentCountry] } },
    });
    return json(result, result.pendingTrial ? 202 : 200);
  } catch (error) {
    if (error instanceof SaasTrialError) return json(error.body(), error.status);
    if (error instanceof KonektagSiteError) return json({ error: error.code }, konektagSiteErrorStatus(error));
    console.error('[account/subscription-trial]', error instanceof Error ? error.message : 'UnknownError');
    return json({ error: 'SUBSCRIPTION_TRIAL_UNAVAILABLE' }, 503);
  }
};
