import { priceTrips } from './trip-prices.ts';
import { reverse, resolve4 } from 'node:dns/promises';
import { BusProviders } from '../../../application/bus/providers.ts';
import { SandboxProvider } from './sandbox.ts';
import { mkdirSync } from 'node:fs';

// Use only the immediate TCP peer reported by the HTTP server. The external
// ingress, browser headers and query parameters cannot select a sandbox.
export async function isDevRelay(peer: string, ptr = reverse, addresses = resolve4) {
  const ip = (peer || '').replace(/^::ffff:/, '');
  if (!/^10\.42\.\d{1,3}\.\d{1,3}$/.test(ip)) return false;
  const name = ip.replaceAll('.', '-') + '.konektag-web-dev.konektag-web-dev.svc.cluster.local';
  try {
    return (await ptr(ip)).includes(name) && (await addresses(name)).includes(ip);
  } catch {
    return false;
  }
}
class PricedSandbox extends SandboxProvider {
  override async trips(owner: string, account = false) {
    return priceTrips(await super.trips(owner, account));
  }
}

let dev: BusProviders | undefined;
export async function providersFor(peer: string) {
  if (!(await isDevRelay(peer))) return undefined;
  if (!dev) {
    mkdirSync('/app/bus-sandbox', { recursive: true, mode: 0o700 });
    dev = new BusProviders([new PricedSandbox('/app/bus-sandbox/trips.sqlite')]);
  }
  return dev;
}
