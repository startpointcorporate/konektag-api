import type { RouteHandler } from '../../http';
import { countryCodeFromInput, konektagFrappeSite, KonektagSiteError, konektagSiteErrorStatus, routeKonektagFlow } from '../../../application/shared/konektag-site.ts';
import { SaasTrialError, saasAccountOverview } from '../../../application/subscriptions/saas-trial.ts';
import pool from '../../../infrastructure/database/pool.ts';

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

/** KON-147: Mon abonnement and Mon environnement, read from the account's network only. */
export const GET: RouteHandler = async ({ locals }) => {
  const account = locals.user?.id;
  if (!account) return json({ error: 'UNAUTHORIZED' }, 401);
  try {
    const { rows: [profile] } = await pool.query(
      'SELECT country FROM konektag.users WHERE id=$1 AND deleted_at IS NULL', [account]);
    const country = countryCodeFromInput(profile?.country);
    if (!country) return json({ error: 'RESIDENCE_COUNTRY_INVALID' }, 422);
    const route = await routeKonektagFlow('saas-subscriptions', country);
    const overview = await saasAccountOverview(konektagFrappeSite(route), {
      accountId: account, email: (locals.user as { email?: string }).email ?? null, timeZone: route.timezone,
    });
    return json({ country: route.paymentCountry, ...overview });
  } catch (error) {
    if (error instanceof SaasTrialError) return json(error.body(), error.status);
    if (error instanceof KonektagSiteError) return json({ error: error.code }, konektagSiteErrorStatus(error));
    console.error('[account/saas-subscriptions]', error instanceof Error ? error.name : 'UnknownError');
    return json({ error: 'SAAS_ACCOUNT_STATUS_UNAVAILABLE' }, 503);
  }
};
