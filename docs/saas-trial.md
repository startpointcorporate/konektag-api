# SaaS : essai gratuit, Mon abonnement, Mon environnement (KON-147)

Contrat API pour le parcours Web KON-145. Frappe est la seule source du contrat :
`konektag_360.lifecycle.saas.trial_terms`, `start_trial` et `account_status`
(startpointcorporate/konektag_360#48, empilée sur #45). L’API ne calcule ni durée, ni prix, ni taxe.

## Parcours

1. Pays + offre : `GET /api/public/saas/catalog?country=CG` (anonyme).
2. Création de compte ou connexion (parcours existant). Le pays de résidence du compte détermine le réseau.
3. `POST /api/account/subscription-trial` : l’API rattache le compte à son Customer, puis Frappe crée la `Subscription` en mode `Trial`, fixe les dates d’essai, réserve le site et ouvre la demande de provisionnement.
4. Mon compte : `GET /api/account/saas-subscriptions` affiche « En préparation », puis l’accès au site.
5. Passage au payant : `POST /api/account/subscription-checkout {action:"subscribe"}` crée un lien Link Pay. Le Customer et le site restent les mêmes, sans nouvelle demande de site.

**Aucun paiement ni lien Link Pay pendant l’inscription.**

## Catalogue

```json
GET /api/public/saas/catalog?country=CG
200 {
  "country": "CG", "currency": "XAF",
  "plans": [{
    "id": "Restaurant mensuel", "label": "Restaurant", "activity": "Restaurant",
    "price": { "amount": "25000", "currency": "XAF", "interval": "month", "taxIncluded": false },
    "trial": { "days": 10, "start": "2026-12-15", "end": "2026-12-24" }
  }]
}
```

`trial` correspond à la règle Frappe en vigueur aujourd’hui (`SubscriptionMixin.before_insert`, actuellement J à J+9 inclus au Congo). Le Web affiche `days`/`end` tels quels, sans constante locale. `price` est le tarif HT du plan ; le TTC est calculé par ERPNext lors de la création du lien de paiement.

Erreurs : `400 SAAS_CATALOG_INVALID`, `422 SAAS_COUNTRY_UNSUPPORTED | COUNTRY_RULE_NOT_FOUND`, `503 SAAS_CATALOG_UNAVAILABLE | SUBSCRIPTION_NETWORK_BILLING_UNAVAILABLE | KONEKTAG_SITE_NOT_CONFIGURED`.

## Démarrer l’essai

```json
POST /api/account/subscription-trial
{ "purchaseId": "<uuid>", "planName": "Restaurant mensuel", "locale": "fr",
  "companyDetails": { "name": "Client fictif", "industry": "Restaurant", "email": "contact@example.test",
    "address": { "line1": "1 rue fictive", "city": "Brazzaville", "country": "CG" }, "siteAlias": "client-fictif" } }

201 { "created": true,
  "subscription": { "subscription": "ACC-SUB-2026-00001", "state": "trial", "mode": "Trial",
    "offer": { "id": "Restaurant mensuel", "label": "Restaurant", "price": { "amount": "25000", "currency": "XAF", "interval": "month", "taxIncluded": false } },
    "trial": { "start": "2026-12-15", "end": "2026-12-24" }, "end": "2026-12-24", "daysRemaining": 10,
    "nextPeriod": null, "actions": [{ "action": "subscribe", "subscription": "ACC-SUB-2026-00001" }] },
  "environment": { "site": "client-fictif.erp.konektag.eu", "state": "preparing", "url": null, "login": null, "connect": null } }
```

- La requête est idempotente par compte et par réseau : une répétition, un double clic ou une reprise renvoient `200` avec `created: false` et le même contrat. Elles ne créent ni second essai ni second site. Le `purchaseId` sert uniquement d’identifiant d’opération.
- `409 SAAS_TRIAL_ALREADY_USED` : le compte a déjà un contrat payé sur ce réseau. La réponse peut contenir `subscription`/`environment`.
- `409 SAAS_TRIAL_UNAVAILABLE` : Frappe a refusé l’essai.
- `422 RESIDENCE_COUNTRY_INVALID` : le pays du compte manque ; le Web le demande, puis relance la requête.
- `422 COMPANY_COUNTRY_NETWORK_MISMATCH | SAAS_PLAN_NOT_AVAILABLE | SAAS_COMPANY_DETAILS_INVALID`.
- `400 SUBSCRIPTION_TRIAL_INVALID`, `401 UNAUTHORIZED`, `503 SUBSCRIPTION_TRIAL_UNAVAILABLE`.

Le plan est revérifié côté serveur. Si le plan a changé pendant la reprise, il est refusé (`SAAS_PLAN_NOT_AVAILABLE`) et le Web fait reconfirmer l’offre à partir du catalogue.

## Mon abonnement / Mon environnement

`GET /api/account/saas-subscriptions` → `{ country, today, subscriptions[], environments[] }`.

| `subscription.state` | Affichage | `actions` |
|---|---|---|
| `trial` | fin d’essai `end`, `daysRemaining` | `subscribe` (absent si `nextPeriod` existe déjà) |
| `trial_expired` | essai terminé | `subscribe` |
| `active` | échéance `end` | `renew` |
| `expired` | expiré | `reactivate` |
| `payment_processing` | paiement en cours d’application | aucune |
| `suspended` | droit suspendu | aucune |

Les champs `end`/`daysRemaining` valent `null` lorsque Frappe n’a pas de date : aucune échéance n’est inventée.

| `environment.state` | Affichage |
|---|---|
| (absent de la liste) | aucun site : masquer le bloc |
| `preparing` | « En préparation », sans accès |
| `attention` | provisionnement en attente ou en échec. La reprise est sûre : relancer `subscription-trial` ne crée rien de plus. |
| `unavailable` | état indisponible (aucune demande ou domaine hors `konektag.eu`) |
| `ready` | `url` (HTTPS canonique), `login` (e-mail du compte), bouton « Se connecter » → `connect.url` dans un nouvel onglet (`_blank`) |
| `expired` / `suspended` | état affiché, action de connexion masquée |

## Passer au payant

```json
POST /api/account/subscription-checkout
{ "action": "subscribe", "subscription": "ACC-SUB-2026-00001", "purchaseId": "<uuid>", "paymentMethod": "link_pay", "locale": "fr" }
201 { "url": "/pay/l/<slug>" }
```

- Le TTC est calculé par ERPNext (calcul mono-ligne existant), sur le Customer de l’essai.
- Un seul lien payable par essai : une répétition renvoie le même lien tant qu’il est valable. Si un paiement est en cours d’application, la réponse est `409 SUBSCRIPTION_PAYMENT_PROCESSING`.
- Après paiement, Frappe ouvre un contrat `Prepaid` sur le même Customer et le même site. Le mode du contrat d’essai reste immuable, et la demande de provisionnement de l’essai est réutilisée. Si le paiement intervient pendant l’essai, la période payée démarre après la fin de l’essai : c’est la règle d’enchaînement existante du Réseau, exposée par `nextPeriod`.
- `renew` (droit actif) et `reactivate` (droit payé expiré) réutilisent le renouvellement existant. Un renouvellement ne redonne jamais d’essai.
- Erreurs : `404 SUBSCRIPTION_NOT_AVAILABLE` (essai d’un autre compte ou inconnu), `409 SUBSCRIPTION_ALREADY_PAID`, `409 SUBSCRIPTION_PAYMENT_PROCESSING`.

## Limites connues

- **Connexion au site** : l’API ne détient pas d’accès au site client. Elle ne peut donc vérifier ni l’existence de l’utilisateur Frappe correspondant à l’e-mail, ni la configuration SSO Keycloak du site. `connect.url` ouvre la page de connexion officielle du site, sans e-mail ni jeton dans l’URL. Si le site propose la connexion Keycloak, elle reste disponible depuis cette page.
- **Accès** : le droit d’accès vient du lien serveur compte → Customer (référence déterministe ou achat Link Pay payé par le compte), puis Customer → site (`k360_client_site`), jamais de l’e-mail.
- **État « prêt »** : il est dérivé du statut de la demande IT synchronisé sur le Réseau (`Resolved`/`Closed`). `On Hold` regroupe l’échec et l’attente de données.
- **Invitation à l’échéance** : aucun déclencheur d’e-mail n’existe, ni dans l’API ni dans Frappe. L’e-mail de confirmation existe uniquement après paiement.
