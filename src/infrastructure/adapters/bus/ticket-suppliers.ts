import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { z } from 'zod';
import { resolveKonektagSite, konektagFrappeSite } from '../../../application/shared/konektag-site.ts';
import type { Carrier } from '../../../application/bus/progress.ts';
import { BusFailure, type BusSearchRequest, type BusHold } from '../../../application/bus/contracts.ts';

const directory = '/run/ticket-suppliers';
const simulator = 'https://ticket-simulator.konektag-api.svc.cluster.local';
const fields = ['supplier_code','display_name','connector_code','api_url','search_path','search_method',
  'auth_mode','k8s_secret_name','api_key_name','api_secret_name','timeout_seconds','currency','sort_order',
  'booking_path','enabled','is_demo','country_code','ticket_category'];
const row = z.object({
  supplier_code:z.string().regex(/^[a-z][a-z0-9-]{1,63}$/), display_name:z.string().trim().min(1).max(140),
  booking_path:z.string().optional(), connector_code:z.string(), api_url:z.string(), search_path:z.string(), search_method:z.string(),
  auth_mode:z.string(), k8s_secret_name:z.string(), api_key_name:z.string(), api_secret_name:z.string(),
  timeout_seconds:z.number().int().positive(), currency:z.string().regex(/^[A-Z]{3}$/),
  sort_order:z.number().int(), enabled:z.literal(1), is_demo:z.union([z.literal(0),z.literal(1)]), country_code:z.string(),
  ticket_category:z.literal('Transport'),
});
type Supplier = z.infer<typeof row>;
const payload = z.object({
  partial:z.boolean(), warnings:z.array(z.string()).max(50),
  departures:z.array(z.object({
    reference:z.string().regex(/^[a-zA-Z0-9:_-]{1,150}$/), carrier:z.string().max(140),
    departureTime:z.string().datetime({offset:true}), arrivalTime:z.string().datetime({offset:true}),
    boardingPoint:z.string().max(140).optional(), arrivalPoint:z.string().max(140).optional(),
    availableSeats:z.number().int().nonnegative(), currency:z.string().length(3),
    unitPrice:z.number().int().nonnegative().max(Math.floor(Number.MAX_SAFE_INTEGER / 20)),
  })).max(100),
});

export type SupplierPost = (s:Supplier, query:object, signal:AbortSignal, path?:string, token?:string)=>Promise<unknown>;
async function postSimulator(s: Supplier, query: object, signal: AbortSignal, path=s.search_path, token?: string) {
  const [key,secret,ca] = await Promise.all([s.supplier_code+'/api-key',s.supplier_code+'/api-secret','ca.crt']
    .map(async path => (await readFile(directory+'/'+path,{encoding:'utf8',signal})).trim()));
  if (!key || !secret || !ca) throw Error('MISSING_SUPPLIER_CONFIGURATION');
  return new Promise<unknown>((resolve,reject) => {
    const req = request(s.api_url+path, {method:'POST',signal,ca,agent:false,
      headers:{...(token?{'idempotency-key':token}:{}),'content-type':'application/json','x-api-key':key,'x-api-secret':secret}}, res => {
      if (res.statusCode === 409) {
        res.resume();
        reject(new BusFailure(409,'SUPPLIER_CONFLICT'));
        return;
      }
      if (![200,201].includes(res.statusCode ?? 0) || !res.headers['content-type']?.startsWith('application/json')) {
        res.destroy();
        reject(Error('SUPPLIER_REJECTED'));
        return;
      }
      let raw = '';
      res.setEncoding('utf8');
      res.on('error',reject);
      res.on('data',chunk=>{
        raw += chunk;
        if (raw.length > 262144) res.destroy(Error('SUPPLIER_RESPONSE_TOO_LARGE'));
      });
      res.on('end',()=>{
        try { resolve(JSON.parse(raw)); } catch { reject(Error('INVALID_SUPPLIER_RESPONSE')); }
      });
    });
    req.on('error',reject);
    req.end(JSON.stringify(query));
  });
}

// An ERP record must never choose an arbitrary host, path or mounted credential.
export function ticketCarriers(records: unknown[], country: string, post: SupplierPost = postSimulator) {
  const region = new Map([['CG','cg'],['FR','eu'],['LB','lb']]).get(country);
  if (!region || records.length > 100) throw Error('INVALID_SUPPLIER_DIRECTORY');
  const seen = new Set<string>();
  return records.map(value=>row.parse(value)).sort((a,b)=>a.sort_order-b.sort_order ||
    a.supplier_code.localeCompare(b.supplier_code)).map(s=>{
    const id = s.supplier_code;
    if (s.country_code !== country || seen.has(id)) throw Error('INVALID_SUPPLIER_DIRECTORY');
    seen.add(id);
    function validate() {
        if (s.connector_code !== 'ticket-simulator' || !id.startsWith('demo-'+region+'-') ||
            s.api_url !== simulator+'/'+id || s.search_method !== 'POST' || s.search_path !== '/v1/search' ||
            s.auth_mode !== 'API Key and Secret' || s.k8s_secret_name !== 'ticket-'+id ||
            s.api_key_name !== 'api-key' || s.api_secret_name !== 'api-secret')
          throw Error('UNSUPPORTED_SUPPLIER_CONFIGURATION');
    }
    return {
      id, provider:id, demo:s.is_demo===1, name:s.display_name, timeoutMs:Math.min(2000,s.timeout_seconds*1000),
      async reserve(query: BusSearchRequest, offer: BusHold['departure'], token: string, short: boolean) {
        validate();
        if (s.booking_path !== '/v1/bookings') throw Error('UNSUPPORTED_SUPPLIER_CONFIGURATION');
        const result = await post(s,{...query,country,reference:offer.reference,totalPrice:offer.totalPrice,
          currency:offer.currency,short},AbortSignal.timeout(5000),'/v1/holds',token);
        const hold=z.object({holdReference:z.literal(token),reference:z.literal(offer.reference),
          totalPrice:z.literal(offer.totalPrice),currency:z.literal(offer.currency),expiresAt:z.string().datetime()}).parse(result);
        return Date.parse(hold.expiresAt);
      },
      async issue(charge: import('../../../application/booking/engine.ts').Charge, hold:BusHold) {
        validate();
        if (s.booking_path !== '/v1/bookings' || charge.provider!==id || charge.hold!==hold.holdReference ||
            charge.currency!==s.currency || charge.amount!==hold.departure.totalPrice || hold.query.country!==country)
          throw Error('SUPPLIER_MISMATCH');
        const result=await post(s,{...hold.query,reference:hold.departure.reference,holdReference:charge.hold,
          currency:charge.currency,totalPrice:charge.amount},AbortSignal.timeout(5000),s.booking_path,charge.id);
        const ref=z.string().regex(/^[A-Za-z0-9_-]{6,120}$/);
        const booking=z.object({reference:z.literal(hold.departure.reference),bookingReference:ref,
          status:z.literal('confirmed'),currency:z.literal(charge.currency),totalPrice:z.literal(charge.amount),
          tickets:z.array(ref).length(hold.query.travelers)}).parse(result);
        const unit=charge.amount/hold.query.travelers;
        if (!Number.isSafeInteger(unit) || new Set(booking.tickets).size!==hold.query.travelers)
          throw Error('INVALID_SUPPLIER_ISSUANCE');
        return {travelCode:booking.bookingReference,price:{supplierReference:booking.bookingReference,
          currency:booking.currency,lines:booking.tickets.map(reference=>({reference,gross:unit,paid:unit}))}};
      },
      async search(query: BusSearchRequest,signal: AbortSignal) {
        validate();
        const result = payload.parse(await post(s,{...query,country},signal));
        for (const offer of result.departures) {
          if (offer.currency !== s.currency || Date.parse(offer.arrivalTime) <= Date.parse(offer.departureTime))
            throw Error('INVALID_SUPPLIER_OFFER');
          offer.carrier = s.display_name;
        }
        return {...result,warnings:result.partial ? ['PARTIAL_SUPPLIER'] : []};
      },
    };
  });
}

type Route = Awaited<ReturnType<typeof resolveKonektagSite>>;
type Carriers = ReturnType<typeof ticketCarriers>;
const directories = new Map<string,{expires:number, carriers:Carriers}>();
const pending = new Map<string,Promise<Carriers>>();

async function readDirectory(route:Route,country:string) {
  // A disconnected caller must not cancel the refresh for other requests.
  const signal = AbortSignal.timeout(2500);
  const site = konektagFrappeSite(route,process.env,(url,init)=>fetch(url,{...init,signal,redirect:'error'}));
  const rows = await site.list('Ticket Supplier',[
    ['enabled','=',1],['ticket_category','=','Transport'],
    ['country_code','=',country],
  ],fields,101,'sort_order asc');
  return ticketCarriers(rows,country);
}

export async function supplierDirectory(country:string, signal:AbortSignal) {
  signal.throwIfAborted();
  const route = await resolveKonektagSite(country);
  signal.throwIfAborted();
  const key = JSON.stringify([route.site,country]);
  const hit = directories.get(key);
  if (hit && hit.expires > Date.now()) return {route,carriers:hit.carriers.slice()};
  directories.delete(key);
  let refresh = pending.get(key);
  if (!refresh) {
    refresh = readDirectory(route,country).then(carriers=>{
      if (carriers.length) directories.set(key,{expires:Date.now()+60_000,carriers});
      return carriers;
    }).finally(()=>pending.delete(key));
    pending.set(key,refresh);
  }
  let abort!: () => void;
  const cancelled = new Promise<never>((_,reject)=>{
    abort = () => reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
  });
  try {
    return {route,carriers:(await Promise.race([refresh,cancelled])).slice()};
  } finally {
    signal.removeEventListener('abort',abort);
  }
}

export type TicketCarrier = ReturnType<typeof ticketCarriers>[number];
export async function discoverSuppliers(country: string, signal: AbortSignal):Promise<Carrier[]> {
  return (await supplierDirectory(country, signal)).carriers;
}
