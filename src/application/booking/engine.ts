import { initSales, recordSale, type Commercial, type PurchasePrice } from './sales.ts';
import type { KonektagSiteRoute } from '../shared/konektag-site.ts';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FrappeProjectionEvent } from '../../infrastructure/adapters/frappe-integration-client.ts';

export type Policy = {
  route: KonektagSiteRoute;
  mode: 'supplier' | 'konektag';
  commercial: Commercial;
  contract: { providerCountry: string; site: string; company: string };
};
export type Charge = Policy & {
  publicWeb?: boolean; design?: boolean;
  id: string;
  provider: string;
  hold: string;
  amount: number;
  currency: string;
  expires: number;
  language: 'fr' | 'en';
  description?: string;
};
export type Receipt = { id: string; amount: number; currency: string; reference: string; paidAt?: number };
export type Session = { url: string; key: string };
export interface Gateway {
  open(c: Charge): Promise<Session>;
  pendingLinkPay?(c: Charge, key: string): Promise<{ slug: string; expires: number; description: string; quantityK: number } | null>;
  read(c: Charge, key: string): Promise<Receipt | null>;
}
export type Pending = {
  orderReference: string;
  status: 'awaiting_payment' | 'paid_pending_confirmation';
  checkoutUrl?: string;
  mode: Policy['mode'];
};
export interface Product<Q, O, H, I, D, T, Results> {
  offers(q: Q): Promise<Results>;
  available(o: O): boolean;
  hold(q: Q, o: O): Promise<H>;
  issue(c: Charge, input: I): Promise<D | null>;
  save(c: Charge, input: I, documents: D): PurchasePrice;
  folder(id: string): D;
  history(owner: string, account?: boolean): Promise<T>;
}
export function atomic<T>(db: DatabaseSync, fn: () => T) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
export class Engine<Q, O, H, I, D, T, Results> {
  constructor(
    private db: DatabaseSync,
    private product: Product<Q, O, H, I, D, T, Results>,
    private gateways: Record<Policy['mode'], Gateway>,
    private now: () => number,
  ) {
    initSales(db);
    db.exec(`CREATE TABLE IF NOT EXISTS purchases(
 id TEXT PRIMARY KEY,provider TEXT,hold TEXT,owner TEXT,charge TEXT,input TEXT,
 session TEXT,receipt TEXT,paid INTEGER,done INTEGER,settlement TEXT,
 UNIQUE(provider,hold),UNIQUE(provider,receipt),UNIQUE(provider,settlement));
 CREATE TABLE IF NOT EXISTS projection_audit(
 id INTEGER PRIMARY KEY,seq INTEGER NOT NULL,event_id TEXT NOT NULL,action TEXT NOT NULL,
 actor TEXT NOT NULL,reason TEXT NOT NULL,at TEXT DEFAULT CURRENT_TIMESTAMP);
 CREATE TABLE IF NOT EXISTS projections(seq INTEGER PRIMARY KEY, event TEXT, sent INTEGER DEFAULT 0);`);
  }
  offers(q: Q) {
    return this.product.offers(q);
  }
  async hold(q: Q, offer: O) {
    if (!this.product.available(offer)) throw Error('UNAVAILABLE');
    return this.product.hold(q, offer);
  }
  history(owner: string, account = false) {
    return this.product.history(owner, account);
  }
  async start(
    owner: string,
    provider: string,
    hold: string,
    quote: () => Promise<Omit<Charge, 'id' | 'provider' | 'hold'>>,
    input: I,
  ) {
    const saved = this.db.prepare('SELECT id FROM purchases WHERE provider=? AND hold=?').get(provider, hold);
    if (saved) return this.resume(String(saved.id), owner);
    // Resolve the network outside SQLite's write lock. Recheck the hold and uniqueness under lock.
    const terms = await quote();
    const id = atomic(this.db, () => {
      const existing = this.db
        .prepare('SELECT id,owner FROM purchases WHERE provider=? AND hold=?')
        .get(provider, hold);
      if (existing) {
        if (existing.owner !== owner) throw Error('OWNER');
        return String(existing.id);
      }
      const c: Charge = { ...terms, id: randomUUID(), provider, hold };
      if (c.expires <= this.now()) throw Error('EXPIRED');
      if (!c.route?.site || c.contract?.site !== c.route.site || !c.contract.company)
        throw Error('NETWORK_ROUTE_MISSING');
      if (
        !Number.isSafeInteger(c.amount * 10000) ||
        c.amount <= 0 ||
        !['commission', 'free_price', 'suggested_price'].includes(c.commercial) ||
        !['supplier', 'konektag'].includes(c.mode)
      )
        throw Error('CONFIG');
      this.db
        .prepare('INSERT INTO purchases(id,provider,hold,owner,charge,input) VALUES(?,?,?,?,?,?)')
        .run(c.id, provider, hold, owner, JSON.stringify(c), JSON.stringify(input));
      return c.id;
    });
    return this.resume(id, owner);
  }
  private load(id: string) {
    const row = this.db.prepare('SELECT * FROM purchases WHERE id=?').get(id);
    if (!row) throw Error('UNKNOWN_ORDER');
    return { row, c: JSON.parse(String(row.charge)) as Charge };
  }
  private check(c: Charge, r: Receipt, amount = c.amount) {
    if (
      r.id !== c.id ||
      r.currency !== c.currency ||
      r.amount !== amount ||
      typeof r.reference !== 'string' ||
      !/^[-a-zA-Z0-9_:]{1,120}$/.test(r.reference)
    )
      throw Error('MISMATCH');
  }
  private paid(id: string, r: Receipt, mode: Policy['mode']) {
    atomic(this.db, () => {
      const { row, c } = this.load(id);
      this.check(c, r);
      if (c.mode !== mode || (!row.receipt && !row.session) || (row.receipt && row.receipt !== r.reference))
        throw Error('MISMATCH');
      if (row.receipt) return;
      if (!Number.isFinite(r.paidAt ?? this.now()) || c.expires <= (r.paidAt ?? this.now()))
        throw Error('EXPIRED');
      this.db
        .prepare('UPDATE purchases SET receipt=?,paid=?,session=NULL WHERE id=?')
        .run(r.reference, this.now(), id);
    });
  }
  async webhook(r: Receipt) {
    const { row, c } = this.load(r.id);
    this.check(c, r);
    if (c.mode !== 'supplier' || (row.receipt && row.receipt !== r.reference)) throw Error('MISMATCH');
    if (!row.receipt) this.paid(c.id, r, 'supplier');
    await this.resume(c.id, String(row.owner));
  }
  private opening = new Map<string, Promise<Session>>();
  private openOnce(c: Charge, gateway: Gateway) {
    const active = this.opening.get(c.id);
    if (active) return active;
    const request = gateway.open(c).finally(() => this.opening.delete(c.id));
    this.opening.set(c.id, request);
    return request;
  }
  async resume(id: string, owner: string): Promise<Pending | D> {
    const { row, c } = this.load(id);
    if (owner !== row.owner) throw Error('OWNER');
    if (row.done) return this.product.folder(id);
    if (!c.contract?.company || c.contract.site !== c.route?.site) throw Error('NETWORK_ROUTE_MISSING');
    const pending = { orderReference: id, mode: c.mode };
    if (!row.receipt) {
      if (c.expires <= this.now() && (!row.session || c.mode !== 'konektag')) throw Error('EXPIRED');
      const gateway = this.gateways[c.mode];
      if (!row.session) {
        const session = await this.openOnce(c, gateway);
        this.db
          .prepare('UPDATE purchases SET session=? WHERE id=? AND session IS NULL AND receipt IS NULL')
          .run(JSON.stringify(session), id);
      }
      const current = this.load(id).row;
      if (current.receipt) return this.resume(id, owner);
      const session: Session = JSON.parse(String(current.session));
      const receipt = c.mode === 'konektag' ? await gateway.read(c, session.key) : null;
      if (!receipt && c.expires <= this.now()) throw Error('EXPIRED');
      if (!receipt) return { ...pending, status: 'awaiting_payment', checkoutUrl: session.url };
      this.paid(id, receipt, 'konektag');
    }
    const input = JSON.parse(String(row.input)) as I;
    // Carrier implementations must use c.id as their issue idempotency key.
    const docs = await this.product.issue(c, input).catch(() => null);
    if (!docs) return { ...pending, status: 'paid_pending_confirmation' };
    atomic(this.db, () => {
      const latest = this.load(id).row;
      if (latest.done) return;
      const price = this.product.save(c, input, docs);
      const sale = recordSale(this.db, c, price, String(latest.receipt), this.now());
      this.project(c, 'MERCHANT_SALE_CREATED', c.amount, {
        MerchantSaleId: id,
        Collector: c.mode,
        Commercial: c.commercial,
        Provider: c.provider,
        SupplierReference: sale.supplierReference,
        PaymentReference: latest.receipt,
        Gross: c.amount,
        Lines: sale.lines,
        Environment: 'sandbox',
      });
      this.db.prepare('UPDATE purchases SET done=1,input=NULL WHERE id=?').run(id);
    });
    return this.product.folder(id);
  }
  private project(c: Charge, event_type: string, Amount: number, fields: Record<string, unknown>) {
    const occurred_at = new Date(this.now()).toISOString();
    const event: FrappeProjectionEvent = {
      event_id: randomUUID(),
      event_type,
      event_version: 1,
      operation_id: c.id,
      occurred_at,
      payload: {
        Amount,
        Currency: c.currency,
        ValueDate: occurred_at.slice(0, 10),
        SourceReference: c.id,
        NetworkSite: c.route.site,
        ContractCompany: c.contract.company,
        ProviderCountry: c.contract.providerCountry,
        ...fields,
      },
    };
    this.db.prepare('INSERT INTO projections(event) VALUES(?)').run(JSON.stringify(event));
  }
  blockedProjections() {
    return this.db.prepare(`SELECT seq, json_extract(event,'$.event_id') AS eventId,
      json_extract(event,'$.operation_id') AS operationId,
      (SELECT reason FROM projection_audit WHERE seq=p.seq ORDER BY id DESC LIMIT 1) AS reason
      FROM projections p WHERE sent=-1 ORDER BY seq`).all();
  }
  projectionHistory(seq: number) {
    return this.db.prepare('SELECT * FROM projection_audit WHERE seq=? ORDER BY id').all(seq);
  }
  retryProjection(seq: number, eventId: string, actor: string, reason: string) {
    if (!Number.isSafeInteger(seq) || typeof actor !== 'string' || !actor.trim() ||
        typeof reason !== 'string' || !reason.trim()) throw Error('AUDIT_REQUIRED');
    this.transition(seq, eventId, 'retry', actor, reason);
  }
  private transition(seq: number, id: string, action: 'blocked' | 'retry' | 'sent', actor: string, reason: string) {
    atomic(this.db, () => {
      const next = { blocked: -1, retry: 0, sent: 1 }[action];
      const result = this.db.prepare(`UPDATE projections SET sent=? WHERE seq=? AND sent=?
        AND json_extract(event,'$.event_id')=?`).run(next, seq, action === 'retry' ? -1 : 0, id);
      if (!result.changes) throw Error('PROJECTION_STATE_CHANGED');
      this.db.prepare('INSERT INTO projection_audit(seq,event_id,action,actor,reason) VALUES(?,?,?,?,?)')
        .run(seq, id, action, actor, reason);
    });
  }
  async flush(dispatch: (e: FrappeProjectionEvent, route: KonektagSiteRoute) => Promise<void>) {
    const deferred = new Set<string>();
    for (const row of this.db
      .prepare('SELECT * FROM projections WHERE sent=0 ORDER BY seq LIMIT 100')
      .all()) {
      const event: FrappeProjectionEvent = JSON.parse(String(row.event));
      const { c } = this.load(event.operation_id);
      if (!c.route?.site || c.contract?.site !== c.route.site || !c.contract.company) {
        this.transition(Number(row.seq), event.event_id, 'blocked', 'worker', 'INVALID_CONTRACT_ROUTE');
        continue;
      }
      if (deferred.has(event.operation_id)) continue;
      try {
        await dispatch(event, c.route);
      } catch (error) {
        if (error instanceof Error && error.message === 'SALE_ROUTE_REVIEW') {
          deferred.add(event.operation_id);
          this.transition(Number(row.seq), event.event_id, 'blocked', 'worker', 'SALE_ROUTE_REVIEW');
          continue;
        }
        throw error;
      }
      this.transition(Number(row.seq), event.event_id, 'sent', 'worker', 'dispatched');
    }
  }
}
