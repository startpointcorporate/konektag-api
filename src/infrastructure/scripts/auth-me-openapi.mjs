const nullableString = () => ({ anyOf: [{ type: 'string' }, { type: 'null' }] });

export function documentAuthMe(paths) {
  const route = paths['/api/auth/me'];
  if (!route) return;

  const profile = {
    type: 'object',
    additionalProperties: false,
    required: [
      'firstName', 'lastName', 'displayName', 'username', 'email', 'birthDate', 'address', 'city',
      'country', 'phoneNumber', 'kSendHistoryEmail', 'paymentOtpEmail', 'emailVerified', 'phoneVerified',
      'locale', 'profileType', 'identityEditable', 'identityEditBlockedReason',
    ],
    properties: {
      firstName: { type: 'string', maxLength: 100 },
      lastName: { type: 'string', maxLength: 100 },
      displayName: nullableString(),
      username: { ...nullableString(), readOnly: true, description: 'Identifiant de connexion non modifiable par PUT /api/auth/me.' },
      email: { ...nullableString(), readOnly: true, description: 'Identifiant de connexion non modifiable par PUT /api/auth/me.' },
      birthDate: { ...nullableString(), readOnly: true },
      address: { ...nullableString(), readOnly: true },
      city: { ...nullableString(), readOnly: true },
      country: { ...nullableString(), readOnly: true },
      phoneNumber: { ...nullableString(), readOnly: true },
      kSendHistoryEmail: { ...nullableString(), readOnly: true },
      paymentOtpEmail: { ...nullableString(), readOnly: true },
      emailVerified: { type: 'boolean', readOnly: true },
      phoneVerified: { type: 'boolean', readOnly: true },
      locale: { ...nullableString(), readOnly: true },
      profileType: { ...nullableString(), readOnly: true },
      identityEditable: { type: 'boolean', readOnly: true },
      identityEditBlockedReason: {
        anyOf: [{ type: 'string', const: 'KYC_REVIEW_OR_VALIDATED' }, { type: 'null' }],
        readOnly: true,
      },
    },
  };
  route.get.description = 'Retourne le profil de la session authentifiée et la capacité serveur de modifier son identité.';
  route.get.responses['200'] = { description: 'Profil courant.', content: { 'application/json': { schema: profile } } };

  route.put.description = 'Modifie uniquement firstName et/ou lastName pour la session authentifiée. Les identifiants de connexion et tous les autres champs sont rejetés. La modification est verrouillée pendant le traitement ou la revue KYC et après validation, car aucun parcours de revalidation de l’identité validée n’existe.';
  route.put.requestBody = {
    required: true,
    content: { 'application/json': { schema: {
      type: 'object', additionalProperties: false, minProperties: 1,
      properties: {
        firstName: { type: 'string', minLength: 1, maxLength: 100 },
        lastName: { type: 'string', minLength: 1, maxLength: 100 },
      },
    } } },
  };
  route.put.responses['200'] = { description: 'Identité mise à jour dans Keycloak et la copie chiffrée PostgreSQL.' };
  route.put.responses['400'] = { description: 'INVALID_JSON' };
  route.put.responses['409'] = {
    description: 'IDENTITY_EDIT_LOCKED_KYC — modification interdite pendant une revue KYC ou après validation.',
    content: { 'application/json': { schema: {
      type: 'object', additionalProperties: false, required: ['error', 'reason'],
      properties: {
        error: { type: 'string', const: 'IDENTITY_EDIT_LOCKED_KYC' },
        reason: { type: 'string', const: 'KYC_REVIEW_OR_VALIDATED' },
      },
    } } },
  };
  route.put.responses['422'] = { description: 'INVALID_IDENTITY_UPDATE — champ absent, inconnu, vide ou trop long.' };
}
