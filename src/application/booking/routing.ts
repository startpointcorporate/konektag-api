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
  commercial: Policy['commercial'],
  contract: Policy['contract'],
  deps: Parameters<typeof routeKonektagFlow>[2] = {},
): Promise<Policy> {
  const country = countryCodeFromInput(residence);
  if (!country) throw new KonektagSiteError('RESIDENCE_COUNTRY_INVALID');
  const providerCountry = countryCodeFromInput(contract.providerCountry);
  if (!providerCountry || !contract.company.trim()) throw Error('CONTRACT_MISSING');
  const network = await routeKonektagFlow('booking-checkout', providerCountry, deps);
  if (network.site !== contract.site) throw Error('CONTRACT_SITE_MISMATCH');
  const route = { ...network, residenceCountry: country };
  const env = deps.env ?? process.env;
  const site = konektagFrappeSite(route, env);
  const prefix = 'MARKETPLACE_FRAPPE_' + site.key + '_';
  const merchant = env[prefix + 'SANDBOX_MERCHANT'] || '';
  if (mode === 'konektag' && !merchant) throw Error('NETWORK_BILLING_UNAVAILABLE');
  return { mode, commercial, route, merchant, contract: { ...contract, providerCountry } };
}
