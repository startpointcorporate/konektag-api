import { openSandboxCheckout } from './carrier.ts';
import { bookingPolicy } from '../../../application/booking/routing.ts';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Charge, Gateway, Policy, Receipt } from '../../../application/booking/engine.ts';
import { majorToMinor } from '../../../application/services/pay/money-unit.ts';
export function policy() {
  if (
    process.env.BUS_SANDBOX_CONTRACT_SITE !== 'CONGO' ||
    process.env.BUS_SANDBOX_COMPANY !== 'konektag congo' ||
    !['CG', 'FR'].includes(process.env.BUS_SANDBOX_PROVIDER_COUNTRY || '')
  )
    throw Error('SANDBOX_CONTRACT_INVALID');
  return bookingPolicy(
    process.env.BUS_SANDBOX_MODE as Policy['mode'],
    process.env.BUS_SANDBOX_COMMERCIAL as Policy['commercial'],
    {
      providerCountry: process.env.BUS_SANDBOX_PROVIDER_COUNTRY || '',
      site: process.env.BUS_SANDBOX_CONTRACT_SITE || '',
      company: process.env.BUS_SANDBOX_COMPANY || '',
    },
  );
}
function signature(value: string) {
  const key = process.env.BUS_SANDBOX_WEBHOOK_SECRET;
  if (!key || key.length < 32) throw Error('CONFIG');
  return createHmac('sha256', key).update(value).digest('hex');
}
// Only sign a simulated receipt for the exact checkout previously issued to this owner.
export function checkoutReceipt(session:string,country:string) {
  if (!/^[A-Za-z0-9_-]{1,1024}\.[a-f0-9]{64}$/.test(session)) throw Error('SIGNATURE');
  const [data,mac]=session.split('.');
  if (!timingSafeEqual(Buffer.from(mac),Buffer.from(signature('checkout:'+data)))) throw Error('SIGNATURE');
  const {country:market,supplier,id,amount,currency,expires,language}=JSON.parse(Buffer.from(data,'base64url').toString());
  if (!supplier || market!==country || !Number.isSafeInteger(amount) || !/^[A-Z]{3}$/.test(currency)) throw Error('MISMATCH');
  if (Date.now()>=expires) throw Error('EXPIRED');
  const body=JSON.stringify({id,amount,currency,reference:'TEST-'+id,timestamp:Date.now()});
  return {body,sign:()=>signature('paid:'+body),view:{orderReference:supplier+'~'+id,amount,currency,language}};
}
export function verified(body: string, sig: string): Receipt {
  if (
    typeof body !== 'string' ||
    typeof sig !== 'string' ||
    !/^[a-f0-9]{64}$/.test(sig) ||
    !timingSafeEqual(Buffer.from(signature('paid:' + body)), Buffer.from(sig))
  )
    throw Error('SIGNATURE');
  const receipt = JSON.parse(body);
  if (!Number.isSafeInteger(receipt.timestamp) || Math.abs(Date.now() - receipt.timestamp) > 300000)
    throw Error('TIMESTAMP');
  return { ...receipt, paidAt: receipt.timestamp };
}
export const supplier: Gateway = {
  async open(c) {
    return openSandboxCheckout(c, signature);
  },
  async read() {
    throw Error('WEBHOOK_REQUIRED');
  },
};
const load = () =>
  Promise.all([
    import('../../../application/link-pay/network-link-service.ts'),
    import('../../../application/link-pay/frappe-site-routing.ts'),
  ]);
let serviceModules: ReturnType<typeof load> | undefined;
function services() {
  return (serviceModules ??= load().catch((error) => {
    serviceModules = undefined;
    throw error;
  }));
}
export async function paidGuestBookings(owner: string) {
  const [{ networkLinkService }] = await services();
  return networkLinkService.paidSandboxBookings(owner);
}
async function state(c: Charge, slug: string) {
  const [{ networkLinkService }] = await services();
  const row = await networkLinkService.sandboxBookingState(slug);
  if (
    !row ||
    row.booking !== c.id ||
    row.network_site !== c.route.site ||
    row.beneficiary_site !== c.route.site ||
    row.currency !== c.currency ||
    Number(row.amount) !== majorToMinor(String(c.amount), c.currency) ||
    new Date(row.expiration).getTime() !== c.expires
  )
    throw Error('MISMATCH');
  return row;
}
export const konektag: Gateway = {
  async open(c) {
    const [{ networkLinkService }, { beneficiaryTerms, originKey }] = await services();
    const site = c.route.site;
    const terms = await beneficiaryTerms(site, site);
    if (
      terms.country !== c.route.paymentCountry ||
      terms.currency !== c.currency ||
      terms.networkSite !== site ||
      terms.beneficiarySite !== site
    )
      throw Error('CHECKOUT_BENEFICIARY_MISMATCH');
    const link = await networkLinkService.create({
      site,
      terms,
      originKey: originKey(
        site,
        createHash('sha256')
          .update('sandbox-booking:' + c.id)
          .digest('hex'),
      ),
      invoice: {
        name: c.id,
        company: c.contract.company,
        amountMajor: String(c.amount),
        currency: c.currency,
      },
      sandboxBooking: { orderId: c.id },
      description: c.description || (c.language === 'en' ? 'Bus tickets (demo)' : 'Billets de bus (démo)'),
      expiration: new Date(c.expires),
    });
    if (!/^[a-f0-9]{16}$/.test(link.url_slug)) throw Error('CHECKOUT_UNAVAILABLE');
    return {
      key: link.url_slug,
      url: 'https://dev.konektag.eu' + (c.language === 'en' ? '/en' : '') + '/pay/l/' + link.url_slug + '/',
    };
  },
  async pendingLinkPay(c, slug) {
    const row = await state(c, slug);
    if (row.status !== 'ISSUED' || row.transaction_id) return null;
    const quantityK = Number(row.quantity_k);
    if (!Number.isSafeInteger(quantityK) || quantityK <= 0) throw Error('INVALID_LINK_QUANTITY');
    return { slug, expires: c.expires, description: row.service_description || '', quantityK };
  },
  async read(c, slug) {
    const row = await state(c, slug);
    if (!row.transaction_id || row.operation !== 'completed' || row.status !== 'CONSUMED') return null;
    if (
      row.invoice !== c.id ||
      row.paid_currency !== c.currency ||
      Number(row.gross_minor) !== Number(row.amount) ||
      row.paid_network !== c.route.site ||
      row.paid_beneficiary !== c.route.site ||
      !row.paid_at
    )
      throw Error('MISMATCH');
    return {
      id: c.id,
      reference: row.transaction_id,
      amount: c.amount,
      currency: c.currency,
      paidAt: new Date(row.paid_at).getTime(),
    };
  },
};
