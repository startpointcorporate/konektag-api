import { bookingOrigin } from '../../../application/bus/web-origin.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import type { BusHold } from '../../../application/bus/contracts.ts';
import type { Charge } from '../../../application/booking/engine.ts';
import type { PurchasePrice } from '../../../application/booking/sales.ts';

// This is the sandbox carrier's purchase response. The fare on the search
// screen is a separate retail quote, never the source of a closing price.
export type CarrierPurchase = { travelCode: string; price: PurchasePrice };
export type Buy = (charge: Charge, hold: BusHold) => Promise<CarrierPurchase>;
export const buySandbox: Buy = async (charge, hold) => {
  const unit = hold.departure.totalPrice / hold.query.travelers;
  const tariffs: Record<string, number> = { 'DEMO-EQ': 12000, 'DEMO-FL': 13500, 'DEMO-SR': 11000 };
  const tariff = tariffs[hold.departure.reference.slice(0, 7)];
  if (!tariff || charge.currency !== 'XAF' || !Number.isSafeInteger(unit))
    throw Error('SUPPLIER_QUOTE_UNAVAILABLE');
  return {
    travelCode: 'VOY-' + randomBytes(16).toString('hex').toUpperCase(),
    price: {
      supplierReference: 'SANDBOX-' + charge.id,
      currency: 'XAF',
      lines: Array.from({ length: hold.query.travelers }, (_, i) => ({
        reference: 'T-' + randomUUID(),
        gross: tariff,
        paid: unit,
      })),
    },
  };
};

// Only a verified staging relay can choose the checkout origin.
export async function openSandboxCheckout(c: Charge, signature: (body: string) => string) {
  const data = Buffer.from(
    JSON.stringify({
      id: c.id,
      amount: c.amount,
      currency: c.currency,
      expires: c.expires,
      language: c.language,
      ...(c.provider !== 'sandbox' && {country:c.contract.providerCountry,supplier:c.provider}),
    }),
  ).toString('base64url');
  return {
    key: c.id,
    url:
      bookingOrigin(c) +
      '/api/public/bus/sandbox/?' + (c.provider !== 'sandbox' ? 'country='+c.contract.providerCountry+'&' : '') +
      'session=' + data + '.' + signature('checkout:' + data),
  };
}
