import { createHash } from 'node:crypto';
import type { FrappeSite } from '../marketplace-transactions/frappe-site.ts';

export interface CompanyDetails {
  name: string;
  industry: string;
  email: string;
  address: { line1: string; city: string; country: string };
  siteAlias?: string;
}

export class SubscriptionCustomerError extends Error {}

/** Called under the purchase lock. The reference stays on the Customer if a later call fails. */
export async function createSubscriptionCustomer(site: FrappeSite, purchaseId: string, details: CompanyDetails) {
  const name = details.name.trim();
  const email = details.email.trim().toLowerCase();
  const industry = details.industry.trim();
  const { line1, city, country } = details.address;
  const alias = details.siteAlias?.trim();
  if (!name || !industry || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    || !line1.trim() || !city.trim() || !country.trim()) {
    throw new SubscriptionCustomerError('COMPANY_DETAILS_INVALID');
  }

  const reference = 'Konektag SaaS ' + createHash('sha256')
    .update(JSON.stringify([site.key, purchaseId])).digest('hex');
  const matches = await site.list('Customer', [['customer_details', '=', reference]], ['name'], 2);
  if (matches.length > 1) throw new SubscriptionCustomerError('PURCHASE_CUSTOMER_AMBIGUOUS');
  const customer = matches.length
    ? await site.get('Customer', matches[0].name)
    : await site.insert('Customer', {
      customer_name: name, customer_type: 'Company', industry,
      email_id: email, customer_details: reference, ...(alias ? { alias } : {}),
    });
  if (!customer?.name || Number(customer.disabled) === 1 || customer.customer_type !== 'Company'
    || customer.customer_name !== name || customer.industry !== industry || customer.email_id !== email
    || (alias && customer.alias !== alias)) {
    throw new SubscriptionCustomerError('PURCHASE_CUSTOMER_MISMATCH');
  }

  const addressTitle = reference;
  const addressFields = { address_line1: line1.trim(), city: city.trim(), country: country.trim() };
  const existing = await site.list('Address', [['address_title', '=', addressTitle]], ['name'], 2);
  if (existing.length > 1) throw new SubscriptionCustomerError('PURCHASE_ADDRESS_AMBIGUOUS');
  const address = existing.length
    ? await site.get('Address', existing[0].name)
    : await site.insert('Address', {
      address_title: addressTitle, address_type: 'Billing', ...addressFields, is_primary_address: 1,
      links: [{ link_doctype: 'Customer', link_name: customer.name }],
    });
  if (!address?.name || Number(address.disabled) === 1 || !Array.isArray(address.links)
    || !address.links.some((link: { link_doctype: string; link_name: string }) =>
      link.link_doctype === 'Customer' && link.link_name === customer.name)
    || Object.entries(addressFields).some(([field, value]) => address[field] !== value)
    || (customer.customer_primary_address && customer.customer_primary_address !== address.name)) {
    throw new SubscriptionCustomerError('PURCHASE_ADDRESS_MISMATCH');
  }
  if (!customer.customer_primary_address) {
    await site.update('Customer', customer.name, { customer_primary_address: address.name });
  }
  return String(customer.name);
}
