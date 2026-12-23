import { openSandboxCheckout } from './carrier.ts';
import { bookingPolicy } from '../../../application/booking/routing.ts';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Charge, Gateway, Policy, Receipt } from '../../../application/booking/engine.ts';
const dev = 'https://dev.konektag.eu';
export function policy() {
  if (
    process.env.BUS_SANDBOX_CONTRACT_SITE !== 'CONGO' ||
    process.env.BUS_SANDBOX_COMPANY !== 'konektag congo' ||
    process.env.BUS_SANDBOX_PROVIDER_COUNTRY !== 'CG'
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
const loadCheckout = () =>
  Promise.all([
    import('../../../application/services/pay/api-payment-checkout-service.ts'),
    import('../../database/pool.ts'),
  ]);
let checkoutModule: ReturnType<typeof loadCheckout> | undefined;
function checkoutService() {
  return (checkoutModule ??= loadCheckout().catch((error) => {
    checkoutModule = undefined;
    throw error;
  }));
}
async function networkCheckout(merchant: string) {
  const [{ apiPaymentCheckoutService }, { default: pool }] = await checkoutService();
  if ((await apiPaymentCheckoutService.resolveBeneficiaryType(pool, merchant)) !== 'NETWORK')
    throw Error('CHECKOUT_BENEFICIARY_MISMATCH');
  return apiPaymentCheckoutService;
}
async function verifiedOrder(c: Charge, key: string) {
  const apiPaymentCheckoutService = await networkCheckout(c.merchant);
  const order = await apiPaymentCheckoutService.getOrder(key, { merchantProfileId: c.merchant });
  if (
    order.id !== key ||
    order.purpose !== 'merchant_payment' ||
    (order.state === 'paid' && order.paymentMethod !== 'sandbox') ||
    order.environment !== 'sandbox' ||
    order.merchantTransactionId !== c.id ||
    order.amountUnit === 'MINOR' ||
    Number(order.subtotalAmount) !== c.amount ||
    Number(order.totalAmount) !== c.amount + Number(order.feeAmount) ||
    Number(order.taxAmount) !== 0 ||
    order.currency !== c.currency
  )
    throw Error('MISMATCH');
  return order;
}
export const konektag: Gateway = {
  async paymentDeadline(c, key) {
    const order = await verifiedOrder(c, key);
    if (order.state !== 'pending' || !order.expiresAt) return null;
    return Math.min(c.expires, Date.parse(order.expiresAt));
  },
  async open(c) {
    await networkCheckout(c.merchant);
    const { createMerchantCheckout } = await import('../../../application/services/pay/merchant-checkout.ts');
    const back =
      dev + (c.language === 'en' ? '/en/account/trips/' : '/compte/mes-voyages/') + '?booking=' + c.id;
    const result = await createMerchantCheckout(
      {
        merchantProfileId: c.merchant,
        purpose: 'merchant_payment',
        metadata: { holdExpires: c.expires },
        environment: 'sandbox',
        merchantTransactionId: c.id,
        label: 'Konektag Bus (sandbox)',
        payerIdentity: c.id,
        currency: c.currency,
        items: [{ label: 'Bus', quantity: 1, unitAmount: c.amount }],
        redirectUrls: { successUrl: back, pendingUrl: back, cancelUrl: back },
      },
      c.language,
    );
    if (
      !result.checkoutUrl ||
      result.order.environment !== 'sandbox' ||
      result.order.merchantTransactionId !== c.id ||
      result.order.currency !== c.currency ||
      Number(result.order.subtotalAmount) !== c.amount ||
      result.order.purpose !== 'merchant_payment'
    )
      throw Error('CHECKOUT_UNAVAILABLE');
    return {
      key: result.order.id,
      url: result.checkoutUrl,
    };
  },
  async read(c, key) {
    const order = await verifiedOrder(c, key);
    return order.state === 'paid'
      ? {
          id: order.merchantTransactionId,
          reference: key,
          paidAt: Date.parse(String(order.paidAt)),
          amount: Number(order.subtotalAmount),
          currency: order.currency,
        }
      : null;
  },
};
