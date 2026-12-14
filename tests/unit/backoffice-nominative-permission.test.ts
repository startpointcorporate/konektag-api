import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../../src/infrastructure/database/pool.ts', () => ({ default: { query: mocks.query } }));

import { requireNominativeBackofficePermission } from '../../src/application/services/backoffice-permission-service.ts';

const locals = { user: { id: 'admin-1', username: 'admin', keycloak_id: 'kc-1', locale: 'fr', state: 'COMPLETED' } };

describe('nominative back-office permission', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses an admin whose role grants KYC but who has no nominative grant', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [{ role: 'admin' }] })
      .mockResolvedValueOnce({ rows: [] });

    const result = await requireNominativeBackofficePermission('kyc:read')(locals);

    expect(result).toMatchObject({ authorized: false, reason: 'Missing nominative permission: kyc:read' });
  });

  it('accepts only an active all-networks grant after the role permission', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [{ role: 'admin' }] })
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }] });

    const result = await requireNominativeBackofficePermission('kyc:write')(locals);

    expect(result.authorized).toBe(true);
    expect(mocks.query.mock.calls[1][0]).toContain("scope = 'all_networks'");
    expect(mocks.query.mock.calls[1][0]).toContain('revoked_at IS NULL');
    expect(mocks.query.mock.calls[1][1]).toEqual(['admin-1', 'kyc:write']);
  });

  it('does not let a nominative grant compensate for a missing role permission', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ role: 'user' }] });

    const result = await requireNominativeBackofficePermission('kyc:read')(locals);

    expect(result.authorized).toBe(false);
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });
});
