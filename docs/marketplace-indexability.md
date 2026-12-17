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

For snapshots carrying the producer field, both `GET /api/public/marketplace/merchants` items and `GET /api/public/marketplace/merchants/{slug}` return:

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

The field is optional. For a Published snapshot with no indexability key, both public endpoints retain the original wire format and omit the field. The Web verifies public listing membership and a matching successful detail response before indexing this legacy case. This is not a classification as a real merchant. A published unclassified test record cannot be distinguished from any other unclassified record.

A present but null, malformed, unknown or future classification always returns `unknown` with `isIndexable: false`. A partial contract or conflicting classifications must never opt a profile into indexing. No publication state, profile or back-office data is changed.

## Web consumer tests

The Web integration should cover these cases without matching display text or URLs:

- sitemap includes `merchant` and `demo`, excludes `test`, `draft`, `unknown` and inconsistent contracts; matching published-only responses remain eligible;
- public indexable links use the same allowlist;
- detail pages emit `robots: index,follow` for matching published-only records or confirmed `merchant` and `demo`, otherwise `noindex,follow`;
- a real merchant whose name/slug contains `test`, `demo`, `recette` or `draft` remains indexable;
- a legitimate `demo` remains indexable even if its display name resembles a test profile;
- listing and detail disagreeing on classification is treated conservatively and reported as a contract error.
