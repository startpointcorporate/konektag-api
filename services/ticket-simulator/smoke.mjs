// Run via kubectl exec in the simulator container. Secrets stay in mounted files.
import {readFileSync} from 'node:fs';
import {request} from 'node:https';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
const read=p=>readFileSync('/run/simulator/'+p,'utf8').trim();
const routes=JSON.parse(readFileSync('/sim/providers.json'));
function post(id,operation,query,expected,as=id){
  return new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port:8443,servername:'ticket-simulator.konektag-api.svc.cluster.local',
      ca:read('tls.crt'),method:'POST',path:'/'+id+'/v1/'+operation,headers:{
        'content-type':'application/json','x-api-key':read(as+'/api-key'),
        'x-api-secret':read(as+'/api-secret'),'idempotency-key':randomUUID()}},res=>{
      let text='';
      res.on('data',chunk=>text+=chunk);
      res.on('end',()=>{
        if(res.statusCode!==expected) return reject(Error(id+' '+operation+' '+res.statusCode));
        resolve(JSON.parse(text));
      });
    });
    req.on('error',reject);req.end(JSON.stringify(query));
  });
}
for(const [region,route] of Object.entries(routes)){
  for(const [index,suffix] of ['bus','express','voyages'].entries()){
    const id='demo-'+region+'-'+suffix;
    const q={origin:route.cities[0],destination:route.cities[1],travelers:2,
      date:new Date(Date.now()+7*86400000).toISOString().slice(0,10)};
    await post(id,'search',q,401,id==='demo-cg-bus'?'demo-eu-bus':'demo-cg-bus');
    const [offer]=(await post(id,'search',q,200)).departures;
    assert.equal(offer.carrier,route.names[index]);
    assert.equal(offer.currency,route.currency);
    const order=await post(id,'bookings',{...q,reference:offer.reference},201);
    assert.equal(order.totalPrice,route.prices[index]*2);
    await post(id,'cancellations',{bookingReference:order.bookingReference},200);
    assert.equal((await post(id,'search',q,200)).departures[0].availableSeats,offer.availableSeats);
    console.log(id,offer.carrier,offer.unitPrice,offer.currency,'PASS');
  }
}
