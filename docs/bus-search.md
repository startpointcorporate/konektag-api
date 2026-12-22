# Billets de bus

La même API sert les quatre opérations. Le navigateur appelle le relais Web de même origine. Le contrat est publié dans [OpenAPI](./openapi.yaml).

| Opération | Rôle |
| --- | --- |
| GET /api/public/bus/search | Recherche agrégée par origine, destination, date et nombre de voyageurs. Les prix couvrent le groupe. |
| POST /api/public/bus/holds | Reprend les critères et la référence opaque du départ. Le fournisseur relit le tarif et vérifie les places dans une transaction. |
| POST /api/public/bus/orders | Confirme le blocage avec holdReference et passengers. Une répétition retrouve la même commande, même après expiration du blocage confirmé. Aucun paiement. |
| GET /api/public/bus/trips | Commandes du profil, billets et historique, triés par date d’arrivée. |

## Fournisseurs

Le registre BusProviders interroge les implémentations de BusProvider en parallèle. Chaque futur connecteur encapsulera l’API dédiée du transporteur et traduira ses disponibilités, ses références, ses blocages et ses billets. Une panne isolée produit une réponse partielle. Toutes les sources indisponibles donnent 503. Le préfixe du fournisseur est conservé dans les références du départ au billet. Les écritures ne sont jamais renvoyées vers un autre fournisseur.

Seul sandbox est enregistré. Il est réservé au pair réseau du service Web Dev dans le cluster. L’API vérifie l’adresse de la connexion TCP et les enregistrements inverses et directs de ce service. Elle ignore les en-têtes de routage client. Le relais utilise le service interne de la même API et ne relaie aucun identifiant fourni par le navigateur. Les requêtes externes restent sans fournisseur. Après toute modification du réseau du cluster, vérifier l’adresse vue par le serveur et le DNS du service. Une résolution impossible désactive ce parcours.

Le relais calcule un identifiant opaque à partir du sujet de la session connectée ou d’un profil invité aléatoire en session Dev. Un profil invité reste distinct du compte connecté. N’utiliser que des noms fictifs. L’inventaire est partagé par départ et direction. SQLite sur le volume persistant de l’instance API unique isole les données de test des données métier. Les blocages expirent après dix minutes ou cinq secondes pour le test court. Les écritures purgent les blocages non confirmés après un jour et les commandes après trente jours suivant l’arrivée. Un exemple historique identifié est fourni si le profil possède une commande à venir sans trajet terminé.

## Recette

Chercher Pointe-Noire vers Brazzaville pour trois voyageurs à une date future. Les offres initiales sont de 45 000 et 52 500 FCFA. Le départ limité à deux places est exclu. Vérifier les scénarios empty, partial et unavailable. Confirmer avec trois noms fictifs, ouvrir Mes voyages et recharger. Les billets de démonstration sont sans valeur de transport.

## Confirmation par e-mail

La confirmation transmet le contact acheteur à POST /api/public/bus/orders. Le relais Web Dev substitue systématiquement l’adresse du profil authentifié à toute valeur du navigateur pour une session connectée. Le profil invité renseigne son adresse dans le formulaire. L’API vérifie le contact et limite les envois.

L’enregistrement de la commande, des billets et de la demande d’envoi est atomique. Après validation SQLite, le service transactionnel Resend utilise une clé d’idempotence stable par commande. Une nouvelle confirmation restitue la commande et son état sans envoi supplémentaire. Le champ emailStatus distingue pending, sent (accepté par le prestataire) et failed. La relance explicite POST /api/public/bus/retry utilise uniquement le blocage du propriétaire, sans changement de destinataire. Une tentative interrompue devient relançable après une minute. La page Mes voyages montre l’état après rechargement.

Le lien personnel utilise une valeur aléatoire de 32 octets dans le fragment de l’URL, supprimé par la page et transmis dans le corps de POST /api/public/bus/tickets. L’accès invité est limité à la seule commande liée. Pour une commande connectée, le compte doit également correspondre. L’accès expire 24 heures après l’arrivée. La valeur de vérification est une empreinte, et les données de livraison en clair sont supprimées après acceptation. Ne jamais journaliser de corps de requête, de lien personnel ou d’adresse dans les preuves.
