# Essai SaaS et accès au site

Le catalogue affiche les forfaits mensuels fixes du réseau qui dessert le pays. La durée prévisionnelle reprend la règle installée sur les trois réseaux, de J à J+9 inclus. Frappe fixe les dates effectives.

## Parcours

1. Le client choisit un sous-domaine de erp.konektag.eu. L’API vérifie le pays, le courriel, le forfait, le nom et les demandes concurrentes. Elle retrouve ou crée le Customer et son adresse sur le réseau de résidence. La réponse 202 confirme uniquement l’enregistrement de la demande.
2. Le traitement serveur contrôle le rattachement au compte, le réseau, le forfait et l’alias. Seul l’opérateur habilité vérifie la disponibilité du domaine dans Frappe, l’associe au Customer et relit le résultat. Un domaine différent ou un refus de permission bloque la suite.
3. Le compte d’intégration crée le premier abonnement Trial si nécessaire. Après relecture du droit actif, il envoie la demande IT et en conserve la référence. Une reprise retrouve le contrat et le ticket existants. Un historique tronqué sans correspondance empêche une nouvelle demande.
4. Le script IT existant provisionne le site. Mon compte affiche son accès quand le ticket concordant est résolu ou fermé et que le droit est actif. Le lien /login ne transmet aucun identifiant. Le paiement initial reste disponible après expiration de l’essai sur un site prêt.

## Mise en service

Appliquer la migration PostgreSQL API 245. Aucun changement de code, de rôle ou de schéma Frappe. Aucune modification du provisionneur IT.

Planifier séparément par réseau `node dist/jobs/saas-trials.mjs`, par exemple toutes les minutes. Le traitement utilise DATABASE_URL, le routage et les identifiants d’intégration habituels du réseau. SAAS_TRIAL_SITE_KEY sélectionne le réseau. Fournir uniquement au traitement isolé SAAS_DOMAIN_OPERATOR_KEY et SAAS_DOMAIN_OPERATOR_SECRET pour une identité déjà autorisée à associer le domaine. Le code installé réserve cette opération native à Administrator. Ne pas exposer ces secrets au serveur HTTP ou au Web. Faire valider leur disponibilité et l’isolation avant activation.

Après validation sur des données fictives, renseigner SAAS_TRIAL_NETWORKS dans l’API avec les clés autorisées séparées par une virgule. Par défaut, le POST répond 503 avant toute écriture. Le traitement prend au plus vingt demandes par exécution, avec cinq tentatives espacées d’au moins deux minutes. En cas d’échec persistant, Mon compte signale le blocage. Vérifier la cause, le domaine, le contrat et le ticket avant toute relance opérateur.
