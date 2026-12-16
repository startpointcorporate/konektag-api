# KON-141 — Corriger les données d’inscription

## Parcours recensés le 15 décembre 2026

Le Web Astro en production (`3d002fb`) et Design (`fb448e8`) partagent `astro-site/src/features/registration/RegistrationDocument.astro`, `client.ts` et le relais public. L’API de départ est `92bbb31`. L’inscription directe du royaume Keycloak est désactivée sur Core.

| Variante | Champs |
|---|---|
| /inscription/ | Prénom, nom, identifiant, courriel, téléphone facultatif, pays légal prérempli FR, mot de passe, code, acceptation. Langue fr. |
| /en/register/ | Mêmes champs. Pays légal initialement vide. Langue en. |
| POST /api/onboarding/register | Mêmes données métier, avec locale, acceptedTerms et deux preuves legalDocuments. Le code est vérifié séparément par send-otp et verify-otp. Les langues admises sont fr, en, ar, pt, es, sw, ha, yo, zh et hi. |

## Contrat du compte authentifié

GET et PUT désignent `/api/auth/me`. PUT est partiel et refuse les autres clés. L’utilisateur est toujours déterminé par la session. Le POST historique `/api/account/update-profile` conserve sa liste de champs et son événement, avec les mêmes contrôles.

| Champ | Lecture | Correction et validation |
|---|---|---|
| Prénom, nom | GET firstName, lastName depuis Keycloak, sinon copie chiffrée | PUT, 1 à 100 caractères après nettoyage. Mise à jour des deux copies. Verrou KYC ci-dessous. |
| Identifiant | GET username | Lecture seule. Contrôle de disponibilité à l’inscription. Aucun renommage. |
| Mot de passe | Jamais retourné | Aucun changement depuis Mon identité. Le parcours de sécurité distinct reste inchangé. |
| Courriel | GET email, emailVerified | PUT requestEmailCode seul. Puis PUT email, emailCode et currentPassword pour confirmer la session. Code à six chiffres, lié au compte et à la nouvelle adresse, valable cinq minutes, cinq essais, renvoi après une minute. L’adresse ne change qu’après vérification. Mise à jour Keycloak, empreinte, copie chiffrée et adresses secondaires qui suivaient l’ancienne adresse. |
| Téléphone | GET phoneNumber depuis la colonne ou le champ phone chiffré de l’inscription | PUT phoneNumber, facultatif, 50 caractères au maximum dans la colonne, null pour effacer. Empreinte et copie chiffrée mises à jour. Tout changement remet phoneVerified à faux. L’inscription ne vérifie pas par SMS. |
| Pays légal | GET legalCountry | GET /api/legal-documents avec country et locale. PUT legalCountry, acceptedTerms vrai et legalDocuments. Nouvelle acceptation, vérification des versions et empreintes, conservation des instantanés serveur sans réécriture des anciens consentements. |
| Langue | GET locale | PUT locale parmi les langues de l’inscription. |
| Code et acceptation | Aucun code ni secret dans GET | Le code est à usage unique. Les preuves historiques ne sont jamais éditables. |
| Autres champs historiques | GET displayName, birthDate, address, city, country, kSendHistoryEmail, paymentOtpEmail | PUT conserve les champs facultatifs et null. Date ISO corrigeable quel que soit le statut KYC. La résidence country reste distincte du pays légal. Une adresse secondaire nouvelle requiert aussi la preuve de contrôle du courriel. |

## Preuve d’identité

Le prénom, le nom et la date de naissance restent corrigeables pendant le traitement, la revue et après validation. Les ordres et décisions KYC existants ne sont ni modifiés ni supprimés : chaque correction effective ajoute dans `audit_logs` un événement `KYC_IDENTITY_CORRECTED` qui contient uniquement les noms de champs modifiés, l’état du compte et les identifiants/statuts des ordres KYC historiques, sans recopier de donnée personnelle. GET conserve les champs de capacité pour compatibilité avec les appelants : `identityEditable` vaut toujours `true`, `identityEditBlockedReason` et `identityLockDetail` valent `null`.

Le renvoi existant exige toujours un dossier refusé. Une correction de profil ne change donc ni l’état du compte ni le statut d’un ordre KYC : une approbation antérieure reste une décision historique explicite, rattachée aux pièces contrôlées à cette date, et l’événement de correction matérialise l’écart ultérieur. Aucun nouveau parcours de revalidation ni aucune suppression implicite d’approbation n’est introduit.

## Écritures

La transaction verrouille le compte et prépare les écritures PostgreSQL avant Keycloak. Une erreur distante provoque une annulation locale. En cas de perte de réponse, le service relit la copie concernée avant compensation. Si la compensation ne peut pas être établie, PROFILE_RECONCILIATION_REQUIRED signale un contrôle opérateur nécessaire. Aucune transaction distribuée n’est supposée.
