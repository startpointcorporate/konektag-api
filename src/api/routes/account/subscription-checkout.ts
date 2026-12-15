import { z } from 'zod';
import type { RouteHandler } from '../../http';
import { countryCodeFromInput, konektagFrappeSite, KonektagSiteError, konektagSiteErrorStatus, routeKonektagFlow } from '../../../application/shared/konektag-site.ts';
import { LinkPaySiteError } from '../../../application/link-pay/frappe-site-routing.ts';
import { beginSaasPayment, beginExistingSaasPayment, existingSaasPurchaseLink } from '../../../application/subscriptions/saas-payment.ts';
import { networkCompany, publicSaasQuote, quoteSaas, saasBillingCountryNames, SaasQuoteError } from '../../../application/subscriptions/saas-quote.ts';
import { sendEmail } from '../../../application/services/resend-service.ts';
import pool from '../../../infrastructure/database/pool.ts';

const common = {
  purchaseId: z.string().uuid(),
  paymentMethod: z.literal('link_pay'),
  locale: z.enum(['fr', 'en']),
};
const initial = z.object({
  ...common,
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
  // KON-147: selection resumed from the public quote. Sending either field requires
  // the buyer to confirm the ERPNext TTC (quoteFingerprint) before any link is created.
  options: z.array(z.object({
    code: z.enum(['REST-USER', 'REST-SITE', 'REST-WEB', 'REST-SOCIAL', 'REST-SPOT', 'REST-MATERIEL', 'REST-INTEGRATION']),
    quantity: z.number().int().min(1).max(1000),
  }).strict()).max(20).optional(),
  quoteFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();
const renew = z.object({ ...common, action: z.literal('renew'), subscription: z.string().trim().min(1).max(140) }).strict();
const option = z.object({ ...common, action: z.literal('option'), subscription: z.string().trim().min(1).max(140),
  itemCode: z.enum(['REST-USER', 'REST-SITE', 'REST-WEB']), quantity: z.number().int().min(1).max(1000) }).strict();
const body = z.union([initial, renew, option]);
const json = (value: unknown, status: number) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

export const POST: RouteHandler = async ({ locals, request }) => {
  const account = locals.user?.id;
  if (!account) return json({ error: 'UNAUTHORIZED' }, 401);
  const validated = body.safeParse(await request.json().catch(() => null));
  if (!validated.success) return json({ error: 'SUBSCRIPTION_CHECKOUT_INVALID' }, 400);
  try {
    const { rows: [profile] } = await pool.query(
      'SELECT country FROM konektag.users WHERE id=$1 AND deleted_at IS NULL', [account]);
    const country = countryCodeFromInput(profile?.country);
    if (!country) return json({ error: 'RESIDENCE_COUNTRY_INVALID' }, 422);
    const route = await routeKonektagFlow('subscription-checkout', country);
    if ('companyDetails' in validated.data && countryCodeFromInput(validated.data.companyDetails.address.country) !== route.paymentCountry)
      return json({ error: 'COMPANY_COUNTRY_NETWORK_MISMATCH' }, 422);
    const site = konektagFrappeSite(route);
    const company = await networkCompany(site);
    const input = { accountId: account, company };
    const data = validated.data;
    if ('action' in data) {
      const link = await beginExistingSaasPayment(site, { ...data, ...input, timeZone: route.timezone });
      return json(link, 201);
    }
    const sendLink = request.headers.get('x-konektag-email-payment-link') === '1';
    const webOrigin = sendLink ? new URL(process.env.PUBLIC_SITE_URL || 'https://www.konektag.eu') : null;
    if (webOrigin && (webOrigin.protocol !== 'https:' || webOrigin.username || webOrigin.password))
      throw new Error('Invalid public Web origin');
    const companyDetails = {
      ...data.companyDetails,
      address: { ...data.companyDetails.address, country: saasBillingCountryNames[route.paymentCountry] },
    };
    const { options, quoteFingerprint, ...purchase } = data;
    let confirmedQuote: Parameters<typeof beginSaasPayment>[1]['confirmedQuote'];
    if (options !== undefined || quoteFingerprint !== undefined) {
      // A repeated confirmation returns its link before any new ERPNext calculation.
      const previous = await existingSaasPurchaseLink(site.key, account, data.purchaseId);
      if (previous) {
        if (previous.fingerprint !== quoteFingerprint) return json({ error: 'IDEMPOTENCY_KEY_REUSED' }, 409);
        if (!previous.active) return json({ error: 'SAAS_LINK_NOT_ACTIVE' }, 409);
        return json({ url: previous.url }, 201);
      }
      // Server-side TTC of the resumed selection; nothing is written before it matches.
      const quote = await quoteSaas(site, { company, country: route.paymentCountry,
        city: data.companyDetails.address.city, selection: { plan: data.planName, options: options ?? [] } });
      if (quote.fingerprint !== quoteFingerprint) {
        return json({ error: quoteFingerprint === undefined ? 'SAAS_QUOTE_CONFIRMATION_REQUIRED' : 'SAAS_QUOTE_CHANGED',
          quote: publicSaasQuote(quote, route.paymentCountry) }, 409);
      }
      // Paid activation of a multi-line invoice is not published by konektag_360 yet.
      if (quote.lines.length > 1) return json({ error: 'SAAS_OPTIONS_CHECKOUT_UNAVAILABLE',
        quote: publicSaasQuote(quote, route.paymentCountry) }, 409);
      confirmedQuote = { version: quote.version, fingerprint: quote.fingerprint,
        grandTotalMinor: quote.grandTotalMinor, currency: quote.currency };
    }
    const link = await beginSaasPayment(site, { ...purchase, ...input, companyDetails, confirmedQuote });
    if (!webOrigin) return json(link, 201);

    const en = data.locale === 'en';
    const paymentUrl = new URL(en ? '/en' + link.url : link.url, webOrigin.origin).href;
    const label = en ? 'Open my payment link' : 'Ouvrir mon lien de paiement';
    const emailSent = await sendEmail({
      to: data.companyDetails.email,
      subject: en ? 'Your Konektag payment link' : 'Votre lien de paiement Konektag',
      html: en
        ? `<p>Your subscription payment link is ready.</p><p><a href="${paymentUrl}">${label}</a></p>`
        : `<p>Votre lien de paiement est prêt.</p><p><a href="${paymentUrl}">${label}</a></p>`,
      idempotencyKey: 'saas-payment-link-' + link.url.split('/').at(-1),
    });
    return json({ ...link, emailSent }, 201);
  } catch (error) {
    if (error instanceof SaasQuoteError) return json(error.body(), error.status);
    if (error instanceof KonektagSiteError) return json({ error: error.code }, konektagSiteErrorStatus(error));
    if (error instanceof LinkPaySiteError) return json({ error: error.code }, error.status);
    console.error('[account/subscription-checkout]', error instanceof Error ? error.message : 'UnknownError');
    return json({ error: 'SUBSCRIPTION_CHECKOUT_UNAVAILABLE' }, 503);
  }
};
