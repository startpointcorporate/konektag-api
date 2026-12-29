import { randomUUID, timingSafeEqual } from 'node:crypto';
import { realpathSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import networks from './providers.json' with { type: 'json' };

export const suppliers = new Map(Object.entries(networks).flatMap(([region, route]) =>
  ['bus','express','voyages'].map((suffix, index) => [
    `demo-${region}-${suffix}`, { ...route, country: region === 'eu' ? 'FR' : region.toUpperCase(), index, carrier: route.names[index],
      price: route.prices[index], hour: [7,10,14][index], capacity: [8,12,6][index] }
  ])));

// Explicit fixtures for individual scheduled services, independent of the carrier name.
export function demoDetails(index,date) {
  const alternate = Number(date.slice(-2))%2===1;
  return [
    {photoUrl:alternate?'/assets/bus/coach-orange.webp':'/assets/bus/coach-blue.webp',photoIndicative:false,
      amenities:{air_conditioning:true,wifi:true,usb_charging:!alternate,reclining_seats:true}},
    {photoUrl:'/assets/bus/coach-orange.webp',photoIndicative:true,
      amenities:{air_conditioning:true,onboard_toilets:true}},
    {amenities:{usb_charging:true,reclining_seats:true}},
  ][index];
}

const normalize = s => s.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().trim().replace(/[- ]+/g,' ');
function departure(date, hour, timeZone) {
  const local = Date.parse(date + 'T' + String(hour).padStart(2,'0') + ':00:00Z');
  const fmt = new Intl.DateTimeFormat('en-GB',{timeZone,hour:'2-digit',hourCycle:'h23'});
  return local + (hour - Number(fmt.format(local))) * 3600000;
}
function equal(a,b) {
  if (!a || !b || typeof a !== 'string') return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x,y);
}

export function handler(db, credentials, now = Date.now) {
  db.exec(`CREATE TABLE IF NOT EXISTS reservations(
    supplier TEXT, token TEXT, ref TEXT, seats INTEGER, booking TEXT UNIQUE,
    cancelled INTEGER DEFAULT 0, expires INTEGER, PRIMARY KEY(supplier,token))`);
  db.exec(`CREATE TABLE IF NOT EXISTS holds(
    supplier TEXT, token TEXT, ref TEXT, seats INTEGER, deadline INTEGER, amount INTEGER,
    currency TEXT, PRIMARY KEY(supplier,token))`);
  const used = db.prepare(`SELECT coalesce(sum(seats),0) n FROM (
    SELECT seats FROM reservations WHERE ref=? AND cancelled=0
    UNION ALL SELECT seats FROM holds WHERE ref=? AND deadline>?)`);
  const lock = db.prepare('INSERT INTO holds VALUES (?,?,?,?,?,?,?)');
  const held = db.prepare('SELECT * FROM holds WHERE supplier=? AND token=?');
  const release = db.prepare('DELETE FROM holds WHERE supplier=? AND token=?');
  const clean = db.prepare('DELETE FROM holds WHERE deadline<?');
  const find = db.prepare('SELECT * FROM reservations WHERE supplier=? AND token=?');
  const cancel = db.prepare('UPDATE reservations SET cancelled=1 WHERE supplier=? AND booking=?');
  const insert = db.prepare('INSERT INTO reservations(supplier,token,ref,seats,booking,expires) VALUES(?,?,?,?,?,?)');
  const purge = db.prepare('DELETE FROM reservations WHERE expires < ?');
  return async (req,res) => {
    const send = (status, data) => {
      res.writeHead(status, {'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify({demo:true,...data}));
    };
    const fail = (status,error) => send(status,{error});
    try {
      if (req.method === 'GET' && req.url === '/health') return send(200,{suppliers:suppliers.size});
      const match = /^\/([a-z-]+)\/v1\/(search|holds|bookings|cancellations)$/.exec(req.url);
      if (!match || !suppliers.has(match[1])) return fail(404,'NOT_FOUND');
      const [,id,op] = match, p = suppliers.get(id);
      if (req.method !== 'POST') return fail(405,'POST_REQUIRED');
      const [key,secret] = credentials(id);
      if (!equal(req.headers['x-api-key'],key) || !equal(req.headers['x-api-secret'],secret))
        return fail(401,'UNAUTHORIZED');
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return fail(415,'JSON_REQUIRED');
      let raw = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 8192) return fail(413,'TOO_LARGE');
      }
      let body;
      try { body = JSON.parse(raw); } catch { return fail(400,'INVALID_JSON'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400,'INVALID_REQUEST');
      if (body.country !== undefined && body.country !== p.country) return fail(400,'INVALID_COUNTRY');
      const {origin,destination,date,travelers,scenario='success',reference,bookingReference} = body;
      const timestamp = now();
      purge.run(timestamp);
      clean.run(timestamp-86400000);
      if (op === 'cancellations') {
        if (typeof bookingReference !== 'string' || !cancel.run(id,bookingReference).changes)
          return fail(404,'UNKNOWN_BOOKING');
        return send(200,{bookingReference,status:'cancelled'});
      }
      if (![origin,destination].every(s => typeof s === 'string' && s.trim() && s.length <= 100)
          || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)
          || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date
          || !Number.isInteger(travelers) || travelers < 1 || travelers > 20
          || !['success','partial','empty','unavailable'].includes(scenario))
        return fail(400,'INVALID_REQUEST');
      const cities = p.cities.map(normalize);
      const from = cities.indexOf(normalize(origin)), to = cities.indexOf(normalize(destination));
      const start = departure(date,p.hour,p.zone), end = start + p.duration * 60000;
      const ref = `${id}:${from}:${date}`;
      const valid = from >= 0 && to >= 0 && from !== to;
      // One replica, synchronous SQLite writes. No await between inventory check and insert.
      const availableSeats = p.capacity - used.get(ref,ref,timestamp).n;
      if (op === 'search') {
        if (scenario === 'unavailable') return fail(503,'SUPPLIER_UNAVAILABLE');
        const partial = scenario === 'partial';
        const departures = valid && start > timestamp && scenario !== 'empty' && availableSeats >= travelers
          ? [{...demoDetails(p.index,date),reference:ref,carrier:p.carrier,departureTime:new Date(start).toISOString(),
              arrivalTime:new Date(end).toISOString(),boardingPoint:p.cities[from],arrivalPoint:p.cities[to],
              availableSeats,currency:p.currency,unitPrice:p.price}] : [];
        return send(200,{departures,partial,warnings:partial ? ['DEMO_PARTIAL'] : []});
      }
      const token = req.headers['idempotency-key'];
      if (!valid || reference !== ref || typeof token !== 'string' || !/^[\w-]{8,100}$/.test(token))
        return fail(400,'INVALID_BOOKING');
      const amount = travelers*p.price;
      if (op === 'holds') {
        if (body.totalPrice !== amount || body.currency !== p.currency) return fail(409,'PRICE_CHANGED');
        const prior = held.get(id,token);
        if (prior && (prior.ref!==ref || prior.seats!==travelers)) return fail(409,'KEY_REUSED');
        if (!prior && (start<=timestamp || availableSeats<travelers)) return fail(409,'UNAVAILABLE');
        const deadline = prior?.deadline ?? Math.min(start,timestamp+(body.short===true ? 5000 : 600000));
        if (!prior) lock.run(id,token,ref,travelers,deadline,amount,p.currency);
        return send(prior ? 200 : 201,{reference:ref,expiresAt:new Date(deadline).toISOString(),
          totalPrice:amount,currency:p.currency,holdReference:token});
      }
      const old = find.get(id,token);
      if (old && (old.ref !== ref || old.seats !== travelers)) return fail(409,'KEY_REUSED');
      const block = typeof body.holdReference==='string' ? held.get(id,body.holdReference) : undefined;
      if (!old && body.holdReference !== undefined && (!block || block.ref!==ref ||
          block.seats!==travelers || block.amount!==body.totalPrice || block.currency!==body.currency ||
          amount!==block.amount || p.currency!==block.currency)) return fail(409,'INVALID_HOLD');
      const reserved = block && block.deadline>timestamp;
      if (!old && !reserved && (start <= timestamp || availableSeats < travelers)) return fail(409,'UNAVAILABLE');
      const booking = old?.booking ?? 'DEMO-' + randomUUID();
      if (!old) {
        db.exec('BEGIN IMMEDIATE');
        try {
          if (block) release.run(id,body.holdReference);
          insert.run(id,token,ref,travelers,booking,end + 86400000);
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      }
      return send(old ? 200 : 201,{bookingReference:booking,reference:ref,
        tickets:old?.cancelled ? [] : Array.from({length:travelers},(_,i)=>booking+'-'+(i+1)),
        status:old?.cancelled ? 'cancelled' : 'confirmed',currency:p.currency,totalPrice:p.price*travelers});
    } catch { return fail(500,'SIMULATOR_ERROR'); }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const read = path => readFileSync('/run/simulator/'+path,'utf8').trim();
  const credentials = id => ['api-key','api-secret'].map(name=>read(id+'/'+name));
  for (const id of suppliers.keys()) if (credentials(id).some(value=>!value)) throw Error('Missing credential');
  const server = createServer({cert:read('tls.crt'),key:read('tls.key'),requestTimeout:10000},
    handler(new DatabaseSync('/data/simulator.db'),credentials));
  server.listen(8443,'0.0.0.0');
}
