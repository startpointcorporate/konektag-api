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
  if (!['CG', 'FR'].includes(providerCountry)) throw Error('UNSUPPORTED_SANDBOX_CARRIER');
  // The sandbox contract has one verified signing entity, including for foreign carriers.
  if (contract.site !== 'CONGO' || contract.company !== 'konektag congo') throw Error('CONTRACT_SITE_MISMATCH');
  const network = await routeKonektagFlow('booking-checkout', 'CG', deps);
  const env = deps.env ?? process.env;
  const route = { ...network, site: contract.site };
  if (network.site !== contract.site) {
    // Subscriptions use KONEKTAG_CG. Link Pay and the signed contract use CONGO.
    if (network.paymentCountry !== 'CG' ||
        network.site !== 'KONEKTAG_CG' || contract.site !== 'CONGO' ||
        !env.MARKETPLACE_FRAPPE_CONGO_URL ||
        env.MARKETPLACE_FRAPPE_KONEKTAG_CG_URL !== env.MARKETPLACE_FRAPPE_CONGO_URL)
      throw Error('CONTRACT_SITE_MISMATCH');
    konektagFrappeSite(network, env);
  }
  konektagFrappeSite(route, env);
  return { mode, commercial, route, contract: { ...contract, providerCountry } };
}
