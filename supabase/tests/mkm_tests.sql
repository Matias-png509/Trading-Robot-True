-- =====================================================================
-- MKM FINANCE — tests des règles financières et de sécurité (RLS)
-- À exécuter dans Supabase > SQL Editor APRÈS les migrations.
-- Tout est annulé à la fin (ROLLBACK) : aucune donnée n'est conservée.
-- Chaque test affiche "OK ..." ; au premier échec, l'exécution s'arrête avec "ÉCHEC ...".
-- =====================================================================
begin;

-- Utilisateurs de test : A et B (clients), S (Super Admin)
insert into auth.users (id, email) values
  ('11111111-1111-1111-1111-111111111111', 'client-a@mkm.test'),
  ('22222222-2222-2222-2222-222222222222', 'client-b@mkm.test'),
  ('33333333-3333-3333-3333-333333333333', 'super@mkm.test');
select public.promote_super_admin('super@mkm.test');

do $$ begin
  assert (select role from public.profiles where email = 'client-a@mkm.test') = 'client', 'ÉCHEC 0 rôle par défaut';
  raise notice 'OK 0  inscription → profil client créé automatiquement';
end $$;

-- =============== CLIENT A ===============
select set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);
set local role authenticated;

do $$ declare r jsonb; t public.transactions; begin
  r := public.create_transaction(
    p_service_id => (select id from public.services where slug = 'wise'),
    p_type => 'recharge', p_amount => 50, p_currency => 'USD',
    p_idempotency_key => 'aaaaaaaa-0000-0000-0000-000000000001',
    p_recipient_identifier => 'client-a@wise.test', p_recipient_name => 'Client A');
  select * into t from public.transactions where id = (r ->> 'id')::uuid;
  assert t.status = 'PENDING', 'ÉCHEC 1 statut initial';
  assert t.fee_amount = 1.00, 'ÉCHEC 1 frais attendus 1.00, obtenus ' || t.fee_amount;
  assert t.net_amount = 49.00, 'ÉCHEC 1 net attendu 49.00';
  assert t.fee_exempt = false, 'ÉCHEC 1 un client ne doit pas être exempté';
  assert t.deadline_at = t.created_at + interval '12 hours', 'ÉCHEC 1 échéance 12 h';
  assert t.reference like 'MKM-%', 'ÉCHEC 1 référence';
  perform set_config('mkm.tx_a', t.id::text, false);
  raise notice 'OK 1  création + frais 2 %% + échéance 12 h (%)', t.reference;
end $$;

do $$ declare r jsonb; begin
  r := public.create_transaction(
    p_service_id => (select id from public.services where slug = 'wise'),
    p_type => 'recharge', p_amount => 50, p_currency => 'USD',
    p_idempotency_key => 'aaaaaaaa-0000-0000-0000-000000000001',
    p_recipient_identifier => 'client-a@wise.test');
  assert (r ->> 'duplicate')::boolean and (r ->> 'id') = current_setting('mkm.tx_a'), 'ÉCHEC 2 double soumission';
  assert (select count(*) from public.transactions) = 1, 'ÉCHEC 2 doublon créé';
  raise notice 'OK 2  double soumission → même demande, aucun doublon';
end $$;

do $$ begin
  perform public.create_transaction(
    p_service_id => (select id from public.services where slug = 'wise'),
    p_type => 'recharge', p_amount => 5, p_currency => 'USD',
    p_idempotency_key => gen_random_uuid(), p_recipient_identifier => 'x@wise.test');
  raise exception 'ÉCHEC 3 montant < 10 USD accepté';
exception when others then
  if sqlerrm like 'ÉCHEC%' then raise; end if;
  raise notice 'OK 3  minimum 10 USD appliqué (%)', sqlerrm;
end $$;

do $$ begin
  perform public.create_transaction(
    p_service_id => (select id from public.services where slug = 'banque'),
    p_type => 'withdrawal', p_amount => 1000, p_currency => 'HTG',   -- ≈ 7,6 USD
    p_idempotency_key => gen_random_uuid(), p_recipient_identifier => '000-111');
  raise exception 'ÉCHEC 4 minimum en HTG non appliqué';
exception when others then
  if sqlerrm like 'ÉCHEC%' then raise; end if;
  raise notice 'OK 4  minimum converti en HTG (%)', sqlerrm;
end $$;

do $$ begin
  perform public.create_transaction(
    p_service_id => (select id from public.services where slug = 'usdt-trc20'),
    p_type => 'withdrawal', p_amount => 20, p_currency => 'USDT',
    p_idempotency_key => gen_random_uuid(), p_blockchain_address => '0x1234');
  raise exception 'ÉCHEC 5 adresse invalide acceptée';
exception when others then
  if sqlerrm like 'ÉCHEC%' then raise; end if;
  raise notice 'OK 5  adresse crypto invalide refusée (%)', sqlerrm;
end $$;

do $$ declare r jsonb; begin
  r := public.create_transaction(
    p_service_id => (select id from public.services where slug = 'usdt-trc20'),
    p_type => 'withdrawal', p_amount => 20, p_currency => 'USDT',
    p_idempotency_key => 'aaaaaaaa-0000-0000-0000-000000000002',
    p_blockchain_address => 'TJRabPrwbZy45sbavfcjinPJC18kjpRTv8');
  perform set_config('mkm.tx_a2', r ->> 'id', false);
  perform public.cancel_transaction((r ->> 'id')::uuid);
  assert (select status from public.transactions where id = (r ->> 'id')::uuid) = 'CANCELLED', 'ÉCHEC 6 annulation';
  raise notice 'OK 6  retrait USDT TRC20 créé puis annulé par le client';
end $$;

do $$ begin
  perform public.cancel_transaction(current_setting('mkm.tx_a2')::uuid);
  raise exception 'ÉCHEC 7 double annulation acceptée';
exception when others then
  if sqlerrm like 'ÉCHEC%' then raise; end if;
  raise notice 'OK 7  une demande annulée ne peut plus changer';
end $$;

do $$ begin
  update public.transactions set status = 'COMPLETED' where id = current_setting('mkm.tx_a')::uuid;
  raise exception 'ÉCHEC 8 le client a modifié un statut';
exception when others then
  if sqlerrm like 'ÉCHEC%' then raise; end if;
  raise notice 'OK 8  le client ne peut pas modifier un statut (%)', sqlerrm;
end $$;

do $$ begin
  update public.transactions set fee_amount = 0 where id = current_setting('mkm.tx_a')::uuid;
  raise exception 'ÉCHEC 9 le client a modifié ses frais';
exception when others then
  if sqlerrm like 'ÉCHEC%' then raise; end if;
  raise notice 'OK 9  le client ne peut pas modifier les frais';
end $$;

do $$ begin
  update public.profiles set role = 'super_admin' where id = auth.uid();
  raise exception 'ÉCHEC 10 le client s''est donné le rôle Super Admin';
exception when others then
  if sqlerrm like 'ÉCHEC%' then raise; end if;
  raise notice 'OK 10 le client ne peut pas changer son rôle';
end $$;

do $$ begin
  update public.profiles set full_name = 'Client A modifié' where id = auth.uid();
  assert (select full_name from public.profiles where id = auth.uid()) = 'Client A modifié', 'ÉCHEC 11 profil';
  raise notice 'OK 11 le client peut modifier son nom';
end $$;

do $$ begin
  perform public.admin_update_transaction(current_setting('mkm.tx_a')::uuid, 'UNDER_REVIEW');
  raise exception 'ÉCHEC 12 un client a utilisé une action Admin';
exception when others then
  if sqlerrm like 'ÉCHEC%' then raise; end if;
  raise notice 'OK 12 action Admin refusée au client';
end $$;

-- =============== CLIENT B ===============
select set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);

do $$ begin
  assert (select count(*) from public.transactions) = 0, 'ÉCHEC 13 B voit les transactions de A';
  assert (select count(*) from public.transaction_logs) = 0, 'ÉCHEC 13 B voit les journaux de A';
  assert (select count(*) from public.profiles) = 1, 'ÉCHEC 13 B voit d''autres profils';
  assert (select count(*) from public.fee_settings) = 0, 'ÉCHEC 13 B voit la configuration des frais';
  raise notice 'OK 13 isolation RLS : B ne voit ni les demandes, ni les journaux, ni les profils des autres';
end $$;

do $$ begin
  perform public.add_transaction_proof(current_setting('mkm.tx_a')::uuid, '22222222-2222-2222-2222-222222222222/x.pdf');
  raise exception 'ÉCHEC 14 B a ajouté une preuve sur la demande de A';
exception when others then
  if sqlerrm like 'ÉCHEC%' then raise; end if;
  raise notice 'OK 14 preuve sur la demande d''un autre refusée';
end $$;

do $$ begin
  perform public.record_provider_event('mkm', 'evt-pirate', 'x', true, '{}', null, null, 'COMPLETED');
  raise exception 'ÉCHEC 15 un client a appelé la fonction webhook';
exception when others then
  if sqlerrm like 'ÉCHEC%' then raise; end if;
  raise notice 'OK 15 fonction webhook interdite aux utilisateurs (%)', sqlerrm;
end $$;

-- =============== SUPER ADMIN ===============
select set_config('request.jwt.claims', '{"sub":"33333333-3333-3333-3333-333333333333","role":"authenticated"}', true);

do $$ declare r jsonb; t public.transactions; begin
  r := public.create_transaction(
    p_service_id => (select id from public.services where slug = 'wise'),
    p_type => 'recharge', p_amount => 100, p_currency => 'USD',
    p_idempotency_key => 'cccccccc-0000-0000-0000-000000000001',
    p_recipient_identifier => 'owner@wise.test');
  select * into t from public.transactions where id = (r ->> 'id')::uuid;
  assert t.fee_amount = 0 and t.fee_exempt and t.net_amount = 100, 'ÉCHEC 16 exemption Super Admin';
  perform set_config('mkm.tx_s', t.id::text, false);
  perform set_config('mkm.ref_s', t.reference, false);
  raise notice 'OK 16 Super Admin : 0 frais MKM (exemption côté serveur)';
end $$;

do $$ begin
  assert (select count(*) from public.transactions) = 3, 'ÉCHEC 17 l''Admin doit voir toutes les demandes';
  raise notice 'OK 17 l''Admin voit toutes les demandes';
end $$;

do $$ declare v_id uuid := current_setting('mkm.tx_a')::uuid; begin
  begin
    perform public.admin_update_transaction(v_id, 'COMPLETED');
    raise exception 'ÉCHEC 18 PENDING → COMPLETED direct accepté';
  exception when others then if sqlerrm like 'ÉCHEC%' then raise; end if; end;

  begin
    perform public.admin_update_transaction(v_id, 'REJECTED');
    raise exception 'ÉCHEC 18 refus sans motif accepté';
  exception when others then if sqlerrm like 'ÉCHEC%' then raise; end if; end;

  perform public.admin_update_transaction(v_id, 'UNDER_REVIEW', 'Vérification');
  perform public.admin_update_transaction(v_id, 'PROCESSING', 'Paiement en cours');
  assert (select processing_started_at is not null from public.transactions where transactions.id = v_id), 'ÉCHEC 18 processing_started_at';

  begin
    perform public.admin_update_transaction(v_id, 'COMPLETED');
    raise exception 'ÉCHEC 18 terminé sans justificatif';
  exception when others then if sqlerrm like 'ÉCHEC%' then raise; end if; end;

  perform public.admin_update_transaction(v_id, 'COMPLETED', 'Recharge confirmée', 'WISE-TEST-123');
  assert (select status = 'COMPLETED' and completed_at is not null and provider_reference = 'WISE-TEST-123'
          from public.transactions where transactions.id = v_id), 'ÉCHEC 18 clôture';
  assert (select count(*) from public.transaction_logs where transaction_id = v_id) = 4, 'ÉCHEC 18 historique incomplet';
  raise notice 'OK 18 cycle PENDING → UNDER_REVIEW → PROCESSING → COMPLETED, justificatif obligatoire, motif de refus obligatoire';
end $$;

do $$ begin
  perform public.admin_set_user('33333333-3333-3333-3333-333333333333', 'client', 'active');
  raise exception 'ÉCHEC 19 le Super Admin a pu se rétrograder lui-même';
exception when others then
  if sqlerrm like 'ÉCHEC%' then raise; end if;
  perform public.admin_set_user('22222222-2222-2222-2222-222222222222', 'client', 'suspended');
  raise notice 'OK 19 suspension d''un client, auto-modification bloquée';
end $$;

-- Client B suspendu ne peut plus créer de demande
select set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);
do $$ begin
  perform public.create_transaction(
    p_service_id => (select id from public.services where slug = 'wise'),
    p_type => 'recharge', p_amount => 50, p_currency => 'USD',
    p_idempotency_key => gen_random_uuid(), p_recipient_identifier => 'b@wise.test');
  raise exception 'ÉCHEC 20 compte suspendu actif';
exception when others then
  if sqlerrm like 'ÉCHEC%' then raise; end if;
  raise notice 'OK 20 compte suspendu bloqué';
end $$;

-- =============== SYSTÈME (webhooks, échéances) ===============
reset role;

do $$ declare r1 text; r2 text; v_id uuid := current_setting('mkm.tx_s')::uuid; begin
  r1 := public.record_provider_event('mkm', 'evt-001', 'transaction.status', true, '{}',
                                     current_setting('mkm.ref_s'), 'PRV-001', 'COMPLETED');
  r2 := public.record_provider_event('mkm', 'evt-001', 'transaction.status', true, '{}',
                                     current_setting('mkm.ref_s'), 'PRV-001', 'COMPLETED');
  assert r1 = 'processed', 'ÉCHEC 21 premier webhook : ' || r1;
  assert r2 = 'duplicate', 'ÉCHEC 21 webhook répété non détecté';
  assert (select status from public.transactions where transactions.id = v_id) = 'COMPLETED', 'ÉCHEC 21 statut';
  assert (select count(*) from public.provider_events where provider_event_id = 'evt-001') = 1, 'ÉCHEC 21 événement dupliqué';
  assert (select count(*) from public.transaction_logs where transaction_id = v_id and action = 'provider.status') = 2,
         'ÉCHEC 21 effets multiples';
  raise notice 'OK 21 webhook traité une seule fois (2e envoi = duplicate)';
end $$;

-- Demande en retard : alerte, mais jamais de changement de statut automatique
select set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);
set local role authenticated;
do $$ declare r jsonb; begin
  r := public.create_transaction(
    p_service_id => (select id from public.services where slug = 'meru'),
    p_type => 'deposit', p_amount => 30, p_currency => 'USD',
    p_idempotency_key => 'aaaaaaaa-0000-0000-0000-000000000003');
  perform set_config('mkm.tx_late', r ->> 'id', false);
end $$;
reset role;

do $$ declare v_id uuid := current_setting('mkm.tx_late')::uuid; begin
  update public.transactions set deadline_at = now() - interval '1 minute' where transactions.id = v_id;
  perform public.check_transaction_deadlines();
  perform public.check_transaction_deadlines();
  assert (select status from public.transactions where transactions.id = v_id) = 'PENDING', 'ÉCHEC 22 statut modifié par le temps';
  assert (select count(*) from public.transaction_logs where transaction_id = v_id and action = 'deadline.overdue') = 1,
         'ÉCHEC 22 alerte absente ou répétée';
  raise notice 'OK 22 délai dépassé → alerte unique, statut inchangé';
end $$;

do $$ begin raise notice '=== TOUS LES TESTS SONT PASSÉS ==='; end $$;

rollback;
