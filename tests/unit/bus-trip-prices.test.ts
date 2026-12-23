import { it, expect, vi } from 'vitest';
import { priceTrips } from '../../src/infrastructure/adapters/bus/trip-prices.ts';
it('uses the frozen order quantity and quotes identical local totals only once', async () => {
  const fare = () => ({ departure: { currency: 'XAF', totalPrice: 45000 } });
  const trips = { pending: [fare(), fare()], upcoming: [{ ...fare(), orderReference: 'a' }], history: [fare()] };
  const quote = vi.fn().mockResolvedValue({quantityK: 69});
  const result = await priceTrips(trips as any, async () => [{booking:'a', amount:'45000', currency:'XAF', quantity_k:'68'}], quote);
  expect(result.upcoming[0].departure.quantityK).toBe(68);
  expect(result.pending[0].departure.quantityK).toBe(69);
  expect(result.history[0].departure.quantityK).toBe(69);
  expect(quote).toHaveBeenCalledExactlyOnceWith({ sourceCurrency:'XAF', sourceAmountMinor:45000 });
});
it('keeps the original price when the rate is unavailable', async () => {
  const departure = {currency:'EUR',totalPrice:12};
  const quote = vi.fn().mockRejectedValue(new Error());
  await priceTrips({ pending: [{departure}], upcoming: [], history: [] } as any, undefined, quote);
  expect(quote).toHaveBeenCalledWith({sourceCurrency:'EUR',sourceAmountMinor:1200});
  expect(departure).not.toHaveProperty('quantityK');
});
