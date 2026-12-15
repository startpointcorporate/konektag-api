import type { RouteHandler } from '../../../http';
import { konektagFrappeSite, KonektagSiteError, konektagSiteErrorStatus } from '../../../../application/shared/konektag-site.ts';
import { routeSaasBillingCountry, saasCatalog, SaasQuoteError } from '../../../../application/subscriptions/saas-quote.ts';

const headers = { 'Cache-Control': 'no-store' };

/** Anonymous, read-only SaaS catalogue of the network serving a billing country. */
export const GET: RouteHandler = async ({ url }) => {
  const country = url.searchParams.get('country') ?? '';
  if (!/^[A-Za-z]{2}$/.test(country)) return Response.json({ error: 'SAAS_CATALOG_INVALID' }, { status: 400, headers });
  try {
    const route = await routeSaasBillingCountry('saas-public-catalog', country);
    const catalog = await saasCatalog(konektagFrappeSite(route), route.timezone);
    return Response.json({ country: route.paymentCountry, ...catalog }, { headers });
  } catch (error) {
    if (error instanceof SaasQuoteError) return Response.json(error.body(), { status: error.status, headers });
    if (error instanceof KonektagSiteError) return Response.json({ error: error.code }, { status: konektagSiteErrorStatus(error), headers });
    console.error('[public/saas/catalog]', error instanceof Error ? error.name : 'UnknownError');
    return Response.json({ error: 'SAAS_CATALOG_UNAVAILABLE' }, { status: 503, headers });
  }
};
