/**
 * Server-side Frappe client for marketplace transactions.
 *
 * A site is addressed by an allowlisted key (for example RESTODEMO). Its origin
 * and service token come only from MARKETPLACE_FRAPPE_<KEY>_URL / _API_KEY /
 * _API_SECRET. Public guest methods use the origin only. Nothing here is ever
 * sent to the browser.
 */

export class FrappeSiteError extends Error {
  constructor(
    readonly code: 'SITE_NOT_CONFIGURED' | 'SITE_UNAVAILABLE' | 'SITE_REJECTED',
    readonly httpStatus: number | null = null,
    readonly excType: string | null = null,
    readonly serverMessage: string | null = null,
  ) {
    super(code);
  }
}

export type Filter = [string, string, unknown];

export interface FrappeSite {
  readonly key: string;
  readonly host: string;
  list(doctype: string, filters: Filter[], fields: string[], limit?: number, orderBy?: string): Promise<any[]>;
  get(doctype: string, name: string): Promise<any>;
  insert(doctype: string, doc: Record<string, unknown>): Promise<any>;
  update(doctype: string, name: string, doc: Record<string, unknown>): Promise<any>;
  call(method: string, args: Record<string, unknown>): Promise<any>;
}

const SITE_KEY = /^[A-Z][A-Z0-9_]{1,31}$/;

/** Strips HTML and keeps a short, log-safe Frappe message for conflict detection. */
function serverMessage(body: any): string | null {
  const parts: string[] = [];
  if (typeof body?.exception === 'string') parts.push(body.exception);
  if (typeof body?._server_messages === 'string') {
    try {
      for (const raw of JSON.parse(body._server_messages)) {
        const item = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (typeof item?.message === 'string') parts.push(item.message);
      }
    } catch { /* message is optional */ }
  }
  const text = parts.join(' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 1000) : null;
}

/** The allowlisted origin of a site, from MARKETPLACE_FRAPPE_<KEY>_URL. */
function siteOrigin(key: string, env: NodeJS.ProcessEnv): URL {
  if (!SITE_KEY.test(key)) throw new FrappeSiteError('SITE_NOT_CONFIGURED');
  const origin = env[`MARKETPLACE_FRAPPE_${key}_URL`];
  if (!origin) throw new FrappeSiteError('SITE_NOT_CONFIGURED');
  let base: URL;
  try { base = new URL(origin); } catch { throw new FrappeSiteError('SITE_NOT_CONFIGURED'); }
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || base.pathname !== '/')
    throw new FrappeSiteError('SITE_NOT_CONFIGURED');
  // Plain HTTP only inside the cluster or for local tests.
  if (base.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(base.hostname) && !base.hostname.endsWith('.svc.cluster.local'))
    throw new FrappeSiteError('SITE_NOT_CONFIGURED');
  return base;
}

function transport(base: URL, authorization: string | null, fetchImpl: typeof fetch) {
  return async (method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<any> => {
    let res: Response;
    try {
      res = await fetchImpl(new URL(path, base), {
        method,
        headers: {
          Accept: 'application/json',
          // Lumen messages are matched in English; the visitor never sees them.
          'Accept-Language': 'en',
          'Content-Type': 'application/json',
          ...(authorization ? { Authorization: authorization } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
        redirect: 'manual',
      });
    } catch {
      throw new FrappeSiteError('SITE_UNAVAILABLE');
    }
    const data: any = await res.json().catch(() => null);
    if (!res.ok) {
      // 5xx/429: the site is down, in its reset window or throttling; 401: our
      // service token is wrong. None of these is the visitor's fault.
      if (res.status >= 500 || res.status === 429 || res.status === 401)
        throw new FrappeSiteError('SITE_UNAVAILABLE', res.status, data?.exc_type ?? null, serverMessage(data));
      throw new FrappeSiteError('SITE_REJECTED', res.status, data?.exc_type ?? null, serverMessage(data));
    }
    return data?.message ?? data?.data ?? data;
  };
}

const METHOD = /^[a-z_][a-z0-9_.]+$/;
const ORDER_BY = /^[a-z_][a-z0-9_]* (asc|desc)$/;

/**
 * Guest calls to whitelisted public methods of a site (allow_guest), with no
 * service token: a token's scope never extends to them by default.
 */
export interface FrappePublicSite {
  readonly key: string;
  readonly host: string;
  call(method: string, args: Record<string, unknown>): Promise<any>;
}

export function frappePublicSite(key: string, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): FrappePublicSite {
  const base = siteOrigin(key, env);
  const run = transport(base, null, fetchImpl);
  return {
    key,
    host: base.hostname,
    call: async (method, args) => {
      if (!METHOD.test(method)) throw new FrappeSiteError('SITE_NOT_CONFIGURED');
      return run('POST', '/api/method/' + method, args);
    },
  };
}

export function frappeSite(key: string, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): FrappeSite {
  const base = siteOrigin(key, env);
  const prefix = `MARKETPLACE_FRAPPE_${key}_`;
  const apiKey = env[prefix + 'API_KEY'];
  const apiSecret = env[prefix + 'API_SECRET'];
  if (!apiKey || !apiSecret) throw new FrappeSiteError('SITE_NOT_CONFIGURED');
  const run = transport(base, `token ${apiKey}:${apiSecret}`, fetchImpl);
  const resource = (doctype: string) => '/api/resource/' + encodeURIComponent(doctype);
  return {
    key,
    host: base.hostname,
    list: (doctype, filters, fields, limit = 500, orderBy) => {
      const q = new URLSearchParams({ filters: JSON.stringify(filters), fields: JSON.stringify(fields), limit_page_length: String(limit) });
      if (orderBy !== undefined) {
        if (!ORDER_BY.test(orderBy)) throw new FrappeSiteError('SITE_NOT_CONFIGURED');
        q.set('order_by', orderBy);
      }
      return run('GET', resource(doctype) + '?' + q);
    },
    get: (doctype, name) => run('GET', resource(doctype) + '/' + encodeURIComponent(name)),
    insert: (doctype, doc) => run('POST', resource(doctype), { doctype, ...doc }),
    update: (doctype, name, doc) => run('PUT', resource(doctype) + '/' + encodeURIComponent(name), doc),
    call: async (method, args) => {
      if (!METHOD.test(method)) throw new FrappeSiteError('SITE_NOT_CONFIGURED');
      if (method === 'konektag_360.ticketing.it.list_requests' || method === 'konektag_360.ticketing.it.detail') {
        const query = method.endsWith('.detail') ? '?name=' + encodeURIComponent(String(args.name)) : '';
        return run('GET', '/api/method/' + method + query);
      }
      return run('POST', '/api/method/' + method, args);
    },
  };
}
