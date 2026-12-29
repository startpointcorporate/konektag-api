# Billets de bus

La même API sert les quatre opérations. Le navigateur appelle le relais Web de même origine. Le contrat est publié dans [OpenAPI](./openapi.yaml).

| Opération | Rôle |
| --- | --- |
| GET /api/public/bus/search | Recherche agrégée par origine, destination, date et nombre de voyageurs. Les prix couvrent le groupe. |
| GET /api/public/bus/prices | Relit le tarif et la disponibilité du départ avec country, reference et les critères de recherche. |
| POST /api/public/bus/holds | Reprend les critères et la référence opaque du départ. Le fournisseur relit le tarif et vérifie les places dans une transaction. |
| POST /api/public/bus/orders | Confirme le blocage avec holdReference et passengers. Une répétition retrouve la même commande, même après expiration du blocage confirmé. Aucun paiement. |
| GET /api/public/bus/trips | Commandes du profil, billets et historique, triés par date d’arrivée. |

## Recherche séquentielle par pays

Les relais Web DEV, DESIGN et production transmettent le code ISO du marché à `GET /api/public/bus/search?country=FR&origin=Paris&destination=Lyon&date=2099-12-24&travelers=3`. Le dispatcher existant choisit le réseau Frappe. Le filtre country_code sélectionne les fournisseurs du pays demandé sur ce site. Une configuration absente provoque une erreur sans repli vers un autre site.

Les enregistrements Ticket Supplier doivent être de catégorie Transport, actifs et rattachés au pays demandé, indépendamment de is_demo. Le filtre de publication des établissements ne s’applique pas. Les transporteurs sont triés par sort_order puis par code. La destination provient de api_url et search_path dans Ticket Supplier. La méthode GET transmet les critères en paramètres, POST en JSON. Le préfixe de chemin de la base est conservé. Aucune sélection par nom ou code de connecteur. Les réponses doivent respecter le contrat de recherche. Le compte System Manager qui configure la destination détermine où les identifiants sont envoyés.

HTTPS obligatoire, sans redirection. Résolution IPv4 vérifiée à la connexion. Les services privés nécessitent le certificat correspondant monté dans ca.crt. Les services publics utilisent les autorités TLS de Node. Authentification None ou API Key and Secret via les projections ticket-<supplier_code> (api-key, api-secret).

Avec `Accept: text/event-stream`, les messages JSON arrivent dans cet ordre.

1. `start` fournit les identifiants et libellés, avec sequential à true.
2. `searching` donne id, index (à partir de 1) et total.
3. `result` donne id, state et departures. Une erreur ou expiration ne bloque pas la suite.
4. `done` donne completed, failed, partial et unavailable. Si tous les appels échouent, le flux déjà ouvert indique unavailable. La réponse JSON équivalente utilise HTTP 503.

Le plafond des appels fournisseurs est de 6,5 secondes, dont 2 secondes maximum par appel. L’annulation arrête la boucle. Les prix de groupe restent dans la devise du fournisseur. La réservation classique du Congo reste accessible avec le scénario dédié sans paramètre country.

### Parcours par pays sur DEV et DESIGN

Conserver le même code ISO (CG, FR ou LB) de la recherche au billet. Envoyer `country` une seule fois dans la query ou, pour un POST, dans le corps JSON. Cette règle couvre search, prices, holds, orders (y compris notification et renouvellement), trips, tickets et retry. Le relais authentifié conserve X-Bus-Owner après la recherche. Une référence hors réseau est refusée. Le prix est relu dans la devise du fournisseur avant le blocage. Le paiement simulé signé déclenche la commande fournisseur avec une clé d’idempotence et un billet par voyageur. Les données locales sont séparées par pays, site et fournisseur. Aucun règlement réel ni écriture comptable pour ce parcours.

Le dispatcher vérifie le routage à chaque requête. Chaque processus garde l’annuaire Ticket Supplier en mémoire 60 secondes par site et pays, sans prolongation à la lecture. Une modification Frappe peut prendre ce délai pour devenir visible. Les lectures simultanées sont regroupées. Après expiration, un échec ne permet pas de réutiliser l’ancien annuaire. Les erreurs et listes vides ne sont pas conservées. Les secrets, prix, places et billets restent exclus de ce cache.

### Prérequis d’activation

Installer la version du simulateur avec /v1/holds après contrôle du stock temporaire. Pour les reprises en arrière-plan, les workers booking et confirmation nécessitent BUS_NETWORK_WORKER=1, le volume partagé et les accès correspondant à leur rôle. Avant ouverture du parcours Web, vérifier les reprises et la transmission du pays jusque dans le retour de paiement simulé.

Sur Core, `bash services/ticket-simulator/mount-client.sh` vérifie les neuf références et simule le montage Kubernetes. L’option `--apply` recrée le pod API et demande une fenêtre d’intervention. Le volume projeté en lecture seule contient le certificat de confiance et les entrées api-key et api-secret des neuf fournisseurs. Aucun accès à l’API Kubernetes depuis le conteneur. Vérifier la disponibilité du pod avant de livrer le client DEV. Aucun changement de rôle Frappe nécessaire.

Le stock est géré par chaque fournisseur. Dans le simulateur, les blocages et réservations sont enregistrés dans SQLite (/data/simulator.db). Frappe fournit uniquement le répertoire. La convention HTTP est un POST sur holds dans le répertoire de booking_path, puis un POST vers booking_path pour confirmer. Le cache de l’annuaire ne contient aucune disponibilité.

## Recherche historique sans pays

Le registre BusProviders interroge les implémentations de BusProvider en parallèle. Chaque futur connecteur encapsulera l’API dédiée du transporteur et traduira ses disponibilités, ses références, ses blocages et ses billets. Une panne isolée produit une réponse partielle. Toutes les sources indisponibles donnent 503. Le préfixe du fournisseur est conservé dans les références du départ au billet. Les écritures ne sont jamais renvoyées vers un autre fournisseur.

Seul sandbox est enregistré. Il est réservé au pair réseau du service Web Dev dans le cluster. L’API vérifie l’adresse de la connexion TCP et les enregistrements inverses et directs de ce service. Elle ignore les en-têtes de routage client. Le relais utilise le service interne de la même API et ne relaie aucun identifiant fourni par le navigateur. Les requêtes externes restent sans fournisseur. Après toute modification du réseau du cluster, vérifier l’adresse vue par le serveur et le DNS du service. Une résolution impossible désactive ce parcours.

Le relais calcule un identifiant opaque à partir du sujet de la session connectée ou d’un profil invité aléatoire en session Dev. Un profil invité reste distinct du compte connecté. N’utiliser que des noms fictifs. L’inventaire est partagé par départ et direction. SQLite sur le volume persistant de l’instance API unique isole les données de test des données métier. Les blocages expirent après dix minutes ou cinq secondes pour le test court. Les écritures purgent les blocages non confirmés après un jour et les commandes après trente jours suivant l’arrivée. Un exemple historique identifié est fourni si le profil possède une commande à venir sans trajet terminé.

## Recette

Chercher Pointe-Noire vers Brazzaville pour trois voyageurs à une date future. Les offres initiales sont de 45 000 et 52 500 FCFA. Le départ limité à deux places est exclu. Vérifier les scénarios empty, partial et unavailable. Confirmer avec trois noms fictifs, ouvrir Mes voyages et recharger. Les billets de démonstration sont sans valeur de transport.

## Confirmation par e-mail

La confirmation transmet le contact acheteur à POST /api/public/bus/orders. Le relais Web Dev substitue systématiquement l’adresse du profil authentifié à toute valeur du navigateur pour une session connectée. Le profil invité renseigne son adresse dans le formulaire. L’API vérifie le contact et limite les envois.

L’enregistrement de la commande, des billets et de la demande d’envoi est atomique. Après validation SQLite, le service transactionnel Resend utilise une clé d’idempotence stable par commande. Une nouvelle confirmation restitue la commande et son état sans envoi supplémentaire. Le champ emailStatus distingue pending, sent (accepté par le prestataire) et failed. La relance explicite POST /api/public/bus/retry utilise uniquement le blocage du propriétaire, sans changement de destinataire. Une tentative interrompue devient relançable après une minute. La page Mes voyages montre l’état après rechargement.

Le lien personnel utilise une valeur aléatoire de 32 octets dans le fragment de l’URL, supprimé par la page et transmis dans le corps de POST /api/public/bus/tickets. L’accès invité est limité à la seule commande liée. Pour une commande connectée, le compte doit également correspondre. L’accès expire 24 heures après l’arrivée. La valeur de vérification est une empreinte, et les données de livraison en clair sont supprimées après acceptation. Ne jamais journaliser de corps de requête, de lien personnel ou d’adresse dans les preuves.

### Paiement fournisseur sur les deux environnements de recette

Les deux relais vérifiés par DNS peuvent ouvrir une commande avec pays. La page de paiement soumet checkoutSession et confirmPayment à orders avec le pays et le propriétaire de session. L’API vérifie la signature, le réseau, le propriétaire, l’origine du paiement et l’expiration. Le GET de la page affiche le montant signé avec confirmPayment=false. Seul un POST de même origine demande la confirmation simulée. La clé reste dans l’API. Les liens de paiement et de dossier conservent le site de la commande. Les workers de confirmation doivent utiliser cette version.

Pour télécharger le dossier, envoyer Accept application/pdf à orders avec orderReference ou à tickets avec le jeton personnel. Les mêmes contrôles de session sont appliqués. La réponse peut être text/plain pour les caractères non couverts par le PDF.

Les départs JSON et SSE peuvent exposer logoUrl et photoUrl depuis les deux champs dédiés de Ticket Supplier. Seuls les chemins publics /files/ des réseaux ERP configurés sont retenus (PNG, JPEG, WebP). Une photo de flotte porte photoIndicative=true. Le rattachement se fait avant l’agrégation par le fournisseur du site sélectionné. Les changements suivent le cache de 60 secondes. En cas de rejet des colonnes facultatives, la lecture reprend avec le schéma antérieur.
Le relais Web compatible ajoute X-Bus-Media=1 côté serveur pour la recherche par pays. Les anciens relais conservent les réponses sans médias, y compris en SSE.
Le relais compatible demande X-Bus-Offers=1. Les équipements d’un départ viennent exclusivement de la réponse du transporteur (objet amenities ou clés directes, true ou 1). Seul true confirme une commodité dans la réponse publique. La photo HTTPS publique du fournisseur doit être sur son origine, sans paramètres, au format PNG, JPEG ou WebP. Seul photoIndicative=false désigne le véhicule affecté. Sinon la photo est indicative. La photo de flotte Frappe reste le repli. Aucun départ n’est saisi dans Frappe.
