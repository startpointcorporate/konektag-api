# Essai SaaS et accès au site

Le catalogue affiche les forfaits mensuels fixes du réseau qui dessert le pays. La durée prévisionnelle reprend la règle installée sur les trois réseaux, de J à J+9 inclus. Frappe fixe les dates effectives.

## Parcours

1. Le client choisit un sous-domaine de erp.konektag.eu. L’API vérifie le pays, le courriel, le forfait, le nom et les demandes concurrentes. Elle retrouve ou crée le Customer et son adresse sur le réseau de résidence. La réponse 202 confirme uniquement l’enregistrement de la demande.
2. Le traitement serveur contrôle le rattachement au compte, le réseau, le forfait et l’alias. Seul l’opérateur habilité vérifie la disponibilité du domaine dans Frappe, l’associe au Customer et relit le résultat. Un domaine différent ou un refus de permission bloque la suite.
3. Le compte d’intégration crée le premier abonnement Trial si nécessaire. Après relecture du droit actif, il envoie la demande IT et en conserve la référence. Une reprise retrouve le contrat et le ticket existants. Un historique tronqué sans correspondance empêche une nouvelle demande.
4. Le script IT existant provisionne le site. Mon compte affiche son accès quand le ticket concordant est résolu ou fermé et que le droit est actif. Le lien /login ne transmet aucun identifiant. Le paiement initial reste disponible après expiration de l’essai sur un site prêt.

## Mise en service

Appliquer la migration PostgreSQL API 245. Aucun changement de code, de rôle ou de schéma Frappe. Aucune modification du provisionneur IT.

Le lanceur s’exécute sous le compte opérateur existant sur la même machine que les files IT. Il lance le traitement Node de la version API active dans son conteneur. L’API utilise son intégration habituelle. Seul le lanceur peut exécuter le script Bench fixe dans le conteneur Gunicorn. Les paramètres du domaine transitent en JSON sur l’entrée standard. Le code Bench est lu sur la machine opérateur. Aucun secret Administrator ni accès Kubernetes supplémentaire dans l’API.

1. Installer les deux fichiers Python `scripts/bench/saas_trial_{queue,domain}.py` de la version revue dans `/home/deploy/saas-trial-automation` et les unités `konektag-saas-trial@.service` et `konektag-saas-trial@.timer` dans le répertoire systemd de l’hôte opérateur. Réserver leur modification à l’exploitation.
2. Après mise en service de la version correspondante de l’API, recharger systemd et activer uniquement le timer du réseau retenu. Exemple pour le Congo, `konektag-saas-trial@KONEKTAG_CG.timer`. Les autres identifiants acceptés sont EUROPE et LIBAN.
3. Vérifier la première exécution et le journal de l’unité. Une demande IT validée sur un réseau réel peut déclencher une publication Marketplace publique. Faire la recette privée en transaction annulée avant cette étape.

Après validation sur des données fictives, renseigner SAAS_TRIAL_NETWORKS dans l’API avec les clés autorisées séparées par une virgule. Par défaut, le POST répond 503 avant toute écriture. Le traitement prend au plus vingt demandes par exécution, avec cinq tentatives espacées d’au moins deux minutes. En cas d’échec persistant, Mon compte signale le blocage. Vérifier la cause, le domaine, le contrat et le ticket avant toute relance opérateur.
