# Marketplace indexability contract

## Metadata audit

The public Marketplace listing and detail read `konektag.marketplace_published_establishments`. Its relational columns expose publication state (`Published` or `Unpublished`), identity, slug, version, capabilities and delivery time. The JSON snapshot contains public establishment and merchant fields. None of the existing fields authoritatively distinguishes a real merchant, a test/acceptance profile or a legitimate demonstration. In particular, names, descriptions, sites and slugs are not classification metadata and must not be used as heuristics.

The additive producer contract is:

```json
{
  "indexability": {
    "classification": "merchant"
  }
}
```

This field lives in the existing JSONB snapshot, so the API contract requires no database migration, data backfill or write to Frappe/ERPNext.

## Public DTO

Both `GET /api/public/marketplace/merchants` items and `GET /api/public/marketplace/merchants/{slug}` return:

```json
{
  "indexability": {
    "classification": "merchant",
    "isIndexable": true
  }
}
```

| Classification | Meaning | `isIndexable` |
| --- | --- | --- |
| `merchant` | Real public merchant | `true` |
| `test` | Test or acceptance/recette profile | `false` |
| `demo` | Legitimate public commercial demonstration | `true` |
| `draft` | Draft/non-public profile accidentally present in a published snapshot | `false` |
| `unknown` | Missing, invalid or newer producer classification | `false` |

`isIndexable` is derived only from the classification. The API never inspects the name or slug. Publication remains an independent boundary: an `Unpublished` projection row is absent from the listing and returns `404` on detail as before.

## Compatibility and rollout

The change is response-additive. Historical snapshots without `indexability.classification`, malformed values and future values unknown to this API version all return `unknown` with `isIndexable: false`. Consumers must treat an absent `indexability` object from an older API deployment in the same conservative way. This keeps old producers readable without guessing and lets a producer add the explicit metadata without changing the table schema.

## Web consumer tests

The Web integration should cover these cases without matching display text or URLs:

- sitemap includes `merchant` and `demo`, excludes `test`, `draft`, `unknown` and an absent contract;
- public indexable links use the same allowlist;
- detail pages emit `robots: index,follow` only for `merchant` and `demo`, otherwise `noindex,follow`;
- a real merchant whose name/slug contains `test`, `demo`, `recette` or `draft` remains indexable;
- a legitimate `demo` remains indexable even if its display name resembles a test profile;
- listing and detail disagreeing on classification is treated conservatively and reported as a contract error.
