import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { FrappeSite } from '../marketplace-transactions/frappe-site.ts';
import { konektagFrappeSite, type KonektagSiteRoute } from '../shared/konektag-site.ts';
import type { FrappeProjectionEvent } from '../../infrastructure/adapters/frappe-integration-client.ts';
import { atomic } from './engine.ts';
import { money, type Sale } from './sales.ts';

const ref = z.string().regex(/^[A-Za-z0-9_:-]{1,120}$/);
const day = z.string().date();
const amount = z.number().int().nonnegative().safe();
export const period = z
  .object({
    provider: ref,
    commercial: z.enum(['commission', 'free_price', 'suggested_price']),
    start: day,
    end: day,
    site: ref,
    company: z.string().min(1),
    currency: z.literal('XAF'),
  })
  .strict();
export type Period = z.infer<typeof period>;
const rule = z
  .object({ bps: z.number().int().min(1).max(10000), basis: z.enum(['supplier', 'customer']) })
  .strict();
const adjustment = z
  .object({
    reference: ref,
    sale: ref,
    line: ref,
    kind: z.enum(['cancellation', 'refund', 'correction']),
    supplierDelta: z.number().int().safe(),
    customerDelta: z.number().int().safe(),
  })
  .strict();
const proof = z
  .object({ reference: ref.regex(/^TEST-/), amount, currency: z.literal('XAF'), evidence: ref })
  .strict();
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const html = (data: unknown) =>
  '<pre>' +
  JSON.stringify(data, null, 2).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') +
  '</pre>';
const marker = 'TEST-KON-173-';
const name = (provider: string) => marker + provider;
function validate(p: Period) {
  period.parse(p);
  if (p.provider !== 'sandbox' || p.end <= p.start) throw Error('INVALID_SANDBOX_PERIOD');
  if (p.commercial === 'commission') {
    const next = new Date(p.start);
    next.setUTCMonth(next.getUTCMonth() + 1);
    if (!p.start.endsWith('-01') || next.toISOString().slice(0, 10) !== p.end) throw Error('MONTH_REQUIRED');
  }
}
async function checkSite(site: FrappeSite, p: Pick<Period, 'site' | 'company' | 'currency'>) {
  if (site.key !== p.site || p.site !== 'CONGO' || p.currency !== 'XAF') throw Error('SITE_NOT_VERIFIED');
  const companies = await site.list('Company', [], ['name', 'country', 'default_currency'], 2);
  const c = companies[0];
  if (
    companies.length !== 1 ||
    c.name !== p.company ||
    c.country !== 'Congo' ||
    c.default_currency !== p.currency
  )
    throw Error('COMPANY_NOT_VERIFIED');
}
async function one(site: FrappeSite, type: string, field: string, key: string) {
  const rows = await site.list(type, [[field, '=', key]], ['name'], 2);
  if (rows.length > 1) throw Error('AMBIGUOUS_' + type);
  return rows.length ? site.get(type, rows[0].name) : null;
}
async function note(site: FrappeSite, key: string, data: unknown) {
  const title = marker + key + '-' + hash(data).slice(0, 16);
  const existing = await one(site, 'Note', 'title', title);
  if (existing?.public) throw Error('UNSAFE_NOTE');
  return existing ?? site.insert('Note', { title, content: html(data), public: 0 });
}
// The sandbox carrier contracts with Konektag Congo, independently of buyer residence.
export async function recordFrappeSale(event: FrappeProjectionEvent, route: KonektagSiteRoute) {
  if (
    event.event_type !== 'MERCHANT_SALE_CREATED' ||
    event.payload.Environment !== 'sandbox' ||
    event.payload.NetworkSite !== route.site ||
    !['CG', 'FR'].includes(String(event.payload.ProviderCountry)) ||
    event.payload.ContractCompany !== 'konektag congo' ||
    route.site !== 'CONGO' ||
    route.paymentCountry !== 'CG' ||
    event.payload.Currency !== 'XAF'
  )
    throw Error('SALE_ROUTE_REVIEW');
  const site = konektagFrappeSite(route);
  await checkSite(site, {
    site: route.site,
    company: event.payload.ContractCompany,
    currency: 'XAF',
  });
  const doc = await note(site, 'SALE-' + event.operation_id, event);
  if (!doc?.name) throw Error('SALE_NOT_RECORDED');
}
export async function openLead(site: FrappeSite, p: Period, terms: unknown) {
  validate(p);
  await checkSite(site, p);
  if (p.commercial !== 'commission') throw Error('COMMISSION_ONLY');
  const policy = rule.parse(terms);
  const label = name(p.provider);
  const customer =
    (await one(site, 'Customer', 'customer_name', label)) ??
    (await site.insert('Customer', {
      customer_name: label,
      customer_type: 'Company',
      customer_group: 'Commercial',
      territory: 'Congo',
      default_currency: p.currency,
    }));
  const company_name = label + '-' + p.start.slice(0, 7);
  const custom_activity_summary = JSON.stringify({
    ...policy,
    period: p.start,
    provider: p.provider,
    currency: p.currency,
  });
  const lead =
    (await one(site, 'Lead', 'company_name', company_name)) ??
    (await site.insert('Lead', {
      company_name,
      company: p.company,
      customer: customer.name,
      status: 'Open',
      custom_activity_summary,
    }));
  if (
    lead.company !== p.company ||
    lead.customer !== customer.name ||
    lead.custom_activity_summary !== custom_activity_summary
  )
    throw Error('LEAD_RULE_CONFLICT');
  return lead;
}
export function adjust(db: DatabaseSync, input: unknown) {
  const change = adjustment.parse(input);
  if (change.kind !== 'correction' && (change.supplierDelta > 0 || change.customerDelta > 0))
    throw Error('INVALID_REFUND');
  atomic(db, () => {
    const prior = db.prepare('SELECT data FROM sale_adjustments WHERE reference=?').get(change.reference);
    if (prior) {
      if (prior.data !== JSON.stringify(change)) throw Error('ADJUSTMENT_CONFLICT');
      return;
    }
    const row = db.prepare('SELECT data FROM sale_register WHERE id=?').get(change.sale);
    if (!row) throw Error('SALE_MISSING');
    const s: Sale = JSON.parse(String(row.data));
    if (!s.lines.some((l) => l.reference === change.line)) throw Error('UNKNOWN_LINE');
    if (
      db
        .prepare(
          'SELECT key FROM supplier_closes WHERE site=? AND provider=? AND commercial=? AND start<=? AND end>?',
        )
        .get(s.site, s.provider, s.commercial, s.purchasedOn, s.purchasedOn)
    )
      throw Error('CLOSED_PERIOD');
    db.prepare('INSERT INTO sale_adjustments VALUES(?,?,?)').run(
      change.reference,
      s.id,
      JSON.stringify(change),
    );
    adjusted(db, s);
  });
}
function adjusted(db: DatabaseSync, s: Sale) {
  const changes = db
    .prepare('SELECT data FROM sale_adjustments WHERE sale=? ORDER BY rowid')
    .all(s.id)
    .map((r) => adjustment.parse(JSON.parse(String(r.data))));
  return s.lines.map((l) => {
    let netGross = l.gross,
      netPaid = l.paid,
      cancelled = false;
    const applied = changes.filter((a) => a.line === l.reference);
    for (const a of applied) {
      if (cancelled) throw Error('ALREADY_CANCELLED');
      netGross += a.supplierDelta;
      netPaid += a.customerDelta;
      cancelled = a.kind === 'cancellation';
      if (!money(netGross) || !money(netPaid) || (cancelled && (netGross || netPaid)))
        throw Error('ADJUSTMENT_OUT_OF_RANGE');
    }
    return {
      order: s.id,
      supplierReference: s.supplierReference,
      day: s.purchasedOn,
      collector: s.collector,
      paymentReference: s.paymentReference,
      ...l,
      applied,
      netGross,
      netPaid,
    };
  });
}
function calculate(db: DatabaseSync, p: Period, terms?: z.infer<typeof rule>) {
  const rows = db
    .prepare(
      'SELECT data FROM sale_register WHERE site=? AND provider=? AND commercial=? AND currency=? AND purchased_on>=? AND purchased_on<? ORDER BY id',
    )
    .all(p.site, p.provider, p.commercial, p.currency, p.start, p.end);
  if (!rows.length) throw Error('NO_SALES');
  const lines = rows.flatMap((row) => {
    const s: Sale = JSON.parse(String(row.data));
    if (!['CG', 'FR'].includes(s.providerCountry) || s.company !== p.company || s.country !== 'CG' || s.site !== p.site)
      throw Error('SALE_ROUTE_REVIEW');
    return adjusted(db, s);
  });
  const total = (field: 'netGross' | 'netPaid') => lines.reduce((sum, l) => sum + l[field], 0);
  const supplierGross = total('netGross'),
    clientPaid = total('netPaid');
  const base = terms?.basis === 'customer' ? clientPaid : supplierGross;
  if (!money(supplierGross) || !money(clientPaid) || !money(base * 10000)) throw Error('OUT_OF_RANGE');
  const due = terms ? Math.round((base * terms.bps) / 10000) : supplierGross;
  const payout = terms
    ? 0
    : lines.filter((l) => l.collector === 'konektag').reduce((n, l) => n + l.netGross, 0);
  return { period: p, terms, lines, supplierGross, clientPaid, due, payout };
}
function invoiceAmount(doc: any, net: number) {
  const tax = Number(doc.total_taxes_and_charges ?? 0);
  const gross = Number(doc.grand_total);
  const amount = Number(doc.rounded_total || gross);
  const adjustment = Number(doc.rounding_adjustment ?? 0);
  if (!money(amount) || !Number.isFinite(tax) || !Number.isFinite(gross) || !Number.isFinite(adjustment) ||
      tax < 0 || Number(doc.net_total ?? gross) !== net || Math.abs(net + tax - gross) > 0.00001 ||
      Math.abs(adjustment) > 0.5 || Math.abs(gross + adjustment - amount) > 0.00001)
    throw Error('INVOICE_REVIEW');
  return amount;
}
export async function closePeriod(db: DatabaseSync, site: FrappeSite, p: Period) {
  validate(p);
  await checkSite(site, p);
  if (p.end > new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Brazzaville' }).format(Date.now()))
    throw Error('PERIOD_STILL_OPEN');
  const key = marker + hash([p.site, p.provider, p.commercial, p.currency, p.start, p.end]).slice(0, 24);
  const label = name(p.provider);
  const invoice = p.commercial === 'commission';
  const lead = invoice ? await one(site, 'Lead', 'company_name', label + '-' + p.start.slice(0, 7)) : null;
  let terms: z.infer<typeof rule> | undefined;
  if (invoice) {
    const customer = await one(site, 'Customer', 'customer_name', label);
    if (!lead || lead.company !== p.company || !customer || customer.name !== lead.customer)
      throw Error('MONTHLY_LEAD_REQUIRED');
    const t = JSON.parse(lead.custom_activity_summary);
    if (t.period !== p.start || t.provider !== p.provider || t.currency !== p.currency)
      throw Error('INVALID_LEAD');
    terms = rule.parse({ bps: t.bps, basis: t.basis });
  }
  const report = atomic(db, () => {
    const result = calculate(db, p, terms);
    const prior = db
      .prepare(
        'SELECT * FROM supplier_closes WHERE site=? AND provider=? AND commercial=? AND start<? AND end>?',
      )
      .get(p.site, p.provider, p.commercial, p.end, p.start);
    if (prior) {
      if (prior.key !== key || prior.data !== JSON.stringify(result)) throw Error('PERIOD_CONFLICT');
    } else
      db.prepare(
        'INSERT INTO supplier_closes(key,site,provider,commercial,start,end,data) VALUES(?,?,?,?,?,?,?)',
      ).run(key, p.site, p.provider, p.commercial, p.start, p.end, JSON.stringify(result));
    return result;
  });
  const digest = hash(report);
  let doc;
  let payable = report.payout;
  if (invoice && report.due > 0) {
    const code = 'TEST-KON-173-INTERMEDIATION';
    const item =
      (await one(site, 'Item', 'item_code', code)) ??
      (await site.insert('Item', {
        item_code: code,
        item_name: 'Service d’intermédiation',
        item_group: 'Services',
        stock_uom: 'Nos',
        is_stock_item: 0,
        is_sales_item: 1,
        is_purchase_item: 0,
      }));
    if (item.item_name !== 'Service d’intermédiation' || item.is_stock_item)
      throw Error('SERVICE_ITEM_CONFLICT');
    const saved = db.prepare('SELECT document FROM supplier_closes WHERE key=?').get(key)?.document;
    const existing = await one(site, 'Sales Invoice', 'po_no', key);
    if (saved && existing?.name !== saved) throw Error('DOCUMENT_CONFLICT');
    doc = existing ?? (await site.insert('Sales Invoice', {
        docstatus: 0,
        company: p.company,
        customer: lead.customer,
        currency: p.currency,
        po_no: key,
        remarks: key + ' ' + lead.name + ' ' + digest,
        selling_price_list: 'Standard Selling',
        update_stock: 0,
        items: [
          {
            item_code: code,
            description: 'Service d’intermédiation ' + html(report),
            qty: 1,
            rate: report.due,
          },
        ],
      }));
    if (
      ![0, 1].includes(doc.docstatus) || doc.po_no !== key ||
      doc.is_return || doc.update_stock || doc.items?.length !== 1 ||
      doc.items[0].item_code !== code || Number(doc.items[0].qty) !== 1 ||
      Number(doc.items[0].rate) !== report.due ||
      doc.remarks !== key + ' ' + lead.name + ' ' + digest ||
      doc.company !== p.company ||
      doc.currency !== p.currency ||
      doc.customer !== lead.customer
    )
      throw Error('INVOICE_REVIEW');
    payable = invoiceAmount(doc, report.due);
    // Sandbox issues drafts only. Never adopt an externally submitted invoice as a draft.
    if (doc.docstatus === 1) throw Error('SUBMITTED_INVOICE_REVIEW:' + doc.name);
  } else doc = await note(site, 'STATEMENT-' + key, report);
  if (!doc?.name) throw Error('DOCUMENT_MISSING');
  db.exec('CREATE TABLE IF NOT EXISTS close_totals(key TEXT PRIMARY KEY, payable INTEGER NOT NULL)');
  const stored = db
    .prepare('UPDATE supplier_closes SET document=? WHERE key=? AND (document IS NULL OR document=?)')
    .run(doc.name, key, doc.name);
  if (!stored.changes) throw Error('DOCUMENT_CONFLICT');
  db.prepare('INSERT OR IGNORE INTO close_totals(key,payable) VALUES(?,?)').run(key, payable);
  if (db.prepare('SELECT payable FROM close_totals WHERE key=?').get(key)?.payable !== payable)
    throw Error('CLOSE_AMOUNT_CONFLICT');
  return { key, document: doc.name, report, payable };
}
export async function recordTestPayment(db: DatabaseSync, site: FrappeSite, key: string, input: unknown) {
  const receipt = proof.parse(input);
  const row = db.prepare('SELECT * FROM supplier_closes WHERE key=?').get(key);
  if (!row?.document) throw Error('DOCUMENT_REQUIRED');
  const report = JSON.parse(String(row.data));
  await checkSite(site, period.parse(report.period));
  const incoming = report.period.commercial === 'commission';
  const payable = db.prepare('SELECT payable FROM close_totals WHERE key=?').get(key)?.payable;
  if (incoming) {
    const verified = await closePeriod(db, site, report.period);
    if (verified.document !== row.document || verified.payable !== payable) throw Error('INVOICE_REVIEW');
  }
  if (!receipt.amount || receipt.amount !== payable)
    throw Error('PAYMENT_MISMATCH');
  const match = db
    .prepare('UPDATE supplier_closes SET settlement=? WHERE key=? AND (settlement IS NULL OR settlement=?)')
    .run(JSON.stringify(receipt), key, JSON.stringify(receipt));
  if (!match.changes) throw Error('PAYMENT_CONFLICT');
  return note(site, 'TEST-PAYMENT-' + key, {
    ...receipt,
    document: row.document,
    direction: incoming ? 'commission_received' : 'supplier_payout',
    simulation: true,
  });
}
