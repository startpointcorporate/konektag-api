import { apiPaymentCheckoutService, type CreateApiPaymentOrderInput } from './api-payment-checkout-service.ts';

// Merchant API and first-party callers must send buyers to the same hosted checkout.
export async function createMerchantCheckout(
  input: CreateApiPaymentOrderInput,
  locale: string,
  requestUrl?: string,
) {
  const site = process.env.PUBLIC_SITE_URL || requestUrl;
  if (!site) throw new Error('CHECKOUT_SITE_UNCONFIGURED');
  const url = new URL('/' + encodeURIComponent(locale) + '/pay/checkout/', site);
  if (!requestUrl && url.protocol !== 'https:') throw new Error('CHECKOUT_SITE_INVALID');
  const { order, checkoutToken } = await apiPaymentCheckoutService.createOrder(input);
  if (!checkoutToken) return { order, checkoutUrl: null };
  url.searchParams.set('token', checkoutToken);
  return { order, checkoutUrl: url.toString() };
}
