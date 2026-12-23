import { minorDigits } from './money-unit.ts';
import type { sendEmail } from '../resend-service.ts';

interface Acquisition {
  provider?: string;
  userId: string;
  orderId: string;
  quantity: number;
  confirmedMinor: number;
  currency: string;
}

export async function deliverStripeRechargeReceipt(
  event: Acquisition,
  recipient: (id: string) => Promise<{email: string} | null>,
  send: typeof sendEmail,
) {
  // Historical acquisitions and other rails do not request a Stripe receipt.
  if (event.provider !== 'stripe') return;
  const { userId, orderId, quantity, confirmedMinor, currency } = event;
  if (!userId || !orderId || !Number.isSafeInteger(quantity) || quantity <= 0 ||
      !Number.isSafeInteger(confirmedMinor) || confirmedMinor <= 0) {
    throw new Error('RECHARGE_RECEIPT_INVALID');
  }
  const digits = minorDigits(currency);
  const amount = new Intl.NumberFormat('fr-FR', {
    style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits,
  }).format(confirmedMinor / 10 ** digits);
  const points = quantity.toLocaleString('fr-FR') + (quantity === 1 ? ' Point K' : ' Points K');
  const user = await recipient(userId);
  if (!user?.email) throw new Error('RECHARGE_RECEIPT_RECIPIENT_MISSING');
  const accepted = await send({
    to: user.email,
    idempotencyKey: 'stripe-recharge/' + orderId,
    subject: 'Votre recharge de ' + points + ' est confirmée',
    html: `<h1>Recharge confirmée</h1>
      <p>Votre paiement par carte de <strong>${amount}</strong> a été accepté.</p>
      <p>Nous avons crédité votre compte Konektag de <strong>${points}</strong>.</p>
      <p>Vous pouvez consulter votre solde et votre historique dans Mon compte.</p>`,
  });
  if (!accepted) throw new Error('RECHARGE_RECEIPT_SEND_FAILED');
}
