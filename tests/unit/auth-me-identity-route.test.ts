import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createContext } from '../../src/api/http.ts';

const m = vi.hoisted(() => ({
  query: vi.fn(), getUser: vi.fn(), decrypt: vi.fn(), updateUserProfile: vi.fn(),
}));
vi.mock('../../src/infrastructure/database/pool.ts', () => ({ default: { query: m.query } }));
vi.mock('../../src/infrastructure/adapters/keycloak-adapter.ts', () => ({ keycloakAdapter: { getUser: m.getUser } }));
vi.mock('../../src/infrastructure/adapters/encryption-service.ts', () => ({ encryptionService: { decrypt: m.decrypt } }));
vi.mock('../../src/application/services/auth-service.ts', () => ({
  authService: { updateUserProfile: m.updateUserProfile },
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
    username: 'ada.test', locale: 'fr', email_verified: true, phone_verified: false,
    display_name: null, birth_date: null, address: null, city: null, country: null, phone_number: null,
    k_send_history_email: null, payment_otp_email: null, profile_type: 'personal', encrypted_data: Buffer.from('pii'),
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
      identityEditable: true,
    });
    expect(m.query).toHaveBeenCalledWith(expect.any(String), ['session-keycloak-id']);
    expect(m.getUser).toHaveBeenCalledWith('session-keycloak-id');
  });
});

describe('PUT /api/auth/me identity contract', () => {
  it('accepts only trimmed registration identity fields for the session user', async () => {
    const response = await PUT(context('PUT', { firstName: ' Ada ', lastName: ' Lovelace ' }));
    expect(response.status).toBe(200);
    expect(m.updateUserProfile).toHaveBeenCalledWith('session-keycloak-id', { firstName: 'Ada', lastName: 'Lovelace' });
  });

  it.each([{ username: 'new-login' }, { email: 'new@example.invalid' }, { password: 'forbidden' }, {}])(
    'rejects non-editable or empty payload %j', async payload => {
      const response = await PUT(context('PUT', payload));
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({ error: 'INVALID_IDENTITY_UPDATE' });
      expect(m.updateUserProfile).not.toHaveBeenCalled();
    },
  );
});

it('restores every existing optional PUT field and accepts a corrected phone and locale', async () => {
  const update = { displayName: 'Ada', city: 'Paris', address: null, country: 'FR', birthDate: '2000-02-29',
    phoneNumber: '+33123456789', paymentOtpEmail: null, kSendHistoryEmail: null, locale: 'en' };
  expect((await PUT(context('PUT', update))).status).toBe(200);
  expect(m.updateUserProfile).toHaveBeenCalledWith('session-keycloak-id', update);
});

it.each([{username:'other'}, {newPassword:'invalid'}, {role:'admin'}, {emailVerified:true},
  {birthDate:'2000-02-31'}, {legalCountry:'FR'}, {legalCountry:'FR',acceptedTerms:true},
  {email:'test@example.invalid',emailCode:'123456'}, {phoneNumber:123}])('rejects invalid changes %j', async body => {
  expect((await PUT(context('PUT', body))).status).toBe(422);
  expect(m.updateUserProfile).not.toHaveBeenCalled();
});

it('reads the original encrypted phone and exposes the lock on completed accounts with verified proof', async () => {
  m.query.mockResolvedValueOnce({rows:[{state:'COMPLETED',verified:true,legal_country:'CG',encrypted_data:Buffer.from('x')}]});
  m.decrypt.mockReturnValueOnce(JSON.stringify({phone:'+2420000000', password:'never', emailCode:'never'}));
  const result = await (await GET(context('GET'))).json();
  expect(result).toMatchObject({phoneNumber:'+2420000000',legalCountry:'CG',identityEditable:false,identityEditBlockedReason:'KYC_REVIEW_OR_VALIDATED',identityLockDetail:'KYC_REVALIDATION_REQUIRED'});
  expect(JSON.stringify(result)).not.toContain('never');
});

it('returns the stable KYC lock error', async () => {
  const {ProfileError} = await import('../../src/application/services/profile-contract.ts');
  m.updateUserProfile.mockRejectedValueOnce(new ProfileError(409,'IDENTITY_EDIT_LOCKED_KYC'));
  const response = await PUT(context('PUT', {firstName:'Ada'}));
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({error:'IDENTITY_EDIT_LOCKED_KYC',reason:'KYC_REVIEW_OR_VALIDATED'});
});
