import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Gateway, Policy, Receipt } from '../../../application/booking/engine.ts';
const dev = 'https://dev.konektag.eu';
export function policy(): Policy {
  return {
    mode: process.env.BUS_SANDBOX_MODE as Policy['mode'],
    bps: Number(process.env.BUS_SANDBOX_BPS),
    merchant: process.env.BUS_SANDBOX_MERCHANT!,
    entity: process.env.BUS_SANDBOX_ENTITY!,
    profile: process.env.BUS_SANDBOX_PROFILE!,
  };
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
    const data = Buffer.from(
      JSON.stringify({
        id: c.id,
        amount: c.amount,
        currency: c.currency,
        expires: c.expires,
        language: c.language,
      }),
    ).toString('base64url');
    return {
      key: c.id,
      url: dev + '/api/public/bus/sandbox/?session=' + data + '.' + signature('checkout:' + data),
    };
  },
  async read() {
    throw Error('WEBHOOK_REQUIRED');
  },
};
const loadCheckout = () => import('../../../application/services/pay/api-payment-checkout-service.ts');
let checkoutModule: ReturnType<typeof loadCheckout> | undefined;
function checkoutService() {
  return (checkoutModule ??= loadCheckout().catch((error) => {
    checkoutModule = undefined;
    throw error;
  }));
}
export const konektag: Gateway = {
  async open(c) {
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
    if (!result.checkoutUrl || result.order.environment !== 'sandbox') throw Error('CHECKOUT_UNAVAILABLE');
    return {
      key: result.order.id,
      url: result.checkoutUrl,
    };
  },
  async read(c, key) {
    const { apiPaymentCheckoutService } = await checkoutService();
    const order = await apiPaymentCheckoutService.getOrder(key, { merchantProfileId: c.merchant });
    if (
      order.id !== key ||
      order.environment !== 'sandbox' ||
      order.merchantTransactionId !== c.id ||
      order.amountUnit === 'MINOR' ||
      Number(order.subtotalAmount) !== c.amount ||
      Number(order.totalAmount) !== c.amount + Number(order.feeAmount) ||
      Number(order.taxAmount) !== 0 ||
      order.currency !== c.currency
    )
      throw Error('MISMATCH');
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
