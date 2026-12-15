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
import { AuthService } from '../../src/application/services/auth-service.ts';

beforeEach(() => {
  vi.clearAllMocks();
  m.decrypt.mockReturnValue(JSON.stringify({ email: 'ada@example.invalid', firstName: 'Old', lastName: 'Name' }));
  m.encrypt.mockReturnValue(Buffer.from('updated'));
  m.query.mockImplementation(async (sql: string) => {
    if (sql.includes('SELECT u.id')) return { rows: [{
      id: 'user-id', encrypted_data: Buffer.from('old'),
    }] };
    return { rows: [] };
  });
});

describe('AuthService identity consistency', () => {
  it('locks the user row and updates Keycloak plus encrypted PostgreSQL identity', async () => {
    await new AuthService().updateUserProfile('session-keycloak-id', { firstName: 'Ada', lastName: 'Lovelace' });
    expect(m.updateUserIdentity).toHaveBeenCalledWith('session-keycloak-id', { firstName: 'Ada', lastName: 'Lovelace' });
    expect(m.encrypt).toHaveBeenCalledWith(JSON.stringify({ email: 'ada@example.invalid', firstName: 'Ada', lastName: 'Lovelace' }));
    expect(m.query).toHaveBeenCalledWith(expect.stringContaining('FOR UPDATE'), ['session-keycloak-id']);
    expect(m.query).toHaveBeenCalledWith(expect.stringContaining('SET encrypted_data = $1'), [Buffer.from('updated'), 'user-id']);
    expect(m.query).toHaveBeenCalledWith('COMMIT');
    expect(m.release).toHaveBeenCalled();
  });

  it.each(['KYC_PENDING_REVIEW', 'KYC_VALIDATED'])(
    'does not use %s as a reason to block identity changes', async state => {
      m.query.mockImplementation(async (sql: string) => sql.includes('SELECT u.id')
        ? { rows: [{ id: 'user-id', state, encrypted_data: Buffer.from('old') }] }
        : { rows: [] });
      await new AuthService().updateUserProfile('session-keycloak-id', { firstName: 'Ada' });
      expect(m.updateUserIdentity).toHaveBeenCalledWith('session-keycloak-id', { firstName: 'Ada' });
      expect(m.query).toHaveBeenCalledWith('COMMIT');
  });

  it('does not mutate Keycloak when the encrypted PostgreSQL copy cannot be prepared', async () => {
    m.encrypt.mockImplementationOnce(() => { throw new Error('encryption unavailable'); });
    await expect(new AuthService().updateUserProfile('session-keycloak-id', { firstName: 'Ada' }))
      .rejects.toThrow('encryption unavailable');
    expect(m.updateUserIdentity).not.toHaveBeenCalled();
    expect(m.query).toHaveBeenCalledWith('ROLLBACK');
  });
});
