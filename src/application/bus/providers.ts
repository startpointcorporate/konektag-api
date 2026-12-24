import {
  BusFailure,
  BusSearchUnavailableError,
  type BusProvider,
  type Buyer,
  type BusSearchRequest,
  type BusHold,
  type BusOrder,
} from './contracts.ts';

function externalHold(provider: string, h: BusHold): BusHold {
  return {
    ...h,
    holdReference: provider + '~' + h.holdReference,
    departure: { ...h.departure, reference: provider + '~' + h.departure.reference },
  };
}
function externalOrder(provider: string, o: BusOrder): BusOrder {
  return {
    ...o,
    ...externalHold(provider, o),
    orderReference: provider + '~' + o.orderReference,
    tickets: o.tickets.map((t) => ({ ...t, reference: provider + '~' + t.reference })),
  };
}

// Provider references are opaque to the Web. Never fall back to another
// carrier on a write, even if its native reference happens to be identical.
export class BusProviders implements BusProvider {
  readonly id = 'registry';
  private readonly providers = new Map<string, BusProvider>();
  constructor(entries: BusProvider[]) {
    for (const p of entries) {
      if (!/^[a-z0-9-]+$/.test(p.id) || this.providers.has(p.id))
        throw new Error('Invalid or duplicate bus provider');
      this.providers.set(p.id, p);
    }
  }
  private resolve(reference: string): [BusProvider, string] {
    const split = reference.indexOf('~');
    const provider = this.providers.get(reference.slice(0, split));
    if (split < 1 || !provider || !reference.slice(split + 1)) throw new BusFailure(404, 'UNKNOWN_REFERENCE');
    return [provider, reference.slice(split + 1)];
  }
  private async collect<T>(read: (provider: BusProvider) => Promise<T>) {
    const results = await Promise.allSettled(
      [...this.providers.values()].map(async (p) => ({ id: p.id, data: await read(p) })),
    );
    const values = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    if (!values.length) throw new BusSearchUnavailableError('No carrier available');
    return { values, partial: values.length !== results.length };
  }
  carriers() {
    return [...this.providers.values()].flatMap(p => p.carriers?.() ?? []);
  }
  async search(q: BusSearchRequest) {
    const { values, partial } = await this.collect((p) => p.search(q));
    return {
      departures: values.flatMap(({ id, data }) =>
        data.departures.map((d) => ({ ...d, reference: id + '~' + d.reference })),
      ),
      partial: partial || values.some((v) => v.data.partial),
      warnings: [...values.flatMap((v) => v.data.warnings), ...(partial ? ['CARRIER_UNAVAILABLE'] : [])],
    };
  }
  async hold(owner: string, q: BusSearchRequest, ref: string, short: boolean) {
    const [p, key] = this.resolve(ref);
    return externalHold(p.id, await p.hold(owner, q, key, short));
  }
  async renew(owner: string, order: string, date?: string) {
    const [p, key] = this.resolve(order);
    if (!p.renew) throw new BusFailure(404, 'UNKNOWN_REFERENCE');
    const hold = await p.renew(owner, key, date);
    return { ...externalHold(p.id, hold), passengers: hold.passengers };
  }
  private present(id: string, result: BusOrder | import('../booking/engine.ts').Pending) {
    return 'tickets' in result
      ? externalOrder(id, result)
      : { ...result, orderReference: id + '~' + result.orderReference };
  }
  async checkout(owner: string, ref: string, names: string[], buyer: Buyer) {
    const [p, key] = this.resolve(ref);
    return this.present(p.id, await p.checkout(owner, key, names, buyer));
  }
  async resume(owner: string, ref: string) {
    const [p, key] = this.resolve(ref);
    return this.present(p.id, await p.resume(owner, key));
  }
  async webhook(body: string, sig: string) {
    const [p] = this.resolve('sandbox~callback');
    await p.webhook(body, sig);
  }
  async confirm(owner: string, ref: string, names: string[], buyer?: Buyer) {
    const [p, key] = this.resolve(ref);
    return externalOrder(p.id, await p.confirm(owner, key, names, buyer));
  }
  async tickets(owner: string, token: string) {
    const [p, key] = this.resolve(token);
    return externalOrder(p.id, await p.tickets(owner, key));
  }
  async retry(owner: string, ref: string) {
    const [p, key] = this.resolve(ref);
    return p.retry(owner, key);
  }
  rememberPayment(owner: string, slug: string) {
    for (const provider of this.providers.values()) provider.rememberPayment?.(owner, slug);
  }
  async trips(owner: string, account = false) {
    const { values, partial } = await this.collect((p) => p.trips(owner, account));
    const orders = (group: 'upcoming' | 'history') =>
      values.flatMap(({ id, data }) => data[group].map((o) => externalOrder(id, o)));
    return {
      pending: values.flatMap(({ id, data }) => data.pending.map(item => ({
        ...item,
        ...(item.holdReference && { holdReference: id + '~' + item.holdReference }),
        ...(item.orderReference && { orderReference: id + '~' + item.orderReference }),
        departure: { ...item.departure, reference: id + '~' + item.departure.reference },
      }))).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt)),
      upcoming: orders('upcoming').sort((a, b) =>
        a.departure.departureTime.localeCompare(b.departure.departureTime),
      ),
      history: orders('history').sort((a, b) =>
        b.departure.departureTime.localeCompare(a.departure.departureTime),
      ),
      partial,
    };
  }
}
