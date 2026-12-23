import { resolvePawaPayConfiguration, resolveStripeConfiguration } from '../../../infrastructure/adapters/provider-configuration.ts';

// Configuration names only. Credentials and webhook secrets never leave the API.
export function rechargeProviderKeys(country: string, provider: string): string[] {
  if (!/^[A-Z]{2}$/.test(country) || !['stripe','pawapay'].includes(provider)) return [];
  const prefix = 'KTG_' + country + '_' + provider.toUpperCase() + '_';
  return [provider === 'stripe' ? 'TEST' : 'SANDBOX', 'LIVE'].flatMap(mode => {
    const key = prefix + mode;
    try {
      if (provider === 'stripe') {
        const config = resolveStripeConfiguration(key);
        const suffix = mode.toLowerCase() + '_';
        if (!config.secretKey.startsWith('sk_' + suffix) || !config.publishableKey.startsWith('pk_' + suffix)) return [];
      } else if (!resolvePawaPayConfiguration(key).apiToken.trim()) return [];
      return [key];
    } catch { return []; }
  });
}
