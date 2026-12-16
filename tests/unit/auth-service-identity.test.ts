import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getUser: vi.fn(), query: vi.fn(), release: vi.fn(), updateUserIdentity: vi.fn(), decrypt: vi.fn(), encrypt: vi.fn(),
}));
vi.mock('../../src/infrastructure/database/pool.ts', () => ({ default: { query: m.query, connect: vi.fn(async () => ({ query: m.query, release: m.release })) } }));
vi.mock('../../src/infrastructure/adapters/keycloak-adapter.ts', () => ({ keycloakAdapter: {
  getUser: m.getUser, updateUserIdentity: m.updateUserIdentity,
} }));
vi.mock('../../src/infrastructure/adapters/encryption-service.ts', () => ({ encryptionService: {
  decrypt: m.decrypt, encrypt: m.encrypt,
} }));
import { AuthService } from '../../src/application/services/auth-service.ts';

beforeEach(() => {
  vi.resetAllMocks();
  m.getUser.mockResolvedValueOnce({firstName:'Old',lastName:'Name'}).mockResolvedValue({firstName:'Ada',lastName:'Lovelace'});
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
    expect(m.query.mock.invocationCallOrder[2]).toBeLessThan(m.updateUserIdentity.mock.invocationCallOrder[0]);
    expect(m.query).toHaveBeenCalledWith('COMMIT');
    expect(m.release).toHaveBeenCalled();
  });

  it.each([
    { state: 'KYC_PROCESSING', verified: false },
    { state: 'KYC_PENDING_REVIEW', verified: false },
    { state: 'KYC_VALIDATED', verified: false },
    { state: 'COMPLETED', verified: true },
  ])('records identity corrections without rewriting KYC history for state %j', async kyc => {
      m.query.mockImplementation(async (sql: string) => sql.includes('SELECT u.id')
        ? { rows: [{ id: 'user-id', encrypted_data: Buffer.from('old'), kyc_history: [{id:'kyc-1',status:'verified'}], ...kyc }] }
        : { rows: [] });
      await new AuthService().updateUserProfile('session-keycloak-id', { firstName: 'Ada' });
      expect(m.updateUserIdentity).toHaveBeenCalledWith('session-keycloak-id', {firstName:'Ada'});
      const audit = m.query.mock.calls.find(([sql]) => sql.includes('KYC_IDENTITY_CORRECTED'));
      expect(audit?.[1]?.[0]).toBe('user-id');
      expect(JSON.parse(audit?.[1]?.[2])).toEqual({
        changedFields:['firstName'], userState:kyc.state, kycHistory:[{id:'kyc-1',status:'verified'}],
      });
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

it('rolls back before any remote write when local staging fails', async () => {
  m.query.mockResolvedValueOnce({}).mockResolvedValueOnce({rows:[{id:'u', encrypted_data:Buffer.from('x')}]}).mockRejectedValueOnce(new Error('local failure'));
  await expect(new AuthService().updateUserProfile('kc', {firstName:'Ada'})).rejects.toThrow('local failure');
  expect(m.updateUserIdentity).not.toHaveBeenCalled();
  expect(m.query).toHaveBeenCalledWith('ROLLBACK');
});

it('rolls back the staged SQL when Keycloak rejects the write', async () => {
  m.updateUserIdentity.mockRejectedValueOnce(new Error('IDENTITY_CONFLICT'));
  await expect(new AuthService().updateUserProfile('kc', {firstName:'Ada'})).rejects.toMatchObject({status:409});
  expect(m.query).toHaveBeenCalledWith('ROLLBACK');
  expect(m.query).not.toHaveBeenCalledWith('COMMIT');
});

it.each([true,false])('reconciles an ambiguous commit against PostgreSQL, committed=%s', async committed => {
  m.query.mockImplementation(async (sql:string) => {
    if(sql==='COMMIT') throw new Error('ack lost');
    return {rows:[{id:'user-id',encrypted_data:Buffer.from(committed?'updated':'old')}]};
  });
  const result=new AuthService().updateUserProfile('kc',{firstName:'Ada'});
  if(committed) {
    await result;
    expect(m.updateUserIdentity).toHaveBeenCalledTimes(1);
  } else {
    await expect(result).rejects.toThrow('ack lost');
    expect(m.updateUserIdentity).toHaveBeenLastCalledWith('kc',{firstName:'Old'});
  }
});

it('preserves non-proof edits during review and clears phone verification', async () => {
  m.query.mockImplementation(async()=>({rows:[{state:'KYC_PENDING_REVIEW',id:'u',encrypted_data:Buffer.from('old')}]}));
  await new AuthService().updateUserProfile('kc',{phoneNumber:'+2421234567',locale:'en'});
  const [sql,args]=m.query.mock.calls.find(([sql])=>sql.includes('UPDATE konektag.users'))!;
  expect(sql).toContain('phone_verified');expect(args).toContain(false);
  expect(sql).toContain('phone_hash');expect(JSON.parse(m.encrypt.mock.calls[0][0]).phone).toBe('+2421234567');
  expect(m.updateUserIdentity).not.toHaveBeenCalled();
});

it('compensates a remote timeout after Keycloak actually applied the change', async () => {
  m.updateUserIdentity.mockRejectedValueOnce(new Error('timeout'));
  await expect(new AuthService().updateUserProfile('kc',{firstName:'Ada'})).rejects.toThrow('timeout');
  expect(m.updateUserIdentity).toHaveBeenLastCalledWith('kc',{firstName:'Old'});
  expect(m.query).toHaveBeenCalledWith('ROLLBACK');
});
