import type { RouteHandler } from '../../http';
import { authService } from '../../../application/services/auth-service.ts';
import { profileUpdate, ProfileError } from '../../../application/services/profile-contract.ts';

const ALLOWED_FIELDS = ['firstName', 'lastName', 'locale', 'country'] as const;

export const POST: RouteHandler = async ({ request, locals }) => {
  try {
    const user = locals.user;
    if (!user) return new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 });
    const keycloakId = user.keycloak_id;

    const body = await request.json();
    const changedFields: string[] = [];

    // Valider les champs envoyés
    for (const field of Object.keys(body)) {
      if (!(ALLOWED_FIELDS as readonly string[]).includes(field)) {
        return new Response(JSON.stringify({ error: `Champ non autorisé: ${field}` }), { status: 400 });
      }
      changedFields.push(field);
    }

    if (changedFields.length === 0) {
      return new Response(JSON.stringify({ error: 'Aucun champ à mettre à jour' }), { status: 400 });
    }

    const update = profileUpdate.safeParse(body);
    if (!update.success) return Response.json({ error: 'INVALID_IDENTITY_UPDATE' }, { status: 422 });
    await authService.updateUserProfile(keycloakId, update.data, true);
    return Response.json({ success: true, changedFields });
  } catch (error) {
    if (error instanceof ProfileError) {
      const code = error.message === 'PROFILE_DECRYPTION_FAILED' ? 'Erreur de déchiffrement'
        : error.message === 'USER_NOT_FOUND' ? 'Utilisateur introuvable' : error.message;
      return Response.json({ error: code }, { status: error.status });
    }
    return Response.json({ error: 'PROFILE_UPDATE_FAILED' }, { status: 500 });
  }
};
