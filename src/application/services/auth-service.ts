import { keycloakAdapter } from '../../infrastructure/adapters/keycloak-adapter.ts';
import pool from '../../infrastructure/database/pool.ts';
import { encryptionService } from '../../infrastructure/adapters/encryption-service.ts';

export interface IdentityUpdate {
  firstName?: string;
  lastName?: string;
}

export class IdentityEditLockedError extends Error {
  readonly code = 'IDENTITY_EDIT_LOCKED_KYC';

  constructor() {
    super('Identity changes are locked during KYC review and after validation');
    this.name = 'IdentityEditLockedError';
  }
}

export class AuthService {
  async exchangeCode(code: string, codeVerifier: string, redirectUri: string) {
    return keycloakAdapter.exchangeCode(code, codeVerifier, redirectUri);
  }

  async refreshToken(refreshToken: string) {
    return keycloakAdapter.refreshToken(refreshToken);
  }

  async validateToken(accessToken: string) {
    return keycloakAdapter.validateToken(accessToken);
  }

  async getUserByKeycloakId(keycloakId: string) {
    const { rows } = await pool.query(
      `SELECT * FROM konektag.users WHERE keycloak_id = $1 AND deleted_at IS NULL`,
      [keycloakId],
    );
    return rows[0] ?? null;
  }
  
  async getUserWithAttributes(keycloakId: string) {
    // Get the user from database
    const dbUser = await this.getUserByKeycloakId(keycloakId);
    if (!dbUser) return null;

    try {
      // Get user details including attributes from Keycloak
      const keycloakUser = await keycloakAdapter.getUser(keycloakId);

      if (!keycloakUser) {
        console.error(`Failed to fetch Keycloak user attributes for ${keycloakId}`);
        return dbUser;
      }
      
      // Extract first/last name from attributes
      const firstName = keycloakUser.attributes?.firstName?.[0] || '';
      const lastName = keycloakUser.attributes?.lastName?.[0] || '';
      
      return {
        ...dbUser,
        firstName,
        lastName,
        email: keycloakUser.email
      };
    } catch (error) {
      console.error('Error fetching Keycloak user attributes:', error);
      // Return database user if we can't fetch from Keycloak
      return dbUser;
    }
  }

  async updateUserProfile(keycloakId: string, profileData: IdentityUpdate) {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const { rows } = await client.query(
        `SELECT u.id, u.state, u.encrypted_data,
                EXISTS (
                  SELECT 1 FROM konektag.kyc_orders k
                  WHERE k.user_id = u.id AND k.deleted_at IS NULL
                    AND k.status IN ('processing', 'pending_review', 'verified')
                ) AS has_locked_kyc
         FROM konektag.users u
         WHERE u.keycloak_id = $1 AND u.deleted_at IS NULL
         FOR UPDATE`,
        [keycloakId],
      );
      const dbUser = rows[0];
      if (!dbUser) throw new Error('USER_NOT_FOUND');
      if (['KYC_PROCESSING', 'KYC_PENDING_REVIEW', 'KYC_VALIDATED'].includes(dbUser.state)
        || dbUser.has_locked_kyc === true) {
        throw new IdentityEditLockedError();
      }

      const identity: IdentityUpdate = {};
      if (profileData.firstName !== undefined) identity.firstName = profileData.firstName.trim();
      if (profileData.lastName !== undefined) identity.lastName = profileData.lastName.trim();

      let encryptedProfile: Record<string, unknown> = {};
      if (dbUser.encrypted_data) {
        encryptedProfile = JSON.parse(encryptionService.decrypt(dbUser.encrypted_data));
      }
      const encryptedData = encryptionService.encrypt(JSON.stringify({ ...encryptedProfile, ...identity }));

      // Keep the PostgreSQL change uncommitted until Keycloak accepts the same
      // identity. A PostgreSQL failure therefore happens before the external
      // mutation; a Keycloak failure rolls the local change back.
      await client.query(
        `UPDATE konektag.users
         SET encrypted_data = $1, updated_at = now(), version = version + 1
         WHERE id = $2`,
        [encryptedData, dbUser.id],
      );
      await keycloakAdapter.updateUserIdentity(keycloakId, identity);

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }}

export const authService = new AuthService();
