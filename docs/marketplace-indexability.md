# Marketplace indexability

The API owns a registry keyed by establishment UUID. Set MARKETPLACE_INDEXABILITY_JSON in the API deployment configuration to a JSON array of objects with establishmentId and classification. The reviewed DEV input is config/marketplace.dev.json. It is never loaded automatically. No code change is needed for subsequent configuration updates.

Use only merchant or demo to permit indexing. test, draft and unknown deny indexing. Missing UUIDs return unknown and false. Duplicate UUIDs, invalid IDs, unknown classes or malformed configuration disable indexing for the entire registry. The API ignores snapshot metadata and never writes to the projection. Republishing or renaming an establishment preserves the decision for its UUID. Review any UUID replacement as a new establishment.

## Coordinated rollout

1. Confirm an isolated DEV API and its Web API base URL. Never inject DEV configuration into the shared production service. Compare the approved UUIDs with the current published records. Save previous release IDs and deployment configuration.
2. Deploy the fail-closed Web consumer first. Set MARKETPLACE_INDEXABILITY_JSON from the compact JSON array (jq -c . config/marketplace.dev.json) using deployment configuration management. Roll out the API and restart all workers after each change. Keep the environment value in the persistent deployment specification.
3. Check all replicas and allow 60 seconds for Web cache expiry. Compare listing and details by UUID against the approved inventory. Expect one merchant, two demos, ten tests and one unknown. Repeat after snapshot replacement. DEV remains noindex. In canonical-mode QA expect exactly three French profile URLs and no English profile URLs in the sitemap. Check Marketplace, trial and draft isolation.
4. Repeat on staging only after DEV acceptance. Production requires separate approval and its own validated registry.

## Rollback

Restore the previous validated registry and restart workers. If unavailable, use an empty array to deny indexing. Keep the fail-closed Web version during API rollback. Never restore the legacy Web and legacy API together without an independent noindex guard. Verify list, detail, sitemap, robots, sessions and trial after cache expiry. No snapshot rollback is needed.
