# Simulateur interne de fournisseurs de billets

Le service de test HTTPS est indépendant de l’API publique. Le registre BusProviders continue à utiliser son sandbox DEV. Aucun paiement, passager, e-mail ou billet réel. Les tarifs sont fictifs, par personne, en unités de la devise indiquée.

| Réseau | Trajet aller et retour | Codes (préfixe puis suffixes bus, express, voyages) | Devise |
| --- | --- | --- | --- |
| Congo | Pointe-Noire ↔ Brazzaville | demo-cg- | XAF |
| Europe | Paris ↔ Lyon | demo-eu- | EUR |
| Liban | Beyrouth ↔ Tripoli | demo-lb- | LBP |

## Appels

Utiliser la base `https://ticket-simulator.konektag-api.svc.cluster.local/{supplier_code}` de la fiche Ticket Supplier. Pour les trois POST JSON, envoyer les en-têtes X-API-Key et X-API-Secret depuis les entrées api-key et api-secret du Secret ticket-{supplier_code}, sans saut de ligne final. Vérifier la connexion TLS avec le certificat ca.crt du ConfigMap ticket-simulator-trust. Limiter le futur client aux hôtes et références autorisés.

- POST /v1/search accepte origin, destination, date (AAAA-MM-JJ), travelers (1 à 20) et scenario facultatif (success, partial, empty, unavailable). La réponse reprend BusProviderResult avec des heures ISO UTC. Chaque compagnie propose un départ quotidien par sens.
- Le champ country doit correspondre au réseau du fournisseur (CG, FR ou LB). Les anciens appels sans pays restent compatibles.
- POST /v1/holds bloque les places pour dix minutes maximum avec les critères de recherche, reference, totalPrice, currency et Idempotency-Key. Le mode short limite le blocage à cinq secondes. Le stock est revérifié si le paiement arrive après expiration.
- POST /v1/bookings avec holdReference, totalPrice et currency confirme le blocage et retourne un identifiant par billet. Utiliser une clé d’idempotence stable par paiement.
- POST /v1/bookings reprend ces critères et la reference reçue. Fournir Idempotency-Key (8 à 100 caractères alphanumériques, tirets et tirets bas). La confirmation immédiate renvoie bookingReference et totalPrice. Un nouvel essai avec la même clé et les mêmes critères retrouve la commande. Un conflit renvoie 409.
- POST /v1/cancellations accepte bookingReference et restaure le stock une seule fois.
- GET /health à la racine indique le nombre de fournisseurs.

Exemple de recherche pour une date future à adapter.

```json
{"origin":"Pointe-Noire","destination":"Brazzaville","date":"2027-07-14","travelers":3}
```

## Exploitation

Depuis ce dossier, lancer `node --experimental-transform-types --test test.mjs` sous Node 24. Sur Core, le script install.sh installe le service privé et ses credentials dans konektag-api. Il réutilise les Secrets existants. Renouveler le certificat autosigné avant son échéance annuelle et remettre à jour la confiance du client. L’accès entrant est limité aux pods app=konektag-api du même namespace. Les sorties sont interdites. Aucun Ingress.

Le simulateur possède une seule réplique et une base SQLite temporaire. Les réservations sont perdues au remplacement du pod et expirent 24 heures après l’arrivée. Réserver ce service aux essais. Les secrets ne sont pas montés dans le service API central.

Pour contrôler chaque compagnie avec des réservations immédiatement annulées, exécuter sur Core depuis le dossier du service.

```sh
sudo -n k3s kubectl -n konektag-api exec -i deploy/ticket-simulator -- node --input-type=module <smoke.mjs
```

Les départs fictifs fournissent directement amenities, photoUrl et photoIndicative. Les images relatives sont des ressources de démonstration du Web. La première offre alterne de véhicule selon la date et ne confirme pas la recharge USB les jours impairs. La deuxième utilise une photo indicative et la troisième ne fournit pas de photo. Aucune saisie d’offre dans Frappe.
