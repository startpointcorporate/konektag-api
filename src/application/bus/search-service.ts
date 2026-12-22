import type { BusSearchProvider, BusSearchRequest, BusSearchResponse } from './contracts.ts';

export class BusSearchService {
  constructor(private readonly provider: BusSearchProvider, private readonly demo = false) {}

  async search(request: BusSearchRequest): Promise<BusSearchResponse> {
    const result = await this.provider.search(request);
    const departures = result.departures
      .filter(departure => departure.availableSeats >= request.travelers)
      .map(({ unitPrice, ...departure }) => ({
        ...departure,
        totalPrice: unitPrice * request.travelers,
      }))
      .sort((left, right) => left.departureTime.localeCompare(right.departureTime));

    return {
      status: result.partial ? 'partial' : departures.length === 0 ? 'empty' : 'success',
      query: {
        origin: request.origin,
        destination: request.destination,
        date: request.date,
        travelers: request.travelers,
      },
      departures,
      warnings: result.warnings,
      demo: this.demo,
    };
  }
}
