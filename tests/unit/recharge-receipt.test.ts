import { expect, it, vi } from 'vitest';
import { deliverStripeRechargeReceipt } from '../../src/application/services/pay/recharge-receipt.ts';

const event = { provider: 'stripe', orderId: 'order', userId: 'owner', quantity: 40, confirmedMinor: 4920, currency: 'EUR' };
it('retries a rejected receipt with the same key and the actual amount and points', async () => {
  const recipient = vi.fn().mockResolvedValue({email: 'owner@example.test'});
  const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  await expect(deliverStripeRechargeReceipt(event, recipient, send)).rejects.toThrow('SEND_FAILED');
  await deliverStripeRechargeReceipt(event, recipient, send);
  expect(recipient).toHaveBeenCalledWith('owner');
  expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
  expect(send.mock.calls[1][0]).toMatchObject({to:'owner@example.test', idempotencyKey:'stripe-recharge/order',
    html: expect.stringMatching(/49,20\s€.*40 Points K/s)});
});
it.each(['manual','pawapay',undefined])('ignores non Stripe and older events (%s)', async provider => {
  const recipient = vi.fn();
  await deliverStripeRechargeReceipt({...event, provider}, recipient, vi.fn());
  expect(recipient).not.toHaveBeenCalled();
});
