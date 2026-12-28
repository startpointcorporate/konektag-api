import { KonektagSiteError, konektagSiteErrorStatus } from '../application/shared/konektag-site.ts';
import type { RouteHandler } from './http.ts';
import { BusFailure, BusSearchUnavailableError } from '../application/bus/contracts.ts';
import { networkJourney } from '../infrastructure/adapters/bus/network-journey.ts';
import { checkoutReceipt } from '../infrastructure/adapters/bus/payments.ts';
import { localDossier } from '../infrastructure/adapters/bus/dossier.ts';
import { bookingOrigin } from '../application/bus/web-origin.ts';
import { isPublicRelay, isDesignRelay, providersFor } from '../infrastructure/adapters/bus/registry.ts';
import { parseRequest, validDate } from './routes/public/bus/search.ts';

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { 'cache-control': 'private, no-store' } });
export function journey(
  operation: 'prices' | 'holds' | 'orders' | 'trips' | 'tickets' | 'retry',
  resolve = providersFor,
  network = networkJourney,
): RouteHandler {
  return async (ctx) => {
    const legacy = await resolve(ctx.clientAddress);
    const design = !legacy && await isDesignRelay(ctx.clientAddress);
    const publicWeb = !legacy && !design && await isPublicRelay(ctx.clientAddress);
    if (!legacy && !design && !publicWeb) return json({ error: 'BUS_SEARCH_UNAVAILABLE' }, 503);
    const owner = ctx.request.headers.get('x-bus-owner') || '';
    if (!/^[0-9a-f]{64}$/.test(owner)) return json({ error: 'UNAUTHENTICATED' }, 401);
    let scoped: Awaited<ReturnType<typeof networkJourney>> | undefined;
    try {
      const params=ctx.url.searchParams;
      const isRead=operation==='trips' || operation==='prices';
      const data=isRead ? {} : await ctx.request.json().catch(()=>null);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BusFailure(400,'INVALID_REQUEST');
      const bodyCountry=Object.hasOwn(data,'country');
      if (params.getAll('country').length>1 || (bodyCountry && params.has('country')))
        throw new BusFailure(400,'INVALID_COUNTRY');
      const raw=bodyCountry ? data.country : params.get('country');
      if (bodyCountry || params.has('country')) {
        if (typeof raw!=='string' || !/^[a-z]{2}$/i.test(raw)) throw new BusFailure(400,'INVALID_COUNTRY');
        scoped=await network(raw.toUpperCase(),ctx.request.signal);
        delete data.country;
      }
      const provider=scoped ?? legacy;
      if (!provider) return json({error:'BUS_SEARCH_UNAVAILABLE'},503);
      const present=(result:Awaited<ReturnType<typeof provider.resume>>)=>{
        if (!scoped || ctx.request.headers.get('accept')!=='application/pdf') return json(result);
        if (!('tickets' in result)) throw new BusFailure(409,'TICKETS_NOT_READY');
        const doc=localDossier(result,result.orderReference,ctx.request.headers.get('x-bus-language')==='en'?'en':'fr');
        return new Response(new Uint8Array(doc.bytes),{headers:{
          'content-type':doc.format==='pdf'?'application/pdf':'text/plain; charset=utf-8',
          'content-disposition':'attachment; filename="konektag.'+doc.format+'"','cache-control':'private, no-store',
        }});
      };
      if (operation==='prices') {
        if (!scoped) throw new BusFailure(400,'COUNTRY_REQUIRED');
        const url=new URL(ctx.url);
        const references=url.searchParams.getAll('reference');
        if (references.length!==1 || !references[0]) throw new BusFailure(400,'INVALID_REQUEST');
        url.searchParams.delete('reference');
        const q=parseRequest(url);
        if (q instanceof Response) return q;
        return json({country:String(raw).toUpperCase(),demo:true,...await scoped.quote(q,references[0])});
      }
      if (operation === 'trips') return json(await provider.trips(owner, ctx.request.headers.get('x-bus-account') === '1'));
      if (operation === 'tickets') {
        if (typeof data.token !== 'string' || Object.keys(data).length !== 1)
          throw new BusFailure(404, 'TICKETS_NOT_FOUND');
        return present(await provider.tickets(owner, data.token));
      }
      if (operation === 'retry') {
        if (typeof data.holdReference !== 'string' || Object.keys(data).length !== 1)
          throw new BusFailure(400, 'INVALID_REQUEST');
        return json({ emailStatus: await provider.retry(owner, data.holdReference) });
      }
      if (operation === 'orders') {
        if (scoped && typeof data.checkoutSession==='string' && typeof data.confirmPayment==='boolean' && Object.keys(data).length===2) {
          const receipt=checkoutReceipt(data.checkoutSession,String(raw).toUpperCase());
          const order=await scoped.resume(owner,receipt.view.orderReference);
          if (!('tickets' in order) && order.status==='awaiting_payment') {
            if (!order.checkoutUrl) throw Error('MISMATCH');
            const checkout=new URL(order.checkoutUrl);
            if (checkout.origin!==bookingOrigin({design,publicWeb}) ||
                checkout.searchParams.get('session')!==data.checkoutSession) throw Error('MISMATCH');
            if (data.confirmPayment) await scoped.webhook(receipt.body,receipt.sign());
          }
          return json(receipt.view);
        }
        if (Object.keys(data).length === 1 && typeof data.resumeLink === 'string') {
          if (ctx.request.headers.get('x-bus-account') !== '1' || !/^[a-f0-9]{16}$/.test(data.resumeLink))
            throw new BusFailure(400, 'INVALID_REQUEST');
          if (scoped) throw new BusFailure(400,'UNSUPPORTED_PAYMENT_MODE');
          provider.rememberPayment?.(owner, data.resumeLink);
          return json({ accepted: true });
        }
        if (Object.keys(data).length === 1 && typeof data.orderReference === 'string')
          return present(await provider.resume(owner, data.orderReference));
        if (
          Object.keys(data).length === 2 &&
          typeof data.notification === 'string' &&
          typeof data.signature === 'string'
        ) {
          await provider.webhook(data.notification, data.signature);
          return json({ accepted: true });
        }
        if (data.checkoutRequired !== true)
          throw new BusFailure(400, 'INVALID_REQUEST');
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
          Object.keys(data).some(
            (k) => !['holdReference', 'passengers', 'email', 'checkoutRequired'].includes(k),
          )
        )
          throw new BusFailure(400, 'INVALID_PASSENGERS');
        return json(
          await provider.checkout(
            owner,
            holdReference,
            passengers.map((n: string) => n.trim()),
            {
              ...(design && {design:true}),
              ...(publicWeb && {publicWeb:true}),
              email,
              account,
              language: ctx.request.headers.get('x-bus-language') === 'en' ? 'en' : 'fr',
            },
          ),
        );
      }
      if (typeof data.renewOrderReference === 'string' && Object.keys(data).every(k => ['renewOrderReference', 'date'].includes(k))) {
        if (ctx.request.headers.get('x-bus-account') !== '1') throw new BusFailure(401, 'UNAUTHENTICATED');
        if (data.date !== undefined && (typeof data.date !== 'string' || !validDate(data.date)))
          throw new BusFailure(400, 'INVALID_DATE');
        return json(await provider.renew(owner, data.renewOrderReference, data.date), 201);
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
      if (error instanceof KonektagSiteError)
        return json({ error: error.code }, konektagSiteErrorStatus(error));
      if (error instanceof Error) {
        if (error.message === 'EXPIRED') return json({ error: 'HOLD_EXPIRED' }, 410);
        if (['OWNER', 'UNKNOWN_ORDER'].includes(error.message))
          return json({ error: 'ORDER_NOT_FOUND' }, 404);
        if (['SIGNATURE', 'TIMESTAMP', 'MISMATCH'].includes(error.message))
          return json({ error: 'INVALID_NOTIFICATION' }, 400);
      }
      if (error instanceof BusFailure) return json({ error: error.code }, error.status);
      if (error instanceof BusSearchUnavailableError) return json({ error: error.code }, 503);
      return json({ error: 'BUS_PROVIDER_UNAVAILABLE' }, 503);
    } finally { scoped?.close(); }
  };
}
