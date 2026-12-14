import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ publish: vi.fn() }));
vi.mock('../../src/infrastructure/adapters/redis-adapter.ts', () => ({ redisAdapter: { publishKycStatus: mocks.publish } }));
vi.mock('../../src/application/services/resend-service.ts', () => ({ emailService: {} }));
vi.mock('../../src/infrastructure/adapters/encryption-service.ts', () => ({ encryptionService: { decrypt: () => '{}' } }));

const url = new URL(process.env.DATABASE_URL!);
if (url.pathname !== '/konektag_test' || !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Local throwaway database required');

const { default: pool } = await import('../../src/infrastructure/database/pool.ts');
const { POST } = await import('../../src/api/routes/admin/kyc/index.ts');
afterAll(() => pool.end());

describe('KYC admin concurrent decision', () => {
  it('persists exactly one decision, audit event, outbox event and notification', async () => {
    const adminId = randomUUID();
    const subjectId = randomUUID();
    const orderId = randomUUID();
    await pool.query(
      `INSERT INTO konektag.users (id, keycloak_id, username, email_hash, encrypted_data, state, role, country)
       VALUES ($1,$2,$3,$4,'\\x00','COMPLETED','admin','CG'),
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
});
