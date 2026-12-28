import { requestSupplier, supplierEndpoint } from './supplier-http.ts';
import { z } from 'zod';
import { resolveKonektagSite, konektagFrappeSite } from '../../../application/shared/konektag-site.ts';
import type { Carrier } from '../../../application/bus/progress.ts';
import type { BusSearchRequest } from '../../../application/bus/contracts.ts';

const fields = ['supplier_code','display_name','api_url','search_path','search_method',
  'auth_mode','k8s_secret_name','api_key_name','api_secret_name','timeout_seconds','currency','sort_order',
  'enabled','is_demo','country_code','ticket_category'];
const row = z.object({
  supplier_code:z.string().regex(/^[a-z][a-z0-9-]{1,63}$/), display_name:z.string().trim().min(1).max(140),
  api_url:z.string(), search_path:z.string(), search_method:z.string(),
  auth_mode:z.string(), k8s_secret_name:z.string().nullish(), api_key_name:z.string().nullish(), api_secret_name:z.string().nullish(),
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

export function ticketCarriers(records: unknown[], country: string, post: (s:Supplier, query:BusSearchRequest & {country:string}, signal:AbortSignal)=>Promise<unknown> = requestSupplier): Carrier[] {
  if (records.length > 100) throw Error('INVALID_SUPPLIER_DIRECTORY');
  const seen = new Set<string>();
  return records.map(value=>row.parse(value)).sort((a,b)=>a.sort_order-b.sort_order ||
    a.supplier_code.localeCompare(b.supplier_code)).map(s=>{
    const id = s.supplier_code;
    if (s.country_code !== country || seen.has(id)) throw Error('INVALID_SUPPLIER_DIRECTORY');
    seen.add(id);
    return {
      id, provider:id, demo:s.is_demo===1, name:s.display_name, timeoutMs:Math.min(2000,s.timeout_seconds*1000),
      async search(query: BusSearchRequest,signal: AbortSignal) {
        supplierEndpoint(s);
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

export async function discoverSuppliers(country: string, signal: AbortSignal) {
  const route = await resolveKonektagSite(country);
  signal.throwIfAborted();
  const site = konektagFrappeSite(route,process.env,(url,init)=>fetch(url,{...init,signal,redirect:'error'}));
  const rows = await site.list('Ticket Supplier',[
    ['enabled','=',1],['ticket_category','=','Transport'],
    ['country_code','=',country],
  ],fields,101,'sort_order asc');
  return ticketCarriers(rows,country);
}
