# MKM FINANCE — Guide de démarrage (à suivre dans l'ordre)

Tout le code est prêt. Ce guide liste **chaque étape qui dépend de tes comptes** (Supabase, GitHub, hébergeur).
Coche au fur et à mesure. Durée estimée : 1 h à 1 h 30 pour un site en ligne avec des opérations de test.

## ✅ Déjà fait sur le projet Supabase « Trading-Robot » (réf. `gazmswhcixfxynamubqy`) — 15/12/2026
- Étape 1 : projet créé (par toi).
- Étape 2 : 3 migrations installées ; `verify_install.sql` tout vert (sauf Super Admin, normal) ;
  les 22 tests passés sur la vraie base puis annulés ; pg_cron actif (vérification des délais toutes les 10 min).
- Étape 3 (partiel) : confirmation d'email activée, mot de passe 8 caractères minimum avec lettres + chiffres,
  *Site URL* `http://127.0.0.1:5500` et *Redirect URLs* locales (Live Server, port 8000).
  **Reste** : les modèles d'email en français ne peuvent être enregistrés qu'après avoir configuré un **SMTP personnalisé**
  (limitation du plan gratuit). Une fois le SMTP branché, coller les 3 modèles de `supabase/templates/`.
- Étape 4 : `assets/config.js` rempli avec l'URL du projet et la clé publique *anon*.
- Étape 8 : fonction `process-provider-webhook` déployée ; secret `MKM_WEBHOOK_SECRET` défini dans Supabase et
  copié dans le fichier local `.env` (ignoré par Git). Testée de bout en bout : mauvaise signature → 401,
  bonne signature → `processed`, même événement renvoyé → `duplicate`. Données de test supprimées.
- Security Advisor : seul avertissement réel corrigé (`currency_decimals`). Les autres sont voulus : ce sont les
  fonctions que le site appelle, chacune vérifie l'identité et le rôle (prouvé par les tests).

- Étape 5 : compte Super Admin `markenleysaintvilsaint35@gmail.com` confirmé et promu (15/12/2026).
- Étape 9 : site publié sur **https://matias-png509.github.io/Trading-Robot-True/** (GitHub Pages, dépôt
  `Matias-png509/Trading-Robot-True`). Clé Supabase dans les variables du dépôt, jamais dans le code.
  *Site URL* et *Redirect URLs* Supabase réglées sur cette adresse (+ adresses locales conservées).
- Sécurité : `.env` retiré de GitHub (historique réécrit) ; secret `MKM_WEBHOOK_SECRET` régénéré, l'ancien est refusé.

**Prochaine étape pour toi : l'étape 6** (taux réels, frais, moyens de dépôt dans Administration).

---

## Étape 0 — Prérequis
- [ ] Compte **Supabase** : https://supabase.com (gratuit pour commencer).
- [ ] Compte **GitHub** (dépôt privé) et compte **Netlify** ou **Cloudflare Pages** (hébergement gratuit).
- [ ] Un gestionnaire de mots de passe pour ranger : mot de passe de la base, clés, secret webhook.
- [ ] Facultatif (uniquement pour les webhooks / déploiement en ligne de commande) — **Supabase CLI** :
  ```powershell
  # avec Scoop (https://scoop.sh)
  scoop bucket add supabase https://github.com/supabase/scoop-bucket.git
  scoop install supabase
  ```
- [ ] Facultatif : extension VS Code **Live Server** pour tester le site en local.

## Étape 1 — Créer le projet Supabase
- [ ] *New project* : nom `mkm-finance`, région la plus proche d'Haïti (ex. **East US**).
- [ ] Mot de passe de base de données **fort**, rangé dans le gestionnaire de mots de passe.
- [ ] Activer la double authentification (MFA) sur ton compte Supabase (*Account > Security*).

## Étape 2 — Installer la base de données
Dans **SQL Editor**, ouvrir chaque fichier, tout coller, cliquer *Run*, **dans cet ordre** :
- [ ] `supabase/migrations/20261211000100_tables.sql`
- [ ] `supabase/migrations/20261211000200_functions.sql`
- [ ] `supabase/migrations/20261211000300_security.sql`
  - Si un message « pg_cron indisponible » apparaît : *Database > Extensions* → activer **pg_cron**, puis exécuter la requête n° 9 de `supabase/requetes_utiles.sql`.
- [ ] `supabase/tests/verify_install.sql` → toutes les lignes doivent être `ok = true`
  (sauf « Au moins un Super Admin », normal à ce stade).
- [ ] `supabase/tests/mkm_tests.sql` → doit finir par `=== TOUS LES TESTS SONT PASSÉS ===` (onglet *Messages / Notices*).
  En cas d'« ÉCHEC n », copier le message complet et me l'envoyer.

## Étape 3 — Réglages d'authentification (tableau de bord Supabase)
- [ ] *Authentication > Sign In / Providers > Email* : activé, **Confirm email = ON**.
- [ ] *Authentication > Sign In / Providers* (ou *Policies / Passwords*) : longueur minimale **8**, exiger lettres + chiffres.
- [ ] *Authentication > URL Configuration* :
  - *Site URL* : l'adresse du site (en local : `http://127.0.0.1:5500` avec Live Server ; à remplacer à l'étape 9).
  - *Redirect URLs* : ajouter `http://127.0.0.1:5500/**`, `http://localhost:8000/**` et plus tard l'URL de production suivie de `/**`.
- [ ] *Authentication > Email Templates* : remplacer les modèles par ceux du dossier `supabase/templates/` :
  | Modèle Supabase | Fichier | Sujet |
  |---|---|---|
  | Confirm signup | `confirmation.html` | Confirmez votre compte MKM FINANCE |
  | Reset Password | `recovery.html` | Réinitialisation de votre mot de passe MKM FINANCE |
  | Change Email Address | `email_change.html` | Confirmez votre nouvelle adresse email MKM FINANCE |
- [ ] **SMTP personnalisé** (*Authentication > Emails > SMTP Settings*) : l'envoi d'emails intégré à Supabase est très limité
  (quelques emails par heure, réservé aux tests). Avant d'ouvrir aux clients, brancher un fournisseur (Resend, Brevo, Mailgun...)
  avec une adresse du type `no-reply@ton-domaine`.

## Étape 4 — Brancher le site sur Supabase
- [ ] *Project Settings > API Keys* : copier **Project URL** et la clé **anon / publishable** (jamais la clé `service_role` / `secret`).
- [ ] **En local** : copier `assets/config.example.js` en `assets/config.js` et y coller ces valeurs
  (ce fichier est ignoré par Git). **En ligne** : voir l'étape 9 (variables `SUPABASE_URL` / `SUPABASE_ANON_KEY`).
  ```js
  const MKM_CONFIG = { url: 'https://xxxx.supabase.co', anonKey: 'eyJ... ou sb_publishable_...' };
  ```
- [ ] Ouvrir le site en local (Live Server sur `index.html`) → la page d'accueil s'affiche.

## Étape 5 — Ton compte Super Admin
- [ ] Sur le site : *Créer un compte* avec ton email → confirmer l'email reçu.
- [ ] SQL Editor : `select public.promote_super_admin('ton-email@exemple.com');`
- [ ] Se reconnecter → redirection vers **Administration**.
- [ ] Relancer `verify_install.sql` → tout doit être `true`.
- [ ] **Phase « toi d'abord »** : tant que la plateforme n'est pas ouverte aux clients, désactiver
  *Authentication > Sign In / Providers > Allow new users to sign up*. Le réactiver le jour de l'ouverture.

## Étape 6 — Configurer la plateforme (Administration)
- [ ] **Paramètres** : mettre les **vrais taux** (HTG pour 1 USD, EUR, USDT, USDC, BTC, ETH) — les valeurs actuelles sont des exemples.
- [ ] **Paramètres** : vérifier minimum (10 USD), délai (12 h), alerte (120 min), option « MKM prend en charge les frais externes du Super Admin ».
- [ ] **Frais** : ajuster la règle globale (2 % par défaut) et ajouter des règles par service / opération si besoin,
  avec les **frais externes connus** (ex. frais réseau USDT TRC20).
- [ ] **Services** : désactiver ceux que tu n'utilises pas encore ; vérifier devises et opérations de chacun.
- [ ] **Services > Moyens de dépôt** : pour chaque service où un client dépose, saisir les **instructions réelles**
  (compte bancaire de réception, email Wise de réception, adresse crypto **testnet** MKM...). Jamais de mot de passe ni de clé privée.
- [ ] **Services > Réseaux crypto** : laisser en **Testnet**. Renseigner les adresses de contrat USDT/USDC testnet uniquement
  depuis la documentation officielle des émetteurs / explorateurs.

## Étape 7 — Essai complet avec des opérations de test
- [ ] Créer un 2e compte (autre email) = « client test » (réactiver temporairement les inscriptions si désactivées).
- [ ] Client test : un **dépôt** avec preuve, une **recharge Wise**, un **retrait USDT TRC20** (adresse testnet), une demande sous 10 USD (doit être refusée).
- [ ] Vérifier le récapitulatif (frais MKM, frais externes, net, délai) et la référence `MKM-...`.
- [ ] Toi (Admin) : ouvrir chaque demande → *Mettre en vérification* → *Mettre en traitement* → *Terminer* avec une référence externe
  (vérifier que « Terminer » sans référence ni preuve est refusé) ; refuser une autre demande avec motif.
- [ ] Côté client test : le statut change **en direct**, la chronologie et les justificatifs sont visibles.
- [ ] Toi : créer une demande pour toi-même → **0 frais MKM**.
- [ ] Client test : essayer d'ouvrir `admin.html` → redirigé vers son tableau de bord.
- [ ] Délai : requête n° 4 de `requetes_utiles.sql` ; une demande de plus de 12 h apparaît « Délai dépassé » sans changer de statut.

## Étape 8 — Webhooks (facultatif tant qu'aucune API fournisseur n'est active)
- [ ] Générer un secret (PowerShell) :
  ```powershell
  $b = New-Object byte[] 32; (New-Object Security.Cryptography.RNGCryptoServiceProvider).GetBytes($b); ($b | ForEach-Object { $_.ToString('x2') }) -join ''
  ```
- [ ] Le ranger dans le gestionnaire de mots de passe, puis :
  ```powershell
  cd "C:\Users\user\OneDrive\Documents\Trading robot"
  supabase login
  supabase link --project-ref <ref-du-projet>
  supabase secrets set MKM_WEBHOOK_SECRET=<secret>
  supabase functions deploy process-provider-webhook --no-verify-jwt
  ```
- [ ] Tester (Python requis) sur une demande « En traitement » :
  `python tools/send_test_webhook.py https://<ref>.supabase.co/functions/v1/process-provider-webhook <secret> MKM-XXXXXX-XXXXXX COMPLETED evt-001`
  → `processed`. Relancer la même commande → `duplicate`.

## Étape 9 — Versionnement et mise en ligne
Dépôt : `Matias-png509/Trading-Robot-True` ; dossier local : `Documents\Trading-Robot-True`.

**Toujours envoyer avec Git** (`git add -A`, `git commit`, `git push`), **jamais par l'upload du site GitHub** :
l'upload oublie les dossiers (`assets/`, `supabase/`...) et ignore `.gitignore` (il avait envoyé `.env`).

**La clé Supabase n'est pas dans le dépôt** : `assets/config.js` est ignoré par Git et généré à la publication
par `tools/build-config.sh` à partir de deux variables secrètes. Valeurs : *Supabase > Project Settings > API Keys*.
| Variable | Valeur |
|---|---|
| `SUPABASE_URL` | `https://gazmswhcixfxynamubqy.supabase.co` |
| `SUPABASE_ANON_KEY` | clé **anon / publishable** (jamais `service_role` / `secret` : le script la refuse) |

### Option A — Netlify (recommandée, le dépôt peut rester privé)
- [ ] netlify.com → *Sign up with GitHub* → *Add new project* → *Import an existing project* → GitHub → `Trading-Robot-True`.
- [ ] Les réglages de build sont lus dans `netlify.toml` : ne rien changer.
- [ ] *Project configuration > Environment variables* : ajouter `SUPABASE_URL` et `SUPABASE_ANON_KEY`, puis *Deploys > Trigger deploy*.
- [ ] *Change project name* → ex. `mkm-finance` → `https://mkm-finance.netlify.app`. Les en-têtes de sécurité (`_headers`) sont appliqués.

### Option B — GitHub Pages (le dépôt doit être **public** sur le plan gratuit)
- [ ] *Settings > General > Change visibility* → Public (aucun secret dans le dépôt).
- [ ] *Settings > Secrets and variables > Actions* : `SUPABASE_URL` et `SUPABASE_ANON_KEY` en *secrets* ou en *variables* (onglet Variables).
- [ ] *Settings > Pages > Source* : **GitHub Actions**. Chaque envoi sur `main` publie le site (onglet *Actions*).
- [ ] Adresse : `https://matias-png509.github.io/Trading-Robot-True/`.

### Dans les deux cas
- [ ] *Supabase > Authentication > URL Configuration* : mettre l'adresse du site dans *Site URL*, et `<adresse>/**` dans *Redirect URLs*.
- [ ] Tester connexion, inscription, mot de passe oublié **sur l'adresse en ligne**.
- [ ] Domaine personnalisé (facultatif) : HTTPS automatique sur ces hébergeurs.

## Étape 10 — Avant d'ouvrir aux clients
- [ ] Supabase *Advisors > Security Advisor* et *Performance Advisor* : traiter les avertissements.
- [ ] SMTP personnalisé actif (étape 3) et emails testés.
- [ ] Sauvegardes : plan payant Supabase recommandé (sauvegardes quotidiennes / PITR) dès qu'il y a de vraies demandes.
- [ ] Pages **Conditions d'utilisation** et **Politique de confidentialité** (rédaction juridique à faire valider).
- [ ] Cadre légal : partenaire agréé pour les fonds fiat, autorisations (BRH en Haïti et pays des clients),
  conditions d'utilisation de Wise / Meru / brokers.
- [ ] Décider du **KYC** (demandé au départ, absent du cahier final) — à ajouter avant les clients externes si nécessaire.
- [ ] Réactiver les inscriptions (*Allow new users to sign up*).

## Plus tard (hors MVP)
- Intégrations API officielles (Wise, Meru, brokers) une par une, après accès et vérification de la documentation.
- Notifications email / WhatsApp (choisir un fournisseur).
- Crypto en production : gestionnaire de clés + service de signature externe + audit de sécurité. Jamais de clé privée dans ce projet.

## En cas de problème
| Symptôme | Cause probable |
|---|---|
| Page blanche / « supabase is not defined » | Pas d'accès à cdn.jsdelivr.net, ou `config.js` mal rempli |
| « Invalid API key » | Mauvaise clé dans `config.js` (prendre anon / publishable) |
| Lien de confirmation vers une mauvaise adresse | *Site URL* / *Redirect URLs* (étape 3) |
| « Taux de change indisponible pour X » | Ajouter le taux de X dans Administration > Paramètres |
| Aucun service dans « Nouvelle opération » | Services inactifs ou sans opération cochée |
| Pas d'alertes de délai dans le journal | pg_cron non activé (étape 2) |

## Exécution automatique des opérations (préparée le 20/12/2026)
Dès qu'une opération est envoyée, le site appelle la fonction `execute-transaction`, qui l'exécute via l'API
du fournisseur. Si l'API n'est pas encore configurée ou échoue, l'opération reste **En attente** et bascule en
traitement manuel (rien n'est simulé). Les dépôts ne s'exécutent pas : ils sont crédités à réception des fonds.

**Installé le 20/12/2026** (migration 4 + fonction `execute-transaction`, testés de bout en bout). Pour une réinstallation :
- [ ] Supabase > SQL Editor : exécuter `supabase/migrations/20261220000100_auto_execution.sql`.
- [ ] Déployer la fonction (Supabase CLI) :
  `supabase functions deploy execute-transaction --project-ref gazmswhcixfxynamubqy`
  (ou me donner un nouveau jeton temporaire, que tu révoques ensuite).

**Brancher un fournisseur** = définir ses secrets (*Edge Functions > Secrets*) puis finaliser son adaptateur
dans `supabase/functions/execute-transaction/index.ts` d'après sa documentation officielle :
| Fournisseur | Secrets |
|---|---|
| Wise | `WISE_API_TOKEN`, `WISE_PROFILE_ID` (compte Wise Business + accès API) |
| Meru | `MERU_API_KEY` |
| Broker | `BROKER_<SLUG>_API_KEY` (ex. `BROKER_BROKER_API_KEY`) |
| Retraits crypto | `CRYPTO_SIGNER_URL`, `CRYPTO_SIGNER_TOKEN` (service de signature externe : aucune clé privée dans Supabase) |

Désactiver toute exécution automatique : *Administration > Paramètres* ou `admin_settings.auto_execution_enabled = false`.

## Tranzak — dépôts MonCash / NatCash (déployé le 26/12/2026)
- Callback URL (webhook) : `https://gazmswhcixfxynamubqy.supabase.co/functions/v1/process-provider-webhook?provider=tranzak`
- Return URL : `https://matias-png509.github.io/Trading-Robot-True/paiement-reussi.html`
- Cancel URL (si le tableau de bord Tranzak propose ce champ) : `https://matias-png509.github.io/Trading-Robot-True/paiement-annule.html`
- Domaine : `matias-png509.github.io`
- [ ] Supabase > Edge Functions > Secrets : `TRANZAK_API_KEY` (tk_test_…) et `TRANZAK_WEBHOOK_SECRET` (whsec_…).
      Optionnel : `TRANZAK_BASE_URL` si `https://tranzak.co` ne répond pas (la doc cite aussi `https://api.tranzak.co`).
- Une redirection vers la page de retour ne confirme jamais un paiement : seul le webhook signé (ou la vérification API) le fait.
