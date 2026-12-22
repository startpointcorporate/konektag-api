export const BUS_SEARCH_SCENARIOS = ['success', 'empty', 'partial', 'unavailable'] as const;

export type BusSearchScenario = typeof BUS_SEARCH_SCENARIOS[number];

export interface BusSearchRequest {
  origin: string;
  destination: string;
  date: string;
  travelers: number;
  scenario: BusSearchScenario;
}

export interface BusProviderDeparture {
  reference: string;
  carrier: string;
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
