import type { RouteHandler } from '../../../http';
import pool from '../../../../infrastructure/database/pool.ts';
import { minioAdapter } from '../../../../infrastructure/adapters/minio-adapter.ts';
import { emailService } from '../../../../application/services/resend-service.ts';
import { redisAdapter } from '../../../../infrastructure/adapters/redis-adapter.ts';
import { getCorrelationId } from '../../../../infrastructure/correlation-id.ts';

import { makerCheckerService } from '../../../../application/services/maker-checker-service.ts';
import { encryptionService } from '../../../../infrastructure/adapters/encryption-service.ts';
import { forbiddenResponse, requireNominativeBackofficePermission } from '../../../../application/services/backoffice-permission-service.ts';

const requireKycRead = requireNominativeBackofficePermission('kyc:read');
const requireKycWrite = requireNominativeBackofficePermission('kyc:write');
const STATUS_FILTERS = ['pending_review', 'verified', 'rejected', 'processed', 'all'] as const;
type StatusFilter = typeof STATUS_FILTERS[number];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function statusPredicate(status: StatusFilter, values: unknown[], alias = 'o') {
  if (status === 'processed') return `${alias}.status IN ('verified', 'rejected')`;
  if (status === 'all') return `${alias}.status IN ('pending_review', 'verified', 'rejected')`;
  values.push(status);
  return `${alias}.status = $${values.length}`;
}

export const GET: RouteHandler = async ({ locals, request }) => {
  const access = await requireKycRead(locals);
  if (!access.authorized) return forbiddenResponse(access.reason);

  const url = new URL(request.url);
  const requestedStatus = url.searchParams.get('status') || 'pending_review';
  const orderId = url.searchParams.get('orderId');
  const country = url.searchParams.get('country')?.trim().toUpperCase() || null;

  if (!STATUS_FILTERS.includes(requestedStatus as StatusFilter)) {
    return json({ error: 'INVALID_STATUS', allowed: STATUS_FILTERS }, 400);
  }
  if (country && !/^[A-Z]{2}$/.test(country)) {
    return json({ error: 'INVALID_COUNTRY' }, 400);
  }

  try {
    if (orderId) {
      const { rows: [r] } = await pool.query(
        `SELECT o.id, o.user_id, o.status, o.rejection_reason, o.attempt, o.ocr_data, o.created_at,
                (o.id_document_path IS NOT NULL AND btrim(o.id_document_path) <> '') AS has_id_document,
                u.username, u.state, u.country, u.encrypted_data
         FROM konektag.kyc_orders o
         JOIN konektag.users u ON u.id = o.user_id
         WHERE o.id = $1 AND u.deleted_at IS NULL`,
        [orderId],
      );
      if (!r) return json({ error: 'NOT_FOUND' }, 404);
      let p: any = {};
      try { p = JSON.parse(encryptionService.decrypt(r.encrypted_data)); } catch {}
      const profile = {
        firstName: p.firstName || '',
        lastName: p.lastName || '',
        birthDate: p.birthDate || '',
        country: r.country || p.country || '',
      };
      return json({
        id: r.id, userId: r.user_id, username: r.username, userState: r.state, status: r.status,
        attempt: r.attempt, createdAt: r.created_at, rejectionReason: r.rejection_reason,
        ocrData: r.ocr_data, hasIdDocument: r.has_id_document, profile,
      });
    }

    const filterStatus = requestedStatus as StatusFilter;
    const values: unknown[] = [];
    const filterPredicate = statusPredicate(filterStatus, values, 'e');
    const eligiblePredicates = ['u.deleted_at IS NULL'];
    if (country) {
      values.push(country);
      eligiblePredicates.push(`UPPER(u.country) = $${values.length}`);
    }

    // One PostgreSQL statement means one MVCC snapshot for the rows and both
    // totals, even when a reviewer commits a decision at the same time.
    const { rows: [snapshot] } = await pool.query(
      `WITH eligible AS (
         SELECT o.id, o.user_id, o.status,
                (o.id_document_path IS NOT NULL AND btrim(o.id_document_path) <> '') AS has_id_document,
                o.rejection_reason, o.attempt, o.ocr_data, o.created_at, o.verified_at,
                u.username, u.state, u.country
         FROM konektag.kyc_orders o
         JOIN konektag.users u ON u.id = o.user_id
         WHERE ${eligiblePredicates.join(' AND ')}
       ), filtered AS (
         SELECT * FROM eligible e WHERE ${filterPredicate}
       )
       SELECT COALESCE(
                jsonb_agg(to_jsonb(f) ORDER BY f.created_at ASC, f.id ASC),
                '[]'::jsonb
              ) AS orders,
              COUNT(*)::text AS total,
              (SELECT COUNT(*)::text FROM eligible WHERE status = 'pending_review') AS pending_review_total
       FROM filtered f`,
      values,
    );

    const orders = snapshot.orders.map((r: any) => ({
      id: r.id,
      userId: r.user_id,
      username: r.username,
      userState: r.state,
      country: r.country,
      status: r.status,
      hasIdDocument: r.has_id_document,
      rejectionReason: r.rejection_reason,
      attempt: r.attempt,
      ocrData: r.ocr_data,
      createdAt: r.created_at,
      verifiedAt: r.verified_at,
    }));

    return json({
      orders,
      total: Number(snapshot.total),
      pendingReviewTotal: Number(snapshot.pending_review_total),
      filters: { status: filterStatus, country },
    });
  } catch (error: any) {
    console.error('[admin/kyc GET]', error);
    return new Response(JSON.stringify({ error: 'SERVER_ERROR' }), { status: 500 });
  }
};

export const POST: RouteHandler = async ({ locals, request }) => {
  const access = await requireKycWrite(locals);
  if (!access.authorized || !access.user) return forbiddenResponse(access.reason);
  const admin = access.user;

  try {
    const body = await request.json();
    const { orderId, action, reason } = body;

    if (!orderId || !action || !['approve', 'reject'].includes(action)) {
      return json({ error: 'MISSING_FIELDS', required: ['orderId', 'action (approve|reject)'] }, 400);
    }
    if (action === 'reject' && (!reason || String(reason).trim().length < 3)) {
      return json({ error: 'REJECTION_REASON_REQUIRED', message: 'Un motif de refus est obligatoire.' }, 400);
    }

    const client = await pool.connect();
    const correlationId = getCorrelationId();

    try {
      await client.query('BEGIN');

      // The row lock serializes competing decisions. The second reviewer sees
      // the committed terminal status and cannot repeat audit/notification work.
      const { rows: [order] } = await client.query(
        `SELECT * FROM konektag.kyc_orders WHERE id = $1 FOR UPDATE`,
        [orderId],
      );
      if (!order) {
        await client.query('ROLLBACK');
        return json({ error: 'NOT_FOUND' }, 404);
      }
      if (order.status !== 'pending_review') {
        await client.query('ROLLBACK');
        return json({ error: 'ALREADY_DECIDED', status: order.status }, 409);
      }

      if (action === 'approve') {
        // Resolve the real source location. Legacy KYC documents were stored in
        // the generic "konektag" bucket; current documents use the quarantine bucket.
        const verifiedBucket = process.env.MINIO_KYC_BUCKET || process.env.MINIO_BUCKET || 'konektag-kyc';
        const expectedVerifiedKey = order.id_document_path.replace(/^kyc\/quarantine\//, `kyc/verified/${orderId}/`);
        let definitiveKey: string;
        // A previous approval attempt may have copied+deleted the object before
        // the PostgreSQL transaction rolled back. Resume from the verified object
        // instead of requiring the quarantine source to still exist.
        try {
          const existingBucket = await minioAdapter.findReadableBucket(expectedVerifiedKey, [verifiedBucket]);
          definitiveKey = expectedVerifiedKey;
          console.info('[admin/kyc] approval resume from verified document', { orderId, bucket: existingBucket, key: definitiveKey });
        } catch {
          const sourceBucket = await minioAdapter.findReadableBucket(
            order.id_document_path,
            [
              process.env.MINIO_QUARANTINE_BUCKET || 'konektag-kyc-quarantine',
              ...(process.env.KYC_S3_ENDPOINT ? [] : [process.env.MINIO_BUCKET || 'konektag']),
            ],
          );
          definitiveKey = await minioAdapter.moveToDefinitive(
            order.id_document_path,
            orderId,
            sourceBucket,
            verifiedBucket,
          );
        }
        // Store a stable private reference, never a signed credential in the user row.
        const documentRef = process.env.KYC_S3_ENDPOINT
          ? `s3://${verifiedBucket}/${definitiveKey}`
          : await minioAdapter.getPresignedUrl(verifiedBucket, definitiveKey);

        const updatedOrder = await client.query(
          `UPDATE konektag.kyc_orders SET status = 'verified', id_document_path = $1, verified_at = now(), updated_at = now()
           WHERE id = $2 AND status = 'pending_review' RETURNING id`,
          [definitiveKey, orderId],
        );
        if (updatedOrder.rowCount !== 1) throw new Error('KYC_DECISION_CONFLICT');
        const { rows: [accountContext] } = await client.query(
          `SELECT u.state,
                  EXISTS (
                    SELECT 1
                    FROM konektag.user_preferences up
                    WHERE up.user_id = u.id
                      AND up.deleted_at IS NULL
                      AND jsonb_array_length(COALESCE(up.selected_features, '[]'::jsonb)) > 0
                  ) AS has_feature_selections
           FROM konektag.users u
           WHERE u.id = $1`,
          [order.user_id],
        );
        const nextUserState = accountContext?.has_feature_selections ? 'COMPLETED' : 'KYC_VALIDATED';

        await client.query(
          `UPDATE konektag.users SET state = $1, id_document_url = $2, kyc_last_evaluated_at = now(), kyc_expires_at = CURRENT_DATE + interval '1 year', updated_at = now()
           WHERE id = $3 AND state = 'KYC_PENDING_REVIEW'`,
          [nextUserState, documentRef, order.user_id],
        );

        await client.query(
          `INSERT INTO konektag.outbox_events (correlation_id, aggregate_type, aggregate_id, event_type, event_version, payload)
           VALUES ($1, 'KycOrder', $2, 'KycVerified', 1, $3)`,
          [correlationId, orderId, JSON.stringify({ userId: order.user_id })],
        );

        await client.query(
          `INSERT INTO konektag.audit_logs (user_id, correlation_id, event_type, payload)
           VALUES ($1, $2, 'KYC_APPROVED_BY_ADMIN', $3)`,
          [admin.id, correlationId, JSON.stringify({ kycOrderId: orderId, userId: order.user_id, adminId: admin.id, makerChecker: 'prepared' })],
        );

        await makerCheckerService.recordPreparation({
          actionType: 'KYC_APPROVE',
          targetType: 'kyc_order',
          targetId: orderId,
          makerId: admin.id,
          makerRole: 'admin',
          reason: `KYC approuve pour l'utilisateur ${order.user_id}`,
          payload: { kycOrderId: orderId, userId: order.user_id },
        }, client);

        await redisAdapter.publishKycStatus(order.user_id, {
          status: 'verified',
          step: 'KYC_VALIDATED',
          timestamp: new Date().toISOString(),
        });
      } else {
        const updatedOrder = await client.query(
          `UPDATE konektag.kyc_orders SET status = 'rejected', rejection_reason = $1, updated_at = now()
           WHERE id = $2 AND status = 'pending_review' RETURNING id`,
          [String(reason).trim(), orderId],
        );
        if (updatedOrder.rowCount !== 1) throw new Error('KYC_DECISION_CONFLICT');
        await client.query(
          `UPDATE konektag.users SET state = 'KYC_REJECTED', updated_at = now()
           WHERE id = $1 AND state = 'KYC_PENDING_REVIEW'`,
          [order.user_id],
        );

        await client.query(
          `INSERT INTO konektag.outbox_events (correlation_id, aggregate_type, aggregate_id, event_type, event_version, payload)
           VALUES ($1, 'KycOrder', $2, 'KycRejected', 1, $3)`,
          [correlationId, orderId, JSON.stringify({ userId: order.user_id, reason: 'Rejeté par l\'administrateur' })],
        );

        await client.query(
          `INSERT INTO konektag.audit_logs (user_id, correlation_id, event_type, payload)
           VALUES ($1, $2, 'KYC_REJECTED_BY_ADMIN', $3)`,
          [admin.id, correlationId, JSON.stringify({ kycOrderId: orderId, userId: order.user_id, adminId: admin.id, makerChecker: 'prepared' })],
        );

        await makerCheckerService.recordPreparation({
          actionType: 'KYC_REJECT',
          targetType: 'kyc_order',
          targetId: orderId,
          makerId: admin.id,
          makerRole: 'admin',
          reason: `KYC rejete pour l'utilisateur ${order.user_id}`,
          payload: { kycOrderId: orderId, userId: order.user_id },
        }, client);

        await redisAdapter.publishKycStatus(order.user_id, {
          status: 'rejected',
          step: 'KYC_REJECTED',
          reason: 'Document refusé après vérification manuelle.',
          timestamp: new Date().toISOString(),
        });
      }

      await client.query('COMMIT');

      return json({ success: true, action });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (error: any) {
    console.error('[admin/kyc POST]', error);
    return json({ error: error.message || 'SERVER_ERROR' }, 500);
  }
};
