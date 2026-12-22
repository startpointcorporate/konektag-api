# Recherche de billets de bus

La façade publique dédiée est `GET /api/public/bus/search`. Son contrat exact est publié dans
[`openapi.yaml`](openapi.yaml). Elle reçoit `origin`, `destination`, `date` et `travelers` et renvoie
un prix total pour tout le groupe. Les départs dont `availableSeats` est inférieur au nombre de
voyageurs sont exclus avant la réponse.

## Fournisseur de démonstration

L’API centrale renvoie HTTP 503 avec `BUS_SEARCH_UNAVAILABLE` et `demo: false` tant qu’aucun transporteur réel n’est connecté. Aucun paramètre de requête ne peut y activer la simulation.
La prévisualisation Dev et les tests injectent explicitement le fournisseur de démonstration à la création du gestionnaire.

Les données simulées sont identifiables par `demo: true`, les références `DEMO-*` et le suffixe
`(démo)` des transporteurs. Elles couvrent Pointe-Noire ↔ Brazzaville avec Équateur Express et
Fleuve Voyages. Pour trois voyageurs, deux départs sont renvoyés et le départ limité à deux places
est exclu.

Les scénarios reproductibles utilisent le paramètre facultatif `scenario`, réservé à Dev/test :

- `success` (défaut) : offres complètes des deux transporteurs ;
- `empty` : réponse vide ;
- `partial` : offres sans détails d'embarquement/arrivée et avertissement explicite ;
- `unavailable` : réponse HTTP `503 BUS_SEARCH_UNAVAILABLE`.

Les futures intégrations remplacent le fournisseur simulé par un adaptateur implémentant
`BusSearchProvider`. Chaque adaptateur appelle directement l'API dédiée de son transporteur ; la
façade conserve la validation, le filtrage de disponibilité et le calcul du prix du groupe.
