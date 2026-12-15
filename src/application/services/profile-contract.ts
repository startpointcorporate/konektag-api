import { z } from 'zod';

const registrationLocales = z.enum(['fr','en','ar','pt','es','sw','ha','yo','zh','hi']);
const legalEvidenceSchema = z.array(z.object({
    id: z.string().min(1), type: z.enum(['terms', 'privacy']), country: z.string().min(2),
    version: z.string().min(1), content: z.string().min(1), url: z.string().url(),
    hash: z.string().regex(/^[a-f0-9]{64}$/),
  })).length(2);


const text = (max: number) => z.string().trim().max(max).nullable().transform(v => v || null).optional();
const nullable = (field: z.ZodString) => z.union([field, z.literal(''), z.null()]).transform(v => v || null).optional();
const email = z.string().trim().email().max(255).toLowerCase();
export const requestCode = z.object({ requestEmailCode: email }).strict();
export const profileUpdate = z.object({
  firstName: z.string().trim().min(1).max(100).optional(),
  lastName: z.string().trim().min(1).max(100).optional(),
  locale: registrationLocales.optional(),
  displayName: text(200), address: text(1000), city: text(100),
  birthDate: nullable(z.string().date()),
  country: nullable(z.string().trim().regex(/^[a-z]{2}$/i).toUpperCase()),
  phoneNumber: text(50),
  legalCountry: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).optional(),
  acceptedTerms: z.literal(true).optional(),
  legalDocuments: legalEvidenceSchema.optional(),
  kSendHistoryEmail: nullable(email), paymentOtpEmail: nullable(email),
  email: email.optional(), emailCode: z.string().regex(/^\d{6}$/).optional(),
  currentPassword: z.string().min(1).max(1024).optional(),
}).strict().refine(value => Object.keys(value).some(k => !['emailCode','currentPassword'].includes(k))
  && (!(value.acceptedTerms || value.legalDocuments || value.legalCountry)
    || (value.acceptedTerms && value.legalDocuments && value.legalCountry))
  && (!value.email || (value.emailCode && value.currentPassword)), 'Invalid profile change');

export type IdentityUpdate = z.infer<typeof profileUpdate>;
export class ProfileError extends Error {
  constructor(public status: number, code: string) { super(code); }
}

// COMPLETED alone does not establish verification. The KYC gate accepts any verified order.
export const kycColumns = `
  u.state,
  EXISTS (SELECT 1 FROM konektag.kyc_orders k WHERE k.user_id=u.id
    AND k.deleted_at IS NULL AND k.status IN ('pending','quarantined','scanning','processing','pending_review')) AS in_review,
  EXISTS (SELECT 1 FROM konektag.kyc_orders k WHERE k.user_id=u.id
    AND k.status='verified' AND (k.verified_at IS NOT NULL OR k.deleted_at IS NULL)) AS verified`;
export function identityLock(row: { state: string; in_review?: boolean; verified?: boolean }) {
  if (row.in_review || ['KYC_PENDING','KYC_PROCESSING','KYC_PENDING_REVIEW'].includes(row.state)) return 'KYC_IN_REVIEW';
  if (row.verified || ['KYC_VALIDATED','KYC_VERIFIED','KYC_ENHANCED'].includes(row.state)) return 'KYC_REVALIDATION_REQUIRED';
  return null;
}
