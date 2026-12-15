import type { RouteHandler } from '../../../http';
import { isKonektagCountry, konektagFrappeSite, KonektagSiteError, konektagSiteErrorStatus, routeKonektagFlow } from '../../../../application/shared/konektag-site.ts';
import { SaasTrialError, saasTrialCatalog } from '../../../../application/subscriptions/saas-trial.ts';

const headers = { 'Cache-Control': 'no-store' };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers });

/** Anonymous, read-only: eligible plans of the network serving the country, price and trial rule. */
export const GET: RouteHandler = async ({ url }) => {
  const country = (url.searchParams.get('country') ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) return json({ error: 'SAAS_CATALOG_INVALID' }, 400);
  try {
    const route = await routeKonektagFlow('saas-public-catalog', country);
    if (!isKonektagCountry(country) || route.paymentCountry !== country)
      return json({ error: 'SAAS_COUNTRY_UNSUPPORTED' }, 422);
    return json({ country: route.paymentCountry, ...await saasTrialCatalog(konektagFrappeSite(route)) });
  } catch (error) {
    if (error instanceof SaasTrialError) return json(error.body(), error.status);
    if (error instanceof KonektagSiteError) return json({ error: error.code }, konektagSiteErrorStatus(error));
    console.error('[public/saas/catalog]', error instanceof Error ? error.name : 'UnknownError');
    return json({ error: 'SAAS_CATALOG_UNAVAILABLE' }, 503);
  }
};
