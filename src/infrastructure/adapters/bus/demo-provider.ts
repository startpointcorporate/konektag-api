import {
  BusSearchUnavailableError,
  type BusProviderDeparture,
  type BusProviderResult,
  type BusSearchProvider,
  type BusSearchRequest,
} from '../../../application/bus/contracts.ts';

const ROUTES = new Set([
  'pointe-noire|brazzaville',
  'brazzaville|pointe-noire',
]);

function normalized(value: string) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
}

function at(date: string, time: string) {
  return `${date}T${time}:00+01:00`;
}

function fixtures(request: BusSearchRequest): BusProviderDeparture[] {
  const forward = normalized(request.origin) === 'pointe-noire';
  const points = forward
    ? { boarding: 'Gare de Vindoulou', arrival: 'Gare routière de Moungali' }
    : { boarding: 'Gare routière de Moungali', arrival: 'Gare de Vindoulou' };
  return [
    {
      reference: `DEMO-EQ-${request.date.replaceAll('-', '')}-0700`,
      carrier: 'Équateur Express (démo)',
      departureTime: at(request.date, '07:00'),
      arrivalTime: at(request.date, '15:30'),
      boardingPoint: points.boarding,
      arrivalPoint: points.arrival,
      availableSeats: 8,
      currency: 'XAF',
      unitPrice: 15_000,
    },
    {
      reference: `DEMO-FL-${request.date.replaceAll('-', '')}-0930`,
      carrier: 'Fleuve Voyages (démo)',
      departureTime: at(request.date, '09:30'),
      arrivalTime: at(request.date, '18:15'),
      boardingPoint: points.boarding,
      arrivalPoint: points.arrival,
      availableSeats: 4,
      currency: 'XAF',
      unitPrice: 17_500,
    },
    {
      reference: `DEMO-EQ-${request.date.replaceAll('-', '')}-1330`,
      carrier: 'Équateur Express (démo)',
      departureTime: at(request.date, '13:30'),
      arrivalTime: at(request.date, '22:00'),
      boardingPoint: points.boarding,
      arrivalPoint: points.arrival,
      availableSeats: 2,
      currency: 'XAF',
      unitPrice: 14_000,
    },
  ];
}

// The simulated carrier sets its deadline at reservation time. The Web only
// receives the resulting expiresAt, as it would from a partner's hold API.
const holdPolicies = new Map([
  ['EQ', { seconds: 600, setting: 'BUS_SANDBOX_EQ_HOLD_SECONDS' }],
  ['FL', { seconds: 900, setting: 'BUS_SANDBOX_FL_HOLD_SECONDS' }],
]);

export class DemoBusSearchProvider implements BusSearchProvider {
  readonly id = 'demo';

  holdDeadline(departure: BusProviderDeparture, now: number, short: boolean): number {
    const policy = holdPolicies.get(departure.reference.split('-')[1]);
    if (!policy) throw new BusSearchUnavailableError('Missing carrier hold policy');
    const raw = process.env[policy.setting] ?? String(policy.seconds);
    const seconds = Number(raw);
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(seconds * 1000))
      throw new BusSearchUnavailableError('Invalid carrier hold duration');
    const duration = short ? Math.min(seconds, 5) : seconds;
    return Math.min(Date.parse(departure.departureTime), now + duration * 1000);
  }

  async search(request: BusSearchRequest): Promise<BusProviderResult> {
    if (request.scenario === 'unavailable') throw new BusSearchUnavailableError('Demo bus provider unavailable');
    const route = `${normalized(request.origin)}|${normalized(request.destination)}`;
    if (request.scenario === 'empty' || !ROUTES.has(route)) {
      return { departures: [], partial: false, warnings: [] };
    }
    const departures = fixtures(request);
    if (request.scenario === 'partial') {
      return {
        departures: departures.map(({ boardingPoint: _boardingPoint, arrivalPoint: _arrivalPoint, ...departure }) => departure),
        partial: true,
        warnings: ['DEMO_STOP_DETAILS_UNAVAILABLE'],
      };
    }
    return { departures, partial: false, warnings: [] };
  }
}
