# SaaS public — catalogue, devis TTC et confirmation avant Link Pay (KON-147)

Issue : startpointcorporate/konektag-api#96. Contrat ERPNext consommé :
`konektag_360.saas.quote.v1` (startpointcorporate/konektag_360#46, `docs/features/SAAS_QUOTE.md`).
Contrat HTTP exact : `docs/openapi.yaml` (`getPublicSaasCatalog`, `postPublicSaasQuote`,
`POST /api/account/subscription-checkout`), généré par `src/infrastructure/scripts/saas-public-openapi.mjs`.

## Routes

| Route | Accès | Effet |
|---|---|---|
| `GET /api/public/saas/catalog?country=FR` | anonyme | Plans mensuels à prix fixe de la société du Réseau et options publiques avec disponibilité. Aucun prix, aucune écriture. |
| `POST /api/public/saas/quote` | anonyme, 120 devis / pair / 10 min | `{country, city, plan, options:[{code, quantity}]}` → devis ERPNext public : devise, lignes, HT, taxes (libellé + montant), TTC, `fingerprint`. Aucune écriture. |
| `POST /api/account/subscription-checkout` | authentifié | Achat initial repris avec `options` et/ou `quoteFingerprint` : recalcul ERPNext puis comparaison de l'empreinte avant toute création. |

Le pays de facturation doit être servi par son propre site Réseau (FR, CG, LB selon
`payment_country_mappings`), comme pour le checkout authentifié qui facture la société dans
le pays du Réseau. Sinon : `422 SAAS_BILLING_COUNTRY_UNSUPPORTED`.

## Reprise et confirmation (checkout authentifié)

1. Sans `quoteFingerprint` → `409 SAAS_QUOTE_CONFIRMATION_REQUIRED` + `quote` recalculé.
2. Empreinte différente (prix, taxe, ville ou sélection modifiés) → `409 SAAS_QUOTE_CHANGED` + nouveau `quote`.
3. Empreinte identique → un seul lien Link Pay pour `purchaseId`, vérifié aussi contre le total ERPNext du checkout existant (`409 SAAS_QUOTE_UNAVAILABLE` sinon). L'empreinte confirmée est conservée dans `collection_source.confirmedQuote`.
4. Répétition de la même confirmation → même lien (`201`), sans nouveau calcul ; autre empreinte pour un `purchaseId` déjà lié → `409 IDEMPOTENCY_KEY_REUSED` ; lien utilisé/expiré → `409 SAAS_LINK_NOT_ACTIVE`.

Aux étapes 1 et 2, et pour tout devis indisponible, aucun intent, lien, abonnement, demande IT
ni document ERPNext n'est créé. Les appels sans `options` ni `quoteFingerprint` (Mon compte :
achat initial, renouvellement, option) sont inchangés.

## Erreurs du devis

| Code API | HTTP | `reason` (ERPNext) |
|---|---|---|
| `SAAS_QUOTE_INVALID` | 400 (corps) / 422 | `SAAS_QUOTE_INPUT_INVALID`, `SAAS_QUOTE_BILLING_INVALID` |
| `SAAS_QUOTE_UNAVAILABLE` | 409 | `SAAS_QUOTE_{COMPANY,PLAN,PRICE_LIST,OPTION,OPTION_PRICE}_UNAVAILABLE`, `SAAS_QUOTE_TAX_UNFREEZABLE`, `SAAS_QUOTE_WRITE_REFUSED` |
| `SAAS_QUOTE_SERVICE_UNAVAILABLE` | 503 | ERPNext indisponible ou réponse hors contrat |

`settlement` (comptes, centres de coût) n'est jamais renvoyé au navigateur.

## Limite connue — offre + options

L'offre + options est cataloguée, devisée et confirmée, mais la création du lien répond
`409 SAAS_OPTIONS_CHECKOUT_UNAVAILABLE` : l'activation payée `konektag_360.lifecycle.saas.apply`
(PR konektag_360#45, non fusionnée) n'accepte qu'une facture d'une seule ligne. Encaisser
une facture multi-lignes sans contrat d'activation publié rendrait le paiement non
provisionnable. À lever quand konektag_360 publie l'activation multi-lignes.

## Tests

`tests/unit/saas-public-quote.test.ts` (ERPNext et PostgreSQL simulés) : Europe/Congo, anonyme
et identifié, offre seule et offre + options, devis indisponible, montant modifié, répétition,
Mon compte inchangé, et absence d'écriture (PostgreSQL, Link Pay, `insert`/`update` Frappe)
avant confirmation. Aucune recette sur un site Frappe réel.
