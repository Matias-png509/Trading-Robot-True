-- =====================================================================
-- MKM FINANCE MVP 1.0 — 2/3 : logique métier (fonctions PostgreSQL)
-- Toute écriture sensible passe ici : transactionnelle, vérifiée côté serveur.
-- =====================================================================

-- ---------- Rôles ----------
create or replace function public.is_staff() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid()
                 and role in ('super_admin', 'admin') and account_status = 'active');
$$;

create or replace function public.is_super_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid()
                 and role = 'super_admin' and account_status = 'active');
$$;

-- ---------- Paramètres et taux ----------
create or replace function public.setting(p_key text) returns jsonb
language sql stable security definer set search_path = public as $$
  select setting_value from admin_settings where setting_key = p_key;
$$;

create or replace function public.htg_rate(p_currency text) returns numeric
language plpgsql stable security definer set search_path = public as $$
declare v numeric;
begin
  if p_currency = 'HTG' then return 1; end if;
  v := (setting('exchange_rates') ->> p_currency)::numeric;
  if v is null or v <= 0 then raise exception 'Taux de change indisponible pour %', p_currency; end if;
  return v;
end $$;

create or replace function public.currency_decimals(p_currency text) returns int
language sql immutable set search_path = '' as $$
  select case when p_currency in ('HTG', 'USD', 'EUR') then 2 else 8 end;
$$;

-- ---------- Triggers génériques ----------
create or replace function public.set_updated_at() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.updated_at := now();
  if tg_table_name = 'admin_settings' then new.updated_by := auth.uid(); end if;
  return new;
end $$;

create trigger profiles_updated        before update on public.profiles        for each row execute function public.set_updated_at();
create trigger services_updated        before update on public.services        for each row execute function public.set_updated_at();
create trigger transactions_updated    before update on public.transactions    for each row execute function public.set_updated_at();
create trigger fee_settings_updated    before update on public.fee_settings    for each row execute function public.set_updated_at();
create trigger admin_settings_updated  before update on public.admin_settings  for each row execute function public.set_updated_at();

-- Journalise toute modification de configuration
create or replace function public.audit_config_change() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into transaction_logs (actor_id, action, description, metadata)
  values (auth.uid(), 'config.' || lower(tg_op), tg_table_name,
          jsonb_build_object('table', tg_table_name,
                             'old', case when tg_op <> 'INSERT' then to_jsonb(old) end,
                             'new', case when tg_op <> 'DELETE' then to_jsonb(new) end));
  return coalesce(new, old);
end $$;

create trigger services_audit        after insert or update or delete on public.services        for each row execute function public.audit_config_change();
create trigger payment_methods_audit after insert or update or delete on public.payment_methods for each row execute function public.audit_config_change();
create trigger fee_settings_audit    after insert or update or delete on public.fee_settings    for each row execute function public.audit_config_change();
create trigger crypto_networks_audit after insert or update or delete on public.crypto_networks for each row execute function public.audit_config_change();
create trigger admin_settings_audit  after insert or update or delete on public.admin_settings  for each row execute function public.audit_config_change();

-- Profil créé automatiquement à l'inscription, toujours avec le rôle client
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into profiles (id, email, full_name, phone)
  values (new.id, new.email, new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'phone');
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------- Calcul des frais (aperçu + création) ----------
create or replace function public.calculate_fees(p_service_id uuid, p_type text, p_amount numeric, p_currency text)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_svc    services;
  v_rule   fee_settings;
  v_super  boolean := is_super_admin();
  v_absorb boolean := coalesce((setting('super_admin_absorbs_external_fees'))::boolean, false);
  v_dec    int := currency_decimals(p_currency);
  v_rate   numeric;
  v_usd    numeric;
  v_min    numeric;
  v_fee    numeric := 0;
  v_ext    numeric := 0;
  v_net    numeric;
begin
  select * into v_svc from services where id = p_service_id and is_active;
  if not found then raise exception 'Service indisponible'; end if;
  if not (p_type = any (v_svc.supported_operations)) then raise exception 'Opération non disponible pour ce service'; end if;
  if not (p_currency = any (v_svc.supported_currencies)) then raise exception 'Devise non prise en charge par ce service'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Montant invalide'; end if;

  v_rate := htg_rate(p_currency);
  v_usd  := htg_rate('USD');
  v_min  := greatest(coalesce((setting('min_amount_usd'))::numeric, 10), coalesce(v_svc.min_amount, 0));
  if p_amount * v_rate / v_usd < v_min then
    raise exception 'Montant minimum : % USD ou équivalent (% %)', v_min, round(v_min * v_usd / v_rate, v_dec), p_currency;
  end if;
  if v_svc.max_amount is not null and p_amount * v_rate / v_usd > v_svc.max_amount then
    raise exception 'Montant maximum pour ce service : % USD ou équivalent', v_svc.max_amount;
  end if;

  -- Règle la plus précise : service + type > service > type > globale
  select * into v_rule from fee_settings
   where is_active
     and (service_id = p_service_id or service_id is null)
     and (transaction_type = p_type or transaction_type is null)
   order by (service_id is not null) desc, (transaction_type is not null) desc, updated_at desc
   limit 1;
  if found then
    if not v_super then   -- exemption Super Admin appliquée ici, côté serveur
      v_fee := round(p_amount * v_rule.percentage_fee / 100 + v_rule.fixed_fee * htg_rate(v_rule.currency) / v_rate, v_dec);
    end if;
    v_ext := round(v_rule.external_fee * htg_rate(v_rule.currency) / v_rate, v_dec);
  end if;

  v_net := p_amount - v_fee - case when v_super and v_absorb then 0 else v_ext end;
  if v_net <= 0 then raise exception 'Le montant ne couvre pas les frais'; end if;

  return jsonb_build_object(
    'amount', p_amount, 'currency', p_currency,
    'fee_amount', v_fee, 'external_fee_amount', v_ext,
    'external_fee_absorbed', v_super and v_absorb and v_ext > 0,
    'fee_exempt', v_super, 'net_amount', v_net,
    'exchange_rate', v_rate,
    'exchange_rate_at', (select updated_at from admin_settings where setting_key = 'exchange_rates'),
    'amount_htg', round(p_amount * v_rate, 2),
    'min_amount_usd', v_min,
    'deadline_hours', coalesce((setting('deadline_hours'))::numeric, 12),
    'processing_mode', v_svc.processing_mode);
end $$;

-- ---------- Création d'une demande ----------
create or replace function public.create_transaction(
  p_service_id           uuid,
  p_type                 text,
  p_amount               numeric,
  p_currency             text,
  p_idempotency_key      uuid,
  p_payment_method_id    uuid default null,
  p_recipient_identifier text default null,
  p_recipient_name       text default null,
  p_blockchain_address   text default null,
  p_client_reference     text default null,
  p_description          text default null,
  p_target_currency      text default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid  uuid := auth.uid();
  v_prof profiles;
  v_svc  services;
  v_net  crypto_networks;
  v_q    jsonb;
  v_tx   transactions;
  v_ref  text;
begin
  select * into v_prof from profiles where id = v_uid;
  if not found then raise exception 'Non authentifié'; end if;
  if v_prof.account_status <> 'active' then raise exception 'Compte suspendu'; end if;
  if p_idempotency_key is null then raise exception 'Clé de soumission manquante'; end if;

  -- Double soumission : on renvoie la demande déjà créée
  select * into v_tx from transactions where user_id = v_uid and idempotency_key = p_idempotency_key;
  if found then return jsonb_build_object('id', v_tx.id, 'reference', v_tx.reference, 'duplicate', true); end if;

  v_q := calculate_fees(p_service_id, p_type, p_amount, p_currency);
  select * into v_svc from services where id = p_service_id;

  p_recipient_identifier := nullif(trim(p_recipient_identifier), '');
  p_recipient_name       := nullif(trim(p_recipient_name), '');
  p_blockchain_address   := nullif(trim(p_blockchain_address), '');
  p_client_reference     := nullif(trim(p_client_reference), '');
  p_description          := nullif(trim(p_description), '');

  if v_svc.crypto_network_id is not null then
    select * into v_net from crypto_networks where id = v_svc.crypto_network_id and is_active;
    if not found then raise exception 'Réseau crypto indisponible'; end if;
    if p_type <> 'deposit' then
      if p_blockchain_address is null then
        raise exception 'Adresse % (%) obligatoire', v_net.asset_code, v_net.network_name;
      end if;
      if v_net.address_pattern is not null and p_blockchain_address !~ v_net.address_pattern then
        raise exception 'Adresse invalide pour le réseau %', v_net.network_name;
      end if;
    end if;
  elsif p_type in ('recharge', 'transfer', 'withdrawal') and p_recipient_identifier is null then
    raise exception 'Compte ou identifiant destinataire obligatoire';
  end if;

  if p_type = 'conversion' then
    if p_target_currency is null or p_target_currency = p_currency then raise exception 'Devise cible invalide'; end if;
    perform htg_rate(p_target_currency);
  else
    p_target_currency := null;
  end if;

  if p_payment_method_id is not null and not exists (
       select 1 from payment_methods where id = p_payment_method_id and service_id = p_service_id and is_active) then
    raise exception 'Moyen de paiement invalide';
  end if;

  loop
    v_ref := 'MKM-' || to_char(now() at time zone 'America/Port-au-Prince', 'YYMMDD') || '-'
             || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
    exit when not exists (select 1 from transactions where reference = v_ref);
  end loop;

  insert into transactions (
    reference, user_id, service_id, payment_method_id, transaction_type, amount, currency, target_currency,
    exchange_rate, exchange_rate_at, fee_amount, external_fee_amount, external_fee_absorbed, fee_exempt, net_amount,
    recipient_identifier, recipient_name, blockchain_network, blockchain_address, client_reference,
    processing_mode, description, idempotency_key, deadline_at)
  values (
    v_ref, v_uid, p_service_id, p_payment_method_id, p_type, p_amount, p_currency, p_target_currency,
    (v_q ->> 'exchange_rate')::numeric, (v_q ->> 'exchange_rate_at')::timestamptz,
    (v_q ->> 'fee_amount')::numeric, (v_q ->> 'external_fee_amount')::numeric,
    (v_q ->> 'external_fee_absorbed')::boolean, (v_q ->> 'fee_exempt')::boolean, (v_q ->> 'net_amount')::numeric,
    p_recipient_identifier, p_recipient_name,
    case when v_net.id is not null then v_net.asset_code || ' · ' || v_net.network_name end,
    p_blockchain_address, p_client_reference,
    v_svc.processing_mode, p_description, p_idempotency_key,
    now() + make_interval(hours => (v_q ->> 'deadline_hours')::int))
  returning * into v_tx;

  insert into transaction_logs (transaction_id, actor_id, action, new_status, description, metadata)
  values (v_tx.id, v_uid, 'created', 'PENDING', 'Demande créée', v_q);

  return jsonb_build_object('id', v_tx.id, 'reference', v_tx.reference, 'duplicate', false);
exception when unique_violation then
  -- Deux soumissions simultanées avec la même clé
  select * into v_tx from transactions where user_id = v_uid and idempotency_key = p_idempotency_key;
  if found then return jsonb_build_object('id', v_tx.id, 'reference', v_tx.reference, 'duplicate', true); end if;
  raise;
end $$;

-- ---------- Changement de statut (cœur unique, utilisé par Admin, client et webhooks) ----------
create or replace function public._transition(
  p_tx transactions, p_new text, p_actor uuid, p_action text, p_note text, p_provider_ref text, p_meta jsonb
) returns void
language plpgsql security definer set search_path = public as $$
declare v_ok boolean;
begin
  v_ok := case p_tx.status
    when 'PENDING'      then p_new in ('UNDER_REVIEW', 'PROCESSING', 'REJECTED', 'CANCELLED', 'EXPIRED')
    when 'UNDER_REVIEW' then p_new in ('PROCESSING', 'REJECTED', 'EXPIRED')
    when 'PROCESSING'   then p_new in ('COMPLETED', 'FAILED')
    else false end;
  if not v_ok then raise exception 'Transition interdite : % → %', p_tx.status, p_new; end if;

  if p_new in ('REJECTED', 'FAILED', 'EXPIRED') and coalesce(trim(p_note), '') = '' then
    raise exception 'Motif obligatoire';
  end if;
  -- COMPLETED exige une trace justificative vérifiable
  if p_new = 'COMPLETED'
     and coalesce(nullif(trim(p_provider_ref), ''), p_tx.provider_reference) is null
     and not exists (select 1 from transaction_proofs where transaction_id = p_tx.id and kind = 'confirmation') then
    raise exception 'Impossible de terminer sans référence externe ou preuve de confirmation';
  end if;

  update transactions set
    status                = p_new,
    rejection_reason      = case when p_new in ('REJECTED', 'FAILED', 'EXPIRED') then p_note else rejection_reason end,
    provider_reference    = coalesce(nullif(trim(p_provider_ref), ''), provider_reference),
    processing_started_at = case when p_new = 'PROCESSING' then now() else processing_started_at end,
    completed_at          = case when p_new in ('COMPLETED', 'REJECTED', 'FAILED', 'CANCELLED', 'EXPIRED') then now() else completed_at end
  where id = p_tx.id;

  insert into transaction_logs (transaction_id, actor_id, action, old_status, new_status, description, metadata)
  values (p_tx.id, p_actor, p_action, p_tx.status, p_new, nullif(trim(p_note), ''),
          coalesce(p_meta, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object('provider_reference', nullif(trim(p_provider_ref), ''))));
end $$;

-- ---------- Actions Admin sur une transaction ----------
create or replace function public.admin_update_transaction(
  p_id uuid, p_new_status text default null, p_note text default null, p_provider_reference text default null
) returns void
language plpgsql security definer set search_path = public as $$
declare t transactions;
begin
  if not is_staff() then raise exception 'Accès refusé'; end if;
  select * into t from transactions where id = p_id for update;   -- verrou : pas de double traitement
  if not found then raise exception 'Transaction introuvable'; end if;
  if p_new_status = 'CANCELLED' then raise exception 'Utilisez REJECTED avec un motif'; end if;

  if p_new_status is null or p_new_status = t.status then
    if nullif(trim(p_provider_reference), '') is null and nullif(trim(p_note), '') is null then
      raise exception 'Rien à mettre à jour';
    end if;
    update transactions set provider_reference = coalesce(nullif(trim(p_provider_reference), ''), provider_reference)
     where id = p_id;
    insert into transaction_logs (transaction_id, actor_id, action, old_status, new_status, description, metadata)
    values (p_id, auth.uid(), 'admin.note', t.status, t.status, nullif(trim(p_note), ''),
            jsonb_strip_nulls(jsonb_build_object('provider_reference', nullif(trim(p_provider_reference), ''))));
    return;
  end if;

  perform _transition(t, p_new_status, auth.uid(), 'admin.status', p_note, p_provider_reference, null);
end $$;

-- ---------- Annulation par le client ----------
create or replace function public.cancel_transaction(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare t transactions;
begin
  select * into t from transactions where id = p_id and user_id = auth.uid() for update;
  if not found then raise exception 'Transaction introuvable'; end if;
  if t.status <> 'PENDING' then raise exception 'Seule une demande en attente peut être annulée'; end if;
  perform _transition(t, 'CANCELLED', auth.uid(), 'client.cancel', 'Annulée par le client', null, null);
end $$;

-- ---------- Preuves (fichier déjà envoyé dans le bucket privé "proofs") ----------
create or replace function public.add_transaction_proof(
  p_transaction_id uuid, p_storage_path text, p_file_type text default null, p_kind text default 'payment'
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  t transactions;
  v_staff boolean := is_staff();
  v_id uuid;
begin
  select * into t from transactions where id = p_transaction_id;
  if not found then raise exception 'Transaction introuvable'; end if;
  if p_kind not in ('payment', 'confirmation') then raise exception 'Type de preuve invalide'; end if;
  if not v_staff then
    if t.user_id <> auth.uid() then raise exception 'Accès refusé'; end if;
    if p_kind <> 'payment' then raise exception 'Seul un Admin peut ajouter une preuve de confirmation'; end if;
    if t.status not in ('PENDING', 'UNDER_REVIEW') then raise exception 'Cette demande n''accepte plus de preuve'; end if;
  end if;
  if p_storage_path not like auth.uid()::text || '/%' then raise exception 'Chemin de fichier invalide'; end if;
  if not exists (select 1 from storage.objects where bucket_id = 'proofs' and name = p_storage_path) then
    raise exception 'Fichier introuvable';
  end if;

  insert into transaction_proofs (transaction_id, uploaded_by, storage_path, file_type, kind)
  values (p_transaction_id, auth.uid(), p_storage_path, p_file_type, p_kind)
  returning id into v_id;
  insert into transaction_logs (transaction_id, actor_id, action, old_status, new_status, description)
  values (p_transaction_id, auth.uid(), 'proof.' || p_kind, t.status, t.status,
          case when p_kind = 'payment' then 'Preuve de paiement ajoutée' else 'Preuve de confirmation ajoutée' end);
  return v_id;
end $$;

-- ---------- Gestion des utilisateurs (Super Admin) ----------
create or replace function public.admin_set_user(p_user uuid, p_role text, p_status text) returns void
language plpgsql security definer set search_path = public as $$
declare v_old profiles;
begin
  if not is_super_admin() then raise exception 'Accès refusé'; end if;
  if p_user = auth.uid() then raise exception 'Vous ne pouvez pas modifier votre propre compte ici'; end if;
  if p_role not in ('super_admin', 'admin', 'client') or p_status not in ('active', 'suspended') then
    raise exception 'Valeur invalide';
  end if;
  select * into v_old from profiles where id = p_user for update;
  if not found then raise exception 'Utilisateur introuvable'; end if;
  update profiles set role = p_role, account_status = p_status where id = p_user;
  insert into transaction_logs (actor_id, action, description, metadata)
  values (auth.uid(), 'user.update', v_old.email,
          jsonb_build_object('user_id', p_user, 'old_role', v_old.role, 'new_role', p_role,
                             'old_status', v_old.account_status, 'new_status', p_status));
end $$;

-- Initialisation du premier Super Admin : uniquement depuis le SQL Editor (non exposée au site)
create or replace function public.promote_super_admin(p_email text) returns void
language plpgsql security definer set search_path = public as $$
begin
  update profiles set role = 'super_admin', account_status = 'active' where lower(email) = lower(trim(p_email));
  if not found then raise exception 'Aucun compte avec l''email %', p_email; end if;
  insert into transaction_logs (action, description, metadata)
  values ('user.promote_super_admin', p_email, jsonb_build_object('source', 'sql'));
end $$;

-- ---------- Webhooks fournisseurs (appelée uniquement par l'Edge Function, clé service_role) ----------
create or replace function public.record_provider_event(
  p_provider text, p_event_id text, p_event_type text, p_signature_verified boolean, p_payload jsonb,
  p_transaction_reference text default null, p_provider_reference text default null, p_status text default null
) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_ev provider_events;
  t    transactions;
begin
  if not p_signature_verified then raise exception 'Signature non vérifiée'; end if;
  if p_status is not null and p_status not in ('PROCESSING', 'COMPLETED', 'FAILED') then
    raise exception 'Statut fournisseur invalide';
  end if;

  insert into provider_events (provider, provider_event_id, event_type, signature_verified, payload_reference, payload)
  values (p_provider, p_event_id, p_event_type, true, p_provider_reference, p_payload)
  on conflict (provider, provider_event_id) do nothing
  returning * into v_ev;
  if v_ev.id is null then return 'duplicate'; end if;          -- déjà reçu : aucun nouvel effet

  select * into t from transactions where reference = p_transaction_reference for update;
  if not found then
    update provider_events set processing_status = 'ignored', processed_at = now(), error = 'Transaction inconnue'
     where id = v_ev.id;
    return 'ignored';
  end if;
  update provider_events set transaction_id = t.id where id = v_ev.id;

  begin
    if p_status in ('COMPLETED', 'FAILED') and t.status in ('PENDING', 'UNDER_REVIEW') then
      perform _transition(t, 'PROCESSING', null, 'provider.status', 'Pris en charge par ' || p_provider,
                          p_provider_reference, jsonb_build_object('provider', p_provider, 'event_id', p_event_id));
      select * into t from transactions where id = t.id;
    end if;
    if p_status is not null and p_status <> t.status then
      perform _transition(t, p_status, null, 'provider.status',
                          case when p_status = 'FAILED' then 'Échec signalé par ' || p_provider
                               else 'Mise à jour ' || p_provider end,
                          p_provider_reference, jsonb_build_object('provider', p_provider, 'event_id', p_event_id));
    end if;
    update provider_events set processing_status = 'processed', processed_at = now() where id = v_ev.id;
    return 'processed';
  exception when others then
    update provider_events set processing_status = 'error', processed_at = now(), error = sqlerrm where id = v_ev.id;
    return 'error';
  end;
end $$;

-- ---------- Délai de 12 h : alertes uniquement, jamais de changement de statut ----------
create or replace function public.check_transaction_deadlines() returns int
language plpgsql security definer set search_path = public as $$
declare
  v_before interval := make_interval(mins => coalesce((setting('alert_before_minutes'))::int, 120));
  v_count  int := 0;
  r        record;
begin
  for r in select id, status from transactions
            where status in ('PENDING', 'UNDER_REVIEW', 'PROCESSING') and near_deadline_alerted_at is null
              and now() >= deadline_at - v_before and now() < deadline_at
            for update skip locked loop
    update transactions set near_deadline_alerted_at = now() where id = r.id;
    insert into transaction_logs (transaction_id, action, old_status, new_status, description)
    values (r.id, 'deadline.near', r.status, r.status, 'Échéance de traitement proche');
    v_count := v_count + 1;
  end loop;

  for r in select id, status, processing_mode from transactions
            where status in ('PENDING', 'UNDER_REVIEW', 'PROCESSING') and overdue_alerted_at is null
              and now() >= deadline_at
            for update skip locked loop
    update transactions set overdue_alerted_at = now() where id = r.id;
    insert into transaction_logs (transaction_id, action, old_status, new_status, description)
    values (r.id, 'deadline.overdue', r.status, r.status,
            case when r.status = 'PROCESSING' and r.processing_mode <> 'manual'
                 then 'Délai dépassé : en attente du fournisseur ou du réseau'
                 else 'Délai dépassé : intervention Admin nécessaire' end);
    v_count := v_count + 1;
  end loop;
  return v_count;
end $$;
