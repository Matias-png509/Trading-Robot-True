-- =====================================================================
-- MKM FINANCE — vérification de l'installation (lecture seule)
-- À exécuter dans le SQL Editor après les 3 migrations.
-- Résultat attendu : toutes les lignes avec ok = true.
-- =====================================================================
with checks(controle, ok, detail) as (
  select 'Tables créées (10)',
         count(*) = 10, string_agg(tablename, ', ')
    from pg_tables where schemaname = 'public' and tablename in
      ('profiles','services','transactions','payment_methods','transaction_proofs','fee_settings',
       'transaction_logs','provider_events','admin_settings','crypto_networks')
  union all
  select 'RLS activé sur toutes les tables',
         bool_and(rowsecurity), string_agg(case when not rowsecurity then tablename end, ', ')
    from pg_tables where schemaname = 'public'
  union all
  select 'Aucun accès anonyme aux tables',
         not exists (select 1 from information_schema.role_table_grants
                     where grantee = 'anon' and table_schema = 'public'), null
  union all
  select 'Client : pas de modification directe des transactions',
         not has_table_privilege('authenticated', 'public.transactions', 'UPDATE')
         and not has_table_privilege('authenticated', 'public.transactions', 'INSERT'), null
  union all
  select 'Client : rôle non modifiable',
         not has_column_privilege('authenticated', 'public.profiles', 'role', 'UPDATE')
         and has_column_privilege('authenticated', 'public.profiles', 'full_name', 'UPDATE'), null
  union all
  select 'Fonctions internes non exposées',
         not has_function_privilege('authenticated', 'public.record_provider_event(text,text,text,boolean,jsonb,text,text,text)', 'EXECUTE')
         and not has_function_privilege('authenticated', 'public.promote_super_admin(text)', 'EXECUTE')
         and not has_function_privilege('anon', 'public.create_transaction(uuid,text,numeric,text,uuid,uuid,text,text,text,text,text,text)', 'EXECUTE'),
         null
  union all
  select 'Bucket "proofs" privé',
         exists (select 1 from storage.buckets where id = 'proofs' and not public), null
  union all
  select 'Realtime sur transactions',
         exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'transactions'), null
  union all
  select 'pg_cron : vérification des échéances planifiée',
         exists (select 1 from pg_extension where extname = 'pg_cron'),
         'Si false : activer pg_cron (Database > Extensions) puis relancer le dernier bloc de la migration 3'
  union all
  select 'Trigger de création de profil',
         exists (select 1 from pg_trigger where tgname = 'on_auth_user_created'), null
  union all
  select 'Paramètres présents (minimum, délai, taux)',
         (select count(*) from public.admin_settings
           where setting_key in ('min_amount_usd','deadline_hours','alert_before_minutes','exchange_rates',
                                 'super_admin_absorbs_external_fees')) = 5, null
  union all
  select 'Au moins un Super Admin',
         exists (select 1 from public.profiles where role = 'super_admin'),
         'Si false : select public.promote_super_admin(''ton-email'');'
)
select * from checks;

-- Tâche planifiée (si pg_cron est actif) :
-- select jobname, schedule, command, active from cron.job where jobname = 'mkm-check-deadlines';
