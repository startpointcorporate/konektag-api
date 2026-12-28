import { mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { BusProviders } from '../../../application/bus/providers.ts';
import { BusFailure, type BusSearchRequest } from '../../../application/bus/contracts.ts';
import { supplierDirectory } from './ticket-suppliers.ts';
import { SandboxProvider } from './sandbox.ts';
import { priceTrips } from './trip-prices.ts';
import { verified } from './payments.ts';

type Directory = Awaited<ReturnType<typeof supplierDirectory>>;
const storage = '/app/bus-sandbox/networks';

class NetworkProviders extends BusProviders {
  constructor(private readonly entries: SandboxProvider[]) { super(entries); }
  override async webhook(body: string, signature: string) {
    // Match the authenticated receipt against the orders of this network only.
    const receipt = verified(body,signature);
    const matches = this.entries.filter(p => p.ownsOrder(receipt.id));
    if (matches.length !== 1) throw new BusFailure(404,'ORDER_NOT_FOUND');
    await matches[0].webhook(body,signature);
  }
  override async trips(owner:string,account=false) {
    if (!this.entries.length) return {upcoming:[],pending:[],history:[],partial:false};
    const trips = await super.trips(owner,account);
    await priceTrips(trips);
    return trips;
  }
  async quote(q:BusSearchRequest,reference:string) {
    const [id,key,...extra]=reference.split('~');
    const provider=this.entries.find(p=>p.id===id);
    if (!provider || !key || extra.length) throw new BusFailure(404,'UNKNOWN_REFERENCE');
    const offer=(await provider.search(q)).departures.find(d=>d.reference===key);
    if (!offer || Date.parse(offer.departureTime)<=Date.now()) throw new BusFailure(404,'DEPARTURE_NOT_FOUND');
    if (offer.availableSeats<q.travelers) throw new BusFailure(409,'INSUFFICIENT_SEATS');
    return {...offer,reference,totalPrice:offer.unitPrice*q.travelers};
  }
  async process(role:'booking'|'confirmation') {
    for(const entry of this.entries) {
      if(role==='booking') await entry.process();
      else await entry.deliverPending();
    }
  }
  close() { for (const p of this.entries) p.close(); }
}

function fileFor(dir:string,route:Directory['route'],id:string) {
  return join(dir,route.residenceCountry+'-'+route.site+'-'+id+'.sqlite');
}

// Use the existing sandbox engine, but never mix accounts, stock, sales or mail
// between different Frappe networks or suppliers. No Link Pay or accounting writes.
export function openNetwork({route,carriers}:Directory, dir=storage, worker=false) {
  mkdirSync(dir,{recursive:true,mode:0o700});
  const entries:SandboxProvider[]=[];
  try {
    for(const carrier of carriers) {
      const file=fileFor(dir,route,carrier.id);
      if (worker && !existsSync(file)) continue;
      entries.push(new SandboxProvider(file,Date.now,undefined,()=>({
        route,mode:'supplier',commercial:'free_price',
        contract:{site:route.site,providerCountry:route.residenceCountry,company:carrier.name},
      }),undefined,undefined,undefined,{country:route.residenceCountry,carrier}));
    }
    return new NetworkProviders(entries);
  } catch(error) {
    for(const p of entries) p.close();
    throw error;
  }
}

export async function networkJourney(country:string, signal:AbortSignal) {
  const directory=await supplierDirectory(country,AbortSignal.any([signal,AbortSignal.timeout(3500)]));
  signal.throwIfAborted();
  return openNetwork(directory);
}

// Only workers explicitly configured for network suppliers open these files.
// Workers share the same bounded directory TTL as HTTP requests.
export async function processNetworkJourneys(role:'booking'|'confirmation') {
  if (!existsSync(storage)) return;
  const countries=new Set(readdirSync(storage).flatMap(name=>{
    const found=/^([A-Z]{2})-[A-Z][A-Z0-9_]+-[a-z][a-z0-9-]*\.sqlite$/.exec(name);
    return found ? [found[1]] : [];
  }));
  for (const country of countries) {
    try {
      const current=await supplierDirectory(country,AbortSignal.timeout(3500));
      const network=openNetwork(current,storage,true);
      try { await network.process(role); } finally { network.close(); }
    } catch { console.warn('Ticket supplier retry deferred',country); }
  }
}
