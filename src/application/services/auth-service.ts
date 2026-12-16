import { keycloakAdapter } from '../../infrastructure/adapters/keycloak-adapter.ts';
import pool from '../../infrastructure/database/pool.ts';
import { encryptionService } from '../../infrastructure/adapters/encryption-service.ts';

import { createHash } from 'node:crypto';
import { getCorrelationId } from '../../infrastructure/correlation-id.ts';
import { ProfileError, type IdentityUpdate } from './profile-contract.ts';
import { legalDocumentService, LegalDocumentsUnavailableError } from './legal-document-service.ts';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
type RemotePatch = Parameters<typeof keycloakAdapter.updateUserIdentity>[1];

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
      const firstName = keycloakUser.firstName || keycloakUser.attributes?.firstName?.[0] || '';
      const lastName = keycloakUser.lastName || keycloakUser.attributes?.lastName?.[0] || '';
      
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

  async requestEmailCode(keycloakId: string, address: string) {
    const { rows: [user] } = await pool.query(
      'SELECT locale FROM konektag.users WHERE keycloak_id=$1 AND deleted_at IS NULL', [keycloakId]);
    if (!user) throw new ProfileError(404, 'USER_NOT_FOUND');
    const { redisAdapter } = await import('../../infrastructure/adapters/redis-adapter.ts');
    const { emailService } = await import('./resend-service.ts');
    const code = await redisAdapter.issueProfileCode(keycloakId, address);
    if (!code) throw new ProfileError(429, 'EMAIL_CODE_RATE_LIMITED');
    if (!await emailService.sendTemplate('otpCode', user.locale === 'en' ? 'en' : 'fr', address, {
      firstName: '', currentYear: String(new Date().getFullYear()), code,
    })) throw new ProfileError(503, 'EMAIL_DELIVERY_FAILED');
  }

  async updateUserProfile(keycloakId: string, data: IdentityUpdate, legacyEvent = false) {
    const client = await pool.connect();
    let undo: RemotePatch | undefined;
    let committing = false;
    let prepared: Buffer | undefined;
    try {
      await client.query('BEGIN');
      const { rows: [user] } = await client.query(
        `SELECT u.id, u.encrypted_data, u.username, u.locale, u.phone_number,
          u.birth_date::text AS birth_date, u.payment_otp_email, u.k_send_history_email, u.state,
          COALESCE((SELECT jsonb_agg(jsonb_build_object('id', k.id, 'status', k.status)
            ORDER BY k.created_at)
            FROM konektag.kyc_orders k
            WHERE k.user_id = u.id AND k.deleted_at IS NULL), '[]'::jsonb) AS kyc_history
         FROM konektag.users u WHERE u.keycloak_id = $1 AND u.deleted_at IS NULL FOR UPDATE OF u`,
        [keycloakId],
      );
      if (!user) throw new ProfileError(404, 'USER_NOT_FOUND');
      let pii: Record<string, unknown>;
      try {
        pii = JSON.parse(encryptionService.decrypt(user.encrypted_data));
        if (!pii || typeof pii !== 'object' || Array.isArray(pii)) throw new Error();
      } catch { throw new ProfileError(500, 'PROFILE_DECRYPTION_FAILED'); }

      const columns: Record<string, unknown> = {};
      const remote: RemotePatch = {};
      const correctedIdentityFields: string[] = [];
      for (const field of ['firstName','lastName','birthDate'] as const) {
        const value = data[field];
        if (value === undefined) continue;
        const old = field === 'birthDate' ? user.birth_date ?? pii.birthDate ?? null : pii[field];
        if (value === old) continue;
        correctedIdentityFields.push(field);
        pii[field] = value;
        if (field === 'birthDate') columns.birth_date = value;
        else remote[field] = data[field];
      }
      for (const field of ['locale','country','address','city','displayName'] as const) {
        if (data[field] === undefined) continue;
        columns[field === 'displayName' ? 'display_name' : field] = data[field];
        pii[field] = data[field];
      }
      if (data.phoneNumber !== undefined && data.phoneNumber !== (user.phone_number ?? (pii.phone || null))) {
        pii.phone = data.phoneNumber ?? '';
        columns.phone_number = data.phoneNumber;
        columns.phone_hash = data.phoneNumber ? digest(data.phoneNumber) : null;
        columns.phone_verified = false;
      }

      const previousEmail = String(pii.email ?? '').trim().toLowerCase();
      const addresses = new Set<string>();
      if (data.email && data.email !== previousEmail) addresses.add(data.email);
      for (const [field, column] of [['paymentOtpEmail','payment_otp_email'],['kSendHistoryEmail','k_send_history_email']] as const) {
        const next = data[field];
        if (next !== undefined) {
          if (next && next !== user[column]?.toLowerCase() && next !== previousEmail) addresses.add(next);
          columns[column] = next;
        } else if (data.email && previousEmail && user[column]?.toLowerCase() === previousEmail) {
          columns[column] = data.email;
        }
      }
      if (addresses.size) {
        if (addresses.size !== 1 || !data.emailCode || !data.currentPassword)
          throw new ProfileError(422, 'EMAIL_VERIFICATION_REQUIRED');
        const { redisAdapter } = await import('../../infrastructure/adapters/redis-adapter.ts');
        if (!await redisAdapter.consumeProfileCode(keycloakId, [...addresses][0], data.emailCode))
          throw new ProfileError(422, 'INVALID_EMAIL_CODE');
        try { await keycloakAdapter.directGrant(user.username, data.currentPassword); }
        catch { throw new ProfileError(403, 'CURRENT_PASSWORD_INVALID'); }
      }
      if (data.email && data.email !== previousEmail) {
        remote.email = data.email;
        remote.emailVerified = true;
        pii.email = data.email;
        columns.email_hash = digest(data.email);
        columns.email_verified = true;
        columns.email_verification_token = null;
      }

      if (data.legalCountry && data.acceptedTerms && data.legalDocuments) {
        const country = data.legalCountry;
        const active = await legalDocumentService.active(country, data.locale ?? user.locale);
        const [terms, privacy] = active;
        for (const current of active) {
          if (!data.legalDocuments.some(d => d.type === current.type && d.id === current.id
            && d.version === current.version && d.hash === current.hash && d.country === current.country))
            throw new ProfileError(409, 'LEGAL_DOCUMENTS_CHANGED');
        }
        await client.query(
          `INSERT INTO konektag.legal_consents
           (user_id,accepted,legal_country,terms_document_id,terms_version,terms_hash,terms_content_snapshot,terms_url,
            privacy_document_id,privacy_version,privacy_hash,privacy_content_snapshot,privacy_url)
           VALUES ($1,true,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [user.id,country,terms.id,terms.version,terms.hash,terms.content,terms.url,
           privacy.id,privacy.version,privacy.hash,privacy.content,privacy.url]);
        Object.assign(columns, { legal_country: country, cgu_accepted_version: terms.version,
          privacy_accepted_version: privacy.version, cgu_accepted_at: new Date(), privacy_accepted_at: new Date() });
      }

      prepared = encryptionService.encrypt(JSON.stringify(pii));
      const sets = Object.keys(columns).map((name, i) => `${name} = $${i + 3}`);
      await client.query(
        `UPDATE konektag.users SET encrypted_data = $1, updated_at = now(), version = version + 1
          ${sets.length ? ', ' + sets.join(', ') : ''} WHERE id = $2`, [prepared, user.id, ...Object.values(columns)]);
      if (correctedIdentityFields.length) {
        await client.query(
          `INSERT INTO konektag.audit_logs (user_id, correlation_id, event_type, payload)
           VALUES ($1,$2,'KYC_IDENTITY_CORRECTED',$3)`,
          [user.id,getCorrelationId(),JSON.stringify({
            changedFields: correctedIdentityFields,
            userState: user.state,
            kycHistory: user.kyc_history ?? [],
          })]);
      }
      if (legacyEvent) {
        await client.query(
          `INSERT INTO konektag.outbox_events (correlation_id,aggregate_type,aggregate_id,event_type,event_version,payload)
           VALUES ($1,'User',$2,'UserProfileUpdated',1,$3)`,
          [getCorrelationId(),user.id,JSON.stringify({userId:user.id,keycloakId,changedFields:Object.keys(data)})]);
      }

      if (Object.keys(remote).length) {
        const before = await keycloakAdapter.getUser(keycloakId);
        if (!before) throw new ProfileError(503, 'KEYCLOAK_UNAVAILABLE');
        const original: RemotePatch = {};
        if (remote.firstName !== undefined) original.firstName = before.firstName ?? '';
        if (remote.lastName !== undefined) original.lastName = before.lastName ?? '';
        if (remote.email !== undefined) {
          if (before.email?.toLowerCase() !== previousEmail) throw new ProfileError(409, 'IDENTITY_CONFLICT');
          original.email = before.email;
          original.emailVerified = Boolean(before.emailVerified);
        }
        try {
          await keycloakAdapter.updateUserIdentity(keycloakId, remote);
        } catch (error) {
          // A timeout can follow a successful remote write. Only compensate
          // when a read confirms our exact patch, never a third party's change.
          const observed = await keycloakAdapter.getUser(keycloakId).catch(() => null);
          if (!observed) throw new ProfileError(503, 'PROFILE_RECONCILIATION_REQUIRED');
          if (Object.entries(remote).every(([k,v]) => observed[k as keyof RemotePatch] === v)) undo = original;
          throw error;
        }
        undo = original;
        const after = await keycloakAdapter.getUser(keycloakId);
        if (!after || Object.entries(remote).some(([k,v]) => after[k as keyof RemotePatch] !== v))
          throw new ProfileError(503, 'KEYCLOAK_WRITE_FAILED');
      }
      committing = true;
      await client.query('COMMIT');
    } catch (error: any) {
      if (committing) await client.query('ROLLBACK').catch(() => undefined);
      if (undo) {
        try {
          // A lost COMMIT acknowledgement does not imply the commit failed.
          if (committing) {
            const {rows:[saved]} = await pool.query(
              'SELECT encrypted_data FROM konektag.users WHERE keycloak_id=$1 AND deleted_at IS NULL',[keycloakId]);
            if (saved?.encrypted_data?.equals(prepared)) return;
          }
          await keycloakAdapter.updateUserIdentity(keycloakId, undo);
        } catch {
          await client.query('ROLLBACK').catch(() => undefined);
          throw new ProfileError(503, 'PROFILE_RECONCILIATION_REQUIRED');
        }
      }
      if (!committing) await client.query('ROLLBACK').catch(() => undefined);
      if (error.code === '23505' || error.message === 'IDENTITY_CONFLICT') throw new ProfileError(409, 'IDENTITY_CONFLICT');
      if (error instanceof LegalDocumentsUnavailableError) throw new ProfileError(503, 'LEGAL_DOCUMENTS_UNAVAILABLE');
      throw error;
    } finally { client.release(); }
  }
}

export const authService = new AuthService();
