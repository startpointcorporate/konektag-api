import { afterEach, expect, it, vi } from 'vitest';
import { ticketCarriers,discoverSuppliers } from '../../src/infrastructure/adapters/bus/ticket-suppliers.ts';
import { supplierStream,visitSuppliers } from '../../src/application/bus/progress.ts';
import { GET } from '../../src/api/routes/public/bus/search.ts';
import * as registry from '../../src/infrastructure/adapters/bus/registry.ts';
import * as suppliers from '../../src/infrastructure/adapters/bus/ticket-suppliers.ts';

import * as sites from '../../src/application/shared/konektag-site.ts';
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals()});
const q={origin:'Paris',destination:'Lyon',date:'2099-01-01',travelers:2,scenario:'success' as const};
const base='https://ticket-simulator.konektag-api.svc.cluster.local';
function fixture(i:number) {
 const id='demo-eu-bus'+i;
 return {supplier_code:id,display_name:'Bus '+i,sort_order:i,api_url:base+'/'+id,
 connector_code:'ticket-simulator',search_method:'POST',search_path:'/v1/search',auth_mode:'API Key and Secret',
 k8s_secret_name:'ticket-'+id,api_key_name:'api-key',api_secret_name:'api-secret',timeout_seconds:1,
 currency:'EUR',enabled:1,is_demo:1,country_code:'FR',ticket_category:'Transport'};
}
const offer={partial:false,warnings:[],departures:[{carrier:'Bus',reference:'a1',currency:'EUR',unitPrice:25,
 availableSeats:3,departureTime:'2099-01-01T10:00:00Z',arrivalTime:'2099-01-01T12:00:00Z'}]};
const signal=new AbortController().signal;
function call(country:string,accept='text/event-stream',media=false){
 const url=new URL('https://api.test/api/public/bus/search?'+new URLSearchParams({...q,travelers:'2'})+'&country='+country);
 return GET({url,request:new Request(url,{headers:{accept,...(media && {'x-bus-media':'1'})}}),clientAddress:'127.0.0.1'} as any);
}
it('resolves the selected network and requests only eligible transport suppliers',async()=>{
 vi.stubEnv('MARKETPLACE_TRANSACTION_MERCHANTS',JSON.stringify({'konektag-fr':{site:'EUROPE'}}));
 vi.stubEnv('MARKETPLACE_FRAPPE_EUROPE_URL','https://europe.test');
 vi.stubEnv('MARKETPLACE_FRAPPE_EUROPE_API_KEY','fixture');
 vi.stubEnv('MARKETPLACE_FRAPPE_EUROPE_API_SECRET','fixture');
 const fetcher=vi.fn(async(_url:URL)=>Response.json({data:[fixture(1)]}));
 vi.stubGlobal('fetch',fetcher);
 const resolve=sites.resolveKonektagSite;
 vi.spyOn(sites,'resolveKonektagSite').mockImplementation(code=>resolve(code,{database:{query:async()=>({rows:[{payment_country:code}]})}}));
 const now=vi.spyOn(Date,'now').mockReturnValue(10000);
 const [first,second]=await Promise.all([discoverSuppliers('FR',signal),suppliers.supplierDirectory('FR',signal)]);
 expect(first).toHaveLength(1);
 expect(second.carriers).toHaveLength(1);
 now.mockReturnValue(69999);
 expect(await discoverSuppliers('FR',signal)).toHaveLength(1);
 expect(fetcher).toHaveBeenCalledTimes(1);
 now.mockReturnValue(70000);
 fetcher.mockRejectedValueOnce(Error('offline'));
 await expect(discoverSuppliers('FR',signal)).rejects.toThrow();
 fetcher.mockResolvedValueOnce(Response.json({data:[]}));
 expect(await discoverSuppliers('FR',signal)).toEqual([]);
 expect(await discoverSuppliers('FR',signal)).toHaveLength(1);
 expect(fetcher).toHaveBeenCalledTimes(4);
 const url=fetcher.mock.calls[0][0];
 expect(url.hostname).toBe('europe.test');
 expect(JSON.parse(url.searchParams.get('filters')!)).toEqual([['enabled','=',1],['ticket_category','=','Transport'],['country_code','=','FR']]);
});
it('refuses duplicate countries, invalid input and non-Web peers',async()=>{
 expect((await call('FR&country=CG')).status).toBe(400);
 expect((await call('EUROPE')).status).toBe(400);
 expect((await call('FR')).status).toBe(503);
});
it('emits ordered progress and continues after one failure without overlapping calls',async()=>{
 let running=0,peak=0;
 const order:number[]=[];
 const carriers=ticketCarriers([3,1,2].map(fixture),'FR',async s=>{
  order.push(s.sort_order); peak=Math.max(peak,++running);
  await new Promise(resolve=>setTimeout(resolve,2)); running--;
  if(s.sort_order===2) throw Error('private');
  return offer;
 });
 vi.spyOn(registry,'isSearchRelay').mockResolvedValue(true);
 const list=vi.spyOn(suppliers,'discoverSuppliers').mockResolvedValue(carriers);
 const res=await call('fr');
 expect(list).toHaveBeenCalledWith('FR',expect.any(AbortSignal));
 const text=await res.text();
 expect(text).not.toMatch(/api-key|private|svc.cluster|api-secret/);
 const frames=text.trim().split('\n\n').map(s=>JSON.parse(s.slice(6)));
 expect(frames.map(f=>f.type)).toEqual(['start','searching','result','searching','result','searching','result','done']);
 expect(frames[4].state).toBe('error');
 expect(frames[2].departures[0]).toMatchObject({reference:'demo-eu-bus1~a1',totalPrice:50});
 expect(frames.at(-1)).toMatchObject({failed:1,partial:true});
 expect(order).toEqual([1,2,3]);expect(peak).toBe(1);
 expect(await (await call('FR','application/json')).json()).toMatchObject({status:'partial',query:{country:'FR'}});
});
it('rejects unsafe URLs and credential substitution before outbound requests',async()=>{
 const post=vi.fn(async()=>offer);
 for(const patch of [{api_url:'http://other.invalid'},{api_url:'https://name@other.invalid'},{api_url:'https://127.0.0.1'},{search_path:'/../different'},{k8s_secret_name:'ticket-demo-cg-bus'},{api_key_name:'../x'},{search_path:'//other.invalid'}]){
  const c=ticketCarriers([{...fixture(1),...patch}],'FR',post);
  expect((await visitSuppliers(c,q,signal,()=>{})).unavailable).toBe(true);
 }
 expect(post).not.toHaveBeenCalled();
 expect(()=>ticketCarriers([fixture(1)],'LB')).toThrow();
});
it('times out a supplier and stops on stream cancellation',async()=>{
 const post=vi.fn(()=>new Promise<never>(()=>{}));
 const carriers=ticketCarriers([1,2].map(fixture),'FR',post);
 const events:any[]=[];
 await visitSuppliers(carriers,q,signal,e=>events.push(e),10);
 expect(events.filter(e=>e.state==='timeout')).toHaveLength(2);
 post.mockClear();
 const reader=supplierStream(carriers,q,signal).body!.getReader();
 await reader.read();await reader.cancel();
 await new Promise(resolve=>setTimeout(resolve,10));
 expect(post).toHaveBeenCalledTimes(1);
});
it('allows verified Web relays for searches only',async()=>{
 const peer='10.42.1.63';
 for(const service of ['konektag-web','konektag-web-design','konektag-web-dev','other']){
   const ptr=async()=>['10-42-1-63.'+service+'.'+service+'.svc.cluster.local'];
   const lookup=async()=>[peer];
   expect(await registry.isSearchRelay(peer,ptr,lookup)).toBe(service!=='other');
   expect(await registry.isPublicRelay(peer,ptr,lookup)).toBe(service==='konektag-web');
   expect(await registry.isDevRelay(peer,ptr,lookup)).toBe(service==='konektag-web-dev');
   expect(await registry.isDesignRelay(peer,ptr,lookup)).toBe(service==='konektag-web-design');
   expect(await registry.isSearchRelay(peer,ptr,async()=>['10.42.1.64'])).toBe(false);
 }
});
it('queries active suppliers identically regardless of their Frappe demo flag',async()=>{
 for(const flags of [[0],[1],[0,1]]){
  const carriers=ticketCarriers(flags.map((is_demo,i)=>({...fixture(i),is_demo})),'FR',async()=>offer);
  const frames:object[]=[];
  const result=await visitSuppliers(carriers,q,signal,f=>frames.push(f));
  expect(result.departures).toHaveLength(flags.length);
  expect(frames[0]).toMatchObject({demo:flags.includes(1)});
 }
});
it('uses each configured base URL and search path without a connector or naming convention',async()=>{
 const {supplierEndpoint}=await import('../../src/infrastructure/adapters/bus/supplier-http.ts');
 const calls:string[]=[];
 const carriers=ticketCarriers(['north','south'].map((id,i)=>({
   ...fixture(i),supplier_code:id,connector_code:'custom',api_url:'https://'+id+'.example.org/api/',
   k8s_secret_name:'ticket-'+id,search_path:'/routes/'+i,search_method:i?'GET':'POST',
 })), 'FR',async(s,query)=>{
   calls.push(s.search_method+' '+supplierEndpoint(s).href);
   expect((query as {country:string}).country).toBe('FR');
   return offer;
 });
 expect((await visitSuppliers(carriers,q,signal,()=>{})).departures).toHaveLength(2);
 expect(calls).toEqual(['POST https://north.example.org/api/routes/0','GET https://south.example.org/api/routes/1']);
});

it('projects only public supplier images and preserves offers across media changes', async()=>{
 const origin='https://europe.erp.konektag.eu';
 for (const path of [null,'/files/a.png','/files/b.webp',null,'/private/files/a.png','https://other.test/files/a.png','/files/../a.png']) {
   const [carrier]=ticketCarriers([{...fixture(1),marketplace_logo:path,marketplace_fleet_photo:path}],
     'FR',async()=>offer,origin);
   const {departures}=await visitSuppliers([carrier],q,signal,()=>{});
   expect(departures[0].totalPrice).toBe(50);
   const url=path?.startsWith('/files/') && !path.includes('..') ? origin+path : undefined;
   expect(departures[0].logoUrl).toBe(url);
   expect(departures[0].photoUrl).toBe(url);
   expect(departures[0].photoIndicative).toBe(url ? true : undefined);
 }
});

it('refreshes media once per site after 60s and supports pre-migration sites', async()=>{
 vi.stubEnv('MARKETPLACE_TRANSACTION_MERCHANTS',JSON.stringify({'konektag-fr':{site:'MEDIA'}}));
 vi.stubEnv('MARKETPLACE_FRAPPE_MEDIA_URL','https://europe.erp.konektag.eu');
 vi.stubEnv('MARKETPLACE_FRAPPE_MEDIA_API_KEY','fixture');
 vi.stubEnv('MARKETPLACE_FRAPPE_MEDIA_API_SECRET','fixture');
 const resolve=sites.resolveKonektagSite;
 vi.spyOn(sites,'resolveKonektagSite').mockImplementation(code=>resolve(code,{database:{query:async()=>({rows:[{payment_country:code}]})}}));
 let logo:string|null=null;
 const read=vi.fn(async()=>Response.json({data:[{...fixture(1),marketplace_logo:logo}]}));
 read.mockResolvedValueOnce(Response.json({},{status:403}));
 vi.stubGlobal('fetch',read);
 const now=vi.spyOn(Date,'now').mockReturnValue(1000);
 const first=await discoverSuppliers('FR',signal);
 expect(first).toHaveLength(1);
 expect(read).toHaveBeenCalledTimes(2);
 for(const [index,path] of ['/files/a.png','/files/b.png',null].entries()){
   logo=path;
   now.mockReturnValue(60999+index*60000);
   await discoverSuppliers('FR',signal);
   expect(read).toHaveBeenCalledTimes(2+index);
   now.mockReturnValue(61000+index*60000);
   await discoverSuppliers('FR',signal);
   expect(read).toHaveBeenCalledTimes(3+index);
 }
});

it('keeps the previous relay response unchanged for JSON and SSE on a shared directory',async()=>{
 const carriers=ticketCarriers([{...fixture(1),marketplace_logo:'/files/logo.png'}],'FR',async()=>offer,'https://europe.erp.konektag.eu');
 vi.spyOn(registry,'isSearchRelay').mockResolvedValue(true);
 vi.spyOn(suppliers,'discoverSuppliers').mockResolvedValue(carriers);
 for (const accept of ['application/json','text/event-stream']) {
   expect(await (await call('FR',accept,true)).text()).toContain('/files/logo.png');
   expect(await (await call('FR',accept)).text()).not.toContain('logoUrl');
 }
});

it('uses only supplier confirmations and vehicle photo, with a fleet fallback', async()=>{
 const origin='https://europe.erp.konektag.eu';
 const [carrier]=ticketCarriers([{...fixture(1),marketplace_fleet_photo:'/files/fleet.png'}],
   'FR',async()=>({...offer,departures:[
     {...offer.departures[0],wifi:true,usb_charging:'yes',photoUrl:'/assets/bus/coach-blue.webp',photoIndicative:false},
     {...offer.departures[0],reference:'a2',amenities:{usb_charging:1},photoUrl:'https://other.invalid/private/a.png'},
     {...offer.departures[0],reference:'a3'},
   ]}),origin);
 const {departures:d}=await carrier.search(q,signal,true);
 expect(d[0]).toMatchObject({photoUrl:'/assets/bus/coach-blue.webp',photoIndicative:false,amenities:{usb_charging:false,wifi:true}});
 expect(d[1]).toMatchObject({photoIndicative:true,photoUrl:origin+'/files/fleet.png',amenities:{wifi:false,usb_charging:true}});
 expect(Object.values(d[2].amenities!)).not.toContain(true);
 expect((await carrier.search(q,signal)).departures[0]).not.toHaveProperty('amenities');
});
