import {
  countryCodeFromInput,
  routeKonektagFlow,
  konektagFrappeSite,
} from '../shared/konektag-site.ts';
import type { Policy } from './engine.ts';

export async function bookingPolicy(
  mode: Policy['mode'],
  commercial: Policy['commercial'],
  contract: Policy['contract'],
  deps: Parameters<typeof routeKonektagFlow>[2] = {},
): Promise<Policy> {
  const providerCountry = countryCodeFromInput(contract.providerCountry);
  if (!providerCountry || !contract.company.trim()) throw Error('CONTRACT_MISSING');
  const network = await routeKonektagFlow('booking-checkout', providerCountry, deps);
  if (network.site !== contract.site) throw Error('CONTRACT_SITE_MISMATCH');
  const route = network;
  const env = deps.env ?? process.env;
  konektagFrappeSite(route, env);
  return { mode, commercial, route, contract: { ...contract, providerCountry } };
}
