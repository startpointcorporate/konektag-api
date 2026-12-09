import { z } from 'zod';
import type { RouteHandler } from '../../http';
const body = z.object({
  purchaseId: z.string().uuid(),
  planName: z.string().trim().min(1).max(140),
  companyDetails: z.object({
    name: z.string().trim().min(1).max(140),
    industry: z.string().trim().regex(/^(restaurants?|transport|transportation|commerce|commerciale?|retail( & wholesale)?|service|manufacturing|services et industries)$/i),
    email: z.string().trim().email().max(140),
    address: z.object({
      line1: z.string().trim().min(1).max(140),
      city: z.string().trim().min(1).max(140),
      country: z.string().trim().min(1).max(140),
    }).strict(),
    siteAlias: z.string().trim().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/).optional(),
  }).strict(),
}).strict();
const json = (value: unknown, status: number) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

export const POST: RouteHandler = async ({ locals, request }) => {
  const account = locals.user?.id;
  if (!account) return json({ error: 'UNAUTHORIZED' }, 401);
  const validated = body.safeParse(await request.json().catch(() => null));
  if (!validated.success) return json({ error: 'SUBSCRIPTION_CHECKOUT_INVALID' }, 400);
  // The invoice-based Link Pay channel cannot start this checkout without billing early.
  return json({ error: 'SUBSCRIPTION_PAYMENT_WITHOUT_INVOICE_UNAVAILABLE' }, 503);
};
