// The projection reader only has SELECT on published establishments. These are
// verified IDs from the Congo city registry, including historical publisher keys.
// Never merge unrelated towns by display name, even within the same country.
const congoCities = [
  { id: '4e2e5f42-f781-49b8-a16e-08e5c0d608d8', name: 'Pointe-Noire', slug: 'pointe-noire',
    aliases: ['PNR', 'Pointe-noire', 'Pointe-Noire', 'pointe-noire'] },
  { id: '5b253c9c-c9db-4178-949e-e6d75c811dfe', name: 'Brazzaville', slug: 'brazzaville', aliases: [] },
];

export function publishedCity(country: unknown, key: unknown) {
  if (country !== 'CG' || typeof key !== 'string') return undefined;
  const city = congoCities.find(c => c.id === key || c.aliases.includes(key));
  return city && { id: city.id, name: city.name, slug: city.slug };
}

export function publishedCityKeys(country?: string, key?: string) {
  if (!key) return null;
  const city = country === 'CG' && congoCities.find(c => c.id === key || c.aliases.includes(key));
  return city ? [city.id, ...city.aliases] : [key];
}
