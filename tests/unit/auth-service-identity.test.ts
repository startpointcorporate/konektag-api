import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  query: vi.fn(), release: vi.fn(), updateUserIdentity: vi.fn(), decrypt: vi.fn(), encrypt: vi.fn(),
}));
vi.mock('../../src/infrastructure/database/pool.ts', () => ({ default: { connect: vi.fn(async () => ({ query: m.query, release: m.release })) } }));
vi.mock('../../src/infrastructure/adapters/keycloak-adapter.ts', () => ({ keycloakAdapter: {
  updateUserIdentity: m.updateUserIdentity,
} }));
vi.mock('../../src/infrastructure/adapters/encryption-service.ts', () => ({ encryptionService: {
  decrypt: m.decrypt, encrypt: m.encrypt,
} }));
import { AuthService, IdentityEditLockedError } from '../../src/application/services/auth-service.ts';

beforeEach(() => {
  vi.clearAllMocks();
  m.decrypt.mockReturnValue(JSON.stringify({ email: 'ada@example.invalid', firstName: 'Old', lastName: 'Name' }));
  m.encrypt.mockReturnValue(Buffer.from('updated'));
  m.query.mockImplementation(async (sql: string) => {
    if (sql.includes('SELECT u.id')) return { rows: [{
      id: 'user-id', state: 'OTP_VERIFIED', encrypted_data: Buffer.from('old'), has_locked_kyc: false,
    }] };
    return { rows: [] };
  });
});

describe('AuthService identity consistency and KYC lock', () => {
  it('locks the user row and updates Keycloak plus encrypted PostgreSQL identity', async () => {
    await new AuthService().updateUserProfile('session-keycloak-id', { firstName: 'Ada', lastName: 'Lovelace' });
    expect(m.updateUserIdentity).toHaveBeenCalledWith('session-keycloak-id', { firstName: 'Ada', lastName: 'Lovelace' });
    expect(m.encrypt).toHaveBeenCalledWith(JSON.stringify({ email: 'ada@example.invalid', firstName: 'Ada', lastName: 'Lovelace' }));
    expect(m.query).toHaveBeenCalledWith(expect.stringContaining('FOR UPDATE'), ['session-keycloak-id']);
    expect(m.query).toHaveBeenCalledWith(expect.stringContaining('SET encrypted_data = $1'), [Buffer.from('updated'), 'user-id']);
    const databaseWriteOrder = m.query.mock.invocationCallOrder.find(order => order > m.encrypt.mock.invocationCallOrder[0]);
    expect(databaseWriteOrder).toBeLessThan(m.updateUserIdentity.mock.invocationCallOrder[0]);
    expect(m.query).toHaveBeenCalledWith('COMMIT');
    expect(m.release).toHaveBeenCalled();
  });

  it.each([
    { state: 'KYC_PROCESSING', has_locked_kyc: false },
    { state: 'KYC_PENDING_REVIEW', has_locked_kyc: false },
    { state: 'KYC_VALIDATED', has_locked_kyc: false },
    { state: 'COMPLETED', has_locked_kyc: true },
  ])('rejects identity changes for locked KYC state %j', async locked => {
      m.query.mockImplementation(async (sql: string) => sql.includes('SELECT u.id')
        ? { rows: [{ id: 'user-id', encrypted_data: Buffer.from('old'), ...locked }] }
        : { rows: [] });
      await expect(new AuthService().updateUserProfile('session-keycloak-id', { firstName: 'Ada' }))
        .rejects.toBeInstanceOf(IdentityEditLockedError);
      expect(m.updateUserIdentity).not.toHaveBeenCalled();
      expect(m.query).toHaveBeenCalledWith('ROLLBACK');
  });

  it('does not mutate Keycloak when the encrypted PostgreSQL copy cannot be prepared', async () => {
    m.encrypt.mockImplementationOnce(() => { throw new Error('encryption unavailable'); });
    await expect(new AuthService().updateUserProfile('session-keycloak-id', { firstName: 'Ada' }))
      .rejects.toThrow('encryption unavailable');
    expect(m.updateUserIdentity).not.toHaveBeenCalled();
    expect(m.query).toHaveBeenCalledWith('ROLLBACK');
  });

  it('does not mutate Keycloak when the PostgreSQL write fails', async () => {
    m.query.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT u.id')) return { rows: [{
        id: 'user-id', state: 'OTP_VERIFIED', encrypted_data: Buffer.from('old'), has_locked_kyc: false,
      }] };
      if (sql.includes('SET encrypted_data = $1')) throw new Error('postgres write failed');
      return { rows: [] };
    });
    await expect(new AuthService().updateUserProfile('session-keycloak-id', { firstName: 'Ada' }))
      .rejects.toThrow('postgres write failed');
    expect(m.updateUserIdentity).not.toHaveBeenCalled();
    expect(m.query).toHaveBeenCalledWith('ROLLBACK');
  });

  it('rolls PostgreSQL back when the Keycloak write fails', async () => {
    m.updateUserIdentity.mockRejectedValueOnce(new Error('keycloak write failed'));
    await expect(new AuthService().updateUserProfile('session-keycloak-id', { firstName: 'Ada' }))
      .rejects.toThrow('keycloak write failed');
    expect(m.query).toHaveBeenCalledWith(expect.stringContaining('SET encrypted_data = $1'), [Buffer.from('updated'), 'user-id']);
    expect(m.query).toHaveBeenCalledWith('ROLLBACK');
    expect(m.query).not.toHaveBeenCalledWith('COMMIT');
  });
});
