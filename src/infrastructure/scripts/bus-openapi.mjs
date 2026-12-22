const city = { type: 'string', minLength: 2, maxLength: 80, pattern: "^[\\p{L}][\\p{L}\\p{M} .'-]{1,79}$" };
const copy = value => structuredClone(value);
const query = {
  type: 'object',
  required: ['origin', 'destination', 'date', 'travelers'],
  properties: {
    origin: copy(city),
    destination: copy(city),
    date: { type: 'string', format: 'date' },
    travelers: { type: 'integer', minimum: 1, maximum: 20 },
  },
  additionalProperties: false,
};
const departure = {
  type: 'object',
  required: ['reference', 'carrier', 'departureTime', 'arrivalTime', 'availableSeats', 'currency', 'totalPrice'],
  properties: {
    reference: { type: 'string' },
    carrier: { type: 'string' },
    departureTime: { type: 'string', format: 'date-time' },
    arrivalTime: { type: 'string', format: 'date-time' },
    boardingPoint: { type: 'string' },
    arrivalPoint: { type: 'string' },
    availableSeats: { type: 'integer', minimum: 0 },
    currency: { type: 'string', pattern: '^[A-Z]{3}$' },
    totalPrice: { type: 'integer', minimum: 0, description: 'Total for every traveler in the request, in currency units.' },
  },
  additionalProperties: false,
};

export function documentBusSearch(paths) {
  const operation = paths['/api/public/bus/search']?.get;
  if (!operation) throw new Error('Missing bus search route');
  operation.summary = 'Search bus departures';
  operation.description = 'Dedicated public bus-search facade. Only the isolated Dev preview and tests serve demonstration data. The central API returns 503 until a carrier is connected. Future carrier integrations implement the provider adapter and call each carrier API directly.';
  operation.security = [];
  operation['x-error-codes'] = ['BUS_SEARCH_UNAVAILABLE'];
  operation.parameters = [
    { name: 'origin', in: 'query', required: true, schema: copy(city) },
    { name: 'destination', in: 'query', required: true, schema: copy(city) },
    { name: 'date', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
    { name: 'travelers', in: 'query', required: true, schema: { type: 'integer', minimum: 1, maximum: 20 } },
    { name: 'scenario', in: 'query', required: false, description: 'Dev/test demo scenario. Omit in normal clients.', schema: { type: 'string', enum: ['success', 'empty', 'partial', 'unavailable'], default: 'success' } },
  ];
  const envelope = status => ({
    type: 'object',
    required: ['status', 'query', 'departures', 'warnings', 'demo'],
    properties: {
      status: { type: 'string', const: status },
      query: copy(query),
      departures: { type: 'array', items: copy(departure) },
      warnings: { type: 'array', items: { type: 'string' } },
      demo: { type: 'boolean' },
    },
    additionalProperties: false,
  });
  operation.responses = {
    '200': {
      description: 'Available departures, an empty result, or a partial response. Departures with fewer seats than travelers are excluded.',
      content: { 'application/json': { schema: { oneOf: [envelope('success'), envelope('empty'), envelope('partial')] } } },
    },
    '400': {
      description: 'Invalid search criteria.',
      content: { 'application/json': { schema: { type: 'object', required: ['error', 'fields'], properties: { error: { const: 'INVALID_BUS_SEARCH' }, fields: { type: 'object', additionalProperties: { type: 'string' } } } } } },
    },
    '503': {
      description: 'Bus search is disabled or the selected provider is unavailable.',
      content: { 'application/json': { schema: { type: 'object', required: ['error', 'retryable', 'demo'], properties: { error: { const: 'BUS_SEARCH_UNAVAILABLE' }, retryable: { const: true }, demo: { type: 'boolean' } }, additionalProperties: false } } },
    },
  };
  operation['x-demo-data'] = 'Two fictitious carriers on Pointe-Noire ↔ Brazzaville. References and carrier names contain DEMO/(démo).';
}
