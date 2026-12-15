import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createContext } from '../../src/api/http.ts';

const m = vi.hoisted(() => ({
  query: vi.fn(), getUser: vi.fn(), decrypt: vi.fn(), updateUserProfile: vi.fn(),
  IdentityEditLockedError: class IdentityEditLockedError extends Error {
    readonly code = 'IDENTITY_EDIT_LOCKED_KYC';
  },
}));
vi.mock('../../src/infrastructure/database/pool.ts', () => ({ default: { query: m.query } }));
vi.mock('../../src/infrastructure/adapters/keycloak-adapter.ts', () => ({ keycloakAdapter: { getUser: m.getUser } }));
vi.mock('../../src/infrastructure/adapters/encryption-service.ts', () => ({ encryptionService: { decrypt: m.decrypt } }));
vi.mock('../../src/application/services/auth-service.ts', () => ({
  authService: { updateUserProfile: m.updateUserProfile },
  IdentityEditLockedError: m.IdentityEditLockedError,
}));
import { GET, PUT } from '../../src/api/routes/auth/me.ts';

function context(method: 'GET' | 'PUT', body?: unknown) {
  const request = new Request('https://api.invalid/api/auth/me', {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const result = createContext(request);
  result.locals.user = { keycloak_id: 'session-keycloak-id' };
  return result;
}

beforeEach(() => {
  vi.resetAllMocks();
  m.query.mockResolvedValue({ rows: [{
    username: 'ada.test', locale: 'fr', state: 'OTP_VERIFIED', email_verified: true, phone_verified: false,
    display_name: null, birth_date: null, address: null, city: null, country: null, phone_number: null,
    k_send_history_email: null, payment_otp_email: null, profile_type: 'personal', encrypted_data: Buffer.from('pii'),
    has_locked_kyc: false,
  }] });
  m.getUser.mockResolvedValue({ firstName: 'Ada', lastName: 'Test', email: 'ada@example.invalid' });
  m.decrypt.mockReturnValue(JSON.stringify({ firstName: 'Old', lastName: 'Name' }));
});

describe('GET /api/auth/me identity contract', () => {
  it('uses the session identity and publishes edit capability', async () => {
    const response = await GET(context('GET'));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      firstName: 'Ada', lastName: 'Test', username: 'ada.test', email: 'ada@example.invalid',
      identityEditable: true, identityEditBlockedReason: null,
    });
    expect(m.query).toHaveBeenCalledWith(expect.any(String), ['session-keycloak-id']);
    expect(m.getUser).toHaveBeenCalledWith('session-keycloak-id');
  });

  it('aligns the capability with an existing reviewed or verified KYC order', async () => {
    m.query.mockResolvedValueOnce({ rows: [{
      username: 'ada.test', state: 'COMPLETED', encrypted_data: null, has_locked_kyc: true,
    }] });
    const response = await GET(context('GET'));
    expect(await response.json()).toMatchObject({
      identityEditable: false, identityEditBlockedReason: 'KYC_REVIEW_OR_VALIDATED',
    });
  });
});

describe('PUT /api/auth/me identity contract', () => {
  it('accepts only trimmed registration identity fields for the session user', async () => {
    const response = await PUT(context('PUT', { firstName: ' Ada ', lastName: ' Lovelace ' }));
    expect(response.status).toBe(200);
    expect(m.updateUserProfile).toHaveBeenCalledWith('session-keycloak-id', { firstName: 'Ada', lastName: 'Lovelace' });
  });

  it.each([{ username: 'new-login' }, { email: 'new@example.invalid' }, { phoneNumber: '+33123456789' }, {}])(
    'rejects non-editable or empty payload %j', async payload => {
      const response = await PUT(context('PUT', payload));
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({ error: 'INVALID_IDENTITY_UPDATE' });
      expect(m.updateUserProfile).not.toHaveBeenCalled();
    },
  );

  it('returns the stable KYC lock error', async () => {
    m.updateUserProfile.mockRejectedValueOnce(new m.IdentityEditLockedError());
    const response = await PUT(context('PUT', { firstName: 'Ada' }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'IDENTITY_EDIT_LOCKED_KYC', reason: 'KYC_REVIEW_OR_VALIDATED' });
  });
});
