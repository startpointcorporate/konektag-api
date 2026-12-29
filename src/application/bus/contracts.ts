export const BUS_SEARCH_SCENARIOS = ['success', 'empty', 'partial', 'unavailable'] as const;

export type BusSearchScenario = (typeof BUS_SEARCH_SCENARIOS)[number];

export interface BusSearchRequest {
  origin: string;
  destination: string;
  date: string;
  travelers: number;
  scenario: BusSearchScenario;
}

export const amenityKeys = ['air_conditioning','wifi','usb_charging','reclining_seats','onboard_toilets'] as const;
export type BusAmenities = Record<typeof amenityKeys[number],boolean>;

export interface BusProviderDeparture {
  amenities?: BusAmenities;
  reference: string;
  carrier: string;
  logoUrl?: string;
  photoUrl?: string;
  photoIndicative?: boolean;
  departureTime: string;
  arrivalTime: string;
  boardingPoint?: string;
  arrivalPoint?: string;
  availableSeats: number;
  currency: string;
  unitPrice: number;
}

export interface BusDeparture extends Omit<BusProviderDeparture, 'unitPrice'> {
  totalPrice: number;
  quantityK?: number;
}

export interface BusProviderResult {
  departures: BusProviderDeparture[];
  partial: boolean;
  warnings: string[];
}

export interface BusSearchProvider {
  readonly id: string;
  search(request: BusSearchRequest): Promise<BusProviderResult>;
}

export interface BusSearchResponse {
  status: 'success' | 'empty' | 'partial';
  query: Omit<BusSearchRequest, 'scenario'>;
  departures: BusDeparture[];
  warnings: string[];
  demo: boolean;
}

export class BusSearchUnavailableError extends Error {
  readonly code = 'BUS_SEARCH_UNAVAILABLE';
}

export type BusRoute = Omit<BusSearchRequest, 'scenario'> & { country?: string };
export interface BusHold {
  holdReference: string;
  expiresAt: string;
  query: BusRoute;
  departure: BusDeparture;
}
export type Buyer = { publicWeb?: boolean; design?: boolean; email: string; account: boolean; language?: 'fr' | 'en' };
export type Delivery = 'pending' | 'sent' | 'failed';
export interface BusOrder extends BusHold {
  publicWeb?: boolean; design?: boolean;
  carrierPage?: string;
  emailStatus?: Delivery;
  orderReference: string;
  confirmedAt: string;
  tickets: Array<{ reference: string; passenger: string }>;
}
export type BusPendingTrip = Pick<BusHold, 'query' | 'departure' | 'expiresAt'> & {
  passengers?: string[];
  status: 'expired' | 'awaiting_passengers' | 'awaiting_payment' | 'paid_pending_confirmation';
  holdReference?: string;
  orderReference?: string;
  checkoutUrl?: string;
  contactRequired?: boolean;
};
export interface BusTrips {
  pending: BusPendingTrip[];
  upcoming: BusOrder[];
  history: BusOrder[];
}

// Each carrier adapter owns its API calls and maps its identifiers to this contract.
export interface BusProvider extends BusSearchProvider {
  carriers?(): import('./progress.ts').Carrier[];
  hold(owner: string, request: BusSearchRequest, reference: string, short: boolean): Promise<BusHold>;
  renew?(owner: string, order: string, date?: string): Promise<BusHold & { passengers: string[] }>;
  checkout(
    owner: string,
    hold: string,
    passengers: string[],
    buyer: Buyer,
  ): Promise<BusOrder | import('../booking/engine.ts').Pending>;
  resume(owner: string, id: string): Promise<BusOrder | import('../booking/engine.ts').Pending>;
  webhook(body: string, sig: string): Promise<void>;
  confirm(owner: string, hold: string, passengers: string[], buyer?: Buyer): Promise<BusOrder>;
  tickets(owner: string, token: string): Promise<BusOrder>;
  retry(owner: string, hold: string): Promise<Delivery>;
  rememberPayment?(owner: string, slug: string): void;
  trips(owner: string, account?: boolean): Promise<BusTrips>;
}
export class BusFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
