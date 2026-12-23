---
name: supplier-close
description: Préparer et rejouer les clôtures fournisseur de la billetterie sandbox, vérifier les pièces Frappe et tracer les règlements de test pour KON-173.
---

# Clôture de test

Utiliser le conteneur API et son volume /app/bus-sandbox. Vérifier BUS_SANDBOX_ENABLED=1, la société BUS_SANDBOX_COMPANY et les droits de test avant d’activer BUS_SANDBOX_FRAPPE_WRITES=1. Contrôler que le routeur des abonnements pour CG vise CONGO, société konektag congo, XAF. Utiliser le pays du transporteur et vérifier le signataire du contrat. Inclure les achats des résidents français rattachés au même contrat. Utiliser uniquement des références de test sans données personnelles.

Définir BUS_CLOSE_INPUT comme objet JSON pour chaque exécution. Lancer une opération à la fois avec la commande suivante en remplaçant ROLE.

```sh
node --import tsx src/infrastructure/scripts/booking-worker.ts ROLE
```

1. Pour open-lead utiliser les conditions convenues du mois. Exemple fictif pour 10 % du brut fournisseur, fin exclusive en heure locale.
```json
{"period":{"provider":"sandbox","commercial":"commission","site":"CONGO","company":"konektag congo","currency":"XAF","start":"2026-11-01","end":"2026-12-01"},"terms":{"bps":1000,"basis":"supplier"}}
```
Vérifier le Client unique et le Lead mensuel. Utiliser customer comme base si le contrat porte sur les montants client. Pour free_price et suggested_price omettre cette étape et retenir la période contractuelle.
2. Rapprocher les ventes émises du registre sale_register avec les références fournisseur et les Notes de vente. Avant clôture, appliquer chaque ajustement validé avec adjust et un objet comportant reference, sale, line, kind (cancellation, refund ou correction), supplierDelta et customerDelta en XAF signés. Réutiliser la même référence en cas de reprise.
3. Une fois la période terminée, exécuter close avec period sans terms. Vérifier chaque billet, les ajustements et le total de la facture brouillon Service d’intermédiation ou du relevé privé. Relancer avec le même objet et comparer key et document. En cas de conflit, suspendre et rapprocher les écarts sans effacer le registre.
4. Après vérification d’un règlement de test, utiliser payment avec key et proof contenant reference préfixée TEST-, amount, currency et evidence (identifiant du justificatif). Vérifier la Note privée. Hors commission, seuls les bruts ajustés encaissés par Konektag sont à reverser. Aucun ordre bancaire ni validation de facture.
