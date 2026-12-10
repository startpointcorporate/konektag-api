/** Calendar-month proration in the Network's time zone, rounded once in minor units. */
export function upgradeProration(input: {
  currentMonthlyMinor: number;
  targetMonthlyMinor: number;
  at: Date;
  timeZone: string;
}): number {
  const { currentMonthlyMinor, targetMonthlyMinor, at, timeZone } = input;
  if (!Number.isSafeInteger(currentMonthlyMinor) || !Number.isSafeInteger(targetMonthlyMinor)
    || currentMonthlyMinor < 0 || targetMonthlyMinor <= currentMonthlyMinor || !Number.isFinite(at.getTime())) {
    throw new RangeError('INVALID_SUBSCRIPTION_UPGRADE');
  }

  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
  });
  const part = Object.fromEntries(formatter.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  const monthEnd = Date.UTC(part.year, part.month, 1);
  const localTime = Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second, at.getUTCMilliseconds());
  const monthLengthMs = monthEnd - Date.UTC(part.year, part.month - 1, 1);
  const delta = BigInt(targetMonthlyMinor - currentMonthlyMinor);
  const remaining = BigInt(monthEnd - localTime);
  const duration = BigInt(monthLengthMs);
  return Number((delta * remaining + duration / 2n) / duration);
}
