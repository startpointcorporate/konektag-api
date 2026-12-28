import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { handler,suppliers } from './service.mjs';
import { BusSearchService } from '../../src/application/bus/search-service.ts';

test('supplier isolation, bus contract, inventory and retries',async t=>{
  const db=new DatabaseSync(':memory:');
  let now=Date.parse('2026-01-01');
  const app=createServer(handler(db,id=>[id,'fixture-'+id],()=>now));
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
  t.after(()=>{app.close();db.close()});
  async function call(id,op,body,status=200,as=id,key='booking-1'){
    const result=await fetch('http://127.0.0.1:'+app.address().port+'/'+id+'/v1/'+op,{
      method:'POST',headers:{'content-type':'application/json','x-api-key':as,'x-api-secret':'fixture-'+as,
      'idempotency-key':key},body:JSON.stringify(body)});
    if(status===null) return result.status;
    assert.equal(result.status,status);
    return result.json();
  }
  assert.equal(suppliers.size,9);
  for(const [id,p] of suppliers){
    const query={origin:p.cities[0],destination:p.cities[1],date:'2027-07-14',travelers:3,scenario:'success'};
    const search=q=>call(id,'search',q);
    const response=await new BusSearchService({id,search},true).search(query);
    assert.equal(response.departures[0].totalPrice,p.price*3);
    assert.equal(response.departures[0].currency,p.currency);
    const reference=response.departures[0].reference;
    assert.equal((await search({...query,scenario:'empty'})).departures.length,0);
    assert.equal((await search({...query,scenario:'partial'})).partial,true);
    await call(id,'search',{...query,scenario:'unavailable'},503);
    await call(id,'search',{...query,date:'2027-02-29'},400);
    await call(id,'search',query,401,'different');
    const req={...query,reference};
    await call(id,'search',{...query,country:'ZZ'},400);
    const hold={...req,country:p.country,totalPrice:p.price*3,currency:p.currency,short:true};
    await call(id,'holds',{...hold,totalPrice:0},409);
    const blocked=await call(id,'holds',hold,201);
    assert.deepEqual(await call(id,'holds',hold),blocked);
    assert.equal((await search(query)).departures[0].availableSeats,p.capacity-3);
    assert.equal(db.prepare('SELECT seats FROM holds WHERE supplier=? AND ref=?').get(id,reference).seats,3);
    const last={...hold,travelers:p.capacity-3,totalPrice:p.price*(p.capacity-3)};
    const attempts=await Promise.all([0,1].map(i=>call(id,'holds',last,null,id,'last-seat-'+i)));
    assert.deepEqual(attempts.sort(),[201,409]);
    assert.deepEqual((await search({...query,travelers:1})).departures,[]);
    now+=6000;
    assert.equal((await search(query)).departures[0].availableSeats,p.capacity);
    const result=await call(id,'bookings',req,201);
    assert.deepEqual(await call(id,'bookings',req),result);
    await call(id,'bookings',{...req,travelers:1},409);
    assert.equal((await search(query)).departures[0].availableSeats,p.capacity-3);
    const other=id==='demo-cg-bus'?'demo-eu-bus':'demo-cg-bus';
    await call(other,'cancellations',result,404);
    await call(id,'cancellations',result);
    await call(id,'cancellations',result);
    assert.equal((await search(query)).departures[0].availableSeats,p.capacity);
    const full={...req,travelers:Math.min(p.capacity,9)};
    const race=await Promise.all([0,1].map(i=>call(id,'bookings',full,null,id,'race-key-'+i)));
    assert.deepEqual(race.sort(),[201,409]);
    assert.equal((await search({...query,origin:query.destination,destination:query.origin})).departures[0].availableSeats,p.capacity);
  }
});
