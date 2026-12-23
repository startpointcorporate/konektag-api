BEGIN;
ALTER TABLE konektag.link_pay_network_links
  DROP CONSTRAINT link_pay_network_links_collection_source_type_check,
  DROP CONSTRAINT link_pay_source_shape;
ALTER TABLE konektag.link_pay_network_links
  ADD CONSTRAINT link_pay_network_links_collection_source_type_check
    CHECK (collection_source_type IN ('invoice', 'restaurant_order', 'saas_purchase', 'sandbox_booking')),
  ADD CONSTRAINT link_pay_source_shape CHECK (
    (collection_source_type = 'sandbox_booking' AND collection_source IS NOT NULL
      AND jsonb_typeof(collection_source) = 'object'
      AND collection_source ? 'orderId'
      AND COALESCE(collection_source->>'orderId' = invoice, false)
      AND issuer_site = network_site) OR
    (collection_source_type = 'invoice' AND collection_source IS NULL) OR
    (collection_source_type = 'restaurant_order' AND collection_source IS NOT NULL
      AND jsonb_typeof(collection_source) = 'object'
      AND collection_source ? 'attempt' AND collection_source ? 'posProfile'
      AND collection_source ? 'fingerprint') OR
    (collection_source_type = 'saas_purchase' AND collection_source IS NOT NULL
      AND jsonb_typeof(collection_source) = 'object'
      AND collection_source ? 'accountId' AND collection_source ? 'planName'
      AND collection_source ? 'purchaseId'
      AND (collection_source ? 'customer' OR COALESCE(jsonb_typeof(collection_source->'companyDetails') = 'object', false)))
  );
COMMIT;
