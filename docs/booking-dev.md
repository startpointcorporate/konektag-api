# KON-173 · Billetterie Dev

Le relais vérifie le pair réseau Web Dev. L’API et Frappe ont chacun un environnement unique partagé volontairement. Utiliser des données de test dans Frappe et des destinataires de test. La sandbox fournisseur simule un transporteur sur le même domaine. Aucune API de transporteur réel n’est raccordée.

Le mode konektag utilise Link Pay réseau. L’API émet un lien unique par commande sans identité du payeur. Le worker adresse ce lien au contact invité ou au profil authentifié. La confirmation dans Link Pay exige une session, un KYC valide et le solde de Points K nécessaire. Le site signataire est à la fois réseau et bénéficiaire.

Le lien référence la vente par son identifiant de commande. À la validation du paiement, Link Pay enregistre dans la même transaction cet identifiant et celui du payeur authentifié. Mes voyages rapproche cette transaction terminée avec la vente confirmée et sa référence de paiement. L’adresse de notification sert uniquement aux envois. L’accès par le lien invité est conservé.

## Configuration

- API et Web partagent BUS_SANDBOX_WEBHOOK_SECRET (secret aléatoire de 32 octets minimum). WEB_ORIGIN vaut https://dev.konektag.eu.
- Définir côté API BUS_SANDBOX_MODE (supplier ou konektag), BUS_SANDBOX_COMMERCIAL (commission, free_price ou suggested_price), les paramètres du réseau ci-dessous. Le taux est arrondi au XAF le plus proche. La configuration ne modifie aucune commande déjà créée.
- Monter le même volume SQLite local /app/bus-sandbox dans les processus API et workers sur le même hôte. Lancer les deux commandes avec le runtime TypeScript du dépôt et BUS_SANDBOX_ENABLED=1. Exemple avec tsx installé dans le projet.
- Le rôle booking reprend la destination enregistrée sur la commande. L’API utilise routeKonektagFlow et konektagFrappeSite comme les abonnements. Le relais Web utilise l’adresse du profil connecté ou celle fournie par l’invité. Le pays fournisseur BUS_SANDBOX_PROVIDER_COUNTRY=CG est transmis au routeur. Vérifier BUS_SANDBOX_CONTRACT_SITE=CONGO et BUS_SANDBOX_COMPANY=konektag congo contre le contrat avant activation. La réservation ne collecte aucune résidence. Aucun repli sur ERPNEXT_URL. Les anciennes commandes dépourvues de route nécessitent un rapprochement avant envoi.
- Appliquer la migration 247. Vérifier les conditions Link Pay approuvées pour le réseau et le bénéficiaire CONGO. Link Pay applique ses contrôles habituels de session, KYC et solde. Les billets de démonstration sont fictifs. Confirmer le paiement débite le solde Points K partagé. Pour la recette, choisir un compte de test provisionné en Points K de test.

```sh
node --import tsx src/infrastructure/scripts/booking-worker.ts booking
node --import tsx src/infrastructure/scripts/booking-worker.ts confirmation
```

## Contrat et reprise

POST /api/public/bus/orders conserve le corps initial. La réponse contient la commande avec billets ou un état awaiting_payment avec checkoutUrl ou paid_pending_confirmation. Reposter orderReference sous la même identité pour lire et reprendre. Le simulateur signe le reçu côté serveur. Le retour navigateur ne transmet aucun statut de paiement. La lecture Konektag rapproche le lien consommé, la commande, le réseau, le bénéficiaire, la transaction terminée, la devise et le brut. Le moteur de réservation traite la vente dans Frappe. Aucune facture client Frappe n’est soldée par ce lien. Le mode, les conditions commerciales et les références sont persistés par commande.

Deux traitements sont distincts côté API.

- Encaissement interne Konektag. L’URL du checkout et celle de l’e-mail désignent le même lien Link Pay. Un lien expiré ou consommé ne déclenche aucun nouvel envoi.
- Relais fournisseur. L’adaptateur obtient une session auprès du transporteur et le Web redirige vers son URL. La sandbox simule localement la réponse signée. Si le contrat prévoit un POST de création, l’API transmet les champs requis avec une clé d’idempotence par commande, puis conserve la session retournée. Le retour navigateur ne confirme rien. Seul le webhook vérifié déclenche le rapprochement. Aucun e-mail Link Pay.

La table `bus_payment_mail` suit les tentatives sans recopier le destinataire ni le lien. En cas d’échec, le worker réessaie après 30 secondes avec la même clé Resend tant que le paiement reste attendu et le lien valide. Quand le transporteur encaisse, le Web redirige directement vers son checkout.

En recette, attendre un seul e-mail de paiement pour un checkout Konektag en attente, aucun pour le checkout transporteur et, dans les deux cas, un seul e-mail de billets après confirmation. Vérifier séparément la réception en boîte et le statut d’acceptation par Resend.

Le transporteur doit utiliser l’identifiant de commande comme clé d’émission. L’enregistrement du dossier et de la notification partage une transaction. Le rôle confirmation traite les lignes en attente après commit. POST /api/public/bus/retry relance une tentative échouée sous la même identité. La clé Resend est stable. L’accès invité utilise le fragment du lien, celui du compte exige le titulaire. Ne jamais journaliser de lien complet.

## Rapprochement de test

Le registre conserve chaque brut fournisseur à l’émission, le prix client, la devise et les références. Exécuter le [skill de clôture](../.agents/skills/supplier-close/SKILL.md) sur le volume partagé. Les pièces de test sont une facture brouillon ou une Note privée. Une Note de simulation consigne le justificatif du règlement ou du reversement. Elle ne comptabilise aucun mouvement bancaire.

## Rattachement de la vente

La commande fige le pays fournisseur, le site et la société. Une résidence France avec le transporteur congolais relève de CONGO. Une divergence entre le réseau du transporteur et le site signataire empêche le paiement. La clôture sélectionne les ventes du site enregistré, contrôle la société des ventes et relit le Lead du mois. La reprise du règlement utilise le site du relevé ou de la facture.

## Recette restant à exécuter sur Dev

Rejouer les deux modes sur Pointe-Noire → Brazzaville avec trois voyageurs. Contrôler le domaine et le chemin sans enregistrer le jeton, le délai de confirmation, la reprise, l’expiration, le rejeu, la boîte de test, l’ouverture invitée inter-navigateurs et la restriction Keycloak. Vérifier les trois références après rechargement puis dans l’historique, ainsi que les écritures et les règlements Frappe. Masquer les contacts et les secrets. Les tests unitaires utilisent des doubles du checkout Konektag, du transport transactionnel et du récepteur Frappe.

## Dossier joint et code voyage

Lors de l’émission, le transporteur sandbox retourne un code voyage VOY- aléatoire pour le groupe ainsi que les billets. Le code est conservé côté serveur dans la même transaction que le dossier. Il ne correspond ni au numéro de commande ni au blocage ni à la référence individuelle d’un billet.

Le contrat fournisseur définit le type de document et son modèle d’URL. Exemple fictif pour les tests locaux, sans adresse ou code réel.

```sh
BUS_SANDBOX_DOCUMENT_ORIGIN=https://carrier.example.invalid
BUS_SANDBOX_DOCUMENT_TEMPLATE=https://carrier.example.invalid/voyages/{travelCode}/dossier
BUS_SANDBOX_DOCUMENT_KIND=pdf
```

- En mode `pdf`, le worker remplace le marqueur unique par le code voyage et récupère le PDF en HTTPS sans suivre les redirections. Limite de 5 Mio. Après un échec d’expédition, la relance reprend le même fichier et la même clé Resend. Un document indisponible laisse la commande confirmée et l’envoi en échec.
- En mode `page`, le voyageur reçoit un récapitulatif et ouvre le lien Konektag. Seule la réponse autorisée de POST /api/public/bus/tickets peut contenir carrierPage. Elle affiche un bouton vers la page du transporteur. Aucune URL privée dans l’historique ou le corps de l’e-mail.
- Sans modèle fournisseur, le service joint le dossier local avec une page par billet. Il utilise un document texte UTF-8 pour les noms hors répertoire WinAnsi, afin de conserver l’orthographe.
- Utiliser une origine HTTPS autorisée pour le fournisseur. Les valeurs d’exemple ne désignent pas un service déployé. Ne jamais journaliser de lien complet. Le code et la copie temporaire sont supprimés à l’expiration de l’accès et le fichier temporaire dès que l’envoi aboutit.
