import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { z } from 'zod';
import { resolveKonektagSite, konektagFrappeSite } from '../../../application/shared/konektag-site.ts';
import type { Carrier } from '../../../application/bus/progress.ts';
import type { BusSearchRequest } from '../../../application/bus/contracts.ts';

const directory = '/run/ticket-suppliers';
const simulator = 'https://ticket-simulator.konektag-api.svc.cluster.local';
const fields = ['supplier_code','display_name','connector_code','api_url','search_path','search_method',
  'auth_mode','k8s_secret_name','api_key_name','api_secret_name','timeout_seconds','currency','sort_order',
  'enabled','is_demo','country_code','ticket_category'];
const row = z.object({
  supplier_code:z.string().regex(/^[a-z][a-z0-9-]{1,63}$/), display_name:z.string().trim().min(1).max(140),
  connector_code:z.string(), api_url:z.string(), search_path:z.string(), search_method:z.string(),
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

async function postSimulator(s: Supplier, query: BusSearchRequest, signal: AbortSignal) {
  const [key,secret,ca] = await Promise.all([s.supplier_code+'/api-key',s.supplier_code+'/api-secret','ca.crt']
    .map(async path => (await readFile(directory+'/'+path,{encoding:'utf8',signal})).trim()));
  if (!key || !secret || !ca) throw Error('MISSING_SUPPLIER_CONFIGURATION');
  return new Promise<unknown>((resolve,reject) => {
    const req = request(s.api_url+s.search_path, {method:'POST',signal,ca,agent:false,
      headers:{'content-type':'application/json','x-api-key':key,'x-api-secret':secret}}, res => {
      if (res.statusCode !== 200 || !res.headers['content-type']?.startsWith('application/json')) {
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
export function ticketCarriers(records: unknown[], country: string, post = postSimulator): Carrier[] {
  const region = new Map([['CG','cg'],['FR','eu'],['LB','lb']]).get(country);
  if (!region || records.length > 100) throw Error('INVALID_SUPPLIER_DIRECTORY');
  const seen = new Set<string>();
  return records.map(value=>row.parse(value)).sort((a,b)=>a.sort_order-b.sort_order ||
    a.supplier_code.localeCompare(b.supplier_code)).map(s=>{
    const id = s.supplier_code;
    if (s.country_code !== country || seen.has(id)) throw Error('INVALID_SUPPLIER_DIRECTORY');
    seen.add(id);
    return {
      id, provider:id, demo:s.is_demo===1, name:s.display_name, timeoutMs:Math.min(2000,s.timeout_seconds*1000),
      async search(query: BusSearchRequest,signal: AbortSignal) {
        if (s.connector_code !== 'ticket-simulator' || !id.startsWith('demo-'+region+'-') ||
            s.api_url !== simulator+'/'+id || s.search_method !== 'POST' || s.search_path !== '/v1/search' ||
            s.auth_mode !== 'API Key and Secret' || s.k8s_secret_name !== 'ticket-'+id ||
            s.api_key_name !== 'api-key' || s.api_secret_name !== 'api-secret')
          throw Error('UNSUPPORTED_SUPPLIER_CONFIGURATION');
        // The simulator accepts up to nine for discovery. BusSearchService filters real capacity for the entire party.
        const result = payload.parse(await post(s,{...query,travelers:Math.min(query.travelers,9)},signal));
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
