import type { RouteHandler } from './http.ts';
import { BusFailure, BusSearchUnavailableError } from '../application/bus/contracts.ts';
import { providersFor } from '../infrastructure/adapters/bus/registry.ts';
import { parseRequest } from './routes/public/bus/search.ts';

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { 'cache-control': 'private, no-store' } });
export function journey(
  operation: 'holds' | 'orders' | 'trips' | 'tickets' | 'retry',
  resolve = providersFor,
): RouteHandler {
  return async (ctx) => {
    const provider = await resolve(ctx.clientAddress);
    if (!provider) return json({ error: 'BUS_SEARCH_UNAVAILABLE' }, 503);
    const owner = ctx.request.headers.get('x-bus-owner') || '';
    if (!/^[0-9a-f]{64}$/.test(owner)) return json({ error: 'UNAUTHENTICATED' }, 401);
    try {
      if (operation === 'trips') return json(await provider.trips(owner));
      const data = await ctx.request.json().catch(() => null);
      if (!data || typeof data !== 'object' || Array.isArray(data))
        throw new BusFailure(400, 'INVALID_REQUEST');
      if (operation === 'tickets') {
        if (typeof data.token !== 'string' || Object.keys(data).length !== 1)
          throw new BusFailure(404, 'TICKETS_NOT_FOUND');
        return json(await provider.tickets(owner, data.token));
      }
      if (operation === 'retry') {
        if (typeof data.holdReference !== 'string' || Object.keys(data).length !== 1)
          throw new BusFailure(400, 'INVALID_REQUEST');
        return json({ emailStatus: await provider.retry(owner, data.holdReference) });
      }
      if (operation === 'orders') {
        const account = ctx.request.headers.get('x-bus-account') === '1';
        const email = typeof data.email === 'string' ? data.email.trim() : '';
        if (email.length > 254 || !/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(email))
          throw new BusFailure(400, 'INVALID_EMAIL');
        const { holdReference, passengers } = data;
        if (
          typeof holdReference !== 'string' ||
          !Array.isArray(passengers) ||
          !passengers.length ||
          passengers.length > 20 ||
          passengers.some(
            (n) => typeof n !== 'string' || n.trim().length < 2 || n.length > 80 || /[\x00-\x1F]/.test(n),
          ) ||
          Object.keys(data).some((k) => !['holdReference', 'passengers', 'email'].includes(k))
        )
          throw new BusFailure(400, 'INVALID_PASSENGERS');
        return json(
          await provider.confirm(
            owner,
            holdReference,
            passengers.map((n: string) => n.trim()),
            { email, account },
          ),
        );
      }
      const { reference, short, ...fields } = data;
      if (
        typeof reference !== 'string' ||
        (short !== undefined && typeof short !== 'boolean') ||
        Object.values(fields).some((v) => typeof v !== 'string' && typeof v !== 'number')
      )
        throw new BusFailure(400, 'INVALID_REQUEST');
      const url = new URL(ctx.url);
      url.search = new URLSearchParams(fields).toString();
      const query = parseRequest(url);
      if (query instanceof Response) return query;
      return json(await provider.hold(owner, query, reference, short === true), 201);
    } catch (error) {
      if (error instanceof BusFailure) return json({ error: error.code }, error.status);
      if (error instanceof BusSearchUnavailableError) return json({ error: error.code }, 503);
      return json({ error: 'BUS_PROVIDER_UNAVAILABLE' }, 503);
    }
  };
}
