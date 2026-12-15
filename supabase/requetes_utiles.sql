-- =====================================================================
-- MKM FINANCE — requêtes utiles pour le propriétaire (SQL Editor)
-- Exécuter UNE requête à la fois (sélectionner puis Run).
-- =====================================================================

-- 1. Devenir Super Admin (après avoir créé son compte sur le site)
select public.promote_super_admin('ton-email@exemple.com');

-- 2. Voir les comptes et leurs rôles
select email, full_name, role, account_status, created_at from public.profiles order by created_at desc;

-- 3. Mettre à jour les taux (HTG pour 1 unité) — aussi possible dans Admin > Paramètres
update public.admin_settings
   set setting_value = '{"HTG":1,"USD":131,"EUR":152,"USDT":131,"USDC":131,"BTC":12000000,"ETH":420000}'
 where setting_key = 'exchange_rates';

-- 4. Demandes en cours qui ont dépassé le délai
select reference, transaction_type, amount, currency, status, deadline_at
  from public.transactions
 where status in ('PENDING','UNDER_REVIEW','PROCESSING') and deadline_at < now()
 order by deadline_at;

-- 5. Lancer la vérification des échéances à la main
select public.check_transaction_deadlines();

-- 6. État de la tâche planifiée et de ses dernières exécutions
select jobname, schedule, active from cron.job where jobname = 'mkm-check-deadlines';
select status, return_message, start_time from cron.job_run_details order by start_time desc limit 10;

-- 7. Derniers webhooks reçus
select provider, provider_event_id, event_type, processing_status, error, received_at
  from public.provider_events order by received_at desc limit 20;

-- 8. Journal des actions administratives
select created_at, action, description, metadata from public.transaction_logs
 where transaction_id is null order by created_at desc limit 50;

-- 9. Relancer la planification si pg_cron a été activé après la migration
select cron.schedule('mkm-check-deadlines', '*/10 * * * *', 'select public.check_transaction_deadlines()');
