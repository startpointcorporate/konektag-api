# KON-173 · Billetterie Dev

Le relais vérifie le pair réseau Web Dev. L’API et Frappe ont chacun un environnement unique partagé volontairement. Utiliser des données de test dans Frappe et des destinataires de test. La sandbox fournisseur simule un transporteur sur le même domaine. Aucune API de transporteur réel n’est raccordée.

Le mode konektag réutilise la création du checkout marchand de POST /api/pay/payments et son URL sur PUBLIC_SITE_URL. Le Web redirige vers checkoutUrl sans choisir le moyen de paiement. La disponibilité de cette page hébergée reste à vérifier. Cette intégration ne prouve aucun crédit Link Pay réseau. Les URL de retour pointent vers Mes voyages sur le Web Dev.

## Configuration

- API et Web partagent BUS_SANDBOX_WEBHOOK_SECRET (secret aléatoire de 32 octets minimum). WEB_ORIGIN vaut https://dev.konektag.eu.
- Définir côté API BUS_SANDBOX_MODE (supplier ou konektag), BUS_SANDBOX_COMMERCIAL (commission, free_price ou suggested_price), les paramètres du réseau ci-dessous. Le taux est arrondi au XAF le plus proche. La configuration ne modifie aucune commande déjà créée.
- Monter le même volume SQLite local /app/bus-sandbox dans les processus API et workers sur le même hôte. Lancer les deux commandes avec le runtime TypeScript du dépôt et BUS_SANDBOX_ENABLED=1. Exemple avec tsx installé dans le projet.
- Le rôle booking reprend la destination enregistrée sur la commande. L’API utilise routeKonektagFlow et konektagFrappeSite comme les abonnements. Le profil fournit le pays du compte, l’invité indique sa résidence. Une règle de payment_country_mappings et MARKETPLACE_TRANSACTION_MERCHANTS déterminent le site. Aucun repli sur ERPNEXT_URL. Les anciennes commandes dépourvues de route nécessitent un rapprochement avant envoi.
- Pour chaque clé de site, le préfixe MARKETPLACE_FRAPPE_<SITE>_ fournit URL, API_KEY, API_SECRET, LEGAL_ENTITY, REGULATORY_PROFILE et SANDBOX_MERCHANT (profil de paiement de test du réseau). Aucun secret dans la commande. La projection de test utilise les documents ERPNext natifs. BUS_SANDBOX_FRAPPE_WRITES=1 active les écritures après contrôle de BUS_SANDBOX_COMPANY. Le rôle confirmation utilise le service Resend existant. Configurer RESEND_API_KEY et RESEND_FROM uniquement avec les paramètres de test. Restreindre les essais aux boîtes autorisées. BUS_SANDBOX_DELAY_MS permet de retarder l’émission dans les processus de réservation.

```sh
node --import tsx src/infrastructure/scripts/booking-worker.ts booking
node --import tsx src/infrastructure/scripts/booking-worker.ts confirmation
```

## Contrat et reprise

POST /api/public/bus/orders conserve le corps initial. La réponse contient la commande avec billets ou un état awaiting_payment avec checkoutUrl ou paid_pending_confirmation. Reposter orderReference sous la même identité pour lire et reprendre. Le simulateur signe le reçu côté serveur. Le retour navigateur ne transmet aucun statut de paiement. La lecture Konektag contrôle le marchand, la transaction, la devise et le montant hors frais du checkout. Le mode, les conditions commerciales et les références sont persistés par commande.

Le transporteur doit utiliser l’identifiant de commande comme clé d’émission. L’enregistrement du dossier et de la notification partage une transaction. Le rôle confirmation traite les lignes en attente après commit. POST /api/public/bus/retry relance une tentative échouée sous la même identité. La clé Resend est stable. L’accès invité utilise le fragment du lien, celui du compte exige le titulaire. Ne jamais journaliser de lien complet.

## Rapprochement de test

Le registre conserve chaque brut fournisseur à l’émission, le prix client, la devise et les références. Exécuter le [skill de clôture](../.agents/skills/supplier-close/SKILL.md) sur le volume partagé. Les pièces de test sont une facture brouillon ou une Note privée. Une Note de simulation consigne le justificatif du règlement ou du reversement. Elle ne comptabilise aucun mouvement bancaire.

## Décisions en attente

Le circuit des abonnements appelle networkLinkService.create pour le bénéficiaire du site. Dans src/application/link-pay/network-link-service.ts, pay exige un utilisateur, un KYC validé et un solde de Points K à réserver puis consommer. Aucun mode invité sans débit ni origine bus dédiée vérifiés. Il faut définir le paiement invité sandbox, la corrélation originKey avec la commande et vérifier le bénéficiaire crédité avant branchement. Le KYC personnel ne couvre pas ce cas.

Le routeur des abonnements peut sélectionner EUROPE pour une résidence FR. Une vente XAF sur un contrat congolais reste en attente de décision sur le site comptable. Le worker isole ces projections et la clôture refuse ces lignes. Aucun repli automatique sur CONGO.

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
