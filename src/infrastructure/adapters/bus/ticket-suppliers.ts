import { requestSupplier, supplierEndpoint } from './supplier-http.ts';
import { z } from 'zod';
import { resolveKonektagSite, konektagFrappeSite } from '../../../application/shared/konektag-site.ts';
import type { Carrier } from '../../../application/bus/progress.ts';
import type { BusSearchRequest, BusHold } from '../../../application/bus/contracts.ts';

import { amenityKeys, type BusAmenities } from '../../../application/bus/contracts.ts';

export function confirmations(source:unknown):BusAmenities {
  const values = source && typeof source==='object' ? source as Record<string,unknown> : {};
  return Object.fromEntries(amenityKeys.map(key=>[key,values[key]===true || values[key]===1])) as BusAmenities;
}

const fields = ['supplier_code','display_name','api_url','search_path','search_method',
  'auth_mode','k8s_secret_name','api_key_name','api_secret_name','timeout_seconds','currency','sort_order',
  'booking_path','enabled','is_demo','country_code','ticket_category'];
const mediaFields = ['marketplace_logo','marketplace_fleet_photo'];
function publicImage(origin:string, path:unknown) {
  if (!/^https:\/\/(congo|europe|liban)\.erp\.konektag\.eu$/.test(origin) ||
      typeof path !== 'string' || !/^\/files\/[\w -][\w .-]*\.(png|jpe?g|webp)$/i.test(path)) return;
  return new URL(path,origin).href;
}
const row = z.object({
  supplier_code:z.string().regex(/^[a-z][a-z0-9-]{1,63}$/), display_name:z.string().trim().min(1).max(140),
  booking_path:z.string().nullish(), api_url:z.string(), search_path:z.string(), search_method:z.string(),
  auth_mode:z.string(), k8s_secret_name:z.string().nullish(), api_key_name:z.string().nullish(), api_secret_name:z.string().nullish(),
  timeout_seconds:z.number().int().positive(), currency:z.string().regex(/^[A-Z]{3}$/),
  sort_order:z.number().int(), enabled:z.literal(1), is_demo:z.union([z.literal(0),z.literal(1)]), country_code:z.string(),
  marketplace_logo:z.unknown(), marketplace_fleet_photo:z.unknown(),
  ticket_category:z.literal('Transport'),
});
type Supplier = z.infer<typeof row>;
const payload = z.object({
  partial:z.boolean(), warnings:z.array(z.string()).max(50),
  departures:z.array(z.object({
    amenities:z.unknown().optional(),
    ...Object.fromEntries(amenityKeys.map(key=>[key,z.unknown().optional()])),
    reference:z.string().regex(/^[a-zA-Z0-9:_-]{1,150}$/), carrier:z.string().max(140),
    departureTime:z.string().datetime({offset:true}), arrivalTime:z.string().datetime({offset:true}),
    boardingPoint:z.string().max(140).optional(), arrivalPoint:z.string().max(140).optional(),
    availableSeats:z.number().int().nonnegative(), currency:z.string().length(3),
    unitPrice:z.number().int().nonnegative().max(Math.floor(Number.MAX_SAFE_INTEGER / 20)),
  })).max(100),
});

export type SupplierPost = (s:Supplier, query:object, signal:AbortSignal, path?:string, token?:string)=>Promise<unknown>;
export function ticketCarriers(records: unknown[], country: string, post: SupplierPost = requestSupplier, origin = '') {
  if (records.length > 100) throw Error('INVALID_SUPPLIER_DIRECTORY');
  const seen = new Set<string>();
  return records.map(value=>row.parse(value)).sort((a,b)=>a.sort_order-b.sort_order ||
    a.supplier_code.localeCompare(b.supplier_code)).map(s=>{
    const id = s.supplier_code;
    const logoUrl = publicImage(origin,s.marketplace_logo);
    const photoUrl = publicImage(origin,s.marketplace_fleet_photo);
    if (s.country_code !== country || seen.has(id)) throw Error('INVALID_SUPPLIER_DIRECTORY');
    seen.add(id);
    function bookingPath() {
      if (!s.booking_path) throw Error('MISSING_BOOKING_PATH');
      supplierEndpoint(s,s.booking_path);
      return s.booking_path;
    }
    return {
      id, provider:id, demo:s.is_demo===1, name:s.display_name, timeoutMs:Math.min(2000,s.timeout_seconds*1000),
      async reserve(query: BusSearchRequest, offer: BusHold['departure'], token: string, short: boolean) {
        const path = bookingPath().replace(/[^/]+\/?$/, 'holds');
        const result = await post(s,{...query,country,reference:offer.reference,totalPrice:offer.totalPrice,
          currency:offer.currency,short},AbortSignal.timeout(5000),path,token);
        const hold=z.object({holdReference:z.literal(token),reference:z.literal(offer.reference),
          totalPrice:z.literal(offer.totalPrice),currency:z.literal(offer.currency),expiresAt:z.string().datetime()}).parse(result);
        return Date.parse(hold.expiresAt);
      },
      async issue(charge: import('../../../application/booking/engine.ts').Charge, hold:BusHold) {
        const path = bookingPath();
        if (charge.provider!==id || charge.hold!==hold.holdReference ||
            charge.currency!==s.currency || charge.amount!==hold.departure.totalPrice || hold.query.country!==country)
          throw Error('SUPPLIER_MISMATCH');
        const result=await post(s,{...hold.query,reference:hold.departure.reference,holdReference:charge.hold,
          currency:charge.currency,totalPrice:charge.amount},AbortSignal.timeout(5000),path,charge.id);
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
        supplierEndpoint(s);
        const result = payload.parse(await post(s,{...query,country},signal));
        for (const offer of result.departures) {
          if (offer.currency !== s.currency || Date.parse(offer.arrivalTime) <= Date.parse(offer.departureTime))
            throw Error('INVALID_SUPPLIER_OFFER');
          offer.carrier = s.display_name;
          const values = confirmations(offer.amenities ?? offer);
          for (const key of amenityKeys) Reflect.deleteProperty(offer,key);
          if (Object.values(values).some(Boolean)) offer.amenities = values;
          else delete offer.amenities;
          if (logoUrl) Object.assign(offer,{logoUrl});
          if (photoUrl) Object.assign(offer,{photoUrl,photoIndicative:true});
        }
        return {...result,departures:result.departures.map(({amenities,...d})=>({
          ...d,...(amenities ? {amenities:confirmations(amenities)} : {}),
        })),warnings:result.partial ? ['PARTIAL_SUPPLIER'] : []};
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
  const list = (columns:string[]) => site.list('Ticket Supplier',[
    ['enabled','=',1],['ticket_category','=','Transport'],
    ['country_code','=',country],
  ],columns,101,'sort_order asc');
  // Sites migrate independently. Older Frappe schemas reject unknown columns.
  const rows = await list([...fields,...mediaFields]).catch(error=>{
    if (error?.code !== 'SITE_REJECTED') throw error;
    return list(fields);
  });
  const origin = 'https://' + site.host;
  return ticketCarriers(rows,country,requestSupplier,origin);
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

// Request-scoped detail lookup. Never store dated assignments in the supplier cache.
export function withAssignments(carriers:Carrier[],rows:Record<string,unknown>[],origin:string):Carrier[] {
  const index = new Map(rows.map(row=>[row.ticket_supplier+'~'+row.offer_reference,row]));
  return carriers.map(carrier=>({
    ...carrier,
    async search(query,signal) {
      const result = await carrier.search(query,signal);
      return {...result,departures:result.departures.map(offer=>{
        const row = index.get(carrier.id+'~'+offer.reference);
        if (!row) return offer;
        const vehicle = typeof row.vehicle_reference==='string' && row.vehicle_reference.trim();
        const photoUrl = vehicle && publicImage(origin,row.vehicle_photo);
        return {...offer,amenities:confirmations(row),...(photoUrl && {photoUrl,photoIndicative:false})};
      })};
    },
  }));
}

export async function departureSuppliers(country:string,date:string,signal:AbortSignal):Promise<Carrier[]> {
  const {route,carriers} = await supplierDirectory(country,signal);
  if (!carriers.length) return carriers;
  try {
    const timeout=AbortSignal.any([signal,AbortSignal.timeout(900)]);
    const site=konektagFrappeSite(route,process.env,(url,init)=>fetch(url,{...init,signal:timeout,redirect:'error'}));
    const rows=await site.list('Bus Departure Offer',[
      ['travel_date','=',date],['ticket_supplier','in',carriers.map(c=>c.id)],
    ],['ticket_supplier','offer_reference','vehicle_reference','vehicle_photo',...amenityKeys],10000);
    return withAssignments(carriers,rows,'https://'+site.host);
  } catch {
    signal.throwIfAborted();
    return carriers;
  }
}
