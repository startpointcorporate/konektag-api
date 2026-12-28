import type { BusProviderResult, BusSearchRequest } from './contracts.ts';
import { BusSearchService } from './search-service.ts';

export interface Carrier {
  demo?: boolean;
  id: string;
  name: string;
  provider: string;
  timeoutMs: number;
  search(query: BusSearchRequest, signal: AbortSignal): Promise<BusProviderResult>;
}

export function progress(carriers: Carrier[], query: BusSearchRequest, demo: boolean, budget = 6500) {
  const cancelled = new AbortController();
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      function send(event: object) {
        if (!cancelled.signal.aborted)
          controller.enqueue(encoder.encode('data: ' + JSON.stringify(event) + '\n\n'));
      }
      const deadline = AbortSignal.timeout(budget);
      send({ type: 'start', demo, carriers: carriers.map(({ id, name }) => ({ id, name })) });
      let partial = false;
      await Promise.all(carriers.map(async carrier => {
        const { id, provider } = carrier;
        const signal = AbortSignal.any([cancelled.signal, deadline, AbortSignal.timeout(carrier.timeoutMs)]);
        const expired = new Promise<never>((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        try {
          const service = new BusSearchService({ id, search: q => carrier.search(q, signal) }, demo);
          const result = await Promise.race([service.search(query), expired]);
          partial ||= result.status === 'partial';
          const departures = result.departures.map(d => ({ ...d, reference: provider + '~' + d.reference }));
          send({ type: 'result', id, state: departures.length ? 'offers' : 'empty', departures });
        } catch {
          partial = true;
          send({ type: 'result', id, state: signal.aborted ? 'timeout' : 'error', departures: [] });
        }
      }));
      if (!cancelled.signal.aborted) {
        send({ type: 'done', partial });
        controller.close();
      }
    },
    cancel() { cancelled.abort(); },
  });
  return new Response(body, { headers: {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'private, no-store, no-transform',
    'X-Accel-Buffering': 'no', Vary: 'Accept',
  } });
}

// Country-based searches share the same ordered execution for JSON and SSE.
export async function visitSuppliers(carriers: Carrier[], query: BusSearchRequest, signal: AbortSignal,
  emit: (frame: object) => void, budget = 6500) {
  const deadline = AbortSignal.timeout(budget);
  const departures: import('./contracts.ts').BusDeparture[] = [];
  let failed = 0;
  let partial = false;
  emit({type:'start',demo:carriers.some(c=>c.demo),sequential:true,carriers:carriers.map(({id,name})=>({id,name}))});
  for (const [index,carrier] of carriers.entries()) {
    signal.throwIfAborted();
    const id = carrier.id;
    const active = AbortSignal.any([signal,deadline,AbortSignal.timeout(carrier.timeoutMs)]);
    const step = {id,index:index+1,total:carriers.length};
    let abort!: () => void;
    try {
      active.throwIfAborted();
      emit({type:'searching',...step});
      const expired = new Promise<never>((_,reject)=>{
        abort = ()=>reject(active.reason);
        active.addEventListener('abort',abort,{once:true});
      });
      const service = new BusSearchService({id,search:q=>carrier.search(q,active)},carrier.demo);
      const result = await Promise.race([service.search(query),expired]);
      partial ||= result.status === 'partial';
      const offers = result.departures.map(d=>({...d,reference:id+'~'+d.reference}));
      departures.push(...offers);
      emit({type:'result',...step,state:offers.length?'offers':'empty',departures:offers});
    } catch {
      signal.throwIfAborted();
      failed++;
      partial = true;
      emit({type:'result',...step,state:active.aborted?'timeout':'error',departures:[]});
    } finally {
      if (abort) active.removeEventListener('abort',abort);
    }
  }
  const unavailable = failed > 0 && failed === carriers.length;
  emit({type:'done',partial,unavailable,completed:carriers.length,failed});
  departures.sort((a,b)=>Date.parse(a.departureTime)-Date.parse(b.departureTime));
  return {unavailable,departures,partial};
}

export function supplierStream(carriers: Carrier[], query: BusSearchRequest, request: AbortSignal) {
  const cancel = new AbortController();
  const signal = AbortSignal.any([request,cancel.signal]);
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        await visitSuppliers(carriers,query,signal,frame=>{
          if (!signal.aborted) controller.enqueue(encoder.encode('data: '+JSON.stringify(frame)+'\n\n'));
        });
      } finally {
        if (!cancel.signal.aborted) controller.close();
      }
    },
    cancel() { cancel.abort(); },
  });
  return new Response(body,{headers:{'Content-Type':'text/event-stream','Cache-Control':'private, no-store, no-transform',
    'X-Accel-Buffering':'no',Vary:'Accept'}});
}
