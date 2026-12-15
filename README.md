# MKM FINANCE — MVP 1.0

Plateforme de **demandes** de dépôts, recharges (Wise, Meru, brokers), transferts et retraits (banque, crypto),
avec suivi jusqu'à la confirmation réelle, panneau Super Admin et délai cible de 12 h.

- **Frontend** : HTML / CSS / JavaScript natifs (aucun build).
- **Backend** : Supabase (Auth, PostgreSQL + RLS, Storage, Realtime, pg_cron, 1 Edge Function).
- **Pas de solde interne** : le système suit des demandes et des mouvements confirmés (pas de faux solde).

> **Pour démarrer : suivre [GUIDE_DEMARRAGE.md](GUIDE_DEMARRAGE.md) étape par étape.**

## Arborescence

```
index.html            Landing page
login.html            Connexion, inscription, mot de passe oublié / nouveau mot de passe
dashboard.html        Tableau de bord client (résumé, alertes, dernières opérations)
new.html              Nouvelle opération (aperçu des frais calculé par le serveur)
history.html          Historique + filtres
transaction.html      Détail, chronologie, justificatifs (+ panneau de traitement pour l'Admin)
account.html          Mon compte (icône personne) : infos, mot de passe, statistiques
admin.html            Super Admin : tableau de bord, transactions, utilisateurs, services, frais, paramètres
conditions.html       Conditions d'utilisation (modèle à faire valider)
confidentialite.html  Politique de confidentialité (modèle à faire valider)
404.html, robots.txt  Page introuvable, exclusion des pages privées des moteurs de recherche
assets/               style.css, core.js (partagé), admin.js, favicon.svg, config.example.js (modèle de config.js)
netlify.toml, .github/ Publication Netlify / GitHub Pages (config.js généré depuis des variables secrètes)
supabase/migrations/  1. tables + données initiales  2. logique métier  3. sécurité (RLS, stockage, cron)
supabase/functions/process-provider-webhook/   Réception sécurisée des webhooks fournisseurs
supabase/tests/mkm_tests.sql                   22 tests (RLS, frais, minimum, statuts, webhooks, délai)
supabase/tests/verify_install.sql              Contrôle de l'installation (RLS, droits, bucket, cron...)
supabase/templates/                            Emails d'authentification en français
supabase/requetes_utiles.sql                   Requêtes d'administration courantes
supabase/config.toml                           Configuration minimale de la CLI Supabase
tools/send_test_webhook.py                     Envoi d'un webhook de test signé
tools/build-config.sh                          Génère assets/config.js à la publication
_headers, vercel.json                          En-têtes de sécurité (Netlify / Cloudflare Pages / Vercel)
GUIDE_DEMARRAGE.md                             Toutes les étapes restantes, dans l'ordre
```

## Installation

### 1. Base de données
**Option A — sans outil (le plus simple)** : Supabase > SQL Editor, exécuter dans l'ordre :
`20261211000100_tables.sql`, `20261211000200_functions.sql`, `20261211000300_security.sql`.

**Option B — Supabase CLI** :
```bash
supabase init            # garde le dossier supabase/migrations existant
supabase link --project-ref <ref-du-projet>
supabase db push
```

Si le message « pg_cron indisponible » apparaît : Database > Extensions > activer **pg_cron**, puis relancer le dernier bloc
de `20261211000300_security.sql`.

### 2. Tests
Coller `supabase/tests/mkm_tests.sql` dans le SQL Editor et exécuter. Chaque test affiche `OK …`,
la fin affiche `TOUS LES TESTS SONT PASSÉS`. Tout est annulé (ROLLBACK) : aucune donnée de test ne reste.

### 3. Frontend
1. En local : copier `assets/config.example.js` en `assets/config.js` (ignoré par Git) et y mettre `Project URL`
   et la clé **anon public**. En ligne, ce fichier est généré par `tools/build-config.sh` depuis les variables
   `SUPABASE_URL` / `SUPABASE_ANON_KEY` (Netlify ou secrets GitHub) : la clé n'est jamais dans le dépôt.
2. Authentication > URL Configuration : mettre l'URL du site dans *Site URL* et *Redirect URLs*
   (nécessaire pour la confirmation d'email et la réinitialisation du mot de passe).
3. Lancer en local : extension VS Code **Live Server** (clic droit sur `index.html` > Open with Live Server),
   ou `python -m http.server 8000` dans ce dossier → http://localhost:8000,
   ou déployer le dossier tel quel (Netlify, Vercel, GitHub Pages, Cloudflare Pages).

### 4. Premier Super Admin
Créer son compte depuis le site, puis dans le SQL Editor :
```sql
select public.promote_super_admin('ton-email@exemple.com');
```
Cette fonction n'est pas accessible depuis le site. Aucun compte admin n'est codé en dur.

### 5. Webhooks (optionnel au départ)
```bash
supabase secrets set MKM_WEBHOOK_SECRET=<longue-valeur-aléatoire>
supabase functions deploy process-provider-webhook --no-verify-jwt
python tools/send_test_webhook.py https://<ref>.supabase.co/functions/v1/process-provider-webhook <secret> MKM-XXXXXX-XXXXXX COMPLETED evt-001
```
Renvoyer la même commande répond `duplicate` : un événement n'est jamais appliqué deux fois.

## Règles appliquées côté serveur
| Règle | Où |
|---|---|
| Minimum 10 USD ou équivalent (configurable, + min/max par service) | `calculate_fees` |
| Frais MKM configurables ; **0 frais pour le Super Admin** ; frais externes distincts | `calculate_fees` |
| Coût externe absorbé pour le Super Admin → enregistré (`external_fee_absorbed`) | option dans Paramètres |
| Double soumission bloquée (clé unique par formulaire) | `create_transaction` |
| Statuts : PENDING → UNDER_REVIEW → PROCESSING → COMPLETED (+ REJECTED, FAILED, CANCELLED, EXPIRED) | `_transition` |
| COMPLETED exige une référence externe ou une preuve de confirmation | `_transition` |
| Refus / échec / expiration exigent un motif | `_transition` |
| Délai 12 h : alertes uniquement, jamais de changement de statut automatique | `check_transaction_deadlines` (cron 10 min) |
| Webhooks signés (HMAC) et traités une seule fois | Edge Function + `provider_events` unique |
| Le client ne voit que ses données, ne modifie ni statut, ni frais, ni rôle | RLS + droits par colonne |
| Toute action Admin et toute modification de configuration journalisées | `transaction_logs` |
| Preuves en bucket privé, liens temporaires (2 min) | Storage + policies |

## Ce qui reste à fournir (informations externes)
- **Wise / Meru / brokers** : accès API officiel, conditions commerciales, pays autorisés. En attendant, tout est en **mode manuel**.
  Un vérificateur de webhook par fournisseur s'ajoute dans `process-provider-webhook/index.ts` d'après sa documentation officielle.
- **Comptes de réception** (banque, Wise, adresses crypto testnet MKM) : à saisir dans Admin > Services > Moyens de dépôt.
- **Contrats de tokens testnet** (USDT, USDC) : à renseigner depuis les sources officielles (laissés vides volontairement).
- **Taux de change** : les valeurs initiales sont des exemples — les mettre à jour dans Paramètres.
- **Notifications email / WhatsApp** : choisir un fournisseur (ex. Resend, Twilio). Aujourd'hui : notifications en direct dans l'application (Realtime).
- **Production crypto** : gestionnaire de clés et service de signature externes + audit de sécurité. Aucune clé privée dans ce projet.
- **Cadre légal** : conservation des fonds par un partenaire agréé ; vérifier les autorisations (BRH en Haïti et pays des clients).
