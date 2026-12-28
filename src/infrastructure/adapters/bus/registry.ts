import { priceTrips } from './trip-prices.ts';
import { reverse, resolve4 } from 'node:dns/promises';
import { BusProviders } from '../../../application/bus/providers.ts';
import { SandboxProvider } from './sandbox.ts';
import { mkdirSync } from 'node:fs';

// Use only the immediate TCP peer reported by the HTTP server. The external
// ingress, browser headers and query parameters cannot select a sandbox.
const devService = 'konektag-web-dev';
const webServices = [devService, 'konektag-web-design', 'konektag-web'];
export function isDevRelay(peer: string, ptr = reverse, addresses: (host:string)=>Promise<string[]> = resolve4) {
  return matchesRelay(peer,[devService],ptr,addresses);
}
export function isDesignRelay(peer: string, ptr = reverse, addresses: (host:string)=>Promise<string[]> = resolve4) {
  return matchesRelay(peer,['konektag-web-design'],ptr,addresses);
}
export function isPublicRelay(peer: string, ptr = reverse, addresses: (host:string)=>Promise<string[]> = resolve4) {
  return matchesRelay(peer,['konektag-web'],ptr,addresses);
}
export function isSearchRelay(peer: string, ptr = reverse, addresses: (host:string)=>Promise<string[]> = resolve4) {
  return matchesRelay(peer,webServices,ptr,addresses);
}
async function matchesRelay(peer:string, services:string[], ptr:typeof reverse, addresses:(host:string)=>Promise<string[]>) {
  const ip = (peer || '').replace(/^::ffff:/, '');
  if (!/^10\.42\.\d{1,3}\.\d{1,3}$/.test(ip)) return false;
  const names = services.map(service => ip.replaceAll('.', '-') + '.' + service + '.' + service + '.svc.cluster.local');
  try {
    const records = await ptr(ip);
    const name = names.find(candidate => records.includes(candidate));
    return !!name && (await addresses(name)).includes(ip);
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
