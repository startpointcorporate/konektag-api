import { konektagFrappeSite, type KonektagSiteRoute } from '../../application/shared/konektag-site.ts';
const SUPPORTED_EVENTS = new Set([
  'MERCHANT_SALE_CREATED',
  'MERCHANT_SETTLEMENT_PREPARED',
  'MERCHANT_SETTLEMENT_APPROVED',
  'MERCHANT_SETTLEMENT_BANK_PENDING',
  'MERCHANT_SETTLEMENT_PROOF_AWAITING_VERIFICATION',
  'MERCHANT_SETTLEMENT_PROOF_REJECTED',
  'MERCHANT_SETTLEMENT_SETTLED',
  'CLEARING_FROZEN',
  'CLEARING_APPROVED',
  'CLEARING_SETTLED',
]);

export interface FrappeProjectionEvent {
  event_id: string;
  event_type: string;
  event_version: 1;
  operation_id: string;
  occurred_at: string;
  payload: Record<string, unknown>;
}

export function isFrappeProjectionEvent(eventType: string): boolean {
  return SUPPORTED_EVENTS.has(eventType);
}

export async function dispatchFrappeProjectionEvent(event: FrappeProjectionEvent): Promise<void> {
  if (!isFrappeProjectionEvent(event.event_type)) {
    throw new Error('FRAPPE_INTEGRATION_EVENT_UNSUPPORTED');
  }

  const baseUrl = process.env.ERPNEXT_URL?.replace(/\/$/, '');
  const secret = process.env.KONEKTAG_INTEGRATION_SECRET;
  if (!baseUrl) throw new Error('FRAPPE_INTEGRATION_URL_MISSING');
  if (!secret) throw new Error('FRAPPE_INTEGRATION_SECRET_MISSING');

  const response = await fetch(
    `${baseUrl}/api/method/konektag_integration.konektag_integration.api.receive_event`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Konektag-Integration-Secret': secret,
      },
      body: JSON.stringify(event),
    },
  );

  if (!response.ok) {
    throw new Error(`FRAPPE_INTEGRATION_HTTP_${response.status}`);
  }
}

// Booking events carry their original network route through the outbox.
// Resolve credentials at delivery time, without consulting the global ERP URL.
export async function dispatchRoutedProjection(event: FrappeProjectionEvent, route: KonektagSiteRoute) {
  if (!isFrappeProjectionEvent(event.event_type)) throw Error('FRAPPE_INTEGRATION_EVENT_UNSUPPORTED');
  if (!route?.site) throw Error('NETWORK_ROUTE_MISSING');
  const secret = process.env['MARKETPLACE_FRAPPE_' + route.site + '_INTEGRATION_SECRET'];
  if (!secret) throw Error('FRAPPE_INTEGRATION_SECRET_MISSING');
  const site = konektagFrappeSite(route, process.env, async (target, init) => {
    const headers = new Headers(init?.headers);
    headers.set('X-Konektag-Integration-Secret', secret);
    return fetch(target, { ...init, headers, redirect: 'error' });
  });
  const receipt = await site.call('konektag_integration.konektag_integration.api.receive_event', {
    ...event,
  });
  if (receipt?.event_id !== event.event_id) throw Error('FRAPPE_RECEIPT_MISSING');
}
