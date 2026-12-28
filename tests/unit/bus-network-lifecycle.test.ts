import { ticketMessage } from '../../src/infrastructure/adapters/bus/ticket-mail.ts';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ticketCarriers, type SupplierPost } from '../../src/infrastructure/adapters/bus/ticket-suppliers.ts';
import { openNetwork } from '../../src/infrastructure/adapters/bus/network-journey.ts';
import { journey } from '../../src/api/bus-journey.ts';
import * as registry from '../../src/infrastructure/adapters/bus/registry.ts';
import { BusProviders } from '../../src/application/bus/providers.ts';
import { konektagTimezones, type KonektagCountry } from '../../src/application/shared/konektag-site.ts';
import { localDossier } from '../../src/infrastructure/adapters/bus/dossier.ts';

const dir=mkdtempSync(join(tmpdir(),'ticket-networks-'));
const db=new DatabaseSync(':memory:');
const server=createServer();
const owner='a'.repeat(64);
const key=randomBytes(32).toString('hex');
const routes={
 CG:['cg','Pointe-Noire','Brazzaville','XAF',15000],
 FR:['eu','Paris','Lyon','EUR',35],
 LB:['lb','Beyrouth','Tripoli','LBP',450000],
} as const;
beforeAll(async()=>{
 vi.stubEnv('BUS_SANDBOX_WEBHOOK_SECRET',key);
 vi.stubEnv('BUS_SANDBOX_DELAY_MS','0');
 const modulePath='../../services/ticket-simulator/service.mjs';
 const {handler}=await import(modulePath);
 server.on('request',handler(db,(id:string)=>[id,key]));
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
});
afterAll(()=>{vi.unstubAllEnvs();server.close();db.close();rmSync(dir,{recursive:true,force:true})});

const post:SupplierPost=async(s,body,signal,path=s.search_path,token)=>{
 const address=server.address() as {port:number};
 const r=await fetch('http://127.0.0.1:'+address.port+'/'+s.supplier_code+path,{
  method:'POST',signal,body:JSON.stringify(body),headers:{'content-type':'application/json',
  'x-api-key':s.supplier_code,'x-api-secret':key,'idempotency-key':token??'no-token'}});
 if(!r.ok) throw Error('HTTP '+r.status);
 return r.json();
};
async function network(code:string){
 const country=code as KonektagCountry;
 const [region,,,currency]=routes[country];
 const id='demo-'+region+'-bus';
 const carriers=ticketCarriers([{supplier_code:id,display_name:'Démo '+country,sort_order:1,
   api_url:'https://ticket-simulator.konektag-api.svc.cluster.local/'+id,
   connector_code:'ticket-simulator',search_method:'POST',search_path:'/v1/search',booking_path:'/v1/bookings',
   auth_mode:'API Key and Secret',k8s_secret_name:'ticket-'+id,api_key_name:'api-key',api_secret_name:'api-secret',
   timeout_seconds:10,currency,enabled:1,is_demo:1,country_code:country,ticket_category:'Transport'}],country,post);
 return openNetwork({route:{site:region.toUpperCase(),residenceCountry:country,paymentCountry:country,
  timezone:konektagTimezones[country],slug:'konektag-'+region},carriers},dir);
}
let design=false, publicWeb=false;
async function call(op:Parameters<typeof journey>[0],params:Record<string,string>,data?:object,user=owner,status=200){
 const url=new URL('https://api.test/api/public/bus/'+op+'?'+new URLSearchParams(params));
 const request=new Request(url,{method:data?'POST':'GET',headers:{'x-bus-owner':user,'x-bus-account':'1'},
 body:data?JSON.stringify(data):undefined});
 const response=await journey(op,async()=>design||publicWeb?undefined:new BusProviders([]),network)({url,request,clientAddress:'test'} as any);
 const result=await response.json();
 expect(response.status,JSON.stringify(result)).toBe(status);
 return result;
}
for(const country of ['CG','FR','LB'] as const) it(country+' rechecks price, holds, pays once and issues one ticket per traveller',async()=>{
 design=country==='FR';
 publicWeb=country==='LB';
 vi.spyOn(registry,'isPublicRelay').mockResolvedValue(publicWeb);
 vi.spyOn(registry,'isDesignRelay').mockResolvedValue(design);
 const [region,origin,destination,currency,unitPrice]=routes[country];
 const id='demo-'+region+'-bus';
 const date='2099-12-24';
 const reference=id+'~'+id+':0:'+date;
 const q={country,origin,destination,date,travelers:'2',reference};
 const wrong=country==='CG'?'LB':'CG';
 const quote=await call('prices',q);
 expect(quote).toMatchObject({currency,unitPrice,totalPrice:unitPrice*2,country});
 await call('prices',{...q,country:wrong},undefined,owner,404);
 const hold=await call('holds',{},q,owner,201);
 expect(hold.query.country).toBe(country);
 // This database belongs exclusively to the HTTP supplier, outside the order store.
 const inventory=db.prepare('SELECT seats FROM holds WHERE supplier=? AND ref=?');
 expect(inventory.get(id,reference.split('~')[1])?.seats).toBe(2);
 expect((await call('prices',q)).availableSeats).toEqual(quote.availableSeats-2);
 const order={country,holdReference:hold.holdReference,checkoutRequired:true,passengers:['Test A','Test B'],email:'test@example.invalid'};
 await call('orders',{}, {...order,country:wrong},owner,404);
 await call('orders',{},order,'b'.repeat(64),404);
 const pending=await call('orders',{},order);
 expect(pending.status).toEqual('awaiting_payment');
 const {orderReference}=pending;
 const checkout=new URL(pending.checkoutUrl);
 expect(checkout.hostname).toBe(publicWeb?'www.konektag.eu':design?'design.konektag.eu':'dev.konektag.eu');
 const checkoutSession=checkout.searchParams.get('session')!;
 const preview={checkoutSession,confirmPayment:false};
 expect(await call('orders',{country},preview)).toMatchObject({orderReference,currency,amount:unitPrice*2});
 await call('orders',{country},{...preview,checkoutSession:checkoutSession+'x'},owner,400);
 await call('orders',{country},preview,'b'.repeat(64),404);
 await call('orders',{country:wrong},preview,owner,400);
 const notification=JSON.stringify({id:orderReference.split('~')[1],amount:unitPrice*2,currency,
   reference:'receipt-'+country,timestamp:Date.now()});
 const signature=createHmac('sha256',key).update('paid:'+notification).digest('hex');
 await call('orders',{country},{notification,signature:'invalid'},owner,400);
 await call('orders',{country:wrong},{notification,signature},owner,404);
 for(let i=0;i<2;i++) await call('orders',{country},country==='CG'?{notification,signature}:{checkoutSession,confirmPayment:true});
 const url=new URL('https://api.test/api/public/bus/orders?country='+country);
 const request=new Request(url,{method:'POST',headers:{'x-bus-owner':owner,accept:'application/pdf'},body:JSON.stringify({orderReference})});
 const pdf=await journey('orders',async()=>design||publicWeb?undefined:new BusProviders([]),network)({url,request,clientAddress:'test'} as any);
 expect(pdf.headers.get('content-type')).toBe('application/pdf');
 expect(Buffer.from(await pdf.arrayBuffer()).subarray(0,4).toString()).toBe('%PDF');
 const confirmed=await call('orders',{}, {country,orderReference});
 expect(confirmed.tickets).toHaveLength(2);
 expect(inventory.get(id,reference.split('~')[1])).toBeUndefined();
 expect(db.prepare('SELECT count(*) n FROM reservations WHERE supplier=? AND ref=? AND seats=2')
   .get(id,reference.split('~')[1])?.n).toBe(1);
 expect(confirmed.departure.totalPrice).toBe(unitPrice*2);
 expect(confirmed.tickets[0].reference.startsWith(id+'~DEMO-')).toBe(true);
 expect((await call('prices',q)).availableSeats).toBe(quote.availableSeats-2);
 expect((await call('trips',{country})).upcoming).toHaveLength(1);
 expect((await call('trips',{country},undefined,'c'.repeat(64))).upcoming).toHaveLength(0);
 const file=readdirSync(dir).find(n=>n.endsWith(id+'.sqlite'))!;
 const store=new DatabaseSync(join(dir,file),{readOnly:true});
 const token=id+'~'+String(store.prepare('SELECT pending_token FROM bus_mail').get()!.pending_token);
 store.close();
 await call('tickets',{}, {country:wrong,token},owner,404);
 await call('tickets',{}, {country,token},'b'.repeat(64),403);
 const tickets=await call('tickets',{}, {country,token});
 expect(tickets.tickets).toEqual(confirmed.tickets);
 const message=ticketMessage(tickets,orderReference,token);
 expect(message.subject.includes('[TEST]')).toBe(!publicWeb);
 expect(message.html).toContain(checkout.origin+'/marketplace/bus/billets/');
 expect(message.html).toContain('ne permettent pas de voyager');
 expect(localDossier(tickets,orderReference,'fr').bytes.includes(Buffer.from('TEST').toString('hex').toUpperCase())).toBe(!publicWeb);
 expect(localDossier(tickets,orderReference,'fr').bytes.slice(0,4).toString()).toBe('%PDF');
 await call('retry',{}, {country:wrong,holdReference:hold.holdReference},owner,404);
 expect(await call('retry',{}, {country,holdReference:hold.holdReference})).toEqual({emailStatus:'pending'});
});
it('rejects duplicate or malformed markets and incomplete price requests',async()=>{
 design=false; publicWeb=false; vi.restoreAllMocks();
 await call('orders',{country:'FR'},{country:'CG'},owner,400);
 await call('trips',{country:'EUROPE'},undefined,owner,400);
 await call('prices',{},undefined,owner,400);
});
