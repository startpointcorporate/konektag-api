import { supplierStream, visitSuppliers, progress } from '../../../../application/bus/progress.ts';
import type { RouteHandler } from '../../../http.ts';
import {
  BUS_SEARCH_SCENARIOS,
  BusSearchUnavailableError,
  type BusSearchRequest,
  type BusSearchScenario,
} from '../../../../application/bus/contracts.ts';
import { BusSearchService } from '../../../../application/bus/search-service.ts';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CITY_PATTERN = /^[\p{L}][\p{L}\p{M} .'-]{1,79}$/u;
const allowedParameters = new Set(['origin', 'destination', 'date', 'travelers', 'scenario', 'country']);

function validationError(fields: Record<string, string>) {
  return Response.json({ error: 'INVALID_BUS_SEARCH', fields }, { status: 400 });
}

export function validDate(value: string) {
  if (!DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

export function parseRequest(url: URL): BusSearchRequest | Response {
  const unknown = [...url.searchParams.keys()].filter(key => !allowedParameters.has(key));
  const fields: Record<string, string> = {};
  if (unknown.length) fields.query = `Unknown parameter: ${unknown[0]}`;
  const countries = url.searchParams.getAll('country');
  if (countries.length && (countries.length !== 1 || !/^[a-z]{2}$/i.test(countries[0])))
    fields.country = 'Expected one ISO country code';
  const origin = (url.searchParams.get('origin') ?? '').trim();
  const destination = (url.searchParams.get('destination') ?? '').trim();
  const date = url.searchParams.get('date') ?? '';
  const rawTravelers = url.searchParams.get('travelers') ?? '';
  const rawScenario = url.searchParams.get('scenario') ?? 'success';
  if (!CITY_PATTERN.test(origin)) fields.origin = 'Expected a city name between 2 and 80 characters';
  if (!CITY_PATTERN.test(destination)) fields.destination = 'Expected a city name between 2 and 80 characters';
  if (origin && destination && origin.localeCompare(destination, undefined, { sensitivity: 'base' }) === 0) {
    fields.destination = 'Destination must differ from origin';
  }
  if (!validDate(date)) fields.date = 'Expected a valid YYYY-MM-DD date';
  else if (date < new Date().toISOString().slice(0, 10)) fields.date = 'Date must not be in the past';
  const travelers = Number(rawTravelers);
  if (!/^\d+$/.test(rawTravelers) || !Number.isSafeInteger(travelers) || travelers < 1 || travelers > 20) {
    fields.travelers = 'Expected an integer between 1 and 20';
  }
  if (!(BUS_SEARCH_SCENARIOS as readonly string[]).includes(rawScenario)) {
    fields.scenario = `Expected one of ${BUS_SEARCH_SCENARIOS.join(', ')}`;
  }
  if (Object.keys(fields).length) return validationError(fields);
  return { origin, destination, date, travelers, scenario: rawScenario as BusSearchScenario };
}

export function createBusSearchHandler(service?: BusSearchService): RouteHandler {
  return async ({ url }) => {
    const request = parseRequest(url);
    if (request instanceof Response) return request;
    if (!service) {
      return Response.json({ error: 'BUS_SEARCH_UNAVAILABLE', retryable: true, demo: false }, { status: 503 });
    }
    try {
      const response = await service.search(request);
      return Response.json(response, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      if (error instanceof BusSearchUnavailableError) {
        return Response.json({ error: error.code, retryable: true, demo: service.demo }, { status: 503 });
      }
      throw error;
    }
  };
}

import { discoverSuppliers, departureSuppliers } from '../../../../infrastructure/adapters/bus/ticket-suppliers.ts';
import { isSearchRelay } from '../../../../infrastructure/adapters/bus/registry.ts';
import { providersFor } from '../../../../infrastructure/adapters/bus/registry.ts';
export const GET:RouteHandler=async ctx=>{
  if (ctx.url.searchParams.has('country')) {
    const query = parseRequest(ctx.url);
    if (query instanceof Response) return query;
    const country = ctx.url.searchParams.get('country')!.toUpperCase();
    const headers = {'Cache-Control':'private, no-store', Vary:'Accept'};
    const unavailable = (demo:boolean) => Response.json({error:'BUS_SEARCH_UNAVAILABLE',retryable:true,demo},
      {status:503,headers});
    if (!(await isSearchRelay(ctx.clientAddress))) return unavailable(false);
    const signal = ctx.request.signal;
    try {
      const lookup = AbortSignal.any([signal,AbortSignal.timeout(2500)]);
      const directory = ctx.request.headers.get('x-bus-offers') === '1'
        ? await departureSuppliers(country,query.date,lookup)
        : await discoverSuppliers(country,lookup);
      // The Web relay opts in when its version supports media. Never mutate the shared directory.
      const carriers = ctx.request.headers.get('x-bus-media') === '1' ? directory : directory.map(carrier => ({
        ...carrier,
        async search(request: BusSearchRequest, abort: AbortSignal) {
          const result = await carrier.search(request,abort);
          return {...result, departures: result.departures.map(({logoUrl,photoUrl,photoIndicative,...offer})=>offer)};
        },
      }));
      lookup.throwIfAborted();
      if (ctx.request.headers.get('accept')?.includes('text/event-stream'))
        return supplierStream(carriers,query,signal);
      const result = await visitSuppliers(carriers,query,signal,()=>{});
      const demo=carriers.some(c=>c.demo);
      if (result.unavailable) return unavailable(demo);
      const {origin,destination,date,travelers} = query;
      return Response.json({demo,query:{country,origin,destination,date,travelers},
        status:result.partial?'partial':result.departures.length?'success':'empty',
        departures:result.departures,warnings:result.partial?['PARTIAL_SUPPLIER']:[]},{headers});
    } catch { return unavailable(false); }
  }
  const providers=await providersFor(ctx.clientAddress);
  if (providers && ctx.request.headers.get('accept') === 'text/event-stream') {
    const q = parseRequest(ctx.url);
    if (q instanceof Response) return q;
    const carriers = providers.carriers();
    if (carriers.length) return progress(carriers, q, true);
  }
  const response=await createBusSearchHandler(providers?new BusSearchService(providers,true):undefined)(ctx);
  response.headers.set('cache-control','private, no-store');
  return response;
}
