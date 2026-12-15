import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { RouteHandler } from '../../../http';
import { redisAdapter } from '../../../../infrastructure/adapters/redis-adapter.ts';
import { konektagFrappeSite, KonektagSiteError, konektagSiteErrorStatus } from '../../../../application/shared/konektag-site.ts';
import { networkCompany, publicSaasQuote, quoteSaas, routeSaasBillingCountry, SaasQuoteError } from '../../../../application/subscriptions/saas-quote.ts';

const headers = { 'Cache-Control': 'no-store' };
const body = z.object({
  country: z.string().regex(/^[A-Za-z]{2}$/),
  city: z.string().trim().min(1).max(140),
  plan: z.string().trim().min(1).max(140),
  options: z.array(z.object({
    code: z.enum(['REST-USER', 'REST-SITE', 'REST-WEB', 'REST-SOCIAL', 'REST-SPOT', 'REST-MATERIEL', 'REST-INTEGRATION']),
    quantity: z.number().int().min(1).max(1000),
  }).strict()).max(20),
}).strict();

/**
 * Anonymous tax-inclusive quote of a plan + options for a billing country. ERPNext computes
 * every amount; nothing is written (no intent, link, subscription, IT request or document).
 */
export const POST: RouteHandler = async ({ request, clientAddress }) => {
  const raw = await request.text().catch(() => '');
  let parsed: unknown = null;
  try { parsed = raw.length <= 4096 ? JSON.parse(raw) : null; } catch { parsed = null; }
  const validated = body.safeParse(parsed);
  if (!validated.success) return Response.json({ error: 'SAAS_QUOTE_INVALID' }, { status: 400, headers });
  try {
    // Each quote runs an ERPNext calculation: shared per-peer limit across API pods.
    const peer = createHash('sha256').update(clientAddress || 'unknown-peer').digest('hex');
    if (!await redisAdapter.checkRateLimit('saas-public-quote:peer:' + peer, 120, 600))
      return Response.json({ error: 'RATE_LIMITED' }, { status: 429, headers: { ...headers, 'Retry-After': '600' } });
  } catch { return Response.json({ error: 'SAAS_QUOTE_SERVICE_UNAVAILABLE' }, { status: 503, headers }); }
  const { country, city, plan, options } = validated.data;
  try {
    const route = await routeSaasBillingCountry('saas-public-quote', country);
    const site = konektagFrappeSite(route);
    const quote = await quoteSaas(site, { company: await networkCompany(site), country: route.paymentCountry, city, selection: { plan, options } });
    return Response.json(publicSaasQuote(quote, route.paymentCountry), { headers });
  } catch (error) {
    if (error instanceof SaasQuoteError) return Response.json(error.body(), { status: error.status, headers });
    if (error instanceof KonektagSiteError) return Response.json({ error: error.code }, { status: konektagSiteErrorStatus(error), headers });
    console.error('[public/saas/quote]', error instanceof Error ? error.name : 'UnknownError');
    return Response.json({ error: 'SAAS_QUOTE_SERVICE_UNAVAILABLE' }, { status: 503, headers });
  }
};
