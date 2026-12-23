import type { Gateway, Policy } from '../../src/application/booking/engine.ts';
import { SandboxProvider } from '../../src/infrastructure/adapters/bus/sandbox.ts';
export const policy = (): Policy => ({
  route: {
    residenceCountry: 'CG',
    paymentCountry: 'CG',
    site: 'CONGO',
    slug: 'konektag-cg',
    timezone: 'Africa/Brazzaville',
  },
  merchant: 'sandbox',
  contract: { providerCountry: 'CG', site: 'CONGO', company: 'konektag congo' },
  commercial: 'suggested_price',
  mode: 'konektag',
});
export const paid: Gateway = {
  async open(c) {
    return { url: 'https://dev.konektag.eu/fr/pay/checkout/', key: c.id };
  },
  async read(c) {
    return { id: c.id, amount: c.amount, currency: c.currency, reference: 'TEST-' + c.id };
  },
};
export const buyer = { email: 'test@example.invalid', account: false };
export function fixture(
  file: string,
  now = Date.now,
  send?: ConstructorParameters<typeof SandboxProvider>[2],
) {
  return new SandboxProvider(file, now, send, policy, { konektag: paid, supplier: paid });
}
