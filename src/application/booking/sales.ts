import type { DatabaseSync } from 'node:sqlite';
import type { Charge } from './engine.ts';
export type Commercial = 'commission' | 'free_price' | 'suggested_price';
export type PurchasePrice = {
  supplierReference: string;
  currency: string;
  lines: { reference: string; gross: number; paid: number }[];
};
export type Sale = PurchasePrice & {
  id: string;
  site: string;
  country: string;
  company: string;
  providerCountry: string;
  residence: string;
  provider: string;
  collector: Charge['mode'];
  commercial: Commercial;
  paymentReference: string;
  paid: number;
  purchasedOn: string;
};
export function initSales(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS sale_register(
   id TEXT PRIMARY KEY,site TEXT NOT NULL,provider TEXT NOT NULL,supplier_ref TEXT NOT NULL,
   purchased_on TEXT NOT NULL,commercial TEXT NOT NULL,currency TEXT NOT NULL,data TEXT NOT NULL,
   UNIQUE(provider,supplier_ref));
 CREATE INDEX IF NOT EXISTS sales_period ON sale_register(site,provider,purchased_on);
 CREATE TABLE IF NOT EXISTS sale_adjustments(
 reference TEXT PRIMARY KEY,sale TEXT NOT NULL REFERENCES sale_register(id),data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS supplier_closes(
 key TEXT PRIMARY KEY,site TEXT NOT NULL,provider TEXT NOT NULL,commercial TEXT NOT NULL,
 start TEXT NOT NULL,end TEXT NOT NULL,data TEXT NOT NULL,document TEXT,settlement TEXT);
 CREATE UNIQUE INDEX IF NOT EXISTS close_payment ON supplier_closes(json_extract(settlement,'$.reference')) WHERE settlement IS NOT NULL;`);
}
export const validRef = (s: string) => typeof s === 'string' && /^[a-zA-Z0-9_:-]{1,120}$/.test(s);
export const money = (x: number) => Number.isSafeInteger(x) && x >= 0;
export function recordSale(
  db: DatabaseSync,
  c: Charge,
  price: PurchasePrice,
  paymentReference: string,
  at: number,
) {
  if (
    !validRef(price.supplierReference) ||
    price.currency !== c.currency ||
    !price.lines.length ||
    new Set(price.lines.map((l) => l.reference)).size !== price.lines.length ||
    price.lines.some((l) => !validRef(l.reference) || !money(l.gross) || !money(l.paid)) ||
    price.lines.reduce((a, l) => a + l.paid, 0) !== c.amount
  )
    throw Error('PURCHASE_PRICE_MISMATCH');
  const purchasedOn = new Intl.DateTimeFormat('sv-SE', { timeZone: c.route.timezone }).format(at);
  const sale: Sale = {
    ...price,
    id: c.id,
    site: c.route.site,
    company: c.contract.company,
    providerCountry: c.contract.providerCountry,
    country: c.route.paymentCountry,
    residence: c.route.residenceCountry,
    provider: c.provider,
    collector: c.mode,
    commercial: c.commercial,
    paymentReference,
    paid: c.amount,
    purchasedOn,
  };
  db.prepare('INSERT INTO sale_register VALUES(?,?,?,?,?,?,?,?)').run(
    c.id,
    sale.site,
    c.provider,
    price.supplierReference,
    purchasedOn,
    c.commercial,
    c.currency,
    JSON.stringify(sale),
  );
  return sale;
}
