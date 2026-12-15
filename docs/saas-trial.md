# Essai SaaS et accès au site

Le catalogue public utilise le réseau du pays et ses forfaits mensuels fixes. La durée affichée reprend la règle installée sur les trois réseaux, du premier jour à J+9 inclus. Toute évolution de cette règle nécessite de revoir la prévision. Les dates effectives viennent de Subscription.

Appliquer la migration API 245 avant la mise en service. Elle conserve le forfait demandé pour le compte et le réseau. Aucune migration Frappe.

Le client choisit un sous-domaine sous erp.konektag.eu. La première demande exige siteAlias. L’API vérifie les noms réservés, les demandes concurrentes et les sites déjà attribués sur ce réseau avant de transmettre l’alias au Customer. La réservation locale ne vaut pas attribution DNS. La reprise refuse tout domaine différent.

Le POST authentifié vérifie le pays et le courriel du compte. Il retrouve ou crée le Customer. Sans domaine associé, la réponse 202 signale une attente. Un opérateur habilité doit associer le domaine selon la procédure existante. Le client reprend ensuite dans Mon compte. Aucun paiement à cette étape.

La reprise relit le contrat avant insertion et vérifie la demande IT du même client, domaine et contrat avant toute création. Une liste tronquée sans correspondance empêche une nouvelle demande. La clôture de la demande et un droit actif permettent d’afficher le lien de connexion standard. Ce lien ne transmet aucun identifiant.

Le paiement initial devient disponible après expiration de l’essai sur un site prêt. Le traitement installé exige une période immédiatement active. Le renouvellement et les options restent séparés. Valider le cycle complet sur des données de test avant promotion.
