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
      'locale', 'profileType', 'identityEditable', 'identityEditBlockedReason', 'legalCountry',
    ],
    properties: {
      firstName: { type: 'string', maxLength: 100 },
      lastName: { type: 'string', maxLength: 100 },
      displayName: nullableString(),
      username: { ...nullableString(), readOnly: true, description: 'Identifiant de connexion non modifiable par PUT /api/auth/me.' },
      email: { ...nullableString(), description: 'Nouvelle adresse avec code et confirmation du mot de passe actuel.' },
      birthDate: nullableString(),
      address: nullableString(),
      city: nullableString(),
      country: nullableString(),
      phoneNumber: nullableString(),
      kSendHistoryEmail: nullableString(),
      paymentOtpEmail: nullableString(),
      emailVerified: { type: 'boolean', readOnly: true },
      phoneVerified: { type: 'boolean', readOnly: true },
      locale: nullableString(),
      profileType: { ...nullableString(), readOnly: true },
      legalCountry: nullableString(),
      identityEditBlockedReason: { enum: [null,'KYC_REVIEW_OR_VALIDATED'] },
      identityLockDetail: { enum: [null, 'KYC_IN_REVIEW', 'KYC_REVALIDATION_REQUIRED'] },
      identityEditable: { type: 'boolean', readOnly: true },
    },
  };
  route.get.description = 'Retourne le profil de la session authentifiée et la capacité serveur de modifier son identité.';
  route.get.responses['200'] = { description: 'Profil courant.', content: { 'application/json': { schema: profile } } };

  route.put.description = 'Modification partielle du compte connecté. Envoyer requestEmailCode seul puis confirmer la nouvelle adresse avec emailCode et currentPassword. Le code expire après cinq minutes. Le login et le mot de passe ne sont pas modifiables. Le pays légal nécessite une nouvelle acceptation des deux documents actifs. Le verrou KYC concerne firstName, lastName et birthDate.';
  const email = { type: 'string', format: 'email', maxLength: 255 };
  const update = {
    type: 'object', additionalProperties: false, minProperties: 1,
    properties: {
      firstName: { type: 'string', minLength: 1, maxLength: 100 },
      lastName: { type: 'string', minLength: 1, maxLength: 100 },
      displayName: nullableString(), birthDate: { type: ['string','null'], format: 'date' },
      address: nullableString(), city: nullableString(), country: nullableString(),
      phoneNumber: { ...nullableString(), description: 'Facultatif. Une modification désactive phoneVerified.' },
      paymentOtpEmail: nullableString(), kSendHistoryEmail: nullableString(),
      email, emailCode: { type: 'string', pattern: '^[0-9]{6}$', writeOnly: true },
      currentPassword: { type: 'string', format: 'password', writeOnly: true },
      locale: { enum: ['fr','en','ar','pt','es','sw','ha','yo','zh','hi'] },
      legalCountry: { type: 'string', pattern: '^[a-zA-Z]{2}$' }, acceptedTerms: { const: true },
      legalDocuments: { type: 'array', minItems: 2, maxItems: 2, items: {
        type: 'object', required: ['id','type','country','version','content','url','hash'],
        properties: { id: {type:'string'}, type: {enum:['terms','privacy']}, country:{type:'string'},
          version:{type:'string'}, content:{type:'string'}, url:{type:'string',format:'uri'}, hash:{type:'string',pattern:'^[a-f0-9]{64}$'} }
      } },
    },
    dependentRequired: {email: ['emailCode','currentPassword'], legalCountry:['acceptedTerms','legalDocuments'],
      legalDocuments:['acceptedTerms','legalCountry'], acceptedTerms:['legalDocuments','legalCountry']},
  };
  route.put.requestBody = { required: true, content: { 'application/json': { schema: { oneOf: [
    update, { type: 'object', additionalProperties: false, required: ['requestEmailCode'], properties: { requestEmailCode: {...email} } }
  ] } } } };
  for (const [status, description] of Object.entries({
    200:'Profil mis à jour.',202:'EMAIL_CODE_SENT',400:'INVALID_JSON',403:'CURRENT_PASSWORD_INVALID',
    409:'IDENTITY_EDIT_LOCKED_KYC (KYC_REVIEW_OR_VALIDATED) — KYC_IN_REVIEW, KYC_REVALIDATION_REQUIRED, IDENTITY_CONFLICT ou LEGAL_DOCUMENTS_CHANGED',
    422:'INVALID_IDENTITY_UPDATE, INVALID_EMAIL_CODE ou EMAIL_VERIFICATION_REQUIRED',
    429:'EMAIL_CODE_RATE_LIMITED',503:'Indisponibilité du fournisseur ou PROFILE_RECONCILIATION_REQUIRED',
  })) route.put.responses[status] = { description };
  paths['/api/account/update-profile'].post.responses['409'] = {description:'Même verrou KYC que PUT /api/auth/me.'};
}
