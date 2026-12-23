import {
  countryCodeFromInput,
  routeKonektagFlow,
  konektagFrappeSite,
  KonektagSiteError,
} from '../shared/konektag-site.ts';
import type { Policy } from './engine.ts';

export async function bookingPolicy(
  residence: string,
  mode: Policy['mode'],
  bps: number,
  deps: Parameters<typeof routeKonektagFlow>[2] = {},
): Promise<Policy> {
  const country = countryCodeFromInput(residence);
  if (!country) throw new KonektagSiteError('RESIDENCE_COUNTRY_INVALID');
  const route = await routeKonektagFlow('booking-checkout', country, deps);
  const env = deps.env ?? process.env;
  const site = konektagFrappeSite(route, env);
  const prefix = 'MARKETPLACE_FRAPPE_' + site.key + '_';
  const entity = env[prefix + 'LEGAL_ENTITY'];
  const profile = env[prefix + 'REGULATORY_PROFILE'];
  const merchant = env[prefix + 'SANDBOX_MERCHANT'];
  if (!entity || !profile || !merchant || !env[prefix + 'INTEGRATION_SECRET'])
    throw Error('NETWORK_BILLING_UNAVAILABLE');
  return { mode, bps, route, merchant, entity, profile };
}
