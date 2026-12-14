import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ publish: vi.fn() }));
vi.mock('../../src/infrastructure/adapters/redis-adapter.ts', () => ({ redisAdapter: { publishKycStatus: mocks.publish } }));
vi.mock('../../src/application/services/resend-service.ts', () => ({ emailService: {} }));
vi.mock('../../src/infrastructure/adapters/encryption-service.ts', () => ({ encryptionService: { decrypt: () => '{}' } }));

const url = new URL(process.env.DATABASE_URL!);
if (url.pathname !== '/konektag_test' || !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Local throwaway database required');

const { default: pool } = await import('../../src/infrastructure/database/pool.ts');
const { GET, POST } = await import('../../src/api/routes/admin/kyc/index.ts');
afterAll(() => pool.end());

describe('KYC admin concurrent decision', () => {
  it('persists exactly one decision, audit event, outbox event and notification', async () => {
    const adminId = randomUUID();
    const subjectId = randomUUID();
    const orderId = randomUUID();
    await pool.query(
      `INSERT INTO konektag.users (id, keycloak_id, username, email_hash, encrypted_data, state, role, country)
       VALUES ($1,$2,$3,$4,'\\x00','COMPLETED','kyc_reviewer','CG'),
              ($5,$6,$7,$8,'\\x00','KYC_PENDING_REVIEW','user','CG')`,
      [adminId, randomUUID(), `admin-${adminId.slice(0, 8)}`, adminId.replaceAll('-', ''), subjectId, randomUUID(), `subject-${subjectId.slice(0, 8)}`, subjectId.replaceAll('-', '')],
    );
    await pool.query(
      `INSERT INTO konektag.backoffice_nominative_permissions (user_id, permission, scope, reason)
       VALUES ($1, 'kyc:write', 'all_networks', 'integration test')`,
      [adminId],
    );
    await pool.query(
      `INSERT INTO konektag.kyc_orders (id, user_id, status, id_document_path, correlation_id)
       VALUES ($1,$2,'pending_review','kyc/quarantine/test.pdf',$3)`,
      [orderId, subjectId, randomUUID()],
    );

    const call = () => POST({
      locals: { user: { id: adminId, keycloak_id: randomUUID(), username: 'admin', locale: 'fr', state: 'COMPLETED' } },
      request: new Request('https://api.invalid/api/admin/kyc', { method: 'POST', body: JSON.stringify({ orderId, action: 'reject', reason: 'Document fictif illisible' }) }),
    } as any);

    const responses = await Promise.all([call(), call()]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
    expect((await pool.query('SELECT status FROM konektag.kyc_orders WHERE id=$1', [orderId])).rows[0].status).toBe('rejected');
    expect((await pool.query("SELECT id FROM konektag.audit_logs WHERE event_type='KYC_REJECTED_BY_ADMIN' AND payload->>'kycOrderId'=$1", [orderId])).rows).toHaveLength(1);
    expect((await pool.query("SELECT id FROM konektag.outbox_events WHERE aggregate_id=$1 AND event_type='KycRejected'", [orderId])).rows).toHaveLength(1);
    expect((await pool.query("SELECT id FROM konektag.admin_actions WHERE target_id=$1 AND action_type='MAKER_KYC_REJECT'", [orderId])).rows).toHaveLength(1);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
  });

  it('returns the list and both totals from one coherent snapshot during a decision', async () => {
    const adminId = randomUUID();
    const subjectId = randomUUID();
    const orderId = randomUUID();
    await pool.query(
      `INSERT INTO konektag.users (id, keycloak_id, username, email_hash, encrypted_data, state, role, country)
       VALUES ($1,$2,$3,$4,'\\x00','COMPLETED','admin','CD'),
              ($5,$6,$7,$8,'\\x00','KYC_PENDING_REVIEW','user','CD')`,
      [adminId, randomUUID(), `admin-${adminId.slice(0, 8)}`, adminId.replaceAll('-', ''), subjectId, randomUUID(), `subject-${subjectId.slice(0, 8)}`, subjectId.replaceAll('-', '')],
    );
    await pool.query(
      `INSERT INTO konektag.backoffice_nominative_permissions (user_id, permission, scope, reason)
       VALUES ($1, 'kyc:read', 'all_networks', 'integration test'),
              ($1, 'kyc:write', 'all_networks', 'integration test')`,
      [adminId],
    );
    await pool.query(
      `INSERT INTO konektag.kyc_orders (id, user_id, status, id_document_path, correlation_id)
       VALUES ($1,$2,'pending_review','kyc/quarantine/test.pdf',$3)`,
      [orderId, subjectId, randomUUID()],
    );

    const locals = { user: { id: adminId, keycloak_id: randomUUID(), username: 'admin', locale: 'fr', state: 'COMPLETED' } };
    const [listResponse, decisionResponse] = await Promise.all([
      GET({
        locals,
        request: new Request('https://api.invalid/api/admin/kyc?status=pending_review&country=CD'),
      } as any),
      POST({
        locals,
        request: new Request('https://api.invalid/api/admin/kyc', { method: 'POST', body: JSON.stringify({ orderId, action: 'reject', reason: 'Document fictif illisible' }) }),
      } as any),
    ]);

    expect(decisionResponse.status).toBe(200);
    expect(listResponse.status).toBe(200);
    const snapshot = await listResponse.json();
    const coherentStates = [
      { orderIds: [orderId], total: 1, pendingReviewTotal: 1 },
      { orderIds: [], total: 0, pendingReviewTotal: 0 },
    ];
    expect(coherentStates).toContainEqual({
      orderIds: snapshot.orders.map((order: any) => order.id),
      total: snapshot.total,
      pendingReviewTotal: snapshot.pendingReviewTotal,
    });
  });
});

it('requires each active grant for a KYC reviewer and denies disputes and account access', async () => {
  const disputes = await import('../../src/api/routes/admin/disputes/[id].ts');
  const access = await import('../../src/api/routes/admin/users/[id]/access.ts');
  const document = await import('../../src/api/routes/admin/kyc/document.ts');
  const id = randomUUID();
  await pool.query(
    `INSERT INTO konektag.users (id, keycloak_id, username, email_hash, encrypted_data, state, role)
     VALUES ($1,$2,$3,$4,'\\x00','COMPLETED','kyc_reviewer')`,
    [id, randomUUID(), 'review-' + id.slice(0, 8), id.replaceAll('-', '')],
  );
  const target = randomUUID();
  const ctx = () => ({
    locals: { user: { id } }, params: { id: target },
    request: new Request('https://api.invalid/api/admin/kyc', {
      method: 'POST', body: JSON.stringify({ orderId: target, action: 'approve' }),
    }),
  } as any);
  const grant = (permission: string) => pool.query(
    `INSERT INTO konektag.backoffice_nominative_permissions (user_id, permission, scope)
     VALUES ($1, $2, 'all_networks')`, [id, permission],
  );
  const revoke = (permission: string) => pool.query(
    'UPDATE konektag.backoffice_nominative_permissions SET revoked_at=now() WHERE user_id=$1 AND permission=$2',
    [id, permission],
  );
  expect((await GET(ctx())).status).toBe(403);
  expect((await POST(ctx())).status).toBe(403);
  await grant('kyc:read');
  expect((await GET(ctx())).status).toBe(200);
  expect((await POST(ctx())).status).toBe(403);
  await grant('kyc:write');
  // A non-existent order reaches the decision handler without changing any record.
  expect((await POST(ctx())).status).toBe(404);
  expect((await disputes.GET(ctx())).status).toBe(403);
  expect((await disputes.PUT(ctx())).status).toBe(403);
  expect((await access.POST(ctx())).status).toBe(403);
  await revoke('kyc:read');
  expect((await GET(ctx())).status).toBe(403);
  expect((await document.GET(ctx())).status).toBe(403);
  expect((await POST(ctx())).status).toBe(404);
  await revoke('kyc:write');
  expect((await POST(ctx())).status).toBe(403);
});
