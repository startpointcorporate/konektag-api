// Copy schemas before inserting them: YAML aliases would renumber unrelated
// anchors in the generated specification and create a repository-wide diff.
const json = schema => ({ 'application/json': { schema: JSON.parse(JSON.stringify(schema)) } });
const error = { type: 'object', required: ['error'], properties: { error: { type: 'string' } } };
const status = { type: 'string', enum: ['pending_review', 'verified', 'rejected'] };
const order = {
  type: 'object',
  required: ['id', 'userId', 'username', 'status', 'hasIdDocument', 'createdAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    userId: { type: 'string', format: 'uuid' },
    username: { type: 'string' },
    userState: { type: 'string' },
    country: { type: ['string', 'null'], pattern: '^[A-Z]{2}$' },
    status,
    hasIdDocument: { type: 'boolean', description: 'Indique si une pièce privée est disponible, sans exposer sa clé de stockage.' },
    rejectionReason: { type: ['string', 'null'] },
    attempt: { type: 'integer' },
    ocrData: {},
    createdAt: { type: 'string', format: 'date-time' },
    verifiedAt: { type: ['string', 'null'], format: 'date-time' },
  },
};

export function documentKycAdmin(paths) {
  const route = paths['/api/admin/kyc'];
  if (route?.get) {
    const generatedErrorSchema = route.get.responses['200'].content['application/json'].schema;
    const generatedErrorContent = () => ({ 'application/json': { schema: generatedErrorSchema } });
    route.get.description = 'Liste ou détail KYC protégé par une permission de rôle et une habilitation nominative centrale active. La liste n’est pas plafonnée, est triée du plus ancien au plus récent et expose des totaux exacts.';
    route.get.parameters = [
      { name: 'status', in: 'query', schema: { type: 'string', enum: ['pending_review', 'verified', 'rejected', 'processed', 'all'], default: 'pending_review' } },
      { name: 'country', in: 'query', schema: { type: 'string', pattern: '^[A-Z]{2}$' } },
      { name: 'orderId', in: 'query', schema: { type: 'string', format: 'uuid' }, description: 'Présent pour demander un dossier unique plutôt que la liste.' },
    ];
    route.get.responses['200'].content = json({
      oneOf: [
        {
          type: 'object', required: ['orders', 'total', 'pendingReviewTotal', 'filters'],
          properties: {
            orders: { type: 'array', items: order },
            total: { type: 'integer', minimum: 0, description: 'Total exact correspondant aux filtres.' },
            pendingReviewTotal: { type: 'integer', minimum: 0, description: 'Total exact pending_review, limité au pays demandé le cas échéant.' },
            filters: {
              type: 'object', required: ['status', 'country'],
              properties: {
                status: { type: 'string', enum: ['pending_review', 'verified', 'rejected', 'processed', 'all'] },
                country: { type: ['string', 'null'] },
              },
            },
          },
        },
        { ...order, properties: { ...order.properties, profile: { type: 'object' } } },
      ],
    });
    route.get.responses['400'] = { description: 'INVALID_STATUS ou INVALID_COUNTRY.', content: json(error) };
    route.get.responses['403'] = { description: 'Permission de rôle ou habilitation nominative absente.', content: json(error) };
    route.get.responses['404'] = { description: 'Dossier inconnu.', content: json(error) };
    route.get.responses.default.content = generatedErrorContent();
  }

  if (route?.post) {
    const generatedErrorSchema = route.post.responses['200'].content['application/json'].schema;
    const generatedErrorContent = () => ({ 'application/json': { schema: generatedErrorSchema } });
    route.post.description = 'Décide une seule fois un dossier pending_review sous verrou PostgreSQL. Une permission kyc:write et une habilitation nominative centrale active sont obligatoires.';
    route.post.requestBody = { required: true, content: json({
      type: 'object', additionalProperties: false, required: ['orderId', 'action'],
      properties: {
        orderId: { type: 'string', format: 'uuid' },
        action: { type: 'string', enum: ['approve', 'reject'] },
        reason: { type: 'string', minLength: 3 },
      },
    }) };
    route.post.responses['200'].content = json({
      type: 'object', required: ['success', 'action'],
      properties: { success: { type: 'boolean', const: true }, action: { type: 'string', enum: ['approve', 'reject'] } },
    });
    route.post.responses['400'] = { description: 'Requête invalide ou motif de refus absent.', content: json(error) };
    route.post.responses['403'] = { description: 'Permission de rôle ou habilitation nominative absente.', content: json(error) };
    route.post.responses['404'] = { description: 'Dossier inconnu.', content: json(error) };
    route.post.responses['409'] = { description: 'ALREADY_DECIDED : une décision concurrente a déjà été validée.', content: json(error) };
    route.post.responses.default.content = generatedErrorContent();
  }

  const document = paths['/api/admin/kyc/document']?.get;
  if (document) {
    const generatedErrorSchema = document.responses['200'].content['application/json'].schema;
    const generatedErrorContent = () => ({ 'application/json': { schema: generatedErrorSchema } });
    document.description = 'Télécharge une pièce KYC après contrôle de la permission kyc:read et de l’habilitation nominative centrale.';
    document.parameters = [{ name: 'orderId', in: 'query', required: true, schema: { type: 'string', format: 'uuid' } }];
    document.responses['200'].content = {
      'image/png': { schema: { type: 'string', format: 'binary' } },
      'image/jpeg': { schema: { type: 'string', format: 'binary' } },
      'application/pdf': { schema: { type: 'string', format: 'binary' } },
      'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
    };
    document.responses['403'] = { description: 'Permission de rôle ou habilitation nominative absente.', content: json(error) };
    document.responses['404'] = { description: 'Dossier inconnu.', content: json(error) };
    document.responses.default.content = generatedErrorContent();
  }
}
