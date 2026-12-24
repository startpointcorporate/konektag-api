import type { BusProviderResult, BusSearchRequest } from './contracts.ts';
import { BusSearchService } from './search-service.ts';

export interface Carrier {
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
