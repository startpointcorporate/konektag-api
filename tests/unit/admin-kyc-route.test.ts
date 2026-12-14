import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  permission: vi.fn(),
  query: vi.fn(),
  connect: vi.fn(),
  publish: vi.fn(),
  preparation: vi.fn(),
}));

vi.mock('../../src/infrastructure/database/pool.ts', () => ({ default: { query: mocks.query, connect: mocks.connect } }));
vi.mock('../../src/application/services/backoffice-permission-service.ts', () => ({
  requireNominativeBackofficePermission: () => mocks.permission,
  forbiddenResponse: (reason?: string) => new Response(JSON.stringify({ error: 'FORBIDDEN', reason }), { status: 403 }),
}));
vi.mock('../../src/infrastructure/adapters/encryption-service.ts', () => ({ encryptionService: { decrypt: vi.fn(() => '{}') } }));
vi.mock('../../src/infrastructure/adapters/minio-adapter.ts', () => ({ minioAdapter: {} }));
vi.mock('../../src/infrastructure/adapters/redis-adapter.ts', () => ({ redisAdapter: { publishKycStatus: mocks.publish } }));
vi.mock('../../src/application/services/maker-checker-service.ts', () => ({ makerCheckerService: { recordPreparation: mocks.preparation } }));
vi.mock('../../src/application/services/resend-service.ts', () => ({ emailService: {} }));
vi.mock('../../src/infrastructure/correlation-id.ts', () => ({ getCorrelationId: () => 'correlation-1' }));

import { GET, POST } from '../../src/api/routes/admin/kyc/index.ts';

const routeContext = (url: string, body?: unknown) => ({
  locals: { user: { id: 'admin-1' } },
  request: new Request(url, body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) }),
});

describe('admin KYC route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.permission.mockResolvedValue({ authorized: true, user: { id: 'admin-1', role: 'admin' } });
  });

  it('lists every matching dossier oldest first with exact filtered and pending totals', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{
      orders: [{ id: 'old', user_id: 'u-1', username: 'oldest', state: 'KYC_PENDING_REVIEW', country: 'CG', status: 'pending_review', has_id_document: true, created_at: '2026-01-01T00:00:00Z' }],
      total: '143',
      pending_review_total: '143',
    }] });

    const response = await GET(routeContext('https://api.invalid/api/admin/kyc?status=pending_review&country=cg') as any);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ total: 143, pendingReviewTotal: 143, filters: { status: 'pending_review', country: 'CG' } });
    expect(body.orders).toEqual([expect.objectContaining({ id: 'old', hasIdDocument: true })]);
    expect(mocks.query).toHaveBeenCalledOnce();
    const listSql = mocks.query.mock.calls[0][0] as string;
    expect(listSql).toContain('jsonb_agg(to_jsonb(f) ORDER BY f.created_at ASC, f.id ASC)');
    expect(listSql).toContain("SELECT COUNT(*)::text FROM eligible WHERE status = 'pending_review'");
    expect(listSql).not.toContain('LIMIT 100');
    expect(listSql).toContain('UPPER(u.country) = $2');
  });

  it('supports the processed-status filter and rejects invalid filters before data reads', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ orders: [], total: '0', pending_review_total: '7' }] });
    const processed = await GET(routeContext('https://api.invalid/api/admin/kyc?status=processed') as any);
    expect(processed.status).toBe(200);
    expect(mocks.query.mock.calls[0][0]).toContain("e.status IN ('verified', 'rejected')");

    vi.clearAllMocks();
    mocks.permission.mockResolvedValue({ authorized: true, user: { id: 'admin-1', role: 'admin' } });
    expect((await GET(routeContext('https://api.invalid/api/admin/kyc?status=unknown') as any)).status).toBe(400);
    expect((await GET(routeContext('https://api.invalid/api/admin/kyc?country=CONGO') as any)).status).toBe(400);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it.each([true, false])('returns document presence=%s on detail without exposing its storage key', async (hasIdDocument) => {
    mocks.query.mockResolvedValueOnce({ rows: [{
      id: 'order-1', user_id: 'u-1', username: 'subject', state: 'KYC_PENDING_REVIEW',
      country: 'CG', status: 'pending_review', has_id_document: hasIdDocument, encrypted_data: 'ciphertext',
    }] });

    const response = await GET(routeContext('https://api.invalid/api/admin/kyc?orderId=order-1') as any);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.hasIdDocument).toBe(hasIdDocument);
    expect(body).not.toHaveProperty('idDocumentPath');
    expect(mocks.query.mock.calls[0][0]).not.toContain('o.id_document_path,');
  });

  it('rejects a second decision after locking and observing a terminal status', async () => {
    const client = { query: vi.fn(), release: vi.fn() };
    client.query
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ rows: [{ id: 'order-1', status: 'verified' }] })
      .mockResolvedValueOnce({});
    mocks.connect.mockResolvedValue(client);

    const response = await POST(routeContext('https://api.invalid/api/admin/kyc', { orderId: 'order-1', action: 'reject', reason: 'Document illisible' }) as any);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'ALREADY_DECIDED', status: 'verified' });
    expect(client.query.mock.calls[1][0]).toContain('FOR UPDATE');
    expect(mocks.preparation).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledOnce();
  });
});
